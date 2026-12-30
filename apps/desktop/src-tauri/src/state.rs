//! In-memory agent state + the view model sent to the React UI.
//!
//! Token storage contract (ADR-0003): refresh token lives in the OS keychain
//! only; the access token is held in memory and never persisted.

use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::Mutex;

use crate::api_client::{self, ApiError, OrgContext};
use crate::keychain::{Keychain, REFRESH_TOKEN_KEY};

pub const CONSENT_VERSION: &str = "2026-10-22";
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn default_api_url() -> String {
    match crate::config::agent_mode() {
        crate::config::AgentMode::Prod => {
            option_env!("CHECKRAIL_PROD_API_URL")
                .unwrap_or("https://api.checkrail.ai")
                .into()
        }
        crate::config::AgentMode::Sandbox => {
            std::env::var("CHECKRAIL_API_URL").unwrap_or_else(|_| {
                option_env!("CHECKRAIL_SANDBOX_API_URL")
                    .unwrap_or("https://sandbox-api.checkrail.ai")
                    .into()
            })
        }
        crate::config::AgentMode::Dev => {
            std::env::var("CHECKRAIL_API_URL").unwrap_or_else(|_| "http://localhost:3001".into())
        }
    }
}



pub struct AccessToken {
    pub token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Default, Clone)]
pub struct SyncStatus {
    pub last_sync_at: Option<DateTime<Utc>>,
    pub last_ok: Option<bool>,
    pub last_error: Option<String>,
    pub poll_interval_minutes: u32,
    pub bundle_count: usize,
    pub applied_count: usize,
    pub pending_secrets: Vec<String>,
    pub revoked: bool,
}

/// A downloaded update, waiting for the agent to stop.
#[derive(Clone)]
pub struct AgentUpdate {
    pub version: String,
    pub asks_admin: bool,
}

#[derive(Default)]
pub struct Agent {
    pub api_url: String,
    pub org_slug: Option<String>,
    pub org: Option<OrgContext>,
    pub access: Option<AccessToken>,
    pub device_id: Option<String>,
    pub sync: SyncStatus,
    /// Release of the server, from the last heartbeat.
    pub server_version: Option<String>,
    /// This build can update itself (see `update.rs`).
    pub self_updating: bool,
    pub update_ready: Option<AgentUpdate>,
    /// Bumped on login/logout; running poll loops exit when it changes.
    pub generation: u64,
}

use crate::device_tunnel::TunnelManager;
use crate::engine::EngineSupervisor;
use crate::local_mcp_proxy::ProxyManager;

pub fn default_gateway_url() -> String {
    match crate::config::agent_mode() {
        crate::config::AgentMode::Prod => {
            option_env!("CHECKRAIL_PROD_GATEWAY_URL")
                .unwrap_or("https://gateway.checkrail.ai")
                .into()
        }
        crate::config::AgentMode::Sandbox => {
            std::env::var("CHECKRAIL_GATEWAY_URL").unwrap_or_else(|_| {
                option_env!("CHECKRAIL_SANDBOX_GATEWAY_URL")
                    .unwrap_or("https://sandbox-gateway.checkrail.ai")
                    .into()
            })
        }
        crate::config::AgentMode::Dev => {
            std::env::var("CHECKRAIL_GATEWAY_URL").unwrap_or_else(|_| "http://localhost:3002".into())
        }
    }
}



/// Shared runtime state.
///
/// Lock hierarchy: `refresh` → `lifecycle` → `agent`. Never take `refresh`
/// while holding `lifecycle` or `agent`, and never hold `agent` across network
/// I/O or `lifecycle.lock()`.
pub struct AppState {
    pub agent: Mutex<Agent>,
    /// Single-flight for the refresh-token grant. Refresh tokens rotate, and the
    /// API revokes the whole device token chain when a rotated token is
    /// presented again, so two concurrent refreshes would sign the device out.
    pub refresh: Mutex<()>,
    /// Serializes non-network mutating lifecycle work (engine apply/scan,
    /// service start/stop, org state file writes, logout/revocation teardown)
    /// so teardown never races an in-flight sync.
    pub lifecycle: Mutex<()>,
    pub http: reqwest::Client,
    pub engine: EngineSupervisor,
    pub local_proxy: ProxyManager,
    pub device_tunnel: TunnelManager,
    pub updates: crate::update::Updates,
}

