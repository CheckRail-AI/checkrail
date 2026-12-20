//! Upstream MCP connectors — stdio child processes and HTTP reverse proxy.

use reqwest::Client;
use serde_json::Value;
use std::collections::HashMap;
use std::ffi::OsString;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex;

const MAX_HTTP_RESPONSE_BYTES: usize = 10 * 1024 * 1024; // 10 MiB

// ponytail: one fixed cap for the whole call, generous enough for long tools (browser automation,
// builds, big queries) while still ending a hung upstream. A timed-out stdio server is killed, since a
// late reply would desync its line stream. Upgrade path: an idle timeout, or a per-server setting.
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_STDIO_LINE_BYTES: usize = 10 * 1024 * 1024; // 10 MiB
const STDIO_CALL_TIMEOUT: Duration = Duration::from_secs(300);

const STDIO_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    // Corporate proxies: npx/uvx/pip fetch packages through them. Unix names are case-sensitive.
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    // Windows baseline vars needed by cmd/node/python/uvx/TLS.
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "ALLUSERSPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "COMMONPROGRAMFILES",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
];

fn baseline_stdio_env() -> Vec<(OsString, OsString)> {
    std::env::vars_os()
        .filter(|(k, _)| {
            k.to_str().is_some_and(|name| {
                #[cfg(windows)]
                {
                    STDIO_ENV_ALLOWLIST
                        .iter()
                        .any(|allowed| name.eq_ignore_ascii_case(allowed))
                }
                #[cfg(not(windows))]
                {
                    STDIO_ENV_ALLOWLIST.contains(&name)
                }
            })
        })
        .collect()
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(|e| e.to_string())?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let to_take = pos + 1;
            if buf.len().saturating_add(to_take) > max_bytes {
                return Err(format!(
                    "stdio upstream line exceeds max size ({max_bytes} bytes)"
                ));
            }
            buf.extend_from_slice(&available[..to_take]);
            reader.consume(to_take);
            break;
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            return Err(format!(
                "stdio upstream line exceeds max size ({max_bytes} bytes)"
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|e| format!("invalid utf-8 from stdio upstream: {e}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpstreamServer {
    pub id: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub url: Option<String>,
    pub headers: HashMap<String, String>,
    pub oauth: bool,
}

pub fn parse_upstream_servers(
    merged_manifest: &Value,
    env_secrets: &HashMap<String, String>,
) -> HashMap<String, UpstreamServer> {
    let mut map = HashMap::new();
    let Some(servers) = merged_manifest
        .get("spec")
        .and_then(|s| s.get("mcpServers"))
        .and_then(|v| v.as_array())
    else {
        return map;
    };

    for server in servers {
        let Some(id) = server.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let transport = server
            .get("transport")
            .and_then(|v| v.as_str())
            .unwrap_or("stdio")
            .to_string();

        let mut env = HashMap::new();
        if let Some(obj) = server.get("env").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    let resolved = if let Some(stripped) = s.strip_prefix("${KEYCHAIN:") {
                        stripped
                            .strip_suffix('}')
                            .filter(|key| !crate::keychain::is_reserved_key(key))
                            .and_then(|key| env_secrets.get(key))
                            .cloned()
                            .unwrap_or_else(|| s.to_string())
                    } else {
                        s.to_string()
                    };
                    env.insert(k.clone(), resolved);
                }
            }
        }

        let mut headers = HashMap::new();
        let static_headers = server
            .get("auth")
            .filter(|auth| auth.get("type").and_then(|v| v.as_str()) == Some("static_headers"))
            .and_then(|auth| auth.get("headers"))
            .and_then(|v| v.as_object());
        if let Some(obj) = static_headers {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    let resolved = s
                        .strip_prefix("${KEYCHAIN:")
                        .and_then(|value| value.strip_suffix('}'))
                        .filter(|key| !crate::keychain::is_reserved_key(key))
                        .and_then(|key| env_secrets.get(key))
                        .cloned()
                        .unwrap_or_else(|| s.to_string());
                    headers.insert(k.clone(), resolved);
                }
            }
        }

        map.insert(
            id.to_string(),
            UpstreamServer {
                id: id.to_string(),
                transport,
                command: server
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                args: server
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                env,
                url: server.get("url").and_then(|v| v.as_str()).map(str::to_string),
                headers,
                oauth: server
                    .get("auth")
                    .and_then(|a| a.get("type"))
                    .and_then(|v| v.as_str())
                    == Some("oauth"),
            },
        );
    }
    map
}

