//! Long-running TypeScript desktop engine supervisor.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Result<ControlResponse, String>>>>>;

#[derive(Clone)]
struct EngineLaunch {
    executable: PathBuf,
    arguments: Vec<String>,
    script: PathBuf,
}

impl EngineLaunch {
    fn development() -> Self {
        let script = std::env::var_os("DESKTOP_ENGINE_SCRIPT")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../packages/desktop-engine/bin/desktop-engine.mjs")
            });
        Self {
            executable: std::env::var_os("DESKTOP_ENGINE_NODE")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("node")),
            arguments: vec!["--import".into(), "tsx".into()],
            script,
        }
    }

    fn packaged() -> Self {
        let executable_dir = std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(PathBuf::from))
            .unwrap_or_default();
        let binary = if cfg!(target_os = "windows") {
            "mcp-node.exe"
        } else {
            "mcp-node"
        };
        Self {
            executable: executable_dir.join(binary),
            arguments: vec![],
            script: executable_dir.join("desktop-engine.mjs"),
        }
    }
}

struct RunningEngine {
    child: Child,
    stdin: ChildStdin,
}

#[derive(Debug, Deserialize)]
struct ControlError {
    code: String,
    message: String,
}

#[derive(Debug, Deserialize)]
struct ControlResponse {
    id: Option<String>,
    ok: bool,
    result: Option<serde_json::Value>,
    error: Option<ControlError>,
}

pub struct EngineSupervisor {
    launch: Mutex<EngineLaunch>,
    process: Mutex<Option<RunningEngine>>,
    pending: Pending,
    next_id: AtomicU64,
}

impl EngineSupervisor {
    pub fn new() -> Self {
        Self {
            launch: Mutex::new(if cfg!(debug_assertions) {
                EngineLaunch::development()
            } else {
                EngineLaunch::packaged()
            }),
            process: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
        }
    }

    pub async fn set_resource_dir(&self, resource_dir: PathBuf) {
        if !cfg!(debug_assertions) {
            // Tauri preserves the `resources/` prefix from tauri.conf.json bundle paths.
            self.launch.lock().await.script =
                resource_dir.join("resources/desktop-engine.mjs");
        }
    }

