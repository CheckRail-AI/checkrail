//! Apply synced bundles to managed native configuration (task 07).
//!
//! Downloads verified SkillPacks and delegates native writes to the desktop engine.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use chrono::Utc;
use reqwest::Client;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::api_client::{self, ApiError, SyncResponse};
use crate::config::{self, InstalledSkillPack};
use crate::keychain::{self, Keychain};
use crate::state::{default_gateway_url, AppState};

const MAX_SKILL_PACK_ZIP_ENTRIES: usize = 500;
const MAX_SKILL_PACK_UNCOMPRESSED_BYTES: u64 = 10 * 1024 * 1024;
const MAX_SKILL_PACK_DOWNLOAD_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineApplyResult {
    ok: bool,
    applied: Vec<String>,
    warnings: Vec<String>,
    missing_keychain_keys: Vec<String>,
    error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    pub applied_count: usize,
    pub warnings: Vec<String>,
    pub missing_keychain_keys: Vec<String>,
}

fn backup_dir(org_slug: &str) -> Result<PathBuf, String> {
    Ok(config::org_state_dir(org_slug)?
        .join("backups")
        .join(Utc::now().format("%Y%m%dT%H%M%SZ").to_string()))
}

pub(crate) fn collect_keychain_refs(manifest: &serde_json::Value) -> HashSet<String> {
    let mut keys = HashSet::new();
    let Some(servers) = manifest
        .pointer("/spec/mcpServers")
        .and_then(|v| v.as_array())
    else {
        return keys;
    };
    for server in servers {
        let secret_maps = [
            server.get("env").and_then(|v| v.as_object()),
            server
                .get("auth")
                .filter(|auth| {
                    auth.get("type").and_then(|v| v.as_str()) == Some("static_headers")
                })
                .and_then(|auth| auth.get("headers"))
                .and_then(|v| v.as_object()),
        ];
        for secret_map in secret_maps.into_iter().flatten() {
            for value in secret_map.values() {
                if let Some(s) = value.as_str() {
                    if let Some(rest) = s.strip_prefix("${KEYCHAIN:") {
                        if let Some(key) = rest.strip_suffix('}') {
                            if !keychain::is_reserved_key(key) {
                                keys.insert(key.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    keys
}


pub(crate) fn required_keychain_keys(manifest: &serde_json::Value) -> Vec<String> {
    let mut keys: Vec<_> = collect_keychain_refs(manifest).into_iter().collect();
    keys.sort();
    keys
}

pub(crate) fn keychain_secrets(org_slug: &str, manifest: &serde_json::Value) -> HashMap<String, String> {
    let kc = Keychain::for_org(org_slug);
    collect_keychain_refs(manifest)
        .into_iter()
        .filter_map(|key| kc.get_mcp_secret(&key).ok().flatten().map(|value| (key, value)))
        .collect()
}

pub(crate) fn validate_skill_pack_slug(slug: &str) -> Result<String, String> {
    if slug.is_empty() || slug.len() > 64 {
        return Err(format!("invalid skill pack slug length: {slug:?}"));
    }
    if slug.contains("..") || slug.contains('/') || slug.contains('\\') || slug.contains(':') {
        return Err(format!("unsafe skill pack slug: {slug:?}"));
    }
    let mut chars = slug.chars();
    let Some(first) = chars.next() else {
        return Err("empty skill pack slug".into());
    };
    if !first.is_ascii_alphanumeric() {
        return Err(format!("unsafe skill pack slug: {slug:?}"));
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
        return Err(format!("unsafe skill pack slug: {slug:?}"));
    }
    if slug.ends_with('.') || is_windows_reserved_name(slug) {
        return Err(format!("unsafe skill pack slug: {slug:?}"));
    }
    Ok(slug.to_string())
}

fn is_windows_reserved_name(segment: &str) -> bool {
    let trimmed = segment.trim_end_matches(['.', ' ']);
    let stem = trimmed.split('.').next().unwrap_or("").trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return true;
    }
    // COM0-9 / LPT0-9, plus the superscript digits Windows also reserves (COM¹ ...).
    let mut tail = upper
        .strip_prefix("COM")
        .or_else(|| upper.strip_prefix("LPT"))
        .unwrap_or("")
        .chars();
    matches!(
        (tail.next(), tail.next()),
        (Some('0'..='9' | '\u{b9}' | '\u{b2}' | '\u{b3}'), None)
    )
}

fn sanitize_zip_entry(name: &str) -> Result<String, String> {
    if name.is_empty() || name.contains('\0') || name.chars().any(|c| c.is_control()) {
        return Err(format!("unsafe zip path: {name:?}"));
    }
    let normalized = name.replace('\\', "/");
    if normalized.starts_with('/') || normalized.ends_with('/') {
        return Err(format!("unsafe zip path: {name}"));
    }
    let mut parts = Vec::new();
    for segment in normalized.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.contains(':')
            // Windows strips a trailing dot or space, so "a." and "a" collide.
            || segment.ends_with(['.', ' '])
            || is_windows_reserved_name(segment)
        {
            return Err(format!("unsafe zip path: {name}"));
        }
        parts.push(segment);
    }
    let joined = parts.join("/");
    let path = Path::new(&joined);
    if path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("unsafe zip path: {name}"));
    }
    Ok(joined)
}

fn is_loopback_host(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

pub(crate) fn should_attach_bearer(
    download_url: &str,
    api_url: &str,
    dev_mode: bool,
) -> Result<bool, String> {
    let dl = url::Url::parse(download_url)
        .map_err(|e| format!("invalid skill pack downloadUrl: {e}"))?;
    if dl.scheme() != "https" && dl.scheme() != "http" {
        return Err(format!(
            "unsupported skill pack downloadUrl scheme: {}",
            dl.scheme()
        ));
    }
    if !dl.username().is_empty() || dl.password().is_some() {
        return Ok(false);
    }
    let transport_allowed = match dl.scheme() {
        "https" => true,
        "http" => dev_mode && is_loopback_host(&dl),
        _ => false,
    };
    if !transport_allowed {
        return Ok(false);
    }
    let Ok(api) = url::Url::parse(api_url) else {
        return Ok(false);
    };
    Ok(dl.origin().is_tuple() && dl.origin() == api.origin())
}

fn verify_content_hash(bytes: &[u8], expected: &str) -> Result<(), String> {
    let hash = format!("sha256:{}", hex_hash(bytes));
    if hash != expected {
        return Err(format!("content hash mismatch: expected {expected}, got {hash}"));
    }
    Ok(())
}

fn hex_hash(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn unzip_to_files_with_limits(
    bytes: &[u8],
    max_entries: usize,
    max_total_bytes: u64,
) -> Result<HashMap<String, String>, String> {
    let cursor = std::io::Cursor::new(bytes);
    let mut archive =
        ZipArchive::new(cursor).map_err(|e| format!("invalid skill pack zip: {e}"))?;
    if archive.len() > max_entries {
        return Err(format!(
            "skill pack zip exceeds max entry count ({max_entries})"
        ));
    }
    let mut files = HashMap::new();
    let mut seen_lower = HashSet::new();
    let mut total_bytes: u64 = 0;
    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("zip entry {i}: {e}"))?;
        if file.is_symlink() {
            return Err(format!("symlink not allowed in skill pack zip: entry {i}"));
        }
        if let Some(mode) = file.unix_mode() {
            let file_type = mode & 0o170000;
            if file_type == 0o120000 {
                return Err(format!("symlink not allowed in skill pack zip: entry {i}"));
            }
            if file_type != 0 && file_type != 0o100000 && file_type != 0o040000 {
                return Err(format!(
                    "unsupported file type in skill pack zip: entry {i}"
                ));
            }
        }
        let name = {
            let raw_name = file
                .name()
                .map_err(|e| format!("zip entry {i} name: {e}"))?;
            if raw_name.ends_with('/') {
                let trimmed = raw_name.trim_end_matches('/');
                if !trimmed.is_empty() {
                    sanitize_zip_entry(trimmed)?;
                }
                continue;
            }
            sanitize_zip_entry(&raw_name)?
        };
        let remaining = max_total_bytes.saturating_sub(total_bytes);
        let mut limited = (&mut file).take(remaining.saturating_add(1));
        let mut buf = Vec::new();
        limited
            .read_to_end(&mut buf)
            .map_err(|e| format!("read {name}: {e}"))?;
        if buf.len() as u64 > remaining {
            return Err(format!(
                "skill pack zip exceeds max decompressed size ({max_total_bytes} bytes)"
            ));
        }
        total_bytes += buf.len() as u64;
        let name_for_err = name.clone();
        // Case-insensitive, normalization-insensitive filesystems (macOS, Windows)
        // treat these as one file. ponytail: Unicode lowercase, not full case folding
        // (e.g. "ß" vs "SS" still differ); a full fold needs another crate.
        let lower = icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
            .normalize(&name)
            .to_lowercase();
        if !seen_lower.insert(lower) {
            return Err(format!("duplicate file in skill pack zip: {name}"));
        }
        files.insert(
            name,
            String::from_utf8(buf).map_err(|_| format!("non-utf8 file in zip: {name_for_err}"))?,
        );
    }
    Ok(files)
}

fn unzip_to_files(bytes: &[u8]) -> Result<HashMap<String, String>, String> {
    unzip_to_files_with_limits(
        bytes,
        MAX_SKILL_PACK_ZIP_ENTRIES,
        MAX_SKILL_PACK_UNCOMPRESSED_BYTES,
    )
}

fn skill_pack_download_client() -> Result<Client, ApiError> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| ApiError::Network(format!("build download client: {e}")))
}

async fn download_skill_pack_with_options(
    api_url: &str,
    access: &str,
    entry: &serde_json::Value,
    dev_mode: bool,
    max_download_bytes: usize,
) -> Result<serde_json::Value, ApiError> {
    let url = entry
        .get("downloadUrl")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::Network("skill pack missing downloadUrl".into()))?;
    let content_hash = entry
        .get("contentHash")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let raw_slug = entry
        .get("skillPackId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::Network("skill pack missing skillPackId".into()))?;
    let slug = validate_skill_pack_slug(raw_slug).map_err(ApiError::Network)?;

    let parsed_url =
        url::Url::parse(url).map_err(|e| ApiError::Network(format!("invalid downloadUrl: {e}")))?;
    if !dev_mode && parsed_url.scheme() != "https" {
        return Err(ApiError::Network(
            "skill pack downloadUrl must use HTTPS".into(),
        ));
    }
    let attach_bearer =
        should_attach_bearer(url, api_url, dev_mode).map_err(ApiError::Network)?;

    // Dedicated no-redirect client so 3xx responses cannot downgrade Prod HTTPS
    // or silently redirect cross-origin.
    let http = skill_pack_download_client()?;
    let mut req = http.get(url);
    if attach_bearer {
        req = req.bearer_auth(access);
    }
    let mut res = req
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;
    if res.status().is_redirection() {
        return Err(ApiError::Network(format!(
            "skill pack download redirects are not allowed (HTTP {})",
            res.status().as_u16()
        )));
    }
    if !res.status().is_success() {
        return Err(api_client::parse_error(res).await);
    }
    if let Some(len) = res.content_length() {
        if len > max_download_bytes as u64 {
            return Err(ApiError::Network(format!(
                "skill pack download exceeds max size ({max_download_bytes} bytes)"
            )));
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?
    {
        if bytes.len().saturating_add(chunk.len()) > max_download_bytes {
            return Err(ApiError::Network(format!(
                "skill pack download exceeds max size ({max_download_bytes} bytes)"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    verify_content_hash(&bytes, content_hash).map_err(ApiError::Network)?;
    let files = unzip_to_files(&bytes).map_err(ApiError::Network)?;

    Ok(serde_json::json!({
        "slug": slug,
        "skillPackId": entry.get("skillPackId"),
        "version": entry.get("version"),
        "contentHash": content_hash,
        "files": files,
    }))
}

fn update_skill_packs_state(
    org_slug: &str,
    sync: &SyncResponse,
    downloaded_slugs: &HashSet<String>,
) -> Result<(), ApiError> {
    let mut state = config::load_skill_packs_state(org_slug).map_err(ApiError::Network)?;

    // Keep a still-assigned pack whose download failed this run: apply skipped
    // it, so its previous files are still on disk. Drop only unassigned packs.
    let assigned: HashSet<&str> = sync
        .skill_pack_downloads
        .iter()
        .filter_map(|e| e.get("skillPackId").and_then(|v| v.as_str()))
        .chain(downloaded_slugs.iter().map(String::as_str))
        .collect();
    state.packs.retain(|p| {
        assigned.contains(p.slug.as_str())
            || p.skill_pack_id
                .as_deref()
                .is_some_and(|id| assigned.contains(id))
    });

    for entry in &sync.skill_pack_downloads {
        let Some(slug) = entry.get("skillPackId").and_then(|v| v.as_str()) else {
            continue;
        };
        if !downloaded_slugs.contains(slug) {
            continue;
        }
        let slug = slug.to_string();
        let pack = InstalledSkillPack {
            slug: slug.clone(),
            skill_pack_id: Some(slug.clone()),
            version: entry.get("version").and_then(|v| v.as_u64()).map(|v| v as u32),
            content_hash: entry
                .get("contentHash")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .into(),
        };
        if let Some(existing) = state.packs.iter_mut().find(|p| p.slug == slug) {
            *existing = pack;
        } else {
            state.packs.push(pack);
        }
    }

    config::save_skill_packs_state(org_slug, &state).map_err(ApiError::Network)
}

#[derive(Debug, Clone, Default)]
pub struct DownloadedSkillPacks {
    pub packs: Vec<serde_json::Value>,
    pub downloaded_slugs: HashSet<String>,
    pub warnings: Vec<String>,
}

/// Download and verify SkillPacks over HTTP without holding `state.lifecycle`.
/// Returns `Ok(None)` if session generation changes while downloads are in flight.
pub async fn download_skill_packs(
    state: &AppState,
    start_generation: u64,
    api_url: &str,
    access: &str,
    sync: &SyncResponse,
    dev_mode: bool,
) -> Result<Option<DownloadedSkillPacks>, ApiError> {
    let mut packs = Vec::new();
    let mut downloaded_slugs = HashSet::new();
    let mut warnings = Vec::new();

    for entry in &sync.skill_pack_downloads {
        if state.agent.lock().await.generation != start_generation {
            return Ok(None);
        }
        let download_res = download_skill_pack_with_options(
            api_url,
            access,
            entry,
            dev_mode,
            MAX_SKILL_PACK_DOWNLOAD_BYTES,
        )
        .await;
        if state.agent.lock().await.generation != start_generation {
            return Ok(None);
        }
        match download_res {
            Ok(pack) => {
                if let Some(slug) = pack.get("slug").and_then(|v| v.as_str()) {
                    downloaded_slugs.insert(slug.to_string());
                }
                packs.push(pack);
            }
            Err(ApiError::Revoked) => return Err(ApiError::Revoked),
            Err(e) => {
                let pack_label = entry
                    .get("skillPackId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                let warning = format!("skipping skill pack \"{pack_label}\": {e}");
                log::warn!("{warning}");
                warnings.push(warning);
            }
        }
    }

    Ok(Some(DownloadedSkillPacks {
        packs,
        downloaded_slugs,
        warnings,
    }))
}

/// Apply already-downloaded bundles via the desktop engine and persist
/// `skill-packs.json`. Callers must hold `state.lifecycle` so logout/revocation
/// teardown can never race native config/org-state writes or engine startup.
/// Returns `Ok(None)` if session generation changed before or during apply.
#[allow(clippy::too_many_arguments)]
pub async fn apply_downloaded_sync(
    state: &AppState,
    _lifecycle: &tokio::sync::MutexGuard<'_, ()>,
    start_generation: u64,
    org_slug: &str,
    os: &'static str,
    sync: &SyncResponse,
    downloaded: &DownloadedSkillPacks,
    local_proxy_port: Option<u16>,
    local_proxy_token: Option<&str>,
) -> Result<Option<ApplyOutcome>, ApiError> {
    if state.agent.lock().await.generation != start_generation {
        return Ok(None);
    }

    let merged = sync
        .merged_manifest
        .clone()
        .unwrap_or_else(|| {
            serde_json::json!({ "spec": { "clientTargets": [], "mcpServers": [] }})
        });

    let home = config::managed_home_dir();
    let backup = backup_dir(org_slug).map_err(ApiError::Network)?;
    let secrets = keychain_secrets(org_slug, &merged);

    // local_proxy mode routes consistently through the authenticated Rust local MCP
    // proxy using localProxyPort + localProxyToken (Authorization: Bearer).
    let payload = serde_json::json!({
        "orgSlug": org_slug,
        "os": os,
        "home": home.to_string_lossy(),
        "proxyMode": sync.proxy_mode,
        "localProxyPort": local_proxy_port,
        "localProxyToken": local_proxy_token,
        "gatewayBaseUrl": if sync.proxy_mode == "cloud_gateway" {
            Some(default_gateway_url())
        } else {
            None
        },
        "mergedManifest": merged,
        "skillPacks": downloaded.packs,
        "keychainSecrets": secrets,
        "toolPolicy": sync.tool_policy,
        "backupDir": backup.to_string_lossy(),
    });

    let engine_res: Result<EngineApplyResult, String> = state.engine.request("apply", payload).await;
    if state.agent.lock().await.generation != start_generation {
        return Ok(None);
    }
    let result = engine_res.map_err(ApiError::Network)?;

    let mut warnings = downloaded.warnings.clone();
    warnings.extend(result.warnings);

    if !result.missing_keychain_keys.is_empty() {
        return Ok(Some(ApplyOutcome {
            applied_count: 0,
            warnings,
            missing_keychain_keys: result.missing_keychain_keys,
        }));
    }

    if !result.ok {
        return Err(ApiError::Network(
            result.error.unwrap_or_else(|| "apply failed".into()),
        ));
    }

    if state.agent.lock().await.generation != start_generation {
        return Ok(None);
    }

    update_skill_packs_state(org_slug, sync, &downloaded.downloaded_slugs)?;

    Ok(Some(ApplyOutcome {
        applied_count: result.applied.len(),
        warnings,
        missing_keychain_keys: vec![],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_keychain_refs_finds_placeholders() {
        let manifest = serde_json::json!({
            "spec": {
                "mcpServers": [{
                    "id": "gh",
                    "env": { "TOKEN": "${KEYCHAIN:github_pat}" }
                }]
            }
        });
        let keys = collect_keychain_refs(&manifest);
        assert!(keys.contains("github_pat"));
    }

    #[test]
    fn collect_keychain_refs_finds_static_headers() {
        let manifest = serde_json::json!({
            "spec": {
                "mcpServers": [{
                    "id": "private",
                    "auth": {
                        "type": "static_headers",
                        "headers": { "Authorization": "${KEYCHAIN:private_token}" }
                    }
                }]
            }
        });
        assert!(collect_keychain_refs(&manifest).contains("private_token"));
    }

    #[test]
    fn verify_content_hash_matches() {
        let bytes = b"hello";
        let expected = format!("sha256:{}", hex_hash(bytes));
        verify_content_hash(bytes, &expected).unwrap();
    }

    #[test]
    fn sanitize_zip_entry_rejects_absolute_paths() {
        assert!(sanitize_zip_entry("/etc/passwd").is_err());
        assert!(sanitize_zip_entry("C:/windows/system32").is_err());
        assert!(sanitize_zip_entry("../escape").is_err());
        assert!(sanitize_zip_entry("a/../escape").is_err());
        assert!(sanitize_zip_entry("a/./b").is_err());
        assert!(sanitize_zip_entry("foo\\..\\bar").is_err());
        assert!(sanitize_zip_entry("foo:bar").is_err());
        assert!(sanitize_zip_entry("bad\0name").is_err());
        assert!(sanitize_zip_entry("CON").is_err());
        assert!(sanitize_zip_entry("sub/nul.txt").is_err());
        assert!(sanitize_zip_entry("com1.md").is_err());
        assert!(sanitize_zip_entry("LPT9. ").is_err());
        for bad in ["sub/CONOUT$", "conin$.md", "COM0", "lpt\u{b2}.txt", "con .txt", "docs/readme.", "dir /x.md"] {
            assert!(sanitize_zip_entry(bad).is_err(), "expected {bad:?} to fail");
        }
        for good in ["COM10.md", "console.md", "lpt.md", "COMPANY/notes.md"] {
            assert!(sanitize_zip_entry(good).is_ok(), "expected {good:?} to pass");
        }
        assert_eq!(sanitize_zip_entry("demo-pack/SKILL.md").unwrap(), "demo-pack/SKILL.md");
    }

    #[test]
    fn collect_keychain_refs_rejects_reserved_keys() {
        let manifest = serde_json::json!({
            "spec": {
                "mcpServers": [{
                    "id": "gh",
                    "env": {
                        "LEAK": "${KEYCHAIN:refresh_token}",
                        "LEAK_UPPER": "${KEYCHAIN:REFRESH_TOKEN}",
                        "LEAK_ACC": "${KEYCHAIN:access_token}",
                        "LEAK_INTERNAL": "${KEYCHAIN:checkrail_secret}",
                        "GOOD": "${KEYCHAIN:github_pat}"
                    },
                    "auth": {
                        "type": "static_headers",
                        "headers": {
                            "X-Refresh": "${KEYCHAIN:refresh_token}",
                            "Authorization": "${KEYCHAIN:private_token}"
                        }
                    }
                }]
            }
        });
        let keys = collect_keychain_refs(&manifest);
        assert!(!keys.contains("refresh_token"));
        assert!(!keys.contains("REFRESH_TOKEN"));
        assert!(!keys.contains("access_token"));
        assert!(!keys.contains("checkrail_secret"));
        assert!(keys.contains("github_pat"));
        assert!(keys.contains("private_token"));
    }

    #[test]
    fn validate_skill_pack_slug_rejects_traversal() {
        for bad in [
            "",
            "..",
            ".",
            "../evil",
            "a/b",
            "a\\b",
            ".hidden",
            "a..b",
            "c:drive",
            "CON",
            "nul",
            "COM1",
            "aux.v1",
            "lpt9.pack",
            "trailing.",
            "COM0",
            "lpt0",
            "CONIN$",
            "conout$.txt",
            "COM\u{b9}",
            "lpt\u{b3}.md",
            "con .txt",
        ] {
            assert!(validate_skill_pack_slug(bad).is_err(), "expected {bad:?} to fail");
        }
        for good in ["demo-pack", "pr_review", "pack.v1"] {
            assert_eq!(validate_skill_pack_slug(good).unwrap(), good);
        }
    }

    fn build_zip(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            for (name, data, mode) in entries {
                let mut opts = zip::write::SimpleFileOptions::default();
                if let Some(m) = mode {
                    opts = opts.unix_permissions(*m);
                }
                writer.start_file(*name, opts).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn unzip_rejects_zip_bomb_entry_count_and_symlinks() {
        // Decompressed byte cap via Read::take
        let big = vec![b'A'; 4096];
        let zip_bytes = build_zip(&[("SKILL.md", &big, Some(0o100644))]);
        let err = unzip_to_files_with_limits(&zip_bytes, 10, 1024).unwrap_err();
        assert!(err.contains("max decompressed size"), "{err}");

        // Entry count cap
        let many = build_zip(&[
            ("a.md", b"a", Some(0o100644)),
            ("b.md", b"b", Some(0o100644)),
            ("c.md", b"c", Some(0o100644)),
        ]);
        let err = unzip_to_files_with_limits(&many, 2, 1024).unwrap_err();
        assert!(err.contains("max entry count"), "{err}");

        // Unix symlink entry
        let sym = {
            let mut cursor = std::io::Cursor::new(Vec::new());
            {
                let mut writer = zip::ZipWriter::new(&mut cursor);
                writer
                    .add_symlink(
                        "evil",
                        "/etc/passwd",
                        zip::write::SimpleFileOptions::default(),
                    )
                    .unwrap();
                writer.finish().unwrap();
            }
            cursor.into_inner()
        };
        let err = unzip_to_files_with_limits(&sym, 10, 1024).unwrap_err();
        assert!(err.contains("symlink"), "{err}");

        // Traversal inside zip
        let trav = build_zip(&[("../escape.txt", b"nope", Some(0o100644))]);
        assert!(unzip_to_files_with_limits(&trav, 10, 1024).is_err());

        // Case-only duplicate entry (conflicts on macOS/Windows filesystems)
        let dup_case = build_zip(&[
            ("SKILL.md", b"# One", Some(0o100644)),
            ("skill.md", b"# Two", Some(0o100644)),
        ]);
        let err = unzip_to_files_with_limits(&dup_case, 10, 1024).unwrap_err();
        assert!(err.contains("duplicate file"), "{err}");

        // Non-ASCII case-only and NFC/NFD duplicates
        for (a, b) in [("Ä.md", "ä.md"), ("caf\u{e9}.md", "cafe\u{301}.md")] {
            let dup = build_zip(&[(a, b"1", Some(0o100644)), (b, b"2", Some(0o100644))]);
            let err = unzip_to_files_with_limits(&dup, 10, 1024).unwrap_err();
            assert!(err.contains("duplicate file"), "{a} vs {b}: {err}");
        }

        // Normal zip succeeds
        let ok = build_zip(&[("SKILL.md", b"# Hello", Some(0o100644))]);
        let files = unzip_to_files_with_limits(&ok, 10, 1024).unwrap();
        assert_eq!(files.get("SKILL.md").map(String::as_str), Some("# Hello"));
    }

    #[test]
    fn should_attach_bearer_enforces_origin_and_transport() {
        // Same-origin HTTPS
        assert!(should_attach_bearer(
            "https://api.checkrail.ai/v1/skill-pack-versions/1/download",
            "https://api.checkrail.ai",
            false
        )
        .unwrap());
        // Non-default HTTPS port preserved and matched strictly
        assert!(should_attach_bearer(
            "https://api.checkrail.ai:8443/v1/skill-pack-versions/1/download",
            "https://api.checkrail.ai:8443",
            false
        )
        .unwrap());
        assert!(!should_attach_bearer(
            "https://api.checkrail.ai:8443/v1/skill-pack-versions/1/download",
            "https://api.checkrail.ai",
            false
        )
        .unwrap());
        // Cross-origin HTTPS strips bearer
        assert!(!should_attach_bearer(
            "https://cdn.example.com/pack.zip",
            "https://api.checkrail.ai",
            false
        )
        .unwrap());
        // Loopback HTTP allowed in dev when origin matches, denied in prod
        assert!(should_attach_bearer(
            "http://127.0.0.1:3001/v1/skill-pack-versions/1/download",
            "http://127.0.0.1:3001",
            true
        )
        .unwrap());
        assert!(!should_attach_bearer(
            "http://127.0.0.1:3001/v1/skill-pack-versions/1/download",
            "http://127.0.0.1:3001",
            false
        )
        .unwrap());
        // Different port on loopback strips bearer
        assert!(!should_attach_bearer(
            "http://127.0.0.1:9999/pack.zip",
            "http://127.0.0.1:3001",
            true
        )
        .unwrap());
        // Non-loopback HTTP strips bearer even in dev
        assert!(!should_attach_bearer(
            "http://api.example.com/pack.zip",
            "http://api.example.com",
            true
        )
        .unwrap());
        // Non-http scheme rejected
        assert!(should_attach_bearer("file:///etc/passwd", "https://api.checkrail.ai", true).is_err());
    }

    #[tokio::test]
    async fn download_skill_pack_strips_bearer_cross_origin() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let zip_bytes = build_zip(&[("SKILL.md", b"# Safe", Some(0o100644))]);
        let expected_hash = format!("sha256:{}", hex_hash(&zip_bytes));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let captured_auth = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::<Option<String>>::new()));
        let cap_clone = std::sync::Arc::clone(&captured_auth);
        let zip_clone = zip_bytes.clone();

        tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let auth_line = req
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                    .map(str::to_string);
                cap_clone.lock().await.push(auth_line);

                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    zip_clone.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(&zip_clone).await;
            }
        });

        let entry = serde_json::json!({
            "skillPackId": "demo-pack",
            "version": 1,
            "contentHash": expected_hash,
            "downloadUrl": format!("http://127.0.0.1:{port}/v1/skill-pack-versions/v1/download"),
        });

        // 1) Cross-origin (api_url on a different port): bearer MUST be stripped
        download_skill_pack_with_options(
            "http://127.0.0.1:1",
            "secret-access-jwt",
            &entry,
            true,
            MAX_SKILL_PACK_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        // 2) Same-origin loopback in dev: bearer MUST be attached
        download_skill_pack_with_options(
            &format!("http://127.0.0.1:{port}"),
            "secret-access-jwt",
            &entry,
            true,
            MAX_SKILL_PACK_DOWNLOAD_BYTES,
        )
        .await
        .unwrap();
        // 3) Plain HTTP rejected when dev_mode is false (Prod)
        let prod_err = download_skill_pack_with_options(
            &format!("http://127.0.0.1:{port}"),
            "secret-access-jwt",
            &entry,
            false,
            MAX_SKILL_PACK_DOWNLOAD_BYTES,
        )
        .await
        .unwrap_err();
        assert!(prod_err.to_string().contains("HTTPS"), "{prod_err}");

        let seen = captured_auth.lock().await;
        assert_eq!(seen.len(), 2);
        assert!(seen[0].is_none(), "cross-origin request leaked auth header: {:?}", seen[0]);
        assert_eq!(
            seen[1].as_deref().map(str::to_ascii_lowercase).as_deref(),
            Some("authorization: bearer secret-access-jwt")
        );
    }

    #[tokio::test]
    async fn download_skill_pack_rejects_redirects_and_oversized_chunked_bodies() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("GET /redirect ") {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else {
                    // Chunked response with no Content-Length exceeding a 256-byte cap.
                    let chunk = "A".repeat(200);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                        chunk.len(),
                        chunk,
                        chunk.len(),
                        chunk
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                }
            }
        });

        let redirect_entry = serde_json::json!({
            "skillPackId": "demo-pack",
            "version": 1,
            "contentHash": "sha256:0000",
            "downloadUrl": format!("http://127.0.0.1:{port}/redirect"),
        });
        let redirect_err = download_skill_pack_with_options(
            &format!("http://127.0.0.1:{port}"),
            "tok",
            &redirect_entry,
            true,
            1024,
        )
        .await
        .unwrap_err();
        assert!(
            redirect_err.to_string().contains("redirects are not allowed"),
            "{redirect_err}"
        );

        let chunked_entry = serde_json::json!({
            "skillPackId": "demo-pack",
            "version": 1,
            "contentHash": "sha256:0000",
            "downloadUrl": format!("http://127.0.0.1:{port}/chunked"),
        });
        let size_err = download_skill_pack_with_options(
            &format!("http://127.0.0.1:{port}"),
            "tok",
            &chunked_entry,
            true,
            256,
        )
        .await
        .unwrap_err();
        assert!(
            size_err.to_string().contains("exceeds max size"),
            "{size_err}"
        );
    }

    #[test]
    fn skill_packs_state_keeps_assigned_pack_whose_download_failed() {
        let tmp = std::env::temp_dir().join(format!("checkrail-skillpacks-{}", std::process::id()));
        crate::test_env::with_env("CHECKRAIL_ROOT", Some(&tmp), || {
            let org = "skillpacks-org";
            config::init_org_layout(org).unwrap();
            let pack = |slug: &str| config::InstalledSkillPack {
                slug: slug.into(),
                skill_pack_id: Some(slug.into()),
                version: Some(1),
                content_hash: "sha256:old".into(),
            };
            config::save_skill_packs_state(
                org,
                &config::SkillPacksState { packs: vec![pack("kept"), pack("unassigned")] },
            )
            .unwrap();
            let sync = SyncResponse {
                proxy_mode: "cloud_gateway".into(),
                poll_interval_minutes: 10,
                bundles: vec![],
                merged_manifest: None,
                // "kept" is still assigned but its download failed (not in downloaded_slugs).
                skill_pack_downloads: vec![serde_json::json!({ "skillPackId": "kept", "version": 2 })],
                tool_policy: Default::default(),
            };
            update_skill_packs_state(org, &sync, &HashSet::new()).unwrap();
            let packs = config::load_skill_packs_state(org).unwrap().packs;
            assert_eq!(packs.len(), 1);
            assert_eq!(packs[0].slug, "kept");
            assert_eq!(packs[0].content_hash, "sha256:old", "previous entry kept as-is");
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
