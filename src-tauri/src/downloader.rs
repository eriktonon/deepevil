use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, LOCATION, RANGE, USER_AGENT};
use reqwest::{Client, Response, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, Semaphore};
use url::Url;

use crate::catalog::{
    extract_llama_runtime_tar_gz_safe, extract_zip_safe, CatalogPolicy, ModelCatalog, ModelEntry,
    RuntimeEntry,
};
use crate::config::ensure_private_dir;
use crate::egress_proxy::{
    assert_safe_outbound_url, is_forbidden_hostname, is_public_global_ip,
    resolve_and_pin_public_addr,
};
use crate::error::{AppError, AppResult};

/// Custom `reqwest::dns::Resolve` implementation injected into `hyper` (MEDIA-01):
/// resolves DNS and rejects private/loopback/IMDS/reserved IPs AT CONNECTION TIME,
/// eliminating DNS rebinding TOCTOU on `307` redirects.
#[derive(Debug, Default)]
pub struct SafePublicDnsResolver;

impl Resolve for SafePublicDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            if is_forbidden_hostname(&host) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("ERR_SSRF_BLOCKED: forbidden hostname '{host}'"),
                )) as Box<dyn std::error::Error + Send + Sync>);
            }

            let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();

            if resolved.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("ERR_SSRF_BLOCKED: empty DNS result for '{host}'"),
                )) as Box<dyn std::error::Error + Send + Sync>);
            }

            for addr in &resolved {
                if !is_public_global_ip(addr.ip()) {
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        format!(
                            "ERR_SSRF_BLOCKED: DNS rebinding/private IP {} blocked for '{host}'",
                            addr.ip()
                        ),
                    )) as Box<dyn std::error::Error + Send + Sync>);
                }
            }

            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

