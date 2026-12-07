use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use url::Url;

use crate::config::{ensure_private_dir, normalize_external_browser_mode};
use crate::egress_proxy::{
    assert_safe_outbound_url, is_public_global_ip, normalize_hostname, resolve_and_pin_public_addr,
};
use crate::error::{AppError, AppResult};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const AUX_WINDOW_PREFIX: &str = "reader-aux-";
pub const MAX_AUXILIARY_WINDOWS: usize = 3;

const AUX_BROWSER_PROFILE_PREFIX: &str = "aux-browser-";
/// Tight 10s allow cache covers initial page/subframe bursts without stalling GTK UI threads
/// while keeping the DNS rebinding window strictly bounded (MÉDIA-01).
const AUX_DNS_CACHE_ALLOW_TTL: Duration = Duration::from_secs(10);
const AUX_DNS_CACHE_DENY_TTL: Duration = Duration::from_secs(15);
const AUX_DNS_CACHE_MAX_ENTRIES: usize = 512;
const AUX_DNS_SYNC_TIMEOUT: Duration = Duration::from_millis(350);
const AUX_DNS_MAX_INFLIGHT_LOOKUPS: usize = 4;

const MAX_AUXILIARY_URL_BYTES: usize = 8192;
#[cfg(target_os = "windows")]
const MAX_WINDOWS_EXPLORER_URL_BYTES: usize = 2048;

const MAX_ACTIVE_EXTERNAL_REAPERS: usize = 8;
const EXTERNAL_BROWSER_SPAWN_COOLDOWN: Duration = Duration::from_millis(350);

static AUX_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);
static INFLIGHT_DNS_LOOKUPS: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_EXTERNAL_REAPERS: AtomicUsize = AtomicUsize::new(0);
static LAST_EXTERNAL_SPAWN: Mutex<Option<Instant>> = Mutex::new(None);
static AUX_DNS_CACHE: OnceLock<RwLock<HashMap<String, DnsCacheEntry>>> = OnceLock::new();

#[derive(Debug, Clone, Copy)]
struct DnsCacheEntry {
    allowed: bool,
    expires_at: Instant,
}

/// High-frequency third-party ad, telemetry, and tracking iframe hosts blocked in O(1) before DNS
/// inside the built-in auxiliary WebView so noisy news/article subframes never stall GTK UI threads.
const BLOCKED_TRACKER_DOMAINS: &[&str] = &[
    "doubleclick.net",
    "googlesyndication.com",
    "googletagmanager.com",
    "google-analytics.com",
    "googleadservices.com",
    "adservice.google.com",
    "facebook.net",
    "amazon-adsystem.com",
    "taboola.com",
    "outbrain.com",
    "criteo.com",
    "criteo.net",
    "pubmatic.com",
    "rubiconproject.com",
    "openx.net",
    "adnxs.com",
    "casalemedia.com",
    "scorecardresearch.com",
    "quantserve.com",
    "hotjar.com",
    "clarity.ms",
    "adsrvr.org",
    "demdex.net",
    "krxd.net",
    "moatads.com",
    "sharethrough.com",
    "smartadserver.com",
    "teads.tv",
    "yieldmo.com",
    "zedo.com",
    "chartbeat.net",
    "nr-data.net",
    "sentry.io",
    "cookielaw.org",
    "onetrust.com",
    "trustarc.com",
    "bidswitch.net",
    "lijit.com",
    "33across.com",
    "indexww.com",
    "contextweb.com",
    "rlcdn.com",
    "bluekai.com",
    "addthis.com",
    "sharethis.com",
];

/// Explicit allowlist of safe desktop-session environment variables forwarded to external browsers.
/// DeepEvil secrets (`DEEPEVIL_SESSION_TOKEN`, `LLAMA_API_KEY`, `DEEPEVIL_EGRESS_PROXY`, etc.) and
/// WebKit software-fallback flags (`WEBKIT_DISABLE_DMABUF_RENDERER`) are NEVER forwarded.
/// Note: KDE desktop/Qt env vars (`XDG_CURRENT_DESKTOP`, `QT_QPA_*`) are intentionally excluded
/// from Chromium `app_window` launches because Chromium's `libqt5_shim` aborts with SIGABRT on
/// Qt6-only KDE Plasma 6 Wayland systems when `qt5-wayland` is absent; they are forwarded only
/// to OS system openers (`xdg-open` / `gio`).
const SAFE_BROWSER_ENV_KEYS: &[&str] = &[
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_SESSION_TYPE",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_SEAT",
    "XDG_VTNR",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "TZ",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "GTK_THEME",
    "XCURSOR_THEME",
    "XCURSOR_SIZE",
    "GTK_IM_MODULE",
    "QT_IM_MODULE",
    "XMODIFIERS",
    "PULSE_SERVER",
    "PIPEWIRE_REMOTE",
    "__NV_PRIME_RENDER_OFFLOAD",
    "__GLX_VENDOR_LIBRARY_NAME",
    "GBM_BACKEND",
    "LIBVA_DRIVER_NAME",
    "VDPAU_DRIVER",
    "VK_ICD_FILENAMES",
    "MESA_LOADER_DRIVER_OVERRIDE",
];

#[cfg(unix)]
const SAFE_SYSTEM_OPENER_EXTRA_ENV_KEYS: &[&str] = &[
    "XDG_CURRENT_DESKTOP",
    "DESKTOP_SESSION",
    "XDG_SESSION_DESKTOP",
    "QT_QPA_PLATFORM",
    "QT_QPA_PLATFORMTHEME",
];

#[cfg(target_os = "linux")]
const TRUSTED_CHROMIUM_BROWSERS: &[(&str, &str)] = &[
    ("brave", "/opt/brave-bin/brave"),
    ("brave", "/opt/brave.com/brave/brave"),
    ("brave", "/usr/bin/brave-browser"),
    ("brave", "/usr/bin/brave"),
    ("chromium", "/usr/bin/chromium"),
    ("chromium", "/usr/bin/chromium-browser"),
    ("chrome", "/usr/bin/google-chrome-stable"),
    ("chrome", "/usr/bin/google-chrome"),
    ("vivaldi", "/usr/bin/vivaldi-stable"),
    ("vivaldi", "/usr/bin/vivaldi"),
    ("edge", "/usr/bin/microsoft-edge-stable"),
    ("edge", "/usr/bin/microsoft-edge"),
    ("ungoogled-chromium", "/usr/bin/ungoogled-chromium"),
];

#[cfg(target_os = "linux")]
const TRUSTED_SYSTEM_OPENERS: &[(&str, &str)] = &[
    ("xdg-open", "/usr/bin/xdg-open"),
    ("gio", "/usr/bin/gio"),
];

