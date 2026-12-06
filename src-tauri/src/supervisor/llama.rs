use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use reqwest::{Client, StatusCode};
use tokio::process::{Child, Command};

use crate::catalog::{RuntimeCatalog, RuntimeEntry};
use crate::error::{AppError, AppResult};
use crate::hardware::GpuBackend;
use crate::supervisor::{
    allocate_loopback_port, apply_host_ld_library_path, resolve_immutable_binary,
    terminate_child_gracefully, RuntimeStateEvent,
};

pub const TRUSTED_SYSTEM_LLAMA_PATHS: &[&str] =
    &["/usr/bin/llama-server", "/usr/local/bin/llama-server"];

#[cfg(target_os = "linux")]
const TRUSTED_SYSTEM_CUDA_LIB_DIRS: &[&str] = &[
    "/opt/cuda/lib64",
    "/usr/local/cuda/lib64",
    "/usr/lib/x86_64-linux-gnu",
    "/usr/lib",
];

/// Deterministic OOM GPU layer backoff ladder (AD-3 / STORY-03 AC-4).
pub const OOM_NGL_BACKOFF_LADDER: [i32; 4] = [99, 32, 16, 0];

const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(250);
const STARTUP_BUDGET: Duration = Duration::from_secs(45);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(4);

/// Resolves `llama-server` ONLY from immutable root-owned system paths or verified XDG bin dir.
pub fn resolve_llama_binary(xdg_bin_dir: &Path) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    resolve_immutable_binary(TRUSTED_SYSTEM_LLAMA_PATHS, xdg_bin_dir, bin_name)
}

/// Builds a sanitized `LD_LIBRARY_PATH` for `llama-server` so managed runtime shared libraries
/// (`libggml-cuda.so`, `libggml-vulkan.so`, `libllama.so`) and immutable system CUDA dirs (`/opt/cuda/lib64`)
/// load reliably without ever reading untrusted paths.
pub fn build_llama_ld_library_path(llama_bin: &Path, xdg_bin_dir: &Path) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let mut parts: Vec<String> = Vec::new();
        let mut push_unique = |p: String| {
            if !p.is_empty() && !parts.iter().any(|existing| existing == &p) {
                parts.push(p);
            }
        };

        if let Some(parent) = llama_bin.parent() {
            if parent.starts_with(xdg_bin_dir) {
                push_unique(parent.to_string_lossy().to_string());
            }
        }
        for &sys_dir in TRUSTED_SYSTEM_CUDA_LIB_DIRS {
            if Path::new(sys_dir).is_dir() {
                push_unique(sys_dir.to_string());
            }
        }
        if let Some(orig) = std::env::var_os("APPIMAGE_ORIG_LD_LIBRARY_PATH") {
            let s = orig.to_string_lossy();
            for seg in s.split(':') {
                if !seg.trim().is_empty() {
                    push_unique(seg.trim().to_string());
                }
            }
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(":"))
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (llama_bin, xdg_bin_dir);
        None
    }
}

/// Parses `llama-server --list-devices` stdout/stderr into discovered GPU device lines.
pub fn parse_llama_list_devices_output(output: &str) -> Vec<String> {
    let mut devices = Vec::new();
    let mut in_section = false;
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.eq_ignore_ascii_case("Available devices:") {
            in_section = true;
            continue;
        }
        if !in_section {
            continue;
        }
        if line.is_empty() || line.eq_ignore_ascii_case("(none)") {
            continue;
        }
        let upper = line.to_ascii_uppercase();
        if upper.starts_with("CUDA")
            || upper.starts_with("VULKAN")
            || upper.starts_with("MTL")
            || upper.starts_with("METAL")
            || upper.starts_with("ROCM")
            || upper.starts_with("HIP")
            || upper.starts_with("SYCL")
        {
            devices.push(line.to_string());
        }
    }
    devices
}