pub const DEEPEVIL_USER_AGENT: &str = "DeepEvil/2.0 (Sovereign Research Engine)";
const MAX_REDIRECT_HOPS: usize = 3;
const OCI_MODEL_LAYER_MEDIA_TYPE: &str = "application/vnd.ollama.image.model";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ModelLocalStatus {
    NotInstalled,
    OllamaReusable,
    Downloading,
    Installed,
    Active,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModelStatus {
    pub id: String,
    pub display_name: String,
    pub tier: String,
    pub flagship: bool,
    pub hardware_target: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(rename = "minRamMiB")]
    pub min_ram_mib: u64,
    #[serde(rename = "minVramMiB")]
    pub min_vram_mib: u64,
    pub recommended_ctx: u32,
    pub status: ModelLocalStatus,
    pub installed: bool,
    pub active: bool,
    pub zero_copy_ollama: bool,
    pub local_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressEvent {
    pub model_id: String,
    pub stage: String,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub speed_bps: u64,
    pub eta_secs: u64,
    pub source: String,
}

#[derive(Debug, Clone)]
pub struct DownloaderEndpoints {
    pub oci_registry_base: String,
    pub hf_base: String,
    #[cfg(test)]
    pub allow_local_test_http: bool,
}

impl Default for DownloaderEndpoints {
    fn default() -> Self {
        Self {
            oci_registry_base: "https://registry.ollama.ai".to_string(),
            hf_base: "https://huggingface.co".to_string(),
            #[cfg(test)]
            allow_local_test_http: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct InstallResult {
    pub model_id: String,
    pub path: PathBuf,
    pub source: String,
    pub zero_copy_ollama: bool,
}

/// Coordinates single-concurrency GGUF downloads with cancellation and progress callbacks.
#[derive(Clone)]
pub struct DownloadManager {
    client: Client,
    endpoints: DownloaderEndpoints,
    concurrency_gate: Arc<Semaphore>,
    active_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl DownloadManager {
    pub fn new(endpoints: DownloaderEndpoints) -> AppResult<Self> {
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .user_agent(DEEPEVIL_USER_AGENT);

        // MEDIA-01: Enforce custom SSRF-filtering DNS resolver inside hyper itself
        // (eliminating DNS rebinding TOCTOU between redirect validation and TCP connect).
        #[cfg(not(test))]
        {
            builder = builder.dns_resolver(Arc::new(SafePublicDnsResolver));
        }
        #[cfg(test)]
        if !endpoints.allow_local_test_http {
            builder = builder.dns_resolver(Arc::new(SafePublicDnsResolver));
        }

        let client = builder
            .build()
            .map_err(|e| AppError::Internal(format!("Failed to initialize HTTP client: {e}")))?;

        Ok(Self {
            client,
            endpoints,
            concurrency_gate: Arc::new(Semaphore::new(1)),
            active_cancels: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub async fn is_downloading(&self, model_id: &str) -> bool {
        let map = self.active_cancels.lock().await;
        map.contains_key(model_id)
    }

    pub async fn cancel_download(&self, model_id: &str, models_dir: &Path, keep_partial: bool) -> AppResult<bool> {
        CatalogPolicy::validate_model_id(model_id)?;
        let cancelled = {
            let map = self.active_cancels.lock().await;
            if let Some(flag) = map.get(model_id) {
                flag.store(true, Ordering::SeqCst);
                true
            } else {
                false
            }
        };

        if !keep_partial {
            if let Ok(catalog) = CatalogPolicy::load_embedded_model_catalog() {
                if let Some(entry) = catalog.find_model(model_id) {
                    let part_path = models_dir.join(format!("{}.gguf.part", entry.sha256));
                    if let Ok(meta) = fs::symlink_metadata(&part_path) {
                        if meta.is_file() && !meta.file_type().is_symlink() {
                            let _ = fs::remove_file(&part_path);
                        }
                    }
                }
            }
        }

        Ok(cancelled)
    }

    /// Lists every sovereign model in `catalog/models.json` enriched with local disk status.
    pub async fn list_catalog_status(
        &self,
        catalog: &ModelCatalog,
        models_dir: &Path,
        ollama_blobs_dir: &Path,
        active_model_id: Option<&str>,
    ) -> Vec<CatalogModelStatus> {
        self.list_catalog_status_in_dirs(
            catalog,
            models_dir,
            &[ollama_blobs_dir.to_path_buf()],
            active_model_id,
        )
        .await
    }

    /// Lists every sovereign model in `catalog/models.json` enriched with local disk status,
    /// scanning all candidate Ollama blob directories (user `~/.ollama` and Linux systemd `/var/lib/ollama`).
    pub async fn list_catalog_status_in_dirs(
        &self,
        catalog: &ModelCatalog,
        models_dir: &Path,
        ollama_blobs_dirs: &[PathBuf],
        active_model_id: Option<&str>,
    ) -> Vec<CatalogModelStatus> {
        let active_downloads = self.active_cancels.lock().await;

        catalog
            .models
            .iter()
            .map(|entry| {
                let digest_path = models_dir.join(format!("{}.gguf", entry.sha256));
                let named_path = models_dir.join(&entry.hf_fallback.filename);

                let mut installed = false;
                let mut local_path: Option<PathBuf> = None;
                for candidate in [&digest_path, &named_path] {
                    if is_regular_non_symlink_with_size(candidate, entry.size_bytes) {
                        installed = true;
                        local_path = Some(candidate.clone());
                        break;
                    }
                }

                let found_ollama_blob =
                    find_ollama_blob_in_dirs(ollama_blobs_dirs, &entry.sha256, entry.size_bytes);
                let zero_copy_ollama = found_ollama_blob.is_some();
                if local_path.is_none() {
                    local_path = found_ollama_blob;
                }

                let active = active_model_id.is_some_and(|a| a == entry.id);
                let downloading = active_downloads.contains_key(&entry.id);

                let status = if active && (installed || zero_copy_ollama) {
                    ModelLocalStatus::Active
                } else if downloading {
                    ModelLocalStatus::Downloading
                } else if installed {
                    ModelLocalStatus::Installed
                } else if zero_copy_ollama {
                    ModelLocalStatus::OllamaReusable
                } else {
                    ModelLocalStatus::NotInstalled
                };

                CatalogModelStatus {
                    id: entry.id.clone(),
                    display_name: entry.display_name.clone(),
                    tier: entry.tier.clone(),
                    flagship: entry.flagship,
                    hardware_target: entry.hardware_target.clone(),
                    sha256: entry.sha256.clone(),
                    size_bytes: entry.size_bytes,
                    min_ram_mib: entry.min_ram_mib,
                    min_vram_mib: entry.min_vram_mib,
                    recommended_ctx: entry.recommended_ctx,
                    status,
                    installed,
                    active,
                    zero_copy_ollama,
                    local_path: local_path.map(|p| p.to_string_lossy().to_string()),
                }
            })
            .collect()
    }

    /// Resolves a locally installed (or verified 0-copy Ollama) model path, verifying `lstat`
    /// (`!symlink`), exact file size, and SHA-256 digest before returning.
    pub fn resolve_verified_model_path(
        entry: &ModelEntry,
        models_dir: &Path,
        ollama_blobs_dir: &Path,
        allow_ollama_reuse: bool,
    ) -> AppResult<Option<PathBuf>> {
        Self::resolve_verified_model_path_in_dirs(
            entry,
            models_dir,
            &[ollama_blobs_dir.to_path_buf()],
            allow_ollama_reuse,
        )
    }

    /// Resolves a locally installed (or verified 0-copy Ollama across multiple blob dirs) model path.
    pub fn resolve_verified_model_path_in_dirs(
        entry: &ModelEntry,
        models_dir: &Path,
        ollama_blobs_dirs: &[PathBuf],
        allow_ollama_reuse: bool,
    ) -> AppResult<Option<PathBuf>> {
        CatalogPolicy::validate_model_entry(entry)?;

        let digest_path = models_dir.join(format!("{}.gguf", entry.sha256));
        if is_regular_non_symlink_with_size(&digest_path, entry.size_bytes) {
            verify_file_sha256(&digest_path, &entry.sha256, entry.size_bytes)?;
            return Ok(Some(digest_path));
        }

        let named_path = models_dir.join(&entry.hf_fallback.filename);
        if is_regular_non_symlink_with_size(&named_path, entry.size_bytes) {
            verify_file_sha256(&named_path, &entry.sha256, entry.size_bytes)?;
            return Ok(Some(named_path));
        }

        if allow_ollama_reuse {
            if let Some(ollama_blob) =
                find_ollama_blob_in_dirs(ollama_blobs_dirs, &entry.sha256, entry.size_bytes)
            {
                verify_file_sha256(&ollama_blob, &entry.sha256, entry.size_bytes)?;
                return Ok(Some(ollama_blob));
            }
        }

        Ok(None)
    }

    /// Installs a sovereign `eriktonon/*` model using a single Ollama blobs directory.
    pub async fn install_model<F>(
        &self,
        entry: &ModelEntry,
        models_dir: &Path,
        ollama_blobs_dir: &Path,
        allow_ollama_reuse: bool,
        on_progress: F,
    ) -> AppResult<InstallResult>
    where
        F: FnMut(DownloadProgressEvent) + Send,
    {
        self.install_model_in_dirs(
            entry,
            models_dir,
            &[ollama_blobs_dir.to_path_buf()],
            allow_ollama_reuse,
            on_progress,
        )
        .await
    }

    /// Installs a sovereign `eriktonon/*` model:
    /// 1. Checks already-installed verified `.gguf` in `models_dir`;
    /// 2. If `allow_ollama_reuse`, scans candidate Ollama blob dirs (`~/.ollama`, `/var/lib/ollama`, etc.)
    ///    (`lstat`, SHA-256) and attempts Linux CoW `FICLONE` (`0x40049409`) into `models_dir` with `0400` permissions,
    ///    falling back cleanly to verified read-only reference without mutating Ollama's store;
    /// 3. Streams from Ollama OCI Registry (`401` Bearer + manifest digest pin + `307` redirects + `Range` resume),
    ///    falling back to Hugging Face `eriktonon/*` on upstream registry/HTTP errors;
    /// 4. Enforces exact byte length + SHA-256 + `chmod 0400` + `fsync` + atomic rename.
    pub async fn install_model_in_dirs<F>(
        &self,
        entry: &ModelEntry,
        models_dir: &Path,
        ollama_blobs_dirs: &[PathBuf],
        allow_ollama_reuse: bool,
        mut on_progress: F,
    ) -> AppResult<InstallResult>
    where
        F: FnMut(DownloadProgressEvent) + Send,
    {
        CatalogPolicy::validate_model_entry(entry)?;
        ensure_private_dir(models_dir)?;

        let final_path = models_dir.join(format!("{}.gguf", entry.sha256));

        // 1. Already installed and verified inside models_dir?
        if is_regular_non_symlink_with_size(&final_path, entry.size_bytes) {
            on_progress(DownloadProgressEvent {
                model_id: entry.id.clone(),
                stage: "verifying-sha256".into(),
                bytes_done: entry.size_bytes,
                bytes_total: entry.size_bytes,
                speed_bps: 0,
                eta_secs: 0,
                source: "local".into(),
            });
            let verify_path = final_path.clone();
            let verify_sha = entry.sha256.clone();
            let verify_size = entry.size_bytes;
            let verified = tokio::task::spawn_blocking(move || {
                verify_file_sha256(&verify_path, &verify_sha, verify_size)
            })
            .await
            .map_err(|e| AppError::Internal(format!("SHA-256 verify task failed: {e}")))?;
            if verified.is_ok() {
                on_progress(DownloadProgressEvent {
                    model_id: entry.id.clone(),
                    stage: "ready".into(),
                    bytes_done: entry.size_bytes,
                    bytes_total: entry.size_bytes,
                    speed_bps: 0,
                    eta_secs: 0,
                    source: "local".into(),
                });
                return Ok(InstallResult {
                    model_id: entry.id.clone(),
                    path: final_path,
                    source: "local".into(),
                    zero_copy_ollama: false,
                });
            }
        }

        // 2. 0-Copy Ollama blob reuse (AD-4) across user & system Ollama blob directories
        if allow_ollama_reuse {
            if let Some(ollama_blob) =
                find_ollama_blob_in_dirs(ollama_blobs_dirs, &entry.sha256, entry.size_bytes)
            {
                on_progress(DownloadProgressEvent {
                    model_id: entry.id.clone(),
                    stage: "verifying-sha256".into(),
                    bytes_done: 0,
                    bytes_total: entry.size_bytes,
                    speed_bps: 0,
                    eta_secs: 0,
                    source: "ollama-reuse".into(),
                });
                let blob_for_verify = ollama_blob.clone();
                let verify_sha = entry.sha256.clone();
                let verify_size = entry.size_bytes;
                tokio::task::spawn_blocking(move || {
                    verify_file_sha256(&blob_for_verify, &verify_sha, verify_size)
                })
                .await
                .map_err(|e| AppError::Internal(format!("SHA-256 verify task failed: {e}")))??;

                // Attempt Linux CoW FICLONE to create an independent 0400 inode in models_dir;
                // propagate symlink rejections fail-closed; fall back to read-only reference only
                // if filesystem lacks CoW support.
                let resolved = match try_cow_ficlone_atomic(&ollama_blob, &final_path) {
                    Ok(true) => final_path.clone(),
                    Err(e @ AppError::PathSymlinkRejected(_)) => return Err(e),
                    Ok(false) | Err(_) => ollama_blob.clone(),
                };

                on_progress(DownloadProgressEvent {
                    model_id: entry.id.clone(),
                    stage: "ready".into(),
                    bytes_done: entry.size_bytes,
                    bytes_total: entry.size_bytes,
                    speed_bps: 0,
                    eta_secs: 0,
                    source: "ollama-reuse".into(),
                });

                return Ok(InstallResult {
                    model_id: entry.id.clone(),
                    path: resolved,
                    source: "ollama-reuse".into(),
                    zero_copy_ollama: true,
                });
            }
        }

        // Acquire single-concurrency download permit and register cancellation handle
        let _permit = self
            .concurrency_gate
            .acquire()
            .await
            .map_err(|_| AppError::DownloadFailed("Download semaphore closed".into()))?;

        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut map = self.active_cancels.lock().await;
            map.insert(entry.id.clone(), Arc::clone(&cancel_flag));
        }

        let res = self
            .download_with_oci_and_hf_fallback(entry, models_dir, &final_path, &cancel_flag, &mut on_progress)
            .await;

        {
            let mut map = self.active_cancels.lock().await;
            map.remove(&entry.id);
        }

        res
    }

    /// Downloads, verifies (`archiveSha256` + `binarySha256`), and safely extracts an official
    /// `llama-server` runtime pack from `catalog/runtimes.json` into `$XDG_DATA_HOME/deepevil/bin/runtime-<id>/`.
    /// Leaves ZERO symlinks on disk (SONAME aliases materialized as regular files).
    pub async fn install_runtime_pack(
        &self,
        entry: &RuntimeEntry,
        allowed_prefixes: &[String],
        max_extracted_bytes: u64,
        bin_dir: &Path,
    ) -> AppResult<PathBuf> {
        CatalogPolicy::validate_runtime_entry(entry, allowed_prefixes)?;
        ensure_private_dir(bin_dir)?;

        let runtime_root = bin_dir.join(format!("runtime-{}", entry.id));
        let binary_path = runtime_root.join(&entry.binary_path_in_archive);

        // Reuse already provisioned & verified runtime pack if present
        if let Ok(meta) = fs::symlink_metadata(&binary_path) {
            if meta.is_file() && !meta.file_type().is_symlink() {
                let check_path = binary_path.clone();
                let expected_sha = entry.binary_sha256.clone();
                let valid = tokio::task::spawn_blocking(move || {
                    let mut f = File::open(&check_path)?;
                    let mut hasher = Sha256::new();
                    let mut buf = [0u8; 64 * 1024];
                    loop {
                        let n = f.read(&mut buf)?;
                        if n == 0 {
                            break;
                        }
                        hasher.update(&buf[..n]);
                    }
                    Ok::<bool, std::io::Error>(hex::encode(hasher.finalize()) == expected_sha)
                })
                .await
                .unwrap_or(Ok(false))
                .unwrap_or(false);

                if valid {
                    return Ok(binary_path);
                }
            }
        }

        let _permit = self
            .concurrency_gate
            .acquire()
            .await
            .map_err(|_| AppError::DownloadFailed("Download semaphore closed".into()))?;

        let resp = self
            .send_get_following_safe_redirects(&entry.url, HeaderMap::new(), None)
            .await?;

        if !resp.status().is_success() {
            return Err(AppError::DownloadFailed(format!(
                "Runtime pack '{}' download returned HTTP {}",
                entry.id,
                resp.status()
            )));
        }

        let mut archive_bytes = Vec::with_capacity((entry.size_bytes as usize).min(64 * 1024 * 1024));
        let mut hasher = Sha256::new();
        let mut stream = resp.bytes_stream();
        let mut downloaded: u64 = 0;

        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| {
                AppError::DownloadFailed(format!("Runtime stream error for '{}': {e}", entry.id))
            })?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > entry.size_bytes {
                return Err(AppError::Sha256Mismatch(format!(
                    "Runtime archive '{}' exceeded declared sizeBytes ({})",
                    entry.id, entry.size_bytes
                )));
            }
            hasher.update(&chunk);
            archive_bytes.extend_from_slice(&chunk);
        }

        if downloaded != entry.size_bytes {
            return Err(AppError::Sha256Mismatch(format!(
                "Runtime archive '{}' truncated: got {downloaded}, expected {}",
                entry.id, entry.size_bytes
            )));
        }

        let actual_archive_sha = hex::encode(hasher.finalize());
        if actual_archive_sha != entry.archive_sha256.to_ascii_lowercase() {
            return Err(AppError::Sha256Mismatch(format!(
                "Runtime archive '{}' SHA-256 mismatch: expected {}, got {actual_archive_sha}",
                entry.id, entry.archive_sha256
            )));
        }

        let staging_dir = bin_dir.join(format!(
            ".staging-{}-{}",
            entry.id,
            crate::supervisor::generate_csprng_hex(8)
        ));
        let archive_type = entry.archive_type.clone();
        let binary_rel = entry.binary_path_in_archive.clone();
        let binary_sha = entry.binary_sha256.clone();
        let staging_clone = staging_dir.clone();

        let extract_res = tokio::task::spawn_blocking(move || -> AppResult<PathBuf> {
            match archive_type.as_str() {
                "tar.gz" => extract_llama_runtime_tar_gz_safe(
                    &archive_bytes,
                    &staging_clone,
                    max_extracted_bytes,
                    &binary_rel,
                    &binary_sha,
                ),
                "zip" => {
                    extract_zip_safe(&archive_bytes, &staging_clone, max_extracted_bytes)?;
                    let bin_abs = staging_clone.join(&binary_rel);
                    let meta = fs::symlink_metadata(&bin_abs)?;
                    verify_file_sha256(&bin_abs, &binary_sha, meta.len())?;
                    Ok(bin_abs)
                }
                other => Err(AppError::CatalogInvalidSchema(format!(
                    "Unsupported runtime archive type '{other}'"
                ))),
            }
        })
        .await
        .map_err(|e| AppError::Internal(format!("Runtime extraction task failed: {e}")))?;

        if let Err(err) = extract_res {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }

        if runtime_root.exists() {
            let _ = fs::remove_dir_all(&runtime_root);
        }
        if let Err(err) = fs::rename(&staging_dir, &runtime_root) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(AppError::Io(err));
        }

        Ok(runtime_root.join(&entry.binary_path_in_archive))
    }

    async fn download_with_oci_and_hf_fallback<F>(
        &self,
        entry: &ModelEntry,
        models_dir: &Path,
        final_path: &Path,
        cancel_flag: &Arc<AtomicBool>,
        on_progress: &mut F,
    ) -> AppResult<InstallResult>
    where
        F: FnMut(DownloadProgressEvent) + Send,
    {
        let part_path = models_dir.join(format!("{}.gguf.part", entry.sha256));

        // Primary: Ollama OCI v2 Registry
        match self
            .pull_from_oci(entry, &part_path, final_path, cancel_flag, on_progress)
            .await
        {
            Ok(path) => {
                return Ok(InstallResult {
                    model_id: entry.id.clone(),
                    path,
                    source: "oci".into(),
                    zero_copy_ollama: false,
                });
            }
            Err(AppError::DownloadCancelled(msg)) => {
                return Err(AppError::DownloadCancelled(msg));
            }
            Err(AppError::Sha256Mismatch(msg)) => {
                // Fail closed immediately on cryptographic mismatch
                on_progress(DownloadProgressEvent {
                    model_id: entry.id.clone(),
                    stage: "error".into(),
                    bytes_done: 0,
                    bytes_total: entry.size_bytes,
                    speed_bps: 0,
                    eta_secs: 0,
                    source: "oci".into(),
                });
                return Err(AppError::Sha256Mismatch(msg));
            }
            Err(oci_err) => {
                tracing::warn!(
                    model_id = %entry.id,
                    error = %oci_err,
                    "OCI pull failed; falling back to Hugging Face sovereign repo"
                );
            }
        }

        // Fallback: Hugging Face `eriktonon/*`
        let hf_url = format!(
            "{}/{}/resolve/main/{}",
            self.endpoints.hf_base.trim_end_matches('/'),
            entry.hf_fallback.repo,
            entry.hf_fallback.filename
        );
        self.validate_download_endpoint_url(&hf_url, false)?;

        let path = self
            .stream_resumable_to_verified_file(
                entry,
                &hf_url,
                None,
                &part_path,
                final_path,
                "hf",
                cancel_flag,
                on_progress,
            )
            .await?;

        Ok(InstallResult {
            model_id: entry.id.clone(),
            path,
            source: "hf".into(),
            zero_copy_ollama: false,
        })
    }

    async fn pull_from_oci<F>(
        &self,
        entry: &ModelEntry,
        part_path: &Path,
        final_path: &Path,
        cancel_flag: &Arc<AtomicBool>,
        on_progress: &mut F,
    ) -> AppResult<PathBuf>
    where
        F: FnMut(DownloadProgressEvent) + Send,
    {
        let base = self.endpoints.oci_registry_base.trim_end_matches('/');
        let manifest_url = format!(
            "{base}/v2/{}/{}/manifests/{}",
            entry.namespace, entry.oci_repo, entry.oci_tag
        );
        self.validate_download_endpoint_url(&manifest_url, true)?;

        let mut bearer_token: Option<String> = None;

        let mut headers = HeaderMap::new();
        headers.insert(
            ACCEPT,
            HeaderValue::from_static(
                "application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json",
            ),
        );

        let manifest_resp = self
            .send_get_following_safe_redirects(&manifest_url, headers.clone(), None)
            .await?;

        let manifest_resp = if manifest_resp.status() == StatusCode::UNAUTHORIZED {
            let www_auth = manifest_resp
                .headers()
                .get("www-authenticate")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    AppError::DownloadFailed("OCI registry 401 missing WWW-Authenticate".into())
                })?;

            let token = self.negotiate_oci_bearer_token(www_auth).await?;
            bearer_token = Some(token.clone());

            self.send_get_following_safe_redirects(&manifest_url, headers, Some(&token))
                .await?
        } else {
            manifest_resp
        };

        if !manifest_resp.status().is_success() {
            return Err(AppError::DownloadFailed(format!(
                "OCI manifest request failed with HTTP {}",
                manifest_resp.status()
            )));
        }

        let manifest_json: serde_json::Value = manifest_resp
            .json()
            .await
            .map_err(|e| AppError::DownloadFailed(format!("Invalid OCI manifest JSON: {e}")))?;

        let layers = manifest_json
            .get("layers")
            .and_then(|l| l.as_array())
            .ok_or_else(|| AppError::DownloadFailed("OCI manifest missing layers array".into()))?;

        let model_layer = layers
            .iter()
            .find(|l| {
                l.get("mediaType").and_then(|m| m.as_str()) == Some(OCI_MODEL_LAYER_MEDIA_TYPE)
            })
            .ok_or_else(|| {
                AppError::DownloadFailed(
                    "OCI manifest missing application/vnd.ollama.image.model layer".into(),
                )
            })?;

        let remote_digest = model_layer
            .get("digest")
            .and_then(|d| d.as_str())
            .unwrap_or_default();
        let expected_digest = format!("sha256:{}", entry.sha256);
        if remote_digest != expected_digest {
            return Err(AppError::Sha256Mismatch(format!(
                "OCI manifest digest '{remote_digest}' does not match pinned catalog digest '{expected_digest}'"
            )));
        }

        let blob_url = format!(
            "{base}/v2/{}/{}/blobs/{expected_digest}",
            entry.namespace, entry.oci_repo
        );
        self.validate_download_endpoint_url(&blob_url, true)?;

        self.stream_resumable_to_verified_file(
            entry,
            &blob_url,
            bearer_token.as_deref(),
            part_path,
            final_path,
            "oci",
            cancel_flag,
            on_progress,
        )
        .await
    }

    async fn negotiate_oci_bearer_token(&self, www_auth: &str) -> AppResult<String> {
        let params = parse_www_authenticate_bearer(www_auth).ok_or_else(|| {
            AppError::DownloadFailed("Unsupported WWW-Authenticate Bearer challenge".into())
        })?;

        let realm = params.get("realm").ok_or_else(|| {
            AppError::DownloadFailed("WWW-Authenticate missing realm parameter".into())
        })?;

        let mut token_url = self.validate_oci_auth_realm_url(realm)?;
        {
            let mut pairs = token_url.query_pairs_mut();
            if let Some(service) = params.get("service") {
                pairs.append_pair("service", service);
            }
            if let Some(scope) = params.get("scope") {
                pairs.append_pair("scope", scope);
            }
        }

        let resp = self
            .client
            .get(token_url.as_str())
            .send()
            .await
            .map_err(|e| AppError::DownloadFailed(format!("OCI auth token request failed: {e}")))?;

        if !resp.status().is_success() {
            return Err(AppError::DownloadFailed(format!(
                "OCI auth realm returned HTTP {}",
                resp.status()
            )));
        }

        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| AppError::DownloadFailed(format!("Invalid OCI token JSON: {e}")))?;

        body.get("token")
            .or_else(|| body.get("access_token"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::DownloadFailed("OCI auth response missing token field".into()))
    }

    fn validate_oci_auth_realm_url(&self, raw: &str) -> AppResult<Url> {
        let parsed = Url::parse(raw).map_err(|_| {
            AppError::SsrfBlocked(format!("Malformed OCI auth realm URL: {raw}"))
        })?;

        #[cfg(test)]
        if self.endpoints.allow_local_test_http
            && parsed.scheme() == "http"
            && parsed.host_str() == Some("127.0.0.1")
        {
            return Ok(parsed);
        }

        if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some()
        {
            return Err(AppError::SsrfBlocked(format!(
                "OCI auth realm must be HTTPS without credentials: {raw}"
            )));
        }
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        if host != "auth.ollama.ai" && host != "registry.ollama.ai" {
            return Err(AppError::SsrfBlocked(format!(
                "OCI auth realm host '{host}' not in strict allowlist (auth.ollama.ai / registry.ollama.ai)"
            )));
        }
        Ok(parsed)
    }

    fn validate_download_endpoint_url(&self, raw: &str, is_oci: bool) -> AppResult<Url> {
        let parsed = Url::parse(raw)
            .map_err(|_| AppError::SsrfBlocked(format!("Malformed download URL: {raw}")))?;

        #[cfg(test)]
        if self.endpoints.allow_local_test_http
            && parsed.scheme() == "http"
            && parsed.host_str() == Some("127.0.0.1")
        {
            return Ok(parsed);
        }

        if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some()
        {
            return Err(AppError::SsrfBlocked(format!(
                "Download URL must be strict HTTPS without credentials: {raw}"
            )));
        }

        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        let allowed = if is_oci {
            host == "registry.ollama.ai" || host == "auth.ollama.ai"
        } else {
            host == "huggingface.co"
                || host == "cas-bridge.xethub.hf.co"
                || (host.starts_with("cdn-lfs") && host.ends_with(".hf.co"))
        };

        if !allowed {
            return Err(AppError::SsrfBlocked(format!(
                "Download host '{host}' outside sovereign model host allowlist"
            )));
        }

        Ok(parsed)
    }

    /// Executes GET following up to `MAX_REDIRECT_HOPS` (`3`) `301/302/303/307/308` redirects:
    /// - Validates every redirect target URL + resolved IP against SSRF blocklist
    /// - Enforces HTTPS on redirects (in production)
    /// - Strips `Authorization` header across host changes (AD-4)
    async fn send_get_following_safe_redirects(
        &self,
        initial_url: &str,
        base_headers: HeaderMap,
        initial_bearer: Option<&str>,
    ) -> AppResult<Response> {
        let mut current_url = Url::parse(initial_url)
            .map_err(|_| AppError::DownloadFailed(format!("Invalid URL: {initial_url}")))?;
        let initial_host = current_url
            .host_str()
            .unwrap_or_default()
            .to_ascii_lowercase();

        for hop in 0..=MAX_REDIRECT_HOPS {
            let mut req_headers = base_headers.clone();
            req_headers.insert(USER_AGENT, HeaderValue::from_static(DEEPEVIL_USER_AGENT));

            let current_host = current_url
                .host_str()
                .unwrap_or_default()
                .to_ascii_lowercase();
            // Strip Authorization cross-host
            if let Some(tok) = initial_bearer {
                if current_host == initial_host {
                    let hv = HeaderValue::from_str(&format!("Bearer {tok}")).map_err(|_| {
                        AppError::DownloadFailed("Invalid Bearer token header characters".into())
                    })?;
                    req_headers.insert(AUTHORIZATION, hv);
                }
            }

            let resp = self
                .client
                .get(current_url.as_str())
                .headers(req_headers)
                .send()
                .await
                .map_err(|e| AppError::DownloadFailed(format!("HTTP request failed: {e}")))?;

            let status = resp.status();
            if matches!(
                status,
                StatusCode::MOVED_PERMANENTLY
                    | StatusCode::FOUND
                    | StatusCode::SEE_OTHER
                    | StatusCode::TEMPORARY_REDIRECT
                    | StatusCode::PERMANENT_REDIRECT
            ) {
                if hop >= MAX_REDIRECT_HOPS {
                    return Err(AppError::DownloadFailed(format!(
                        "Exceeded max redirect hops ({MAX_REDIRECT_HOPS})"
                    )));
                }
                let loc = resp
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| {
                        AppError::DownloadFailed("Redirect missing Location header".into())
                    })?;

                let next_url = current_url.join(loc).map_err(|_| {
                    AppError::SsrfBlocked(format!("Malformed redirect Location: {loc}"))
                })?;

                self.validate_redirect_target(&next_url).await?;
                current_url = next_url;
                continue;
            }

            return Ok(resp);
        }

        Err(AppError::DownloadFailed("Redirect loop exhausted".into()))
    }

    async fn validate_redirect_target(&self, next_url: &Url) -> AppResult<()> {
        #[cfg(test)]
        if self.endpoints.allow_local_test_http
            && next_url.scheme() == "http"
            && next_url.host_str() == Some("127.0.0.1")
        {
            return Ok(());
        }

        if next_url.scheme() != "https" {
            return Err(AppError::SsrfBlocked(format!(
                "Redirect target must use HTTPS: {}",
                next_url.scheme()
            )));
        }
        // MEDIA-01: Strictly enforce HTTPS port 443 on redirect targets
        if let Some(port) = next_url.port() {
            if port != 443 {
                return Err(AppError::SsrfBlocked(format!(
                    "Redirect target must use HTTPS port 443 (blocked port {port})"
                )));
            }
        }
        assert_safe_outbound_url(next_url.as_str())?;
        let host = next_url
            .host_str()
            .ok_or_else(|| AppError::SsrfBlocked("Redirect target missing host".into()))?;
        // Validate every DNS A/AAAA record of redirect host against SSRF blocklist
        resolve_and_pin_public_addr(host, 443).await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn stream_resumable_to_verified_file<F>(
        &self,
        entry: &ModelEntry,
        url: &str,
        bearer: Option<&str>,
        part_path: &Path,
        final_path: &Path,
        source_label: &str,
        cancel_flag: &Arc<AtomicBool>,
        on_progress: &mut F,
    ) -> AppResult<PathBuf>
    where
        F: FnMut(DownloadProgressEvent) + Send,
    {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(AppError::DownloadCancelled(entry.id.clone()));
        }

        // Open `.gguf.part` with O_NOFOLLOW (AD-4)
        let mut part_file = open_part_file_nofollow(part_path)?;
        let mut existing_len = part_file.metadata()?.len();

        // If stale/oversized `.part` exceeds expected size, truncate cleanly to 0
        if existing_len > entry.size_bytes {
            part_file.set_len(0)?;
            part_file.seek(SeekFrom::Start(0))?;
            existing_len = 0;
        }

        // Mandatory prefix hash BEFORE requesting HTTP Range (detects tampered `.part`!)
        let mut hasher = Sha256::new();
        if existing_len > 0 {
            part_file.seek(SeekFrom::Start(0))?;
            let mut copy_buf = vec![0u8; 64 * 1024];
            let mut remaining = existing_len;
            while remaining > 0 {
                let to_read = (remaining as usize).min(copy_buf.len());
                let n = part_file.read(&mut copy_buf[..to_read])?;
                if n == 0 {
                    break;
                }
                hasher.update(&copy_buf[..n]);
                remaining -= n as u64;
            }
            part_file.seek(SeekFrom::End(0))?;
        }

        let mut headers = HeaderMap::new();
        if existing_len > 0 && existing_len < entry.size_bytes {
            let range_val = HeaderValue::from_str(&format!("bytes={existing_len}-"))
                .map_err(|_| AppError::DownloadFailed("Invalid Range header".into()))?;
            headers.insert(RANGE, range_val);
        }

        let resp = self
            .send_get_following_safe_redirects(url, headers, bearer)
            .await?;

        let status = resp.status();
        let mut bytes_done: u64;

        if existing_len > 0 && status == StatusCode::PARTIAL_CONTENT {
            let cr = resp
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    AppError::DownloadFailed("206 Partial Content missing Content-Range header".into())
                })?;

            if !validate_content_range(cr, existing_len, entry.size_bytes) {
                return Err(AppError::DownloadFailed(format!(
                    "Incoherent Content-Range '{cr}' for offset {existing_len} / total {}",
                    entry.size_bytes
                )));
            }
            bytes_done = existing_len;
        } else if status == StatusCode::OK {
            // Server ignored Range or fresh download -> truncate to 0 and reset SHA-256 hasher
            if existing_len > 0 {
                part_file.set_len(0)?;
                part_file.seek(SeekFrom::Start(0))?;
                hasher = Sha256::new();
            }
            bytes_done = 0;
        } else {
            return Err(AppError::DownloadFailed(format!(
                "Unexpected HTTP status {status} downloading {}",
                entry.id
            )));
        }

        let started_at = Instant::now();
        let start_offset = bytes_done;
        let mut last_emit = Instant::now();
        let mut stream = resp.bytes_stream();

        while let Some(chunk_res) = stream.next().await {
            if cancel_flag.load(Ordering::SeqCst) {
                let _ = part_file.sync_all();
                return Err(AppError::DownloadCancelled(entry.id.clone()));
            }

            let chunk = chunk_res
                .map_err(|e| AppError::DownloadFailed(format!("Stream read error: {e}")))?;

            let new_total = bytes_done.saturating_add(chunk.len() as u64);
            if new_total > entry.size_bytes {
                drop(part_file);
                let _ = fs::remove_file(part_path);
                return Err(AppError::Sha256Mismatch(format!(
                    "Downloaded stream exceeded declared catalog sizeBytes ({} > {})",
                    new_total, entry.size_bytes
                )));
            }

            part_file.write_all(&chunk)?;
            hasher.update(&chunk);
            bytes_done = new_total;

            if last_emit.elapsed() >= Duration::from_millis(200) || bytes_done == entry.size_bytes {
                let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
                let session_bytes = bytes_done.saturating_sub(start_offset);
                let speed_bps = (session_bytes as f64 / elapsed) as u64;
                let remaining_bytes = entry.size_bytes.saturating_sub(bytes_done);
                let eta_secs = remaining_bytes.checked_div(speed_bps).unwrap_or(0);
                on_progress(DownloadProgressEvent {
                    model_id: entry.id.clone(),
                    stage: source_label.to_string(),
                    bytes_done,
                    bytes_total: entry.size_bytes,
                    speed_bps,
                    eta_secs,
                    source: source_label.to_string(),
                });
                last_emit = Instant::now();
            }
        }

        on_progress(DownloadProgressEvent {
            model_id: entry.id.clone(),
            stage: "verifying-sha256".into(),
            bytes_done,
            bytes_total: entry.size_bytes,
            speed_bps: 0,
            eta_secs: 0,
            source: source_label.to_string(),
        });

        let computed_hex = hex::encode(hasher.finalize());
        if bytes_done != entry.size_bytes || computed_hex != entry.sha256 {
            drop(part_file);
            let _ = fs::remove_file(part_path);
            return Err(AppError::Sha256Mismatch(format!(
                "Integrity verification failed for '{}' (size {}/{}, sha256 {} != {})",
                entry.id, bytes_done, entry.size_bytes, computed_hex, entry.sha256
            )));
        }

        // Harden permissions to read-only 0400, fsync, and promote via atomic rename
        part_file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            part_file.set_permissions(fs::Permissions::from_mode(0o400))?;
        }
        drop(part_file);

        if let Ok(meta) = fs::symlink_metadata(final_path) {
            if meta.file_type().is_symlink() {
                let _ = fs::remove_file(part_path);
                return Err(AppError::PathSymlinkRejected(format!(
                    "Target model path cannot be a symlink: {}",
                    final_path.display()
                )));
            }
        }

        fs::rename(part_path, final_path)?;

        on_progress(DownloadProgressEvent {
            model_id: entry.id.clone(),
            stage: "ready".into(),
            bytes_done: entry.size_bytes,
            bytes_total: entry.size_bytes,
            speed_bps: 0,
            eta_secs: 0,
            source: source_label.to_string(),
        });

        Ok(final_path.to_path_buf())
    }
}