    async fn spawn(&self) -> Result<RunningEngine, String> {
        let launch = self.launch.lock().await.clone();
        if !cfg!(debug_assertions) {
            if !launch.executable.is_file() {
                return Err(format!(
                    "packaged Node sidecar not found: {}",
                    launch.executable.display()
                ));
            }
            if !launch.script.is_file() {
                return Err(format!(
                    "bundled desktop engine not found: {}",
                    launch.script.display()
                ));
            }
        }

        let mut command = Command::new(&launch.executable);
        command
            .args(&launch.arguments)
            .arg(&launch.script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env_clear();
        for key in [
            "PATH",
            "HOME",
            "USERPROFILE",
            "TMPDIR",
            "TEMP",
            "SystemRoot",
            "WINDIR",
            "LANG",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }

        let mut child = command
            .spawn()
            .map_err(|error| format!("start desktop engine: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "desktop engine stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "desktop engine stdout unavailable".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "desktop engine stderr unavailable".to_string())?;

        let pending = Arc::clone(&self.pending);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                dispatch_response(&pending, &line).await;
            }
            fail_pending(&pending, "desktop engine exited unexpectedly").await;
        });
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log::warn!("desktop engine: {line}");
            }
        });

        Ok(RunningEngine { child, stdin })
    }

    async fn send_once<T: DeserializeOwned>(
        &self,
        command: &str,
        params: serde_json::Value,
    ) -> Result<T, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let payload = serde_json::to_vec(&serde_json::json!({
            "id": &id,
            "command": command,
            "params": params,
        }))
        .map_err(|error| format!("serialize desktop engine request: {error}"))?;

        let mut process = self.process.lock().await;
        let exited = match process.as_mut() {
            Some(running) => running
                .child
                .try_wait()
                .map_err(|error| format!("check desktop engine: {error}"))?
                .is_some(),
            None => true,
        };
        if exited {
            *process = Some(self.spawn().await?);
        }
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), sender);
        let running = process.as_mut().expect("desktop engine was started");
        if let Err(error) = running.stdin.write_all(&payload).await {
            self.pending.lock().await.remove(&id);
            return Err(format!("write desktop engine request: {error}"));
        }
        if let Err(error) = running.stdin.write_all(b"\n").await {
            self.pending.lock().await.remove(&id);
            return Err(format!("write desktop engine request: {error}"));
        }
        drop(process);

        let response = tokio::time::timeout(std::time::Duration::from_secs(30), receiver)
            .await
            .map_err(|_| "desktop engine request timed out".to_string())?
            .map_err(|_| "desktop engine response channel closed".to_string())??;
        if !response.ok {
            let error = response.error.unwrap_or(ControlError {
                code: "command_failed".into(),
                message: "desktop engine command failed".into(),
            });
            return Err(format!(
                "desktop engine command error: {}: {}",
                error.code, error.message
            ));
        }
        serde_json::from_value(response.result.unwrap_or(serde_json::Value::Null))
            .map_err(|error| format!("decode desktop engine response: {error}"))
    }

    async fn invalidate(&self) {
        if let Some(mut running) = self.process.lock().await.take() {
            let _ = running.child.kill().await;
            let _ = running.child.wait().await;
        }
    }

    pub async fn request<T: DeserializeOwned>(
        &self,
        command: &str,
        params: serde_json::Value,
    ) -> Result<T, String> {
        match self.send_once(command, params.clone()).await {
            Ok(value) => Ok(value),
            Err(error) if error.starts_with("desktop engine command error:") => Err(error),
            Err(first) if command != "shutdown" => {
                log::warn!("desktop engine request failed; restarting child: {first}");
                self.invalidate().await;
                self.send_once(command, params).await
            }
            Err(error) => Err(error),
        }
    }

    pub async fn shutdown(&self) {
        if self.process.lock().await.is_none() {
            return;
        }
        let _: Result<serde_json::Value, _> =
            self.send_once("shutdown", serde_json::json!({})).await;
        if let Some(mut running) = self.process.lock().await.take() {
            if tokio::time::timeout(std::time::Duration::from_secs(2), running.child.wait())
                .await
                .is_err()
            {
                let _ = running.child.kill().await;
            }
        }
    }

    /// Run `node <script>` as the engine, for test doubles.
    #[cfg(test)]
    pub async fn use_test_script(&self, script: PathBuf) {
        *self.launch.lock().await = EngineLaunch {
            executable: PathBuf::from("node"),
            arguments: vec![],
            script,
        };
    }

    #[cfg(test)]
    pub async fn is_running(&self) -> bool {
        let mut guard = self.process.lock().await;
        match guard.as_mut() {
            Some(running) => matches!(running.child.try_wait(), Ok(None)),
            None => false,
        }
    }
}

async fn dispatch_response(pending: &Pending, line: &str) {
    let response: ControlResponse = match serde_json::from_str(line) {
        Ok(response) => response,
        Err(error) => {
            log::warn!("invalid desktop engine response: {error}");
            return;
        }
    };
    let Some(id) = response.id.clone() else {
        log::warn!("desktop engine response omitted request id");
        return;
    };
    if let Some(sender) = pending.lock().await.remove(&id) {
        let _ = sender.send(Ok(response));
    }
}

async fn fail_pending(pending: &Pending, message: &str) {
    let requests = std::mem::take(&mut *pending.lock().await);
    for (_, sender) in requests {
        let _ = sender.send(Err(message.to_string()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn response_ids_correlate_out_of_order() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (first_tx, first_rx) = oneshot::channel();
        let (second_tx, second_rx) = oneshot::channel();
        pending.lock().await.insert("1".into(), first_tx);
        pending.lock().await.insert("2".into(), second_tx);

        dispatch_response(&pending, r#"{"id":"2","ok":true,"result":{"value":2}}"#).await;
        dispatch_response(&pending, r#"{"id":"1","ok":true,"result":{"value":1}}"#).await;

        assert_eq!(first_rx.await.unwrap().unwrap().result.unwrap()["value"], 1);
        assert_eq!(
            second_rx.await.unwrap().unwrap().result.unwrap()["value"],
            2
        );
    }
}
