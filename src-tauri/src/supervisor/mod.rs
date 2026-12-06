pub mod core_worker;
pub mod lightpanda;
pub mod llama;

use std::fmt;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::process::Child;
use tokio::sync::Mutex;

use crate::catalog::{ModelCatalog, RuntimeCatalog};
use crate::config::{AppConfig, AppPaths};
use crate::downloader::DownloadManager;
use crate::egress_proxy::EgressProxyHandle;
use crate::error::{AppError, AppResult};
use crate::hardware::GpuBackend;

use self::core_worker::CoreWorkerHandle;
use self::lightpanda::LightpandaStatus;
use self::llama::LlamaSupervisor;

/// Ephemeral 256-bit CSPRNG per-session secrets injected strictly via child ENV (AD-2, AD-3, AD-5).
/// Custom `Debug` implementation guarantees tokens can never leak into logs.
#[derive(Clone)]
pub struct SessionSecrets {
    pub session_token: String,
    pub llama_api_key: String,
    pub egress_proxy_token: String,
    pub bootstrap_nonce: String,
}

impl SessionSecrets {
    pub fn generate() -> Self {
        Self {
            session_token: generate_csprng_hex(32),
            llama_api_key: generate_csprng_hex(32),
            egress_proxy_token: generate_csprng_hex(32),
            bootstrap_nonce: generate_csprng_hex(32),
        }
    }
}

impl fmt::Debug for SessionSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionSecrets")
            .field("session_token", &"[REDACTED]")
            .field("llama_api_key", &"[REDACTED]")
            .field("egress_proxy_token", &"[REDACTED]")
            .field("bootstrap_nonce", &"[REDACTED]")
            .finish()
    }
}

/// Generates `num_bytes` cryptographically secure random bytes encoded as lowercase hex.
pub fn generate_csprng_hex(num_bytes: usize) -> String {
    let mut bytes = vec![0u8; num_bytes];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// Reserves a currently free loopback TCP port on `127.0.0.1`.
pub fn allocate_loopback_port() -> AppResult<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// Immutable host binary lookup (INFRA-01 / AD-8):
/// - NEVER searches writable `$PATH`!
/// - Checks ONLY explicit immutable root-owned system paths (`uid == 0 && mode & 0o022 == 0 && mode & 0o111 != 0`)
/// - Falls back ONLY to user-owned verified executables inside `$XDG_DATA_HOME/deepevil/bin/`
///   (`!symlink`, `uid == current_uid`, `mode & 0o022 == 0`, `mode & 0o111 != 0`).
pub fn resolve_immutable_binary(
    system_paths: &[&str],
    xdg_bin_dir: &Path,
    bin_name: &str,
) -> Option<PathBuf> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        for &sys_str in system_paths {
            let sys_path = Path::new(sys_str);
            if let Ok(meta) = std::fs::symlink_metadata(sys_path) {
                if meta.is_file()
                    && !meta.file_type().is_symlink()
                    && meta.uid() == 0
                    && (meta.mode() & 0o022) == 0
                    && (meta.mode() & 0o111) != 0
                {
                    if let Ok(canon) = std::fs::canonicalize(sys_path) {
                        if let Ok(cmeta) = std::fs::symlink_metadata(&canon) {
                            if cmeta.uid() == 0 && (cmeta.mode() & 0o022) == 0 {
                                return Some(canon);
                            }
                        }
                    }
                }
            }
        }

        // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
        let current_uid = unsafe { libc::geteuid() };
        let managed = xdg_bin_dir.join(bin_name);
        if let Ok(meta) = std::fs::symlink_metadata(&managed) {
            if meta.is_file()
                && !meta.file_type().is_symlink()
                && meta.uid() == current_uid
                && (meta.mode() & 0o022) == 0
                && (meta.mode() & 0o111) != 0
            {
                return Some(managed);
            }
        }
        None
    }

    #[cfg(not(unix))]
    {
        let _ = system_paths;
        let managed = xdg_bin_dir.join(bin_name);
        if let Ok(meta) = std::fs::symlink_metadata(&managed) {
            if meta.is_file() && !meta.file_type().is_symlink() {
                return Some(managed);
            }
        }
        None
    }
}