/// Deletes a model ONLY from `$XDG_DATA_HOME/deepevil/models/` (NEVER touching any Ollama blobs directory).
pub fn delete_installed_model(
    entry: &ModelEntry,
    models_dir: &Path,
    ollama_blobs_dir: &Path,
) -> AppResult<bool> {
    delete_installed_model_in_dirs(entry, models_dir, &[ollama_blobs_dir.to_path_buf()])
}

/// Deletes a model ONLY from `$XDG_DATA_HOME/deepevil/models/`, protecting all candidate Ollama blob dirs.
pub fn delete_installed_model_in_dirs(
    entry: &ModelEntry,
    models_dir: &Path,
    ollama_blobs_dirs: &[PathBuf],
) -> AppResult<bool> {
    CatalogPolicy::validate_model_entry(entry)?;

    let canonical_models = match fs::canonicalize(models_dir) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(AppError::Io(e)),
    };
    let canonical_ollama_dirs: Vec<PathBuf> = ollama_blobs_dirs
        .iter()
        .filter_map(|dir| fs::canonicalize(dir).ok())
        .collect();

    let candidates = [
        canonical_models.join(format!("{}.gguf", entry.sha256)),
        canonical_models.join(format!("{}.gguf.part", entry.sha256)),
        canonical_models.join(&entry.hf_fallback.filename),
    ];

    let mut removed_any = false;
    for path in candidates {
        // Hard invariant: never delete anything inside any Ollama blobs store
        if canonical_ollama_dirs
            .iter()
            .any(|ollama_dir| path.starts_with(ollama_dir))
        {
            continue;
        }
        if path.parent() != Some(canonical_models.as_path()) {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_file() || meta.file_type().is_symlink() {
                #[cfg(windows)]
                {
                    let mut perms = meta.permissions();
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(&path, perms);
                }
                fs::remove_file(&path)?;
                removed_any = true;
            }
        }
    }

    Ok(removed_any)
}

