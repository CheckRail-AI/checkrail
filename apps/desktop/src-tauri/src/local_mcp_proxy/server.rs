//! Axum HTTP front door — Streamable HTTP / JSON-RPC POST to `/{mcpServerId}`.

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use chrono::Utc;
use serde_json::Value;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::RwLock;

use super::events::EventBatcher;
use super::upstream::{UpstreamPool, UpstreamServer};

pub struct ProxySharedState {
    pub servers: RwLock<std::collections::HashMap<String, UpstreamServer>>,
    pub pool: UpstreamPool,
    pub events: Arc<EventBatcher>,
    auth_token: RwLock<Option<String>>,
    listen_port: RwLock<Option<u16>>,
}

impl ProxySharedState {
    pub fn new(events: Arc<EventBatcher>) -> Arc<Self> {
        Arc::new(Self {
            servers: RwLock::new(std::collections::HashMap::new()),
            pool: UpstreamPool::new(),
            events,
            auth_token: RwLock::new(None),
            listen_port: RwLock::new(None),
        })
    }

    pub async fn set_servers(&self, servers: std::collections::HashMap<String, UpstreamServer>) {
        *self.servers.write().await = servers;
        self.pool.reset_stdio_sessions().await;
    }

    pub async fn clear_servers(&self) {
        self.servers.write().await.clear();
        self.pool.reset_stdio_sessions().await;
    }

    pub async fn set_listener_config(&self, port: u16, token: String) {
        *self.listen_port.write().await = Some(port);
        *self.auth_token.write().await = Some(token);
    }

    pub async fn clear_listener_config(&self) {
        *self.listen_port.write().await = None;
        *self.auth_token.write().await = None;
    }

    pub async fn current_token(&self) -> Option<String> {
        self.auth_token.read().await.clone()
    }
}

pub fn build_router(state: Arc<ProxySharedState>) -> Router {
    Router::new()
        .route("/{server_id}", post(handle_mcp))
        .with_state(state)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_allowed_host(headers: &HeaderMap, port: u16) -> bool {
    let mut all = headers.get_all("host").iter();
    let Some(first) = all.next() else {
        return false;
    };
    if all.next().is_some() {
        return false;
    }
    let Ok(host) = first.to_str() else {
        return false;
    };
    host == format!("127.0.0.1:{port}")
        || host == format!("[::1]:{port}")
        || host.eq_ignore_ascii_case(&format!("localhost:{port}"))
}

fn has_disallowed_fetch_metadata(headers: &HeaderMap) -> bool {
    if headers.contains_key("origin") {
        return true;
    }
    for value in headers.get_all("sec-fetch-site") {
        let allowed = value
            .to_str()
            .map(|v| v.trim().eq_ignore_ascii_case("none"))
            .unwrap_or(false);
        if !allowed {
            return true;
        }
    }
    false
}

fn has_valid_bearer(headers: &HeaderMap, expected_token: &str) -> bool {
    let mut all = headers.get_all("authorization").iter();
    let Some(first) = all.next() else {
        return false;
    };
    if all.next().is_some() {
        return false;
    }
    let Ok(raw) = first.to_str() else {
        return false;
    };
    let Some(provided) = raw.strip_prefix("Bearer ") else {
        return false;
    };
    !provided.is_empty() && constant_time_eq(provided.as_bytes(), expected_token.as_bytes())
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    let mut all = headers.get_all("content-type").iter();
    let Some(first) = all.next() else {
        return false;
    };
    if all.next().is_some() {
        return false;
    }
    let Ok(raw) = first.to_str() else {
        return false;
    };
    let media_type = raw.split(';').next().unwrap_or("").trim();
    media_type.eq_ignore_ascii_case("application/json")
}

async fn handle_mcp(
    Path(server_id): Path<String>,
    State(state): State<Arc<ProxySharedState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(port) = *state.listen_port.read().await else {
        return (StatusCode::SERVICE_UNAVAILABLE, "proxy not configured").into_response();
    };
    if !is_allowed_host(&headers, port) {
        return (StatusCode::BAD_REQUEST, "invalid host").into_response();
    }
    if has_disallowed_fetch_metadata(&headers) {
        return (StatusCode::FORBIDDEN, "cross-origin requests rejected").into_response();
    }
    let expected_token = state.auth_token.read().await.clone();
    let Some(expected) = expected_token.filter(|t| !t.is_empty()) else {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    };
    if !has_valid_bearer(&headers, &expected) {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    if !is_json_content_type(&headers) {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "content-type must be application/json",
        )
            .into_response();
    }

    // Generation first: a config copied before a reset must not spawn after it.
    let pool_gen = state.pool.generation();
    let server = {
        let map = state.servers.read().await;
        map.get(&server_id).cloned()
    };

    let Some(server) = server else {
        return (StatusCode::NOT_FOUND, "unknown mcp server").into_response();
    };

    let started = Utc::now();
    let timer = Instant::now();
    let (tool_name, is_tool_call) = parse_tool_call(&body);

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok());

    let result = if server.transport == "stdio" {
        state
            .pool
            .forward_stdio(&server, &body, pool_gen)
            .await
            .map(|bytes| (StatusCode::OK, bytes, Some("application/json".to_string())))
    } else {
        state
            .pool
            .forward_http(&server, &body, content_type)
            .await
            .map(|(status, bytes, ct)| {
                (
                    StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                    bytes,
                    ct,
                )
            })
    };

    match result {
        Ok((status, bytes, ct)) => {
            if is_tool_call {
                let (event_status, error_class) = event_status_from_body(&bytes);
                state
                    .events
                    .record_tool_call(
                        &server_id,
                        &tool_name,
                        started,
                        timer.elapsed().as_millis() as u32,
                        event_status,
                        error_class,
                    )
                    .await;
            }
            let mut res = (status, bytes).into_response();
            if let Some(ct) = ct {
                if let Ok(hv) = ct.parse() {
                    res.headers_mut().insert("content-type", hv);
                }
            }
            res
        }
        Err(e) => {
            if is_tool_call {
                state
                    .events
                    .record_tool_call(
                        &server_id,
                        &tool_name,
                        started,
                        timer.elapsed().as_millis() as u32,
                        "error",
                        Some("upstream_error".into()),
                    )
                    .await;
            }
            log::warn!("proxy upstream error for {server_id}: {e}");
            (StatusCode::BAD_GATEWAY, e).into_response()
        }
    }
}

