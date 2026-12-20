//! Smoke harness for task 08 — starts local proxy, forwards one tools/call, flushes events.
//!
//! Usage (see scripts/smoke-local-proxy.sh):
//!   CHECKRAIL_EVENT_BATCH_MAX=1 local-proxy-smoke < config.json

use checkrail_agent_lib::local_mcp_proxy::ProxyManager;
use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SmokeConfig {
    org_slug: String,
    api_url: String,
    access_token: String,
    merged_manifest: serde_json::Value,
    env_secrets: HashMap<String, String>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let cfg: SmokeConfig = serde_json::from_str(&input)?;

    std::env::set_var("CHECKRAIL_EVENT_BATCH_MAX", "1");

    let http = reqwest::Client::new();
    let proxy = ProxyManager::new(http.clone());
    proxy
        .set_api_credentials(cfg.api_url.clone(), cfg.access_token.clone())
        .await;
    proxy
        .configure_servers(&cfg.merged_manifest, &cfg.env_secrets, &[])
        .await;
    let port = proxy.ensure_running(&cfg.org_slug).await?;

    tokio::time::sleep(Duration::from_millis(150)).await;

    let client = reqwest::Client::new();
    let list = client
        .post(format!("http://127.0.0.1:{port}/mock"))
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .send()
        .await?;
    if !list.status().is_success() {
        return Err(format!("tools/list failed: HTTP {}", list.status()).into());
    }

    let call = client
        .post(format!("http://127.0.0.1:{port}/mock"))
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{}}}"#)
        .send()
        .await?;
    if !call.status().is_success() {
        return Err(format!("tools/call failed: HTTP {}", call.status()).into());
    }

    proxy.events().flush().await?;
    tokio::time::sleep(Duration::from_millis(200)).await;

    println!("{}", port);
    Ok(())
}
