//! Native config paths — mirrors `@checkrail-ai/adapters-shared` paths.
//!
//! In dev builds (`debug_assertions`), managed Cursor/Claude/Gemini/Antigravity configs are
//! written under `{CHECKRAIL_ROOT}/sandbox-home` unless `CHECKRAIL_HOME` is set, so
//! `tauri dev` never touches the employee's real `~/.cursor` tree.

use std::fs;
use std::path::PathBuf;

use crate::config;

#[cfg(test)]
const SANDBOX_HOME_DIR: &str = "sandbox-home";

/// Home directory for native AI tool configs (`.cursor`, `.claude`, `.gemini`).
/// Delegates to `config::managed_home_dir()` so apply and scanner always agree
/// across Dev, Sandbox, and Prod modes.
pub fn home_dir() -> PathBuf {
    config::managed_home_dir()
}

/// True when apply/scan use a sandbox home instead of the OS user home.
pub fn using_isolated_home() -> bool {
    config::using_isolated_home()
}

/// Create the standard managed-tool layout inside the sandbox home.
pub fn init_sandbox_home() -> Result<(), String> {
    if !using_isolated_home() {
        return Ok(());
    }
    let home = home_dir();
    for dir in [
        home.join(".cursor").join("skills"),
        home.join(".claude").join("skills"),
        home.join(".gemini").join("skills"),
        home.join(".gemini").join("config").join("skills"),
        home.join(".config").join("opencode").join("skills"),
    ] {
        fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::with_env;

    #[test]
    fn checkrail_home_env_overrides() {
        let tmp = std::env::temp_dir().join(format!("checkrail-home-test-{}", std::process::id()));
        with_env("CHECKRAIL_HOME", Some(&tmp), || {
            assert_eq!(home_dir(), tmp);
            assert!(using_isolated_home());
        });
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn debug_default_sandbox_under_checkrail_root() {
        let root = std::env::temp_dir().join(format!("checkrail-root-test-{}", std::process::id()));
        with_env("CHECKRAIL_ROOT", Some(&root), || {
            let prev_home = std::env::var("CHECKRAIL_HOME").ok();
            std::env::remove_var("CHECKRAIL_HOME");
            assert_eq!(home_dir(), root.join(SANDBOX_HOME_DIR));
            init_sandbox_home().unwrap();
            assert!(root
                .join(SANDBOX_HOME_DIR)
                .join(".cursor")
                .join("skills")
                .is_dir());
            match prev_home {
                Some(p) => std::env::set_var("CHECKRAIL_HOME", p),
                None => std::env::remove_var("CHECKRAIL_HOME"),
            }
        });
        let _ = fs::remove_dir_all(&root);
    }
}
