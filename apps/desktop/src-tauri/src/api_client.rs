//! Typed client for the control plane API (apps/api).

use serde::{Deserialize, Serialize};

#[derive(Debug)]
pub enum ApiError {
    /// Member deactivated or token chain revoked — agent must stop sync.
    Revoked,
    /// Local session or refresh token missing — treat as signed out, never revoked.
    SignedOut,
    /// Non-success HTTP response (status, error body).
    Http(u16, String),
    Network(String),
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Revoked => write!(f, "access revoked"),
            ApiError::SignedOut => write!(f, "not signed in"),
            ApiError::Http(status, body) => write!(f, "HTTP {status}: {body}"),
            ApiError::Network(e) => write!(f, "network error: {e}"),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct TokenPair {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserContext {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgContext {
    pub organization_id: String,
    pub name: String,
    pub slug: String,
    pub privacy_policy_url: Option<String>,
    #[serde(default)]
    pub user: Option<UserContext>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    pub hostname: String,
    pub os: &'static str,
    pub agent_version: String,
    pub consent_version: String,
    pub consent_accepted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResponse {
    pub proxy_mode: String,
    pub poll_interval_minutes: u32,
    pub bundles: Vec<serde_json::Value>,
    #[serde(default)]
    pub merged_manifest: Option<serde_json::Value>,
    #[serde(default)]
    pub skill_pack_downloads: Vec<serde_json::Value>,
    /// Fail closed (ADR-0021): a sync response missing `toolPolicy` is rejected
    /// rather than silently defaulting to allow-all.
    pub tool_policy: ToolPolicySync,
}

/// The Member's tool policy (ADR-0021). The Rust local proxy cannot evaluate rules,
/// so it only reads which servers have deny rules and refuses to serve them; the
/// rest passes through to the engine's loopback RS, which evaluates them.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPolicySync {
    pub rules: Vec<serde_json::Value>,
    #[serde(default)]
    pub agent_clients: Vec<serde_json::Value>,
    #[serde(default)]
    pub team_ids: Vec<String>,
    pub servers_with_deny_rules: Vec<String>,
}

impl ToolPolicySync {
    /// Fail-closed server deny list for the Rust local proxy: unions `servers_with_deny_rules`
    /// with any server carrying a `deny` rule in `rules`. If any rule entry is malformed and
    /// cannot be safely classified, every server in `merged_manifest` is refused.
    pub fn effective_servers_with_deny_rules(&self, merged_manifest: &serde_json::Value) -> Vec<String> {
        let mut denied: std::collections::BTreeSet<String> =
            self.servers_with_deny_rules.iter().cloned().collect();
        let mut fail_closed_all = false;
        for rule in &self.rules {
            let effect = rule.get("effect").and_then(|v| v.as_str());
            let server_id = rule
                .get("mcpServerId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty());
            match effect {
                Some("allow") => {}
                Some("deny") => match server_id {
                    Some(id) => {
                        denied.insert(id.to_string());
                    }
                    None => fail_closed_all = true,
                },
                _ => fail_closed_all = true,
            }
        }
        if fail_closed_all {
            if let Some(servers) = merged_manifest
                .pointer("/spec/mcpServers")
                .and_then(|v| v.as_array())
            {
                for server in servers {
                    if let Some(id) = server.get("id").and_then(|v| v.as_str()) {
                        denied.insert(id.to_string());
                    }
                }
            }
        }
        denied.into_iter().collect()
    }
}

pub(crate) async fn parse_error(res: reqwest::Response) -> ApiError {
    let status = res.status().as_u16();
    let body = res.text().await.unwrap_or_default();
    // The API signals offboarding with access_revoked (403 on refresh,
    // 401 token_revoked/access_revoked on device routes).
    if body.contains("access_revoked") || body.contains("token_revoked") {
        return ApiError::Revoked;
    }
    ApiError::Http(status, body)
}

async fn token_request(
    http: &reqwest::Client,
    api_url: &str,
    body: serde_json::Value,
) -> Result<TokenPair, ApiError> {
    let res = http
        .post(format!("{api_url}/oauth/token"))
        .json(&body)
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    if !res.status().is_success() {
        return Err(parse_error(res).await);
    }
    res.json().await.map_err(|e| ApiError::Network(e.to_string()))
}

pub async fn exchange_code(
    http: &reqwest::Client,
    api_url: &str,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
) -> Result<TokenPair, ApiError> {
    token_request(
        http,
        api_url,
        serde_json::json!({
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": verifier,
            "redirect_uri": redirect_uri,
        }),
    )
    .await
}

pub async fn refresh_tokens(
    http: &reqwest::Client,
    api_url: &str,
    refresh_token: &str,
) -> Result<TokenPair, ApiError> {
    let result = token_request(
        http,
        api_url,
        serde_json::json!({
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        }),
    )
    .await;
    // A dead refresh chain (expired, or revoked after a replay) answers 400
    // invalid_grant: the local session is unrecoverable, so sign in again.
    // access_revoked/token_revoked were already mapped to Revoked by parse_error.
    match result {
        Err(ApiError::Http(400, body)) if is_invalid_grant(&body) => Err(ApiError::SignedOut),
        other => other,
    }
}

fn is_invalid_grant(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error")?.as_str().map(|e| e == "invalid_grant"))
        .unwrap_or(false)
}

async fn get_json<T: for<'de> Deserialize<'de>>(
    http: &reqwest::Client,
    api_url: &str,
    path: &str,
    access: &str,
) -> Result<T, ApiError> {
    let res = http
        .get(format!("{api_url}{path}"))
        .bearer_auth(access)
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    if !res.status().is_success() {
        return Err(parse_error(res).await);
    }
    res.json().await.map_err(|e| ApiError::Network(e.to_string()))
}

pub async fn get_org_context(
    http: &reqwest::Client,
    api_url: &str,
    access: &str,
) -> Result<OrgContext, ApiError> {
    get_json(http, api_url, "/v1/devices/me/org", access).await
}

pub async fn register_device(
    http: &reqwest::Client,
    api_url: &str,
    access: &str,
    req: &RegisterRequest,
) -> Result<String, ApiError> {
    let res = http
        .post(format!("{api_url}/v1/devices/register"))
        .bearer_auth(access)
        .json(req)
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    if !res.status().is_success() {
        return Err(parse_error(res).await);
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RegisterResponse {
        device_id: String,
    }
    let body: RegisterResponse = res.json().await.map_err(|e| ApiError::Network(e.to_string()))?;
    Ok(body.device_id)
}

/// Report in; answers with the server's release, when it sends one.
pub async fn heartbeat(
    http: &reqwest::Client,
    api_url: &str,
    access: &str,
    agent_version: &str,
) -> Result<Option<String>, ApiError> {
    let res = http
        .post(format!("{api_url}/v1/devices/me/heartbeat"))
        .bearer_auth(access)
        .json(&serde_json::json!({ "agentVersion": agent_version }))
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    if !res.status().is_success() {
        return Err(parse_error(res).await);
    }
    #[derive(Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HeartbeatResponse {
        server_version: Option<String>,
    }
    // An older server sends no version; that never fails the heartbeat.
    let body: HeartbeatResponse = res.json().await.unwrap_or_default();
    Ok(body.server_version)
}

pub async fn fetch_sync(
    http: &reqwest::Client,
    api_url: &str,
    access: &str,
) -> Result<SyncResponse, ApiError> {
    get_json(http, api_url, "/v1/devices/me/sync", access).await
}

pub async fn upload_inventory(
    http: &reqwest::Client,
    api_url: &str,
    access: &str,
    snapshot: &serde_json::Value,
) -> Result<(), ApiError> {
    let res = http
        .post(format!("{api_url}/v1/devices/me/inventory"))
        .bearer_auth(access)
        .json(&serde_json::json!({
            "capturedAt": snapshot.get("capturedAt"),
            "payload": snapshot,
        }))
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    if !res.status().is_success() {
        return Err(parse_error(res).await);
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSeriesPoint {
    pub date: String,
    pub count: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageToolRow {
    pub mcp_server_id: String,
    pub tool_name: String,
    pub invocations: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyUsageResponse {
    pub total_invocations: u64,
    pub error_rate: f64,
    pub last_active: Option<String>,
    pub top_tools: Vec<UsageToolRow>,
    pub series: Vec<UsageSeriesPoint>,
    pub window: UsageWindow,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub from: String,
    pub to: String,
}

pub async fn fetch_my_usage(
    http: &reqwest::Client,
    api_url: &str,
    access: &str,
    preset: &str,
) -> Result<MyUsageResponse, ApiError> {
    get_json(
        http,
        api_url,
        &format!("/v1/devices/me/usage?preset={preset}"),
        access,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_response_rejects_missing_or_incomplete_tool_policy() {
        let missing = serde_json::json!({
            "proxyMode": "local_proxy",
            "pollIntervalMinutes": 10,
            "bundles": []
        });
        assert!(
            serde_json::from_value::<SyncResponse>(missing).is_err(),
            "missing toolPolicy must fail deserialization rather than defaulting to allow-all"
        );

        let null_policy = serde_json::json!({
            "proxyMode": "local_proxy",
            "pollIntervalMinutes": 10,
            "bundles": [],
            "toolPolicy": null
        });
        assert!(serde_json::from_value::<SyncResponse>(null_policy).is_err());

        let missing_deny_list = serde_json::json!({
            "proxyMode": "local_proxy",
            "pollIntervalMinutes": 10,
            "bundles": [],
            "toolPolicy": { "rules": [] }
        });
        assert!(serde_json::from_value::<SyncResponse>(missing_deny_list).is_err());

        let valid = serde_json::json!({
            "proxyMode": "local_proxy",
            "pollIntervalMinutes": 10,
            "bundles": [],
            "toolPolicy": {
                "rules": [],
                "agentClients": [],
                "teamIds": [],
                "serversWithDenyRules": ["jira"]
            }
        });
        let parsed: SyncResponse = serde_json::from_value(valid).unwrap();
        assert_eq!(parsed.tool_policy.servers_with_deny_rules, vec!["jira"]);
    }

    #[test]
    fn effective_servers_with_deny_rules_derives_deny_rules_and_fails_closed_on_malformed() {
        let manifest = serde_json::json!({
            "spec": {
                "mcpServers": [
                    { "id": "jira", "transport": "http", "url": "https://jira.example/mcp" },
                    { "id": "github", "transport": "http", "url": "https://github.example/mcp" }
                ]
            }
        });

        let mismatched = ToolPolicySync {
            rules: vec![serde_json::json!({
                "mcpServerId": "jira",
                "selectorKind": "any",
                "subjectKind": "all_members",
                "effect": "deny"
            })],
            agent_clients: vec![],
            team_ids: vec![],
            servers_with_deny_rules: vec![],
        };
        assert_eq!(
            mismatched.effective_servers_with_deny_rules(&manifest),
            vec!["jira".to_string()]
        );

        let malformed = ToolPolicySync {
            rules: vec![serde_json::json!({ "unexpected": true })],
            agent_clients: vec![],
            team_ids: vec![],
            servers_with_deny_rules: vec![],
        };
        assert_eq!(
            malformed.effective_servers_with_deny_rules(&manifest),
            vec!["github".to_string(), "jira".to_string()]
        );
    }
}
