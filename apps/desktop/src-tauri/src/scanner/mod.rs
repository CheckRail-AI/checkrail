//! Inventory orchestration. Native config parsing and drift detection live in the TS engine.

pub mod paths;

use crate::apply;
use crate::config::{self, ManifestState};
use crate::engine::EngineSupervisor;
use crate::state::AGENT_VERSION;

pub async fn run_scan(
    engine: &EngineSupervisor,
    org_slug: &str,
    device_id: &str,
    sync_bundles: Option<&[serde_json::Value]>,
) -> Result<serde_json::Value, String> {
    let manifest_state = config::load_manifest_state(org_slug)?.unwrap_or(ManifestState {
        fetched_at: chrono::Utc::now(),
        proxy_mode: "cloud_gateway".into(),
        poll_interval_minutes: 10,
        bundles: vec![],
    });
    let skill_packs_state = config::load_skill_packs_state(org_slug).unwrap_or_default();
    let merged = serde_json::json!({
        "spec": {
            "mcpServers": manifest_state
                .bundles
                .iter()
                .filter_map(|bundle| bundle.pointer("/manifest/spec/mcpServers"))
                .flat_map(|servers| servers.as_array().into_iter().flatten())
                .collect::<Vec<_>>()
        }
    });
    let keychain_keys: Vec<_> = apply::keychain_secrets(org_slug, &merged)
        .into_keys()
        .collect();
    let local_proxy_port = config::load_proxy_state(org_slug).map(|state| state.port);
    let gateway_base_url = if manifest_state.proxy_mode == "cloud_gateway" {
        Some(crate::state::default_gateway_url())
    } else {
        None
    };

    engine
        .request(
            "scan",
            serde_json::json!({
                "deviceId": device_id,
                "agentVersion": AGENT_VERSION,
                "orgSlug": org_slug,
                "os": super::OS_NAME,
                "home": paths::home_dir().to_string_lossy(),
                "manifestState": {
                    "fetchedAt": manifest_state.fetched_at,
                    "proxyMode": manifest_state.proxy_mode,
                    "pollIntervalMinutes": manifest_state.poll_interval_minutes,
                    "bundles": manifest_state.bundles,
                },
                "syncBundles": sync_bundles,
                "skillPacksState": skill_packs_state,
                "keychainKeys": keychain_keys,
                "localProxyPort": local_proxy_port,
                "gatewayBaseUrl": gateway_base_url,
            }),
        )
        .await
}
