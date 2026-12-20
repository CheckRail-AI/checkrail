//! Agent-initiated WebSocket to gateway `/tunnel` — relays stdio and credentialed HTTP JSON-RPC.

use std::collections::HashMap;
use std::sync::Arc;

use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use tokio::sync::{Mutex, RwLock};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};

use crate::local_mcp_proxy::{parse_upstream_servers, UpstreamPool, UpstreamServer};

/// Yields a current access token (refreshing it when needed), or None when there is none.
pub type TokenSource = Arc<dyn Fn() -> BoxFuture<'static, Option<String>> + Send + Sync>;

pub struct TunnelManager {
    pool: Arc<UpstreamPool>,
    servers: Arc<RwLock<HashMap<String, UpstreamServer>>>,
    /// The running tunnel loop and the WebSocket URL it serves.
    task: Mutex<Option<(String, tokio::task::JoinHandle<()>)>>,
    token_source: std::sync::Mutex<Option<TokenSource>>,
}

impl TunnelManager {
    pub fn new() -> Self {
        Self {
            pool: Arc::new(UpstreamPool::new()),
            servers: Arc::new(RwLock::new(HashMap::new())),
            task: Mutex::new(None),
            token_source: std::sync::Mutex::new(None),
        }
    }

    /// Every (re)connect asks this for a token: access tokens expire long before a tunnel does.
    pub fn set_token_source(&self, source: TokenSource) {
        *self.token_source.lock().unwrap() = Some(source);
    }

    pub async fn configure_servers(
        &self,
        merged_manifest: &serde_json::Value,
        env_secrets: &HashMap<String, String>,
    ) {
        let servers = parse_upstream_servers(merged_manifest, env_secrets);
        // Every sync lands here; only a changed server set (env and secrets resolved) may kill
        // stdio sessions, or a sync would fail every tool call in flight.
        let mut current = self.servers.write().await;
        if *current == servers {
            return;
        }
        // Servers first, then reset (as local_mcp_proxy's set_servers): an RPC that reads the
        // new generation must also read the new config.
        *current = servers;
        drop(current);
        self.pool.reset_stdio_sessions().await;
    }

    pub async fn stop(&self) {
        if let Some((_, handle)) = self.task.lock().await.take() {
            handle.abort();
        }
    }

    /// Start the tunnel when org is cloud_gateway; a running tunnel to the same gateway is
    /// left alone (its loop fetches a fresh token from the token source on every reconnect).
    pub async fn ensure_connected(
        &self,
        gateway_base_url: &str,
        access_token: &str,
    ) -> Result<(), String> {
        let ws_url = gateway_ws_url(gateway_base_url)?;
        let mut task = self.task.lock().await;
        if let Some((url, handle)) = task.as_ref() {
            if *url == ws_url && !handle.is_finished() {
                return Ok(());
            }
        }
        if let Some((_, handle)) = task.take() {
            handle.abort();
        }
        let token = access_token.to_string();
        let source = self.token_source.lock().unwrap().clone();
        let pool = Arc::clone(&self.pool);
        let servers = Arc::clone(&self.servers);

        let loop_url = ws_url.clone();
        let handle = tokio::spawn(async move {
            run_tunnel_loop(loop_url, token, source, pool, servers).await;
        });
        *task = Some((ws_url, handle));
        Ok(())
    }

    #[cfg(test)]
    pub async fn is_running(&self) -> bool {
        self.task
            .lock()
            .await
            .as_ref()
            .is_some_and(|(_, handle)| !handle.is_finished())
    }
}

fn gateway_ws_url(base: &str) -> Result<String, String> {
    let trimmed = base.trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        format!("ws://{trimmed}")
    };
    Ok(format!("{ws_base}/tunnel"))
}

fn rpc_error(body: &str, code: i64, message: &str) -> String {
    let id = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("id").cloned())
        .unwrap_or(serde_json::Value::Null);
    serde_json::json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
        .to_string()
}

