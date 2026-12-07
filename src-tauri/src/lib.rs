pub mod catalog;
pub mod config;
pub mod downloader;
pub mod egress_proxy;
pub mod error;
pub mod hardware;
pub mod supervisor;
pub mod tray;
pub mod windows;

use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::ipc::CapabilityBuilder;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{mpsc, Mutex};
use url::Url;

use crate::catalog::{CatalogPolicy, ModelCatalog, RuntimeCatalog};
use crate::config::{
    read_config, validate_and_apply_patch, write_config_atomic, AppConfig, AppConfigPatch,
    AppPaths, GpuLayersConfig,
};
use crate::downloader::{
    delete_installed_model_in_dirs, CatalogModelStatus, DownloadManager, DownloaderEndpoints,
};
use crate::error::{AppError, AppResult};
use crate::hardware::{GpuBackend, HardwareProfile};
use crate::supervisor::core_worker::resolve_app_root;
use crate::supervisor::{
    ActivateModelRequest, RuntimeStateEvent, RuntimeStatus, RuntimeSupervisor,
};
use crate::tray::{TrayAction, TrayHandle, TrayIconRgba};
use crate::windows::{
    is_main_navigation_allowed, validate_auxiliary_url, MAIN_WINDOW_LABEL,
};

pub const EVENT_DOWNLOAD_PROGRESS: &str = "deepevil://download-progress";
pub const EVENT_RUNTIME_STATE: &str = "deepevil://runtime-state";

/// Explicit allowlist of app IPC permissions granted ONLY to window `"main"` on the exact
/// ephemeral loopback `CorePort` origin (Tauri v2 requires explicit ACL grants on remote origins).
pub const APP_IPC_PERMISSIONS: &[&str] = &[
    "allow-probe-hardware",
    "allow-get-model-catalog",
    "allow-install-model",
    "allow-cancel-model-download",
    "allow-delete-model",
    "allow-activate-model",
    "allow-get-runtime-status",
    "allow-unload-llm-now",
    "allow-open-auxiliary-reader-window",
    "allow-read-settings",
    "allow-save-settings",
];

fn build_main_core_loopback_capability(port: u16) -> CapabilityBuilder {
    let mut cap = CapabilityBuilder::new("main-core-loopback")
        .window(MAIN_WINDOW_LABEL)
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .permission("core:default")
        .permission("core:event:default")
        .permission("core:window:default");
    for perm in APP_IPC_PERMISSIONS {
        cap = cap.permission(*perm);
    }
    cap
}

pub struct AppState {
    pub paths: AppPaths,
    pub config: Mutex<AppConfig>,
    pub catalog: ModelCatalog,
    pub runtime_catalog: RuntimeCatalog,
    pub downloader: DownloadManager,
    pub supervisor: Arc<RuntimeSupervisor>,
    pub core_port: Arc<AtomicU16>,
    pub tray_active: Arc<AtomicBool>,
    pub tray_handle: Mutex<Option<TrayHandle>>,
}

#[tauri::command]
async fn probe_hardware() -> AppResult<HardwareProfile> {
    tokio::task::spawn_blocking(hardware::probe_hardware)
        .await
        .map_err(|e| AppError::Internal(format!("Hardware probe task failed: {e}")))
}

#[tauri::command]
async fn get_model_catalog(state: State<'_, AppState>) -> AppResult<Vec<CatalogModelStatus>> {
    let config = state.config.lock().await.clone();
    let models_dir = state.paths.effective_models_dir(&config);
    let runtime = state.supervisor.get_runtime_status().await;

    Ok(state
        .downloader
        .list_catalog_status_in_dirs(
            &state.catalog,
            &models_dir,
            &state.paths.ollama_blobs_dirs,
            runtime.active_model_id.as_deref(),
        )
        .await)
}

