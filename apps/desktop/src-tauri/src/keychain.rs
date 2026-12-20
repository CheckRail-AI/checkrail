//! OS keychain access (macOS Keychain / Windows Credential Manager).
//!
//! Namespace isolation (ADR-0003):
//! - Device auth credentials (`refresh_token`) live under service `checkrail.auth.{org}`.
//! - User/MCP secrets (`${KEYCHAIN:...}`) live under service `checkrail.{org}` with account
//!   names prefixed by `mcp:`, and reserved key names are rejected at every layer.
//! Resolved values must never be logged.

use keyring::Entry;
use std::collections::HashMap;
use std::sync::Mutex;

pub const REFRESH_TOKEN_KEY: &str = "refresh_token";
const MCP_KEY_PREFIX: &str = "mcp:";

/// Reserved or malformed key names that MCP bundles and keychain IPC commands
/// may never read, write, or delete.
pub fn is_reserved_key(key: &str) -> bool {
    if key.is_empty() || key.len() > 128 {
        return true;
    }
    if !key
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    {
        return true;
    }
    let lower = key.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "refresh_token" | "access_token" | "device_token" | "proxy_token"
    ) || lower.starts_with("checkrail_")
}

pub struct Keychain {
    service: String,
    auth_service: String,
    // Entries are cached so repeated operations reuse one handle. This also
    // makes the in-memory mock store (tests) behave like the real OS store,
    // which shares state across Entry instances.
    entries: Mutex<HashMap<(String, String), Entry>>,
}

