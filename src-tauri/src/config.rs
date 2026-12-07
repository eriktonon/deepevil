use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};

use directories::BaseDirs;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{AppError, AppResult};

pub const CONFIG_SCHEMA_NAME: &str = "deepevil-config-v2";
pub const CONFIG_SCHEMA_VERSION: u32 = 2;

/// Represents `"auto"` or an explicit integer `-ngl` layer count in `config.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum GpuLayersConfig {
    #[default]
    Auto,
    Count(i32),
}

impl Serialize for GpuLayersConfig {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Auto => serializer.serialize_str("auto"),
            Self::Count(n) => serializer.serialize_i32(*n),
        }
    }
}

impl<'de> Deserialize<'de> for GpuLayersConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = serde_json::Value::deserialize(deserializer)?;
        match value {
            serde_json::Value::String(s) if s.trim().eq_ignore_ascii_case("auto") => Ok(Self::Auto),
            serde_json::Value::Number(n) => {
                let Some(v) = n.as_i64() else {
                    return Err(serde::de::Error::custom("gpuLayers must be an integer or \"auto\""));
                };
                if !(0..=1024).contains(&v) {
                    return Err(serde::de::Error::custom("gpuLayers must be in 0..=1024"));
                }
                Ok(Self::Count(v as i32))
            }
            _ => Err(serde::de::Error::custom(
                "gpuLayers must be \"auto\" or an integer in 0..=1024",
            )),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfig {
    pub provider: String,
    pub active_model_id: String,
    pub backend: String,
    pub gpu_layers: GpuLayersConfig,
    pub ctx_size: u32,
    pub temperature: f32,
    pub flash_attn: bool,
    pub kv_cache_type: String,
    pub idle_unload_secs: u64,
    pub ollama_base_url: String,
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            provider: "llama-server".to_string(),
            active_model_id: "eriktonon/deepseek-v4.1-flash-1017:9b".to_string(),
            backend: "auto".to_string(),
            gpu_layers: GpuLayersConfig::Auto,
            ctx_size: 16384,
            temperature: 0.10,
            flash_attn: true,
            kv_cache_type: "q8_0".to_string(),
            idle_unload_secs: 300,
            ollama_base_url: "http://127.0.0.1:11434".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageConfig {
    pub models_dir: Option<String>,
    pub allow_ollama_blob_reuse: bool,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            models_dir: None,
            allow_ollama_blob_reuse: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionConfig {
    pub lightpanda_enabled: bool,
    pub lightpanda_max_concurrency: u32,
    pub lightpanda_timeout_ms: u64,
}

impl Default for ExtractionConfig {
    fn default() -> Self {
        Self {
            lightpanda_enabled: true,
            lightpanda_max_concurrency: 2,
            lightpanda_timeout_ms: 8000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConfig {
    pub fts5_enabled: bool,
    pub qdrant_enabled: bool,
    pub qdrant_url: String,
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            fts5_enabled: true,
            qdrant_enabled: false,
            qdrant_url: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UiConfig {
    #[serde(default = "detect_system_ui_language")]
    pub language: String,
    #[serde(default = "default_ui_focus")]
    pub default_focus: String,
    #[serde(default = "default_ui_scope")]
    pub default_scope: String,
    #[serde(default = "default_minimize_to_tray")]
    pub minimize_to_tray: bool,
    #[serde(default = "default_external_browser_mode")]
    pub external_browser_mode: String,
}

fn default_ui_focus() -> String {
    "web".to_string()
}

fn default_ui_scope() -> String {
    "global".to_string()
}

fn default_minimize_to_tray() -> bool {
    true
}

pub fn default_external_browser_mode() -> String {
    "app_window".to_string()
}

/// Canonicalizes `ui.externalBrowserMode` into one of `"app_window"`, `"system"`, or `"builtin"`.
pub fn normalize_external_browser_mode(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "app_window" | "app-window" | "app" => Some("app_window"),
        "system" | "default" => Some("system"),
        "builtin" | "webview" => Some("builtin"),
        _ => None,
    }
}

/// Canonicalizes a UI/synthesis locale code into one of the 9 supported DeepEvil locales.
pub fn normalize_ui_language(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    let clean = trimmed
        .split('.')
        .next()
        .unwrap_or("")
        .split('@')
        .next()
        .unwrap_or("")
        .replace('_', "-")
        .to_ascii_lowercase();

    if clean == "en" || clean.starts_with("en-") {
        Some("en")
    } else if clean == "pt" || clean.starts_with("pt-") {
        Some("pt-BR")
    } else if clean == "es" || clean.starts_with("es-") {
        Some("es")
    } else if clean == "fr" || clean.starts_with("fr-") {
        Some("fr")
    } else if clean == "de" || clean.starts_with("de-") {
        Some("de")
    } else if clean == "ja" || clean.starts_with("ja-") {
        Some("ja")
    } else if clean == "ko" || clean.starts_with("ko-") {
        Some("ko")
    } else if clean == "zh" || clean.starts_with("zh-") {
        Some("zh")
    } else if clean == "ru" || clean.starts_with("ru-") {
        Some("ru")
    } else {
        None
    }
}

/// Detects the initial UI language from `DEEPEVIL_UI_LANG` or POSIX locale environment variables,
/// falling back to `"en"` (and always deterministic `"en"` during `cargo test`).
pub fn detect_system_ui_language() -> String {
    if let Ok(explicit) = std::env::var("DEEPEVIL_UI_LANG") {
        if let Some(code) = normalize_ui_language(&explicit) {
            return code.to_string();
        }
    }
    if cfg!(test) {
        return "en".to_string();
    }
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            if let Some(code) = normalize_ui_language(&val) {
                return code.to_string();
            }
        }
    }
    "en".to_string()
}

impl Default for UiConfig {
    fn default() -> Self {
        Self {
            language: detect_system_ui_language(),
            default_focus: default_ui_focus(),
            default_scope: default_ui_scope(),
            minimize_to_tray: default_minimize_to_tray(),
            external_browser_mode: default_external_browser_mode(),
        }
    }
}

/// Canonical v2 configuration schema (`$XDG_CONFIG_HOME/deepevil/config.json`, mode `0600`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(rename = "$schema", default = "default_schema_name")]
    pub schema: String,
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default)]
    pub llm: LlmConfig,
    #[serde(default)]
    pub storage: StorageConfig,
    #[serde(default)]
    pub extraction: ExtractionConfig,
    #[serde(default)]
    pub memory: MemoryConfig,
    #[serde(default)]
    pub ui: UiConfig,
}

fn default_schema_name() -> String {
    CONFIG_SCHEMA_NAME.to_string()
}

fn default_schema_version() -> u32 {
    CONFIG_SCHEMA_VERSION
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            schema: CONFIG_SCHEMA_NAME.to_string(),
            schema_version: CONFIG_SCHEMA_VERSION,
            onboarding_completed: false,
            llm: LlmConfig::default(),
            storage: StorageConfig::default(),
            extraction: ExtractionConfig::default(),
            memory: MemoryConfig::default(),
            ui: UiConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfigPatch {
    pub provider: Option<String>,
    pub active_model_id: Option<String>,
    pub backend: Option<String>,
    pub gpu_layers: Option<GpuLayersConfig>,
    pub ctx_size: Option<u32>,
    pub temperature: Option<f32>,
    pub flash_attn: Option<bool>,
    pub kv_cache_type: Option<String>,
    pub idle_unload_secs: Option<u64>,
    pub ollama_base_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageConfigPatch {
    /// `Some(None)` resets `modelsDir` to default XDG models dir; `Some(Some(p))` sets validated path.
    pub models_dir: Option<Option<String>>,
    pub allow_ollama_blob_reuse: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionConfigPatch {
    pub lightpanda_enabled: Option<bool>,
    pub lightpanda_max_concurrency: Option<u32>,
    pub lightpanda_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConfigPatch {
    pub fts5_enabled: Option<bool>,
    pub qdrant_enabled: Option<bool>,
    pub qdrant_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiConfigPatch {
    pub language: Option<String>,
    pub default_focus: Option<String>,
    pub default_scope: Option<String>,
    pub minimize_to_tray: Option<bool>,
    pub external_browser_mode: Option<String>,
}

/// Partial update payload accepted by the `save_settings` Tauri IPC command.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfigPatch {
    pub onboarding_completed: Option<bool>,
    pub llm: Option<LlmConfigPatch>,
    pub storage: Option<StorageConfigPatch>,
    pub extraction: Option<ExtractionConfigPatch>,
    pub memory: Option<MemoryConfigPatch>,
    pub ui: Option<UiConfigPatch>,
}

/// Resolved user-writable XDG/AppData storage paths (never inside read-only install tree).
#[derive(Debug, Clone)]
pub struct AppPaths {
    pub home_dir: PathBuf,
    pub config_dir: PathBuf,
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub models_dir: PathBuf,
    pub bin_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub config_path: PathBuf,
    pub ollama_blobs_dir: PathBuf,
    pub ollama_blobs_dirs: Vec<PathBuf>,
}

/// Resolves ordered, deduplicated Ollama blob directories (`$OLLAMA_MODELS/blobs`, user `~/.ollama/models/blobs`,
/// and Linux systemd directories such as `/var/lib/ollama/blobs` and `/usr/share/ollama/.ollama/models/blobs`).
pub fn resolve_ollama_blobs_dirs(home_dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !dirs.iter().any(|existing| existing == &p) {
            dirs.push(p);
        }
    };

    if let Some(env_models) = env_path_override("OLLAMA_MODELS") {
        push_unique(env_models.join("blobs"));
    }
    push_unique(home_dir.join(".ollama/models/blobs"));

    #[cfg(target_os = "linux")]
    {
        push_unique(PathBuf::from("/var/lib/ollama/blobs"));
        push_unique(PathBuf::from("/usr/share/ollama/.ollama/models/blobs"));
    }

    dirs
}

impl AppPaths {
    pub fn resolve() -> AppResult<Self> {
        let base_dirs = BaseDirs::new().ok_or_else(|| {
            AppError::InvalidPath("Unable to resolve OS home/XDG base directories".into())
        })?;
        let home_dir = base_dirs.home_dir().to_path_buf();

        let (default_config, default_data, default_cache) =
            resolve_platform_defaults(&base_dirs, &home_dir);

        let config_dir = env_path_override("DEEPEVIL_CONFIG_DIR").unwrap_or(default_config);
        let data_dir = env_path_override("DEEPEVIL_DATA_DIR").unwrap_or(default_data);
        let cache_dir = env_path_override("DEEPEVIL_CACHE_DIR").unwrap_or(default_cache);
        let models_dir =
            env_path_override("DEEPEVIL_MODELS_DIR").unwrap_or_else(|| data_dir.join("models"));
        let bin_dir = data_dir.join("bin");
        let logs_dir = data_dir.join("logs");
        let config_path = config_dir.join("config.json");

        let ollama_blobs_dirs = resolve_ollama_blobs_dirs(&home_dir);
        let ollama_blobs_dir = ollama_blobs_dirs
            .iter()
            .find(|dir| dir.is_dir() && fs::read_dir(dir).ok().and_then(|mut it| it.next()).is_some())
            .cloned()
            .unwrap_or_else(|| ollama_blobs_dirs[0].clone());

        Ok(Self {
            home_dir,
            config_dir,
            data_dir,
            cache_dir,
            models_dir,
            bin_dir,
            logs_dir,
            config_path,
            ollama_blobs_dir,
            ollama_blobs_dirs,
        })
    }

    pub fn effective_models_dir(&self, config: &AppConfig) -> PathBuf {
        if let Some(ref custom) = config.storage.models_dir {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        self.models_dir.clone()
    }
}

fn env_path_override(var: &str) -> Option<PathBuf> {
    std::env::var_os(var).and_then(|v| {
        let s = v.to_string_lossy().trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(PathBuf::from(s))
        }
    })
}

#[cfg(target_os = "macos")]
fn resolve_platform_defaults(
    base_dirs: &BaseDirs,
    home_dir: &Path,
) -> (PathBuf, PathBuf, PathBuf) {
    let app_support = base_dirs.data_dir().join("DeepEvil");
    let cache = home_dir.join("Library/Caches/DeepEvil");
    (app_support.clone(), app_support, cache)
}

#[cfg(target_os = "windows")]
fn resolve_platform_defaults(
    base_dirs: &BaseDirs,
    _home_dir: &Path,
) -> (PathBuf, PathBuf, PathBuf) {
    let config = base_dirs.config_dir().join("DeepEvil");
    let data = base_dirs.data_local_dir().join("DeepEvil");
    let cache = data.join("cache");
    (config, data, cache)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn resolve_platform_defaults(
    base_dirs: &BaseDirs,
    _home_dir: &Path,
) -> (PathBuf, PathBuf, PathBuf) {
    let config = base_dirs.config_dir().join("deepevil");
    let data = base_dirs.data_dir().join("deepevil");
    let cache = base_dirs.cache_dir().join("deepevil");
    (config, data, cache)
}

/// Ensures a directory exists with private mode `0700` (on Unix) and is NOT a symlink.
pub fn ensure_private_dir(dir: &Path) -> AppResult<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AppError::PathSymlinkRejected(format!(
                    "Private directory cannot be a symlink: {}",
                    dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(AppError::InvalidPath(format!(
                    "Path exists and is not a directory: {}",
                    dir.display()
                )));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(dir)?;
            }
        }
        Err(e) => return Err(AppError::Io(e)),
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::symlink_metadata(dir)?;
        if meta.file_type().is_symlink() {
            return Err(AppError::PathSymlinkRejected(format!(
                "Private directory became a symlink: {}",
                dir.display()
            )));
        }
        // SAFETY: `libc::geteuid` is an always-safe thread-safe POSIX syscall wrapper.
        let current_uid = unsafe { libc::geteuid() };
        if meta.uid() == current_uid && (meta.mode() & 0o777) != 0o700 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
    }

    Ok(())
}

/// Writes `config.json` atomically without a `0644` race window (AD-7):
/// creates a unique temporary file with `O_CREAT | O_EXCL | O_NOFOLLOW` and mode `0600` at open(),
/// calls `sync_all()`, verifies target is not a symlink, renames atomically, and fsyncs parent dir.
pub fn write_config_atomic(config_path: &Path, config: &AppConfig) -> AppResult<()> {
    let parent = config_path.parent().ok_or_else(|| {
        AppError::InvalidPath(format!(
            "Config path has no parent directory: {}",
            config_path.display()
        ))
    })?;
    ensure_private_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(config_path) {
        if meta.file_type().is_symlink() {
            return Err(AppError::PathSymlinkRejected(format!(
                "Config file cannot be a symlink: {}",
                config_path.display()
            )));
        }
    }

    let mut rand_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let tmp_name = format!(
        ".config-{}-{}.json.tmp",
        std::process::id(),
        hex::encode(rand_bytes)
    );
    let tmp_path = parent.join(tmp_name);

    let mut payload = serde_json::to_string_pretty(config)?;
    payload.push('\n');

    let write_res = (|| -> AppResult<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }

        let mut file = opts.open(&tmp_path)?;
        file.write_all(payload.as_bytes())?;
        file.sync_all()?;
        drop(file);

        if let Ok(meta) = fs::symlink_metadata(config_path) {
            if meta.file_type().is_symlink() {
                return Err(AppError::PathSymlinkRejected(format!(
                    "Config file became a symlink before rename: {}",
                    config_path.display()
                )));
            }
        }

        fs::rename(&tmp_path, config_path)?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if let Ok(meta) = fs::symlink_metadata(config_path) {
                // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
                let uid = unsafe { libc::geteuid() };
                if meta.is_file()
                    && !meta.file_type().is_symlink()
                    && meta.uid() == uid
                    && (meta.mode() & 0o777) != 0o600
                {
                    let _ = fs::set_permissions(config_path, fs::Permissions::from_mode(0o600));
                }
            }
            // Best-effort parent directory fsync for crash durability.
            if let Ok(dir_file) = fs::File::open(parent) {
                let _ = dir_file.sync_all();
            }
        }

        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }

    write_res
}

/// Reads `config.json` safely (rejecting symlinks), returning defaults when absent.
pub fn read_config(config_path: &Path) -> AppResult<AppConfig> {
    match fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AppError::PathSymlinkRejected(format!(
                    "Config file cannot be a symlink: {}",
                    config_path.display()
                )));
            }
            if !meta.is_file() {
                return Ok(AppConfig::default());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(AppConfig::default()),
        Err(e) => return Err(AppError::Io(e)),
    }

    let raw = fs::read_to_string(config_path)?;
    let parsed: AppConfig = serde_json::from_str(&raw).unwrap_or_default();
    Ok(parsed)
}

