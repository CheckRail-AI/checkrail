//! Background poll loop (task 03.7).
//!
//! - Default interval 10 min, server-configurable per org (5–15).
//! - Exponential backoff on failure, capped at 30 min.
//! - Wake-from-sleep: the loop sleeps in short slices and compares wall
//!   clock, so an overdue sync fires right after the machine wakes.

use chrono::Utc;
use tauri::{AppHandle, Emitter, Manager};

use crate::api_client::{self, ApiError};
use crate::apply;
use crate::config;
use crate::scanner;
use crate::state::{ensure_access, AppState, AGENT_VERSION};

#[cfg(target_os = "macos")]
const OS_NAME: &str = "macos";
#[cfg(target_os = "windows")]
const OS_NAME: &str = "windows";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const OS_NAME: &str = "macos";

const SLEEP_SLICE_SECS: u64 = 30;
const MAX_BACKOFF_MINUTES: u64 = 30;

pub fn emit_view(app: &AppHandle, view: crate::state::View) {
    let _ = app.emit("view-changed", view);
}

async fn generation_unchanged(state: &AppState, expected: u64) -> bool {
    state.agent.lock().await.generation == expected
}

/// One sync pass: heartbeat, fetch assignments, apply, persist state, inventory scan.
pub async fn do_sync(app: &AppHandle) -> Result<(), ApiError> {
    let state = app.state::<AppState>();
    let result = do_sync_state(&state).await;
    // Also after a failed sync: the update may be what fixes it. Not awaited, so
    // a slow download never holds up a sync.
    let app = app.clone();
    tauri::async_runtime::spawn(async move { crate::update::fetch(&app).await });
    result
}

pub async fn do_sync_state(state: &AppState) -> Result<(), ApiError> {
    do_sync_state_with_dev_mode(state, config::is_dev_mode()).await
}