/// stdio spawns locally; http resolves `${KEYCHAIN:…}` headers here so secrets never
/// reach the gateway (ADR-0003). ponytail: unary JSON POST, same ceiling as the
/// gateway's UnaryHttpTransport — no SSE responses or Mcp-Session-Id carry-over.
async fn dispatch_rpc(
    pool: &UpstreamPool,
    server: Option<&UpstreamServer>,
    body: &str,
    pool_gen: u64,
) -> String {
    let result = match server {
        None => Err((-32001, "unknown server".to_string())),
        // Upstream OAuth has no device-side token acquisition (server-side broker planned).
        Some(s) if s.oauth => Err((-32002, "upstream_oauth_not_supported".to_string())),
        Some(s) if s.transport == "stdio" => {
            pool.forward_stdio(s, body.as_bytes(), pool_gen).await.map_err(|e| (-32003, e))
        }
        Some(s) => match pool.forward_http(s, body.as_bytes(), Some("application/json")).await {
            Ok((status, bytes, _)) if (200..300).contains(&status) => Ok(bytes),
            Ok((status, _, _)) => Err((-32003, format!("upstream http {status}"))),
            Err(e) => Err((-32003, e)),
        },
    };
    match result {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err((code, message)) => rpc_error(body, code, &message),
    }
}