/// Maps discovered `--list-devices` entries to the actual usable `GpuBackend` (never lies about GPU).
pub fn infer_backend_from_devices(devices: &[String], requested: GpuBackend) -> GpuBackend {
    if requested == GpuBackend::Cpu || devices.is_empty() {
        return GpuBackend::Cpu;
    }
    let has_cuda = devices
        .iter()
        .any(|d| d.to_ascii_uppercase().starts_with("CUDA"));
    let has_vulkan = devices
        .iter()
        .any(|d| d.to_ascii_uppercase().starts_with("VULKAN"));
    let has_metal = devices.iter().any(|d| {
        let u = d.to_ascii_uppercase();
        u.starts_with("MTL") || u.starts_with("METAL")
    });

    match requested {
        GpuBackend::Cuda => {
            if has_cuda {
                GpuBackend::Cuda
            } else if has_vulkan {
                GpuBackend::Vulkan
            } else {
                GpuBackend::Cpu
            }
        }
        GpuBackend::Vulkan => {
            if has_vulkan {
                GpuBackend::Vulkan
            } else if has_cuda {
                GpuBackend::Cuda
            } else {
                GpuBackend::Cpu
            }
        }
        GpuBackend::Metal => {
            if has_metal {
                GpuBackend::Metal
            } else {
                GpuBackend::Cpu
            }
        }
        GpuBackend::Cpu => GpuBackend::Cpu,
    }
}

/// Runs `<llama_bin> --list-devices` in a clean environment to verify real GPU backend availability.
pub fn probe_llama_gpu_devices(llama_bin: &Path, xdg_bin_dir: &Path) -> Vec<String> {
    let mut cmd = std::process::Command::new(llama_bin);
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .arg("--list-devices")
        .stdin(Stdio::null());

    if let Some(ld) = build_llama_ld_library_path(llama_bin, xdg_bin_dir) {
        cmd.env("LD_LIBRARY_PATH", ld);
    }
    for gpu_env in [
        "CUDA_VISIBLE_DEVICES",
        "VK_ICD_FILENAMES",
        "HIP_VISIBLE_DEVICES",
        "HSA_OVERRIDE_GFX_VERSION",
    ] {
        if let Some(val) = std::env::var_os(gpu_env) {
            cmd.env(gpu_env, val);
        }
    }

    match cmd.output() {
        Ok(out) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).to_string();
            combined.push('\n');
            combined.push_str(&String::from_utf8_lossy(&out.stderr));
            parse_llama_list_devices_output(&combined)
        }
        Err(_) => Vec::new(),
    }
}

pub fn detect_effective_backend(
    llama_bin: &Path,
    xdg_bin_dir: &Path,
    requested: GpuBackend,
) -> GpuBackend {
    if requested == GpuBackend::Cpu {
        return GpuBackend::Cpu;
    }
    let devices = probe_llama_gpu_devices(llama_bin, xdg_bin_dir);
    infer_backend_from_devices(&devices, requested)
}

/// Detects host CUDA major toolkit library (`libcudart.so.13` vs `libcudart.so.12`) in immutable system dirs.
pub fn detect_host_cuda_major() -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        for &dir in TRUSTED_SYSTEM_CUDA_LIB_DIRS {
            if Path::new(dir).join("libcudart.so.13").exists() {
                return Some(13);
            }
        }
        for &dir in TRUSTED_SYSTEM_CUDA_LIB_DIRS {
            if Path::new(dir).join("libcudart.so.12").exists() {
                return Some(12);
            }
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

fn current_runtime_platform() -> &'static str {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "linux-x86_64"
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "darwin-arm64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "win32-x86_64"
    }
    #[cfg(not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "windows", target_arch = "x86_64")
    )))]
    {
        "unsupported"
    }
}