#[tauri::command]
async fn install_model(
    app: AppHandle,
    state: State<'_, AppState>,
    model_id: String,
    allow_ollama_reuse: Option<bool>,
) -> AppResult<String> {
    CatalogPolicy::validate_model_id(&model_id)?;
    let entry = state
        .catalog
        .find_model(&model_id)
        .cloned()
        .ok_or_else(|| {
            AppError::CatalogNamespaceForbidden(format!(
                "Model '{model_id}' not found in embedded sovereign catalog"
            ))
        })?;

    let config = state.config.lock().await.clone();
    let models_dir = state.paths.effective_models_dir(&config);
    let reuse = allow_ollama_reuse.unwrap_or(config.storage.allow_ollama_blob_reuse);

    let res = state
        .downloader
        .install_model_in_dirs(
            &entry,
            &models_dir,
            &state.paths.ollama_blobs_dirs,
            reuse,
            |ev| {
                let _ = app.emit(EVENT_DOWNLOAD_PROGRESS, ev);
            },
        )
        .await?;

    Ok(res.path.to_string_lossy().to_string())
}

#[tauri::command]
async fn cancel_model_download(
    state: State<'_, AppState>,
    model_id: String,
    keep_partial: Option<bool>,
) -> AppResult<bool> {
    let config = state.config.lock().await.clone();
    let models_dir = state.paths.effective_models_dir(&config);
    state
        .downloader
        .cancel_download(&model_id, &models_dir, keep_partial.unwrap_or(true))
        .await
}

#[tauri::command]
async fn delete_model(state: State<'_, AppState>, model_id: String) -> AppResult<bool> {
    CatalogPolicy::validate_model_id(&model_id)?;
    let entry = state
        .catalog
        .find_model(&model_id)
        .cloned()
        .ok_or_else(|| {
            AppError::CatalogNamespaceForbidden(format!(
                "Model '{model_id}' not found in embedded sovereign catalog"
            ))
        })?;

    // Unload llama-server first if deleting the currently active model
    let status = state.supervisor.get_runtime_status().await;
    if status.active_model_id.as_deref() == Some(model_id.as_str()) {
        let _ = state.supervisor.unload_llm_now(|_| {}).await;
    }

    let config = state.config.lock().await.clone();
    let models_dir = state.paths.effective_models_dir(&config);
    delete_installed_model_in_dirs(&entry, &models_dir, &state.paths.ollama_blobs_dirs)
}