impl Keychain {
    pub fn for_org(org_slug: &str) -> Self {
        Self {
            service: format!("checkrail.{org_slug}"),
            auth_service: format!("checkrail.auth.{org_slug}"),
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn with_entry<T>(
        &self,
        service: &str,
        account: &str,
        f: impl FnOnce(&Entry) -> T,
    ) -> Result<T, String> {
        let mut entries = self.entries.lock().expect("keychain mutex poisoned");
        let cache_key = (service.to_string(), account.to_string());
        if !entries.contains_key(&cache_key) {
            let entry = Entry::new(service, account)
                .map_err(|e| format!("keychain unavailable: {e}"))?;
            entries.insert(cache_key.clone(), entry);
        }
        Ok(f(entries.get(&cache_key).expect("just inserted")))
    }

    fn service_for_raw_key(&self, key: &str) -> &str {
        if key == REFRESH_TOKEN_KEY {
            &self.auth_service
        } else {
            &self.service
        }
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, String> {
        let service = self.service_for_raw_key(key);
        match self.with_entry(service, key, |e| e.get_password())? {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) if key == REFRESH_TOKEN_KEY => {
                // Seamless upgrade migration: copy legacy pre-namespace refresh_token
                // from checkrail.{org} to checkrail.auth.{org}, then delete legacy entry.
                match self.with_entry(&self.service, REFRESH_TOKEN_KEY, |e| e.get_password())? {
                    Ok(legacy_value) => {
                        self.set(REFRESH_TOKEN_KEY, &legacy_value)?;
                        let _ = self.with_entry(&self.service, REFRESH_TOKEN_KEY, |e| {
                            e.delete_credential()
                        });
                        Ok(Some(legacy_value))
                    }
                    Err(keyring::Error::NoEntry) => Ok(None),
                    Err(e) => Err(format!("keychain legacy read failed for {key}: {e}")),
                }
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("keychain read failed for {key}: {e}")),
        }
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let service = self.service_for_raw_key(key);
        self.with_entry(service, key, |e| e.set_password(value))?
            .map_err(|e| format!("keychain write failed for {key}: {e}"))
    }

    pub fn delete(&self, key: &str) -> Result<(), String> {
        let service = self.service_for_raw_key(key);
        match self.with_entry(service, key, |e| e.delete_credential())? {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("keychain delete failed for {key}: {e}")),
        }
    }

    pub fn delete_refresh_token(&self) -> Result<(), String> {
        // Also best-effort remove legacy pre-namespace refresh_token from checkrail.{org}.
        let _ = self.with_entry(&self.service, REFRESH_TOKEN_KEY, |e| e.delete_credential());
        self.delete(REFRESH_TOKEN_KEY)
    }

    fn mcp_account(key: &str) -> Result<String, String> {
        if is_reserved_key(key) {
            return Err(format!("keychain key is reserved or invalid: {key}"));
        }
        Ok(format!("{MCP_KEY_PREFIX}{key}"))
    }

    pub fn get_mcp_secret(&self, key: &str) -> Result<Option<String>, String> {
        let account = Self::mcp_account(key)?;
        match self.with_entry(&self.service, &account, |e| e.get_password())? {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => {
                // Seamless upgrade migration: copy legacy unprefixed MCP secret
                // from (checkrail.{org}, key) to (checkrail.{org}, mcp:{key}), then delete legacy entry.
                // Reserved keys were already rejected by mcp_account(key) above.
                match self.with_entry(&self.service, key, |e| e.get_password())? {
                    Ok(legacy_value) => {
                        self.with_entry(&self.service, &account, |e| e.set_password(&legacy_value))?
                            .map_err(|e| format!("keychain write failed for {key}: {e}"))?;
                        let _ = self.with_entry(&self.service, key, |e| e.delete_credential());
                        Ok(Some(legacy_value))
                    }
                    Err(keyring::Error::NoEntry) => Ok(None),
                    Err(e) => Err(format!("keychain legacy read failed for {key}: {e}")),
                }
            }
            Err(e) => Err(format!("keychain read failed for {key}: {e}")),
        }
    }

    pub fn set_mcp_secret(&self, key: &str, value: &str) -> Result<(), String> {
        let account = Self::mcp_account(key)?;
        self.with_entry(&self.service, &account, |e| e.set_password(value))?
            .map_err(|e| format!("keychain write failed for {key}: {e}"))?;
        // Best-effort remove any legacy unprefixed entry so a later delete cannot
        // resurrect an older pre-migration credential on read.
        let _ = self.with_entry(&self.service, key, |e| e.delete_credential());
        Ok(())
    }

    pub fn delete_mcp_secret(&self, key: &str) -> Result<(), String> {
        let account = Self::mcp_account(key)?;
        // Also best-effort remove any legacy unprefixed entry so deleting a
        // pre-migration secret cannot resurrect it on the next get_mcp_secret().
        let _ = self.with_entry(&self.service, key, |e| e.delete_credential());
        match self.with_entry(&self.service, &account, |e| e.delete_credential())? {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("keychain delete failed for {key}: {e}")),
        }
    }
}