/// Orders verified `llama-server` runtime packs from `catalog/runtimes.json` for `(platform, requested, cuda_major)`.
pub fn select_runtime_candidates_for<'a>(
    catalog: &'a RuntimeCatalog,
    platform: &str,
    requested: GpuBackend,
    host_cuda_major: Option<u32>,
) -> Vec<&'a RuntimeEntry> {
    let find_id = |id: &str| {
        catalog
            .runtimes
            .iter()
            .find(|r| r.runtime == "llama-server" && r.platform == platform && r.id == id)
    };

    let ordered_ids: Vec<&str> = match (platform, requested) {
        ("linux-x86_64", GpuBackend::Cuda) => match host_cuda_major {
            Some(13) => vec![
                "llama-server-linux-x86_64-cuda13",
                "llama-server-linux-x86_64-vulkan",
                "llama-server-linux-x86_64-cpu",
            ],
            Some(12) => vec![
                "llama-server-linux-x86_64-cuda",
                "llama-server-linux-x86_64-vulkan",
                "llama-server-linux-x86_64-cpu",
            ],
            _ => vec![
                "llama-server-linux-x86_64-vulkan",
                "llama-server-linux-x86_64-cpu",
            ],
        },
        ("linux-x86_64", GpuBackend::Vulkan) => vec![
            "llama-server-linux-x86_64-vulkan",
            "llama-server-linux-x86_64-cpu",
        ],
        ("linux-x86_64", _) => vec!["llama-server-linux-x86_64-cpu"],
        ("darwin-arm64", _) => vec!["llama-server-darwin-arm64-metal"],
        ("win32-x86_64", GpuBackend::Cpu) => vec!["llama-server-win32-x86_64-cpu"],
        ("win32-x86_64", _) => vec![
            "llama-server-win32-x86_64-vulkan",
            "llama-server-win32-x86_64-cpu",
        ],
        _ => Vec::new(),
    };

    ordered_ids.into_iter().filter_map(find_id).collect()
}

pub fn select_runtime_candidates(
    catalog: &RuntimeCatalog,
    requested: GpuBackend,
) -> Vec<&RuntimeEntry> {
    select_runtime_candidates_for(
        catalog,
        current_runtime_platform(),
        requested,
        detect_host_cuda_major(),
    )
}

/// Checks if a managed runtime pack is already extracted and non-symlinked inside `$XDG_DATA_HOME/deepevil/bin/`.
pub fn resolve_existing_managed_runtime(xdg_bin_dir: &Path, entry: &RuntimeEntry) -> Option<PathBuf> {
    let candidate = xdg_bin_dir
        .join(format!("runtime-{}", entry.id))
        .join(&entry.binary_path_in_archive);
    let meta = std::fs::symlink_metadata(&candidate).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
        let current_uid = unsafe { libc::geteuid() };
        if meta.uid() != current_uid || (meta.mode() & 0o022) != 0 || (meta.mode() & 0o111) == 0 {
            return None;
        }
    }
    Some(candidate)
}

/// Builds the deterministic descending `-ngl` OOM backoff sequence ending in CPU (`0`).
pub fn build_ngl_backoff_sequence(initial_ngl: i32, backend: GpuBackend) -> Vec<i32> {
    if backend == GpuBackend::Cpu || initial_ngl <= 0 {
        return vec![0];
    }

    let mut seq = vec![initial_ngl];
    for &step in &OOM_NGL_BACKOFF_LADDER {
        if step < initial_ngl && !seq.contains(&step) {
            seq.push(step);
        }
    }
    if *seq.last().unwrap_or(&-1) != 0 {
        seq.push(0);
    }
    seq
}

/// Builds `llama-server` CLI arguments enforcing AD-3 flags and NEVER placing `LLAMA_API_KEY` in `argv`.
pub fn build_llama_args(
    model_path: &Path,
    port: u16,
    ctx_size: u32,
    temperature: f32,
    gpu_layers: i32,
) -> Vec<String> {
    vec![
        "--model".to_string(),
        model_path.to_string_lossy().to_string(),
        "--host".to_string(),
        "127.0.0.1".to_string(),
        "--port".to_string(),
        port.to_string(),
        "--ctx-size".to_string(),
        ctx_size.to_string(),
        "--temp".to_string(),
        format!("{temperature:.2}"),
        "--flash-attn".to_string(),
        "on".to_string(),
        "--cache-type-k".to_string(),
        "q8_0".to_string(),
        "--cache-type-v".to_string(),
        "q8_0".to_string(),
        "-ngl".to_string(),
        gpu_layers.to_string(),
        "--no-webui".to_string(),
        "--reasoning-budget".to_string(),
        "0".to_string(),
    ]
}

