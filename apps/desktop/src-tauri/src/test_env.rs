//! Serializes env-var overrides for unit tests (process-global state).

use std::sync::Mutex;

static ENV_LOCK: Mutex<()> = Mutex::new(());

pub fn with_env(key: &str, value: Option<&std::path::Path>, f: impl FnOnce()) {
    let _guard = ENV_LOCK.lock().unwrap();
    let prev = std::env::var(key).ok();
    match value {
        Some(v) => std::env::set_var(key, v),
        None => std::env::remove_var(key),
    }
    f();
    match prev {
        Some(p) => std::env::set_var(key, p),
        None => std::env::remove_var(key),
    }
}