async fn do_sync_state_with_dev_mode(state: &AppState, dev_mode: bool) -> Result<(), ApiError> {
    let start_generation = { state.agent.lock().await.generation };
    let access = match ensure_access(state).await {
        Ok(token) => token,
        Err(e) => {
            if !generation_unchanged(state, start_generation).await {
                log::info!("sync aborted: session generation changed during token refresh");
                return Ok(());
            }
            return Err(e);
        }
    };
    let (api_url, org_slug) = {
        let agent = state.agent.lock().await;
        if agent.generation != start_generation {
            return Ok(());
        }
        (
            agent.api_url.clone(),
            agent.org_slug.clone().ok_or(ApiError::SignedOut)?,
        )
    };

    let heartbeat = api_client::heartbeat(&state.http, &api_url, &access, AGENT_VERSION).await;
    {
        let mut agent = state.agent.lock().await;
        if agent.generation != start_generation {
            log::info!("sync aborted: session generation changed during heartbeat");
            return Ok(());
        }
        agent.server_version = heartbeat?;
    }

    let sync = match api_client::fetch_sync(&state.http, &api_url, &access).await {
        Ok(sync) => sync,
        Err(e) => {
            if !generation_unchanged(state, start_generation).await {
                log::info!("sync aborted: session generation changed during fetch");
                return Ok(());
            }
            return Err(e);
        }
    };
    if !generation_unchanged(state, start_generation).await {
        log::info!("sync aborted: session generation changed after fetch");
        return Ok(());
    }

    let downloaded = match apply::download_skill_packs(
        state,
        start_generation,
        &api_url,
        &access,
        &sync,
        dev_mode,
    )
    .await
    {
        Ok(Some(downloaded)) => downloaded,
        Ok(None) => {
            log::info!("sync aborted: session generation changed during skill pack download");
            return Ok(());
        }
        Err(e) => {
            if !generation_unchanged(state, start_generation).await {
                log::info!("sync aborted: session generation changed during skill pack download");
                return Ok(());
            }
            return Err(e);
        }
    };

    let merged = sync
        .merged_manifest
        .clone()
        .unwrap_or_else(|| {
            serde_json::json!({ "spec": { "clientTargets": [], "mcpServers": [] }})
        });

    // Serialize the non-network mutating phase (engine apply/scan, local proxy /
    // tunnel start, org state file writes) against logout/revocation teardown.
    let scan_snapshot = {
        let lifecycle = state.lifecycle.lock().await;
        if !generation_unchanged(state, start_generation).await {
            log::info!("sync aborted before apply: session generation changed");
            return Ok(());
        }

        let secrets = apply::keychain_secrets(&org_slug, &merged);

        state
            .local_proxy
            .set_api_credentials(api_url.clone(), access.clone())
            .await;

        let (port_for_apply, token_for_apply) = if sync.proxy_mode != "local_proxy" {
            (None, None)
        } else {
            // Start (or reuse) the listener before apply so client configs carry its
            // live port and bearer token, never a stale proxy.json or no token at all.
            let port = state
                .local_proxy
                .ensure_running(&org_slug)
                .await
                .map_err(ApiError::Network)?;
            (Some(port), state.local_proxy.current_token().await)
        };

        let apply_outcome = match apply::apply_downloaded_sync(
            state,
            &lifecycle,
            start_generation,
            &org_slug,
            OS_NAME,
            &sync,
            &downloaded,
            port_for_apply,
            token_for_apply.as_deref(),
        )
        .await
        {
            Ok(Some(outcome)) => outcome,
            Ok(None) => {
                log::info!("sync aborted during apply: session generation changed");
                return Ok(());
            }
            Err(e) => {
                if !generation_unchanged(state, start_generation).await {
                    return Ok(());
                }
                return Err(e);
            }
        };

        if !generation_unchanged(state, start_generation).await {
            log::info!("sync aborted before starting proxy/tunnel: session generation changed");
            return Ok(());
        }

        if sync.proxy_mode == "local_proxy" {
            state.device_tunnel.stop().await;
            state
                .device_tunnel
                .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
                .await;
            if apply_outcome.missing_keychain_keys.is_empty() {
                let denied_servers = sync.tool_policy.effective_servers_with_deny_rules(&merged);
                state
                    .local_proxy
                    .configure_servers(&merged, &secrets, &denied_servers)
                    .await;
                let live_port = state
                    .local_proxy
                    .ensure_running(&org_slug)
                    .await
                    .map_err(ApiError::Network)?;
                let live_token = state.local_proxy.current_token().await;
                if !generation_unchanged(state, start_generation).await {
                    state.local_proxy.stop().await;
                    return Ok(());
                }
                if Some(live_port) != port_for_apply || live_token != token_for_apply {
                    match apply::apply_downloaded_sync(
                        state,
                        &lifecycle,
                        start_generation,
                        &org_slug,
                        OS_NAME,
                        &sync,
                        &downloaded,
                        Some(live_port),
                        live_token.as_deref(),
                    )
                    .await
                    {
                        Ok(Some(_)) => {}
                        Ok(None) => return Ok(()),
                        Err(e) => {
                            if !generation_unchanged(state, start_generation).await {
                                return Ok(());
                            }
                            return Err(e);
                        }
                    }
                }
            } else {
                state.local_proxy.stop().await;
            }
        } else {
            state.local_proxy.stop().await;
            if apply_outcome.missing_keychain_keys.is_empty() {
                state
                    .device_tunnel
                    .configure_servers(&merged, &secrets)
                    .await;
                let gateway_base = crate::state::default_gateway_url();
                if let Err(e) = state
                    .device_tunnel
                    .ensure_connected(&gateway_base, &access)
                    .await
                {
                    log::warn!("device tunnel connect failed: {e}");
                }
                if !generation_unchanged(state, start_generation).await {
                    state.device_tunnel.stop().await;
                    state
                        .device_tunnel
                        .configure_servers(
                            &serde_json::json!({}),
                            &std::collections::HashMap::new(),
                        )
                        .await;
                    return Ok(());
                }
            } else {
                state.device_tunnel.stop().await;
                state
                    .device_tunnel
                    .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
                    .await;
            }
        }

        let device_id = {
            let mut agent = state.agent.lock().await;
            if agent.generation != start_generation {
                return Ok(());
            }
            agent.sync.pending_secrets = apply_outcome.missing_keychain_keys.clone();
            agent.sync.applied_count = apply_outcome.applied_count;
            for warning in &apply_outcome.warnings {
                log::warn!("apply warning: {warning}");
            }
            if !apply_outcome.missing_keychain_keys.is_empty() {
                log::warn!(
                    "apply blocked: missing keychain secrets: {}",
                    apply_outcome.missing_keychain_keys.join(", ")
                );
            }
            agent.device_id.clone()
        };

        let snapshot = if let Some(device_id) = device_id {
            if !generation_unchanged(state, start_generation).await {
                return Ok(());
            }
            match scanner::run_scan(&state.engine, &org_slug, &device_id, Some(&sync.bundles)).await
            {
                Ok(snapshot) => Some(snapshot),
                Err(e) => {
                    log::warn!("inventory scan failed: {e}");
                    None
                }
            }
        } else {
            None
        };

        if !generation_unchanged(state, start_generation).await {
            return Ok(());
        }

        config::save_manifest_state(
            &org_slug,
            &config::ManifestState {
                fetched_at: Utc::now(),
                proxy_mode: sync.proxy_mode.clone(),
                poll_interval_minutes: sync.poll_interval_minutes,
                bundles: sync.bundles.clone(),
            },
        )
        .map_err(ApiError::Network)?;

        {
            let mut agent = state.agent.lock().await;
            if agent.generation != start_generation {
                return Ok(());
            }
            agent.sync.last_sync_at = Some(Utc::now());
            agent.sync.last_ok = Some(true);
            agent.sync.last_error = None;
            agent.sync.poll_interval_minutes = sync.poll_interval_minutes.clamp(5, 15);
            agent.sync.bundle_count = sync.bundles.len();
            log::info!(
                "sync ok: {} bundle(s), {} file(s) applied, interval {} min",
                sync.bundles.len(),
                apply_outcome.applied_count,
                agent.sync.poll_interval_minutes
            );
        }

        snapshot
    };

    if !generation_unchanged(state, start_generation).await {
        return Ok(());
    }

    if let Some(snapshot) = scan_snapshot {
        if let Err(e) =
            api_client::upload_inventory(&state.http, &api_url, &access, &snapshot).await
        {
            log::warn!("inventory upload failed: {e}");
        } else {
            log::info!(
                "inventory uploaded: {} drift flag(s)",
                snapshot
                    .get("drift")
                    .and_then(|value| value.as_array())
                    .map_or(0, Vec::len)
            );
        }
    }

    if generation_unchanged(state, start_generation).await {
        if let Err(e) = state.local_proxy.events().flush().await {
            log::warn!("invocation event flush after sync: {e}");
        }
    }

    Ok(())
}