/// Scans candidate Ollama blob directories in priority order and returns the first readable,
/// regular, non-symlink `sha256-<hex>` file with exact `expected_size`.
pub fn find_ollama_blob_in_dirs(
    dirs: &[PathBuf],
    sha256: &str,
    expected_size: u64,
) -> Option<PathBuf> {
    let filename = format!("sha256-{sha256}");
    for dir in dirs {
        let candidate = dir.join(&filename);
        if is_regular_non_symlink_with_size(&candidate, expected_size)
            && File::open(&candidate).is_ok()
        {
            return Some(candidate);
        }
    }
    None
}

fn is_regular_non_symlink_with_size(path: &Path, expected_size: u64) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            meta.is_file() && !meta.file_type().is_symlink() && meta.len() == expected_size
        }
        Err(_) => false,
    }
}

pub fn verify_file_sha256(path: &Path, expected_hex: &str, expected_size: u64) -> AppResult<()> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        return Err(AppError::PathSymlinkRejected(format!(
            "Refusing to verify symlinked model file: {}",
            path.display()
        )));
    }
    if !meta.is_file() || meta.len() != expected_size {
        return Err(AppError::Sha256Mismatch(format!(
            "File size mismatch for {}: got {}, expected {}",
            path.display(),
            meta.len(),
            expected_size
        )));
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 128 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }

    let actual_hex = hex::encode(hasher.finalize());
    if total != expected_size || actual_hex != expected_hex {
        return Err(AppError::Sha256Mismatch(format!(
            "SHA-256 mismatch for {}: computed {actual_hex}, expected {expected_hex}",
            path.display()
        )));
    }
    Ok(())
}