async fn run_tunnel_loop(
    ws_url: String,
    first_token: String,
    source: Option<TokenSource>,
    pool: Arc<UpstreamPool>,
    servers: Arc<RwLock<HashMap<String, UpstreamServer>>>,
) {
    let mut access_token = first_token;
    let mut first = true;
    loop {
        // The token this loop started with may have expired by the time it reconnects.
        if !first {
            if let Some(source) = &source {
                let Some(fresh) = source().await else {
                    log::warn!("device tunnel has no fresh access token; retry in 5s");
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    continue;
                };
                access_token = fresh;
            }
        }
        first = false;
        let mut request = match ws_url.as_str().into_client_request() {
            Ok(r) => r,
            Err(e) => {
                log::warn!("device tunnel request build failed: {e}");
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                continue;
            }
        };
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {access_token}").parse().unwrap(),
        );

        let Ok((ws, _)) = connect_async(request).await else {
            log::warn!("device tunnel connect failed; retry in 5s");
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            continue;
        };

        let (mut write, mut read) = ws.split();
        log::info!("device tunnel connected to {ws_url}");

        // One writer, so the read loop keeps reading (and answering pings) while RPCs run.
        // Held in a JoinSet so it is aborted, and the socket closed, even when stop() aborts this
        // loop: spawned RPCs keep their sender alive, so the writer would otherwise linger.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
        let mut writer = tokio::task::JoinSet::new();
        writer.spawn(async move {
            while let Some(msg) = rx.recv().await {
                if write.send(msg).await.is_err() {
                    break;
                }
            }
        });

        loop {
            // A writer that has exited can no longer answer anything: reconnect.
            let msg = tokio::select! {
                msg = read.next() => msg,
                _ = tx.closed() => None,
            };
            let msg = match msg {
                Some(Ok(m)) => m,
                _ => break,
            };
            let raw = match msg {
                Message::Text(s) => s.to_string(),
                Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                _ => continue,
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let msg_type = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if msg_type == "ping" {
                let _ = tx.send(Message::Text(r#"{"type":"pong"}"#.into()));
                continue;
            }
            if msg_type != "rpc" {
                continue;
            }
            let field = |name: &str| value.get(name).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let (id, server_id, body) = (field("id"), field("serverId"), field("body"));

            // Each RPC runs on its own task: a slow call must not stall pings or other servers.
            // Calls to one stdio server still queue on that session's lock.
            let (pool, servers, tx) = (Arc::clone(&pool), Arc::clone(&servers), tx.clone());
            tokio::spawn(async move {
                // Generation first: a config copied before a reset must not spawn after it.
                // Drop the RwLock read guard before awaiting network/stdio I/O so
                // configure_servers() can acquire the write lock without deadlocking.
                let pool_gen = pool.generation();
                let server = { servers.read().await.get(&server_id).cloned() };
                let response_body = dispatch_rpc(&pool, server.as_ref(), &body, pool_gen).await;
                let reply = serde_json::json!({ "type": "rpc", "id": id, "body": response_body });
                // After a disconnect the writer is gone; the gateway already failed this RPC.
                let _ = tx.send(Message::Text(reply.to_string().into()));
            });
        }
        drop(writer);

        log::warn!("device tunnel disconnected; reconnecting in 5s");
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// HTTP upstream that answers only when the device resolved the keychain header.
    async fn mock_upstream() -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_lowercase();
                let (status, body) = if req.contains("authorization: bearer s3cret") {
                    ("200 OK", r#"{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}"#)
                } else {
                    ("401 Unauthorized", "unauthorized")
                };
                let res = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(res.as_bytes()).await;
            }
        });
        port
    }

    fn servers(port: u16, auth: serde_json::Value) -> HashMap<String, UpstreamServer> {
        let manifest = serde_json::json!({ "spec": { "mcpServers": [{
            "id": "gh", "transport": "http",
            "url": format!("http://127.0.0.1:{port}/mcp"), "auth": auth
        }] } });
        let secrets = HashMap::from([("github_token".to_string(), "Bearer s3cret".to_string())]);
        parse_upstream_servers(&manifest, &secrets)
    }

    #[tokio::test]
    async fn tunnel_forwards_http_with_keychain_headers() {
        let port = mock_upstream().await;
        let map = servers(port, serde_json::json!({
            "type": "static_headers",
            "headers": { "Authorization": "${KEYCHAIN:github_token}" }
        }));
        let pool = UpstreamPool::new();
        let body = r#"{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}"#;
        let out: serde_json::Value =
            serde_json::from_str(&dispatch_rpc(&pool, map.get("gh"), body, pool.generation()).await).unwrap();
        assert_eq!(out["id"], 7, "{out}");
        assert!(out.get("result").is_some(), "{out}");
    }

    #[tokio::test]
    async fn tunnel_rejects_oauth_upstream_clearly() {
        let map = servers(1, serde_json::json!({ "type": "oauth" }));
        let pool = UpstreamPool::new();
        let body = r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#;
        let out: serde_json::Value =
            serde_json::from_str(&dispatch_rpc(&pool, map.get("gh"), body, pool.generation()).await).unwrap();
        assert_eq!(out["id"], 3, "{out}");
        assert_eq!(out["error"]["message"], "upstream_oauth_not_supported");
    }

    #[tokio::test]
    async fn tunnel_loop_releases_servers_lock_while_dispatching_slow_rpc() {
        let slow_upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = slow_upstream.local_addr().unwrap().port();
        let rpc_arrived = Arc::new(tokio::sync::Notify::new());
        let rpc_release = Arc::new(tokio::sync::Notify::new());
        let arrived_clone = Arc::clone(&rpc_arrived);
        let release_clone = Arc::clone(&rpc_release);
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = slow_upstream.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = stream.read(&mut buf).await;
                arrived_clone.notify_one();
                release_clone.notified().await;
                let body = r#"{"jsonrpc":"2.0","id":9,"result":{"ok":true}}"#;
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(res.as_bytes()).await;
            }
        });

        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let ws_task = tokio::spawn(async move {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let req = serde_json::json!({
                "type": "rpc",
                "id": "req-1",
                "serverId": "gh",
                "body": r#"{"jsonrpc":"2.0","id":9,"method":"tools/list","params":{}}"#
            });
            ws.send(Message::Text(req.to_string().into())).await.unwrap();
            ws.next().await
        });

        let manager = TunnelManager::new();
        let manifest = serde_json::json!({ "spec": { "mcpServers": [{
            "id": "gh", "transport": "http",
            "url": format!("http://127.0.0.1:{upstream_port}/mcp"),
            "auth": { "type": "none" }
        }] } });
        manager
            .configure_servers(&manifest, &HashMap::new())
            .await;
        manager
            .ensure_connected(&format!("http://127.0.0.1:{ws_port}"), "tok")
            .await
            .unwrap();

        // Wait until the tunnel loop is actively blocked inside dispatch_rpc().
        tokio::time::timeout(std::time::Duration::from_secs(3), rpc_arrived.notified())
            .await
            .expect("upstream should receive rpc");

        // Reconfiguring servers takes the write lock; it must succeed immediately without deadlocking.
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            manager.configure_servers(&serde_json::json!({}), &HashMap::new()),
        )
        .await
        .expect("configure_servers must not deadlock while RPC is in flight");

        rpc_release.notify_one();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(3), ws_task)
            .await
            .expect("ws reply")
            .unwrap();
        assert!(reply.is_some());
        manager.stop().await;
    }

    #[tokio::test]
    async fn tunnel_answers_pings_during_a_slow_call_and_reconnects_with_a_fresh_token() {
        // Upstream that holds the call open until released.
        let slow_upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = slow_upstream.local_addr().unwrap().port();
        let release = Arc::new(tokio::sync::Notify::new());
        let release_upstream = Arc::clone(&release);
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = slow_upstream.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = stream.read(&mut buf).await;
                release_upstream.notified().await;
                let body = r#"{"jsonrpc":"2.0","id":9,"result":{}}"#;
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(res.as_bytes()).await;
            }
        });

        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let (auth_tx, mut auth_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let accept = move |stream| {
            let auth_tx = auth_tx.clone();
            tokio_tungstenite::accept_hdr_async(
                stream,
                move |req: &tokio_tungstenite::tungstenite::handshake::server::Request, res| {
                    let auth = req.headers().get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
                    let _ = auth_tx.send(auth.to_string());
                    Ok(res)
                },
            )
        };
        let gateway = tokio::spawn(async move {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = accept(stream).await.unwrap();
            let rpc = serde_json::json!({
                "type": "rpc", "id": "slow", "serverId": "gh",
                "body": r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{}}"#
            });
            ws.send(Message::Text(rpc.to_string().into())).await.unwrap();
            ws.send(Message::Ping(b"hb".to_vec().into())).await.unwrap();
            // The pong must arrive while the call is still running.
            let first = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .expect("a frame while the call runs")
                .unwrap()
                .unwrap();
            assert!(matches!(first, Message::Pong(_)), "expected a pong first, got {first:?}");
            release.notify_one();
            let reply = ws.next().await.unwrap().unwrap();
            assert!(reply.to_text().unwrap().contains(r#""id":"slow""#), "{reply:?}");
            drop(ws);
            let (stream, _) = ws_listener.accept().await.unwrap();
            let _second = accept(stream).await.unwrap();
        });

        let manager = TunnelManager::new();
        manager.set_token_source(Arc::new(|| Box::pin(async { Some("fresh".to_string()) })));
        let manifest = serde_json::json!({ "spec": { "mcpServers": [{
            "id": "gh", "transport": "http",
            "url": format!("http://127.0.0.1:{upstream_port}/mcp"),
            "auth": { "type": "none" }
        }] } });
        manager.configure_servers(&manifest, &HashMap::new()).await;
        manager
            .ensure_connected(&format!("http://127.0.0.1:{ws_port}"), "first")
            .await
            .unwrap();

        assert_eq!(auth_rx.recv().await.unwrap(), "Bearer first");
        let second = tokio::time::timeout(std::time::Duration::from_secs(10), auth_rx.recv())
            .await
            .expect("the tunnel reconnects")
            .unwrap();
        assert_eq!(second, "Bearer fresh", "a reconnect must not reuse the first token");
        gateway.await.unwrap();
        manager.stop().await;
    }

    /// Each step mirrors sync.rs in cloud mode: configure_servers, then ensure_connected.
    #[tokio::test]
    async fn sync_resets_stdio_and_tunnel_only_when_something_changed() {
        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let (conn_tx, mut conn_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        tokio::spawn(async move {
            let mut open = Vec::new(); // keep every accepted WebSocket alive
            while let Ok((stream, _)) = ws_listener.accept().await {
                if let Ok(ws) = tokio_tungstenite::accept_async(stream).await {
                    open.push(ws);
                    let _ = conn_tx.send(());
                }
            }
        });
        let manifest = serde_json::json!({ "spec": { "mcpServers": [{
            "id": "fs", "transport": "stdio", "command": "fs-mcp",
            "env": { "FS_TOKEN": "${KEYCHAIN:fs_token}" }
        }] } });
        let secrets = |v: &str| HashMap::from([("fs_token".to_string(), v.to_string())]);
        let gateway = format!("http://127.0.0.1:{ws_port}");
        async fn connects(rx: &mut tokio::sync::mpsc::UnboundedReceiver<()>) -> bool {
            tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()).await.is_ok()
        }
        let manager = TunnelManager::new();

        manager.configure_servers(&manifest, &secrets("a")).await;
        manager.ensure_connected(&gateway, "t1").await.unwrap();
        assert!(connects(&mut conn_rx).await, "first sync opens the tunnel");
        let gen = manager.pool.generation();

        // Unchanged manifest and secrets, fresh access token: nothing is torn down.
        manager.configure_servers(&manifest, &secrets("a")).await;
        manager.ensure_connected(&gateway, "t2").await.unwrap();
        assert_eq!(manager.pool.generation(), gen, "stdio sessions must survive an unchanged sync");
        assert!(!connects(&mut conn_rx).await, "the WebSocket must survive an unchanged sync");
        assert!(manager.is_running().await);

        // A changed secret resets stdio sessions; a changed gateway URL reconnects.
        manager.configure_servers(&manifest, &secrets("b")).await;
        assert_eq!(manager.pool.generation(), gen + 1, "a changed server set resets stdio sessions");
        assert_eq!(manager.servers.read().await["fs"].env["FS_TOKEN"], "b");
        manager.ensure_connected(&format!("{gateway}/v2"), "t3").await.unwrap();
        assert!(connects(&mut conn_rx).await, "a new gateway URL reconnects");
        manager.stop().await;
    }

    #[tokio::test]
    async fn stopping_the_tunnel_closes_the_socket_while_a_call_is_still_running() {
        // Upstream that accepts the call and never answers.
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (_held, _) = upstream.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let (sent_tx, sent_rx) = tokio::sync::oneshot::channel::<()>();
        let gateway = tokio::spawn(async move {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let rpc = serde_json::json!({
                "type": "rpc", "id": "hang", "serverId": "gh",
                "body": r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}"#
            });
            ws.send(Message::Text(rpc.to_string().into())).await.unwrap();
            let _ = sent_tx.send(());
            // After stop() the socket must close, not stay open until the call returns.
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                while let Some(Ok(_)) = ws.next().await {}
            })
            .await
            .expect("the socket closes once the tunnel is stopped");
        });

        let manager = TunnelManager::new();
        let manifest = serde_json::json!({ "spec": { "mcpServers": [{
            "id": "gh", "transport": "http",
            "url": format!("http://127.0.0.1:{upstream_port}/mcp"),
            "auth": { "type": "none" }
        }] } });
        manager.configure_servers(&manifest, &HashMap::new()).await;
        manager
            .ensure_connected(&format!("http://127.0.0.1:{ws_port}"), "t")
            .await
            .unwrap();
        sent_rx.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        manager.stop().await;
        gateway.await.unwrap();
    }
}
