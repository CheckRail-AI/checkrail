//! Browser PKCE login (RFC 8252 loopback redirect).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::api_client::{self, TokenPair};

/// Longer than the 15 minutes an emailed sign-in link works, so a slow email still gets back here.
const LOGIN_TIMEOUT_SECS: u64 = 20 * 60;
const CALLBACK_READ_TIMEOUT_SECS: u64 = 5;

const SUCCESS_HTML: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>Signed in</title>\
<style>body{font-family:system-ui;display:grid;place-items:center;min-height:100vh;margin:0}</style></head>\
<body><div><h2>Device authorized</h2><p>You can close this window and return to the agent.</p></div></body></html>";

const ERROR_HTML: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>Sign-in failed</title>\
<style>body{font-family:system-ui;display:grid;place-items:center;min-height:100vh;margin:0}</style></head>\
<body><div><h2>Sign-in failed</h2><p>Invalid or incomplete authorization callback. Return to the agent and try again.</p></div></body></html>";

fn random_b64url(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("OS random source");
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn pkce_pair() -> (String, String) {
    let verifier = random_b64url(32);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

pub fn build_authorize_url(
    api_url: &str,
    challenge: &str,
    redirect_uri: &str,
    state: &str,
) -> String {
    let mut url = url::Url::parse(api_url).expect("api_url is validated at startup");
    url.set_path("/device/authorize");
    url.query_pairs_mut()
        .append_pair("client_id", "desktop")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", state);
    url.to_string()
}

/// Accept loopback connections until the /callback request arrives, then
/// return the `code` query param. Other requests (favicon etc.) get a 404.
async fn wait_for_callback(listener: TcpListener, expected_state: &str) -> Result<String, String> {
    wait_for_callback_with_read_timeout(
        listener,
        expected_state,
        std::time::Duration::from_secs(CALLBACK_READ_TIMEOUT_SECS),
    )
    .await
}

async fn wait_for_callback_with_read_timeout(
    listener: TcpListener,
    expected_state: &str,
    read_timeout: std::time::Duration,
) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("loopback accept failed: {e}"))?;

        let mut buf = vec![0u8; 4096];
        let n = match tokio::time::timeout(read_timeout, stream.read(&mut buf)).await {
            Ok(Ok(0)) => continue,
            Ok(Ok(n)) => n,
            Ok(Err(_)) | Err(_) => continue,
        };
        let request = String::from_utf8_lossy(&buf[..n]);

        let path = request
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("/");

        let Ok(parsed) = url::Url::parse(&format!("http://127.0.0.1{path}")) else {
            let _ = stream
                .write_all(b"HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await;
            let _ = stream.shutdown().await;
            continue;
        };

        if parsed.path() != "/callback" {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await;
            continue;
        }

        let query: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();

        let state_ok = query.get("state").map(String::as_str) == Some(expected_state);
        let code = query.get("code").filter(|c| !c.is_empty()).cloned();

        if !state_ok || code.is_none() {
            let response = format!(
                "HTTP/1.1 400 Bad Request\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                ERROR_HTML.len(),
                ERROR_HTML
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
            if !state_ok {
                return Err("state mismatch in OAuth callback".into());
            }
            return Err("missing code in OAuth callback".into());
        }

        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            SUCCESS_HTML.len(),
            SUCCESS_HTML
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.shutdown().await;

        return Ok(code.unwrap());
    }
}

/// Full browser PKCE flow: open the system browser at /device/authorize,
/// catch the loopback redirect, exchange the code for tokens.
pub async fn browser_login(
    http: &reqwest::Client,
    api_url: &str,
    open_url: impl FnOnce(String) -> Result<(), String>,
) -> Result<TokenPair, String> {
    let (verifier, challenge) = pkce_pair();
    let state = random_b64url(16);

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("could not bind loopback port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("loopback addr: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let authorize_url = build_authorize_url(api_url, &challenge, &redirect_uri, &state);
    open_url(authorize_url)?;

    let code = tokio::time::timeout(
        std::time::Duration::from_secs(LOGIN_TIMEOUT_SECS),
        wait_for_callback(listener, &state),
    )
    .await
    .map_err(|_| "sign-in timed out — no browser callback within 20 minutes".to_string())??;

    api_client::exchange_code(http, api_url, &code, &verifier, &redirect_uri)
        .await
        .map_err(|e| format!("token exchange failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_s256_of_verifier() {
        let (verifier, challenge) = pkce_pair();
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, expected);
        // base64url, no padding
        assert!(!verifier.contains('='));
        assert!(!challenge.contains('='));
        assert_eq!(verifier.len(), 43); // 32 bytes -> 43 chars
    }

    #[test]
    fn authorize_url_contains_required_params() {
        let url = build_authorize_url(
            "http://localhost:3001",
            "challenge123",
            "http://127.0.0.1:51723/callback",
            "state456",
        );
        assert!(url.starts_with("http://localhost:3001/device/authorize?"));
        assert!(url.contains("client_id=desktop"));
        // The org comes from the browser session, never the desktop.
        assert!(!url.contains("org_slug"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A51723%2Fcallback"));
    }

    #[tokio::test]
    async fn callback_listener_extracts_code_and_validates_state() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move { wait_for_callback(listener, "good-state").await });

        // Unrelated request first (e.g. favicon) is ignored.
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(b"GET /favicon.ico HTTP/1.1\r\nhost: x\r\n\r\n").await.unwrap();
        drop(s);

        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(b"GET /callback?code=abc123&state=good-state HTTP/1.1\r\nhost: x\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        s.read_to_string(&mut response).await.unwrap();
        assert!(response.contains("200 OK"));

        assert_eq!(server.await.unwrap().unwrap(), "abc123");
    }

    #[tokio::test]
    async fn callback_listener_rejects_state_mismatch() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { wait_for_callback(listener, "expected").await });

        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(b"GET /callback?code=abc&state=forged HTTP/1.1\r\nhost: x\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        s.read_to_string(&mut response).await.unwrap();

        assert!(response.contains("400 Bad Request"), "got {response}");
        assert!(!response.contains("Device authorized"), "got {response}");
        assert!(server.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn callback_listener_returns_400_on_missing_code_and_ignores_stalled_connection() {
        // 1) Missing code gets 400 error HTML, not "Device authorized".
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { wait_for_callback(listener, "expected").await });

        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(b"GET /callback?state=expected HTTP/1.1\r\nhost: x\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        s.read_to_string(&mut response).await.unwrap();
        assert!(response.contains("400 Bad Request"), "got {response}");
        assert!(!response.contains("Device authorized"), "got {response}");
        assert!(server.await.unwrap().is_err());

        // 2) Silent/stalled connection times out quickly and lets the real callback succeed.
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            wait_for_callback_with_read_timeout(
                listener,
                "good-state",
                std::time::Duration::from_millis(100),
            )
            .await
        });

        let _stalled = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;

        let mut real = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        real.write_all(b"GET /callback?code=real123&state=good-state HTTP/1.1\r\nhost: x\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        real.read_to_string(&mut response).await.unwrap();
        assert!(response.contains("200 OK"), "got {response}");
        assert_eq!(server.await.unwrap().unwrap(), "real123");
    }
}