fn parse_tool_call(body: &[u8]) -> (String, bool) {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return ("unknown".into(), false);
    };
    let method = value.get("method").and_then(|v| v.as_str()).unwrap_or("");
    if method != "tools/call" {
        return (method.to_string(), false);
    }
    let tool = value
        .pointer("/params/name")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    (tool.to_string(), true)
}

fn event_status_from_body(body: &[u8]) -> (&'static str, Option<String>) {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return ("error", Some("invalid_response".into()));
    };
    if value.get("error").is_some_and(|v| !v.is_null()) {
        // Metadata-only invariant (ADR-0004): never forward free-text /error/message
        // or non-numeric error codes that could echo prompts/arguments.
        let class = value
            .pointer("/error/code")
            .and_then(|v| v.as_i64())
            .map(|code| code.to_string())
            .unwrap_or_else(|| "rpc_error".into());
        return ("error", Some(class));
    }
    ("ok", None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_status_from_body_never_leaks_error_message_text() {
        assert_eq!(
            event_status_from_body(
                br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"sensitive user prompt"}}"#
            ),
            ("error", Some("-32602".into()))
        );
        assert_eq!(
            event_status_from_body(
                br#"{"jsonrpc":"2.0","id":1,"error":{"message":"sensitive user prompt"}}"#
            ),
            ("error", Some("rpc_error".into()))
        );
        assert_eq!(
            event_status_from_body(
                br#"{"jsonrpc":"2.0","id":1,"error":{"code":"free-text-leak","message":"nope"}}"#
            ),
            ("error", Some("rpc_error".into()))
        );
        assert_eq!(
            event_status_from_body(br#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#),
            ("ok", None)
        );
        assert_eq!(
            event_status_from_body(b"not-json"),
            ("error", Some("invalid_response".into()))
        );
    }
}
