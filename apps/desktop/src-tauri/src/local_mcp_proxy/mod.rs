//! Local MCP proxy (task 08 phase 1) — routes org-managed MCP via 127.0.0.1.
//!
//! ponytail: Streamable HTTP POST JSON-RPC to `/{mcpServerId}`; stdio upstreams
//! are spawned on first use. Upgrade path: SSE session handling, connection pool.

mod events;
mod server;
mod upstream;

pub use events::EventBatcher;
pub use upstream::{parse_upstream_servers, UpstreamPool, UpstreamServer};

use base64::Engine as _;
use rand::RngCore;
use server::{build_router, ProxySharedState};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::config::{self, ProxyState};

pub fn generate_proxy_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub struct ProxyManager {
    inner: Mutex<Option<RunningProxy>>,
    shared: Arc<ProxySharedState>,
    events: Arc<EventBatcher>,
}

struct RunningProxy {
    port: u16,
    shutdown: tokio::sync::watch::Sender<bool>,
}

impl ProxyManager {
    pub fn new(http: reqwest::Client) -> Self {
        let events = EventBatcher::new(http.clone());
        let shared = ProxySharedState::new(Arc::clone(&events));
        Self {
            inner: Mutex::new(None),
            shared,
            events,
        }
    }

    /// Background tasks that require a Tokio runtime (call from poll loop / async setup).
    pub fn ensure_background_tasks(&self) {
        self.events.ensure_flush_loop();
    }

    pub fn shared(&self) -> Arc<ProxySharedState> {
        Arc::clone(&self.shared)
    }

    pub fn events(&self) -> Arc<EventBatcher> {
        Arc::clone(&self.events)
    }

    pub async fn current_port(&self) -> Option<u16> {
        self.inner.lock().await.as_ref().map(|r| r.port)
    }

    pub async fn current_token(&self) -> Option<String> {
        self.shared.current_token().await
    }

    pub async fn set_api_credentials(&self, api_url: String, access_token: String) {
        self.events.set_api_config(api_url, access_token).await;
    }

    pub async fn configure_servers(
        &self,
        merged_manifest: &serde_json::Value,
        env_secrets: &std::collections::HashMap<String, String>,
        servers_with_deny_rules: &[String],
    ) {
        let servers = without_policy_servers(
            parse_upstream_servers(merged_manifest, env_secrets),
            servers_with_deny_rules,
        );
        self.shared.set_servers(servers).await;
    }

    /// Start or restart the proxy; returns the listen port.
    pub async fn ensure_running(&self, org_slug: &str) -> Result<u16, String> {
        if let Some(port) = self.current_port().await {
            return Ok(port);
        }

        // A fresh token on every start: while the agent is down, another local user
        // can bind the old port, so the token client configs still carry must not
        // work against the next listener. sync re-applies configs with the live token.
        let preferred = config::load_proxy_state(org_slug).map(|s| s.port);
        let token = generate_proxy_token();

        let (port, shutdown_tx) =
            start_listener(preferred, token, Arc::clone(&self.shared)).await?;
        config::save_proxy_state(org_slug, &ProxyState { port, token: None })?;

        *self.inner.lock().await = Some(RunningProxy {
            port,
            shutdown: shutdown_tx,
        });

        log::info!("local MCP proxy listening on 127.0.0.1:{port}");
        Ok(port)
    }

    pub async fn stop(&self) {
        // Clear auth/listener config and servers BEFORE resetting stdio sessions so
        // no in-flight request can authenticate or spawn an orphaned child during teardown.
        self.shared.clear_listener_config().await;
        if let Some(running) = self.inner.lock().await.take() {
            let _ = running.shutdown.send(true);
            log::info!("local MCP proxy stopped");
        }
        self.shared.clear_servers().await;
        self.events.clear_api_config().await;
    }
}

async fn bind_listener(preferred: Option<u16>) -> Result<tokio::net::TcpListener, String> {
    if let Some(port) = preferred {
        match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await {
            Ok(listener) => return Ok(listener),
            Err(e) => {
                log::warn!("preferred proxy port {port} unavailable ({e}); allocating new port");
            }
        }
    }
    tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .map_err(|e| format!("bind proxy: {e}"))
}