/// Validates `ollamaBaseUrl`: strictly `http://127.0.0.1:<port>` or `http://localhost:<port>`.
pub fn validate_ollama_base_url(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::InvalidConfig(
            "ollamaBaseUrl must be a valid http://127.0.0.1:<port> or http://localhost:<port> URL"
                .into(),
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|_| {
        AppError::InvalidConfig(format!("Malformed ollamaBaseUrl: {trimmed}"))
    })?;

    if parsed.scheme() != "http" {
        return Err(AppError::InvalidConfig(
            "ollamaBaseUrl must use http:// loopback scheme".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::InvalidConfig(
            "ollamaBaseUrl cannot contain embedded credentials".into(),
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(AppError::InvalidConfig(
            "ollamaBaseUrl cannot contain query parameters or fragments".into(),
        ));
    }
    if parsed.path() != "" && parsed.path() != "/" {
        return Err(AppError::InvalidConfig(
            "ollamaBaseUrl must not contain a URL path".into(),
        ));
    }

    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if host != "127.0.0.1" && host != "localhost" {
        return Err(AppError::InvalidConfig(format!(
            "ollamaBaseUrl host '{host}' is forbidden; only 127.0.0.1 or localhost is permitted"
        )));
    }

    let Some(port) = parsed.port() else {
        return Err(AppError::InvalidConfig(
            "ollamaBaseUrl must explicitly specify a valid TCP port (1..=65535)".into(),
        ));
    };

    Ok(format!("http://{host}:{port}"))
}

fn ipv6_tail_to_ipv4(w6: u16, w7: u16) -> Ipv4Addr {
    Ipv4Addr::new(
        (w6 >> 8) as u8,
        (w6 & 0xff) as u8,
        (w7 >> 8) as u8,
        (w7 & 0xff) as u8,
    )
}

fn is_cloud_imds_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            // 169.254.0.0/16 (Link-Local / AWS, GCP, Azure, OCI IMDS 169.254.169.254)
            // and 100.100.100.200 (Alibaba Cloud IMDS)
            (a == 169 && b == 254) || v4 == Ipv4Addr::new(100, 100, 100, 200)
        }
        IpAddr::V6(v6) => {
            let w = v6.segments();
            // AWS IPv6 IMDS fd00:ec2::254
            if v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254) {
                return true;
            }
            // Link-local fe80::/10
            if (w[0] & 0xffc0) == 0xfe80 {
                return true;
            }
            // IPv4-mapped ::ffff:0:0/96
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_cloud_imds_ip(IpAddr::V4(mapped));
            }
            // IPv4-translated ::ffff:0:0:0/96 (e.g. ::ffff:0:169.254.169.254)
            if w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0xffff && w[5] == 0 {
                return is_cloud_imds_ip(IpAddr::V4(ipv6_tail_to_ipv4(w[6], w[7])));
            }
            // Deprecated IPv4-compatible ::/96 (e.g. ::169.254.169.254)
            if w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0 {
                return is_cloud_imds_ip(IpAddr::V4(ipv6_tail_to_ipv4(w[6], w[7])));
            }
            // NAT64 well-known 64:ff9b::/96 (e.g. 64:ff9b::169.254.169.254)
            if w[0] == 0x0064 && w[1] == 0xff9b && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0
            {
                return is_cloud_imds_ip(IpAddr::V4(ipv6_tail_to_ipv4(w[6], w[7])));
            }
            // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
            if w[0] == 0x0064 && w[1] == 0xff9b && w[2] == 0x0001 {
                return is_cloud_imds_ip(IpAddr::V4(ipv6_tail_to_ipv4(w[6], w[7])));
            }
            // 6to4 2002::/16 (embedded IPv4 in w[1], w[2])
            if w[0] == 0x2002 {
                return is_cloud_imds_ip(IpAddr::V4(ipv6_tail_to_ipv4(w[1], w[2])));
            }
            false
        }
    }
}