#[tauri::command]
async fn activate_model(
    app: AppHandle,
    state: State<'_, AppState>,
    model_id: String,
    gpu_layers: Option<i32>,
    ctx_size: Option<u32>,
) -> AppResult<RuntimeStatus> {
    CatalogPolicy::validate_model_id(&model_id)?;
    let entry = state
        .catalog
        .find_model(&model_id)
        .cloned()
        .ok_or_else(|| {
            AppError::CatalogNamespaceForbidden(format!(
                "Model '{model_id}' not found in embedded sovereign catalog"
            ))
        })?;

    let config = state.config.lock().await.clone();
    let effective_ctx = ctx_size.unwrap_or(config.llm.ctx_size);

    let backend = match config.llm.backend.as_str() {
        "cuda" => GpuBackend::Cuda,
        "vulkan" => GpuBackend::Vulkan,
        "metal" => GpuBackend::Metal,
        "cpu" => GpuBackend::Cpu,
        _ => {
            let hw = tokio::task::spawn_blocking(hardware::probe_hardware)
                .await
                .map_err(|e| AppError::Internal(format!("Hardware probe failed: {e}")))?;
            hw.recommended_backend
        }
    };

    // Fast-path: if llama-server is already alive serving the exact model, ctx & backend, touch idle and return
    let expected_backend = if config.llm.backend == "auto" {
        None
    } else {
        Some(backend)
    };
    if let Some(status) = state
        .supervisor
        .reuse_running_model_if_matching(&model_id, effective_ctx, expected_backend)
        .await?
    {
        return Ok(status);
    }

    let models_dir = state.paths.effective_models_dir(&config);
    let ollama_dirs = state.paths.ollama_blobs_dirs.clone();
    let allow_reuse = config.storage.allow_ollama_blob_reuse;
    let entry_clone = entry.clone();

    // Offload multi-GB SHA-256 verification to blocking pool so UI/IPC stays responsive
    let verified_path = tokio::task::spawn_blocking(move || {
        DownloadManager::resolve_verified_model_path_in_dirs(
            &entry_clone,
            &models_dir,
            &ollama_dirs,
            allow_reuse,
        )
    })
    .await
    .map_err(|e| AppError::Internal(format!("Model verification task failed: {e}")))??
    .ok_or_else(|| {
        AppError::InvalidPath(format!(
            "Model '{model_id}' is not installed locally; call install_model first"
        ))
    })?;

    let effective_ngl = gpu_layers.or(match config.llm.gpu_layers {
        GpuLayersConfig::Auto => None,
        GpuLayersConfig::Count(n) => Some(n),
    });

    let status = state
        .supervisor
        .activate_model(
            ActivateModelRequest {
                model_id: &model_id,
                model_path: &verified_path,
                backend,
                requested_gpu_layers: effective_ngl,
                requested_ctx_size: ctx_size.or(Some(config.llm.ctx_size)),
                temperature: config.llm.temperature,
                runtime_catalog: &state.runtime_catalog,
                downloader: &state.downloader,
            },
            |ev| {
                let _ = app.emit(EVENT_RUNTIME_STATE, ev);
            },
        )
        .await?;

    // Persist activeModelId in config.json atomically
    {
        let mut cfg = state.config.lock().await;
        cfg.llm.active_model_id = model_id;
        if let Some(c) = ctx_size {
            cfg.llm.ctx_size = c;
        }
        let _ = write_config_atomic(&state.paths.config_path, &cfg);
    }

    Ok(status)
}

#[tauri::command]
async fn get_runtime_status(state: State<'_, AppState>) -> AppResult<RuntimeStatus> {
    Ok(state.supervisor.get_runtime_status().await)
}

#[tauri::command]
async fn unload_llm_now(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    state
        .supervisor
        .unload_llm_now(|ev| {
            let _ = app.emit(EVENT_RUNTIME_STATE, ev);
        })
        .await
}

#[tauri::command]
async fn open_auxiliary_reader_window(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    title: String,
) -> AppResult<String> {
    let browser_mode = {
        let cfg = state.config.lock().await;
        cfg.ui.external_browser_mode.clone()
    };
    windows::open_auxiliary_reader_window(&app, &url, &title, &browser_mode, &state.paths.cache_dir)
        .await
}

#[tauri::command]
async fn read_settings(state: State<'_, AppState>) -> AppResult<AppConfig> {
    Ok(state.config.lock().await.clone())
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: AppConfigPatch,
) -> AppResult<AppConfig> {
    let (updated, backend_changed, language_changed) = {
        let mut cfg = state.config.lock().await;
        let old_backend = cfg.llm.backend.clone();
        let old_language = cfg.ui.language.clone();
        let updated = validate_and_apply_patch(&cfg, patch, &state.paths.home_dir)?;
        write_config_atomic(&state.paths.config_path, &updated)?;
        state
            .supervisor
            .set_idle_unload_secs(updated.llm.idle_unload_secs);
        let backend_changed = updated.llm.backend != old_backend;
        let language_changed = updated.ui.language != old_language;
        *cfg = updated.clone();
        (updated, backend_changed, language_changed)
    };
    if language_changed {
        let guard = state.tray_handle.lock().await;
        if let Some(handle) = guard.as_ref() {
            handle.set_language(&updated.ui.language).await;
        }
    }
    // If user switched GPU backend (e.g. CUDA <-> Vulkan <-> CPU), unload old llama-server immediately
    if backend_changed {
        let _ = state
            .supervisor
            .unload_llm_now(|ev| {
                let _ = app.emit(EVENT_RUNTIME_STATE, ev);
            })
            .await;
    }
    Ok(updated)
}