impl AppState {
    pub fn new() -> Self {
        let http = reqwest::Client::new();
        Self {
            agent: Mutex::new(Agent {
                api_url: default_api_url(),
                sync: SyncStatus {
                    poll_interval_minutes: 10,
                    ..Default::default()
                },
                ..Default::default()
            }),
            refresh: Mutex::new(()),
            lifecycle: Mutex::new(()),
            http: http.clone(),
            engine: EngineSupervisor::new(),
            local_proxy: ProxyManager::new(http.clone()),
            device_tunnel: TunnelManager::new(),
            updates: Default::default(),
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OrgDto {
    pub name: String,
    pub slug: String,
    pub privacy_policy_url: Option<String>,
    pub consent_version: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusDto {
    pub org_slug: String,
    pub org_name: String,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub device_id: String,
    pub last_sync_at: Option<DateTime<Utc>>,
    pub last_sync_ok: Option<bool>,
    pub last_error: Option<String>,
    pub poll_interval_minutes: u32,
    pub bundle_count: usize,
    pub applied_count: usize,
    pub pending_secrets: Vec<String>,
    pub access_revoked: bool,
    pub agent_version: String,
    pub update: Option<UpdateDto>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDto {
    pub version: String,
    pub state: UpdateState,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum UpdateState {
    /// Someone else sends out this build; the agent can only say so.
    Notice,
    /// This build updates itself, but has not downloaded the update yet.
    Waiting,
    /// Downloaded; installs when the agent stops.
    Ready,
    /// Downloaded; installing needs an administrator, so only on request.
    ReadyAsksAdmin,
}

#[derive(Serialize, Clone)]
#[serde(tag = "screen", rename_all = "lowercase")]
pub enum View {
    Login,
    Consent { org: OrgDto },
    Secrets { keys: Vec<String>, status: StatusDto },
    Status { status: StatusDto },
}

impl Agent {
    fn update(&self) -> Option<UpdateDto> {
        if let Some(ready) = &self.update_ready {
            return Some(UpdateDto {
                version: ready.version.clone(),
                state: if ready.asks_admin { UpdateState::ReadyAsksAdmin } else { UpdateState::Ready },
            });
        }
        let version = self.server_version.clone().filter(|v| crate::update::is_newer(v, AGENT_VERSION))?;
        let state = if self.self_updating { UpdateState::Waiting } else { UpdateState::Notice };
        Some(UpdateDto { version, state })
    }

    pub fn view(&self) -> View {
        let Some(org_slug) = &self.org_slug else {
            return View::Login;
        };
        match (&self.device_id, &self.org) {
            (Some(device_id), org) => {
                let status = StatusDto {
                    org_slug: org_slug.clone(),
                    org_name: org
                        .as_ref()
                        .map(|o| o.name.clone())
                        .unwrap_or_else(|| org_slug.clone()),
                    user_name: org.as_ref().and_then(|o| o.user.as_ref().map(|u| u.name.clone())),
                    user_email: org
                        .as_ref()
                        .and_then(|o| o.user.as_ref().map(|u| u.email.clone())),
                    device_id: device_id.clone(),
                    last_sync_at: self.sync.last_sync_at,
                    last_sync_ok: self.sync.last_ok,
                    last_error: self.sync.last_error.clone(),
                    poll_interval_minutes: self.sync.poll_interval_minutes,
                    bundle_count: self.sync.bundle_count,
                    applied_count: self.sync.applied_count,
                    pending_secrets: self.sync.pending_secrets.clone(),
                    access_revoked: self.sync.revoked,
                    agent_version: AGENT_VERSION.into(),
                    update: self.update(),
                };
                if !self.sync.pending_secrets.is_empty() {
                    return View::Secrets {
                        keys: self.sync.pending_secrets.clone(),
                        status,
                    };
                }
                View::Status { status }
            }
            (None, Some(org)) => View::Consent {
                org: OrgDto {
                    name: org.name.clone(),
                    slug: org.slug.clone(),
                    privacy_policy_url: org.privacy_policy_url.clone(),
                    consent_version: CONSENT_VERSION.into(),
                },
            },
            (None, None) => View::Login,
        }
    }
}

/// Return a valid access token, refreshing via the keychain refresh token
/// when expired (rotates: new refresh token written back to the keychain).
pub async fn ensure_access(state: &AppState) -> Result<String, ApiError> {
    if let Some(token) = valid_access(&*state.agent.lock().await) {
        return Ok(token);
    }

    // Only one refresh in flight; callers that queued here reuse its result.
    let _refresh = state.refresh.lock().await;
    let (start_generation, api_url, org_slug) = {
        let agent = state.agent.lock().await;
        if let Some(token) = valid_access(&agent) {
            return Ok(token);
        }

        let org_slug = agent
            .org_slug
            .clone()
            .ok_or(ApiError::SignedOut)?;
        (agent.generation, agent.api_url.clone(), org_slug)
    };

    let keychain = Keychain::for_org(&org_slug);
    let refresh = keychain
        .get(REFRESH_TOKEN_KEY)
        .map_err(ApiError::Network)?
        .ok_or(ApiError::SignedOut)?;

    let pair = match api_client::refresh_tokens(&state.http, &api_url, &refresh).await {
        Ok(pair) => pair,
        Err(e) => {
            if matches!(e, ApiError::Revoked) {
                let mut agent = state.agent.lock().await;
                if agent.generation == start_generation {
                    agent.sync.revoked = true;
                }
            }
            return Err(e);
        }
    };

    // Serialize keychain rotation against logout/revocation teardown so a stale
    // refresh cannot re-write a refresh token after logout deleted it.
    let _lifecycle = state.lifecycle.lock().await;
    let mut agent = state.agent.lock().await;
    if agent.generation != start_generation {
        return Err(ApiError::SignedOut);
    }

    keychain
        .set(REFRESH_TOKEN_KEY, &pair.refresh_token)
        .map_err(ApiError::Network)?;
    agent.access = Some(AccessToken {
        token: pair.access_token.clone(),
        expires_at: Utc::now() + chrono::Duration::seconds(pair.expires_in as i64),
    });
    agent.sync.revoked = false;
    Ok(pair.access_token)
}

fn valid_access(agent: &Agent) -> Option<String> {
    agent
        .access
        .as_ref()
        .filter(|a| a.expires_at > Utc::now() + chrono::Duration::seconds(30))
        .map(|a| a.token.clone())
}

pub fn store_token_pair(agent: &mut Agent, org_slug: &str, pair: &api_client::TokenPair) -> Result<(), String> {
    Keychain::for_org(org_slug).set(REFRESH_TOKEN_KEY, &pair.refresh_token)?;
    agent.access = Some(AccessToken {
        token: pair.access_token.clone(),
        expires_at: Utc::now() + chrono::Duration::seconds(pair.expires_in as i64),
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_shown_only_when_the_server_is_newer() {
        let mut agent = Agent::default();
        assert_eq!(agent.update(), None, "an older server sends no version");
        agent.server_version = Some(AGENT_VERSION.into());
        assert_eq!(agent.update(), None);

        let shown = |agent: &Agent| agent.update().map(|u| (u.version, u.state));
        agent.server_version = Some("999.0.0".into());
        assert_eq!(shown(&agent), Some(("999.0.0".into(), UpdateState::Notice)));
        agent.self_updating = true;
        assert_eq!(shown(&agent), Some(("999.0.0".into(), UpdateState::Waiting)));
        agent.update_ready = Some(AgentUpdate { version: "998.0.0".into(), asks_admin: false });
        assert_eq!(shown(&agent), Some(("998.0.0".into(), UpdateState::Ready)));
        agent.update_ready = Some(AgentUpdate { version: "998.0.0".into(), asks_admin: true });
        assert_eq!(shown(&agent), Some(("998.0.0".into(), UpdateState::ReadyAsksAdmin)));
    }

    #[tokio::test]
    async fn missing_refresh_token_returns_signed_out_not_revoked() {
        crate::keychain::use_shared_mock_store();
        let state = AppState::new();
        {
            let mut agent = state.agent.lock().await;
            agent.org_slug = Some("missing-token-org".into());
            agent.device_id = Some("dev_1".into());
        }
        let err = ensure_access(&state).await.unwrap_err();
        assert!(matches!(err, ApiError::SignedOut), "got {err:?}");
        assert!(!state.agent.lock().await.sync.revoked);
    }

    /// Mock `/oauth/token`: answers every request with `status`/`body` after a
    /// short delay (so concurrent callers overlap) and counts requests.
    async fn mock_token_endpoint(
        status: &'static str,
        body: &'static str,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let counter = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let counter = counter.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let _ = stream.read(&mut buf).await;
                    counter.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });
        (url, hits)
    }

    #[tokio::test]
    async fn heartbeat_reads_the_server_version_and_survives_servers_without_one() {
        for (body, expected) in [
            (r#"{"ok":true,"serverVersion":"0.3.0"}"#, Some("0.3.0")),
            (r#"{"ok":true}"#, None),
            ("not json", None),
        ] {
            let (url, _) = mock_token_endpoint("200 OK", body).await;
            let version = api_client::heartbeat(&reqwest::Client::new(), &url, "at", AGENT_VERSION).await;
            assert_eq!(version.unwrap().as_deref(), expected);
        }
    }

    async fn expired_session(state: &AppState, org: &str, api_url: String) {
        crate::keychain::use_shared_mock_store();
        Keychain::for_org(org).set(REFRESH_TOKEN_KEY, "rt_old").unwrap();
        let mut agent = state.agent.lock().await;
        agent.api_url = api_url;
        agent.org_slug = Some(org.into());
        agent.device_id = Some("dev_1".into());
        agent.access = Some(AccessToken {
            token: "expired".into(),
            expires_at: Utc::now() - chrono::Duration::seconds(1),
        });
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_ensure_access_refreshes_once() {
        let (url, hits) = mock_token_endpoint(
            "200 OK",
            r#"{"access_token":"at_new","refresh_token":"rt_new","expires_in":900}"#,
        )
        .await;
        let state = AppState::new();
        expired_session(&state, "single-flight-org", url).await;

        let results = futures::future::join_all((0..4).map(|_| ensure_access(&state))).await;

        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1, "exactly one refresh request");
        for r in results {
            assert_eq!(r.unwrap(), "at_new");
        }
        assert_eq!(
            Keychain::for_org("single-flight-org").get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
            Some("rt_new")
        );
    }

    #[tokio::test]
    async fn invalid_grant_on_refresh_is_signed_out() {
        let (url, _) = mock_token_endpoint("400 Bad Request", r#"{"error":"invalid_grant"}"#).await;
        let state = AppState::new();
        expired_session(&state, "invalid-grant-org", url).await;
        let err = ensure_access(&state).await.unwrap_err();
        assert!(matches!(err, ApiError::SignedOut), "got {err:?}");
        assert!(!state.agent.lock().await.sync.revoked);
    }

    #[tokio::test]
    async fn refresh_revocation_and_other_400s_are_not_signed_out() {
        let (url, _) = mock_token_endpoint("403 Forbidden", r#"{"error":"access_revoked"}"#).await;
        let state = AppState::new();
        expired_session(&state, "revoked-refresh-org", url).await;
        assert!(matches!(ensure_access(&state).await.unwrap_err(), ApiError::Revoked));

        let (url, _) = mock_token_endpoint("400 Bad Request", r#"{"error":"invalid_request"}"#).await;
        let state = AppState::new();
        expired_session(&state, "bad-request-org", url).await;
        assert!(matches!(ensure_access(&state).await.unwrap_err(), ApiError::Http(400, _)));
    }
}