/// Validates `qdrantUrl`: empty string (disabled) OR valid `http(s)://` without credentials,
/// strictly blocking cloud metadata endpoints (IMDS `169.254.169.254`, `metadata.google.internal`, etc.).
pub fn validate_qdrant_url(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::InvalidConfig(
            "qdrantUrl contains control characters".into(),
        ));
    }

    let parsed = Url::parse(trimmed)
        .map_err(|_| AppError::InvalidConfig(format!("Malformed qdrantUrl: {trimmed}")))?;

    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(AppError::InvalidConfig(
            "qdrantUrl must use http:// or https://".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::InvalidConfig(
            "qdrantUrl cannot contain embedded credentials".into(),
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(AppError::InvalidConfig(
            "qdrantUrl cannot contain query or fragment components".into(),
        ));
    }

    let host_raw = parsed
        .host_str()
        .ok_or_else(|| AppError::InvalidConfig("qdrantUrl missing host".into()))?;
    let host_clean = host_raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    const FORBIDDEN_IMDS_HOSTS: &[&str] = &[
        "metadata.google.internal",
        "metadata.azure.internal",
        "metadata",
        "instance-data",
        "169.254.169.254",
    ];
    if FORBIDDEN_IMDS_HOSTS.contains(&host_clean.as_str()) {
        return Err(AppError::SsrfBlocked(format!(
            "qdrantUrl targets blocked cloud metadata host: {host_clean}"
        )));
    }

    if let Ok(ip) = host_clean.parse::<IpAddr>() {
        if is_cloud_imds_ip(ip) {
            return Err(AppError::SsrfBlocked(format!(
                "qdrantUrl targets blocked IMDS/link-local IP: {ip}"
            )));
        }
    }

    Ok(parsed.to_string().trim_end_matches('/').to_string())
}

const FORBIDDEN_SYSTEM_PREFIXES: &[&str] = &[
    "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/proc", "/sys", "/dev", "/root",
    "/var", "/opt",
];

const FORBIDDEN_HOME_REL_PREFIXES: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".config/autostart",
    ".config/systemd",
    ".local/share/applications",
    ".aws",
    ".kube",
    ".pki",
    ".bashrc",
    ".zshrc",
    ".profile",
    ".bash_profile",
];