fn init_tracing() {
    let env_filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(env_filter)
        .json()
        .with_writer(std::io::stderr)
        .try_init();
}

/// Entrypoint called by `src/main.rs` after Linux `WEBKIT_DISABLE_DMABUF_RENDERER=1` hardening.
pub fn run() {
    init_tracing();
    tray::ensure_linux_desktop_integration();

    let paths = match AppPaths::resolve() {
        Ok(p) => p,
        Err(e) => {
            tracing::error!(error = %e, "Failed to resolve XDG/AppData paths");
            return;
        }
    };

    let catalog = match CatalogPolicy::load_embedded_model_catalog() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "Embedded sovereign model catalog validation failed");
            return;
        }
    };

    let runtime_catalog = match CatalogPolicy::load_embedded_runtime_catalog() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "Embedded runtime catalog validation failed");
            return;
        }
    };

    let config = read_config(&paths.config_path).unwrap_or_default();
    windows::cleanup_stale_aux_browser_profiles(&paths.cache_dir, false);
    let downloader = match DownloadManager::new(DownloaderEndpoints::default()) {
        Ok(d) => d,
        Err(e) => {
            tracing::error!(error = %e, "Failed to initialize DownloadManager");
            return;
        }
    };

    let supervisor = Arc::new(RuntimeSupervisor::new(paths.clone(), catalog.clone(), &config));
    let core_port = Arc::new(AtomicU16::new(0));
    let tray_active = Arc::new(AtomicBool::new(false));

    let state = AppState {
        paths,
        config: Mutex::new(config.clone()),
        catalog,
        runtime_catalog,
        downloader,
        supervisor: Arc::clone(&supervisor),
        core_port: Arc::clone(&core_port),
        tray_active: Arc::clone(&tray_active),
        tray_handle: Mutex::new(None),
    };

    let builder = tauri::Builder::default()
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            probe_hardware,
            get_model_catalog,
            install_model,
            cancel_model_download,
            delete_model,
            activate_model,
            get_runtime_status,
            unload_llm_now,
            open_auxiliary_reader_window,
            read_settings,
            save_settings,
        ])
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let nav_port = Arc::clone(&core_port);
            let nav_handle = app_handle.clone();
            let new_win_handle = app_handle.clone();

            // Build privileged `"main"` window with strict navigation lock (AD-1) and real DeepEvil icon
            let mut main_window_builder = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title("DeepEvil")
            .inner_size(1280.0, 840.0)
            .min_inner_size(920.0, 620.0)
            .on_navigation(move |url| {
                let port = nav_port.load(Ordering::Acquire);
                if is_main_navigation_allowed(url, port) {
                    return true;
                }
                // Redirect external http(s) clicks cleanly to isolated auxiliary reader window
                if validate_auxiliary_url(url.as_str()).is_ok() {
                    let h = nav_handle.clone();
                    let target = url.to_string();
                    tauri::async_runtime::spawn(async move {
                        let state = h.state::<AppState>();
                        let mode = state.config.lock().await.ui.external_browser_mode.clone();
                        let cache_dir = state.paths.cache_dir.clone();
                        let _ = windows::open_auxiliary_reader_window(
                            &h, &target, "", &mode, &cache_dir,
                        )
                        .await;
                    });
                } else {
                    tracing::debug!(
                        scheme = url.scheme(),
                        host = ?url.host_str(),
                        "Blocked disallowed main-window navigation"
                    );
                }
                false
            })
            .on_new_window(move |url, _features| {
                if validate_auxiliary_url(url.as_str()).is_ok() {
                    let h = new_win_handle.clone();
                    let target = url.to_string();
                    tauri::async_runtime::spawn(async move {
                        let state = h.state::<AppState>();
                        let mode = state.config.lock().await.ui.external_browser_mode.clone();
                        let cache_dir = state.paths.cache_dir.clone();
                        let _ = windows::open_auxiliary_reader_window(
                            &h, &target, "", &mode, &cache_dir,
                        )
                        .await;
                    });
                }
                NewWindowResponse::Deny
            });
            if let Some(default_icon) = app.default_window_icon() {
                main_window_builder = main_window_builder.icon(default_icon.clone().to_owned())?;
            }
            let main_window = main_window_builder.build()?;

            // Minimize to tray on close when tray is active and minimizeToTray=true
            let close_handle = app_handle.clone();
            let close_tray_flag = Arc::clone(&tray_active);
            main_window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if close_tray_flag.load(Ordering::Relaxed) {
                        let should_hide = close_handle
                            .state::<AppState>()
                            .config
                            .try_lock()
                            .map(|c| c.ui.minimize_to_tray)
                            .unwrap_or(false);
                        if should_hide {
                            api.prevent_close();
                            if let Some(win) = close_handle.get_webview_window(MAIN_WINDOW_LABEL) {
                                let _ = win.hide();
                            }
                        }
                    }
                }
            });

            // Start Core Worker + Egress Proxy, register exact-origin main capability, and navigate via nonce
            let boot_handle = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let state = boot_handle.state::<AppState>();
                let cfg = state.config.lock().await.clone();

                let Some(app_root) = resolve_app_root() else {
                    let _ = boot_handle.emit(
                        EVENT_RUNTIME_STATE,
                        RuntimeStateEvent {
                            component: "core-worker".into(),
                            state: "error".into(),
                            message: "Unable to locate bin/deepevil-server.js".into(),
                            code: Some("ERR_CORE_WORKER_UNAVAILABLE".into()),
                            gpu_layers: None,
                        },
                    );
                    return;
                };

                match state.supervisor.start_core_services(&app_root, &cfg).await {
                    Ok(port) => {
                        state.core_port.store(port, Ordering::Release);

                        // AD-1: Dynamically bind IPC capability ONLY to window `"main"` and the
                        // EXACT ephemeral loopback origin `http://127.0.0.1:<CorePort>/*` (no wildcard!)
                        let exact_cap = build_main_core_loopback_capability(port);
                        if let Err(err) = boot_handle.add_capability(exact_cap) {
                            tracing::error!(error = %err, "Failed to register exact CorePort capability");
                        }

                        let bootstrap_str = format!(
                            "http://127.0.0.1:{port}/_auth/bootstrap?nonce={}",
                            state.supervisor.secrets.bootstrap_nonce
                        );
                        if let (Ok(bootstrap_url), Some(win)) = (
                            Url::parse(&bootstrap_str),
                            boot_handle.get_webview_window(MAIN_WINDOW_LABEL),
                        ) {
                            let _ = win.navigate(bootstrap_url);
                        }

                        let _ = boot_handle.emit(
                            EVENT_RUNTIME_STATE,
                            RuntimeStateEvent {
                                component: "core-worker".into(),
                                state: "running".into(),
                                message: format!("DeepEvil Core Worker online on 127.0.0.1:{port}"),
                                code: None,
                                gpu_layers: None,
                            },
                        );
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "Core Worker startup failed");
                        let _ = boot_handle.emit(
                            EVENT_RUNTIME_STATE,
                            RuntimeStateEvent {
                                component: "core-worker".into(),
                                state: "error".into(),
                                message: err.to_string(),
                                code: Some(err.code().to_string()),
                                gpu_layers: None,
                            },
                        );
                    }
                }
            });

            // Background idle auto-unload monitor (AD-3)
            let idle_handle = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_secs(5));
                loop {
                    ticker.tick().await;
                    let state = idle_handle.state::<AppState>();
                    let h = idle_handle.clone();
                    state
                        .supervisor
                        .check_idle_and_unload_if_expired(|ev| {
                            let _ = h.emit(EVENT_RUNTIME_STATE, ev);
                        })
                        .await;
                }
            });

            // Pure-Rust Linux ksni tray with embedded ARGB32 icon and graceful fallback (AD-1)
            let tray_icon_rgba = app.default_window_icon().map(|img| TrayIconRgba {
                width: img.width(),
                height: img.height(),
                rgba: img.rgba().to_vec(),
            });
            let tray_handle_app = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let initial_ui_lang = {
                    let state = tray_handle_app.state::<AppState>();
                    let cfg = state.config.lock().await;
                    cfg.ui.language.clone()
                };
                let (tx, mut rx) = mpsc::unbounded_channel::<TrayAction>();
                if let Some(handle) =
                    tray::spawn_tray(tx, tray_icon_rgba, &initial_ui_lang).await
                {
                    let state = tray_handle_app.state::<AppState>();
                    state.tray_active.store(true, Ordering::Relaxed);
                    {
                        let mut guard = state.tray_handle.lock().await;
                        *guard = Some(handle);
                    }

                    while let Some(action) = rx.recv().await {
                        match action {
                            TrayAction::ToggleMainWindow => {
                                if let Some(win) =
                                    tray_handle_app.get_webview_window(MAIN_WINDOW_LABEL)
                                {
                                    let visible = win.is_visible().unwrap_or(true);
                                    if visible {
                                        let _ = win.hide();
                                    } else {
                                        let _ = win.show();
                                        let _ = win.set_focus();
                                    }
                                }
                            }
                            TrayAction::UnloadLlm => {
                                let state = tray_handle_app.state::<AppState>();
                                let h = tray_handle_app.clone();
                                let _ = state
                                    .supervisor
                                    .unload_llm_now(|ev| {
                                        let _ = h.emit(EVENT_RUNTIME_STATE, ev);
                                    })
                                    .await;
                            }
                            TrayAction::Quit => {
                                let state = tray_handle_app.state::<AppState>();
                                state.supervisor.shutdown_all().await;
                                tray_handle_app.exit(0);
                                break;
                            }
                        }
                    }
                }
            });

            Ok(())
        });

    let app = match builder.build(tauri::generate_context!()) {
        Ok(a) => a,
        Err(e) => {
            tracing::error!(error = %e, "Failed to build Tauri application");
            return;
        }
    };

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            windows::cleanup_stale_aux_browser_profiles(&state.paths.cache_dir, true);
            tauri::async_runtime::block_on(async {
                if let Some(handle) = state.tray_handle.lock().await.take() {
                    handle.shutdown().await;
                }
                state.supervisor.shutdown_all().await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;

    #[test]
    fn main_core_loopback_capability_grants_exact_port_and_all_app_ipc_commands() {
        let cap = match build_main_core_loopback_capability(41234).build() {
            CapabilityFile::Capability(c) => c,
            _ => panic!("expected single Capability variant"),
        };

        assert_eq!(cap.identifier, "main-core-loopback");
        assert!(!cap.local);
        assert_eq!(cap.windows, vec!["main".to_string()]);
        let remote_urls = cap
            .remote
            .as_ref()
            .map(|r| r.urls.clone())
            .unwrap_or_default();
        assert_eq!(remote_urls, vec!["http://127.0.0.1:41234/*".to_string()]);

        let perms: Vec<&str> = cap
            .permissions
            .iter()
            .map(|p| p.identifier().get())
            .collect();

        for required in [
            "core:default",
            "core:event:default",
            "core:window:default",
        ]
        .into_iter()
        .chain(APP_IPC_PERMISSIONS.iter().copied())
        {
            assert!(
                perms.contains(&required),
                "missing permission '{required}' in main-core-loopback capability: {perms:?}"
            );
        }
        assert!(
            !remote_urls.iter().any(|u| u.contains("127.0.0.1:*")),
            "wildcard loopback port must never appear in capability"
        );
    }
}