/// Mandatory fail-closed `401` auth probe (AD-3):
/// 1. Unauthenticated `GET /v1/models` MUST return `401` or `403`, else abort with `ERR_LLAMA_AUTH_NOT_ENFORCED`;
/// 2. Authenticated `GET /v1/models` with `Authorization: Bearer <api_key>` confirms key acceptance.
pub async fn verify_llama_auth_enforced(
    client: &Client,
    base_url: &str,
    api_key: &str,
) -> AppResult<()> {
    let models_url = format!("{}/v1/models", base_url.trim_end_matches('/'));

    let unauth_resp = client
        .get(&models_url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| {
            AppError::LlamaAuthNotEnforced(format!("Failed unauthenticated probe: {e}"))
        })?;

    if unauth_resp.status() != StatusCode::UNAUTHORIZED
        && unauth_resp.status() != StatusCode::FORBIDDEN
    {
        return Err(AppError::LlamaAuthNotEnforced(format!(
            "Unauthenticated GET /v1/models returned {} instead of 401/403",
            unauth_resp.status()
        )));
    }

    let auth_resp = client
        .get(&models_url)
        .bearer_auth(api_key)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| AppError::LlamaUnavailable(format!("Authenticated probe failed: {e}")))?;

    if !auth_resp.status().is_success() {
        return Err(AppError::LlamaAuthNotEnforced(format!(
            "Authenticated GET /v1/models failed with HTTP {}",
            auth_resp.status()
        )));
    }

    Ok(())
}

/// Outcome of a single `llama-server` launch attempt used by the generic OOM backoff runner.
#[derive(Debug)]
pub enum LlamaAttemptOutcome<T> {
    Ready(T),
    OomOrCrash(String),
    FatalAuthFailure(AppError),
}

/// Pure testable generic OOM `-ngl` backoff driver (emits `ERR_LLAMA_OOM_FALLBACK` on each retry).
pub async fn run_oom_backoff_loop<T, Fut, AttemptFn, EmitFn>(
    initial_ngl: i32,
    backend: GpuBackend,
    mut attempt_fn: AttemptFn,
    mut emit_state: EmitFn,
) -> AppResult<(T, i32)>
where
    AttemptFn: FnMut(i32) -> Fut,
    Fut: std::future::Future<Output = LlamaAttemptOutcome<T>>,
    EmitFn: FnMut(RuntimeStateEvent),
{
    let ladder = build_ngl_backoff_sequence(initial_ngl, backend);
    let mut last_err = String::from("Unknown startup failure");

    for (idx, &ngl) in ladder.iter().enumerate() {
        emit_state(RuntimeStateEvent {
            component: "llama-server".into(),
            state: "starting".into(),
            message: format!("Starting llama-server with -ngl {ngl}"),
            code: None,
            gpu_layers: Some(ngl),
        });

        match attempt_fn(ngl).await {
            LlamaAttemptOutcome::Ready(val) => return Ok((val, ngl)),
            LlamaAttemptOutcome::FatalAuthFailure(err) => {
                emit_state(RuntimeStateEvent {
                    component: "llama-server".into(),
                    state: "error".into(),
                    message: err.to_string(),
                    code: Some(err.code().to_string()),
                    gpu_layers: Some(ngl),
                });
                return Err(err);
            }
            LlamaAttemptOutcome::OomOrCrash(reason) => {
                last_err = reason;
                if let Some(&next_ngl) = ladder.get(idx + 1) {
                    emit_state(RuntimeStateEvent {
                        component: "llama-server".into(),
                        state: "oom-fallback".into(),
                        message: format!(
                            "GPU load failed at -ngl {ngl} ({last_err}); backing off to -ngl {next_ngl}"
                        ),
                        code: Some("ERR_LLAMA_OOM_FALLBACK".into()),
                        gpu_layers: Some(next_ngl),
                    });
                }
            }
        }
    }

    Err(AppError::LlamaOomFallback(format!(
        "All -ngl backoff attempts exhausted ({ladder:?}): {last_err}"
    )))
}

struct RunningLlama {
    child: Child,
    port: u16,
    model_id: String,
    ctx_size: u32,
    backend: GpuBackend,
    gpu_layers: i32,
}

pub struct LlamaSupervisor {
    client: Client,
    running: Option<RunningLlama>,
}

impl Default for LlamaSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

impl LlamaSupervisor {
    pub fn new() -> Self {
        let client = Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            client,
            running: None,
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.is_some()
    }