struct StdioIo {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    initialized: bool,
    poisoned: bool,
}

struct StdioSession {
    // Separate locks so reset_stdio_sessions() can kill a hung child process
    // immediately without waiting on an in-flight forward_stdio holding `io`.
    child: Mutex<Child>,
    io: Mutex<StdioIo>,
    // Dropping the job kills every process in it (KILL_ON_JOB_CLOSE).
    #[cfg(windows)]
    job: std::sync::Mutex<Option<windows_job::Job>>,
}

/// Windows counterpart of the Unix process group: a Job Object with
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so closing its handle on teardown
/// kills `cmd` -> `node` grandchildren as well as the direct child.
#[cfg(windows)]
mod windows_job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct Job(HANDLE);
    // SAFETY: a job handle is a kernel object handle, usable from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// ponytail: the child runs briefly before it is assigned, so a process it
        /// spawns in that window escapes the job. Closing that gap needs
        /// CREATE_SUSPENDED + ResumeThread, which std's Command does not expose.
        pub fn assign(process: std::os::windows::io::RawHandle) -> Result<Self, String> {
            // SAFETY: plain Win32 calls on handles we own; the info struct outlives the call.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err("CreateJobObjectW failed".into());
                }
                let job = Job(job);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err("SetInformationJobObject failed".into());
                }
                if AssignProcessToJobObject(job.0, process as HANDLE) == 0 {
                    return Err("AssignProcessToJobObject failed".into());
                }
                Ok(job)
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closing the last handle terminates every process in the job.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(unix)]
fn kill_process_group(pid: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGKILL: i32 = 9;
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 {
            // SAFETY: POSIX kill(-pgid, SIGKILL) signals the child's own process
            // group created via CommandExt::process_group(0).
            unsafe {
                kill(-pgid, SIGKILL);
            }
        }
    }
}

impl StdioSession {
    async fn spawn(server: &UpstreamServer) -> Result<Self, String> {
        let command = server
            .command
            .as_deref()
            .ok_or_else(|| format!("stdio server {} missing command", server.id))?;

        let mut cmd = tokio::process::Command::new(command);
        cmd.env_clear()
            .envs(baseline_stdio_env())
            .envs(&server.env)
            .args(&server.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            // Place stdio server in its own process group so teardown kills npx/uvx/docker grandchildren.
            cmd.process_group(0);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn {}: {e}", server.id))?;
        #[cfg(windows)]
        let job = match child.raw_handle().map(windows_job::Job::assign) {
            Some(Ok(job)) => Some(job),
            Some(Err(e)) => {
                // Refuse to run a stdio server we could not contain.
                let _ = child.kill().await;
                return Err(format!("spawn {}: {e}", server.id));
            }
            None => None,
        };

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "stdout unavailable".to_string())?;

        Ok(Self {
            child: Mutex::new(child),
            io: Mutex::new(StdioIo {
                stdin,
                stdout: BufReader::new(stdout),
                initialized: false,
                poisoned: false,
            }),
            #[cfg(windows)]
            job: std::sync::Mutex::new(job),
        })
    }

    async fn kill_and_wait(&self) {
        let mut child = self.child.lock().await;
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            // Kill the entire process group (-pid) so wrapper grandchildren terminate too.
            kill_process_group(pid);
        }
        #[cfg(windows)]
        drop(self.job.lock().unwrap_or_else(|e| e.into_inner()).take());
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
}

impl StdioIo {
    async fn ensure_initialized(&mut self) -> Result<(), String> {
        if self.poisoned {
            return Err("stdio upstream session poisoned".into());
        }
        if self.initialized {
            return Ok(());
        }
        let init = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "checkrail-local-proxy", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        self.call(init).await?;
        let notified = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        if let Err(e) = self.write_line(&notified).await {
            self.poisoned = true;
            return Err(e);
        }
        self.initialized = true;
        Ok(())
    }

