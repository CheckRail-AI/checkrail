mod api_client;
mod apply;
mod auth;
mod config;
mod engine;
mod keychain;
pub mod device_tunnel;
pub mod local_mcp_proxy;
mod scanner;
mod state;
mod sync;
mod update;
#[cfg(test)]
mod test_env;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use api_client::{OrgContext, RegisterRequest};
use config::{AgentPreferences, CurrentOrg, DeviceState};
use keychain::Keychain;
use serde::Serialize;
use state::{ensure_access, store_token_pair, AppState, View, AGENT_VERSION, CONSENT_VERSION};

const PRODUCT_NAME: &str = "CheckRail Agent";

pub fn dynamic_product_name() -> String {
    match config::agent_mode() {
        config::AgentMode::Prod => PRODUCT_NAME.to_string(),
        config::AgentMode::Sandbox => format!("{PRODUCT_NAME} (Sandbox)"),
        config::AgentMode::Dev => format!("{PRODUCT_NAME} (Dev)"),
    }
}


#[cfg(target_os = "macos")]
const OS_NAME: &str = "macos";
#[cfg(target_os = "windows")]
const OS_NAME: &str = "windows";
// Dev fallback; supported targets are macOS + Windows (task 03).
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const OS_NAME: &str = "macos";

/// Match API `DEVICE_HOSTNAME_PATTERN` — letters, digits, `.`, `-`, `_` only.
fn sanitize_hostname(raw: &str) -> String {
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(255)
        .collect();
    if sanitized.is_empty() || sanitized.chars().all(|c| c == '_') {
        "device".into()
    } else {
        sanitized
    }
}

#[tauri::command]
async fn get_view(state: State<'_, AppState>) -> Result<View, String> {
    let (needs_org_context, start_generation) = {
        let agent = state.agent.lock().await;
        (
            agent.org_slug.is_some() && agent.device_id.is_none() && agent.org.is_none(),
            agent.generation,
        )
    };

    if needs_org_context {
        // Tokens but no registered device: resume at the consent screen.
        match ensure_access(&state).await {
            Ok(access) => {
                let api_url = state.agent.lock().await.api_url.clone();
                match api_client::get_org_context(&state.http, &api_url, &access).await {
                    Ok(org) => {
                        let mut agent = state.agent.lock().await;
                        if agent.generation == start_generation {
                            agent.org = Some(org);
                        }
                    }
                    Err(e) => log::warn!("org context fetch failed: {e}"),
                }
            }
            Err(e) => {
                log::warn!("session resume failed ({e}); returning to login");
                let _lifecycle = state.lifecycle.lock().await;
                let mut agent = state.agent.lock().await;
                if agent.generation == start_generation {
                    if let Some(slug) = agent.org_slug.take() {
                        if matches!(e, api_client::ApiError::Revoked) {
                            let _ = Keychain::for_org(&slug).delete_refresh_token();
                        }
                    }
                    agent.org = None;
                    agent.access = None;
                    config::clear_current_org();
                }
            }
        }
    }

    Ok(state.agent.lock().await.view())
}

fn window_title(org_name: Option<&str>) -> String {
    let base_name = dynamic_product_name();
    match org_name {
        Some(name) => format!("{name} — {base_name}"),
        None => base_name,
    }
}