#[cfg(target_os = "macos")]
const TRUSTED_MACOS_CHROMIUM_BROWSERS: &[(&str, &str)] = &[
    (
        "brave",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ),
    (
        "chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ),
    (
        "chromium",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ),
    (
        "edge",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ),
    (
        "vivaldi",
        "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    ),
];

fn dns_cache() -> &'static RwLock<HashMap<String, DnsCacheEntry>> {
    AUX_DNS_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Records an SSRF DNS allow/deny verdict for a normalized host in the bounded TTL cache.
pub fn cache_auxiliary_host_verdict(host: &str, allowed: bool) {
    let clean = normalize_hostname(host);
    if clean.is_empty() {
        return;
    }
    let ttl = if allowed {
        AUX_DNS_CACHE_ALLOW_TTL
    } else {
        AUX_DNS_CACHE_DENY_TTL
    };
    let now = Instant::now();
    if let Ok(mut guard) = dns_cache().write() {
        if guard.len() >= AUX_DNS_CACHE_MAX_ENTRIES {
            guard.retain(|_, entry| entry.expires_at > now);
            if guard.len() >= AUX_DNS_CACHE_MAX_ENTRIES {
                guard.clear();
            }
        }
        guard.insert(
            clean,
            DnsCacheEntry {
                allowed,
                expires_at: now + ttl,
            },
        );
    }
}

fn lookup_cached_auxiliary_host(clean_host: &str) -> Option<bool> {
    let now = Instant::now();
    let guard = dns_cache().read().ok()?;
    let entry = guard.get(clean_host)?;
    if entry.expires_at > now {
        Some(entry.allowed)
    } else {
        None
    }
}

/// Returns `true` when `clean_host` matches or is a subdomain of a known ad/tracker domain.
pub fn is_blocked_tracker_host(clean_host: &str) -> bool {
    let host = clean_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    BLOCKED_TRACKER_DOMAINS.iter().any(|&tracker| {
        host == tracker
            || (host.len() > tracker.len()
                && host.ends_with(tracker)
                && host.as_bytes()[host.len() - tracker.len() - 1] == b'.')
    })
}

struct InflightDnsGuard;

impl InflightDnsGuard {
    fn try_acquire() -> Option<Self> {
        let mut current = INFLIGHT_DNS_LOOKUPS.load(Ordering::Acquire);
        loop {
            if current >= AUX_DNS_MAX_INFLIGHT_LOOKUPS {
                return None;
            }
            match INFLIGHT_DNS_LOOKUPS.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(Self),
                Err(actual) => current = actual,
            }
        }
    }
}

impl Drop for InflightDnsGuard {
    fn drop(&mut self) {
        INFLIGHT_DNS_LOOKUPS.fetch_sub(1, Ordering::AcqRel);
    }
}

struct ExternalBrowserReaperGuard {
    counter: &'static AtomicUsize,
}

impl Drop for ExternalBrowserReaperGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Enforces both minimum spawn cooldown and active external-browser reaper cap (MÉDIA-02).
fn try_acquire_external_spawn_slot(
    counter: &'static AtomicUsize,
    last_spawn: &Mutex<Option<Instant>>,
    cooldown: Duration,
    max_active: usize,
) -> AppResult<ExternalBrowserReaperGuard> {
    let mut last_guard = last_spawn
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    if let Some(prev) = *last_guard {
        if now.saturating_duration_since(prev) < cooldown {
            return Err(AppError::WindowLimitExceeded(
                "External browser launch rate-limited; wait a moment before opening another source"
                    .into(),
            ));
        }
    }

    let mut current = counter.load(Ordering::Acquire);
    loop {
        if current >= max_active {
            return Err(AppError::WindowLimitExceeded(format!(
                "Maximum of {max_active} concurrent external browser sessions reached; close one first"
            )));
        }
        match counter.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => {
                *last_guard = Some(now);
                return Ok(ExternalBrowserReaperGuard { counter });
            }
            Err(actual) => current = actual,
        }
    }
}

fn resolve_host_bounded_with_timeout<F>(
    clean_host: &str,
    port: u16,
    timeout: Duration,
    resolver: F,
) -> Option<bool>
where
    F: FnOnce(String, u16) -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
{
    let guard = InflightDnsGuard::try_acquire()?;
    let host_owned = clean_host.to_string();
    let (tx, rx) = mpsc::sync_channel::<bool>(1);

    let spawn_res = std::thread::Builder::new()
        .name("deepevil-aux-dns".to_string())
        .spawn(move || {
            let _guard = guard;
            let allowed = match resolver(host_owned.clone(), port) {
                Ok(addrs) if !addrs.is_empty() => {
                    addrs.iter().all(|addr| is_public_global_ip(addr.ip()))
                }
                _ => false,
            };
            cache_auxiliary_host_verdict(&host_owned, allowed);
            let _ = tx.try_send(allowed);
        });

    if spawn_res.is_err() {
        return None;
    }

    rx.recv_timeout(timeout).ok()
}

/// Enforces AD-1 navigation lock on the privileged `"main"` window:
/// permits ONLY `tauri://localhost/*` (and Windows `http(s)://tauri.localhost/*` local shell),
/// the exact ephemeral loopback Core Worker origin `http://127.0.0.1:<core_port>/*`,
/// or exact `about:srcdoc` / `about:blank` subframe loads required by `<iframe sandbox="" srcdoc="...">`
/// (WebKitGTK invokes `decide-policy` for subframe `srcdoc` navigations as well).
/// Any other origin, port, query/fragment on `about:`, or scheme is rejected.
pub fn is_main_navigation_allowed(url: &Url, core_port: u16) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }

    // Exact match for sandboxed Split-View Source Reader `<iframe sandbox="" srcdoc="...">`
    // (opaque origin, zero scripts, zero Tauri IPC capabilities).
    if url.as_str() == "about:srcdoc" || url.as_str() == "about:blank" {
        return true;
    }

    let scheme = url.scheme();
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();

    if scheme == "tauri" && host == "localhost" {
        return true;
    }
    if (scheme == "http" || scheme == "https") && host == "tauri.localhost" && url.port().is_none()
    {
        return true;
    }

    if core_port > 0
        && scheme == "http"
        && host == "127.0.0.1"
        && url.port() == Some(core_port)
    {
        return true;
    }

    false
}

/// Validates an external URL destined for an unprivileged auxiliary reader window (`reader-aux-*`) (ALTA-02):
/// - Bounds URL length (`<= 8192` bytes, BAIXA-02)
/// - Passes full SSRF outbound validation (`assert_safe_outbound_url`)
/// - Strictly requires `https://` scheme (no cleartext `http://` downgrade)
/// - Strictly requires default port `443` (`url.port().is_none() || url.port() == Some(443)`)
pub fn validate_auxiliary_url(raw_url: &str) -> AppResult<Url> {
    if raw_url.len() > MAX_AUXILIARY_URL_BYTES {
        return Err(AppError::SsrfBlocked(format!(
            "Auxiliary URL exceeds maximum length of {MAX_AUXILIARY_URL_BYTES} bytes"
        )));
    }
    let parsed = assert_safe_outbound_url(raw_url)?;
    if parsed.scheme() != "https" {
        return Err(AppError::SsrfBlocked(format!(
            "Auxiliary reader window requires strict https:// scheme (rejected '{}')",
            parsed.scheme()
        )));
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(AppError::SsrfBlocked(format!(
                "Auxiliary reader window allows only HTTPS port 443 (rejected port {port})"
            )));
        }
    }
    Ok(parsed)
}