/// Restores `APPIMAGE_ORIG_LD_LIBRARY_PATH` when invoking immutable host binaries from inside
/// an AppImage so bundled squashfs libs never break host CUDA/glibc/system executables (AD-8).
pub fn apply_host_ld_library_path(cmd: &mut tokio::process::Command) {
    if let Some(orig) = std::env::var_os("APPIMAGE_ORIG_LD_LIBRARY_PATH") {
        if !orig.is_empty() {
            cmd.env("LD_LIBRARY_PATH", orig);
        }
    }
}

pub fn apply_host_ld_library_path_std(cmd: &mut Command) {
    if let Some(orig) = std::env::var_os("APPIMAGE_ORIG_LD_LIBRARY_PATH") {
        if !orig.is_empty() {
            cmd.env("LD_LIBRARY_PATH", orig);
        }
    }
}

/// Configures child process isolation and parent-death termination so sidecars (`node`, `llama-server`)
/// are placed in their own process group for clean group signaling AND automatically receive `SIGTERM`
/// on Linux if the parent supervisor dies abruptly (`SIGKILL` / crash).
pub fn configure_child_lifecycle(cmd: &mut tokio::process::Command) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    #[cfg(target_os = "linux")]
    {
        // SAFETY: `libc::getpid` is always safe; `pre_exec` runs only async-signal-safe syscalls
        // (`prctl`, `getppid`, `kill`) in the forked child before `exec`.
        let parent_pid = unsafe { libc::getpid() };
        unsafe {
            cmd.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::getppid() != parent_pid {
                    let _ = libc::kill(libc::getpid(), libc::SIGTERM);
                }
                Ok(())
            });
        }
    }
}