    pub fn state_label(&self) -> &'static str {
        if self.running.is_some() {
            "running"
        } else {
            "unloaded"
        }
    }

    pub fn active_model_id(&self) -> Option<&str> {
        self.running.as_ref().map(|r| r.model_id.as_str())
    }

    pub fn active_backend(&self) -> GpuBackend {
        self.running
            .as_ref()
            .map(|r| r.backend)
            .unwrap_or(GpuBackend::Cpu)
    }

    pub fn gpu_layers(&self) -> Option<i32> {
        self.running.as_ref().map(|r| r.gpu_layers)
    }

    pub fn port(&self) -> Option<u16> {
        self.running.as_ref().map(|r| r.port)
    }

    /// Returns `Some(port)` if `llama-server` is currently alive and serving the exact `(model_id, ctx_size, backend)`.
    /// Automatically cleans up stale state if the child process exited unexpectedly.
    pub fn running_port_for(
        &mut self,
        model_id: &str,
        ctx_size: u32,
        expected_backend: Option<GpuBackend>,
    ) -> Option<u16> {
        let alive = matches!(self.running.as_mut()?.child.try_wait(), Ok(None));
        if !alive {
            self.running = None;
            return None;
        }
        self.running
            .as_ref()
            .filter(|r| {
                r.model_id == model_id
                    && r.ctx_size == ctx_size
                    && expected_backend.is_none_or(|b| r.backend == b)
            })
            .map(|r| r.port)
    }

    /// Starts (or restarts) `llama-server` with OOM `-ngl` backoff and mandatory fail-closed `401` probe.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_model_with_backoff<F>(
        &mut self,
        llama_bin: &Path,
        xdg_bin_dir: &Path,
        model_id: &str,
        model_path: &Path,
        backend: GpuBackend,
        initial_ngl: i32,
        ctx_size: u32,
        temperature: f32,
        api_key: &str,
        mut emit_state: F,
    ) -> AppResult<(u16, i32)>
    where
        F: FnMut(RuntimeStateEvent) + Send,
    {
        self.stop().await;

        let client = self.client.clone();
        let bin = llama_bin.to_path_buf();
        let bin_dir = xdg_bin_dir.to_path_buf();
        let mpath = model_path.to_path_buf();
        let key = api_key.to_string();

        let ((child, port), applied_ngl) = run_oom_backoff_loop(
            initial_ngl,
            backend,
            |ngl| {
                let client = client.clone();
                let bin = bin.clone();
                let bin_dir = bin_dir.clone();
                let mpath = mpath.clone();
                let key = key.clone();
                async move {
                    spawn_and_verify_once(
                        &client,
                        &bin,
                        &bin_dir,
                        &mpath,
                        ctx_size,
                        temperature,
                        ngl,
                        &key,
                    )
                    .await
                }
            },
            &mut emit_state,
        )
        .await?;

        self.running = Some(RunningLlama {
            child,
            port,
            model_id: model_id.to_string(),
            ctx_size,
            backend: if applied_ngl == 0 {
                GpuBackend::Cpu
            } else {
                backend
            },
            gpu_layers: applied_ngl,
        });

        Ok((port, applied_ngl))
    }

    /// Cleanly terminates `llama-server` (`SIGTERM` -> 4s grace -> `SIGKILL`).
    pub async fn stop(&mut self) -> bool {
        if let Some(mut proc) = self.running.take() {
            terminate_child_gracefully(&mut proc.child, GRACEFUL_STOP_TIMEOUT).await;
            return true;
        }
        false
    }
}

