use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use flate2::read::GzDecoder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tar::{Archive, EntryType};
use url::Url;
use zip::ZipArchive;

use crate::error::{AppError, AppResult};

/// Compile-time embedded immutable trust anchors (AD-4, AD-8).
pub const EMBEDDED_MODELS_JSON: &str = include_str!("../../catalog/models.json");
pub const EMBEDDED_RUNTIMES_JSON: &str = include_str!("../../catalog/runtimes.json");

pub const REQUIRED_NAMESPACE: &str = "eriktonon";
pub const MAX_RUNTIME_EXTRACTED_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
pub const MAX_ARCHIVE_ENTRIES: usize = 1024;

pub const OFFICIAL_RUNTIME_URL_PREFIXES: &[&str] = &[
    "https://github.com/ggml-org/llama.cpp/releases/",
    "https://github.com/lightpanda-io/browser/releases/",
    "https://github.com/preceptor-os/deepevil/releases/",
    "https://github.com/eriktonon/deepevil/releases/",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HfFallback {
    pub repo: String,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: String,
    pub display_name: String,
    pub tier: String,
    #[serde(default)]
    pub flagship: bool,
    pub hardware_target: String,
    pub namespace: String,
    pub oci_repo: String,
    pub oci_tag: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(rename = "minRamMiB")]
    pub min_ram_mib: u64,
    #[serde(rename = "minVramMiB")]
    pub min_vram_mib: u64,
    pub recommended_ctx: u32,
    pub default_temp: f32,
    pub think_mode: String,
    #[serde(default)]
    pub default_flags: Vec<String>,
    pub hf_fallback: HfFallback,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalog {
    #[serde(rename = "$schema")]
    pub schema: String,
    pub schema_version: u32,
    pub namespace: String,
    pub updated_at: String,
    pub default_model_id: String,
    pub allowed_hosts: Vec<String>,
    pub models: Vec<ModelEntry>,
}

impl ModelCatalog {
    pub fn find_model(&self, model_id: &str) -> Option<&ModelEntry> {
        self.models.iter().find(|m| m.id == model_id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEntry {
    pub id: String,
    pub runtime: String,
    pub platform: String,
    pub backend: String,
    pub version: String,
    pub archive_type: String,
    pub url: String,
    pub size_bytes: u64,
    pub archive_sha256: String,
    pub binary_path_in_archive: String,
    /// Mandatory 64 lowercase hex SHA-256 of the extracted executable (MEDIA-02 closed).
    pub binary_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCatalog {
    #[serde(rename = "$schema")]
    pub schema: String,
    pub schema_version: u32,
    pub updated_at: String,
    pub allowed_release_url_prefixes: Vec<String>,
    pub max_extracted_bytes: u64,
    pub trusted_system_paths: HashMap<String, Vec<String>>,
    pub runtimes: Vec<RuntimeEntry>,
}

fn oci_repo_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$").expect("valid static oci repo regex")
    })
}

fn oci_tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$").expect("valid static oci tag regex")
    })
}

fn hf_repo_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^eriktonon/[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$")
            .expect("valid static hf repo regex")
    })
}

fn hf_filename_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-zA-Z0-9._-]+\.gguf$").expect("valid static hf filename regex")
    })
}

fn sha256_hex_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-f0-9]{64}$").expect("valid static sha256 regex"))
}

fn sovereign_model_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^eriktonon/[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
            .expect("valid static model id regex")
    })
}

/// Sovereign catalog validator enforcing AD-4 (`APP-01`) and AD-8 (`ALTA-01`, `MEDIA-02`).
pub struct CatalogPolicy;

impl CatalogPolicy {
    pub fn is_valid_sha256_hex(digest: &str) -> bool {
        sha256_hex_regex().is_match(digest)
    }