/// Full unenroll/logout teardown: bump generation immediately so any in-flight
/// sync aborts before entering or continuing local mutations, and delete the
/// refresh token and `current.json` in that same step so a kill during the
/// (possibly slow) wait below cannot bring the session back on next launch.
/// Then serialize on `state.lifecycle` to stop services, shut down the engine,
/// and remove org state files before returning.
pub async fn teardown_logout(state: &AppState) -> crate::state::View {
    let (org_slug, target_gen) = {
        let mut agent = state.agent.lock().await;
        let slug = agent.org_slug.take();
        agent.org = None;
        agent.access = None;
        agent.device_id = None;
        agent.server_version = None; // the next sign-in may be to another server
        agent.sync = crate::state::SyncStatus {
            poll_interval_minutes: 10,
            ..Default::default()
        };
        agent.generation += 1; // immediately stops running poll loops and in-flight syncs
        // Safe before waiting on `lifecycle`: ensure_access re-checks the
        // generation under the agent lock before writing a rotated token.
        if let Some(slug) = &slug {
            let _ = crate::keychain::Keychain::for_org(slug).delete_refresh_token();
            config::clear_current_org();
        }
        (slug, agent.generation)
    };

    let _lifecycle = state.lifecycle.lock().await;
    if state.agent.lock().await.generation != target_gen {
        // A newer session won the lock; clean up only what belongs to the old org.
        if let Some(slug) = org_slug {
            remove_superseded_org(state, &slug).await;
        }
        return state.agent.lock().await.view();
    }
    state.local_proxy.stop().await;
    state.device_tunnel.stop().await;
    state
        .device_tunnel
        .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
        .await;
    state.engine.shutdown().await;

    if let Some(slug) = org_slug {
        // Unenroll: managed configuration is removed with the org.
        config::remove_org_layout(&slug);
    }

    state.agent.lock().await.view()
}

/// A queued teardown found a newer session: remove the old org's refresh token
/// and files unless the newer session is for that same org. Never touches the
/// new session's services or `current.json`. Caller holds `state.lifecycle`.
async fn remove_superseded_org(state: &AppState, old_org: &str) {
    let agent = state.agent.lock().await;
    if agent.org_slug.as_deref() == Some(old_org) {
        return;
    }
    let _ = crate::keychain::Keychain::for_org(old_org).delete_refresh_token();
    config::remove_org_layout(old_org);
}

/// Full teardown on device/member revocation (offboarding): bump generation
/// immediately, then serialize on `state.lifecycle` to stop local proxy, device
/// tunnel, and engine/stdio child processes, clear in-memory tokens, and remove
/// the refresh token from the OS keychain.
pub async fn teardown_revoked(state: &AppState) {
    let (org_slug, target_gen) = {
        let mut agent = state.agent.lock().await;
        agent.access = None;
        agent.sync.revoked = true;
        agent.generation += 1;
        (agent.org_slug.clone(), agent.generation)
    };

    let _lifecycle = state.lifecycle.lock().await;
    if state.agent.lock().await.generation != target_gen {
        if let Some(slug) = org_slug {
            remove_superseded_org(state, &slug).await;
        }
        return;
    }
    state.local_proxy.stop().await;
    state.device_tunnel.stop().await;
    state
        .device_tunnel
        .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
        .await;
    state.engine.shutdown().await;

    if let Some(slug) = org_slug {
        let _ = crate::keychain::Keychain::for_org(&slug).delete_refresh_token();
        config::clear_proxy_state(&slug);
    }
}

/// Cleanly stop runtime services and return UI to signed-out login screen when
/// local credentials are missing — never marks the device revoked and never
/// deletes keychain entries.
pub async fn handle_signed_out(state: &AppState) {
    let target_gen = {
        let mut agent = state.agent.lock().await;
        agent.org_slug = None;
        agent.org = None;
        agent.access = None;
        agent.device_id = None;
        agent.sync.revoked = false;
        agent.generation += 1;
        agent.generation
    };

    let _lifecycle = state.lifecycle.lock().await;
    if state.agent.lock().await.generation != target_gen {
        return;
    }
    state.local_proxy.stop().await;
    state.device_tunnel.stop().await;
    state
        .device_tunnel
        .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
        .await;
    state.engine.shutdown().await;
}