/// Test keychain: one in-memory store shared by every `Entry`, like the real OS
/// store. keyring's own mock keeps a value per `Entry`, so a fresh
/// `Keychain::for_org` (as `ensure_access` and teardown create) never sees what
/// another handle wrote. Tests must use unique org slugs: the store is process-wide.
#[cfg(test)]
pub fn use_shared_mock_store() {
    use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi};
    use std::any::Any;
    use std::sync::OnceLock;

    type Store = Mutex<HashMap<(String, String), Vec<u8>>>;
    fn store() -> &'static Store {
        static STORE: OnceLock<Store> = OnceLock::new();
        STORE.get_or_init(Default::default)
    }

    #[derive(Debug)]
    struct Shared(String, String);
    impl CredentialApi for Shared {
        fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
            store().lock().unwrap().insert((self.0.clone(), self.1.clone()), secret.to_vec());
            Ok(())
        }
        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            let key = (self.0.clone(), self.1.clone());
            store().lock().unwrap().get(&key).cloned().ok_or(keyring::Error::NoEntry)
        }
        fn delete_credential(&self) -> keyring::Result<()> {
            let key = (self.0.clone(), self.1.clone());
            store().lock().unwrap().remove(&key).map(|_| ()).ok_or(keyring::Error::NoEntry)
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    #[derive(Debug)]
    struct Builder;
    impl CredentialBuilderApi for Builder {
        fn build(&self, _: Option<&str>, service: &str, user: &str) -> keyring::Result<Box<Credential>> {
            Ok(Box::new(Shared(service.into(), user.into())))
        }
        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    keyring::set_default_credential_builder(Box::new(Builder));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn use_mock_store() {
        use_shared_mock_store();
    }

    #[test]
    fn round_trip_set_get_delete() {
        use_mock_store();
        let kc = Keychain::for_org("acme-corp");

        assert_eq!(kc.get(REFRESH_TOKEN_KEY).unwrap(), None);

        kc.set(REFRESH_TOKEN_KEY, "secret-token-value").unwrap();
        assert_eq!(
            kc.get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
            Some("secret-token-value")
        );

        // Overwrite (rotation)
        kc.set(REFRESH_TOKEN_KEY, "rotated-value").unwrap();
        assert_eq!(
            kc.get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
            Some("rotated-value")
        );

        kc.delete(REFRESH_TOKEN_KEY).unwrap();
        assert_eq!(kc.get(REFRESH_TOKEN_KEY).unwrap(), None);

        // Deleting a missing key is not an error.
        kc.delete(REFRESH_TOKEN_KEY).unwrap();
    }

    #[test]
    fn orgs_are_isolated() {
        use_mock_store();
        let a = Keychain::for_org("org-a");
        let b = Keychain::for_org("org-b");
        a.set("github_token", "a-value").unwrap();
        assert_eq!(b.get("github_token").unwrap(), None);
    }

    #[test]
    fn mcp_secrets_are_isolated_from_refresh_token_and_reject_reserved_keys() {
        use_mock_store();
        let kc = Keychain::for_org("isolated-org");
        kc.set(REFRESH_TOKEN_KEY, "device-oauth-refresh").unwrap();
        assert_eq!(
            kc.get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
            Some("device-oauth-refresh")
        );

        for reserved in [
            "refresh_token",
            "REFRESH_TOKEN",
            "Refresh_Token",
            "access_token",
            "device_token",
            "proxy_token",
            "checkrail_internal",
            "mcp:github_pat",
            "",
        ] {
            assert!(is_reserved_key(reserved), "{reserved} should be reserved");
            assert!(kc.get_mcp_secret(reserved).is_err());
            assert!(kc.set_mcp_secret(reserved, "x").is_err());
            assert!(kc.delete_mcp_secret(reserved).is_err());
        }

        // Regular MCP secret works and lives in its own namespace.
        kc.set_mcp_secret("github_pat", "ghp_123").unwrap();
        assert_eq!(kc.get_mcp_secret("github_pat").unwrap().as_deref(), Some("ghp_123"));
        // Even raw get("github_pat") does not collide with "mcp:github_pat".
        assert_eq!(kc.get("github_pat").unwrap(), None);

        kc.delete_mcp_secret("github_pat").unwrap();
        assert_eq!(kc.get_mcp_secret("github_pat").unwrap(), None);
        // Refresh token remains untouched.
        assert_eq!(
            kc.get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
            Some("device-oauth-refresh")
        );
        kc.delete_refresh_token().unwrap();
        assert_eq!(kc.get(REFRESH_TOKEN_KEY).unwrap(), None);
    }

    #[test]
    fn delete_refresh_token_also_cleans_legacy_service_entry() {
        use_mock_store();
        let org = "legacy-upgrade-org";
        let kc = Keychain::for_org(org);
        // Simulate pre-upgrade token stored under checkrail.{org}
        kc.with_entry(&kc.service, REFRESH_TOKEN_KEY, |e| {
            e.set_password("legacy-refresh")
        })
        .unwrap()
        .unwrap();
        // And post-upgrade token stored under checkrail.auth.{org}
        kc.set(REFRESH_TOKEN_KEY, "new-refresh").unwrap();

        kc.delete_refresh_token().unwrap();

        assert_eq!(kc.get(REFRESH_TOKEN_KEY).unwrap(), None);
        let legacy = kc
            .with_entry(&kc.service, REFRESH_TOKEN_KEY, |e| e.get_password())
            .unwrap();
        assert!(matches!(legacy, Err(keyring::Error::NoEntry)));
    }

    #[test]
    fn migrates_legacy_refresh_token_and_mcp_secrets_on_read() {
        use_mock_store();
        let org = "migration-org";
        let kc = Keychain::for_org(org);

        // Seed legacy refresh_token and legacy unprefixed MCP secret in checkrail.{org}
        kc.with_entry(&kc.service, REFRESH_TOKEN_KEY, |e| {
            e.set_password("legacy-refresh-val")
        })
        .unwrap()
        .unwrap();
        kc.with_entry(&kc.service, "github_pat", |e| {
            e.set_password("legacy-ghp-val")
        })
        .unwrap()
        .unwrap();

        // Reading refresh_token migrates it to checkrail.auth.{org} and removes legacy entry.
        assert_eq!(
            kc.get(REFRESH_TOKEN_KEY).unwrap().as_deref(),
            Some("legacy-refresh-val")
        );
        let legacy_rt = kc
            .with_entry(&kc.service, REFRESH_TOKEN_KEY, |e| e.get_password())
            .unwrap();
        assert!(matches!(legacy_rt, Err(keyring::Error::NoEntry)));
        let new_rt = kc
            .with_entry(&kc.auth_service, REFRESH_TOKEN_KEY, |e| e.get_password())
            .unwrap();
        assert_eq!(new_rt.unwrap(), "legacy-refresh-val");

        // Reading MCP secret migrates it to mcp:github_pat and removes legacy unprefixed entry.
        assert_eq!(
            kc.get_mcp_secret("github_pat").unwrap().as_deref(),
            Some("legacy-ghp-val")
        );
        let legacy_mcp = kc
            .with_entry(&kc.service, "github_pat", |e| e.get_password())
            .unwrap();
        assert!(matches!(legacy_mcp, Err(keyring::Error::NoEntry)));
        let new_mcp = kc
            .with_entry(&kc.service, "mcp:github_pat", |e| e.get_password())
            .unwrap();
        assert_eq!(new_mcp.unwrap(), "legacy-ghp-val");

        // Reserved key still rejected even if a legacy entry exists in checkrail.{org}.
        kc.with_entry(&kc.service, REFRESH_TOKEN_KEY, |e| {
            e.set_password("stale-rt")
        })
        .unwrap()
        .unwrap();
        assert!(kc.get_mcp_secret("refresh_token").is_err());
    }

    #[test]
    fn deleting_or_rotating_mcp_secret_does_not_resurrect_legacy_entry() {
        use_mock_store();
        let org = "legacy-delete-org";
        let kc = Keychain::for_org(org);

        // Case 1: Deleting a pre-migration legacy MCP secret removes the legacy entry too.
        kc.with_entry(&kc.service, "github_pat", |e| {
            e.set_password("old-ghp")
        })
        .unwrap()
        .unwrap();
        kc.delete_mcp_secret("github_pat").unwrap();
        assert_eq!(kc.get_mcp_secret("github_pat").unwrap(), None);
        let legacy_after_del = kc
            .with_entry(&kc.service, "github_pat", |e| e.get_password())
            .unwrap();
        assert!(matches!(legacy_after_del, Err(keyring::Error::NoEntry)));

        // Case 2: Rotating via set_mcp_secret removes the legacy entry so a subsequent
        // delete cannot resurrect the pre-migration value.
        kc.with_entry(&kc.service, "slack_token", |e| {
            e.set_password("old-slack")
        })
        .unwrap()
        .unwrap();
        kc.set_mcp_secret("slack_token", "new-slack").unwrap();
        assert_eq!(
            kc.get_mcp_secret("slack_token").unwrap().as_deref(),
            Some("new-slack")
        );
        let legacy_after_set = kc
            .with_entry(&kc.service, "slack_token", |e| e.get_password())
            .unwrap();
        assert!(matches!(legacy_after_set, Err(keyring::Error::NoEntry)));

        kc.delete_mcp_secret("slack_token").unwrap();
        assert_eq!(kc.get_mcp_secret("slack_token").unwrap(), None);
    }
}