/// Pure testable `.on_navigation` guard for auxiliary windows:
/// - Allows exact `about:blank` subframes (required by modern frameworks/embeds)
/// - Enforces strict `validate_auxiliary_url` (`https://` port 443, zero private/reserved hosts)
/// - Rejects known ad/tracker subframe hosts in O(1) without touching DNS
/// - Validates every resolved IP from `resolve_fn` fail-closed against `is_public_global_ip`
pub fn is_auxiliary_navigation_allowed_with_resolver<F>(url: &Url, resolve_fn: F) -> bool
where
    F: FnOnce(&str, u16) -> std::io::Result<Vec<SocketAddr>>,
{
    if url.as_str() == "about:blank" {
        return true;
    }

    let Ok(validated) = validate_auxiliary_url(url.as_str()) else {
        return false;
    };

    let Some(raw_host) = validated.host_str() else {
        return false;
    };
    let clean_host = normalize_hostname(raw_host);

    if is_blocked_tracker_host(&clean_host) {
        return false;
    }

    let ip_candidate = clean_host.split('%').next().unwrap_or(&clean_host);
    if let Ok(ip) = ip_candidate.parse::<IpAddr>() {
        return is_public_global_ip(ip);
    }

    let Ok(addrs) = resolve_fn(&clean_host, 443) else {
        return false; // Fail-closed on DNS failure
    };
    if addrs.is_empty() {
        return false; // Fail-closed on empty DNS result
    }
    addrs.iter().all(|addr| is_public_global_ip(addr.ip()))
}

/// Non-freezing `.on_navigation` guard for built-in WebViews (ALTA-02):
/// 1. Permits exact `about:blank` subframes immediately.
/// 2. Drops non-HTTPS, SSRF, and known ad/tracker hosts in O(1) with zero DNS calls.
/// 3. Serves pre-populated/cached DNS verdicts (10s TTL) in `<0.01 ms` (zero GTK UI stall).
/// 4. On cache miss, performs bounded off-thread DNS resolution (`<= 350 ms`, max 4 in-flight)
///    and fails closed on timeout or private IP.
pub fn is_auxiliary_navigation_allowed(url: &Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }

    let Ok(validated) = validate_auxiliary_url(url.as_str()) else {
        return false;
    };

    let Some(raw_host) = validated.host_str() else {
        return false;
    };
    let clean_host = normalize_hostname(raw_host);

    if is_blocked_tracker_host(&clean_host) {
        return false;
    }

    let ip_candidate = clean_host.split('%').next().unwrap_or(&clean_host);
    if let Ok(ip) = ip_candidate.parse::<IpAddr>() {
        return is_public_global_ip(ip);
    }

    if let Some(cached) = lookup_cached_auxiliary_host(&clean_host) {
        return cached;
    }

    resolve_host_bounded_with_timeout(&clean_host, 443, AUX_DNS_SYNC_TIMEOUT, |host, port| {
        (host.as_str(), port)
            .to_socket_addrs()
            .map(|iter| iter.collect())
    })
    .unwrap_or(false)
}

/// Produces a sanitized `[External Source] <domain>` window title stripping control/bidi chars.
pub fn sanitize_auxiliary_title(url: &Url, _raw_title: &str) -> String {
    let raw_domain = url.host_str().unwrap_or("external");
    let clean_domain: String = raw_domain
        .chars()
        .filter(|c| !c.is_control() && !is_bidi_override(*c))
        .take(96)
        .collect();
    let domain = if clean_domain.is_empty() {
        "external"
    } else {
        clean_domain.as_str()
    };
    format!("[External Source] {domain}")
}

fn is_bidi_override(c: char) -> bool {
    matches!(
        c as u32,
        0x202A..=0x202E | 0x2066..=0x2069 | 0x200E | 0x200F | 0x061C
    )
}

/// Builds the hardened argument vector for spawning a Chromium-family GPU app window.
/// Caller MUST pass a `url` already validated by `validate_auxiliary_url` (strict `https://:443`).
pub fn build_chromium_app_args(url: &Url, profile_dir: &Path) -> Vec<OsString> {
    let mut app_flag = OsString::from("--app=");
    app_flag.push(url.as_str());

    let mut user_data_flag = OsString::from("--user-data-dir=");
    user_data_flag.push(profile_dir.as_os_str());

    let mut args = vec![
        app_flag,
        OsString::from("--incognito"),
        OsString::from("--new-window"),
        OsString::from("--no-first-run"),
        OsString::from("--no-default-browser-check"),
        OsString::from("--disable-default-apps"),
        OsString::from("--disable-sync"),
        user_data_flag,
    ];

    #[cfg(target_os = "linux")]
    {
        args.push(OsString::from("--password-store=basic"));
        args.push(OsString::from("--ozone-platform-hint=auto"));
    }

    #[cfg(target_os = "macos")]
    {
        args.push(OsString::from("--use-mock-keychain"));
    }

    args
}

/// Strips empty (`::`) and relative (`.`, `foo/bar`) segments from `APPIMAGE_ORIG_LD_LIBRARY_PATH`
/// so glibc `ld.so` can never load shared libraries from the current working directory (BAIXA-01).
pub fn sanitize_ld_library_path(raw: &OsStr) -> Option<OsString> {
    let valid: Vec<PathBuf> = std::env::split_paths(raw)
        .filter(|p| !p.as_os_str().is_empty() && p.is_absolute())
        .collect();
    if valid.is_empty() {
        return None;
    }
    std::env::join_paths(valid).ok()
}

