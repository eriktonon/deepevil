use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use reqwest::{Client, StatusCode};
use serde_json::json;
use tokio::process::{Child, Command};

use crate::config::{AppConfig, AppPaths};
use crate::error::{AppError, AppResult};
use crate::supervisor::{
    allocate_loopback_port, apply_host_ld_library_path, configure_child_lifecycle,
    resolve_immutable_binary, terminate_child_gracefully, SessionSecrets,
};

const TRUSTED_SYSTEM_NODE_PATHS: &[&str] = &["/usr/bin/node", "/usr/local/bin/node"];
const CORE_STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const CORE_HEALTH_INTERVAL: Duration = Duration::from_millis(150);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(4);

/// Resolves trusted Node.js runtime (`$APPDIR/usr/bin/node` inside AppImage, immutable system
/// `/usr/bin/node`, or verified `$XDG_DATA_HOME/deepevil/bin/node`). Never searches writable `$PATH`.
pub fn resolve_node_binary(xdg_bin_dir: &Path) -> Option<PathBuf> {
    // 1. Inside an AppImage bundle (`$APPDIR/usr/bin/node`)
    if let Some(appdir) = std::env::var_os("APPDIR") {
        let bundled = PathBuf::from(appdir).join("usr/bin/node");
        if let Ok(meta) = std::fs::symlink_metadata(&bundled) {
            if meta.is_file() && !meta.file_type().is_symlink() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if (meta.mode() & 0o022) == 0 && (meta.mode() & 0o111) != 0 {
                        return Some(bundled);
                    }
                }
                #[cfg(not(unix))]
                {
                    return Some(bundled);
                }
            }
        }
    }

    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    resolve_immutable_binary(TRUSTED_SYSTEM_NODE_PATHS, xdg_bin_dir, bin_name)
}

/// Resolves the DeepEvil application root containing `bin/deepevil-server.js`.
pub fn resolve_app_root() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(explicit) = std::env::var_os("DEEPEVIL_APP_ROOT") {
        candidates.push(PathBuf::from(explicit));
    }
    if let Some(appdir) = std::env::var_os("APPDIR") {
        candidates.push(PathBuf::from(appdir).join("usr/lib/deepevil"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.to_path_buf());
            candidates.push(exe_dir.join("../lib/deepevil"));
            candidates.push(exe_dir.join("../../.."));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.to_path_buf());
        }
    }
    candidates.push(PathBuf::from("/usr/lib/deepevil"));
    candidates.push(PathBuf::from("/opt/deepevil"));

    for root in candidates {
        let entry = root.join("bin/deepevil-server.js");
        if entry.is_file() {
            if let Ok(canon) = std::fs::canonicalize(&root) {
                return Some(canon);
            }
            return Some(root);
        }
    }
    None
}

pub struct CoreWorkerHandle {
    child: Child,
    port: u16,
    client: Client,
}