/// Validates `storage.modelsDir` (AD-7):
/// - Must be an absolute path without `..` or control chars
/// - Rejects symlinks anywhere along the path
/// - Canonical path must reside strictly under canonical `$HOME`
/// - Rejects system directories (`/etc`, `/usr`, `/bin`, ...) and sensitive home paths
///   (`.ssh`, `.gnupg`, `.config/autostart`, ...)
/// - Must be owned by current uid on Unix
pub fn validate_models_dir(raw_path: &str, home_dir: &Path) -> AppResult<String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::InvalidPath(
            "modelsDir cannot be empty or contain control characters".into(),
        ));
    }

    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(AppError::InvalidPath(format!(
            "modelsDir must be an absolute path: {trimmed}"
        )));
    }

    // Reject parent traversal (`..`) explicitly before resolving
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(AppError::InvalidPath(format!(
                "modelsDir must not contain parent traversal ('..'): {trimmed}"
            )));
        }
    }

    // Reject well-known system prefixes immediately
    for forbidden in FORBIDDEN_SYSTEM_PREFIXES {
        let fpath = Path::new(forbidden);
        if path == fpath || path.starts_with(fpath) {
            return Err(AppError::InvalidPath(format!(
                "modelsDir cannot target system directory: {trimmed}"
            )));
        }
    }

    // Reject symlinks anywhere along the existing prefix of `path`
    let mut prefix = PathBuf::new();
    let mut existing_deepest: Option<PathBuf> = None;
    let mut trailing_components: Vec<std::ffi::OsString> = Vec::new();
    let mut missing_seen = false;

    for comp in path.components() {
        prefix.push(comp.as_os_str());
        if missing_seen {
            trailing_components.push(comp.as_os_str().to_os_string());
            continue;
        }
        match fs::symlink_metadata(&prefix) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(AppError::PathSymlinkRejected(format!(
                        "modelsDir path contains a symbolic link: {}",
                        prefix.display()
                    )));
                }
                existing_deepest = Some(prefix.clone());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing_seen = true;
                trailing_components.push(comp.as_os_str().to_os_string());
            }
            Err(e) => return Err(AppError::Io(e)),
        }
    }

    let canonical_home = fs::canonicalize(home_dir).map_err(|e| {
        AppError::InvalidPath(format!(
            "Failed to canonicalize home directory {}: {e}",
            home_dir.display()
        ))
    })?;

    let deepest = existing_deepest.ok_or_else(|| {
        AppError::InvalidPath(format!("modelsDir has no existing ancestor: {trimmed}"))
    })?;

    // Check ownership of deepest existing path (and target if it exists) on Unix
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(&deepest)?;
        // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
        let current_uid = unsafe { libc::geteuid() };
        if meta.uid() != current_uid {
            return Err(AppError::InvalidPath(format!(
                "modelsDir ancestor '{}' is not owned by current user (uid={current_uid})",
                deepest.display()
            )));
        }
        if trailing_components.is_empty() && !meta.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "modelsDir exists and is not a directory: {}",
                deepest.display()
            )));
        }
    }

    let mut canonical_target = fs::canonicalize(&deepest)?;
    for seg in trailing_components {
        canonical_target.push(seg);
    }

    if !canonical_target.starts_with(&canonical_home) || canonical_target == canonical_home {
        return Err(AppError::InvalidPath(format!(
            "modelsDir must be a dedicated subdirectory strictly under $HOME ({})",
            canonical_home.display()
        )));
    }

    let rel = canonical_target
        .strip_prefix(&canonical_home)
        .map_err(|_| AppError::InvalidPath("modelsDir outside $HOME".into()))?;

    for forbidden_rel in FORBIDDEN_HOME_REL_PREFIXES {
        let forbidden_path = Path::new(forbidden_rel);
        if rel == forbidden_path || rel.starts_with(forbidden_path) {
            return Err(AppError::InvalidPath(format!(
                "modelsDir targets forbidden sensitive directory: ~/{forbidden_rel}"
            )));
        }
    }

    Ok(canonical_target.to_string_lossy().to_string())
}