/// Computes the sanitized environment table for an external browser child process.
/// Guarantees zero leakage of DeepEvil secrets, `WEBKIT_DISABLE_DMABUF_RENDERER`, or AppImage paths.
pub fn build_sanitized_browser_env<F>(mut get_env: F) -> Vec<(&'static str, OsString)>
where
    F: FnMut(&str) -> Option<OsString>,
{
    let mut env_pairs: Vec<(&'static str, OsString)> = Vec::new();

    #[cfg(unix)]
    env_pairs.push((
        "PATH",
        OsString::from("/usr/local/sbin:/usr/local/bin:/usr/bin:/bin"),
    ));

    #[cfg(windows)]
    if let Some(sys_root) = get_env("SystemRoot") {
        let mut safe_path = sys_root.clone();
        safe_path.push("\\System32;");
        safe_path.push(&sys_root);
        env_pairs.push(("PATH", safe_path));
        env_pairs.push(("SystemRoot", sys_root));
    }

    #[cfg(windows)]
    for key in [
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TEMP",
        "TMP",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "HOMEDRIVE",
        "HOMEPATH",
    ] {
        if let Some(val) = get_env(key) {
            if !val.is_empty() {
                env_pairs.push((key, val));
            }
        }
    }

    for &key in SAFE_BROWSER_ENV_KEYS {
        if let Some(val) = get_env(key) {
            if !val.is_empty() {
                env_pairs.push((key, val));
            }
        }
    }

    // Only restore host LD_LIBRARY_PATH (strictly absolute paths) when escaping an AppImage.
    if get_env("APPIMAGE").is_some() || get_env("APPDIR").is_some() {
        if let Some(orig_ld) = get_env("APPIMAGE_ORIG_LD_LIBRARY_PATH") {
            if let Some(clean_ld) = sanitize_ld_library_path(&orig_ld) {
                env_pairs.push(("LD_LIBRARY_PATH", clean_ld));
            }
        }
    }

    env_pairs
}

fn apply_sanitized_browser_env(cmd: &mut Command, include_desktop_session_hints: bool) {
    cmd.env_clear();
    for (k, v) in build_sanitized_browser_env(|key| std::env::var_os(key)) {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    if include_desktop_session_hints {
        for &key in SAFE_SYSTEM_OPENER_EXTRA_ENV_KEYS {
            if let Some(val) = std::env::var_os(key) {
                if !val.is_empty() {
                    cmd.env(key, val);
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = include_desktop_session_hints;
}

/// Checks if a Chromium/Brave `--user-data-dir` still holds an active `SingletonLock` for a live PID.
#[cfg(unix)]
fn is_chromium_profile_active(profile_dir: &Path) -> bool {
    let lock_path = profile_dir.join("SingletonLock");
    let Ok(target) = fs::read_link(&lock_path) else {
        return false;
    };
    let text = target.to_string_lossy();
    let Some(pid_str) = text.rsplit('-').next() else {
        return false;
    };
    let Ok(pid) = pid_str.parse::<i32>() else {
        return false;
    };
    if pid <= 1 {
        return false;
    }
    // SAFETY: `libc::kill(pid, 0)` only probes process existence and delivers no signal.
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
fn is_chromium_profile_active(_profile_dir: &Path) -> bool {
    false
}

/// Sweeps stale ephemeral `aux-browser-*` directories under `cache_dir` without disturbing
/// any browser window currently open and reading a reference page (MÉDIA-03).
pub fn cleanup_stale_aux_browser_profiles(cache_dir: &Path, include_current_pid: bool) {
    let Ok(meta) = fs::symlink_metadata(cache_dir) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }

    #[cfg(unix)]
    let current_uid = {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid || (meta.mode() & 0o077) != 0 {
            return;
        }
        uid
    };

    let current_name = format!("{AUX_BROWSER_PROFILE_PREFIX}{}", std::process::id());
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };

    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.starts_with(AUX_BROWSER_PROFILE_PREFIX) {
            continue;
        }
        if !include_current_pid && name_str == current_name {
            continue;
        }
        let path = entry.path();
        let Ok(entry_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if entry_meta.file_type().is_symlink() || !entry_meta.is_dir() {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if entry_meta.uid() != current_uid {
                continue;
            }
        }
        if is_chromium_profile_active(&path) {
            continue;
        }
        let _ = fs::remove_dir_all(&path);
    }
}

fn prepare_ephemeral_browser_profile_dir(cache_dir: &Path) -> AppResult<PathBuf> {
    ensure_private_dir(cache_dir)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(cache_dir)?;
        // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
        let uid = unsafe { libc::geteuid() };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "Cache directory is invalid: {}",
                cache_dir.display()
            )));
        }
        if meta.uid() != uid || (meta.mode() & 0o077) != 0 {
            return Err(AppError::InvalidPath(format!(
                "Cache directory '{}' must be owned by current user with mode 0700",
                cache_dir.display()
            )));
        }
    }

    let profile_dir = cache_dir.join(format!("{AUX_BROWSER_PROFILE_PREFIX}{}", std::process::id()));
    match fs::symlink_metadata(&profile_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AppError::PathSymlinkRejected(format!(
                    "Browser profile dir cannot be a symlink: {}",
                    profile_dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(AppError::InvalidPath(format!(
                    "Browser profile path is not a directory: {}",
                    profile_dir.display()
                )));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
                let uid = unsafe { libc::geteuid() };
                if meta.uid() != uid {
                    return Err(AppError::InvalidPath(format!(
                        "Browser profile dir '{}' is not owned by current user",
                        profile_dir.display()
                    )));
                }
                if (meta.mode() & 0o777) != 0o700 {
                    fs::set_permissions(&profile_dir, fs::Permissions::from_mode(0o700))?;
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new().mode(0o700).create(&profile_dir)?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir(&profile_dir)?;
            }
        }
        Err(e) => return Err(AppError::Io(e)),
    }

    Ok(profile_dir)
}

/// Walks every ancestor directory up to `/` (or `stop_at` in unit tests), requiring each ancestor
/// to be a real non-symlink directory owned by `required_uid` and non-group/world-writable (ALTA-01).
#[cfg(unix)]
fn verify_dir_chain_with_policy(
    dir: &Path,
    required_uid: Option<u32>,
    stop_at: Option<&Path>,
) -> bool {
    use std::os::unix::fs::MetadataExt;

    let mut cur = Some(dir);
    while let Some(path) = cur {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return false;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return false;
        }
        if let Some(uid) = required_uid {
            if meta.uid() != uid {
                return false;
            }
        }
        if (meta.mode() & 0o022) != 0 {
            return false;
        }
        if stop_at == Some(path) {
            return true;
        }
        cur = path.parent();
    }
    true
}

/// Verifies an executable path and its full ancestor chain (ALTA-01):
/// - Allows legitimate root-owned symlinks (whose POSIX mode is `0777`, e.g. `/usr/bin/brave-browser`)
///   provided the symlink itself is owned by `required_uid` inside a verified immutable parent chain;
/// - Resolves `canonicalize()` and enforces regular non-symlink file, `required_uid`, non-writable
///   by group/others (`mode & 0o022 == 0`), executable (`mode & 0o111 != 0`), NO SUID/SGID (`0o6000`),
///   and full verified ancestor chain up to `/`.
#[cfg(unix)]
fn verify_immutable_executable_with_policy(
    candidate: &Path,
    required_uid: Option<u32>,
    stop_at: Option<&Path>,
) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;

    let meta = fs::symlink_metadata(candidate).ok()?;
    if let Some(uid) = required_uid {
        if meta.uid() != uid {
            return None;
        }
    }
    if !meta.file_type().is_symlink() && (meta.mode() & 0o022) != 0 {
        return None;
    }
    let parent = candidate.parent()?;
    if !verify_dir_chain_with_policy(parent, required_uid, stop_at) {
        return None;
    }

    let canon = fs::canonicalize(candidate).ok()?;
    let cmeta = fs::symlink_metadata(&canon).ok()?;
    if !cmeta.is_file()
        || cmeta.file_type().is_symlink()
        || (cmeta.mode() & 0o022) != 0
        || (cmeta.mode() & 0o111) == 0
        || (cmeta.mode() & 0o6000) != 0
    {
        return None;
    }
    if let Some(uid) = required_uid {
        if cmeta.uid() != uid {
            return None;
        }
    }
    let cparent = canon.parent()?;
    if !verify_dir_chain_with_policy(cparent, required_uid, stop_at) {
        return None;
    }
    Some(canon)
}

#[cfg(unix)]
fn verify_immutable_root_executable(candidate: &Path) -> Option<PathBuf> {
    verify_immutable_executable_with_policy(candidate, Some(0), None)
}

