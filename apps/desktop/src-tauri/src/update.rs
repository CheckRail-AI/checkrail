//! The agent's own updates.
//!
//! The heartbeat answers with the server's release number, which the agent
//! shares. A build made with `plugins.updater` (docs/desktop/code-signing.md)
//! then fetches the signed update; any other build only shows a notice, because
//! whoever built it also distributes it (ADR-0026).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::state::{AgentUpdate, AppState, AGENT_VERSION};

const RETRY_AFTER: Duration = Duration::from_secs(60 * 60);
/// Per request; `Updates::fetching` is what keeps two downloads from overlapping.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
pub struct Updates {
    inner: Mutex<Inner>,
    /// Held for a whole download.
    fetching: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Inner {
    next_try: Option<Instant>,
    /// ponytail: kept in memory until the agent stops (tens of MB). A cache file
    /// would have to be fetched, stored and verified again to save that.
    ready: Option<Ready>,
    restart_requested: bool,
}

struct Ready {
    update: Update,
    bytes: Vec<u8>,
    asks_admin: bool,
}

/// Register the updater only when this build carries its key and address.
pub fn setup(app: &AppHandle) -> tauri::Result<bool> {
    let Some(config) = app.config().plugins.0.get("updater") else {
        return Ok(false);
    };
    if !requires_signed_version(config) {
        log::error!("agent updates are off: this build's plugins.updater lacks requireSignedVersion");
        return Ok(false);
    }
    app.plugin(tauri_plugin_updater::Builder::new().build())?;
    Ok(true)
}

/// Without it, a tampered latest.json could pass off an old signed build as a new one.
fn requires_signed_version(config: &serde_json::Value) -> bool {
    config["requireSignedVersion"] == true
}

/// False when either side is not a version we can read.
pub fn is_newer(version: &str, than: &str) -> bool {
    match (semver::Version::parse(version), semver::Version::parse(than)) {
        (Ok(version), Ok(than)) => version > than,
        _ => false,
    }
}

/// Download the update the server's version announces, at most once an hour.
pub async fn fetch(app: &AppHandle) {
    let state = app.state::<AppState>();
    let server = {
        let agent = state.agent.lock().await;
        match &agent.server_version {
            Some(version) if agent.self_updating => version.clone(),
            _ => return,
        }
    };
    let Ok(_fetching) = state.updates.fetching.try_lock() else {
        return;
    };
    let have = {
        let mut inner = state.updates.inner.lock().unwrap();
        let have = inner
            .ready
            .as_ref()
            .map_or(AGENT_VERSION.to_string(), |r| r.update.version.clone());
        if !is_newer(&server, &have) || inner.next_try.is_some_and(|at| Instant::now() < at) {
            return;
        }
        inner.next_try = Some(Instant::now() + RETRY_AFTER);
        have
    };

    match download(app, &have).await {
        Ok(Some(ready)) => {
            log::info!("agent update {} is ready to install", ready.update.version);
            let update = AgentUpdate {
                version: ready.update.version.clone(),
                asks_admin: ready.asks_admin,
            };
            state.updates.inner.lock().unwrap().ready = Some(ready);
            let view = {
                let mut agent = state.agent.lock().await;
                agent.update_ready = Some(update);
                agent.view()
            };
            crate::sync::emit_view(app, view);
        }
        Ok(None) => log::info!("server runs {server}, but no newer agent is published yet"),
        Err(e) => log::warn!("agent update failed, trying again in an hour: {e}"),
    }
}

async fn download(app: &AppHandle, have: &str) -> tauri_plugin_updater::Result<Option<Ready>> {
    let updater = app.updater_builder().timeout(DOWNLOAD_TIMEOUT).build()?;
    let Some(update) = updater.check().await? else {
        return Ok(None);
    };
    if !is_newer(&update.version, have) {
        return Ok(None);
    }
    // Checks the signature against the public key in this build.
    let bytes = update.download(|_, _| {}, || {}).await?;
    Ok(Some(Ready { update, bytes, asks_admin: asks_admin() }))
}

/// Our .msi installs for every user, which Windows only lets an administrator do.
#[cfg(not(target_os = "macos"))]
fn asks_admin() -> bool {
    true
}

/// True when this user cannot replace the app, e.g. because MDM installed it.
#[cfg(target_os = "macos")]
fn asks_admin() -> bool {
    use std::os::unix::ffi::OsStrExt;
    let writable = |path: &std::path::Path| {
        std::ffi::CString::new(path.as_os_str().as_bytes())
            // SAFETY: `p` is a valid NUL-terminated string that outlives the call.
            .is_ok_and(|p| unsafe { libc::access(p.as_ptr(), libc::W_OK) } == 0)
    };
    // CheckRail Agent.app/Contents/MacOS/<binary>
    let exe = std::env::current_exe().ok();
    match exe.as_deref().and_then(|p| p.ancestors().nth(3)) {
        Some(bundle) => !(writable(bundle) && bundle.parent().is_some_and(writable)),
        None => true,
    }
}

/// Restart now; `install_on_exit` does the rest.
pub fn restart(app: &AppHandle) -> Result<(), String> {
    {
        let state = app.state::<AppState>();
        let mut inner = state.updates.inner.lock().unwrap();
        if inner.ready.is_none() {
            return Err("no update is ready to install".into());
        }
        inner.restart_requested = true;
    }
    app.request_restart();
    Ok(())
}

/// Swap in the downloaded update as the agent stops, never under a running one:
/// its engine and Keychain access depend on the files it was started from.
/// An update that needs an administrator only installs when someone asked for it,
/// so quitting or shutting down never raises a password prompt.
pub fn install_on_exit(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (ready, restart_requested) = {
        let mut inner = state.updates.inner.lock().unwrap();
        (inner.ready.take(), inner.restart_requested)
    };
    let Some(ready) = ready else {
        return;
    };
    if ready.asks_admin && !restart_requested {
        return;
    }
    // On Windows this starts the installer, which reopens the agent, and exits here.
    match ready.update.install(&ready.bytes) {
        Ok(()) => log::info!("installed agent update {}", ready.update.version),
        Err(e) => log::error!("could not install agent update {}: {e}", ready.update.version),
    }
}

#[cfg(test)]
mod tests {
    use super::{is_newer, requires_signed_version};
    use serde_json::json;

    #[test]
    fn updates_need_signed_versions() {
        assert!(requires_signed_version(&json!({ "pubkey": "k", "requireSignedVersion": true })));
        assert!(!requires_signed_version(&json!({ "pubkey": "k", "requireSignedVersion": false })));
        assert!(!requires_signed_version(&json!({ "pubkey": "k" })));
    }

    #[test]
    fn newer_compares_numbers_and_ignores_unreadable_versions() {
        assert!(is_newer("0.10.0", "0.9.0"));
        assert!(!is_newer("0.2.0", "0.2.0"));
        assert!(!is_newer("0.1.9", "0.2.0"));
        assert!(!is_newer("main", "0.2.0"));
        assert!(!is_newer("", "0.2.0"));
    }
}