/// Gracefully terminates a child process (`SIGTERM` -> `grace` -> `SIGKILL` + reap) so zero
/// orphan/zombie sidecar processes survive shutdown (AD-2 / STORY-03 AC-4).
pub async fn terminate_child_gracefully(child: &mut Child, grace: Duration) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }

    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // SAFETY: Sending `SIGTERM` to our own tracked child PID (and its process group if leader)
        // is memory-safe; invalid/already-reaped PIDs safely return ESRCH.
        unsafe {
            let pgid = -(pid as libc::pid_t);
            let _ = libc::kill(pgid, libc::SIGTERM);
            let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
    }

    #[cfg(not(unix))]
    {
        let _ = child.start_kill();
    }

    match tokio::time::timeout(grace, child.wait()).await {
        Ok(_) => {}
        Err(_) => {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                // SAFETY: Escalating to `SIGKILL` after grace period expired.
                unsafe {
                    let pgid = -(pid as libc::pid_t);
                    let _ = libc::kill(pgid, libc::SIGKILL);
                    let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                }
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStateEvent {
    pub component: String,
    pub state: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_layers: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub core_port: u16,
    pub core_online: bool,
    pub llama_state: String,
    pub active_model_id: Option<String>,
    pub active_backend: String,
    pub gpu_layers: Option<i32>,
    #[serde(rename = "vramEstMiB")]
    pub vram_est_mib: u64,
    pub lightpanda_available: bool,
    pub idle_countdown_secs: Option<u64>,
}

/// Top-level Rust runtime supervisor coordinating EgressProxy, CoreWorker, llama-server,
/// Lightpanda probing, idle auto-unload, and clean shutdown.
pub struct RuntimeSupervisor {
    pub secrets: SessionSecrets,
    pub paths: AppPaths,
    pub catalog: ModelCatalog,
    pub egress_proxy: Mutex<Option<EgressProxyHandle>>,
    pub core_worker: Mutex<Option<CoreWorkerHandle>>,
    pub llama: Mutex<LlamaSupervisor>,
    pub lightpanda_status: Mutex<LightpandaStatus>,
    pub last_activity_secs: Arc<AtomicU64>,
    pub idle_unload_secs: Arc<AtomicU64>,
}

pub struct ActivateModelRequest<'a> {
    pub model_id: &'a str,
    pub model_path: &'a Path,
    pub backend: GpuBackend,
    pub requested_gpu_layers: Option<i32>,
    pub requested_ctx_size: Option<u32>,
    pub temperature: f32,
    pub runtime_catalog: &'a RuntimeCatalog,
    pub downloader: &'a DownloadManager,
}

impl RuntimeSupervisor {
    pub fn new(paths: AppPaths, catalog: ModelCatalog, config: &AppConfig) -> Self {
        let secrets = SessionSecrets::generate();
        let lp_status = lightpanda::probe_lightpanda_status(&paths.bin_dir, false);
        Self {
            secrets,
            paths,
            catalog,
            egress_proxy: Mutex::new(None),
            core_worker: Mutex::new(None),
            llama: Mutex::new(LlamaSupervisor::new()),
            lightpanda_status: Mutex::new(lp_status),
            last_activity_secs: Arc::new(AtomicU64::new(unix_now_secs())),
            idle_unload_secs: Arc::new(AtomicU64::new(config.llm.idle_unload_secs)),
        }
    }

    pub fn record_activity(&self) {
        self.last_activity_secs
            .store(unix_now_secs(), Ordering::Relaxed);
    }

    pub fn set_idle_unload_secs(&self, secs: u64) {
        self.idle_unload_secs.store(secs, Ordering::Relaxed);
    }

    /// Starts the loopback SSRF egress proxy, runs the mandatory Lightpanda egress canary
    /// (degrading fail-closed if the canary fails — ALTA-01), and launches the Core Worker.
    pub async fn start_core_services(
        &self,
        app_root: &Path,
        config: &AppConfig,
    ) -> AppResult<u16> {
        let proxy = EgressProxyHandle::start(self.secrets.egress_proxy_token.clone()).await?;
        let proxy_url = proxy.proxy_url();

        let mut effective_config = config.clone();
        let mut lp_status = lightpanda::probe_lightpanda_status(&self.paths.bin_dir, true);

        if !effective_config.extraction.lightpanda_enabled {
            lp_status.available = false;
        } else if let Some(ref bin_str) = lp_status.binary_path {
            // ALTA-01: Mandatory startup canary proving Lightpanda obeys DEEPEVIL_EGRESS_PROXY
            // and triggers an authenticated 403 ERR_SSRF_BLOCKED hit before enabling Tier-2.
            let canary_res = lightpanda::verify_lightpanda_egress_canary(
                Path::new(bin_str),
                &proxy_url,
                proxy.ssrf_blocked_counter(),
            )
            .await;

            if let Err(err) = canary_res {
                tracing::warn!(
                    error = %err,
                    code = err.code(),
                    "Lightpanda startup egress canary failed; degrading fail-closed to Tier-1"
                );
                lp_status.available = false;
                effective_config.extraction.lightpanda_enabled = false;
            }
        }

        {
            let mut lp = self.lightpanda_status.lock().await;
            *lp = lp_status;
        }
        {
            let mut guard = self.egress_proxy.lock().await;
            *guard = Some(proxy);
        }

        let core = CoreWorkerHandle::start(
            app_root,
            &self.paths,
            &self.secrets,
            &proxy_url,
            &effective_config,
            None,
        )
        .await?;
        let core_port = core.port();
        {
            let mut guard = self.core_worker.lock().await;
            *guard = Some(core);
        }

        Ok(core_port)
    }

    /// Fast-path idempotency check: if `llama-server` is already alive and serving `(model_id, ctx_size, backend)`,
    /// touches idle timer, ensures Core Worker points to its active loopback port, and returns `Some(status)`
    /// without re-hashing the GGUF or restarting the sidecar.
    pub async fn reuse_running_model_if_matching(
        &self,
        model_id: &str,
        ctx_size: u32,
        expected_backend: Option<GpuBackend>,
    ) -> AppResult<Option<RuntimeStatus>> {
        let existing_port = {
            let mut llama_guard = self.llama.lock().await;
            llama_guard.running_port_for(model_id, ctx_size, expected_backend)
        };
        let Some(llama_port) = existing_port else {
            return Ok(None);
        };

        self.record_activity();
        let base_url = format!("http://127.0.0.1:{llama_port}");
        {
            let core_guard = self.core_worker.lock().await;
            if let Some(ref core) = *core_guard {
                core.notify_active_model(
                    "llama-server",
                    &base_url,
                    model_id,
                    ctx_size,
                    &self.secrets.session_token,
                )
                .await?;
            }
        }
        Ok(Some(self.get_runtime_status().await))
    }

    /// Resolves a GPU-verified `llama-server` binary in 4 deterministic tiers:
    /// 1. System immutable `/usr/bin/llama-server` ONLY if `--list-devices` confirms requested backend;
    /// 2. Already-provisioned verified runtime pack inside `$XDG_DATA_HOME/deepevil/bin/runtime-<id>/`;
    /// 3. Auto-provision verified GPU pack (`CUDA 13.5` / `CUDA 12.8` / `Vulkan`) from `catalog/runtimes.json`;
    /// 4. Honest fallback to system CPU `/usr/bin/llama-server` (`effective_backend = Cpu`, never falsely claiming GPU).
    async fn resolve_or_provision_llama_binary<F>(
        &self,
        requested: GpuBackend,
        runtime_catalog: &RuntimeCatalog,
        downloader: &DownloadManager,
        emit_state: &mut F,
    ) -> AppResult<(PathBuf, GpuBackend)>
    where
        F: FnMut(RuntimeStateEvent) + Send,
    {
        let bin_dir = self.paths.bin_dir.clone();

        // Tier 1: System immutable binary — verified via `--list-devices` when GPU requested
        let system_bin = llama::resolve_llama_binary(&bin_dir);
        if let Some(ref sys_path) = system_bin {
            if requested == GpuBackend::Cpu {
                return Ok((sys_path.clone(), GpuBackend::Cpu));
            }
            let p = sys_path.clone();
            let bd = bin_dir.clone();
            let detected = tokio::task::spawn_blocking(move || {
                llama::detect_effective_backend(&p, &bd, requested)
            })
            .await
            .unwrap_or(GpuBackend::Cpu);

            if detected == requested {
                return Ok((sys_path.clone(), detected));
            }
            tracing::warn!(
                system_bin = %sys_path.display(),
                requested = requested.as_str(),
                detected = detected.as_str(),
                "System llama-server lacks requested GPU backend; searching/provisioning verified GPU runtime pack"
            );
        }

        // Tier 2: Already-provisioned managed runtime pack matching requested GPU backend
        let candidates = llama::select_runtime_candidates(runtime_catalog, requested);
        for entry in &candidates {
            if let Some(managed_path) = llama::resolve_existing_managed_runtime(&bin_dir, entry) {
                let p = managed_path.clone();
                let bd = bin_dir.clone();
                let detected = tokio::task::spawn_blocking(move || {
                    llama::detect_effective_backend(&p, &bd, requested)
                })
                .await
                .unwrap_or(GpuBackend::Cpu);

                if requested == GpuBackend::Cpu || detected != GpuBackend::Cpu {
                    tracing::info!(
                        runtime_id = %entry.id,
                        effective_backend = detected.as_str(),
                        "Using managed verified GPU llama-server runtime"
                    );
                    return Ok((managed_path, detected));
                }
            }
        }

        // Tier 3: Auto-provision verified GPU runtime pack from `catalog/runtimes.json`
        for entry in &candidates {
            if requested != GpuBackend::Cpu && entry.backend == "cpu" {
                continue;
            }
            emit_state(RuntimeStateEvent {
                component: "llama-server".into(),
                state: "provisioning".into(),
                message: format!(
                    "Provisionando runtime GPU verificado ({}, {:.1} MiB) via SHA-256…",
                    entry.id,
                    (entry.size_bytes as f64) / (1024.0 * 1024.0)
                ),
                code: None,
                gpu_layers: None,
            });
            match downloader
                .install_runtime_pack(
                    entry,
                    &runtime_catalog.allowed_release_url_prefixes,
                    runtime_catalog.max_extracted_bytes,
                    &bin_dir,
                )
                .await
            {
                Ok(managed_path) => {
                    let p = managed_path.clone();
                    let bd = bin_dir.clone();
                    let detected = tokio::task::spawn_blocking(move || {
                        llama::detect_effective_backend(&p, &bd, requested)
                    })
                    .await
                    .unwrap_or(GpuBackend::Cpu);

                    if detected != GpuBackend::Cpu || requested == GpuBackend::Cpu {
                        tracing::info!(
                            runtime_id = %entry.id,
                            effective_backend = detected.as_str(),
                            "Auto-provisioned verified GPU llama-server runtime"
                        );
                        return Ok((managed_path, detected));
                    }
                    tracing::warn!(
                        runtime_id = %entry.id,
                        "Provisioned runtime pack reported no GPU devices via --list-devices; trying next candidate"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        runtime_id = %entry.id,
                        error = %err,
                        "GPU runtime pack auto-provisioning failed; trying next candidate"
                    );
                }
            }
        }

        // Tier 4: Honest CPU fallback if a system binary exists (never claim GPU when none is usable)
        if let Some(sys_path) = system_bin {
            emit_state(RuntimeStateEvent {
                component: "llama-server".into(),
                state: "cpu-fallback".into(),
                message: "Nenhum backend GPU disponível no llama-server; executando em modo CPU.".into(),
                code: Some("ERR_LLAMA_GPU_UNAVAILABLE".into()),
                gpu_layers: Some(0),
            });
            return Ok((sys_path, GpuBackend::Cpu));
        }

        Err(AppError::LlamaUnavailable(
            "No trusted llama-server binary found or provisioned in /usr/bin, /usr/local/bin, or XDG bin dir"
                .into(),
        ))
    }

    pub async fn activate_model<F>(
        &self,
        req: ActivateModelRequest<'_>,
        mut emit_state: F,
    ) -> AppResult<RuntimeStatus>
    where
        F: FnMut(RuntimeStateEvent) + Send,
    {
        let model_id = req.model_id;
        let model_path = req.model_path;
        let requested_backend = req.backend;
        let requested_gpu_layers = req.requested_gpu_layers;
        let requested_ctx_size = req.requested_ctx_size;
        let temperature = req.temperature;
        let entry = self.catalog.find_model(model_id).ok_or_else(|| {
            AppError::CatalogNamespaceForbidden(format!(
                "Model '{model_id}' not found in embedded sovereign catalog"
            ))
        })?;

        let ctx_size = requested_ctx_size.unwrap_or(entry.recommended_ctx);
        let (llama_bin, effective_backend) = self
            .resolve_or_provision_llama_binary(
                requested_backend,
                req.runtime_catalog,
                req.downloader,
                &mut emit_state,
            )
            .await?;

        let initial_ngl = if effective_backend == GpuBackend::Cpu {
            0
        } else {
            requested_gpu_layers.unwrap_or(99)
        };

        let (llama_port, applied_ngl) = {
            let mut llama_guard = self.llama.lock().await;
            llama_guard
                .start_model_with_backoff(
                    &llama_bin,
                    &self.paths.bin_dir,
                    model_id,
                    model_path,
                    effective_backend,
                    initial_ngl,
                    ctx_size,
                    temperature,
                    &self.secrets.llama_api_key,
                    &mut emit_state,
                )
                .await?
        };

        self.record_activity();

        // Hot-swap Core Worker to point to the newly started llama-server port
        let base_url = format!("http://127.0.0.1:{llama_port}");
        {
            let core_guard = self.core_worker.lock().await;
            if let Some(ref core) = *core_guard {
                core.notify_active_model(
                    "llama-server",
                    &base_url,
                    model_id,
                    ctx_size,
                    &self.secrets.session_token,
                )
                .await?;
            }
        }

        emit_state(RuntimeStateEvent {
            component: "llama-server".into(),
            state: "running".into(),
            message: format!(
                "Model {model_id} active on 127.0.0.1:{llama_port} ({}, -ngl {applied_ngl})",
                effective_backend.as_str()
            ),
            code: None,
            gpu_layers: Some(applied_ngl),
        });

        Ok(self.get_runtime_status().await)
    }

    pub async fn unload_llm_now<F>(&self, mut emit_state: F) -> AppResult<()>
    where
        F: FnMut(RuntimeStateEvent) + Send,
    {
        let stopped = {
            let mut llama_guard = self.llama.lock().await;
            llama_guard.stop().await
        };

        if stopped {
            emit_state(RuntimeStateEvent {
                component: "llama-server".into(),
                state: "unloaded".into(),
                message: "llama-server unloaded to reclaim VRAM/RAM".into(),
                code: None,
                gpu_layers: None,
            });
        }
        Ok(())
    }

    pub async fn check_idle_and_unload_if_expired<F>(&self, emit_state: F) -> bool
    where
        F: FnMut(RuntimeStateEvent) + Send,
    {
        let limit = self.idle_unload_secs.load(Ordering::Relaxed);
        if limit == 0 {
            return false;
        }
        let is_running = {
            let llama_guard = self.llama.lock().await;
            llama_guard.is_running()
        };
        if !is_running {
            return false;
        }
        let elapsed = unix_now_secs().saturating_sub(self.last_activity_secs.load(Ordering::Relaxed));
        if elapsed >= limit {
            let _ = self.unload_llm_now(emit_state).await;
            return true;
        }
        false
    }

    pub async fn get_runtime_status(&self) -> RuntimeStatus {
        let (core_port, core_online) = {
            let core_guard = self.core_worker.lock().await;
            match &*core_guard {
                Some(core) => (core.port(), core.is_alive()),
                None => (0, false),
            }
        };

        let (llama_state, active_model_id, active_backend, gpu_layers, vram_est_mib) = {
            let llama_guard = self.llama.lock().await;
            let state_str = llama_guard.state_label().to_string();
            let model_id = llama_guard.active_model_id().map(|s| s.to_string());
            let vram = model_id
                .as_deref()
                .and_then(|id| self.catalog.find_model(id))
                .map(|m| m.min_vram_mib)
                .unwrap_or(0);
            (
                state_str,
                model_id,
                llama_guard.active_backend().as_str().to_string(),
                llama_guard.gpu_layers(),
                vram,
            )
        };

        let lp_avail = {
            let lp = self.lightpanda_status.lock().await;
            lp.available
        };

        let idle_limit = self.idle_unload_secs.load(Ordering::Relaxed);
        let idle_countdown_secs = if llama_state == "running" && idle_limit > 0 {
            let elapsed =
                unix_now_secs().saturating_sub(self.last_activity_secs.load(Ordering::Relaxed));
            Some(idle_limit.saturating_sub(elapsed))
        } else {
            None
        };

        RuntimeStatus {
            core_port,
            core_online,
            llama_state,
            active_model_id,
            active_backend,
            gpu_layers,
            vram_est_mib,
            lightpanda_available: lp_avail,
            idle_countdown_secs,
        }
    }

    /// Cleanly terminates all child processes (llama-server, Core Worker, Egress Proxy).
    pub async fn shutdown_all(&self) {
        {
            let mut llama_guard = self.llama.lock().await;
            llama_guard.stop().await;
        }
        {
            let mut core_guard = self.core_worker.lock().await;
            if let Some(mut core) = core_guard.take() {
                core.stop().await;
            }
        }
        {
            let mut proxy_guard = self.egress_proxy.lock().await;
            if let Some(proxy) = proxy_guard.take() {
                proxy.shutdown();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn session_secrets_have_256bit_entropy_and_redact_debug() {
        let s1 = SessionSecrets::generate();
        let s2 = SessionSecrets::generate();
        assert_eq!(s1.session_token.len(), 64);
        assert_eq!(s1.llama_api_key.len(), 64);
        assert_eq!(s1.egress_proxy_token.len(), 64);
        assert_eq!(s1.bootstrap_nonce.len(), 64);
        assert_ne!(s1.session_token, s2.session_token);

        let dbg = format!("{s1:?}");
        assert!(!dbg.contains(&s1.session_token));
        assert!(!dbg.contains(&s1.llama_api_key));
        assert!(!dbg.contains(&s1.egress_proxy_token));
        assert!(!dbg.contains(&s1.bootstrap_nonce));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_immutable_binary_rejects_symlinks_and_group_writable_xdg_bins() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new().unwrap();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();

        let bin_path = bin_dir.join("custom-sidecar");
        std::fs::write(&bin_path, "#!/bin/sh\n").unwrap();

        // Group/world-writable 0777 MUST be rejected
        std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(resolve_immutable_binary(&[], &bin_dir, "custom-sidecar").is_none());

        // Non-executable 0600 MUST be rejected
        std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(resolve_immutable_binary(&[], &bin_dir, "custom-sidecar").is_none());

        // Strict user-owned 0700 MUST be accepted
        std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            resolve_immutable_binary(&[], &bin_dir, "custom-sidecar"),
            Some(bin_path.clone())
        );

        // Symlink inside XDG bin MUST be rejected
        let sym_path = bin_dir.join("sym-sidecar");
        std::os::unix::fs::symlink(&bin_path, &sym_path).unwrap();
        assert!(resolve_immutable_binary(&[], &bin_dir, "sym-sidecar").is_none());
    }
}