#[cfg(target_os = "linux")]
fn resolve_chromium_app_browser() -> Option<(&'static str, PathBuf)> {
    for &(name, raw_path) in TRUSTED_CHROMIUM_BROWSERS {
        if let Some(verified) = verify_immutable_root_executable(Path::new(raw_path)) {
            return Some((name, verified));
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn verify_macos_app_executable(candidate: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;

    let apps_root = Path::new("/Applications");
    let rel = candidate.strip_prefix(apps_root).ok()?;

    // Walk every intermediate component under /Applications rejecting any symlink (ALTA-01)
    let mut cur = apps_root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        let meta = fs::symlink_metadata(&cur).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
    }

    let canon = fs::canonicalize(candidate).ok()?;
    if !canon.starts_with(apps_root) {
        return None;
    }
    let cmeta = fs::symlink_metadata(&canon).ok()?;
    // SAFETY: `libc::geteuid` is an always-safe POSIX syscall wrapper.
    let current_uid = unsafe { libc::geteuid() };
    if !cmeta.is_file()
        || cmeta.file_type().is_symlink()
        || (cmeta.uid() != 0 && cmeta.uid() != current_uid)
        || (cmeta.mode() & 0o022) != 0
        || (cmeta.mode() & 0o111) == 0
        || (cmeta.mode() & 0o6000) != 0
    {
        return None;
    }
    Some(canon)
}

#[cfg(target_os = "macos")]
fn resolve_chromium_app_browser() -> Option<(&'static str, PathBuf)> {
    for &(name, raw_path) in TRUSTED_MACOS_CHROMIUM_BROWSERS {
        if let Some(verified) = verify_macos_app_executable(Path::new(raw_path)) {
            return Some((name, verified));
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn verify_windows_regular_executable(candidate: &Path, trusted_root: &Path) -> Option<PathBuf> {
    let rel = candidate.strip_prefix(trusted_root).ok()?;
    let mut cur = trusted_root.to_path_buf();
    let root_meta = fs::symlink_metadata(&cur).ok()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return None;
    }
    for comp in rel.components() {
        cur.push(comp);
        let meta = fs::symlink_metadata(&cur).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
    }
    let canon_root = fs::canonicalize(trusted_root).ok()?;
    let canon_bin = fs::canonicalize(candidate).ok()?;
    if !canon_bin.starts_with(&canon_root) {
        return None;
    }
    let cmeta = fs::symlink_metadata(&canon_bin).ok()?;
    if !cmeta.is_file() || cmeta.file_type().is_symlink() {
        return None;
    }
    Some(canon_bin)
}

#[cfg(target_os = "windows")]
fn resolve_chromium_app_browser() -> Option<(&'static str, PathBuf)> {
    const REL_CANDIDATES: &[(&str, &str)] = &[
        ("brave", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
        ("chrome", "Google\\Chrome\\Application\\chrome.exe"),
        ("edge", "Microsoft\\Edge\\Application\\msedge.exe"),
        ("chromium", "Chromium\\Application\\chrome.exe"),
    ];
    let mut roots: Vec<PathBuf> = Vec::new();
    for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(val) = std::env::var_os(env_key) {
            if !val.is_empty() {
                roots.push(PathBuf::from(val));
            }
        }
    }
    for &(name, rel) in REL_CANDIDATES {
        for root in &roots {
            let candidate = root.join(rel);
            if let Some(verified) = verify_windows_regular_executable(&candidate, root) {
                return Some((name, verified));
            }
        }
    }
    None
}

fn spawn_detached_and_reap(mut cmd: Command) -> AppResult<()> {
    let reaper_guard = try_acquire_external_spawn_slot(
        &ACTIVE_EXTERNAL_REAPERS,
        &LAST_EXTERNAL_SPAWN,
        EXTERNAL_BROWSER_SPAWN_COOLDOWN,
        MAX_ACTIVE_EXTERNAL_REAPERS,
    )?;

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::Internal(format!("Failed to spawn external browser process: {e}")))?;

    let spawn_thread = std::thread::Builder::new()
        .name("deepevil-aux-reap".to_string())
        .spawn(move || {
            let _guard = reaper_guard;
            let _ = child.wait();
        });
    if spawn_thread.is_err() {
        // Reaping thread could not be created; drop guard cleanly without leaking counter.
        tracing::warn!("Could not spawn external browser reaper thread");
    }
    Ok(())
}

/// Spawns a dedicated, GPU-accelerated Chromium-family app window (`--app=<url> --incognito`)
/// using an isolated ephemeral `0700` `--user-data-dir` and a fully sanitized environment.
fn launch_external_app_browser(url: &Url, cache_dir: &Path) -> AppResult<&'static str> {
    let Some((browser_name, bin_path)) = resolve_chromium_app_browser() else {
        return Err(AppError::Internal(
            "No trusted system Chromium-family browser installed for app_window mode".into(),
        ));
    };

    let profile_dir = prepare_ephemeral_browser_profile_dir(cache_dir)?;
    let args = build_chromium_app_args(url, &profile_dir);

    let mut cmd = Command::new(&bin_path);
    apply_sanitized_browser_env(&mut cmd, false);
    cmd.current_dir(&profile_dir);
    cmd.args(&args);

    spawn_detached_and_reap(cmd)?;

    tracing::info!(
        browser = browser_name,
        host = ?url.host_str(),
        "Opened external reference in dedicated GPU app browser window"
    );
    Ok(browser_name)
}

/// Spawns the OS default browser via an immutable system opener after SSRF/DNS validation.
fn launch_system_browser(url: &Url) -> AppResult<&'static str> {
    #[cfg(target_os = "linux")]
    {
        for &(name, raw_path) in TRUSTED_SYSTEM_OPENERS {
            if let Some(verified) = verify_immutable_root_executable(Path::new(raw_path)) {
                let mut cmd = Command::new(&verified);
                apply_sanitized_browser_env(&mut cmd, true);
                cmd.current_dir("/");
                if name == "gio" {
                    cmd.arg("open").arg("--");
                }
                cmd.arg(url.as_str());
                spawn_detached_and_reap(cmd)?;
                tracing::info!(
                    opener = name,
                    host = ?url.host_str(),
                    "Opened external reference in OS default browser"
                );
                return Ok(name);
            }
        }
        Err(AppError::Internal(
            "No trusted Linux URL opener (/usr/bin/xdg-open or /usr/bin/gio) found".into(),
        ))
    }

    #[cfg(target_os = "macos")]
    {
        let open_bin = verify_immutable_root_executable(Path::new("/usr/bin/open")).ok_or_else(
            || AppError::Internal("Trusted /usr/bin/open executable not found".into()),
        )?;
        let mut cmd = Command::new(&open_bin);
        apply_sanitized_browser_env(&mut cmd, true);
        cmd.current_dir("/");
        cmd.arg("--").arg(url.as_str());
        spawn_detached_and_reap(cmd)?;
        Ok("open")
    }

    #[cfg(target_os = "windows")]
    {
        if url.as_str().len() > MAX_WINDOWS_EXPLORER_URL_BYTES {
            return Err(AppError::SsrfBlocked(format!(
                "URL exceeds Windows system opener limit of {MAX_WINDOWS_EXPLORER_URL_BYTES} bytes"
            )));
        }
        let sys_root =
            PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| OsString::from("C:\\Windows")));
        let explorer_candidate = sys_root.join("explorer.exe");
        let explorer = verify_windows_regular_executable(&explorer_candidate, &sys_root)
            .ok_or_else(|| AppError::Internal("Trusted Windows explorer.exe not found".into()))?;
        let mut cmd = Command::new(&explorer);
        apply_sanitized_browser_env(&mut cmd, true);
        cmd.current_dir(&sys_root);
        cmd.arg(url.as_str());
        spawn_detached_and_reap(cmd)?;
        Ok("explorer")
    }
}