    pub fn validate_model_id(model_id: &str) -> AppResult<()> {
        let clean = model_id.trim();
        if clean.is_empty()
            || clean.contains("..")
            || clean.contains('\\')
            || !sovereign_model_id_regex().is_match(clean)
        {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Model ID '{model_id}' violates sovereign eriktonon/<repo>:<tag> policy"
            )));
        }
        Ok(())
    }

    pub fn validate_model_entry(entry: &ModelEntry) -> AppResult<()> {
        if entry.namespace != REQUIRED_NAMESPACE {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Forbidden namespace '{}'; only '{}' is permitted",
                entry.namespace, REQUIRED_NAMESPACE
            )));
        }

        if entry.oci_repo.contains("..")
            || entry.oci_repo.contains('/')
            || entry.oci_repo.contains('\\')
            || !oci_repo_regex().is_match(&entry.oci_repo)
        {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Invalid OCI repository '{}'",
                entry.oci_repo
            )));
        }

        if entry.oci_tag.contains("..")
            || entry.oci_tag.contains('/')
            || entry.oci_tag.contains('\\')
            || !oci_tag_regex().is_match(&entry.oci_tag)
        {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Invalid OCI tag '{}'",
                entry.oci_tag
            )));
        }

        let expected_id = format!("{REQUIRED_NAMESPACE}/{}:{}", entry.oci_repo, entry.oci_tag);
        if entry.id != expected_id || Self::validate_model_id(&entry.id).is_err() {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Model ID '{}' does not match canonical '{}'",
                entry.id, expected_id
            )));
        }

        if !Self::is_valid_sha256_hex(&entry.sha256) {
            return Err(AppError::Sha256Mismatch(format!(
                "Invalid SHA-256 digest for '{}': must be 64 lowercase hex chars",
                entry.id
            )));
        }

        if entry.hf_fallback.repo.contains("..")
            || entry.hf_fallback.repo.contains('\\')
            || !hf_repo_regex().is_match(&entry.hf_fallback.repo)
        {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Hugging Face fallback repo '{}' outside eriktonon/* namespace",
                entry.hf_fallback.repo
            )));
        }

        if entry.hf_fallback.filename.contains('/')
            || entry.hf_fallback.filename.contains('\\')
            || entry.hf_fallback.filename.contains("..")
            || !hf_filename_regex().is_match(&entry.hf_fallback.filename)
        {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Invalid hfFallback.filename '{}' for '{}'",
                entry.hf_fallback.filename, entry.id
            )));
        }

        if entry.size_bytes == 0 {
            return Err(AppError::CatalogInvalidSchema(format!(
                "Model '{}' sizeBytes must be > 0",
                entry.id
            )));
        }
        if entry.recommended_ctx < 1024 {
            return Err(AppError::CatalogInvalidSchema(format!(
                "Model '{}' recommendedCtx must be >= 1024",
                entry.id
            )));
        }
        if entry.tier.trim().is_empty() {
            return Err(AppError::CatalogInvalidSchema(format!(
                "Model '{}' missing tier",
                entry.id
            )));
        }

        Ok(())
    }

    pub fn validate_model_catalog(catalog: &ModelCatalog) -> AppResult<()> {
        if catalog.namespace != REQUIRED_NAMESPACE {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "Catalog root namespace '{}' forbidden",
                catalog.namespace
            )));
        }
        if catalog.models.is_empty() {
            return Err(AppError::CatalogInvalidSchema(
                "Model catalog contains no entries".into(),
            ));
        }

        let mut seen = HashSet::with_capacity(catalog.models.len());
        for entry in &catalog.models {
            Self::validate_model_entry(entry)?;
            if !seen.insert(entry.id.as_str()) {
                return Err(AppError::CatalogInvalidSchema(format!(
                    "Duplicate model ID '{}' in catalog",
                    entry.id
                )));
            }
        }

        if !seen.contains(catalog.default_model_id.as_str()) {
            return Err(AppError::CatalogNamespaceForbidden(format!(
                "defaultModelId '{}' not found in validated catalog",
                catalog.default_model_id
            )));
        }

        Ok(())
    }

    pub fn load_embedded_model_catalog() -> AppResult<ModelCatalog> {
        let catalog: ModelCatalog = serde_json::from_str(EMBEDDED_MODELS_JSON)?;
        Self::validate_model_catalog(&catalog)?;
        Ok(catalog)
    }

    /// Validates a runtime download URL strictly against ALTA-01:
    /// canonical `https://`, no credentials/query/fragment/`..`/`\`/`%2e`/`%5c`,
    /// matching official allowlisted release prefixes.
    pub fn validate_runtime_url(raw_url: &str, allowed_prefixes: &[String]) -> AppResult<Url> {
        let trimmed = raw_url.trim();
        let lower = trimmed.to_ascii_lowercase();
        if trimmed.is_empty()
            || trimmed.chars().any(|c| c.is_control())
            || trimmed.contains('\\')
            || trimmed.contains("..")
            || lower.contains("%2e")
            || lower.contains("%5c")
        {
            return Err(AppError::RuntimeUrlForbidden(format!(
                "Runtime URL contains forbidden traversal or control chars: {raw_url}"
            )));
        }

        let parsed = Url::parse(trimmed)
            .map_err(|_| AppError::RuntimeUrlForbidden(format!("Malformed runtime URL: {raw_url}")))?;

        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(AppError::RuntimeUrlForbidden(format!(
                "Runtime URL must be strict HTTPS without credentials, query, or fragment: {raw_url}"
            )));
        }

        let canonical = parsed.as_str();
        if canonical.contains("..") || canonical.contains('\\') {
            return Err(AppError::RuntimeUrlForbidden(format!(
                "Canonical runtime URL invalid: {canonical}"
            )));
        }

        let matches_official = allowed_prefixes
            .iter()
            .any(|p| OFFICIAL_RUNTIME_URL_PREFIXES.contains(&p.as_str()) && canonical.starts_with(p));
        if !matches_official {
            return Err(AppError::RuntimeUrlForbidden(format!(
                "Runtime URL '{canonical}' outside official release prefix allowlist"
            )));
        }

        Ok(parsed)
    }

    pub fn validate_runtime_entry(
        entry: &RuntimeEntry,
        allowed_prefixes: &[String],
    ) -> AppResult<()> {
        Self::validate_runtime_url(&entry.url, allowed_prefixes)?;

        if !Self::is_valid_sha256_hex(&entry.archive_sha256) {
            return Err(AppError::Sha256Mismatch(format!(
                "Runtime '{}' archiveSha256 must be 64 lowercase hex chars",
                entry.id
            )));
        }

        if !Self::is_valid_sha256_hex(&entry.binary_sha256) {
            return Err(AppError::Sha256Mismatch(format!(
                "Runtime '{}' binarySha256 is mandatory and must be 64 lowercase hex chars",
                entry.id
            )));
        }

        validate_archive_member_path(Path::new(&entry.binary_path_in_archive))?;

        if entry.size_bytes == 0 {
            return Err(AppError::CatalogInvalidSchema(format!(
                "Runtime '{}' sizeBytes must be > 0",
                entry.id
            )));
        }

        Ok(())
    }

    pub fn validate_runtime_catalog(catalog: &RuntimeCatalog) -> AppResult<()> {
        if catalog.allowed_release_url_prefixes.is_empty() {
            return Err(AppError::RuntimeUrlForbidden(
                "Runtime catalog must specify official release URL prefixes".into(),
            ));
        }
        for prefix in &catalog.allowed_release_url_prefixes {
            if !OFFICIAL_RUNTIME_URL_PREFIXES.contains(&prefix.as_str()) {
                return Err(AppError::RuntimeUrlForbidden(format!(
                    "Unauthorized release URL prefix in catalog: {prefix}"
                )));
            }
        }
        if catalog.max_extracted_bytes == 0 || catalog.max_extracted_bytes > MAX_RUNTIME_EXTRACTED_BYTES {
            return Err(AppError::CatalogInvalidSchema(format!(
                "maxExtractedBytes must be within 1..={MAX_RUNTIME_EXTRACTED_BYTES}"
            )));
        }
        if catalog.runtimes.is_empty() {
            return Err(AppError::CatalogInvalidSchema(
                "Runtime catalog contains no entries".into(),
            ));
        }
        for entry in &catalog.runtimes {
            Self::validate_runtime_entry(entry, &catalog.allowed_release_url_prefixes)?;
        }
        Ok(())
    }

    pub fn load_embedded_runtime_catalog() -> AppResult<RuntimeCatalog> {
        let catalog: RuntimeCatalog = serde_json::from_str(EMBEDDED_RUNTIMES_JSON)?;
        Self::validate_runtime_catalog(&catalog)?;
        Ok(catalog)
    }
}

/// Validates an archive member relative path against Zip-Slip / path traversal attacks.
pub fn validate_archive_member_path(raw: &Path) -> AppResult<PathBuf> {
    let raw_str = raw.to_string_lossy();
    if raw_str.trim().is_empty()
        || raw_str.contains('\0')
        || raw_str.contains('\\')
        || raw_str.starts_with('/')
    {
        return Err(AppError::RuntimeArchivePathForbidden(format!(
            "Unsafe archive entry path: '{raw_str}'"
        )));
    }
    // Reject Windows drive letter prefixes (e.g. `C:foo`) even on Unix hosts
    let bytes = raw_str.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(AppError::RuntimeArchivePathForbidden(format!(
            "Archive entry path contains drive prefix: '{raw_str}'"
        )));
    }

    let mut clean = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::Normal(seg) => {
                let seg_str = seg.to_string_lossy();
                if seg_str == ".." || seg_str.contains('\0') || seg_str.contains('\\') {
                    return Err(AppError::RuntimeArchivePathForbidden(format!(
                        "Archive entry path contains traversal segment: '{raw_str}'"
                    )));
                }
                clean.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(AppError::RuntimeArchivePathForbidden(format!(
                    "Archive entry path attempts directory escape: '{raw_str}'"
                )));
            }
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(AppError::RuntimeArchivePathForbidden(format!(
            "Archive entry path resolved to empty: '{raw_str}'"
        )));
    }

    Ok(clean)
}

/// Creates an extracted file safely with `O_CREAT | O_EXCL | O_NOFOLLOW` and mode `0600` (MEDIA-04).
fn create_extracted_file_safe(dest_dir: &Path, rel: &Path) -> AppResult<File> {
    let target = dest_dir.join(rel);
    if let Some(parent) = target.parent() {
        ensure_no_symlink_in_subpath(dest_dir, parent)?;
        fs::create_dir_all(parent)?;
    }

    if let Ok(meta) = fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Refusing to overwrite symlink during archive extraction: {}",
                target.display()
            )));
        }
        return Err(AppError::RuntimeArchivePathForbidden(format!(
            "Duplicate or pre-existing archive target rejected: {}",
            target.display()
        )));
    }

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }

    opts.open(&target).map_err(AppError::Io)
}

fn ensure_no_symlink_in_subpath(root: &Path, sub: &Path) -> AppResult<()> {
    let Ok(rel) = sub.strip_prefix(root) else {
        return Err(AppError::RuntimeArchivePathForbidden(
            "Extraction path escaped destination root".into(),
        ));
    };
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp.as_os_str());
        if let Ok(meta) = fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() {
                return Err(AppError::RuntimeArchivePathForbidden(format!(
                    "Symlink component rejected during extraction: {}",
                    cur.display()
                )));
            }
        }
    }
    Ok(())
}

/// Safely extracts a `.tar.gz` archive into `dest_dir` (AD-8 / MEDIA-04):
/// - Rejects `..`, absolute paths, Windows drives, symlinks, hardlinks, and device nodes
/// - Enforces `MAX_ARCHIVE_ENTRIES` (`1024`), `create_new(true)` + `mode(0o600)` + `O_NOFOLLOW`
/// - Enforces strict cumulative decompressed byte cap (`max_bytes <= 512 MiB`) via streaming `.take()`
pub fn extract_tar_gz_safe(
    archive_bytes: &[u8],
    dest_dir: &Path,
    max_bytes: u64,
) -> AppResult<Vec<PathBuf>> {
    let cap = max_bytes.min(MAX_RUNTIME_EXTRACTED_BYTES);
    crate::config::ensure_private_dir(dest_dir)?;

    let decoder = GzDecoder::new(Cursor::new(archive_bytes));
    let mut archive = Archive::new(decoder);
    let mut extracted = Vec::new();
    let mut total_written: u64 = 0;
    let mut entry_count: usize = 0;

    for entry_res in archive.entries()? {
        entry_count += 1;
        if entry_count > MAX_ARCHIVE_ENTRIES {
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Archive exceeds maximum entry count ({MAX_ARCHIVE_ENTRIES})"
            )));
        }

        let entry = entry_res?;
        let entry_type = entry.header().entry_type();

        match entry_type {
            EntryType::Symlink | EntryType::Link => {
                return Err(AppError::RuntimeArchivePathForbidden(
                    "Symlink/hardlink entries are forbidden in runtime archives".into(),
                ));
            }
            EntryType::Char | EntryType::Block | EntryType::Fifo => {
                return Err(AppError::RuntimeArchivePathForbidden(
                    "Special device/FIFO entries are forbidden in runtime archives".into(),
                ));
            }
            EntryType::Directory => {
                let rel = validate_archive_member_path(&entry.path()?)?;
                let target = dest_dir.join(rel);
                ensure_no_symlink_in_subpath(dest_dir, &target)?;
                fs::create_dir_all(&target)?;
                continue;
            }
            EntryType::Regular | EntryType::Continuous => {}
            _ => continue,
        }

        let rel = validate_archive_member_path(&entry.path()?)?;
        let target = dest_dir.join(&rel);
        let mut out_file = create_extracted_file_safe(dest_dir, &rel)?;

        let remaining = cap.saturating_sub(total_written);
        let mut limited = entry.take(remaining.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut out_file)?;
        total_written = total_written.saturating_add(copied);

        if total_written > cap {
            drop(out_file);
            let _ = fs::remove_file(&target);
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Archive decompressed size exceeds cap of {cap} bytes (anti-decompression-bomb)"
            )));
        }

        out_file.sync_all()?;
        extracted.push(target);
    }

    Ok(extracted)
}

fn is_safe_soname_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.contains('\0')
        && name.starts_with("lib")
        && (name.ends_with(".so") || name.contains(".so."))
}

/// Hardened `.tar.gz` extractor specifically for verified upstream `llama.cpp` runtime packs:
/// - Rejects all absolute paths, traversal, hardlinks, FIFOs/devices, and arbitrary symlinks;
/// - Permits ONLY safe same-directory ELF SONAME symlinks (`lib*.so* -> lib*.so*` with zero `/`)
///   and **materializes them as regular file copies** after extraction (leaving ZERO symlinks on disk!);
/// - Verifies `expected_binary_sha256` on the extracted executable and sets `0700` permissions.
pub fn extract_llama_runtime_tar_gz_safe(
    archive_bytes: &[u8],
    dest_dir: &Path,
    max_bytes: u64,
    expected_binary_rel: &str,
    expected_binary_sha256: &str,
) -> AppResult<PathBuf> {
    use sha2::{Digest, Sha256};

    let cap = max_bytes.min(MAX_RUNTIME_EXTRACTED_BYTES);
    crate::config::ensure_private_dir(dest_dir)?;

    let decoder = GzDecoder::new(Cursor::new(archive_bytes));
    let mut archive = Archive::new(decoder);
    let mut total_written: u64 = 0;
    let mut entry_count: usize = 0;
    let mut soname_aliases: Vec<(PathBuf, String)> = Vec::new();

    for entry_res in archive.entries()? {
        entry_count += 1;
        if entry_count > MAX_ARCHIVE_ENTRIES {
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Archive exceeds maximum entry count ({MAX_ARCHIVE_ENTRIES})"
            )));
        }

        let entry = entry_res?;
        let entry_type = entry.header().entry_type();

        match entry_type {
            EntryType::Symlink => {
                let rel = validate_archive_member_path(&entry.path()?)?;
                let link_target = entry.link_name()?.ok_or_else(|| {
                    AppError::RuntimeArchivePathForbidden("Symlink entry missing link target".into())
                })?;
                let link_str = link_target.to_string_lossy().to_string();
                let alias_name = rel
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default();

                // Only permit same-directory ELF SONAME aliases (`lib*.so* -> lib*.so*`)
                if !is_safe_soname_filename(alias_name) || !is_safe_soname_filename(&link_str) {
                    return Err(AppError::RuntimeArchivePathForbidden(format!(
                        "Non-SONAME or cross-directory symlink forbidden in runtime archive: {} -> {}",
                        rel.display(),
                        link_str
                    )));
                }
                soname_aliases.push((rel, link_str));
                continue;
            }
            EntryType::Link | EntryType::Char | EntryType::Block | EntryType::Fifo => {
                return Err(AppError::RuntimeArchivePathForbidden(
                    "Hardlink/device/FIFO entries are forbidden in runtime archives".into(),
                ));
            }
            EntryType::Directory => {
                let rel = validate_archive_member_path(&entry.path()?)?;
                let target = dest_dir.join(rel);
                ensure_no_symlink_in_subpath(dest_dir, &target)?;
                fs::create_dir_all(&target)?;
                continue;
            }
            EntryType::Regular | EntryType::Continuous => {}
            _ => continue,
        }

        let rel = validate_archive_member_path(&entry.path()?)?;
        let target = dest_dir.join(&rel);
        let mut out_file = create_extracted_file_safe(dest_dir, &rel)?;

        let remaining = cap.saturating_sub(total_written);
        let mut limited = entry.take(remaining.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut out_file)?;
        total_written = total_written.saturating_add(copied);

        if total_written > cap {
            drop(out_file);
            let _ = fs::remove_file(&target);
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Archive decompressed size exceeds cap of {cap} bytes (anti-decompression-bomb)"
            )));
        }

        out_file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fname = rel.file_name().and_then(|s| s.to_str()).unwrap_or_default();
            if fname == "llama-server" || is_safe_soname_filename(fname) {
                let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o700));
            }
        }
    }

    // Materialize safe SONAME aliases as regular files (resolving short chains like .so -> .so.1 -> .so.1.1.1)
    let alias_map: std::collections::HashMap<PathBuf, String> =
        soname_aliases.iter().cloned().collect();
    for (alias_rel, first_target) in &soname_aliases {
        let Some(parent_rel) = alias_rel.parent() else {
            return Err(AppError::RuntimeArchivePathForbidden(
                "SONAME alias missing parent directory".into(),
            ));
        };

        let mut cur_name = first_target.clone();
        let mut resolved_file: Option<PathBuf> = None;
        for _ in 0..4 {
            let candidate_rel = parent_rel.join(&cur_name);
            let candidate_abs = dest_dir.join(&candidate_rel);
            if let Ok(meta) = fs::symlink_metadata(&candidate_abs) {
                if meta.is_file() && !meta.file_type().is_symlink() {
                    resolved_file = Some(candidate_abs);
                    break;
                }
            }
            if let Some(next_name) = alias_map.get(&candidate_rel) {
                cur_name = next_name.clone();
            } else {
                break;
            }
        }

        let Some(src_abs) = resolved_file else {
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Dangling SONAME alias in runtime archive: {} -> {}",
                alias_rel.display(),
                first_target
            )));
        };

        let src_len = fs::symlink_metadata(&src_abs)?.len();
        total_written = total_written.saturating_add(src_len);
        if total_written > cap {
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "Materialized SONAME libraries exceed cap of {cap} bytes"
            )));
        }

        let mut src_file = File::open(&src_abs)?;
        let mut dst_file = create_extracted_file_safe(dest_dir, alias_rel)?;
        std::io::copy(&mut src_file, &mut dst_file)?;
        dst_file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dst_abs = dest_dir.join(alias_rel);
            let _ = fs::set_permissions(&dst_abs, fs::Permissions::from_mode(0o700));
        }
    }

    // Verify expected binary exists, is regular non-symlink, and matches exact binarySha256
    let binary_rel = validate_archive_member_path(Path::new(expected_binary_rel))?;
    let binary_abs = dest_dir.join(&binary_rel);
    let meta = fs::symlink_metadata(&binary_abs).map_err(|_| {
        AppError::RuntimeArchivePathForbidden(format!(
            "Expected runtime binary '{}' missing from archive",
            expected_binary_rel
        ))
    })?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(AppError::RuntimeArchivePathForbidden(format!(
            "Extracted runtime binary '{}' is not a regular file",
            expected_binary_rel
        )));
    }

    let mut bin_file = File::open(&binary_abs)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = bin_file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual_sha = hex::encode(hasher.finalize());
    if actual_sha != expected_binary_sha256.to_ascii_lowercase() {
        return Err(AppError::Sha256Mismatch(format!(
            "Extracted runtime binary SHA-256 mismatch: expected {expected_binary_sha256}, got {actual_sha}"
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&binary_abs, fs::Permissions::from_mode(0o700))?;
    }

    Ok(binary_abs)
}

/// Safely extracts a `.zip` archive into `dest_dir` (AD-8 / MEDIA-04):
/// - Rejects `..`, absolute paths, Windows drives, and non-regular/non-dir `unix_mode` (symlinks, FIFOs, devices)
/// - Enforces `MAX_ARCHIVE_ENTRIES` (`1024`), `create_new(true)` + `mode(0o600)` + `O_NOFOLLOW`
/// - Enforces strict cumulative decompressed byte cap (`max_bytes <= 512 MiB`) via streaming `.take()`
pub fn extract_zip_safe(
    archive_bytes: &[u8],
    dest_dir: &Path,
    max_bytes: u64,
) -> AppResult<Vec<PathBuf>> {
    let cap = max_bytes.min(MAX_RUNTIME_EXTRACTED_BYTES);
    crate::config::ensure_private_dir(dest_dir)?;

    let mut archive = ZipArchive::new(Cursor::new(archive_bytes)).map_err(|e| {
        AppError::RuntimeArchivePathForbidden(format!("Invalid ZIP archive: {e}"))
    })?;

    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(AppError::RuntimeArchivePathForbidden(format!(
            "ZIP archive exceeds maximum entry count ({} > {MAX_ARCHIVE_ENTRIES})",
            archive.len()
        )));
    }

    let mut extracted = Vec::new();
    let mut total_written: u64 = 0;

    for idx in 0..archive.len() {
        let entry = archive.by_index(idx).map_err(|e| {
            AppError::RuntimeArchivePathForbidden(format!("Corrupt ZIP entry #{idx}: {e}"))
        })?;
        let raw_name = entry
            .name()
            .map_err(|e| {
                AppError::RuntimeArchivePathForbidden(format!(
                    "Invalid/non-UTF-8 ZIP entry name #{idx}: {e}"
                ))
            })?
            .into_owned();

        // MEDIA-04: Reject any POSIX file type outside {0 (unspecified), S_IFREG (0o100000), S_IFDIR (0o040000)}
        // blocking symlinks (0o120000), FIFOs (0o010000), char/block devices (0o020000/0o060000), sockets (0o140000).
        if let Some(mode) = entry.unix_mode() {
            let file_type = mode & 0o170000;
            if !matches!(file_type, 0 | 0o100000 | 0o040000) {
                return Err(AppError::RuntimeArchivePathForbidden(format!(
                    "Forbidden POSIX file type (0o{file_type:o}) in ZIP archive: '{raw_name}'"
                )));
            }
            if !entry.is_dir() && file_type == 0o040000 {
                return Err(AppError::RuntimeArchivePathForbidden(format!(
                    "Mismatched directory unix_mode on non-directory ZIP entry: '{raw_name}'"
                )));
            }
        }

        if entry.is_dir() {
            let stripped = raw_name.trim_end_matches('/');
            if !stripped.is_empty() {
                let rel = validate_archive_member_path(Path::new(stripped))?;
                let target = dest_dir.join(rel);
                ensure_no_symlink_in_subpath(dest_dir, &target)?;
                fs::create_dir_all(&target)?;
            }
            continue;
        }

        let rel = validate_archive_member_path(Path::new(&raw_name))?;
        let target = dest_dir.join(&rel);
        let mut out_file = create_extracted_file_safe(dest_dir, &rel)?;

        let remaining = cap.saturating_sub(total_written);
        let mut limited = entry.take(remaining.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut out_file)?;
        total_written = total_written.saturating_add(copied);

        if total_written > cap {
            drop(out_file);
            let _ = fs::remove_file(&target);
            return Err(AppError::RuntimeArchivePathForbidden(format!(
                "ZIP decompressed size exceeds cap of {cap} bytes (anti-Zip-Bomb)"
            )));
        }

        out_file.sync_all()?;
        extracted.push(target);
    }

    Ok(extracted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tempfile::TempDir;

    #[test]
    fn embedded_catalogs_validate_strictly() {
        let models = CatalogPolicy::load_embedded_model_catalog().expect("embedded models.json");
        assert_eq!(models.namespace, "eriktonon");
        assert!(models.models.len() >= 7);
        assert!(models.find_model(&models.default_model_id).is_some());

        let runtimes =
            CatalogPolicy::load_embedded_runtime_catalog().expect("embedded runtimes.json");
        assert!(runtimes.runtimes.len() >= 10);
        for rt in &runtimes.runtimes {
            assert!(
                CatalogPolicy::is_valid_sha256_hex(&rt.binary_sha256),
                "binarySha256 must be valid 64 lowercase hex for {}",
                rt.id
            );
        }
    }

    #[test]
    fn catalog_policy_rejects_foreign_namespace_and_traversal() {
        assert!(CatalogPolicy::validate_model_id("eriktonon/bonsai-2-uncensored:2b").is_ok());

        for bad_id in [
            "llama3:8b",
            "evil/bonsai-2:2b",
            "eriktonon/..:2b",
            "eriktonon/foo..bar:2b",
            "eriktonon/bonsai:../evil",
            "eriktonon/bonsai/nested:2b",
            "eriktonon/bonsai:2b\\evil",
        ] {
            let err = CatalogPolicy::validate_model_id(bad_id).unwrap_err();
            assert_eq!(
                err.code(),
                "ERR_CATALOG_NAMESPACE_FORBIDDEN",
                "expected forbidden for {bad_id}"
            );
        }

        let catalog = CatalogPolicy::load_embedded_model_catalog().unwrap();
        let mut tampered = catalog.models[0].clone();
        tampered.oci_repo = "../evil".into();
        assert_eq!(
            CatalogPolicy::validate_model_entry(&tampered)
                .unwrap_err()
                .code(),
            "ERR_CATALOG_NAMESPACE_FORBIDDEN"
        );

        let mut bad_sha = catalog.models[0].clone();
        bad_sha.sha256 = "NOT_A_VALID_SHA256".into();
        assert_eq!(
            CatalogPolicy::validate_model_entry(&bad_sha)
                .unwrap_err()
                .code(),
            "ERR_SHA256_MISMATCH"
        );

        let mut bad_hf = catalog.models[0].clone();
        bad_hf.hf_fallback.filename = "../../etc/passwd.gguf".into();
        assert_eq!(
            CatalogPolicy::validate_model_entry(&bad_hf)
                .unwrap_err()
                .code(),
            "ERR_CATALOG_NAMESPACE_FORBIDDEN"
        );
    }

    #[test]
    fn runtime_url_validation_rejects_traversal_and_untrusted_hosts() {
        let prefixes: Vec<String> = OFFICIAL_RUNTIME_URL_PREFIXES
            .iter()
            .map(|s| s.to_string())
            .collect();

        assert!(CatalogPolicy::validate_runtime_url(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13029/llama.tar.gz",
            &prefixes
        )
        .is_ok());

        for bad in [
            "http://github.com/ggml-org/llama.cpp/releases/download/b13029/llama.tar.gz",
            "https://github.com/ggml-org/llama.cpp/releases/../../attacker/evil/releases/download/x.tar.gz",
            "https://github.com/ggml-org/llama.cpp/releases/%2e%2e/evil.tar.gz",
            "https://github.com/ggml-org/llama.cpp/releases/download/b1/a.tar.gz?token=leak",
            "https://user:pass@github.com/ggml-org/llama.cpp/releases/download/b1/a.tar.gz",
            "https://evil.example.com/llama.tar.gz",
        ] {
            let err = CatalogPolicy::validate_runtime_url(bad, &prefixes).unwrap_err();
            assert_eq!(
                err.code(),
                "ERR_RUNTIME_URL_FORBIDDEN",
                "expected URL rejection for {bad}"
            );
        }
    }

    #[test]
    fn runtime_entry_rejects_missing_or_invalid_binary_sha256() {
        let catalog = CatalogPolicy::load_embedded_runtime_catalog().unwrap();
        let mut tampered = catalog.runtimes[0].clone();
        tampered.binary_sha256 = String::new();
        assert_eq!(
            CatalogPolicy::validate_runtime_entry(&tampered, &catalog.allowed_release_url_prefixes)
                .unwrap_err()
                .code(),
            "ERR_SHA256_MISMATCH"
        );
    }

    #[test]
    fn extract_tar_gz_safe_blocks_zip_slip_symlinks_and_bombs() {
        let dest = TempDir::new().unwrap();

        // 1. Valid archive succeeds
        let valid_tgz = {
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            {
                let mut builder = tar::Builder::new(&mut enc);
                let data = b"hello llama";
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o755);
                header.set_cksum();
                builder
                    .append_data(&mut header, "llama-b13029/llama-server", &data[..])
                    .unwrap();
                builder.finish().unwrap();
            }
            enc.finish().unwrap()
        };
        let files = extract_tar_gz_safe(&valid_tgz, dest.path(), 1024 * 1024).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(fs::read(&files[0]).unwrap(), b"hello llama");

        // 2. Symlink entry MUST fail
        let sym_tgz = {
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            {
                let mut builder = tar::Builder::new(&mut enc);
                let mut header = tar::Header::new_gnu();
                header.set_entry_type(EntryType::Symlink);
                header.set_size(0);
                header.set_cksum();
                builder
                    .append_link(&mut header, "evil-link", "/etc/passwd")
                    .unwrap();
                builder.finish().unwrap();
            }
            enc.finish().unwrap()
        };
        let sym_dest = TempDir::new().unwrap();
        assert_eq!(
            extract_tar_gz_safe(&sym_tgz, sym_dest.path(), 1024 * 1024)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );

        // 3. Decompression bomb exceeding cap MUST fail
        let bomb_dest = TempDir::new().unwrap();
        assert_eq!(
            extract_tar_gz_safe(&valid_tgz, bomb_dest.path(), 4)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );
    }

    #[test]
    fn extract_zip_safe_blocks_zip_slip_and_decompression_bomb() {
        let zip_slip_bytes = {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default();
                zw.start_file("../escape.txt", opts).unwrap();
                zw.write_all(b"pwned").unwrap();
                zw.finish().unwrap();
            }
            cursor.into_inner()
        };
        let dest = TempDir::new().unwrap();
        assert_eq!(
            extract_zip_safe(&zip_slip_bytes, dest.path(), 1024 * 1024)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );

        let valid_zip = {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default();
                zw.start_file("llama-server.exe", opts).unwrap();
                zw.write_all(&vec![b'A'; 2048]).unwrap();
                zw.finish().unwrap();
            }
            cursor.into_inner()
        };
        let bomb_dest = TempDir::new().unwrap();
        assert_eq!(
            extract_zip_safe(&valid_zip, bomb_dest.path(), 512)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );
        let ok_dest = TempDir::new().unwrap();
        let extracted = extract_zip_safe(&valid_zip, ok_dest.path(), 16_384).unwrap();
        assert_eq!(extracted.len(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(&extracted[0]).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "extracted archive file must have 0600 permissions");
        }
    }

    #[test]
    fn extract_zip_safe_blocks_fifo_special_unix_mode_and_entry_flood() {
        // MEDIA-04a: Reject ZIP symlink entry (S_IFLNK 0o120000)
        let symlink_zip = {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default();
                zw.add_symlink("evil-link", "/etc/passwd", opts).unwrap();
                zw.finish().unwrap();
            }
            cursor.into_inner()
        };
        let sym_dest = TempDir::new().unwrap();
        assert_eq!(
            extract_zip_safe(&symlink_zip, sym_dest.path(), 1024 * 1024)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );

        // MEDIA-04b: Reject hostile ZIP whose Central Directory external_file_attributes encodes FIFO (0o010600)
        let mut fifo_zip = {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default().unix_permissions(0o600);
                zw.start_file("evil-fifo", opts).unwrap();
                zw.finish().unwrap();
            }
            cursor.into_inner()
        };
        // Locate Central Directory header signature `PK\x01\x02` and set upper 16 bits of
        // external_file_attributes (offset +40..+42) to S_IFIFO | 0o600 (0o010600)
        let cd_pos = fifo_zip
            .windows(4)
            .position(|w| w == b"PK\x01\x02")
            .expect("central directory signature");
        let fifo_mode_le = (0o010600u16).to_le_bytes();
        fifo_zip[cd_pos + 40] = fifo_mode_le[0];
        fifo_zip[cd_pos + 41] = fifo_mode_le[1];

        let dest = TempDir::new().unwrap();
        assert_eq!(
            extract_zip_safe(&fifo_zip, dest.path(), 1024 * 1024)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );

        // MEDIA-04c: Reject archive exceeding MAX_ARCHIVE_ENTRIES (1024)
        let flood_zip = {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default();
                for i in 0..=MAX_ARCHIVE_ENTRIES {
                    zw.start_file(format!("f_{i}.txt"), opts).unwrap();
                }
                zw.finish().unwrap();
            }
            cursor.into_inner()
        };
        let flood_dest = TempDir::new().unwrap();
        assert_eq!(
            extract_zip_safe(&flood_zip, flood_dest.path(), 1024 * 1024)
                .unwrap_err()
                .code(),
            "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN"
        );
    }

    #[test]
    fn extract_llama_runtime_materializes_soname_chains_without_symlinks_and_blocks_escapes() {
        use sha2::{Digest, Sha256};

        let bin_payload = b"#!/bin/sh\necho fake-llama\n";
        let bin_sha = hex::encode(Sha256::digest(bin_payload));
        let lib_payload = b"ELF-fake-libllama-1.1.1";

        let build_tar_gz = |add_bad_link: bool| -> Vec<u8> {
            let mut tar_buf = Vec::new();
            {
                let mut builder = tar::Builder::new(&mut tar_buf);

                let mut h_bin = tar::Header::new_gnu();
                h_bin.set_size(bin_payload.len() as u64);
                h_bin.set_mode(0o755);
                h_bin.set_cksum();
                builder
                    .append_data(&mut h_bin, "llama-b13029/llama-server", &bin_payload[..])
                    .unwrap();

                let mut h_lib = tar::Header::new_gnu();
                h_lib.set_size(lib_payload.len() as u64);
                h_lib.set_mode(0o755);
                h_lib.set_cksum();
                builder
                    .append_data(&mut h_lib, "llama-b13029/libllama.so.1.1.1", &lib_payload[..])
                    .unwrap();

                let mut h_sym1 = tar::Header::new_gnu();
                h_sym1.set_entry_type(tar::EntryType::Symlink);
                h_sym1.set_size(0);
                h_sym1.set_cksum();
                builder
                    .append_link(&mut h_sym1, "llama-b13029/libllama.so.1", "libllama.so.1.1.1")
                    .unwrap();

                let mut h_sym2 = tar::Header::new_gnu();
                h_sym2.set_entry_type(tar::EntryType::Symlink);
                h_sym2.set_size(0);
                h_sym2.set_cksum();
                builder
                    .append_link(&mut h_sym2, "llama-b13029/libllama.so", "libllama.so.1")
                    .unwrap();

                if add_bad_link {
                    let mut h_bad = tar::Header::new_gnu();
                    h_bad.set_entry_type(tar::EntryType::Symlink);
                    h_bad.set_size(0);
                    h_bad.set_cksum();
                    builder
                        .append_link(&mut h_bad, "llama-b13029/libevil.so", "../../etc/passwd")
                        .unwrap();
                }
                builder.finish().unwrap();
            }
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            enc.write_all(&tar_buf).unwrap();
            enc.finish().unwrap()
        };

        let ok_dest = TempDir::new().unwrap();
        let bin_path = extract_llama_runtime_tar_gz_safe(
            &build_tar_gz(false),
            ok_dest.path(),
            10 * 1024 * 1024,
            "llama-b13029/llama-server",
            &bin_sha,
        )
        .expect("safe SONAME chain should materialize cleanly");
        assert!(bin_path.is_file());
        let alias = ok_dest.path().join("llama-b13029/libllama.so");
        let alias_meta = fs::symlink_metadata(&alias).unwrap();
        assert!(alias_meta.is_file());
        assert!(
            !alias_meta.file_type().is_symlink(),
            "SONAME aliases must be materialized as regular files (zero symlinks on disk)"
        );
        assert_eq!(fs::read(&alias).unwrap(), lib_payload);

        let bad_dest = TempDir::new().unwrap();
        let err = extract_llama_runtime_tar_gz_safe(
            &build_tar_gz(true),
            bad_dest.path(),
            10 * 1024 * 1024,
            "llama-b13029/llama-server",
            &bin_sha,
        )
        .unwrap_err();
        assert_eq!(err.code(), "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN");
    }
}
