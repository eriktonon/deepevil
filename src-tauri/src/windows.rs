use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use url::Url;

use crate::egress_proxy::{
    assert_safe_outbound_url, is_public_global_ip, normalize_hostname, resolve_and_pin_public_addr,
};
use crate::error::{AppError, AppResult};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const AUX_WINDOW_PREFIX: &str = "reader-aux-";
pub const MAX_AUXILIARY_WINDOWS: usize = 3;

static AUX_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);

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
/// - Passes full SSRF outbound validation (`assert_safe_outbound_url`)
/// - Strictly requires `https://` scheme (no cleartext `http://` downgrade)
/// - Strictly requires default port `443` (`url.port().is_none() || url.port() == Some(443)`)
pub fn validate_auxiliary_url(raw_url: &str) -> AppResult<Url> {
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

/// Pure testable `.on_navigation` guard for auxiliary windows: enforces `validate_auxiliary_url`
/// AND validates every resolved IP from `resolve_fn` fail-closed against `is_public_global_ip`.
pub fn is_auxiliary_navigation_allowed_with_resolver<F>(url: &Url, resolve_fn: F) -> bool
where
    F: FnOnce(&str, u16) -> std::io::Result<Vec<SocketAddr>>,
{
    let Ok(validated) = validate_auxiliary_url(url.as_str()) else {
        return false;
    };

    let Some(raw_host) = validated.host_str() else {
        return false;
    };
    let clean_host = normalize_hostname(raw_host);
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

/// Synchronous `.on_navigation` guard executing `ToSocketAddrs` DNS SSRF validation fail-closed (ALTA-02).
pub fn is_auxiliary_navigation_allowed(url: &Url) -> bool {
    is_auxiliary_navigation_allowed_with_resolver(url, |host, port| {
        (host, port).to_socket_addrs().map(|iter| iter.collect())
    })
}

/// Produces a sanitized `[Fonte Externa] <domain>` window title stripping control/bidi chars.
pub fn sanitize_auxiliary_title(url: &Url, _raw_title: &str) -> String {
    let raw_domain = url.host_str().unwrap_or("externo");
    let clean_domain: String = raw_domain
        .chars()
        .filter(|c| !c.is_control() && !is_bidi_override(*c))
        .take(96)
        .collect();
    let domain = if clean_domain.is_empty() {
        "externo"
    } else {
        clean_domain.as_str()
    };
    format!("[Fonte Externa] {domain}")
}

fn is_bidi_override(c: char) -> bool {
    matches!(
        c as u32,
        0x202A..=0x202E | 0x2066..=0x2069 | 0x200E | 0x200F | 0x061C
    )
}

/// Opens an isolated, unprivileged auxiliary reader window (`reader-aux-*`) (AD-1 / ALTA-02):
/// - Validates strict public `https://` (port 443 only) URL statically AND via async DNS SSRF guard
/// - Enforces concurrency cap (`<= 3` concurrent auxiliary windows)
/// - Isolated ephemeral cookie jar (`.incognito(true)`)
/// - ZERO Tauri IPC capabilities (not matched by `"windows": ["main"]`)
/// - Revalidates every redirect via `.on_navigation` WITH fail-closed DNS SSRF check
/// - Denies popups (`.on_new_window(Deny)`) and file downloads (`.on_download(false)`)
pub async fn open_auxiliary_reader_window<R: Runtime>(
    app: &AppHandle<R>,
    raw_url: &str,
    raw_title: &str,
) -> AppResult<String> {
    let url = validate_auxiliary_url(raw_url)?;
    let host = url
        .host_str()
        .ok_or_else(|| AppError::SsrfBlocked("Missing hostname in auxiliary window URL".into()))?;

    // Resolve DNS and fail closed if target points to private/loopback/IMDS IP
    resolve_and_pin_public_addr(host, 443).await?;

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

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
    fn auxiliary_url_filter_enforces_strict_https_443_and_blocks_ssrf() {
        assert!(validate_auxiliary_url("https://docs.rs/tauri/latest/tauri/").is_ok());
        assert!(validate_auxiliary_url("https://93.184.216.34:443/article").is_ok());

        for bad in [
            // ALTA-02: plaintext HTTP and non-443 HTTPS ports MUST be rejected
            "http://93.184.216.34/article",
            "http://docs.rs/tauri/",
            "https://docs.rs:8443/tauri/",
            "https://93.184.216.34:8080/article",
            // Private / loopback / IMDS / reserved / forbidden schemes
            "https://127.0.0.1/",
            "https://localhost/",
            "https://169.254.169.254/latest/meta-data/",
            "https://192.168.1.50/",
            "https://10.0.0.1/",
            "https://[::1]/",
            "https://[fe80::1]/",
            "https://[2001::1]/",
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
    fn auxiliary_on_navigation_performs_fail_closed_dns_ssrf_check() {
        let public_url = Url::parse("https://rebind.example/page").unwrap();

        // 1. Public DNS IP passes
        assert!(is_auxiliary_navigation_allowed_with_resolver(
            &public_url,
            |_, port| Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), port)])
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
            |_, port| Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), port)])
        ));
    }

    #[test]
    fn sanitize_auxiliary_title_formats_domain_safely() {
        let u = Url::parse("https://www.rust-lang.org/learn").unwrap();
        assert_eq!(
            sanitize_auxiliary_title(&u, "Injected\nTitle"),
            "[Fonte Externa] www.rust-lang.org"
        );
    }
}