/// Validates and applies an `AppConfigPatch` to the current `AppConfig` cleanly.
pub fn validate_and_apply_patch(
    current: &AppConfig,
    patch: AppConfigPatch,
    home_dir: &Path,
) -> AppResult<AppConfig> {
    let mut next = current.clone();
    next.schema = CONFIG_SCHEMA_NAME.to_string();
    next.schema_version = CONFIG_SCHEMA_VERSION;

    if let Some(done) = patch.onboarding_completed {
        next.onboarding_completed = done;
    }

    if let Some(llm) = patch.llm {
        if let Some(provider) = llm.provider {
            let clean = provider.trim().to_ascii_lowercase();
            if !matches!(
                clean.as_str(),
                "llama-server" | "ollama" | "openai" | "anthropic"
            ) {
                return Err(AppError::InvalidConfig(format!(
                    "Unsupported LLM provider: {clean}"
                )));
            }
            next.llm.provider = clean;
        }
        if let Some(model_id) = llm.active_model_id {
            let clean = model_id.trim().to_string();
            if clean.is_empty() || clean.len() > 160 || clean.chars().any(|c| c.is_control()) {
                return Err(AppError::InvalidConfig("Invalid activeModelId".into()));
            }
            next.llm.active_model_id = clean;
        }
        // BAIXA-02: Always revalidate activeModelId against sovereign eriktonon/* policy
        // whenever provider is (or switches to) llama-server, even if activeModelId was omitted.
        if next.llm.provider == "llama-server" {
            crate::catalog::CatalogPolicy::validate_model_id(&next.llm.active_model_id)?;
        }
        if let Some(backend) = llm.backend {
            let clean = backend.trim().to_ascii_lowercase();
            if !matches!(clean.as_str(), "auto" | "cuda" | "vulkan" | "metal" | "cpu") {
                return Err(AppError::InvalidConfig(format!(
                    "Unsupported LLM backend: {clean}"
                )));
            }
            next.llm.backend = clean;
        }
        if let Some(gpu_layers) = llm.gpu_layers {
            next.llm.gpu_layers = gpu_layers;
        }
        if let Some(ctx_size) = llm.ctx_size {
            if !(1024..=131_072).contains(&ctx_size) {
                return Err(AppError::InvalidConfig(
                    "ctxSize must be within 1024..=131072".into(),
                ));
            }
            next.llm.ctx_size = ctx_size;
        }
        if let Some(temp) = llm.temperature {
            if !temp.is_finite() || !(0.0..=2.0).contains(&temp) {
                return Err(AppError::InvalidConfig(
                    "temperature must be finite and within 0.0..=2.0".into(),
                ));
            }
            next.llm.temperature = temp;
        }
        if let Some(flash_attn) = llm.flash_attn {
            next.llm.flash_attn = flash_attn;
        }
        if let Some(kv) = llm.kv_cache_type {
            let clean = kv.trim().to_ascii_lowercase();
            if !matches!(clean.as_str(), "f16" | "q8_0" | "q4_0") {
                return Err(AppError::InvalidConfig(format!(
                    "Unsupported kvCacheType: {clean}"
                )));
            }
            next.llm.kv_cache_type = clean;
        }
        if let Some(idle) = llm.idle_unload_secs {
            if idle > 86_400 {
                return Err(AppError::InvalidConfig(
                    "idleUnloadSecs must be <= 86400".into(),
                ));
            }
            next.llm.idle_unload_secs = idle;
        }
        if let Some(ollama_url) = llm.ollama_base_url {
            next.llm.ollama_base_url = validate_ollama_base_url(&ollama_url)?;
        }
    }

    if let Some(storage) = patch.storage {
        if let Some(models_dir_opt) = storage.models_dir {
            next.storage.models_dir = match models_dir_opt {
                None => None,
                Some(ref raw) if raw.trim().is_empty() => None,
                Some(raw) => Some(validate_models_dir(&raw, home_dir)?),
            };
        }
        if let Some(reuse) = storage.allow_ollama_blob_reuse {
            next.storage.allow_ollama_blob_reuse = reuse;
        }
    }

    if let Some(extraction) = patch.extraction {
        if let Some(enabled) = extraction.lightpanda_enabled {
            next.extraction.lightpanda_enabled = enabled;
        }
        if let Some(conc) = extraction.lightpanda_max_concurrency {
            if !(1..=4).contains(&conc) {
                return Err(AppError::InvalidConfig(
                    "lightpandaMaxConcurrency must be in 1..=4".into(),
                ));
            }
            next.extraction.lightpanda_max_concurrency = conc;
        }
        if let Some(timeout_ms) = extraction.lightpanda_timeout_ms {
            if !(500..=8000).contains(&timeout_ms) {
                return Err(AppError::InvalidConfig(
                    "lightpandaTimeoutMs must be in 500..=8000".into(),
                ));
            }
            next.extraction.lightpanda_timeout_ms = timeout_ms;
        }
    }

    if let Some(memory) = patch.memory {
        if let Some(fts5) = memory.fts5_enabled {
            next.memory.fts5_enabled = fts5;
        }
        if let Some(qdrant_enabled) = memory.qdrant_enabled {
            next.memory.qdrant_enabled = qdrant_enabled;
        }
        if let Some(qdrant_url) = memory.qdrant_url {
            next.memory.qdrant_url = validate_qdrant_url(&qdrant_url)?;
        }
    }

    if let Some(ui) = patch.ui {
        if let Some(lang) = ui.language {
            let Some(canonical) = normalize_ui_language(&lang) else {
                return Err(AppError::InvalidConfig("Invalid UI language".into()));
            };
            next.ui.language = canonical.to_string();
        }
        if let Some(focus) = ui.default_focus {
            let clean = focus.trim().to_ascii_lowercase();
            if !matches!(
                clean.as_str(),
                "web" | "secops" | "code" | "academic" | "hybrid"
            ) {
                return Err(AppError::InvalidConfig(format!(
                    "Invalid defaultFocus: {clean}"
                )));
            }
            next.ui.default_focus = clean;
        }
        if let Some(scope) = ui.default_scope {
            let clean = scope.trim().to_ascii_lowercase();
            if !matches!(
                clean.as_str(),
                "global" | "external" | "brazil" | "br" | "us" | "local"
            ) {
                return Err(AppError::InvalidConfig(format!(
                    "Invalid defaultScope: {clean}"
                )));
            }
            next.ui.default_scope = clean;
        }
        if let Some(tray) = ui.minimize_to_tray {
            next.ui.minimize_to_tray = tray;
        }
        if let Some(browser_mode) = ui.external_browser_mode {
            let Some(canonical) = normalize_external_browser_mode(&browser_mode) else {
                return Err(AppError::InvalidConfig(format!(
                    "Invalid externalBrowserMode: {}",
                    browser_mode.trim()
                )));
            };
            next.ui.external_browser_mode = canonical.to_string();
        }
    }

    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn write_config_atomic_enforces_0600_and_0700_and_rejects_symlink() {
        let tmp = TempDir::new().expect("tempdir");
        let cfg_dir = tmp.path().join("cfg");
        let cfg_path = cfg_dir.join("config.json");

        let cfg = AppConfig::default();
        write_config_atomic(&cfg_path, &cfg).expect("atomic write should succeed");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::symlink_metadata(&cfg_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::symlink_metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, "config dir must be 0700");
            assert_eq!(file_mode, 0o600, "config.json must be 0600");
        }

        let loaded = read_config(&cfg_path).expect("read config");
        assert_eq!(loaded, cfg);

        #[cfg(unix)]
        {
            let target_file = tmp.path().join("outside.txt");
            fs::write(&target_file, "secret").unwrap();
            let sym_cfg = cfg_dir.join("sym.json");
            std::os::unix::fs::symlink(&target_file, &sym_cfg).unwrap();
            let err = write_config_atomic(&sym_cfg, &cfg).unwrap_err();
            assert_eq!(err.code(), "ERR_PATH_SYMLINK_REJECTED");
        }
    }

    #[test]
    fn validate_ollama_base_url_locks_to_loopback_only() {
        assert_eq!(
            validate_ollama_base_url("http://127.0.0.1:11434").unwrap(),
            "http://127.0.0.1:11434"
        );
        assert_eq!(
            validate_ollama_base_url("http://localhost:11434/").unwrap(),
            "http://localhost:11434"
        );
        assert!(validate_ollama_base_url("http://192.168.1.50:11434").is_err());
        assert!(validate_ollama_base_url("http://169.254.169.254:80").is_err());
        assert!(validate_ollama_base_url("https://127.0.0.1:11434").is_err());
        assert!(validate_ollama_base_url("http://user:pass@127.0.0.1:11434").is_err());
        assert!(validate_ollama_base_url("http://127.0.0.1").is_err());
    }

    #[test]
    fn validate_qdrant_url_blocks_imds_and_credentials_allows_lan_opt_in() {
        assert_eq!(validate_qdrant_url("").unwrap(), "");
        assert_eq!(
            validate_qdrant_url("http://192.168.1.50:6333/").unwrap(),
            "http://192.168.1.50:6333"
        );
        assert!(validate_qdrant_url("http://user:secret@192.168.1.50:6333").is_err());
        assert_eq!(
            validate_qdrant_url("http://169.254.169.254/latest/meta-data")
                .unwrap_err()
                .code(),
            "ERR_SSRF_BLOCKED"
        );
        assert_eq!(
            validate_qdrant_url("http://metadata.google.internal")
                .unwrap_err()
                .code(),
            "ERR_SSRF_BLOCKED"
        );
        // BAIXA-01: NAT64 / IPv4-translated / IPv4-compatible / IPv4-mapped IMDS must be blocked
        for imds_v6 in [
            "http://[64:ff9b::169.254.169.254]:6333",
            "http://[::ffff:0:169.254.169.254]:6333",
            "http://[::169.254.169.254]:6333",
            "http://[::ffff:169.254.169.254]:6333",
            "http://[fd00:ec2::254]:6333",
        ] {
            assert_eq!(
                validate_qdrant_url(imds_v6).unwrap_err().code(),
                "ERR_SSRF_BLOCKED",
                "expected IMDS IPv6 variant blocked: {imds_v6}"
            );
        }
        assert!(validate_qdrant_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn switching_provider_to_llama_server_revalidates_existing_active_model_id() {
        let fake_home = TempDir::new().unwrap();
        let mut current = AppConfig::default();
        current.llm.provider = "ollama".into();
        current.llm.active_model_id = "foreign/untrusted:latest".into();

        // Patch changes ONLY provider to llama-server without touching active_model_id
        let patch = AppConfigPatch {
            llm: Some(LlmConfigPatch {
                provider: Some("llama-server".into()),
                ..Default::default()
            }),
            ..Default::default()
        };

        let err = validate_and_apply_patch(&current, patch, fake_home.path()).unwrap_err();
        assert_eq!(err.code(), "ERR_CATALOG_NAMESPACE_FORBIDDEN");
    }

    #[test]
    fn validate_models_dir_rejects_sensitive_and_system_and_symlink_paths() {
        let fake_home = TempDir::new().expect("temp home");
        let valid_models = fake_home.path().join("deepevil-models");
        fs::create_dir_all(&valid_models).unwrap();

        let ok = validate_models_dir(&valid_models.to_string_lossy(), fake_home.path()).unwrap();
        assert!(ok.ends_with("deepevil-models"));

        // Non-existent nested subdir under $HOME should also pass
        let nested_new = fake_home.path().join("ai/models/gguf");
        assert!(validate_models_dir(&nested_new.to_string_lossy(), fake_home.path()).is_ok());

        // Sensitive home paths must be rejected
        for bad_rel in [".ssh", ".gnupg", ".config/autostart", ".ssh/models"] {
            let p = fake_home.path().join(bad_rel);
            assert!(
                validate_models_dir(&p.to_string_lossy(), fake_home.path()).is_err(),
                "expected {bad_rel} to be rejected"
            );
        }

        // System paths & traversal must be rejected
        for sys in ["/etc", "/usr/local/models", "/bin", "/etc/passwd"] {
            assert!(validate_models_dir(sys, fake_home.path()).is_err());
        }
        assert!(validate_models_dir(
            &format!("{}/../outside", fake_home.path().display()),
            fake_home.path()
        )
        .is_err());

        // Symlink inside $HOME must be rejected
        #[cfg(unix)]
        {
            let sym_dir = fake_home.path().join("models-link");
            std::os::unix::fs::symlink(&valid_models, &sym_dir).unwrap();
            let err = validate_models_dir(&sym_dir.to_string_lossy(), fake_home.path()).unwrap_err();
            assert_eq!(err.code(), "ERR_PATH_SYMLINK_REJECTED");
        }
    }

    #[test]
    fn gpu_layers_config_roundtrips_auto_and_integer() {
        let auto_json = serde_json::to_string(&GpuLayersConfig::Auto).unwrap();
        assert_eq!(auto_json, "\"auto\"");
        let parsed_auto: GpuLayersConfig = serde_json::from_str(&auto_json).unwrap();
        assert_eq!(parsed_auto, GpuLayersConfig::Auto);

        let count_json = serde_json::to_string(&GpuLayersConfig::Count(32)).unwrap();
        assert_eq!(count_json, "32");
        let parsed_count: GpuLayersConfig = serde_json::from_str(&count_json).unwrap();
        assert_eq!(parsed_count, GpuLayersConfig::Count(32));
    }

    #[test]
    fn ui_language_normalization_and_default_english() {
        assert_eq!(UiConfig::default().language, "en");
        assert_eq!(normalize_ui_language("en_US.UTF-8"), Some("en"));
        assert_eq!(normalize_ui_language("pt_BR.UTF-8"), Some("pt-BR"));
        assert_eq!(normalize_ui_language("pt"), Some("pt-BR"));
        assert_eq!(normalize_ui_language("es-MX"), Some("es"));
        assert_eq!(normalize_ui_language("fr_FR"), Some("fr"));
        assert_eq!(normalize_ui_language("de-DE"), Some("de"));
        assert_eq!(normalize_ui_language("ja_JP.UTF-8"), Some("ja"));
        assert_eq!(normalize_ui_language("ko_KR"), Some("ko"));
        assert_eq!(normalize_ui_language("zh_CN"), Some("zh"));
        assert_eq!(normalize_ui_language("ru_RU"), Some("ru"));
        assert_eq!(normalize_ui_language("xx-INVALID"), None);
        assert_eq!(normalize_ui_language(""), None);
    }

    #[test]
    fn external_browser_mode_defaults_validates_and_deserializes_legacy_v2_config() {
        assert_eq!(UiConfig::default().external_browser_mode, "app_window");
        assert_eq!(normalize_external_browser_mode("app_window"), Some("app_window"));
        assert_eq!(normalize_external_browser_mode("SYSTEM"), Some("system"));
        assert_eq!(normalize_external_browser_mode("builtin"), Some("builtin"));
        assert_eq!(normalize_external_browser_mode("evil-cmd"), None);
        assert_eq!(normalize_external_browser_mode(""), None);

        // Legacy v2.0.0 config.json without `externalBrowserMode` MUST preserve user fields
        let legacy_json = r#"{
            "$schema": "deepevil-config-v2",
            "schemaVersion": 2,
            "onboardingCompleted": true,
            "ui": {
                "language": "pt-BR",
                "defaultFocus": "code",
                "defaultScope": "global",
                "minimizeToTray": false
            }
        }"#;
        let parsed: AppConfig = serde_json::from_str(legacy_json).expect("legacy config should parse");
        assert!(parsed.onboarding_completed);
        assert_eq!(parsed.ui.language, "pt-BR");
        assert_eq!(parsed.ui.default_focus, "code");
        assert!(!parsed.ui.minimize_to_tray);
        assert_eq!(parsed.ui.external_browser_mode, "app_window");

        // Patching valid & invalid modes
        let fake_home = TempDir::new().expect("temp home");
        let patch_ok = AppConfigPatch {
            ui: Some(UiConfigPatch {
                external_browser_mode: Some("system".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let updated = validate_and_apply_patch(&parsed, patch_ok, fake_home.path()).unwrap();
        assert_eq!(updated.ui.external_browser_mode, "system");

        let patch_bad = AppConfigPatch {
            ui: Some(UiConfigPatch {
                external_browser_mode: Some("bash -c evil".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            validate_and_apply_patch(&updated, patch_bad, fake_home.path())
                .unwrap_err()
                .code(),
            "ERR_INVALID_CONFIG"
        );
    }
}