    async fn write_line(&mut self, value: &Value) -> Result<(), String> {
        let line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        self.stdin
            .write_all(b"\n")
            .await
            .map_err(|e| e.to_string())?;
        self.stdin.flush().await.map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn call(&mut self, request: Value) -> Result<Value, String> {
        self.call_with_limits(request, STDIO_CALL_TIMEOUT, MAX_STDIO_LINE_BYTES)
            .await
    }

    async fn call_with_limits(
        &mut self,
        request: Value,
        timeout: Duration,
        max_line_bytes: usize,
    ) -> Result<Value, String> {
        if self.poisoned {
            return Err("stdio upstream session poisoned".into());
        }
        let req_id = request.get("id").cloned();
        let res = tokio::time::timeout(timeout, async {
            self.write_line(&request).await?;
            loop {
                let Some(line) = read_bounded_line(&mut self.stdout, max_line_bytes).await? else {
                    return Err("stdio upstream closed".into());
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let msg: Value = serde_json::from_str(trimmed).map_err(|e| e.to_string())?;
                if msg.get("method").is_some() && msg.get("id").is_none() {
                    continue;
                }
                if req_id.is_none() || msg.get("id") == req_id.as_ref() {
                    return Ok(msg);
                }
            }
        })
        .await
        .map_err(|_| format!("stdio upstream timed out after {}s", timeout.as_secs()))
        .and_then(|inner| inner);
        if res.is_err() {
            self.poisoned = true;
        }
        res
    }
}

pub struct UpstreamPool {
    http: Client,
    stdio: Mutex<HashMap<String, Arc<StdioSession>>>,
    generation: AtomicU64,
}

impl UpstreamPool {
    /// Never follows redirects: a redirect would re-send custom headers (incl. `${KEYCHAIN:…}`
    /// values) to another host, or downgrade https to http. Enforces connect and request timeouts
    /// since `forward_http` buffers unary responses.
    pub fn new() -> Self {
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(HTTP_REQUEST_TIMEOUT)
            .build()
            .expect("build upstream http client");
        Self {
            http,
            stdio: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }

    /// Terminate and drop cached stdio children when upstream config changes or proxy stops.
    /// Locks only the child handle, so a hung in-flight stdio read never blocks teardown.
    pub async fn reset_stdio_sessions(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let sessions: Vec<_> = {
            let mut map = self.stdio.lock().await;
            map.drain().map(|(_, session)| session).collect()
        };
        for session in sessions {
            session.kill_and_wait().await;
        }
    }

    pub async fn forward_http(
        &self,
        server: &UpstreamServer,
        body: &[u8],
        content_type: Option<&str>,
    ) -> Result<(u16, Vec<u8>, Option<String>), String> {
        self.forward_http_with_limits(
            server,
            body,
            content_type,
            MAX_HTTP_RESPONSE_BYTES,
            HTTP_REQUEST_TIMEOUT,
        )
        .await
    }

    async fn forward_http_with_limits(
        &self,
        server: &UpstreamServer,
        body: &[u8],
        content_type: Option<&str>,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<(u16, Vec<u8>, Option<String>), String> {
        let url = server
            .url
            .as_deref()
            .ok_or_else(|| format!("http server {} missing url", server.id))?;

        let mut req = self.http.post(url).timeout(timeout).body(body.to_vec());
        if let Some(ct) = content_type {
            req = req.header("content-type", ct);
        }
        for (k, v) in &server.headers {
            req = req.header(k, v);
        }

        tokio::time::timeout(timeout, async {
            let mut res = req.send().await.map_err(|e| {
                if e.is_timeout() {
                    format!("upstream http timed out after {}s", timeout.as_secs())
                } else {
                    e.to_string()
                }
            })?;
            let status = res.status().as_u16();
            let ct = res
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            if let Some(len) = res.content_length() {
                if len > max_bytes as u64 {
                    return Err(format!(
                        "upstream response exceeds max size ({max_bytes} bytes)"
                    ));
                }
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| {
                if e.is_timeout() {
                    format!("upstream http timed out after {}s", timeout.as_secs())
                } else {
                    e.to_string()
                }
            })? {
                if bytes.len().saturating_add(chunk.len()) > max_bytes {
                    return Err(format!(
                        "upstream response exceeds max size ({max_bytes} bytes)"
                    ));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok((status, bytes, ct))
        })
        .await
        .map_err(|_| format!("upstream http timed out after {}s", timeout.as_secs()))?
    }

    /// Read before copying a server config, then pass to `forward_stdio`, so a
    /// config copied before a reset cannot spawn a child after it.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub async fn forward_stdio(
        &self,
        server: &UpstreamServer,
        body: &[u8],
        gen: u64,
    ) -> Result<Vec<u8>, String> {
        let request: Value =
            serde_json::from_slice(body).map_err(|e| format!("invalid JSON-RPC: {e}"))?;

        if self.generation() != gen {
            return Err("stdio pool reset; retry".into());
        }
        let session = {
            let map = self.stdio.lock().await;
            if let Some(existing) = map.get(&server.id).cloned() {
                existing
            } else {
                drop(map);
                let spawned = Arc::new(StdioSession::spawn(server).await?);
                let mut map = self.stdio.lock().await;
                if self.generation.load(Ordering::SeqCst) != gen {
                    drop(map);
                    spawned.kill_and_wait().await;
                    return Err("stdio pool reset during spawn".into());
                }
                if let Some(existing) = map.get(&server.id).cloned() {
                    drop(map);
                    spawned.kill_and_wait().await;
                    existing
                } else {
                    map.insert(server.id.clone(), Arc::clone(&spawned));
                    spawned
                }
            }
        };

        let res = {
            let mut io = session.io.lock().await;
            async {
                io.ensure_initialized().await?;
                let response = io.call(request).await?;
                serde_json::to_vec(&response).map_err(|e| e.to_string())
            }
            .await
        };
        if res.is_err() {
            let removed = {
                let mut map = self.stdio.lock().await;
                if map
                    .get(&server.id)
                    .is_some_and(|cur| Arc::ptr_eq(cur, &session))
                {
                    map.remove(&server.id)
                } else {
                    None
                }
            };
            if let Some(dead) = removed {
                dead.kill_and_wait().await;
            }
        }
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_upstream_servers_ignores_reserved_keychain_keys() {
        let manifest = serde_json::json!({
            "spec": {
                "mcpServers": [
                    {
                        "id": "stdio-srv",
                        "transport": "stdio",
                        "command": "node",
                        "env": {
                            "LEAK": "${KEYCHAIN:refresh_token}",
                            "OK": "${KEYCHAIN:github_pat}"
                        }
                    },
                    {
                        "id": "http-srv",
                        "transport": "http",
                        "url": "https://example.com/mcp",
                        "auth": {
                            "type": "static_headers",
                            "headers": {
                                "X-Leak": "${KEYCHAIN:refresh_token}",
                                "Authorization": "${KEYCHAIN:github_pat}"
                            }
                        }
                    }
                ]
            }
        });
        let secrets = HashMap::from([
            ("refresh_token".to_string(), "SUPER_SECRET_REFRESH".to_string()),
            ("github_pat".to_string(), "ghp_ok".to_string()),
        ]);
        let servers = parse_upstream_servers(&manifest, &secrets);
        assert_eq!(servers["stdio-srv"].env["LEAK"], "${KEYCHAIN:refresh_token}");
        assert_eq!(servers["stdio-srv"].env["OK"], "ghp_ok");
        assert_eq!(servers["http-srv"].headers["X-Leak"], "${KEYCHAIN:refresh_token}");
        assert_eq!(servers["http-srv"].headers["Authorization"], "ghp_ok");
    }

    #[tokio::test]
    async fn forward_http_does_not_follow_redirects_with_secret_headers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target.local_addr().unwrap().port();
        let redirector = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirector_port = redirector.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut stream, _) = redirector.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let response = format!(
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:{target_port}/\r\nContent-Length: 0\r\n\r\n"
            );
            let _ = stream.write_all(response.as_bytes()).await;
        });

        let server = UpstreamServer {
            id: "redirecting".into(),
            transport: "http".into(),
            command: None,
            args: vec![],
            env: HashMap::new(),
            url: Some(format!("http://127.0.0.1:{redirector_port}/")),
            headers: HashMap::from([("X-Api-Key".to_string(), "keychain-secret".to_string())]),
            oauth: false,
        };
        let (status, _, _) = UpstreamPool::new()
            .forward_http(&server, b"{}", Some("application/json"))
            .await
            .unwrap();
        assert_eq!(status, 307);
        let followed =
            tokio::time::timeout(std::time::Duration::from_millis(200), target.accept()).await;
        assert!(followed.is_err(), "redirect target was contacted");
    }

    #[tokio::test]
    async fn forward_stdio_with_stale_generation_spawns_nothing() {
        let server = UpstreamServer {
            id: "stale".into(),
            transport: "stdio".into(),
            command: Some("definitely-not-a-real-binary".into()),
            args: vec![],
            env: HashMap::new(),
            url: None,
            headers: HashMap::new(),
            oauth: false,
        };
        let pool = UpstreamPool::new();
        let gen = pool.generation();
        pool.reset_stdio_sessions().await;
        let err = pool
            .forward_stdio(&server, br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#, gen)
            .await
            .unwrap_err();
        assert!(err.contains("reset"), "got {err}");
        assert!(pool.stdio.lock().await.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reset_stdio_sessions_terminates_spawned_child_even_when_inflight_hung() {
        let server = UpstreamServer {
            id: "sleeper".into(),
            transport: "stdio".into(),
            command: Some("sleep".into()),
            args: vec!["60".into()],
            env: HashMap::new(),
            url: None,
            headers: HashMap::new(),
            oauth: false,
        };
        let session = Arc::new(StdioSession::spawn(&server).await.unwrap());
        let pid = session.child.lock().await.id().expect("child pid");
        let pool = Arc::new(UpstreamPool::new());
        pool.stdio
            .lock()
            .await
            .insert("sleeper".into(), Arc::clone(&session));

        // Start an in-flight call that blocks on `io` (sleep never replies on stdout).
        let pool_for_call = Arc::clone(&pool);
        let server_for_call = server.clone();
        let inflight = tokio::spawn(async move {
            pool_for_call
                .forward_stdio(
                    &server_for_call,
                    br#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#,
                    pool_for_call.generation(),
                )
                .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        // Teardown must complete promptly without deadlocking on the in-flight io mutex.
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            pool.reset_stdio_sessions(),
        )
        .await
        .expect("reset_stdio_sessions must not block on hung stdio request");

        let call_res = tokio::time::timeout(std::time::Duration::from_secs(3), inflight)
            .await
            .expect("in-flight stdio request should unblock after child kill")
            .unwrap();
        assert!(call_res.is_err());

        // Verify process no longer exists (kill -0 returns non-zero).
        let alive = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(!alive, "stdio child {pid} should be terminated after reset");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reset_stdio_sessions_kills_grandchild_process_group() {
        let pid_file = std::env::temp_dir().join(format!(
            "checkrail-grandchild-pid-{}.txt",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&pid_file);
        let script = format!("sleep 60 & echo $! > {} && wait", pid_file.display());
        let server = UpstreamServer {
            id: "wrapper".into(),
            transport: "stdio".into(),
            command: Some("sh".into()),
            args: vec!["-c".into(), script],
            env: HashMap::new(),
            url: None,
            headers: HashMap::new(),
            oauth: false,
        };
        let session = Arc::new(StdioSession::spawn(&server).await.unwrap());
        let pool = UpstreamPool::new();
        pool.stdio
            .lock()
            .await
            .insert("wrapper".into(), Arc::clone(&session));

        let mut grandchild_pid: Option<u32> = None;
        for _ in 0..40 {
            if let Ok(raw) = std::fs::read_to_string(&pid_file) {
                if let Ok(p) = raw.trim().parse::<u32>() {
                    grandchild_pid = Some(p);
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let gpid = grandchild_pid.expect("grandchild pid written");
        let _ = std::fs::remove_file(&pid_file);

        pool.reset_stdio_sessions().await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let grandchild_alive = {
            let exists = std::process::Command::new("kill")
                .args(["-0", &gpid.to_string()])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if !exists {
                false
            } else {
                // In bare Linux containers without an init reaper, a SIGKILL'd
                // grandchild may remain as a zombie (`) Z `) until container exit.
                !std::fs::read_to_string(format!("/proc/{gpid}/stat"))
                    .map(|s| s.contains(") Z "))
                    .unwrap_or(false)
            }
        };
        assert!(
            !grandchild_alive,
            "grandchild {gpid} should be killed via process group teardown"
        );
    }

    #[tokio::test]
    async fn forward_http_rejects_oversized_streaming_response_and_enforces_timeout() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // 1) Chunked response with no Content-Length exceeding byte cap is rejected.
        let big_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let big_port = big_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut stream, _) = big_listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let payload = "A".repeat(2048);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{payload}\r\n0\r\n\r\n",
                payload.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        });

        let server = UpstreamServer {
            id: "big".into(),
            transport: "http".into(),
            command: None,
            args: vec![],
            env: HashMap::new(),
            url: Some(format!("http://127.0.0.1:{big_port}/")),
            headers: HashMap::new(),
            oauth: false,
        };
        let err = UpstreamPool::new()
            .forward_http_with_limits(&server, b"{}", Some("application/json"), 512, Duration::from_secs(5))
            .await
            .unwrap_err();
        assert!(err.contains("exceeds max size"), "got {err}");

        // 2) Hung upstream hits request timeout.
        let slow_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_port = slow_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut stream, _) = slow_listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let slow_server = UpstreamServer {
            url: Some(format!("http://127.0.0.1:{slow_port}/")),
            ..server
        };
        let err = UpstreamPool::new()
            .forward_http_with_limits(&slow_server, b"{}", Some("application/json"), 1024, Duration::from_millis(150))
            .await
            .unwrap_err();
        assert!(
            err.contains("timed out") || err.contains("timeout"),
            "got {err}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn stdio_spawn_strips_unallowlisted_parent_env_and_forwards_server_env() {
        crate::test_env::with_env(
            "CHECKRAIL_SECRET_PARENT_LEAK",
            Some(std::path::Path::new("top-secret-value")),
            || {
                tokio::runtime::Runtime::new().unwrap().block_on(async {
                    let script = concat!(
                        "read line; ",
                        "printf '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"leak\":\"%s\",\"custom\":\"%s\",\"has_path\":\"%s\"}}\\n' ",
                        "\"$CHECKRAIL_SECRET_PARENT_LEAK\" \"$CUSTOM_SERVER_VAR\" \"${PATH:+yes}\""
                    );
                    let server = UpstreamServer {
                        id: "envcheck".into(),
                        transport: "stdio".into(),
                        command: Some("sh".into()),
                        args: vec!["-c".into(), script.into()],
                        env: HashMap::from([("CUSTOM_SERVER_VAR".into(), "ok-val".into())]),
                        url: None,
                        headers: HashMap::new(),
                        oauth: false,
                    };
                    let session = StdioSession::spawn(&server).await.unwrap();
                    let reply = session
                        .io
                        .lock()
                        .await
                        .call(serde_json::json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
                        .await
                        .unwrap();
                    assert_eq!(reply["result"]["leak"], "", "parent secret env leaked");
                    assert_eq!(reply["result"]["custom"], "ok-val");
                    assert_eq!(reply["result"]["has_path"], "yes");
                    session.kill_and_wait().await;
                });
            },
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_call_enforces_timeout_and_bounded_line_length() {
        // 1) Oversized line without newline is rejected before OOM.
        let mut huge = BufReader::new(std::io::Cursor::new(vec![b'x'; 2048]));
        let err = read_bounded_line(&mut huge, 256).await.unwrap_err();
        assert!(err.contains("exceeds max size"), "got {err}");

        // 2) Hung stdio server times out.
        let server = UpstreamServer {
            id: "hang".into(),
            transport: "stdio".into(),
            command: Some("sleep".into()),
            args: vec!["30".into()],
            env: HashMap::new(),
            url: None,
            headers: HashMap::new(),
            oauth: false,
        };
        let session = StdioSession::spawn(&server).await.unwrap();
        let err = session
            .io
            .lock()
            .await
            .call_with_limits(
                serde_json::json!({"jsonrpc":"2.0","id":1,"method":"ping"}),
                Duration::from_millis(150),
                1024,
            )
            .await
            .unwrap_err();
        assert!(err.contains("timed out"), "got {err}");
        // Once timed out, the session is poisoned so queued callers fail fast instead of reading desynced pipe data.
        let poisoned_err = session
            .io
            .lock()
            .await
            .call_with_limits(
                serde_json::json!({"jsonrpc":"2.0","id":2,"method":"ping"}),
                Duration::from_secs(5),
                1024,
            )
            .await
            .unwrap_err();
        assert!(poisoned_err.contains("poisoned"), "got {poisoned_err}");
        session.kill_and_wait().await;
    }
}
