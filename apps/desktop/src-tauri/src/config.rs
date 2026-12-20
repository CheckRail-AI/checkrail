//! Managed configuration directory layout (task 03 / ADR-0001).
//!
//! ```text
//! ~/.checkrail/
//!   current.json                 # which org this device is enrolled in
//!   {orgSlug}/state/
//!     device.json                # device id + consent record
//!     manifest-state.json        # last synced bundle versions
//!     skill-packs.json           # installed pack hashes (task 11)
//!     proxy.json                 # local MCP proxy listen port (task 08)
//! ```

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn checkrail_root_for_mode(mode: AgentMode) -> PathBuf {
    if mode != AgentMode::Prod {
        if let Ok(root) = std::env::var("CHECKRAIL_ROOT") {
            if !root.is_empty() {
                return PathBuf::from(root);
            }
        }
    }
    dirs::home_dir()
        .expect("home directory must exist")
        .join(".checkrail")
}

pub fn checkrail_root() -> PathBuf {
    let mode = if cfg!(test) {
        AgentMode::Dev
    } else {
        agent_mode()
    };
    checkrail_root_for_mode(mode)
}

fn checkrail_home_override_for_mode(mode: AgentMode) -> Option<PathBuf> {
    if mode == AgentMode::Prod {
        return None;
    }
    std::env::var("CHECKRAIL_HOME")
        .ok()
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn managed_home_dir_for_mode(mode: AgentMode, debug_assertions: bool) -> PathBuf {
    if let Some(home) = checkrail_home_override_for_mode(mode) {
        return home;
    }
    if mode == AgentMode::Sandbox || (mode == AgentMode::Dev && debug_assertions) {
        return checkrail_root_for_mode(mode).join("sandbox-home");
    }
    dirs::home_dir().expect("home directory must exist")
}

fn using_isolated_home_for_mode(mode: AgentMode, debug_assertions: bool) -> bool {
    if mode == AgentMode::Prod {
        return false;
    }
    checkrail_home_override_for_mode(mode).is_some()
        || mode == AgentMode::Sandbox
        || (mode == AgentMode::Dev && debug_assertions)
}

/// Home directory for native AI tool configs, failing closed in Prod (ignoring
/// `CHECKRAIL_HOME` and `CHECKRAIL_ROOT`). Shared by both apply and scanner.
pub fn managed_home_dir() -> PathBuf {
    let mode = if cfg!(test) {
        AgentMode::Dev
    } else {
        agent_mode()
    };
    managed_home_dir_for_mode(mode, cfg!(debug_assertions))
}

/// True when apply/scan use an isolated home instead of the OS user home.
pub fn using_isolated_home() -> bool {
    let mode = if cfg!(test) {
        AgentMode::Dev
    } else {
        agent_mode()
    };
    using_isolated_home_for_mode(mode, cfg!(debug_assertions))
}

pub fn is_valid_org_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn org_state_dir(org_slug: &str) -> Result<PathBuf, String> {
    if !is_valid_org_slug(org_slug) {
        return Err(format!("invalid organization slug: {org_slug:?}"));
    }
    Ok(checkrail_root().join(org_slug).join("state"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentOrg {
    pub api_url: String,
    pub org_slug: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceState {
    pub device_id: String,
    pub organization_id: String,
    pub org_name: String,
    pub consent_version: String,
    pub consent_accepted_at: chrono::DateTime<chrono::Utc>,
    #[serde(default)]
    pub user_name: Option<String>,
    #[serde(default)]
    pub user_email: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestState {
    pub fetched_at: chrono::DateTime<chrono::Utc>,
    pub proxy_mode: String,
    pub poll_interval_minutes: u32,
    pub bundles: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SkillPacksState {
    pub packs: Vec<InstalledSkillPack>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSkillPack {
    pub slug: String,
    pub skill_pack_id: Option<String>,
    pub version: Option<u32>,
    pub content_hash: String,
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &PathBuf) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_json<T: Serialize>(path: &PathBuf, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| format!("write {}: {e}", path.display()))
}

fn write_json_private<T: Serialize>(path: &PathBuf, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let rand_suffix: u64 = getrandom::u64().map_err(|e| format!("OS random source: {e}"))?;
    let tmp = path.with_extension(format!(
        "json.tmp.{}.{seq}.{rand_suffix:016x}",
        std::process::id()
    ));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res: Result<(), String> = (|| {
        use std::io::Write;
        let mut file = opts
            .open(&tmp)
            .map_err(|e| format!("create {}: {e}", tmp.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("chmod {}: {e}", tmp.display()))?;
        }
        file.write_all(json.as_bytes())
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename {}: {e}", path.display())
    })
}

pub fn load_current_org() -> Option<CurrentOrg> {
    read_json(&checkrail_root().join("current.json"))
}

pub fn save_current_org(current: &CurrentOrg) -> Result<(), String> {
    if !is_valid_org_slug(&current.org_slug) {
        return Err(format!("invalid organization slug: {:?}", current.org_slug));
    }
    write_json(&checkrail_root().join("current.json"), current)
}

pub fn clear_current_org() {
    let _ = fs::remove_file(checkrail_root().join("current.json"));
}

pub fn load_device_state(org_slug: &str) -> Option<DeviceState> {
    read_json(&org_state_dir(org_slug).ok()?.join("device.json"))
}

pub fn save_device_state(org_slug: &str, state: &DeviceState) -> Result<(), String> {
    write_json(&org_state_dir(org_slug)?.join("device.json"), state)
}

pub fn save_manifest_state(org_slug: &str, state: &ManifestState) -> Result<(), String> {
    write_json(&org_state_dir(org_slug)?.join("manifest-state.json"), state)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyState {
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

pub fn load_proxy_state(org_slug: &str) -> Option<ProxyState> {
    read_json(&org_state_dir(org_slug).ok()?.join("proxy.json"))
}

pub fn save_proxy_state(org_slug: &str, state: &ProxyState) -> Result<(), String> {
    write_json_private(&org_state_dir(org_slug)?.join("proxy.json"), state)
}

pub fn clear_proxy_state(org_slug: &str) {
    if let Ok(dir) = org_state_dir(org_slug) {
        let _ = fs::remove_file(dir.join("proxy.json"));
    }
}

pub fn load_manifest_state(org_slug: &str) -> Result<Option<ManifestState>, String> {
    Ok(read_json(&org_state_dir(org_slug)?.join("manifest-state.json")))
}

pub fn load_skill_packs_state(org_slug: &str) -> Result<SkillPacksState, String> {
    Ok(read_json(&org_state_dir(org_slug)?.join("skill-packs.json")).unwrap_or_default())
}

pub fn save_skill_packs_state(org_slug: &str, state: &SkillPacksState) -> Result<(), String> {
    write_json(&org_state_dir(org_slug)?.join("skill-packs.json"), state)
}

/// Ensure the managed layout exists, including the skill-packs placeholder
/// that task 11 will populate.
pub fn init_org_layout(org_slug: &str) -> Result<(), String> {
    let dir = org_state_dir(org_slug)?;
    fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let packs = dir.join("skill-packs.json");
    if !packs.exists() {
        write_json(&packs, &SkillPacksState::default())?;
    }
    Ok(())
}

pub fn remove_org_layout(org_slug: &str) {
    if !is_valid_org_slug(org_slug) {
        log::warn!("refusing to remove org layout for invalid slug: {org_slug:?}");
        return;
    }
    let _ = fs::remove_dir_all(checkrail_root().join(org_slug));
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPreferences {
    #[serde(default)]
    pub launch_at_login: bool,
}

pub fn load_agent_preferences() -> AgentPreferences {
    read_json(&checkrail_root().join("agent-preferences.json")).unwrap_or_default()
}

pub fn save_agent_preferences(prefs: &AgentPreferences) -> Result<(), String> {
    write_json(&checkrail_root().join("agent-preferences.json"), prefs)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentMode {
    Dev,
    Sandbox,
    Prod,
}

fn resolve_agent_mode(compile_time_mode: Option<&str>, debug_assertions: bool) -> AgentMode {
    match compile_time_mode {
        Some("prod") => AgentMode::Prod,
        Some("sandbox") => AgentMode::Sandbox,
        Some("dev") => AgentMode::Dev,
        _ if debug_assertions => AgentMode::Dev,
        _ => AgentMode::Prod,
    }
}

pub fn agent_mode() -> AgentMode {
    resolve_agent_mode(option_env!("AGENT_MODE"), cfg!(debug_assertions))
}

pub fn is_dev_mode() -> bool {
    match agent_mode() {
        AgentMode::Prod => false,
        AgentMode::Sandbox | AgentMode::Dev => true,
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::with_env;

    #[test]
    fn layout_round_trip() {
        let tmp = std::env::temp_dir().join(format!("checkrail-test-{}", std::process::id()));
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let prev_home = std::env::var("CHECKRAIL_HOME").ok();
            std::env::remove_var("CHECKRAIL_HOME");

            init_org_layout("acme-corp").unwrap();
            assert!(org_state_dir("acme-corp").unwrap().join("skill-packs.json").exists());

            let device = DeviceState {
                device_id: "dev_1".into(),
                organization_id: "org_1".into(),
                org_name: "Acme Corp".into(),
                consent_version: "2026-06-01".into(),
                consent_accepted_at: chrono::Utc::now(),
                user_name: None,
                user_email: None,
            };
            save_device_state("acme-corp", &device).unwrap();
            let loaded = load_device_state("acme-corp").unwrap();
            assert_eq!(loaded.device_id, "dev_1");

            save_current_org(&CurrentOrg {
                api_url: "http://localhost:3001".into(),
                org_slug: "acme-corp".into(),
            })
            .unwrap();
            assert_eq!(load_current_org().unwrap().org_slug, "acme-corp");

            clear_current_org();
            assert!(load_current_org().is_none());

            remove_org_layout("acme-corp");

            match prev_home {
                Some(p) => std::env::set_var("CHECKRAIL_HOME", p),
                None => std::env::remove_var("CHECKRAIL_HOME"),
            }
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_agent_modes() {
        let mode = agent_mode();
        match mode {
            AgentMode::Prod => {
                assert!(!is_dev_mode());
            }
            AgentMode::Sandbox | AgentMode::Dev => {
                assert!(is_dev_mode());
            }
        }
    }

    #[test]
    fn release_defaults_to_prod_when_agent_mode_unset() {
        assert_eq!(resolve_agent_mode(None, false), AgentMode::Prod);
        assert_eq!(resolve_agent_mode(Some(""), false), AgentMode::Prod);
        assert_eq!(resolve_agent_mode(None, true), AgentMode::Dev);
        assert_eq!(resolve_agent_mode(Some("sandbox"), false), AgentMode::Sandbox);
        assert_eq!(resolve_agent_mode(Some("prod"), true), AgentMode::Prod);
    }

    #[test]
    fn prod_mode_ignores_checkrail_root_and_home_overrides() {
        let fake_root = std::env::temp_dir().join(format!("checkrail-prod-root-{}", std::process::id()));
        let fake_home = std::env::temp_dir().join(format!("checkrail-prod-home-{}", std::process::id()));
        with_env("CHECKRAIL_ROOT", Some(&fake_root), || {
            let prev_home = std::env::var("CHECKRAIL_HOME").ok();
            std::env::set_var("CHECKRAIL_HOME", &fake_home);

            let expected_home = dirs::home_dir().unwrap();
            assert_eq!(
                checkrail_root_for_mode(AgentMode::Prod),
                expected_home.join(".checkrail")
            );
            assert_eq!(checkrail_home_override_for_mode(AgentMode::Prod), None);
            assert_eq!(
                managed_home_dir_for_mode(AgentMode::Prod, false),
                expected_home
            );

            assert_eq!(checkrail_root_for_mode(AgentMode::Dev), fake_root);
            assert_eq!(
                checkrail_home_override_for_mode(AgentMode::Dev),
                Some(fake_home.clone())
            );
            assert_eq!(
                checkrail_home_override_for_mode(AgentMode::Sandbox),
                Some(fake_home.clone())
            );

            // Sandbox uses sandbox-home even in release builds (debug_assertions == false) when CHECKRAIL_HOME is unset.
            std::env::remove_var("CHECKRAIL_HOME");
            assert_eq!(
                managed_home_dir_for_mode(AgentMode::Sandbox, false),
                fake_root.join("sandbox-home")
            );
            assert!(using_isolated_home_for_mode(AgentMode::Sandbox, false));
            assert!(!using_isolated_home_for_mode(AgentMode::Prod, true));

            match prev_home {
                Some(p) => std::env::set_var("CHECKRAIL_HOME", p),
                None => std::env::remove_var("CHECKRAIL_HOME"),
            }
        });
    }

    #[cfg(unix)]
    #[test]
    fn proxy_state_file_uses_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!("checkrail-proxy-perms-{}", std::process::id()));
        with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            save_proxy_state(
                "acme-corp",
                &ProxyState {
                    port: 9999,
                    token: Some("secret-token".into()),
                },
            )
            .unwrap();
            let path = org_state_dir("acme-corp").unwrap().join("proxy.json");
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        });
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn org_slug_validation_blocks_traversal_and_protects_outside_dirs() {
        let too_long = "a".repeat(65);
        for bad in ["", ".", "..", "../victim", "a/b", "a\\b", "acme corp", "a.b", &too_long] {
            assert!(!is_valid_org_slug(bad), "expected {bad:?} to be invalid");
            assert!(org_state_dir(bad).is_err(), "expected org_state_dir({bad:?}) to err");
        }
        let max_len = "a".repeat(64);
        for good in ["acme", "acme-corp", "Org_123", &max_len] {
            assert!(is_valid_org_slug(good), "expected {good:?} to be valid");
            assert!(org_state_dir(good).is_ok());
        }

        let parent = std::env::temp_dir().join(format!("checkrail-trav-{}", std::process::id()));
        let root = parent.join("root");
        let victim = parent.join("victim");
        let _ = fs::remove_dir_all(&parent);
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&victim).unwrap();
        fs::write(victim.join("keep.txt"), "safe").unwrap();

        with_env("CHECKRAIL_ROOT", Some(&root), || {
            remove_org_layout("../victim");
            remove_org_layout("..");
            remove_org_layout(".");
            remove_org_layout("");
            assert!(victim.join("keep.txt").exists(), "victim dir must survive traversal");
            assert!(root.exists(), "checkrail root must survive empty/dot slug");
            assert!(init_org_layout("../victim").is_err());
        });
        let _ = fs::remove_dir_all(&parent);
    }
}