async fn record_failure(app: &AppHandle, err: &ApiError) {
    let state = app.state::<AppState>();
    {
        let mut agent = state.agent.lock().await;
        agent.sync.last_ok = Some(false);
        agent.sync.last_error = Some(err.to_string());
        if let ApiError::Http(401, _) = err {
            agent.access = None;
        }
    }
    match err {
        ApiError::Revoked => teardown_revoked(&state).await,
        ApiError::SignedOut => handle_signed_out(&state).await,
        _ => {}
    }
    log::warn!("sync failed: {err}");
}

pub fn spawn_poll_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        app.state::<AppState>().local_proxy.ensure_background_tasks();

        let my_generation = {
            let state = app.state::<AppState>();
            let agent = state.agent.lock().await;
            agent.generation
        };
        log::info!("poll loop started (generation {my_generation})");
        let mut consecutive_failures: u32 = 0;

        loop {
            {
                let state = app.state::<AppState>();
                if state.agent.lock().await.generation != my_generation {
                    log::info!("poll loop superseded before sync (generation changed)");
                    return;
                }
            }
            let result = do_sync(&app).await;
            {
                let state = app.state::<AppState>();
                if state.agent.lock().await.generation != my_generation {
                    log::info!("poll loop superseded after sync (generation changed)");
                    return;
                }
            }
            match &result {
                Ok(()) => consecutive_failures = 0,
                Err(e) => {
                    record_failure(&app, e).await;
                    if matches!(e, ApiError::Revoked | ApiError::SignedOut) {
                        let state = app.state::<AppState>();
                        let view = state.agent.lock().await.view();
                        emit_view(&app, view);
                        log::warn!("poll loop stopped ({e})");
                        return;
                    }
                    consecutive_failures += 1;
                }
            }

            {
                let state = app.state::<AppState>();
                let view = state.agent.lock().await.view();
                emit_view(&app, view);
            }

            let interval_minutes = {
                let state = app.state::<AppState>();
                let agent = state.agent.lock().await;
                agent.sync.poll_interval_minutes as u64
            };
            let delay_minutes = if consecutive_failures > 0 {
                // 1, 2, 4, 8 ... capped at 30 min (spec: backoff on 5xx).
                (1u64 << (consecutive_failures - 1).min(5)).min(MAX_BACKOFF_MINUTES)
            } else {
                interval_minutes
            };
            let next_at = Utc::now() + chrono::Duration::minutes(delay_minutes as i64);

            // Sleep in slices: after machine sleep/wake the first slice
            // returns and the wall-clock check triggers an immediate sync.
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(SLEEP_SLICE_SECS)).await;
                let state = app.state::<AppState>();
                let agent = state.agent.lock().await;
                if agent.generation != my_generation {
                    log::info!("poll loop superseded (generation changed)");
                    return;
                }
                if Utc::now() >= next_at {
                    break;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::{Keychain, REFRESH_TOKEN_KEY};
    use crate::state::{AccessToken, View};
    use crate::test_env::with_env;
    use sha2::{Digest, Sha256};
    use std::io::Write;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::sync::Notify;

    fn make_skill_pack_zip() -> (Vec<u8>, String) {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            zip.start_file("SKILL.md", options).unwrap();
            zip.write_all(b"# Demo Skill\n").unwrap();
            zip.finish().unwrap();
        }
        let bytes = cursor.into_inner();
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let hex: String = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        (bytes, format!("sha256:{hex}"))
    }

    async fn spawn_paused_sync_server(
        pause_on_path: &'static str,
        in_flight: Arc<Notify>,
        release: Arc<Notify>,
    ) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (zip_bytes, content_hash) = make_skill_pack_zip();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let in_flight = Arc::clone(&in_flight);
                let release = Arc::clone(&release);
                let zip_bytes = zip_bytes.clone();
                let content_hash = content_hash.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("");

                    if path == pause_on_path {
                        in_flight.notify_one();
                        release.notified().await;
                    }

                    if path == "/v1/devices/me/heartbeat" {
                        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if path == "/v1/devices/me/sync" {
                        let body = serde_json::json!({
                            "proxyMode": "local_proxy",
                            "pollIntervalMinutes": 10,
                            "bundles": [],
                            "mergedManifest": {
                                "spec": {
                                    "clientTargets": ["cursor"],
                                    "mcpServers": [{
                                        "id": "demo",
                                        "transport": "http",
                                        "url": "https://mcp.example.com/mcp"
                                    }]
                                }
                            },
                            "skillPackDownloads": [{
                                "skillPackId": "demo-pack",
                                "version": 1,
                                "contentHash": content_hash,
                                "downloadUrl": format!("http://127.0.0.1:{port}/v1/skill-pack-versions/v1/download")
                            }],
                            "toolPolicy": {
                                "rules": [],
                                "serversWithDenyRules": []
                            }
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if path == "/v1/skill-pack-versions/v1/download" {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            zip_bytes.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(&zip_bytes).await;
                    } else {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });
        port
    }

    async fn setup_enrolled_state(api_url: String, org_slug: &str) -> Arc<AppState> {
        let state = Arc::new(AppState::new());
        config::init_org_layout(org_slug).unwrap();
        config::save_current_org(&config::CurrentOrg {
            api_url: api_url.clone(),
            org_slug: org_slug.into(),
        })
        .unwrap();
        Keychain::for_org(org_slug)
            .set(REFRESH_TOKEN_KEY, "live-refresh-token")
            .unwrap();
        {
            let mut agent = state.agent.lock().await;
            agent.api_url = api_url;
            agent.org_slug = Some(org_slug.into());
            agent.device_id = Some("dev_race_test".into());
            agent.access = Some(AccessToken {
                token: "live-access-jwt".into(),
                expires_at: Utc::now() + chrono::Duration::minutes(15),
            });
        }
        let port = state.local_proxy.ensure_running(org_slug).await.unwrap();
        assert!(port > 0);
        state
    }

    #[test]
    fn teardown_revoked_stops_proxy_clears_tokens_and_deletes_refresh_token() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!("checkrail-revoke-test-{}", std::process::id()));
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let org_slug = "revoked-org";
                let state = AppState::new();
                {
                    let mut agent = state.agent.lock().await;
                    agent.org_slug = Some(org_slug.into());
                    agent.access = Some(AccessToken {
                        token: "live-access-jwt".into(),
                        expires_at: Utc::now() + chrono::Duration::minutes(15),
                    });
                }
                Keychain::for_org(org_slug)
                    .set(REFRESH_TOKEN_KEY, "live-refresh-token")
                    .unwrap();
                let port = state.local_proxy.ensure_running(org_slug).await.unwrap();
                assert!(port > 0);
                assert!(state.local_proxy.current_port().await.is_some());

                teardown_revoked(&state).await;

                assert!(state.local_proxy.current_port().await.is_none());
                assert!(state.local_proxy.current_token().await.is_none());
                assert!(!state.engine.is_running().await);
                assert!(!state.device_tunnel.is_running().await);
                {
                    let agent = state.agent.lock().await;
                    assert!(agent.access.is_none());
                    assert!(agent.sync.revoked);
                    assert_eq!(agent.generation, 1);
                }
                assert_eq!(
                    Keychain::for_org(org_slug).get(REFRESH_TOKEN_KEY).unwrap(),
                    None
                );
                assert!(config::load_proxy_state(org_slug).is_none());
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn logout_during_in_flight_sync_fetch_does_not_resurrect_engine_configs_or_org_files() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-logout-fetch-race-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let in_flight = Arc::new(Notify::new());
                let release = Arc::new(Notify::new());
                let port = spawn_paused_sync_server(
                    "/v1/devices/me/sync",
                    Arc::clone(&in_flight),
                    Arc::clone(&release),
                )
                .await;
                let org_slug = "race-fetch-org";
                let state = setup_enrolled_state(format!("http://127.0.0.1:{port}"), org_slug).await;

                let sync_state = Arc::clone(&state);
                let sync_task =
                    tokio::spawn(async move { do_sync_state_with_dev_mode(&sync_state, true).await });

                tokio::time::timeout(std::time::Duration::from_secs(5), in_flight.notified())
                    .await
                    .expect("sync should reach paused endpoint");
                state.agent.lock().await.server_version = Some("999.0.0".into());
                let view = teardown_logout(&state).await;
                assert!(matches!(view, View::Login));
                assert_eq!(state.agent.lock().await.server_version, None);

                release.notify_one();
                let sync_res = sync_task.await.unwrap();
                assert!(sync_res.is_ok(), "aborted sync should return Ok: {sync_res:?}");

                assert!(!state.engine.is_running().await);
                assert!(state.local_proxy.current_port().await.is_none());
                assert!(state.local_proxy.current_token().await.is_none());
                assert!(!state.device_tunnel.is_running().await);
                assert!(!tmp.join("current.json").exists());
                assert!(!tmp.join(org_slug).exists());
                assert!(!tmp.join("sandbox-home/.cursor/mcp.json").exists());
                assert_eq!(
                    Keychain::for_org(org_slug).get(REFRESH_TOKEN_KEY).unwrap(),
                    None
                );
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn logout_during_skill_pack_download_aborts_before_apply_and_keeps_clean_state() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-logout-download-race-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let in_flight = Arc::new(Notify::new());
                let release = Arc::new(Notify::new());
                let port = spawn_paused_sync_server(
                    "/v1/skill-pack-versions/v1/download",
                    Arc::clone(&in_flight),
                    Arc::clone(&release),
                )
                .await;
                let org_slug = "race-download-org";
                let state = setup_enrolled_state(format!("http://127.0.0.1:{port}"), org_slug).await;

                let sync_state = Arc::clone(&state);
                let sync_task =
                    tokio::spawn(async move { do_sync_state_with_dev_mode(&sync_state, true).await });

                tokio::time::timeout(std::time::Duration::from_secs(5), in_flight.notified())
                    .await
                    .expect("sync should reach paused endpoint");
                let view = teardown_logout(&state).await;
                assert!(matches!(view, View::Login));

                release.notify_one();
                let sync_res = sync_task.await.unwrap();
                assert!(sync_res.is_ok(), "aborted sync should return Ok: {sync_res:?}");

                assert!(!state.engine.is_running().await);
                assert!(state.local_proxy.current_port().await.is_none());
                assert!(state.local_proxy.current_token().await.is_none());
                assert!(!state.device_tunnel.is_running().await);
                assert!(!tmp.join("current.json").exists());
                assert!(!tmp.join(org_slug).exists());
                assert!(!tmp.join("sandbox-home/.cursor/mcp.json").exists());
                assert_eq!(
                    Keychain::for_org(org_slug).get(REFRESH_TOKEN_KEY).unwrap(),
                    None
                );
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn logout_waits_for_in_flight_lifecycle_phase_and_completes_clean_teardown() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-logout-lifecycle-race-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let org_slug = "race-lifecycle-org";
                let state = setup_enrolled_state("http://127.0.0.1:9".into(), org_slug).await;
                let start_generation = state.agent.lock().await.generation;

                // Simulate an in-flight sync holding the lifecycle lock during apply.
                let lifecycle_guard = state.lifecycle.lock().await;

                let logout_state = Arc::clone(&state);
                let logout_task = tokio::spawn(async move { teardown_logout(&logout_state).await });

                // Generation must bump immediately before lifecycle is released,
                // signaling the in-flight sync to abort remaining steps.
                let mut observed_bump = false;
                for _ in 0..50 {
                    if !generation_unchanged(&state, start_generation).await {
                        observed_bump = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                assert!(observed_bump, "logout must bump generation immediately");
                assert!(
                    !logout_task.is_finished(),
                    "logout must wait for in-flight lifecycle phase before returning"
                );

                // Calling apply_downloaded_sync with the stale generation while holding
                // lifecycle must immediately abort without spawning engine or writing files.
                let sync_stub = api_client::SyncResponse {
                    proxy_mode: "local_proxy".into(),
                    poll_interval_minutes: 10,
                    bundles: vec![],
                    merged_manifest: Some(serde_json::json!({
                        "spec": { "clientTargets": ["cursor"], "mcpServers": [] }
                    })),
                    skill_pack_downloads: vec![],
                    tool_policy: Default::default(),
                };
                let downloaded = apply::DownloadedSkillPacks::default();
                let aborted = apply::apply_downloaded_sync(
                    &state,
                    &lifecycle_guard,
                    start_generation,
                    org_slug,
                    OS_NAME,
                    &sync_stub,
                    &downloaded,
                    None,
                    None,
                )
                .await
                .unwrap();
                assert!(aborted.is_none());

                drop(lifecycle_guard);
                let view = logout_task.await.unwrap();
                assert!(matches!(view, View::Login));

                assert!(!state.engine.is_running().await);
                assert!(state.local_proxy.current_port().await.is_none());
                assert!(state.local_proxy.current_token().await.is_none());
                assert!(!state.device_tunnel.is_running().await);
                assert!(!tmp.join("current.json").exists());
                assert!(!tmp.join(org_slug).exists());
                assert!(!tmp.join("sandbox-home/.cursor/mcp.json").exists());
                assert_eq!(
                    Keychain::for_org(org_slug).get(REFRESH_TOKEN_KEY).unwrap(),
                    None
                );
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn teardown_revoked_during_in_flight_sync_aborts_and_preserves_revoked_state() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-revoke-sync-race-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let in_flight = Arc::new(Notify::new());
                let release = Arc::new(Notify::new());
                let port = spawn_paused_sync_server(
                    "/v1/devices/me/sync",
                    Arc::clone(&in_flight),
                    Arc::clone(&release),
                )
                .await;
                let org_slug = "race-revoke-org";
                let state = setup_enrolled_state(format!("http://127.0.0.1:{port}"), org_slug).await;

                let sync_state = Arc::clone(&state);
                let sync_task =
                    tokio::spawn(async move { do_sync_state_with_dev_mode(&sync_state, true).await });

                tokio::time::timeout(std::time::Duration::from_secs(5), in_flight.notified())
                    .await
                    .expect("sync should reach fetch pause");
                teardown_revoked(&state).await;

                release.notify_one();
                let sync_res = sync_task.await.unwrap();
                assert!(sync_res.is_ok(), "aborted sync should return Ok: {sync_res:?}");

                assert!(!state.engine.is_running().await);
                assert!(state.local_proxy.current_port().await.is_none());
                assert!(state.local_proxy.current_token().await.is_none());
                assert!(!state.device_tunnel.is_running().await);
                assert!(config::load_proxy_state(org_slug).is_none());
                assert!(config::load_manifest_state(org_slug).unwrap().is_none());
                assert!(!tmp.join("sandbox-home/.cursor/mcp.json").exists());
                {
                    let agent = state.agent.lock().await;
                    assert!(agent.sync.revoked);
                    assert!(agent.access.is_none());
                }
                assert_eq!(
                    Keychain::for_org(org_slug).get(REFRESH_TOKEN_KEY).unwrap(),
                    None
                );
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn queued_logout_does_not_wipe_newer_login_session() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-logout-newer-login-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let old_org = "old-org";
                let new_org = "new-org";
                let state = setup_enrolled_state("http://127.0.0.1:9".into(), old_org).await;
                let initial_gen = state.agent.lock().await.generation;

                // Hold lifecycle while logout queues up.
                let lifecycle_guard = state.lifecycle.lock().await;
                let logout_state = Arc::clone(&state);
                let logout_task = tokio::spawn(async move { teardown_logout(&logout_state).await });

                // Wait for logout to bump generation and queue on lifecycle.
                let mut bumped = false;
                for _ in 0..50 {
                    if state.agent.lock().await.generation > initial_gen {
                        bumped = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                assert!(bumped, "logout should bump generation immediately");

                // Simulate a newer start_login winning lifecycle before queued logout runs.
                config::init_org_layout(new_org).unwrap();
                config::save_current_org(&config::CurrentOrg {
                    api_url: "http://127.0.0.1:9".into(),
                    org_slug: new_org.into(),
                })
                .unwrap();
                state.local_proxy.ensure_running(new_org).await.unwrap();
                {
                    let mut agent = state.agent.lock().await;
                    agent.org_slug = Some(new_org.into());
                    agent.device_id = Some("dev_new".into());
                    agent.generation += 1;
                }
                drop(lifecycle_guard);

                // Queued logout sees generation advanced past its target_gen and must not
                // stop the new session's proxy or wipe current.json / new-org files.
                let _ = logout_task.await.unwrap();

                assert!(state.local_proxy.current_port().await.is_some());
                assert_eq!(
                    config::load_current_org().map(|c| c.org_slug).as_deref(),
                    Some(new_org)
                );
                assert!(tmp.join(new_org).exists());
                // ...but the logged-out org's files are still removed.
                assert!(!tmp.join(old_org).exists());
                assert_eq!(
                    state.agent.lock().await.org_slug.as_deref(),
                    Some(new_org)
                );
                state.local_proxy.stop().await;
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn queued_teardown_keeps_files_when_newer_session_is_same_org() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-queued-same-org-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let org = "same-org";
                let other = "other-org";
                let state = setup_enrolled_state("http://127.0.0.1:9".into(), org).await;
                config::init_org_layout(other).unwrap();
                Keychain::for_org(other).set(REFRESH_TOKEN_KEY, "rt_other").unwrap();

                // Queue a revoke teardown for `org`, then a newer login to the same org wins.
                let lifecycle_guard = state.lifecycle.lock().await;
                let revoke_state = Arc::clone(&state);
                let revoke_task = tokio::spawn(async move { teardown_revoked(&revoke_state).await });
                while state.agent.lock().await.generation == 0 {
                    tokio::task::yield_now().await;
                }
                state.agent.lock().await.generation += 1;
                drop(lifecycle_guard);
                revoke_task.await.unwrap();
                assert!(tmp.join(org).exists(), "same-org newer session keeps its files");
                assert!(
                    Keychain::for_org(org).get(REFRESH_TOKEN_KEY).unwrap().is_some(),
                    "same-org newer session keeps its refresh token"
                );

                // A queued revoke whose newer session is a different org removes the old files.
                let lifecycle_guard = state.lifecycle.lock().await;
                let revoke_state = Arc::clone(&state);
                let gen = state.agent.lock().await.generation;
                let revoke_task = tokio::spawn(async move { teardown_revoked(&revoke_state).await });
                while state.agent.lock().await.generation == gen {
                    tokio::task::yield_now().await;
                }
                {
                    let mut agent = state.agent.lock().await;
                    agent.org_slug = Some(other.into());
                    agent.generation += 1;
                }
                drop(lifecycle_guard);
                revoke_task.await.unwrap();
                assert!(!tmp.join(org).exists());
                assert!(tmp.join(other).exists());
                assert_eq!(Keychain::for_org(org).get(REFRESH_TOKEN_KEY).unwrap(), None);
                assert_eq!(
                    Keychain::for_org(other).get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
                    Some("rt_other")
                );
                assert!(state.local_proxy.current_port().await.is_some(), "new session untouched");
                state.local_proxy.stop().await;
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// Node stand-in for the desktop engine: logs every request to
    /// `requests.jsonl`, answers `apply` with an empty success, and (when
    /// `block_apply`) holds `apply` until a `release` file appears.
    fn write_fake_engine(dir: &std::path::Path, block_apply: bool) -> std::path::PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let script = dir.join("fake-engine.mjs");
        let dir_json = serde_json::to_string(&dir.to_string_lossy()).unwrap();
        std::fs::write(
            &script,
            format!(
                r#"import {{ createInterface }} from "node:readline";
import {{ appendFileSync, existsSync, writeFileSync }} from "node:fs";
import {{ join }} from "node:path";
const dir = {dir_json};
createInterface({{ input: process.stdin }}).on("line", async (line) => {{
  const req = JSON.parse(line);
  appendFileSync(join(dir, "requests.jsonl"), line + "\n");
  if (req.command === "apply" && {block_apply}) {{
    writeFileSync(join(dir, "apply-in-flight"), "");
    while (!existsSync(join(dir, "release"))) await new Promise((r) => setTimeout(r, 20));
  }}
  const result = req.command === "apply"
    ? {{ ok: true, applied: [], warnings: [], missingKeychainKeys: [] }}
    : {{}};
  process.stdout.write(JSON.stringify({{ id: req.id, ok: true, result }}) + "\n");
  if (req.command === "shutdown") process.exit(0);
}});
"#
            ),
        )
        .unwrap();
        script
    }

    fn logged_requests(dir: &std::path::Path) -> Vec<serde_json::Value> {
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn logout_while_engine_apply_in_flight_stops_engine_and_removes_org() {
        crate::keychain::use_shared_mock_store();
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-logout-apply-race-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let engine_dir = std::env::temp_dir().join(format!(
            "checkrail-fake-engine-block-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&engine_dir);
        let script = write_fake_engine(&engine_dir, true);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let in_flight = Arc::new(Notify::new());
                let release = Arc::new(Notify::new());
                // Never pauses: sync runs straight through to the engine apply.
                let port = spawn_paused_sync_server("/never", in_flight, release).await;
                let org_slug = "race-apply-org";
                let state = setup_enrolled_state(format!("http://127.0.0.1:{port}"), org_slug).await;
                state.engine.use_test_script(script).await;

                let sync_state = Arc::clone(&state);
                let sync_task =
                    tokio::spawn(async move { do_sync_state_with_dev_mode(&sync_state, true).await });
                for _ in 0..500 {
                    if engine_dir.join("apply-in-flight").exists() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                assert!(engine_dir.join("apply-in-flight").exists(), "apply should be in flight");

                let logout_state = Arc::clone(&state);
                let logout_task = tokio::spawn(async move { teardown_logout(&logout_state).await });
                while state.agent.lock().await.org_slug.is_some() {
                    tokio::task::yield_now().await;
                }
                // Credentials go before teardown waits on the in-flight apply.
                assert!(!tmp.join("current.json").exists());
                assert!(!logout_task.is_finished(), "logout waits for the in-flight apply");

                std::fs::write(engine_dir.join("release"), "").unwrap();
                let sync_res = sync_task.await.unwrap();
                assert!(sync_res.is_ok(), "aborted sync should return Ok: {sync_res:?}");
                assert!(matches!(logout_task.await.unwrap(), View::Login));

                let commands: Vec<String> = logged_requests(&engine_dir)
                    .iter()
                    .map(|r| r["command"].as_str().unwrap_or_default().to_string())
                    .collect();
                assert_eq!(commands, ["apply", "shutdown"], "no apply or scan after logout");
                assert!(!state.engine.is_running().await);
                assert!(state.local_proxy.current_port().await.is_none());
                assert!(!tmp.join(org_slug).exists());
                // The fake engine writes no client configs itself; the apply/shutdown log
                // above is what shows nothing was applied after logout.
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&engine_dir);
    }

    #[test]
    fn apply_payload_carries_local_proxy_token_and_no_oauth() {
        let tmp = std::env::temp_dir().join(format!(
            "checkrail-apply-payload-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let engine_dir = std::env::temp_dir().join(format!(
            "checkrail-fake-engine-payload-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&engine_dir);
        let script = write_fake_engine(&engine_dir, false);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let org_slug = "payload-org";
                config::init_org_layout(org_slug).unwrap();
                let state = AppState::new();
                state.engine.use_test_script(script).await;
                let sync = api_client::SyncResponse {
                    proxy_mode: "local_proxy".into(),
                    poll_interval_minutes: 10,
                    bundles: vec![],
                    merged_manifest: Some(serde_json::json!({
                        "spec": { "clientTargets": ["cursor"], "mcpServers": [] }
                    })),
                    skill_pack_downloads: vec![],
                    tool_policy: Default::default(),
                };
                let lifecycle = state.lifecycle.lock().await;
                apply::apply_downloaded_sync(
                    &state,
                    &lifecycle,
                    0,
                    org_slug,
                    OS_NAME,
                    &sync,
                    &apply::DownloadedSkillPacks::default(),
                    Some(4242),
                    Some("proxy-bearer-token"),
                )
                .await
                .unwrap()
                .expect("apply should run");
                drop(lifecycle);
                state.engine.shutdown().await;

                let requests = logged_requests(&engine_dir);
                let params = &requests[0]["params"];
                assert_eq!(requests[0]["command"], "apply");
                assert_eq!(params["localProxyToken"], "proxy-bearer-token");
                assert_eq!(params["localProxyPort"], 4242);
                assert!(params.get("oauth").is_none(), "engine OAuth config is gone: {params}");
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&engine_dir);
    }
}