fn open_builtin_auxiliary_webview<R: Runtime>(
    app: &AppHandle<R>,
    url: Url,
    raw_title: &str,
) -> AppResult<String> {
    let existing_aux_count = app
        .webview_windows()
        .keys()
        .filter(|label| label.starts_with(AUX_WINDOW_PREFIX))
        .count();

    if existing_aux_count >= MAX_AUXILIARY_WINDOWS {
        return Err(AppError::WindowLimitExceeded(format!(
            "Maximum of {MAX_AUXILIARY_WINDOWS} concurrent external reader windows reached; close one first"
        )));
    }

    let seq = AUX_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("{AUX_WINDOW_PREFIX}{seq}");
    let title = sanitize_auxiliary_title(&url, raw_title);

    let mut aux_builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title(&title)
        .inner_size(1120.0, 780.0)
        .incognito(true)
        .on_navigation(is_auxiliary_navigation_allowed)
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
        .on_download(|_webview, _event| false);
    if let Some(default_icon) = app.default_window_icon() {
        aux_builder = aux_builder
            .icon(default_icon.clone().to_owned())
            .map_err(|e| AppError::Internal(format!("Failed to attach auxiliary window icon: {e}")))?;
    }
    aux_builder
        .build()
        .map_err(|e| AppError::Internal(format!("Failed to create auxiliary reader window: {e}")))?;

    Ok(label)
}