fn open_part_file_nofollow(part_path: &Path) -> AppResult<File> {
    if let Ok(meta) = fs::symlink_metadata(part_path) {
        if meta.file_type().is_symlink() {
            return Err(AppError::PathSymlinkRejected(format!(
                "Partial download file cannot be a symlink: {}",
                part_path.display()
            )));
        }
    }

    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    Ok(opts.open(part_path)?)
}

/// Attempts Linux CoW `FICLONE` (`ioctl 0x40049409`) to create an independent `0400` inode
/// inside `models_dir` with 0 extra disk blocks (on Btrfs/XFS) without mutating `src`.
/// Returns `Ok(true)` if cloned and renamed atomically, `Ok(false)` if filesystem lacks CoW support.
#[cfg(target_os = "linux")]
fn try_cow_ficlone_atomic(src_path: &Path, dst_path: &Path) -> AppResult<bool> {
    use rand::RngCore;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::os::unix::io::AsRawFd;

    const FICLONE_IOCTL: u64 = 0x4004_9409;

    // MEDIA-01: Reject symlink at destination before creating temp clone
    if let Ok(meta) = fs::symlink_metadata(dst_path) {
        if meta.file_type().is_symlink() {
            return Err(AppError::PathSymlinkRejected(format!(
                "Refusing CoW clone onto symlink destination: {}",
                dst_path.display()
            )));
        }
    }

    let src = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(src_path)?;

    let parent = dst_path
        .parent()
        .ok_or_else(|| AppError::InvalidPath("Destination path has no parent".into()))?;
    let mut rand_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let tmp_path = parent.join(format!(
        ".cow-{}-{}.tmp",
        std::process::id(),
        hex::encode(rand_bytes)
    ));

    let dst = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&tmp_path)?;

    // SAFETY: Both `dst.as_raw_fd()` and `src.as_raw_fd()` are valid open regular file descriptors
    // opened with `O_NOFOLLOW`. `FICLONE` (`0x40049409`) takes a single integer source FD argument
    // and atomically shares extents on supporting Linux filesystems (Btrfs/XFS) or returns -1 with
    // `EOPNOTSUPP`/`EXDEV`/`EINVAL` without mutating `src`.
    let rc = unsafe { libc::ioctl(dst.as_raw_fd(), FICLONE_IOCTL as _, src.as_raw_fd()) };
    if rc != 0 {
        drop(dst);
        let _ = fs::remove_file(&tmp_path);
        return Ok(false);
    }

    dst.sync_all()?;
    dst.set_permissions(fs::Permissions::from_mode(0o400))?;
    drop(dst);

    // Re-check destination is not a symlink immediately before atomic rename
    if let Ok(meta) = fs::symlink_metadata(dst_path) {
        if meta.file_type().is_symlink() {
            let _ = fs::remove_file(&tmp_path);
            return Err(AppError::PathSymlinkRejected(format!(
                "Destination became a symlink before CoW rename: {}",
                dst_path.display()
            )));
        }
    }

    fs::rename(&tmp_path, dst_path)?;
    Ok(true)
}