#[allow(clippy::too_many_arguments)]
async fn spawn_and_verify_once(
    client: &Client,
    llama_bin: &Path,
    xdg_bin_dir: &Path,
    model_path: &Path,
    ctx_size: u32,
    temperature: f32,
    gpu_layers: i32,
    api_key: &str,
) -> LlamaAttemptOutcome<(Child, u16)> {
    let port = match allocate_loopback_port() {
        Ok(p) => p,
        Err(e) => return LlamaAttemptOutcome::OomOrCrash(format!("Port allocation failed: {e}")),
    };

    let args = build_llama_args(model_path, port, ctx_size, temperature, gpu_layers);
    let mut cmd = Command::new(llama_bin);
    // AD-2/AD-3: env_clear() + minimal allowlisted ENV (secret ONLY via LLAMA_API_KEY env, NEVER argv)
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LLAMA_API_KEY", api_key)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    if let Some(home) = std::env::var_os("HOME") {
        cmd.env("HOME", home);
    }
    if let Some(tmpdir) = std::env::var_os("TMPDIR") {
        cmd.env("TMPDIR", tmpdir);
    }
    for gpu_env in [
        "CUDA_VISIBLE_DEVICES",
        "VK_ICD_FILENAMES",
        "HIP_VISIBLE_DEVICES",
        "HSA_OVERRIDE_GFX_VERSION",
    ] {
        if let Some(val) = std::env::var_os(gpu_env) {
            cmd.env(gpu_env, val);
        }
    }
    if let Some(ld) = build_llama_ld_library_path(llama_bin, xdg_bin_dir) {
        cmd.env("LD_LIBRARY_PATH", ld);
    } else {
        apply_host_ld_library_path(&mut cmd);
    }
    crate::supervisor::configure_child_lifecycle(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return LlamaAttemptOutcome::OomOrCrash(format!("Spawn error: {e}")),
    };

    let base_url = format!("http://127.0.0.1:{port}");
    let health_url = format!("{base_url}/health");
    let deadline = Instant::now() + STARTUP_BUDGET;

    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return LlamaAttemptOutcome::OomOrCrash(format!(
                "llama-server exited early with status {status}"
            ));
        }

        if let Ok(resp) = client
            .get(&health_url)
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            if resp.status() == StatusCode::OK {
                break;
            }
        }

        if Instant::now() >= deadline {
            terminate_child_gracefully(&mut child, GRACEFUL_STOP_TIMEOUT).await;
            return LlamaAttemptOutcome::OomOrCrash("Timed out waiting for /health 200 OK".into());
        }

        tokio::time::sleep(HEALTH_POLL_INTERVAL).await;
    }

    // Mandatory fail-closed 401 auth enforcement probe!
    if let Err(auth_err) = verify_llama_auth_enforced(client, &base_url, api_key).await {
        terminate_child_gracefully(&mut child, GRACEFUL_STOP_TIMEOUT).await;
        return LlamaAttemptOutcome::FatalAuthFailure(auth_err);
    }

    LlamaAttemptOutcome::Ready((child, port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn ngl_backoff_ladder_follows_deterministic_sequence() {
        assert_eq!(
            build_ngl_backoff_sequence(99, GpuBackend::Cuda),
            vec![99, 32, 16, 0]
        );
        assert_eq!(
            build_ngl_backoff_sequence(48, GpuBackend::Vulkan),
            vec![48, 32, 16, 0]
        );
        assert_eq!(
            build_ngl_backoff_sequence(99, GpuBackend::Cpu),
            vec![0]
        );
    }

    #[test]
    fn llama_args_enforce_hardened_flags_and_never_embed_api_key() {
        let args = build_llama_args(Path::new("/models/a.gguf"), 18081, 16384, 0.10, 99);
        assert!(args.windows(2).any(|w| w == ["--host", "127.0.0.1"]));
        assert!(args.windows(2).any(|w| w == ["--flash-attn", "on"]));
        assert!(args.windows(2).any(|w| w == ["--cache-type-k", "q8_0"]));
        assert!(args.windows(2).any(|w| w == ["--cache-type-v", "q8_0"]));
        assert!(args.windows(2).any(|w| w == ["--temp", "0.10"]));
        assert!(args.windows(2).any(|w| w == ["-ngl", "99"]));
        assert!(
            !args.iter().any(|a| a.contains("api-key")),
            "LLAMA_API_KEY must NEVER be passed via argv"
        );
    }

    #[tokio::test]
    async fn oom_backoff_loop_retries_down_to_16_and_emits_telemetry() {
        let mut tried = Vec::new();
        let mut events = Vec::new();

        let (result, final_ngl) = run_oom_backoff_loop(
            99,
            GpuBackend::Cuda,
            |ngl| {
                tried.push(ngl);
                async move {
                    if ngl > 16 {
                        LlamaAttemptOutcome::OomOrCrash("CUDA out of memory".into())
                    } else {
                        LlamaAttemptOutcome::Ready(18088u16)
                    }
                }
            },
            |ev| events.push(ev),
        )
        .await
        .expect("backoff should succeed at -ngl 16");

        assert_eq!(result, 18088);
        assert_eq!(final_ngl, 16);
        assert_eq!(tried, vec![99, 32, 16]);
        let fallback_events: Vec<_> = events
            .iter()
            .filter(|e| e.code.as_deref() == Some("ERR_LLAMA_OOM_FALLBACK"))
            .collect();
        assert_eq!(fallback_events.len(), 2);
        assert_eq!(fallback_events[0].gpu_layers, Some(32));
        assert_eq!(fallback_events[1].gpu_layers, Some(16));
    }

    async fn spawn_mock_llama_auth_server(enforce_auth: bool, expected_key: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let expected_hdr = format!("authorization: bearer {expected_key}");
                let has_key = req.to_ascii_lowercase().contains(&expected_hdr);

                if enforce_auth && !has_key {
                    let _ = s
                        .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                } else {
                    let body = r#"{"data":[]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                }
            }
        });
        port
    }

    #[tokio::test]
    async fn llama_401_auth_probe_fails_closed_when_unauthenticated_returns_200() {
        let client = Client::builder().no_proxy().build().unwrap();
        let key = "test_secret_llama_key_1234567890abcdef";

        let insecure_port = spawn_mock_llama_auth_server(false, key).await;
        let err = verify_llama_auth_enforced(&client, &format!("http://127.0.0.1:{insecure_port}"), key)
            .await
            .unwrap_err();
        assert_eq!(err.code(), "ERR_LLAMA_AUTH_NOT_ENFORCED");

        let secure_port = spawn_mock_llama_auth_server(true, key).await;
        verify_llama_auth_enforced(&client, &format!("http://127.0.0.1:{secure_port}"), key)
            .await
            .expect("enforced 401 + valid bearer 200 should pass");
    }

    #[test]
    fn list_devices_parser_and_runtime_candidate_selection_match_host_gpu() {
        let cpu_only = "Available devices:\n  (none)\n";
        assert!(parse_llama_list_devices_output(cpu_only).is_empty());
        assert_eq!(
            infer_backend_from_devices(&[], GpuBackend::Cuda),
            GpuBackend::Cpu
        );

        let cuda_out = "ggml_cuda_init: found 1 CUDA devices\nAvailable devices:\n  CUDA0: NVIDIA GeForce RTX 5080 (15893 MiB, 9779 MiB free)\n";
        let devs = parse_llama_list_devices_output(cuda_out);
        assert_eq!(devs.len(), 1);
        assert_eq!(
            infer_backend_from_devices(&devs, GpuBackend::Cuda),
            GpuBackend::Cuda
        );

        let vk_out = "Available devices:\n  Vulkan0: NVIDIA GeForce RTX 5080\n";
        let vk_devs = parse_llama_list_devices_output(vk_out);
        assert_eq!(
            infer_backend_from_devices(&vk_devs, GpuBackend::Vulkan),
            GpuBackend::Vulkan
        );
        assert_eq!(
            infer_backend_from_devices(&vk_devs, GpuBackend::Cuda),
            GpuBackend::Vulkan
        );

        let catalog = crate::catalog::CatalogPolicy::load_embedded_runtime_catalog().unwrap();
        let c13: Vec<&str> = select_runtime_candidates_for(
            &catalog,
            "linux-x86_64",
            GpuBackend::Cuda,
            Some(13),
        )
        .into_iter()
        .map(|r| r.id.as_str())
        .collect();
        assert_eq!(
            c13,
            vec![
                "llama-server-linux-x86_64-cuda13",
                "llama-server-linux-x86_64-vulkan",
                "llama-server-linux-x86_64-cpu"
            ]
        );

        let no_toolkit: Vec<&str> = select_runtime_candidates_for(
            &catalog,
            "linux-x86_64",
            GpuBackend::Cuda,
            None,
        )
        .into_iter()
        .map(|r| r.id.as_str())
        .collect();
        assert_eq!(
            no_toolkit,
            vec![
                "llama-server-linux-x86_64-vulkan",
                "llama-server-linux-x86_64-cpu"
            ]
        );

        let vk_explicit: Vec<&str> = select_runtime_candidates_for(
            &catalog,
            "linux-x86_64",
            GpuBackend::Vulkan,
            Some(13),
        )
        .into_iter()
        .map(|r| r.id.as_str())
        .collect();
        assert_eq!(
            vk_explicit,
            vec![
                "llama-server-linux-x86_64-vulkan",
                "llama-server-linux-x86_64-cpu"
            ]
        );
    }
}
