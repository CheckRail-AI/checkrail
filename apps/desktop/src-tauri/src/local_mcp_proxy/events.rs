//! Metadata-only InvocationEvent batching (ADR-0004).

use chrono::Utc;
use reqwest::Client;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, RwLock};

const DEFAULT_BATCH_MAX: usize = 100;
const DEFAULT_FLUSH_SECS: u64 = 30;
const DEFAULT_QUEUE_MAX: usize = 5_000;
const MAX_UPLOAD_BATCH: usize = 500;
const MAX_CONSECUTIVE_401_RETRIES: u32 = 30;
/// The shared client has no timeout; a blackholed upload (sleep, network change) must still end.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvocationEvent {
    pub mcp_server_id: String,
    pub tool_name: String,
    pub started_at: String,
    pub duration_ms: u32,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    pub proxy_mode: String,
}

#[derive(Clone)]
pub struct EventApiConfig {
    pub api_url: String,
    pub access_token: String,
}

pub struct EventBatcher {
    queue: Mutex<VecDeque<InvocationEvent>>,
    flush_lock: Mutex<()>,
    api: RwLock<Option<EventApiConfig>>,
    http: Client,
    batch_max: usize,
    queue_max: usize,
    flush_secs: u64,
    max_401_retries: u32,
    consecutive_401s: AtomicU32,
    flush_loop_started: AtomicBool,
}

impl EventBatcher {
    pub fn new(http: Client) -> Arc<Self> {
        let batch_max = std::env::var("CHECKRAIL_EVENT_BATCH_MAX")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_BATCH_MAX);
        let flush_secs = std::env::var("CHECKRAIL_EVENT_FLUSH_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_FLUSH_SECS);

        Self::with_limits(
            http,
            batch_max,
            DEFAULT_QUEUE_MAX,
            flush_secs,
            MAX_CONSECUTIVE_401_RETRIES,
        )
    }

    fn with_limits(
        http: Client,
        batch_max: usize,
        queue_max: usize,
        flush_secs: u64,
        max_401_retries: u32,
    ) -> Arc<Self> {
        let queue_max = queue_max.max(1);
        Arc::new(Self {
            queue: Mutex::new(VecDeque::new()),
            flush_lock: Mutex::new(()),
            api: RwLock::new(None),
            http,
            batch_max: batch_max.clamp(1, queue_max),
            queue_max,
            flush_secs: flush_secs.max(1),
            max_401_retries,
            consecutive_401s: AtomicU32::new(0),
            flush_loop_started: AtomicBool::new(false),
        })
    }