#[cfg(not(target_os = "linux"))]
fn try_cow_ficlone_atomic(_src_path: &Path, _dst_path: &Path) -> AppResult<bool> {
    Ok(false)
}

pub fn parse_www_authenticate_bearer(header: &str) -> Option<HashMap<String, String>> {
    let trimmed = header.trim();
    let rest = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))?;

    let mut params = HashMap::new();
    for part in rest.split(',') {
        let part = part.trim();
        if let Some((k, v)) = part.split_once('=') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches('"').to_string();
            params.insert(key, val);
        }
    }
    if params.contains_key("realm") {
        Some(params)
    } else {
        None
    }
}

pub fn validate_content_range(header: &str, expected_start: u64, expected_total: u64) -> bool {
    let trimmed = header.trim();
    let Some(rest) = trimmed.strip_prefix("bytes ") else {
        return false;
    };
    let Some((range_part, total_part)) = rest.split_once('/') else {
        return false;
    };
    let Some((start_str, end_str)) = range_part.split_once('-') else {
        return false;
    };
    let Ok(start) = start_str.parse::<u64>() else {
        return false;
    };
    let Ok(end) = end_str.parse::<u64>() else {
        return false;
    };
    if start != expected_start || end < start || end >= expected_total {
        return false;
    }
    if total_part != "*" {
        match total_part.parse::<u64>() {
            Ok(total) if total == expected_total => {}
            _ => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::HfFallback;
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn make_test_model(payload: &[u8]) -> ModelEntry {
        let sha = hex::encode(Sha256::digest(payload));
        ModelEntry {
            id: "eriktonon/test-model:2b".into(),
            display_name: "Test Model 2B".into(),
            tier: "eco".into(),
            flagship: false,
            hardware_target: "Test".into(),
            namespace: "eriktonon".into(),
            oci_repo: "test-model".into(),
            oci_tag: "2b".into(),
            sha256: sha,
            size_bytes: payload.len() as u64,
            min_ram_mib: 4096,
            min_vram_mib: 0,
            recommended_ctx: 8192,
            default_temp: 0.10,
            think_mode: "off".into(),
            default_flags: vec![],
            hf_fallback: HfFallback {
                repo: "eriktonon/test-model-gguf".into(),
                filename: "test-model-2b.gguf".into(),
            },
        }
    }

    async fn spawn_mock_oci_server(payload: Vec<u8>, corrupt_blob: bool) -> (u16, Arc<AtomicBool>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let saw_range = Arc::new(AtomicBool::new(false));
        let saw_range_clone = Arc::clone(&saw_range);
        let digest = format!("sha256:{}", hex::encode(Sha256::digest(&payload)));

        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let payload = payload.clone();
                let digest = digest.clone();
                let saw_range_req = Arc::clone(&saw_range_clone);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                    let has_auth = req.to_ascii_lowercase().contains("authorization: bearer mocktok");

                    if path.starts_with("/v2/eriktonon/test-model/manifests/2b") {
                        if !has_auth {
                            let hdr = format!(
                                "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer realm=\"http://127.0.0.1:{port}/token\",service=\"registry.ollama.ai\",scope=\"repository:eriktonon/test-model:pull\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            );
                            let _ = s.write_all(hdr.as_bytes()).await;
                        } else {
                            let body = format!(
                                r#"{{"schemaVersion":2,"layers":[{{"mediaType":"application/vnd.ollama.image.model","digest":"{digest}","size":{}}}]}}"#,
                                payload.len()
                            );
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = s.write_all(resp.as_bytes()).await;
                        }
                    } else if path.starts_with("/token") {
                        let body = r#"{"token":"mocktok"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = s.write_all(resp.as_bytes()).await;
                    } else if path.starts_with("/v2/eriktonon/test-model/blobs/") {
                        // Emit 307 redirect to CDN path
                        let resp = format!(
                            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:{port}/cdn/blob.gguf\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = s.write_all(resp.as_bytes()).await;
                    } else if path.starts_with("/cdn/blob.gguf") {
                        let mut data = payload.clone();
                        if corrupt_blob && !data.is_empty() {
                            data[0] ^= 0xFF;
                        }
                        let range_offset = req.lines().find_map(|l| {
                            let lower = l.to_ascii_lowercase();
                            if let Some(rest) = lower.strip_prefix("range: bytes=") {
                                rest.split('-').next()?.trim().parse::<usize>().ok()
                            } else {
                                None
                            }
                        });

                        if let Some(off) = range_offset {
                            saw_range_req.store(true, Ordering::SeqCst);
                            let slice = &data[off..];
                            let resp_hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                off,
                                data.len() - 1,
                                data.len(),
                                slice.len()
                            );
                            let _ = s.write_all(resp_hdr.as_bytes()).await;
                            let _ = s.write_all(slice).await;
                        } else {
                            let resp_hdr = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                data.len()
                            );
                            let _ = s.write_all(resp_hdr.as_bytes()).await;
                            let _ = s.write_all(&data).await;
                        }
                    } else {
                        let _ = s
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                });
            }
        });

        (port, saw_range)
    }

    #[tokio::test]
    async fn oci_download_supports_401_bearer_307_redirect_and_range_resume() {
        let payload: Vec<u8> = (0..4096).map(|i| (i % 251) as u8).collect();
        let entry = make_test_model(&payload);
        let (port, saw_range) = spawn_mock_oci_server(payload.clone(), false).await;

        let tmp = TempDir::new().unwrap();
        let models_dir = tmp.path().join("models");
        let ollama_dir = tmp.path().join("ollama-blobs");
        fs::create_dir_all(&models_dir).unwrap();
        fs::create_dir_all(&ollama_dir).unwrap();

        // Pre-seed valid first half in `.gguf.part` to exercise Range resume + prefix hashing
        let part_path = models_dir.join(format!("{}.gguf.part", entry.sha256));
        fs::write(&part_path, &payload[..1500]).unwrap();

        let mgr = DownloadManager::new(DownloaderEndpoints {
            oci_registry_base: format!("http://127.0.0.1:{port}"),
            hf_base: format!("http://127.0.0.1:{port}/hf"),
            allow_local_test_http: true,
        })
        .unwrap();

        let mut events = Vec::new();
        let res = mgr
            .install_model(&entry, &models_dir, &ollama_dir, true, |ev| {
                events.push(ev);
            })
            .await
            .expect("OCI resumable pull should succeed");

        assert!(saw_range.load(Ordering::SeqCst), "must have sent Range header");
        assert_eq!(res.source, "oci");
        assert!(!part_path.exists(), ".part file must be atomically renamed");
        assert_eq!(fs::read(&res.path).unwrap(), payload);
        assert!(events.iter().any(|e| e.stage == "ready"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(&res.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o400, "installed GGUF must be read-only 0400");
        }
    }

    #[tokio::test]
    async fn corrupt_part_prefix_is_caught_by_sha256_before_rename() {
        let payload: Vec<u8> = (0..2048).map(|i| (i % 199) as u8).collect();
        let entry = make_test_model(&payload);
        let (port, _) = spawn_mock_oci_server(payload.clone(), false).await;

        let tmp = TempDir::new().unwrap();
        let models_dir = tmp.path().join("models");
        let ollama_dir = tmp.path().join("ollama-blobs");
        fs::create_dir_all(&models_dir).unwrap();

        // Tamper byte 0 of `.part` prefix!
        let mut corrupt_prefix = payload[..512].to_vec();
        corrupt_prefix[0] ^= 0xAA;
        let part_path = models_dir.join(format!("{}.gguf.part", entry.sha256));
        fs::write(&part_path, &corrupt_prefix).unwrap();

        let mgr = DownloadManager::new(DownloaderEndpoints {
            oci_registry_base: format!("http://127.0.0.1:{port}"),
            hf_base: format!("http://127.0.0.1:{port}/hf"),
            allow_local_test_http: true,
        })
        .unwrap();

        let err = mgr
            .install_model(&entry, &models_dir, &ollama_dir, false, |_| {})
            .await
            .unwrap_err();
        assert_eq!(err.code(), "ERR_SHA256_MISMATCH");
        assert!(
            !models_dir.join(format!("{}.gguf", entry.sha256)).exists(),
            "corrupt file must NEVER be promoted to final .gguf"
        );
    }

    #[tokio::test]
    async fn server_sha256_mismatch_fails_closed() {
        let payload: Vec<u8> = vec![42u8; 1024];
        let entry = make_test_model(&payload);
        let (port, _) = spawn_mock_oci_server(payload, true).await;

        let tmp = TempDir::new().unwrap();
        let models_dir = tmp.path().join("models");
        let ollama_dir = tmp.path().join("ollama-blobs");
        let mgr = DownloadManager::new(DownloaderEndpoints {
            oci_registry_base: format!("http://127.0.0.1:{port}"),
            hf_base: format!("http://127.0.0.1:{port}/hf"),
            allow_local_test_http: true,
        })
        .unwrap();

        let err = mgr
            .install_model(&entry, &models_dir, &ollama_dir, false, |_| {})
            .await
            .unwrap_err();
        assert_eq!(err.code(), "ERR_SHA256_MISMATCH");
    }

    #[tokio::test]
    async fn zero_copy_ollama_reuse_and_delete_protection() {
        let payload: Vec<u8> = (0..2048).map(|i| (i % 131) as u8).collect();
        let entry = make_test_model(&payload);

        let tmp = TempDir::new().unwrap();
        let models_dir = tmp.path().join("models");
        let ollama_dir = tmp.path().join("ollama-blobs");
        fs::create_dir_all(&models_dir).unwrap();
        fs::create_dir_all(&ollama_dir).unwrap();

        let ollama_blob = ollama_dir.join(format!("sha256-{}", entry.sha256));
        fs::write(&ollama_blob, &payload).unwrap();

        let mgr = DownloadManager::new(DownloaderEndpoints::default()).unwrap();
        let res = mgr
            .install_model(&entry, &models_dir, &ollama_dir, true, |_| {})
            .await
            .expect("0-copy Ollama reuse should succeed without network");

        assert!(res.zero_copy_ollama);
        assert_eq!(res.source, "ollama-reuse");
        assert_eq!(fs::read(&res.path).unwrap(), payload);

        // Deleting model MUST NEVER delete the original ~/.ollama/models/blobs/sha256-* file!
        let _ = delete_installed_model(&entry, &models_dir, &ollama_dir).unwrap();
        assert!(
            ollama_blob.exists(),
            "delete_installed_model MUST NEVER delete blobs inside ~/.ollama/models/blobs/"
        );
    }

    #[tokio::test]
    async fn hf_fallback_handles_oci_503_and_truncates_stale_part_on_200_ok() {
        let payload: Vec<u8> = (0..1536).map(|i| (i % 173) as u8).collect();
        let entry = make_test_model(&payload);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let payload_srv = payload.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let data = payload_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                    if path.starts_with("/v2/") {
                        let _ = s
                            .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    } else if path.contains("/resolve/main/") {
                        // Reply 200 OK (ignoring Range) to test truncate-to-0 & fresh SHA-256 reset!
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = s.write_all(hdr.as_bytes()).await;
                        let _ = s.write_all(&data).await;
                    }
                });
            }
        });

        let tmp = TempDir::new().unwrap();
        let models_dir = tmp.path().join("models");
        let ollama_dir = tmp.path().join("ollama-blobs");
        fs::create_dir_all(&models_dir).unwrap();

        // Write corrupt stale partial file; since HF replies 200 OK, downloader MUST truncate to 0 & succeed!
        let part_path = models_dir.join(format!("{}.gguf.part", entry.sha256));
        fs::write(&part_path, b"STALE_CORRUPT_PREFIX").unwrap();

        let mgr = DownloadManager::new(DownloaderEndpoints {
            oci_registry_base: format!("http://127.0.0.1:{port}"),
            hf_base: format!("http://127.0.0.1:{port}/hf"),
            allow_local_test_http: true,
        })
        .unwrap();

        let res = mgr
            .install_model(&entry, &models_dir, &ollama_dir, false, |_| {})
            .await
            .expect("HF fallback should succeed cleanly after OCI 503");

        assert_eq!(res.source, "hf");
        assert_eq!(fs::read(&res.path).unwrap(), payload);
    }

    #[tokio::test]
    async fn media01_redirect_rejects_non_443_and_safe_dns_resolver_blocks_localhost_and_ficlone_rejects_symlink()
    {
        // 1. Production downloader rejects non-443 redirect target
        let prod_mgr = DownloadManager::new(DownloaderEndpoints::default()).unwrap();
        let bad_port_url = Url::parse("https://cdn-lfs.hf.co:8443/blob.gguf").unwrap();
        let err = prod_mgr
            .validate_redirect_target(&bad_port_url)
            .await
            .unwrap_err();
        assert_eq!(err.code(), "ERR_SSRF_BLOCKED");

        // 2. Custom hyper DNS resolver fails closed on localhost / forbidden internal hostnames
        let resolver = SafePublicDnsResolver;
        let name: Name = "localhost".parse().unwrap();
        let dns_res = resolver.resolve(name).await;
        assert!(
            dns_res.is_err(),
            "SafePublicDnsResolver MUST reject localhost"
        );

        let imds_name: Name = "169.254.169.254".parse().unwrap();
        let imds_res = resolver.resolve(imds_name).await;
        assert!(
            imds_res.is_err(),
            "SafePublicDnsResolver MUST reject cloud IMDS 169.254.169.254"
        );

        // 3. Linux CoW FICLONE rejects symlink destination
        #[cfg(target_os = "linux")]
        {
            let tmp = TempDir::new().unwrap();
            let src = tmp.path().join("src.blob");
            let victim = tmp.path().join("victim.txt");
            let sym_dst = tmp.path().join("dst.gguf");
            fs::write(&src, b"model-bytes").unwrap();
            fs::write(&victim, b"precious").unwrap();
            std::os::unix::fs::symlink(&victim, &sym_dst).unwrap();

            let err = try_cow_ficlone_atomic(&src, &sym_dst).unwrap_err();
            assert_eq!(err.code(), "ERR_PATH_SYMLINK_REJECTED");
            assert_eq!(fs::read(&victim).unwrap(), b"precious");
        }
    }

    #[tokio::test]
    async fn multi_dir_ollama_discovery_finds_system_blobs_when_user_dir_is_empty() {
        let payload = b"system-ollama-blob-gguf-payload-for-arch-linux";
        let entry = make_test_model(payload);
        let mut catalog = CatalogPolicy::load_embedded_model_catalog().unwrap();
        catalog.models = vec![entry.clone()];

        let tmp = TempDir::new().unwrap();
        let models_dir = tmp.path().join("models");
        let empty_user_ollama = tmp.path().join("user-ollama/blobs");
        let system_ollama = tmp.path().join("var-lib-ollama/blobs");
        fs::create_dir_all(&models_dir).unwrap();
        fs::create_dir_all(&empty_user_ollama).unwrap();
        fs::create_dir_all(&system_ollama).unwrap();

        let sys_blob = system_ollama.join(format!("sha256-{}", entry.sha256));
        fs::write(&sys_blob, payload).unwrap();

        let mgr = DownloadManager::new(DownloaderEndpoints::default()).unwrap();
        let dirs = vec![empty_user_ollama.clone(), system_ollama.clone()];

        let list = mgr
            .list_catalog_status_in_dirs(&catalog, &models_dir, &dirs, None)
            .await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, ModelLocalStatus::OllamaReusable);
        assert!(list[0].zero_copy_ollama);
        assert_eq!(
            list[0].local_path.as_deref(),
            Some(sys_blob.to_string_lossy().as_ref())
        );

        let verified = DownloadManager::resolve_verified_model_path_in_dirs(
            &entry,
            &models_dir,
            &dirs,
            true,
        )
        .unwrap();
        assert_eq!(verified.as_deref(), Some(sys_blob.as_path()));

        // Deleting installed model must never touch the system Ollama blob
        delete_installed_model_in_dirs(&entry, &models_dir, &dirs).unwrap();
        assert!(sys_blob.is_file());
    }
}