impl CoreWorkerHandle {
    /// Spawns `node <app_root>/bin/deepevil-server.js start --port <ephemeral> --host 127.0.0.1`
    /// with `Command::env_clear()` + allowlisted ENV and waits for `/health` HTTP 200.
    pub async fn start(
        app_root: &Path,
        paths: &AppPaths,
        secrets: &SessionSecrets,
        egress_proxy_url: &str,
        config: &AppConfig,
        llama_port: Option<u16>,
    ) -> AppResult<Self> {
        let node_bin = resolve_node_binary(&paths.bin_dir).ok_or_else(|| {
            AppError::CoreWorkerUnavailable(
                "No trusted Node.js >=22.5 binary found in /usr/bin/node or AppImage".into(),
            )
        })?;

        let entrypoint = app_root.join("bin/deepevil-server.js");
        if !entrypoint.is_file() {
            return Err(AppError::CoreWorkerUnavailable(format!(
                "DeepEvil Core entrypoint not found at {}",
                entrypoint.display()
            )));
        }

        let port = allocate_loopback_port()?;
        let llama_base = match llama_port {
            Some(lp) => format!("http://127.0.0.1:{lp}"),
            None => "http://127.0.0.1:8081".to_string(),
        };

        let mut cmd = Command::new(&node_bin);
        // AD-2: env_clear() + strict allowlisted ENV (NEVER secrets in CLI argv)
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("NODE_ENV", "production")
            .env("DEEPEVIL_NO_DOTENV", "1")
            .env("DEEPEVIL_SESSION_TOKEN", &secrets.session_token)
            .env("DEEPEVIL_BOOTSTRAP_NONCE", &secrets.bootstrap_nonce)
            .env("DEEPEVIL_EGRESS_PROXY", egress_proxy_url)
            .env("DEEPEVIL_CONFIG_DIR", &paths.config_dir)
            .env("DEEPEVIL_DATA_DIR", &paths.data_dir)
            .env("DEEPEVIL_CACHE_DIR", &paths.cache_dir)
            .env("DEEPEVIL_MODELS_DIR", paths.effective_models_dir(config))
            .env("LLM_PROVIDER", &config.llm.provider)
            .env("LLAMA_BASE_URL", &llama_base)
            .env("LLAMA_API_KEY", &secrets.llama_api_key)
            .env("LLAMA_MODEL", &config.llm.active_model_id)
            .env("LLAMA_CTX_SIZE", config.llm.ctx_size.to_string())
            .env("OLLAMA_BASE_URL", &config.llm.ollama_base_url)
            .env(
                "QDRANT_ENABLED",
                if config.memory.qdrant_enabled {
                    "true"
                } else {
                    "false"
                },
            )
            .env(
                "LIGHTPANDA_ENABLED",
                if config.extraction.lightpanda_enabled {
                    "true"
                } else {
                    "false"
                },
            )
            .env(
                "LIGHTPANDA_TIMEOUT_MS",
                config.extraction.lightpanda_timeout_ms.to_string(),
            )
            .current_dir(app_root)
            .args([
                entrypoint.to_string_lossy().as_ref(),
                "start",
                "--port",
                &port.to_string(),
                "--host",
                "127.0.0.1",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        if config.memory.qdrant_enabled && !config.memory.qdrant_url.is_empty() {
            cmd.env("QDRANT_URL", &config.memory.qdrant_url);
        }
        if let Some(home) = std::env::var_os("HOME") {
            cmd.env("HOME", home);
        }
        if let Some(tmpdir) = std::env::var_os("TMPDIR") {
            cmd.env("TMPDIR", tmpdir);
        }
        apply_host_ld_library_path(&mut cmd);
        configure_child_lifecycle(&mut cmd);

        let mut child = cmd.spawn().map_err(|e| {
            AppError::CoreWorkerUnavailable(format!("Failed to spawn DeepEvil Core Worker: {e}"))
        })?;

        let client = Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(3))
            .build()
            .map_err(|e| AppError::Internal(format!("HTTP client build failed: {e}")))?;

        let health_url = format!("http://127.0.0.1:{port}/health");
        let deadline = Instant::now() + CORE_STARTUP_TIMEOUT;

        loop {
            if let Ok(Some(exit_status)) = child.try_wait() {
                return Err(AppError::CoreWorkerUnavailable(format!(
                    "Core Worker exited prematurely during startup: {exit_status}"
                )));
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
                return Err(AppError::CoreWorkerUnavailable(
                    "Timed out waiting for Core Worker /health 200 OK".into(),
                ));
            }

            tokio::time::sleep(CORE_HEALTH_INTERVAL).await;
        }

        Ok(Self {
            child,
            port,
            client,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn is_alive(&self) -> bool {
        self.child.id().is_some()
    }

    /// Hot-swaps the active model / llama-server URL inside the running Core Worker via
    /// `POST /api/runtime/active-model` authenticated with `X-DeepEvil-Session-Token`.
    pub async fn notify_active_model(
        &self,
        provider: &str,
        base_url: &str,
        model_id: &str,
        ctx_size: u32,
        session_token: &str,
    ) -> AppResult<()> {
        let url = format!("http://127.0.0.1:{}/api/runtime/active-model", self.port);
        let resp = self
            .client
            .post(&url)
            .header("X-DeepEvil-Session-Token", session_token)
            .json(&json!({
                "provider": provider,
                "baseUrl": base_url,
                "modelId": model_id,
                "ctxSize": ctx_size,
            }))
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| {
                AppError::CoreWorkerUnavailable(format!(
                    "Failed to notify Core Worker active-model hot-swap: {e}"
                ))
            })?;

        if !resp.status().is_success() {
            return Err(AppError::CoreWorkerUnavailable(format!(
                "Core Worker /api/runtime/active-model returned HTTP {}",
                resp.status()
            )));
        }
        Ok(())
    }

    pub async fn stop(&mut self) {
        terminate_child_gracefully(&mut self.child, GRACEFUL_STOP_TIMEOUT).await;
    }
}