/// Opens an external reference URL safely (AD-1 / ALTA-02):
/// 1. Validates strict public `https://` (port 443 only, `<= 8192` bytes) URL statically AND via async DNS SSRF guard.
/// 2. Pre-populates the non-blocking 10s DNS allow cache so built-in WebViews never stall on UI threads.
/// 3. Dispatches according to `ui.externalBrowserMode`:
///    - `"app_window"` (default): dedicated GPU Chromium/Brave `--app --incognito` window with
///      isolated `0700` ephemeral profile + sanitized env (`app_window` -> `system` -> `builtin` fallback)
///    - `"system"`: OS default browser via immutable system opener (operates under OS network/session perimeter; `system` -> `builtin` fallback)
///    - `"builtin"`: sandboxed, non-blocking Tauri auxiliary WebView (ZERO Tauri IPC)
pub async fn open_auxiliary_reader_window<R: Runtime>(
    app: &AppHandle<R>,
    raw_url: &str,
    raw_title: &str,
    browser_mode: &str,
    cache_dir: &Path,
) -> AppResult<String> {
    let url = validate_auxiliary_url(raw_url)?;
    let host = url
        .host_str()
        .ok_or_else(|| AppError::SsrfBlocked("Missing hostname in auxiliary window URL".into()))?;

    // Resolve DNS asynchronously (with 3s timeout) and fail closed if target resolves to private/loopback/IMDS IP
    resolve_and_pin_public_addr(host, 443).await?;
    cache_auxiliary_host_verdict(host, true);

    let mode = normalize_external_browser_mode(browser_mode).unwrap_or("app_window");

    match mode {
        "app_window" => {
            match launch_external_app_browser(&url, cache_dir) {
                Ok(browser_name) => return Ok(format!("external-app:{browser_name}")),
                Err(err @ AppError::WindowLimitExceeded(_)) => return Err(err),
                Err(err) => {
                    tracing::warn!(error = %err, "app_window browser unavailable, falling back to system browser");
                }
            }
            match launch_system_browser(&url) {
                Ok(opener) => return Ok(format!("external-system:{opener}")),
                Err(err @ AppError::WindowLimitExceeded(_)) => return Err(err),
                Err(err) => {
                    tracing::warn!(error = %err, "system browser unavailable, falling back to built-in WebView");
                }
            }
            open_builtin_auxiliary_webview(app, url, raw_title)
        }
        "system" => {
            match launch_system_browser(&url) {
                Ok(opener) => return Ok(format!("external-system:{opener}")),
                Err(err @ AppError::WindowLimitExceeded(_)) => return Err(err),
                Err(err) => {
                    tracing::warn!(error = %err, "system browser unavailable, falling back to built-in WebView");
                }
            }
            open_builtin_auxiliary_webview(app, url, raw_title)
        }
        _ => open_builtin_auxiliary_webview(app, url, raw_title),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use tempfile::TempDir;

    #[test]
    fn main_navigation_lock_allows_only_tauri_and_exact_core_port() {
        let port = 43210;

        assert!(is_main_navigation_allowed(
            &Url::parse("tauri://localhost/index.html").unwrap(),
            port
        ));
        assert!(is_main_navigation_allowed(
            &Url::parse("http://127.0.0.1:43210/").unwrap(),
            port
        ));
        assert!(is_main_navigation_allowed(
            &Url::parse("http://127.0.0.1:43210/_auth/bootstrap?nonce=abc").unwrap(),
            port
        ));
        // Sandboxed Split-View Source Reader <iframe sandbox="" srcdoc="..."> subframes on WebKitGTK
        assert!(is_main_navigation_allowed(
            &Url::parse("about:srcdoc").unwrap(),
            port
        ));
        assert!(is_main_navigation_allowed(
            &Url::parse("about:blank").unwrap(),
            port
        ));

        // Non-exact about: URIs and dangerous schemes MUST remain blocked
        assert!(!is_main_navigation_allowed(
            &Url::parse("about:srcdoc?x=1").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("about:blank#frag").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("about:config").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("data:text/html,<h1>evil</h1>").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("javascript:alert(1)").unwrap(),
            port
        ));

        // Different loopback port MUST be blocked (no 127.0.0.1:* wildcard!)
        assert!(!is_main_navigation_allowed(
            &Url::parse("http://127.0.0.1:11434/").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("http://127.0.0.1:8081/v1/models").unwrap(),
            port
        ));
        // External sites, file://, javascript:, credentials MUST be blocked
        assert!(!is_main_navigation_allowed(
            &Url::parse("https://example.com/").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("file:///etc/passwd").unwrap(),
            port
        ));
        assert!(!is_main_navigation_allowed(
            &Url::parse("http://user:pass@127.0.0.1:43210/").unwrap(),
            port
        ));
    }

    #[test]
    fn auxiliary_url_filter_enforces_strict_https_443_length_cap_and_blocks_ssrf() {
        assert!(validate_auxiliary_url("https://docs.rs/tauri/latest/tauri/").is_ok());
        assert!(validate_auxiliary_url("https://93.184.216.34:443/article").is_ok());

        // BAIXA-02: Oversized URL must be rejected before OS execve/CreateProcessW
        let huge_url = format!("https://example.com/{}", "a".repeat(MAX_AUXILIARY_URL_BYTES));
        assert_eq!(
            validate_auxiliary_url(&huge_url).unwrap_err().code(),
            "ERR_SSRF_BLOCKED"
        );

        for bad in [
            // ALTA-02: plaintext HTTP and non-443 HTTPS ports MUST be rejected
            "http://93.184.216.34/article",
            "http://docs.rs/tauri/",
            "https://docs.rs:8443/tauri/",
            "https://93.184.216.34:8080/article",
            // Private / loopback / IMDS / reserved / forbidden schemes / RFC 9637 3fff::/20
            "https://127.0.0.1/",
            "https://localhost/",
            "https://169.254.169.254/latest/meta-data/",
            "https://192.168.1.50/",
            "https://10.0.0.1/",
            "https://[::1]/",
            "https://[fe80::1]/",
            "https://[2001::1]/",
            "https://[3fff::1]/",
            "https://[5f00::1]/",
            "https://[64:ff9b::127.0.0.1]/",
            "https://router.home.arpa/",
            "https://printer.local/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>xss</h1>",
            "https://user:secret@example.com/",
        ] {
            let err = validate_auxiliary_url(bad).unwrap_err();
            assert_eq!(
                err.code(),
                "ERR_SSRF_BLOCKED",
                "expected ERR_SSRF_BLOCKED for {bad}"
            );
        }
    }

    #[test]
    fn auxiliary_on_navigation_performs_fail_closed_dns_ssrf_check_and_tracker_filter() {
        let public_url = Url::parse("https://rebind.example/page").unwrap();

        // 0. Exact about:blank subframe allowed without DNS; non-exact rejected
        assert!(is_auxiliary_navigation_allowed_with_resolver(
            &Url::parse("about:blank").unwrap(),
            |_, _| panic!("about:blank must not invoke DNS")
        ));
        assert!(!is_auxiliary_navigation_allowed_with_resolver(
            &Url::parse("about:blank#evil").unwrap(),
            |_, _| panic!("non-exact about:blank must not invoke DNS")
        ));

        // 0b. Ad/tracker iframe rejected in O(1) before DNS
        assert!(!is_auxiliary_navigation_allowed_with_resolver(
            &Url::parse("https://securepubads.g.doubleclick.net/gampad/ads").unwrap(),
            |_, _| panic!("tracker host must be dropped before DNS")
        ));
        assert!(is_blocked_tracker_host("doubleclick.net"));
        assert!(is_blocked_tracker_host("tpc.googlesyndication.com"));
        assert!(!is_blocked_tracker_host("notdoubleclick.net"));
        assert!(!is_blocked_tracker_host("en.wikipedia.org"));

        // 1. Public DNS IP passes
        assert!(is_auxiliary_navigation_allowed_with_resolver(
            &public_url,
            |_, port| Ok(vec![SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
                port
            )])
        ));

        // 2. DNS resolving to loopback/RFC1918/IMDS MUST fail closed
        assert!(!is_auxiliary_navigation_allowed_with_resolver(
            &public_url,
            |_, port| Ok(vec![
                SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), port),
                SocketAddr::new(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)), port),
            ])
        ));

        // 3. DNS error or empty resolution MUST fail closed
        assert!(!is_auxiliary_navigation_allowed_with_resolver(
            &public_url,
            |_, _| Err(std::io::Error::other("nxdomain"))
        ));
        assert!(!is_auxiliary_navigation_allowed_with_resolver(
            &public_url,
            |_, _| Ok(vec![])
        ));

        // 4. Plaintext HTTP redirect rejected even if DNS returns public IP
        let http_url = Url::parse("http://rebind.example/page").unwrap();
        assert!(!is_auxiliary_navigation_allowed_with_resolver(
            &http_url,
            |_, port| Ok(vec![SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
                port
            )])
        ));
    }

    #[test]
    fn auxiliary_dns_cache_serves_prepopulated_host_with_short_ttl() {
        assert!(AUX_DNS_CACHE_ALLOW_TTL <= Duration::from_secs(10));

        cache_auxiliary_host_verdict("cached-fast.example.invalid", true);
        let url = Url::parse("https://cached-fast.example.invalid/article").unwrap();
        let started = Instant::now();
        assert!(is_auxiliary_navigation_allowed(&url));
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "cached host check must return instantly without blocking"
        );

        cache_auxiliary_host_verdict("cached-denied.example.invalid", false);
        let denied_url = Url::parse("https://cached-denied.example.invalid/").unwrap();
        assert!(!is_auxiliary_navigation_allowed(&denied_url));
    }

    #[test]
    fn bounded_dns_resolver_fails_closed_on_timeout_without_hanging() {
        let started = Instant::now();
        let verdict = resolve_host_bounded_with_timeout(
            "slow-timeout-test.example.invalid",
            443,
            Duration::from_millis(60),
            |_, _| {
                std::thread::sleep(Duration::from_millis(250));
                Ok(vec![SocketAddr::new(
                    IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
                    443,
                )])
            },
        );
        assert_eq!(verdict, None, "slow DNS must time out fail-closed");
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "bounded DNS timeout must return promptly"
        );
    }

    #[test]
    fn sanitize_auxiliary_title_formats_domain_safely() {
        let u = Url::parse("https://www.rust-lang.org/learn").unwrap();
        assert_eq!(
            sanitize_auxiliary_title(&u, "Injected\nTitle"),
            "[External Source] www.rust-lang.org"
        );
    }

    #[test]
    fn chromium_app_args_and_sanitized_env_block_secret_dmabuf_and_relative_ld_paths() {
        let u = validate_auxiliary_url("https://en.wikipedia.org/wiki/Rust").unwrap();
        let args = build_chromium_app_args(&u, Path::new("/tmp/deepevil-aux-profile"));
        let arg_strs: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().to_string())
            .collect();

        assert_eq!(arg_strs[0], "--app=https://en.wikipedia.org/wiki/Rust");
        assert!(arg_strs.contains(&"--incognito".to_string()));
        assert!(arg_strs.contains(&"--new-window".to_string()));
        assert!(arg_strs.contains(&"--no-first-run".to_string()));
        assert!(arg_strs.contains(&"--user-data-dir=/tmp/deepevil-aux-profile".to_string()));

        let fake_env: HashMap<&str, &str> = HashMap::from([
            ("WAYLAND_DISPLAY", "wayland-1"),
            ("DISPLAY", ":0"),
            ("HOME", "/home/tester"),
            ("LANG", "en_US.UTF-8"),
            ("DEEPEVIL_SESSION_TOKEN", "super-secret-token"),
            ("LLAMA_API_KEY", "secret-llama-key"),
            ("OPENAI_API_KEY", "sk-secret"),
            ("DEEPEVIL_EGRESS_PROXY", "http://127.0.0.1:49999"),
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
            ("XDG_CURRENT_DESKTOP", "KDE"),
            ("QT_QPA_PLATFORMTHEME", "kde"),
            ("LD_PRELOAD", "/tmp/evil.so"),
            ("APPIMAGE", "/home/tester/Applications/DeepEvil.AppImage"),
            (
                "APPIMAGE_ORIG_LD_LIBRARY_PATH",
                ":/usr/lib::.:relative/dir:/opt/cuda/lib64:",
            ),
        ]);

        let sanitized = build_sanitized_browser_env(|k| fake_env.get(k).map(OsString::from));
        let keys: Vec<&str> = sanitized.iter().map(|(k, _)| *k).collect();

        assert!(keys.contains(&"WAYLAND_DISPLAY"));
        assert!(keys.contains(&"DISPLAY"));
        assert!(keys.contains(&"HOME"));
        assert!(keys.contains(&"LANG"));
        assert!(keys.contains(&"LD_LIBRARY_PATH"));
        // BAIXA-01: Empty `::` and relative `.`/`relative/dir` entries MUST be stripped
        assert_eq!(
            sanitized
                .iter()
                .find(|(k, _)| *k == "LD_LIBRARY_PATH")
                .map(|(_, v)| v.to_string_lossy().to_string()),
            Some("/usr/lib:/opt/cuda/lib64".to_string())
        );

        for forbidden in [
            "DEEPEVIL_SESSION_TOKEN",
            "LLAMA_API_KEY",
            "OPENAI_API_KEY",
            "DEEPEVIL_EGRESS_PROXY",
            "WEBKIT_DISABLE_DMABUF_RENDERER",
            "XDG_CURRENT_DESKTOP",
            "QT_QPA_PLATFORMTHEME",
            "LD_PRELOAD",
            "APPIMAGE",
            "APPDIR",
        ] {
            assert!(
                !keys.contains(&forbidden),
                "forbidden env var '{forbidden}' leaked into external browser child env"
            );
        }
    }

    #[test]
    fn external_spawn_slot_enforces_cooldown_and_max_concurrency() {
        static TEST_REAPERS: AtomicUsize = AtomicUsize::new(0);
        let last = Mutex::new(None);

        let g1 = try_acquire_external_spawn_slot(
            &TEST_REAPERS,
            &last,
            Duration::from_millis(120),
            2,
        )
        .expect("first slot must succeed");

        // Immediate second call within cooldown must be rate-limited
        let err_rate = try_acquire_external_spawn_slot(
            &TEST_REAPERS,
            &last,
            Duration::from_millis(120),
            2,
        )
        .err()
        .expect("burst within cooldown must fail");
        assert_eq!(err_rate.code(), "ERR_WINDOW_LIMIT_EXCEEDED");

        // Zero cooldown allows second active slot up to max=2, then rejects third
        let g2 = try_acquire_external_spawn_slot(&TEST_REAPERS, &last, Duration::ZERO, 2)
            .expect("second slot within cap");
        let err_cap = try_acquire_external_spawn_slot(&TEST_REAPERS, &last, Duration::ZERO, 2)
            .err()
            .expect("third concurrent slot must fail");
        assert_eq!(err_cap.code(), "ERR_WINDOW_LIMIT_EXCEEDED");

        drop(g1);
        drop(g2);
        assert_eq!(TEST_REAPERS.load(Ordering::Acquire), 0);
    }

    #[cfg(unix)]
    #[test]
    fn immutable_executable_verification_allows_owner_symlink_rejects_suid_and_writable_ancestors() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let tmp = TempDir::new().expect("tempdir");
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o755)).unwrap();

        let uid = fs::symlink_metadata(tmp.path()).unwrap().uid();
        let opt_dir = tmp.path().join("opt");
        let app_dir = opt_dir.join("browser");
        let bin_dir = tmp.path().join("bin");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        for d in [&opt_dir, &app_dir, &bin_dir] {
            fs::set_permissions(d, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let target_bin = app_dir.join("brave");
        fs::write(&target_bin, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&target_bin, fs::Permissions::from_mode(0o755)).unwrap();

        // 1. Valid owner-owned symlink (mode 0777 on Linux) -> 0755 target MUST pass (ALTA-01 fix)
        let link_bin = bin_dir.join("brave-browser");
        std::os::unix::fs::symlink(&target_bin, &link_bin).unwrap();
        let resolved = verify_immutable_executable_with_policy(&link_bin, Some(uid), Some(tmp.path()));
        assert_eq!(resolved, Some(fs::canonicalize(&target_bin).unwrap()));

        // 2. SUID bit (0o4755) on target MUST be rejected
        fs::set_permissions(&target_bin, fs::Permissions::from_mode(0o4755)).unwrap();
        assert!(
            verify_immutable_executable_with_policy(&link_bin, Some(uid), Some(tmp.path()))
                .is_none(),
            "SUID executable must be rejected"
        );
        fs::set_permissions(&target_bin, fs::Permissions::from_mode(0o755)).unwrap();

        // 3. Group-writable intermediate ancestor directory (`opt/` = 0o775) MUST be rejected
        fs::set_permissions(&opt_dir, fs::Permissions::from_mode(0o775)).unwrap();
        assert!(
            verify_immutable_executable_with_policy(&link_bin, Some(uid), Some(tmp.path()))
                .is_none(),
            "group-writable ancestor directory must be rejected"
        );
        fs::set_permissions(&opt_dir, fs::Permissions::from_mode(0o755)).unwrap();

        // 4. Symlinked intermediate directory MUST be rejected
        let sym_parent = tmp.path().join("sym-opt");
        std::os::unix::fs::symlink(&opt_dir, &sym_parent).unwrap();
        let via_sym_dir = sym_parent.join("browser").join("brave");
        assert!(
            verify_immutable_executable_with_policy(&via_sym_dir, Some(uid), Some(tmp.path()))
                .is_none(),
            "intermediate symlink directory must be rejected"
        );
    }

    #[test]
    fn ephemeral_profile_dir_enforces_0700_rejects_symlink_and_cleans_stale() {
        let tmp = TempDir::new().expect("tempdir");
        let cache = tmp.path().join("cache");
        let profile = prepare_ephemeral_browser_profile_dir(&cache).expect("profile dir");
        assert!(profile.is_dir());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let cache_mode = fs::symlink_metadata(&cache).unwrap().permissions().mode() & 0o777;
            let mode = fs::symlink_metadata(&profile).unwrap().permissions().mode() & 0o777;
            assert_eq!(cache_mode, 0o700, "cache dir must be 0700");
            assert_eq!(mode, 0o700, "ephemeral profile dir must be 0700");
        }

        // Stale dir from another PID should be removed, current PID preserved when include_current_pid=false
        let stale = cache.join("aux-browser-999999");
        fs::create_dir_all(&stale).unwrap();
        let unrelated = cache.join("keep-me");
        fs::create_dir_all(&unrelated).unwrap();

        cleanup_stale_aux_browser_profiles(&cache, false);
        assert!(!stale.exists(), "stale aux-browser dir must be cleaned");
        assert!(profile.exists(), "current PID profile must remain while running");
        assert!(unrelated.exists(), "unrelated cache dir must never be touched");

        // Non-private cache_dir (0o755) must be skipped by cleanup_stale_aux_browser_profiles (MÉDIA-03)
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let stale2 = cache.join("aux-browser-888888");
            fs::create_dir_all(&stale2).unwrap();
            fs::set_permissions(&cache, fs::Permissions::from_mode(0o755)).unwrap();
            cleanup_stale_aux_browser_profiles(&cache, true);
            assert!(stale2.exists(), "cleanup must refuse non-0700 cache dir");
            fs::set_permissions(&cache, fs::Permissions::from_mode(0o700)).unwrap();
            let _ = fs::remove_dir_all(&stale2);
        }

        cleanup_stale_aux_browser_profiles(&cache, true);
        assert!(!profile.exists(), "current PID profile must be cleaned on exit");
        assert!(unrelated.exists());

        #[cfg(unix)]
        {
            let sym_cache = tmp.path().join("sym-cache");
            std::os::unix::fs::symlink(&cache, &sym_cache).unwrap();
            let err = prepare_ephemeral_browser_profile_dir(&sym_cache).unwrap_err();
            assert_eq!(err.code(), "ERR_PATH_SYMLINK_REJECTED");
        }
    }
}