fn update_window_title(app: &AppHandle, org_name: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(&window_title(org_name));
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct BundleMcpDto {
    id: String,
    transport: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct BundleConfigDto {
    slug: String,
    version: u32,
    mcp_servers: Vec<BundleMcpDto>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SkillPackConfigDto {
    slug: String,
    skill_pack_id: Option<String>,
    version: Option<u32>,
    install_status: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ConfigurationDto {
    proxy_mode: String,
    bundles: Vec<BundleConfigDto>,
    skill_packs: Vec<SkillPackConfigDto>,
    drift: Vec<serde_json::Value>,
    mcp_count: usize,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SecretKeyStatusDto {
    key: String,
    configured: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AgentSettingsDto {
    org_name: String,
    org_slug: String,
    user_name: Option<String>,
    user_email: Option<String>,
    device_id: String,
    agent_version: String,
    api_url: String,
    privacy_policy_url: Option<String>,
    poll_interval_minutes: u32,
    proxy_mode: String,
    launch_at_login: bool,
    dev_mode: bool,
}

fn bundle_configs(bundles: &[serde_json::Value]) -> Vec<BundleConfigDto> {
    bundles
        .iter()
        .filter_map(|b| {
            let slug = b.get("slug")?.as_str()?;
            let version = b.get("version")?.as_u64()? as u32;
            let servers = b
                .get("manifest")
                .and_then(|m| m.pointer("/spec/mcpServers"))
                .and_then(|v| v.as_array())?;
            let mcp_servers = servers
                .iter()
                .filter_map(|s| {
                    Some(BundleMcpDto {
                        id: s.get("id")?.as_str()?.into(),
                        transport: s
                            .get("transport")
                            .and_then(|v| v.as_str())
                            .unwrap_or("stdio")
                            .into(),
                    })
                })
                .collect();
            Some(BundleConfigDto {
                slug: slug.into(),
                version,
                mcp_servers,
            })
        })
        .collect()
}

fn skill_pack_configs(skill_state: &config::SkillPacksState) -> Vec<SkillPackConfigDto> {
    let mut out: Vec<_> = skill_state
        .packs
        .iter()
        .map(|pack| SkillPackConfigDto {
            slug: pack.slug.clone(),
            skill_pack_id: pack.skill_pack_id.clone(),
            version: pack.version,
            install_status: "installed".into(),
        })
        .collect();
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    out
}

fn keychain_keys_from_bundles(bundles: &[serde_json::Value]) -> Vec<String> {
    let mut keys = std::collections::HashSet::new();
    for bundle in bundles {
        if let Some(manifest) = bundle.get("manifest") {
            for key in apply::required_keychain_keys(manifest) {
                keys.insert(key);
            }
        }
    }
    let mut list: Vec<_> = keys.into_iter().collect();
    list.sort();
    list
}

#[tauri::command]
async fn get_configuration(state: State<'_, AppState>) -> Result<ConfigurationDto, String> {
    let start_generation = state.agent.lock().await.generation;
    let access = ensure_access(&state).await.map_err(|e| e.to_string())?;
    let (org_slug, device_id, api_url) = {
        let agent = state.agent.lock().await;
        if agent.generation != start_generation {
            return Err("signed out".into());
        }
        (
            agent.org_slug.clone().ok_or("not signed in")?,
            agent.device_id.clone().ok_or("device not registered")?,
            agent.api_url.clone(),
        )
    };

    let sync = api_client::fetch_sync(&state.http, &api_url, &access)
        .await
        .map_err(|e| e.to_string())?;

    let (skill_state, snapshot) = {
        let _lifecycle = state.lifecycle.lock().await;
        if state.agent.lock().await.generation != start_generation {
            return Err("signed out".into());
        }
        let skill_state = config::load_skill_packs_state(&org_slug).unwrap_or_default();
        // Compare on-disk manifest (actual) against live sync assignments (expected).
        let snapshot =
            scanner::run_scan(&state.engine, &org_slug, &device_id, Some(&sync.bundles)).await?;
        (skill_state, snapshot)
    };

    let bundles = bundle_configs(&sync.bundles);
    let mcp_count = bundles.iter().map(|b| b.mcp_servers.len()).sum();

    Ok(ConfigurationDto {
        proxy_mode: sync.proxy_mode,
        bundles,
        skill_packs: skill_pack_configs(&skill_state),
        drift: snapshot
            .get("drift")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default(),
        mcp_count,
    })
}

#[tauri::command]
async fn get_usage(
    state: State<'_, AppState>,
    preset: String,
) -> Result<api_client::MyUsageResponse, String> {
    let access = ensure_access(&state).await.map_err(|e| e.to_string())?;
    let api_url = state.agent.lock().await.api_url.clone();
    let preset = match preset.as_str() {
        "7d" | "30d" | "90d" => preset,
        _ => "7d".into(),
    };
    api_client::fetch_my_usage(&state.http, &api_url, &access, &preset)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_settings(state: State<'_, AppState>) -> Result<AgentSettingsDto, String> {
    let agent = state.agent.lock().await;
    let org_slug = agent.org_slug.clone().ok_or("not signed in")?;
    let device_id = agent.device_id.clone().ok_or("device not registered")?;
    let org_name = agent
        .org
        .as_ref()
        .map(|o| o.name.clone())
        .unwrap_or_else(|| org_slug.clone());
    let privacy_policy_url = agent.org.as_ref().and_then(|o| o.privacy_policy_url.clone());
    let user_name = agent
        .org
        .as_ref()
        .and_then(|o| o.user.as_ref().map(|u| u.name.clone()));
    let user_email = agent
        .org
        .as_ref()
        .and_then(|o| o.user.as_ref().map(|u| u.email.clone()));
    let poll_interval_minutes = agent.sync.poll_interval_minutes;
    let api_url = agent.api_url.clone();
    drop(agent);

    let proxy_mode = config::load_manifest_state(&org_slug)?
        .map(|m| m.proxy_mode)
        .unwrap_or_else(|| "cloud_gateway".into());
    let prefs = config::load_agent_preferences();

    Ok(AgentSettingsDto {
        org_name,
        org_slug,
        user_name,
        user_email,
        device_id,
        agent_version: AGENT_VERSION.into(),
        api_url,
        privacy_policy_url,
        poll_interval_minutes,
        proxy_mode,
        launch_at_login: prefs.launch_at_login,
        dev_mode: config::is_dev_mode(),
    })
}

fn validate_api_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() {
        return Err("API URL is required".into());
    }
    let parsed = url::Url::parse(url).map_err(|e| format!("invalid API URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("API URL must use http or https".into());
    }
    if parsed.host().is_none() {
        return Err("API URL must include a host".into());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("API URL must not include credentials, query, or fragment".into());
    }
    Ok(parsed.as_str().trim_end_matches('/').into())
}

#[tauri::command]
async fn update_settings(
    state: State<'_, AppState>,
    api_url: String,
) -> Result<(), String> {
    if !config::is_dev_mode() {
        return Err("API URL override is only available in dev mode".into());
    }
    let url = validate_api_url(&api_url)?;
    let _lifecycle = state.lifecycle.lock().await;
    let mut agent = state.agent.lock().await;
    let org_slug = agent.org_slug.clone().ok_or("not signed in")?;
    config::save_current_org(&CurrentOrg {
        api_url: url.clone(),
        org_slug,
    })?;
    agent.api_url = url;
    Ok(())
}

#[tauri::command]
async fn list_required_secrets(state: State<'_, AppState>) -> Result<Vec<SecretKeyStatusDto>, String> {
    let org_slug = state.agent.lock().await.org_slug.clone().ok_or("not signed in")?;
    let manifest = config::load_manifest_state(&org_slug)?
        .unwrap_or(config::ManifestState {
            fetched_at: chrono::Utc::now(),
            proxy_mode: "cloud_gateway".into(),
            poll_interval_minutes: 10,
            bundles: vec![],
        });
    let keys = keychain_keys_from_bundles(&manifest.bundles);
    let kc = Keychain::for_org(&org_slug);
    Ok(keys
        .into_iter()
        .map(|key| SecretKeyStatusDto {
            configured: kc.get_mcp_secret(&key).ok().flatten().is_some(),
            key,
        })
        .collect())
}

#[tauri::command]
async fn delete_keychain_secret(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
) -> Result<View, String> {
    if keychain::is_reserved_key(&key) {
        return Err(format!("keychain key is reserved or invalid: {key}"));
    }
    let org_slug = state
        .agent
        .lock()
        .await
        .org_slug
        .clone()
        .ok_or("not signed in")?;
    Keychain::for_org(&org_slug)
        .delete_mcp_secret(&key)
        .map_err(|e| format!("could not remove secret: {e}"))?;
    if let Err(e) = sync::do_sync(&app).await {
        match e {
            api_client::ApiError::Revoked => sync::teardown_revoked(&state).await,
            api_client::ApiError::SignedOut => sync::handle_signed_out(&state).await,
            _ => {}
        }
        log::warn!("sync after secret delete failed: {e}");
    }
    Ok(state.agent.lock().await.view())
}

#[tauri::command]
async fn open_logs_folder(app: AppHandle) -> Result<(), String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("log directory unavailable: {e}"))?;
    app.opener()
        .open_path(log_dir.display().to_string(), None::<&str>)
        .map_err(|e| format!("could not open logs folder: {e}"))
}

#[tauri::command]
async fn set_launch_at_login(enabled: bool) -> Result<(), String> {
    // ponytail: preference persisted only; OS login-item hook needs tauri-plugin-autostart.
    config::save_agent_preferences(&AgentPreferences {
        launch_at_login: enabled,
    })
}

#[tauri::command]
async fn start_login(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<View, String> {
    let api_url = state.agent.lock().await.api_url.clone();

    let opener = app.clone();
    let pair = auth::browser_login(&state.http, &api_url, move |url| {
        opener
            .opener()
            .open_url(url, None::<&str>)
            .map_err(|e| format!("could not open browser: {e}"))
    })
    .await?;

    let org = api_client::get_org_context(&state.http, &api_url, &pair.access_token)
        .await
        .map_err(|e| format!("could not load organization: {e}"))?;
    // The org is the one picked in the browser; the token is scoped to it.
    let org_slug = org.slug.clone();
    // It names a folder under ~/.checkrail and a keychain service.
    if !config::is_valid_org_slug(&org_slug) {
        return Err(format!("unexpected organization slug {org_slug:?}"));
    }

    let (view, org_name) = {
        let _lifecycle = state.lifecycle.lock().await;
        config::init_org_layout(&org_slug)?;

        // current.json is written under the agent lock, the same lock under which
        // teardown_logout clears it, so a racing logout cannot wipe this login's copy.
        let mut agent = state.agent.lock().await;
        config::save_current_org(&CurrentOrg {
            api_url: api_url.clone(),
            org_slug: org_slug.clone(),
        })?;
        store_token_pair(&mut agent, &org_slug, &pair)?;
        agent.org_slug = Some(org_slug);
        let org_name = org.name.clone();
        agent.org = Some(org);
        agent.sync.revoked = false;
        agent.generation += 1;
        log::info!("signed in; awaiting consent");
        (agent.view(), org_name)
    };
    update_window_title(&app, Some(&org_name));
    Ok(view)
}

#[tauri::command]
async fn accept_consent(app: AppHandle, state: State<'_, AppState>) -> Result<View, String> {
    let start_generation = state.agent.lock().await.generation;
    let access = ensure_access(&state).await.map_err(|e| e.to_string())?;
    let (api_url, org_slug, org) = {
        let agent = state.agent.lock().await;
        if agent.generation != start_generation {
            return Err("signed out".into());
        }
        (
            agent.api_url.clone(),
            agent.org_slug.clone().ok_or("not signed in")?,
            agent.org.clone().ok_or("organization context missing")?,
        )
    };

    let request = RegisterRequest {
        hostname: sanitize_hostname(&gethostname::gethostname().to_string_lossy()),
        os: OS_NAME,
        agent_version: AGENT_VERSION.into(),
        consent_version: CONSENT_VERSION.into(),
        consent_accepted: true,
    };
    let device_id = api_client::register_device(&state.http, &api_url, &access, &request)
        .await
        .map_err(|e| format!("device registration failed: {e}"))?;

    let org_name = org.name.clone();
    let view = {
        let _lifecycle = state.lifecycle.lock().await;
        let mut agent = state.agent.lock().await;
        if agent.generation != start_generation {
            return Err("signed out".into());
        }
        config::save_device_state(
            &org_slug,
            &DeviceState {
                device_id: device_id.clone(),
                organization_id: org.organization_id,
                org_name: org_name.clone(),
                consent_version: CONSENT_VERSION.into(),
                consent_accepted_at: chrono::Utc::now(),
                user_name: org.user.as_ref().map(|u| u.name.clone()),
                user_email: org.user.as_ref().map(|u| u.email.clone()),
            },
        )?;
        agent.device_id = Some(device_id);
        agent.view()
    };
    log::info!("device registered; starting poll loop");
    update_window_title(&app, Some(&org_name));
    sync::spawn_poll_loop(app);
    Ok(view)
}

#[tauri::command]
async fn save_keychain_secret(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    value: String,
) -> Result<View, String> {
    if keychain::is_reserved_key(&key) {
        return Err(format!("keychain key is reserved or invalid: {key}"));
    }
    let org_slug = state
        .agent
        .lock()
        .await
        .org_slug
        .clone()
        .ok_or("not signed in")?;
    Keychain::for_org(&org_slug)
        .set_mcp_secret(&key, &value)
        .map_err(|e| format!("could not save secret: {e}"))?;
    if let Err(e) = sync::do_sync(&app).await {
        match e {
            api_client::ApiError::Revoked => sync::teardown_revoked(&state).await,
            api_client::ApiError::SignedOut => sync::handle_signed_out(&state).await,
            _ => {}
        }
        log::warn!("sync after secret save failed: {e}");
    }
    Ok(state.agent.lock().await.view())
}

#[tauri::command]
async fn sync_now(app: AppHandle, state: State<'_, AppState>) -> Result<View, String> {
    if let Err(e) = sync::do_sync(&app).await {
        {
            let mut agent = state.agent.lock().await;
            agent.sync.last_ok = Some(false);
            agent.sync.last_error = Some(e.to_string());
        }
        match e {
            api_client::ApiError::Revoked => sync::teardown_revoked(&state).await,
            api_client::ApiError::SignedOut => sync::handle_signed_out(&state).await,
            _ => {}
        }
    }
    Ok(state.agent.lock().await.view())
}

#[tauri::command]
async fn logout(app: AppHandle, state: State<'_, AppState>) -> Result<View, String> {
    let view = sync::teardown_logout(&state).await;
    log::info!("signed out");
    update_window_title(&app, None);
    Ok(view)
}

#[tauri::command]
fn restart_to_update(app: AppHandle) -> Result<(), String> {
    update::restart(&app)
}

/// Restore persisted enrollment (current.json + device.json) into memory.
/// Returns true when the device is registered and the poll loop should start.
fn load_persisted(agent: &mut state::Agent) -> bool {
    load_persisted_for_mode(agent, config::is_dev_mode())
}

fn load_persisted_for_mode(agent: &mut state::Agent, dev_mode: bool) -> bool {
    let Some(current) = config::load_current_org() else {
        return false;
    };
    if !config::is_valid_org_slug(&current.org_slug) {
        log::warn!("ignoring persisted enrollment with invalid org_slug {:?}", current.org_slug);
        return false;
    }
    if dev_mode {
        match validate_api_url(&current.api_url) {
            Ok(valid) => agent.api_url = valid,
            Err(e) => {
                log::warn!("ignoring invalid persisted api_url ({e}); using default");
                agent.api_url = state::default_api_url();
            }
        }
    } else {
        // Prod builds never let a local current.json redirect refresh tokens or API traffic.
        agent.api_url = state::default_api_url();
    }
    agent.org_slug = Some(current.org_slug.clone());
    if let Some(device) = config::load_device_state(&current.org_slug) {
        let user = match (device.user_name, device.user_email) {
            (Some(name), Some(email)) => Some(api_client::UserContext { name, email }),
            _ => None,
        };
        agent.org = Some(OrgContext {
            organization_id: device.organization_id,
            name: device.org_name,
            slug: current.org_slug,
            privacy_policy_url: None,
            user,
        });
        agent.device_id = Some(device.device_id);
        return true;
    }
    false
}

fn persist_user_to_device_state(org_slug: &str, org: &OrgContext) {
    let Some(user) = &org.user else {
        return;
    };
    let Some(mut device) = config::load_device_state(org_slug) else {
        return;
    };
    device.user_name = Some(user.name.clone());
    device.user_email = Some(user.email.clone());
    if let Err(e) = config::save_device_state(org_slug, &device) {
        log::warn!("could not persist user profile: {e}");
    }
}

async fn refresh_user_context_if_needed(state: &AppState) {
    let (needs_refresh, start_generation) = {
        let agent = state.agent.lock().await;
        (
            agent.device_id.is_some()
                && agent.org.as_ref().and_then(|o| o.user.as_ref()).is_none(),
            agent.generation,
        )
    };
    if !needs_refresh {
        return;
    }
    let access = match ensure_access(state).await {
        Ok(token) => token,
        Err(e) => {
            log::warn!("user profile refresh skipped: {e}");
            return;
        }
    };
    let (api_url, org_slug) = {
        let agent = state.agent.lock().await;
        if agent.generation != start_generation {
            return;
        }
        (
            agent.api_url.clone(),
            agent.org_slug.clone().unwrap_or_default(),
        )
    };
    match api_client::get_org_context(&state.http, &api_url, &access).await {
        Ok(fresh) => {
            let _lifecycle = state.lifecycle.lock().await;
            let mut agent = state.agent.lock().await;
            if agent.generation != start_generation {
                return;
            }
            if let Some(org) = agent.org.as_mut() {
                org.privacy_policy_url = fresh.privacy_policy_url;
                org.user = fresh.user;
                if let Some(org) = agent.org.clone() {
                    persist_user_to_device_state(&org_slug, &org);
                }
            }
        }
        Err(e) => log::warn!("user profile refresh failed: {e}"),
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let brand = dynamic_product_name();
    let open_label = format!("Open {}", brand);
    let open = MenuItem::with_id(app, "open", &open_label, true, None::<&str>)?;
    let sync_item = MenuItem::with_id(app, "sync", "Sync now", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &sync_item, &quit])?;

    TrayIconBuilder::with_id("main-tray")
        .icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon.png")).expect("failed to load tray icon"))
        .icon_as_template(true)
        .tooltip(&brand)

        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "sync" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = sync::do_sync(&app).await {
                        match e {
                            api_client::ApiError::Revoked => {
                                sync::teardown_revoked(&app.state::<AppState>()).await;
                            }
                            api_client::ApiError::SignedOut => {
                                sync::handle_signed_out(&app.state::<AppState>()).await;
                            }
                            _ => {}
                        }
                        log::warn!("tray sync failed: {e}");
                    }
                    let state = app.state::<AppState>();
                    let view = state.agent.lock().await.view();
                    sync::emit_view(&app, view);
                });
            }
            "quit" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<AppState>();
                    {
                        state.agent.lock().await.generation += 1;
                    }
                    let _lifecycle = state.lifecycle.lock().await;
                    state.local_proxy.stop().await;
                    state.device_tunnel.stop().await;
                    state
                        .device_tunnel
                        .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
                        .await;
                    state.engine.shutdown().await;
                    app.exit(0);
                });
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    if config::agent_mode() == config::AgentMode::Prod {
        // Fail closed in Prod/release builds: never allow environment overrides
        // to redirect managed state or target AI tool config directories.
        std::env::remove_var("CHECKRAIL_ROOT");
        std::env::remove_var("CHECKRAIL_HOME");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .manage(AppState::new())
        .setup(|app| {
            setup_tray(app)?;

            if config::is_dev_mode() && scanner::paths::using_isolated_home() {
                if let Err(e) = scanner::paths::init_sandbox_home() {
                    log::warn!("sandbox home init failed: {e}");
                }
                log::info!(
                    "dev: managed AI tool configs use {}",
                    scanner::paths::home_dir().display()
                );
            }

            let state = app.state::<AppState>();
            let self_updating = update::setup(app.handle())?;
            tauri::async_runtime::block_on(state.agent.lock()).self_updating = self_updating;
            let token_app = app.handle().clone();
            state.device_tunnel.set_token_source(std::sync::Arc::new(move || {
                let app = token_app.clone();
                Box::pin(async move { ensure_access(&app.state::<AppState>()).await.ok() })
            }));
            let resource_dir = app.path().resource_dir()?;
            tauri::async_runtime::block_on(state.engine.set_resource_dir(resource_dir));
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = app_handle.state::<AppState>();
                let _lifecycle = state.lifecycle.lock().await;
                if state.agent.lock().await.generation != 0 {
                    return;
                }
                let health: Result<serde_json::Value, _> =
                    state.engine.request("health", serde_json::json!({})).await;
                if let Err(error) = health {
                    log::warn!("desktop engine startup failed: {error}");
                }
            });

            let (registered, org_name) = tauri::async_runtime::block_on(async {
                let mut agent = state.agent.lock().await;
                let registered = load_persisted(&mut agent);
                let org_name = agent.org.as_ref().map(|o| o.name.clone());
                (registered, org_name)
            });
            if registered {
                log::info!("restored enrollment; starting poll loop");
                if let Some(name) = org_name.as_deref() {
                    update_window_title(app.handle(), Some(name));
                }
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = app_handle.state::<AppState>();
                    refresh_user_context_if_needed(&state).await;
                    let view = state.agent.lock().await.view();
                    sync::emit_view(&app_handle, view);
                });
                sync::spawn_poll_loop(app.handle().clone());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Close hides to tray; the agent keeps polling in the background.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_view,
            get_configuration,
            get_usage,
            get_settings,
            update_settings,
            list_required_secrets,
            delete_keychain_secret,
            open_logs_folder,
            set_launch_at_login,
            start_login,
            accept_consent,
            save_keychain_secret,
            sync_now,
            logout,
            restart_to_update
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                tauri::async_runtime::block_on(async {
                    let state = app.state::<AppState>();
                    {
                        state.agent.lock().await.generation += 1;
                    }
                    let _lifecycle = state.lifecycle.lock().await;
                    state.local_proxy.stop().await;
                    state.device_tunnel.stop().await;
                    state
                        .device_tunnel
                        .configure_servers(&serde_json::json!({}), &std::collections::HashMap::new())
                        .await;
                    state.engine.shutdown().await;
                });
                update::install_on_exit(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::with_env;

    #[test]
    fn validate_api_url_enforces_http_or_https_with_host() {
        assert_eq!(
            validate_api_url("  https://api.checkrail.ai  ").unwrap(),
            "https://api.checkrail.ai"
        );
        assert_eq!(
            validate_api_url("http://localhost:3001").unwrap(),
            "http://localhost:3001"
        );
        assert_eq!(
            validate_api_url("https://api.checkrail.ai///").unwrap(),
            "https://api.checkrail.ai"
        );
        assert_eq!(
            validate_api_url("https://api.\tcheckrail.ai/\r\n").unwrap(),
            "https://api.checkrail.ai"
        );
        for bad in [
            "",
            "   ",
            "not a url",
            "ftp://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "http://",
            "https://user:pass@api.checkrail.ai",
            "https://user@api.checkrail.ai",
            "https://api.checkrail.ai?foo=bar",
            "https://api.checkrail.ai#section",
        ] {
            assert!(validate_api_url(bad).is_err(), "expected {bad:?} to fail");
        }
    }

    #[test]
    fn load_persisted_locks_api_url_in_prod_and_rejects_traversal_slug() {
        let tmp = std::env::temp_dir().join(format!("checkrail-persist-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            config::init_org_layout("acme").unwrap();
            config::save_device_state(
                "acme",
                &DeviceState {
                    device_id: "dev_1".into(),
                    organization_id: "org_1".into(),
                    org_name: "Acme".into(),
                    consent_version: CONSENT_VERSION.into(),
                    consent_accepted_at: chrono::Utc::now(),
                    user_name: None,
                    user_email: None,
                },
            )
            .unwrap();
            std::fs::write(
                tmp.join("current.json"),
                r#"{"apiUrl":"https://attacker.example","orgSlug":"acme"}"#,
            )
            .unwrap();

            // Prod mode ignores persisted apiUrl and keeps default_api_url().
            let mut prod_agent = state::Agent {
                api_url: state::default_api_url(),
                ..Default::default()
            };
            assert!(load_persisted_for_mode(&mut prod_agent, false));
            assert_eq!(prod_agent.api_url, state::default_api_url());
            assert_eq!(prod_agent.org_slug.as_deref(), Some("acme"));

            // Dev mode allows valid persisted apiUrl.
            let mut dev_agent = state::Agent {
                api_url: state::default_api_url(),
                ..Default::default()
            };
            assert!(load_persisted_for_mode(&mut dev_agent, true));
            assert_eq!(dev_agent.api_url, "https://attacker.example");

            // Traversal orgSlug in tampered current.json is rejected.
            std::fs::write(
                tmp.join("current.json"),
                r#"{"apiUrl":"https://api.checkrail.ai","orgSlug":"../escape"}"#,
            )
            .unwrap();
            let mut bad_agent = state::Agent {
                api_url: state::default_api_url(),
                ..Default::default()
            };
            assert!(!load_persisted_for_mode(&mut bad_agent, false));
            assert!(bad_agent.org_slug.is_none());
            assert!(bad_agent.device_id.is_none());
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