    /// Start the periodic flush task — must run inside a Tokio runtime (Tauri async context).
    pub fn ensure_flush_loop(self: &Arc<Self>) {
        if self.flush_loop_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let batcher = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(batcher.flush_secs));
            loop {
                interval.tick().await;
                if let Err(e) = batcher.flush().await {
                    log::warn!("invocation event flush failed: {e}");
                }
            }
        });
    }

    pub async fn set_api_config(&self, api_url: String, access_token: String) {
        *self.api.write().await = Some(EventApiConfig {
            api_url,
            access_token,
        });
        self.consecutive_401s.store(0, Ordering::SeqCst);
    }

    pub async fn clear_api_config(&self) {
        *self.api.write().await = None;
        self.consecutive_401s.store(0, Ordering::SeqCst);
    }

    pub async fn record_tool_call(
        self: &Arc<Self>,
        mcp_server_id: &str,
        tool_name: &str,
        started: chrono::DateTime<Utc>,
        duration_ms: u32,
        status: &str,
        error_class: Option<String>,
    ) {
        let event = InvocationEvent {
            mcp_server_id: mcp_server_id.to_string(),
            tool_name: tool_name.to_string(),
            started_at: started.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            duration_ms,
            status: status.to_string(),
            error_class,
            proxy_mode: "local_proxy".into(),
        };
        let should_flush = {
            let mut queue = self.queue.lock().await;
            if queue.len() >= self.queue_max {
                let overflow = queue.len() + 1 - self.queue_max;
                queue.drain(0..overflow);
            }
            queue.push_back(event);
            queue.len() >= self.batch_max
        };
        // A running flush drains the queue anyway, so a stalled upload spawns no pile of idle tasks.
        if should_flush && self.flush_lock.try_lock().is_ok() {
            // Never upload on the tool call's path: a slow or stalled upload must not hold up the call.
            let batcher = Arc::clone(self);
            tokio::spawn(async move {
                if let Err(e) = batcher.flush_if_idle().await {
                    log::warn!("invocation event flush failed: {e}");
                }
            });
        }
    }

    pub async fn flush(&self) -> Result<(), String> {
        let _flush_guard = self.flush_lock.lock().await;
        self.flush_locked().await
    }

    /// Skips when a flush is already running: that one keeps draining until the queue is empty,
    /// and the periodic flush picks up anything queued after it finishes.
    async fn flush_if_idle(&self) -> Result<(), String> {
        let Ok(_flush_guard) = self.flush_lock.try_lock() else {
            return Ok(());
        };
        self.flush_locked().await
    }

    async fn flush_locked(&self) -> Result<(), String> {
        loop {
            let api = self.api.read().await.clone();
            let Some(api) = api else {
                return Ok(());
            };

            let events: Vec<InvocationEvent> = {
                let mut queue = self.queue.lock().await;
                if queue.is_empty() {
                    return Ok(());
                }
                let take = queue.len().min(MAX_UPLOAD_BATCH);
                queue.drain(0..take).collect()
            };

            let count = events.len();
            let res = self
                .http
                .post(format!("{}/v1/events/invocations", api.api_url))
                .bearer_auth(&api.access_token)
                .timeout(UPLOAD_TIMEOUT)
                .json(&serde_json::json!({ "events": &events }))
                .send()
                .await;

            match res {
                Ok(res) if res.status().is_success() => {
                    self.consecutive_401s.store(0, Ordering::SeqCst);
                    log::debug!("uploaded {count} invocation event(s)");
                }
                Ok(res) => {
                    let status = res.status();
                    let body = res.text().await.unwrap_or_default();
                    if body.contains("access_revoked") {
                        log::warn!("invocation event upload rejected (access_revoked); clearing queue");
                        self.queue.lock().await.clear();
                        return Ok(());
                    }
                    if status.as_u16() == 401 {
                        let attempts = self.consecutive_401s.fetch_add(1, Ordering::SeqCst) + 1;
                        if attempts <= self.max_401_retries {
                            self.requeue_events(events).await;
                            return Err(format!(
                                "HTTP 401 awaiting token refresh (attempt {attempts}/{})",
                                self.max_401_retries
                            ));
                        }
                        log::warn!(
                            "invocation event upload rejected (401) after {attempts} attempts; dropping batch"
                        );
                        return Ok(());
                    }
                    let err = format!("HTTP {status}: {body}");
                    self.requeue_events(events).await;
                    return Err(err);
                }
                Err(e) => {
                    let err = e.to_string();
                    self.requeue_events(events).await;
                    return Err(err);
                }
            }
        }
    }

    async fn requeue_events(&self, failed: Vec<InvocationEvent>) {
        let mut queue = self.queue.lock().await;
        let total = failed.len() + queue.len();
        let drop_count = total.saturating_sub(self.queue_max);
        if drop_count >= failed.len() {
            let drop_from_queue = (drop_count - failed.len()).min(queue.len());
            queue.drain(0..drop_from_queue);
        } else {
            let mut combined = VecDeque::with_capacity(total - drop_count);
            combined.extend(failed.into_iter().skip(drop_count));
            combined.append(&mut *queue);
            *queue = combined;
        }
    }

    pub async fn pending_count(&self) -> usize {
        self.queue.lock().await.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn flush_requeues_on_upload_failure() {
        let batcher = EventBatcher::new(reqwest::Client::new());
        batcher
            .set_api_config("http://127.0.0.1:1".into(), "bad-token".into())
            .await;
        {
            let mut queue = batcher.queue.lock().await;
            queue.push_back(InvocationEvent {
                mcp_server_id: "mock".into(),
                tool_name: "echo".into(),
                started_at: "2026-06-09T12:00:00.000Z".into(),
                duration_ms: 1,
                status: "ok".into(),
                error_class: None,
                proxy_mode: "local_proxy".into(),
            });
        }
        let err = batcher.flush().await;
        assert!(err.is_err());
        assert_eq!(batcher.pending_count().await, 1);
    }

    #[tokio::test]
    async fn a_stalled_upload_never_blocks_a_tool_call() {
        // Accepts connections and never answers, like an API lost mid-request.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                held.push(stream);
            }
        });
        let batcher = EventBatcher::with_limits(reqwest::Client::new(), 2, 1000, 30, 2);
        batcher
            .set_api_config(format!("http://127.0.0.1:{port}"), "token".into())
            .await;
        for i in 0..10 {
            tokio::time::timeout(
                Duration::from_secs(2),
                batcher.record_tool_call("srv", &format!("tool_{i}"), Utc::now(), 1, "ok", None),
            )
            .await
            .expect("record_tool_call must not wait for the upload");
        }
    }

    #[tokio::test]
    async fn offline_queue_caps_size_and_drops_oldest() {
        let batcher = EventBatcher::with_limits(reqwest::Client::new(), 100, 3, 30, 2);
        assert_eq!(batcher.batch_max, 3);
        for i in 0..5 {
            batcher
                .record_tool_call("srv", &format!("tool_{i}"), Utc::now(), 1, "ok", None)
                .await;
        }
        let names: Vec<String> = batcher
            .queue
            .lock()
            .await
            .iter()
            .map(|e| e.tool_name.clone())
            .collect();
        assert_eq!(names, vec!["tool_2", "tool_3", "tool_4"]);

        // Requeueing also respects queue_max and drops oldest first.
        let older = vec![
            InvocationEvent {
                mcp_server_id: "srv".into(),
                tool_name: "old_0".into(),
                started_at: "2026-06-09T12:00:00.000Z".into(),
                duration_ms: 1,
                status: "ok".into(),
                error_class: None,
                proxy_mode: "local_proxy".into(),
            },
            InvocationEvent {
                mcp_server_id: "srv".into(),
                tool_name: "old_1".into(),
                started_at: "2026-06-09T12:00:00.000Z".into(),
                duration_ms: 1,
                status: "ok".into(),
                error_class: None,
                proxy_mode: "local_proxy".into(),
            },
        ];
        batcher.requeue_events(older).await;
        let names: Vec<String> = batcher
            .queue
            .lock()
            .await
            .iter()
            .map(|e| e.tool_name.clone())
            .collect();
        assert_eq!(names, vec!["tool_2", "tool_3", "tool_4"]);
    }

    #[tokio::test]
    async fn transient_401_requeues_until_retry_cap_and_revoked_drops() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for (status, body) in [
                ("401 Unauthorized", r#"{"error":"expired_token"}"#),
                ("401 Unauthorized", r#"{"error":"expired_token"}"#),
                ("401 Unauthorized", r#"{"error":"expired_token"}"#),
                ("403 Forbidden", r#"{"error":"access_revoked"}"#),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                let mut expected_total = None;
                loop {
                    let n = stream.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    req.extend_from_slice(&buf[..n]);
                    if expected_total.is_none() {
                        if let Some(hdr_end) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            let hdr = String::from_utf8_lossy(&req[..hdr_end]);
                            let content_len = hdr
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            expected_total = Some(hdr_end + 4 + content_len);
                        }
                    }
                    if expected_total.is_some_and(|total| req.len() >= total) {
                        break;
                    }
                }
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let batcher = EventBatcher::with_limits(reqwest::Client::new(), 1000, 1000, 30, 2);
        batcher
            .set_api_config(format!("http://127.0.0.1:{port}"), "expired".into())
            .await;
        batcher
            .record_tool_call("srv", "echo", Utc::now(), 1, "ok", None)
            .await;

        // Attempts 1 and 2 requeue on transient 401 so token refresh can deliver them.
        assert!(batcher.flush().await.is_err());
        assert_eq!(batcher.pending_count().await, 1);
        assert!(batcher.flush().await.is_err());
        assert_eq!(batcher.pending_count().await, 1);
        // Attempt 3 exceeds max_401_retries (2) and drops the batch.
        assert!(batcher.flush().await.is_ok());
        assert_eq!(batcher.pending_count().await, 0);

        // Fresh token resets retry counter; access_revoked clears the entire queue (even across multiple upload batches).
        batcher
            .set_api_config(format!("http://127.0.0.1:{port}"), "revoked".into())
            .await;
        for i in 0..(MAX_UPLOAD_BATCH + 5) {
            batcher
                .record_tool_call("srv", &format!("echo_{i}"), Utc::now(), 1, "ok", None)
                .await;
        }
        assert!(batcher.flush().await.is_ok());
        assert_eq!(batcher.pending_count().await, 0);
    }
}