async fn start_listener(
    preferred: Option<u16>,
    token: String,
    state: Arc<ProxySharedState>,
) -> Result<(u16, tokio::sync::watch::Sender<bool>), String> {
    let listener = bind_listener(preferred).await?;
    let port = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();

    state.set_listener_config(port, token).await;
    let app = build_router(state);
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    tokio::spawn(async move {
        let server = axum::serve(listener, app.into_make_service());
        let graceful = server.with_graceful_shutdown(async move {
            let mut rx = shutdown_rx;
            loop {
                if *rx.borrow() {
                    break;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        });
        if let Err(e) = graceful.await {
            log::error!("local MCP proxy server error: {e}");
        }
    });

    Ok((port, shutdown_tx))
}

#[cfg(test)]
mod tests {
    use super::upstream::UpstreamServer;
    use super::*;
    use std::collections::HashMap;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn mock_upstream() -> (u16, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16384];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let id = if req.contains("tools/call") {
                        "3"
                    } else {
                        "2"
                    };
                    let result = if req.contains("tools/call") {
                        r#"{"content":[{"type":"text","text":"ok"}]}"#
                    } else {
                        r#"{"tools":[{"name":"echo","description":"echo"}]}"#
                    };
                    let body = format!(
                        r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#
                    );
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        (port, handle)
    }

    async fn setup_test_proxy() -> (u16, String, tokio::sync::watch::Sender<bool>, tokio::task::JoinHandle<()>) {
        let (upstream_port, upstream) = mock_upstream().await;
        let http = reqwest::Client::new();
        let events = EventBatcher::new(http.clone());
        let shared = ProxySharedState::new(Arc::clone(&events));

        let mut servers = HashMap::new();
        servers.insert(
            "mock".into(),
            UpstreamServer {
                id: "mock".into(),
                transport: "http".into(),
                command: None,
                args: vec![],
                env: HashMap::new(),
                url: Some(format!("http://127.0.0.1:{upstream_port}/")),
                headers: HashMap::new(),
                oauth: false,
            },
        );
        shared.set_servers(servers).await;

        let token = generate_proxy_token();
        let (port, shutdown) = start_listener(None, token.clone(), shared).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        (port, token, shutdown, upstream)
    }

    #[tokio::test]
    async fn proxy_forwards_http_upstream_with_valid_auth_and_headers() {
        let (port, token, _shutdown, _upstream) = setup_test_proxy().await;
        let client = reqwest::Client::new();
        let res = client
            .post(format!("http://127.0.0.1:{port}/mock"))
            .bearer_auth(&token)
            .header("content-type", "application/json")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
            .send()
            .await
            .unwrap();
        assert!(res.status().is_success(), "got {}", res.status());
        let body: serde_json::Value = res.json().await.unwrap();
        assert!(body.get("result").is_some());
    }

    #[tokio::test]
    async fn proxy_rejects_missing_and_wrong_bearer_token() {
        let (port, _token, _shutdown, _upstream) = setup_test_proxy().await;
        let client = reqwest::Client::new();

        let missing = client
            .post(format!("http://127.0.0.1:{port}/mock"))
            .header("content-type", "application/json")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(missing.status(), reqwest::StatusCode::UNAUTHORIZED);

        let wrong = client
            .post(format!("http://127.0.0.1:{port}/mock"))
            .bearer_auth("wrong-token")
            .header("content-type", "application/json")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn proxy_rejects_bad_host_header() {
        let (port, token, _shutdown, _upstream) = setup_test_proxy().await;
        let body = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#;
        for bad_host in [
            format!("evil.example:{port}"),
            format!("localhost.evil.example:{port}"),
            "127.0.0.1:9999".to_string(),
            "127.0.0.1".to_string(),
        ] {
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            let raw = format!(
                "POST /mock HTTP/1.1\r\nHost: {bad_host}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(raw.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            stream.read_to_end(&mut resp).await.unwrap();
            let text = String::from_utf8_lossy(&resp);
            assert!(
                text.starts_with("HTTP/1.1 400"),
                "expected 400 for Host {bad_host}, got: {text}"
            );
        }
    }

    #[tokio::test]
    async fn proxy_rejects_origin_and_cross_site_sec_fetch_site() {
        let (port, token, _shutdown, _upstream) = setup_test_proxy().await;
        let client = reqwest::Client::new();

        let with_origin = client
            .post(format!("http://127.0.0.1:{port}/mock"))
            .bearer_auth(&token)
            .header("origin", "https://evil.example")
            .header("content-type", "application/json")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(with_origin.status(), reqwest::StatusCode::FORBIDDEN);

        for site in ["cross-site", "same-site", "same-origin"] {
            let res = client
                .post(format!("http://127.0.0.1:{port}/mock"))
                .bearer_auth(&token)
                .header("sec-fetch-site", site)
                .header("content-type", "application/json")
                .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN, "site={site}");
        }
    }

    #[tokio::test]
    async fn proxy_rejects_non_post_and_non_json() {
        let (port, token, _shutdown, _upstream) = setup_test_proxy().await;
        let client = reqwest::Client::new();

        let get_res = client
            .get(format!("http://127.0.0.1:{port}/mock"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(get_res.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

        let text_plain = client
            .post(format!("http://127.0.0.1:{port}/mock"))
            .bearer_auth(&token)
            .header("content-type", "text/plain")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(
            text_plain.status(),
            reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE
        );

        let no_ct = client
            .post(format!("http://127.0.0.1:{port}/mock"))
            .bearer_auth(&token)
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(no_ct.status(), reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }

    #[test]
    fn restart_issues_a_fresh_token_and_never_persists_it() {
        let tmp = std::env::temp_dir().join(format!("checkrail-proxy-token-{}", std::process::id()));
        crate::test_env::with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let proxy = ProxyManager::new(reqwest::Client::new());
                proxy.ensure_running("acme").await.unwrap();
                let first = proxy.current_token().await.unwrap();
                proxy.stop().await;
                proxy.ensure_running("acme").await.unwrap();
                let second = proxy.current_token().await.unwrap();
                proxy.stop().await;
                assert_ne!(first, second);
                assert!(config::load_proxy_state("acme").unwrap().token.is_none());
            });
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

/// Fail closed (ADR-0021 §2): this proxy cannot evaluate tool policy, so a server
/// with any deny rule is not served here at all (its proxy URL answers 404).
fn without_policy_servers<T>(
    mut servers: std::collections::HashMap<String, T>,
    servers_with_deny_rules: &[String],
) -> std::collections::HashMap<String, T> {
    for id in servers_with_deny_rules {
        if servers.remove(id).is_some() {
            log::warn!("local MCP proxy: not serving {id}, it has tool policy deny rules");
        }
    }
    servers
}

#[cfg(test)]
mod policy_tests {
    use super::without_policy_servers;
    use std::collections::HashMap;

    #[test]
    fn servers_with_deny_rules_are_not_served() {
        let servers = HashMap::from([("jira".to_string(), 1), ("github".to_string(), 2)]);
        let kept = without_policy_servers(servers, &["jira".to_string(), "absent".to_string()]);
        assert_eq!(kept.keys().collect::<Vec<_>>(), vec!["github"]);
    }
}
