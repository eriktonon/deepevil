use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use url::Url;

use crate::error::{AppError, AppResult};

const MAX_HEADER_BYTES: usize = 16 * 1024;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(3);

const FORBIDDEN_HOSTNAMES: &[&str] = &[
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "host.docker.internal",
    "gateway.docker.internal",
    "metadata.google.internal",
    "metadata.azure.internal",
    "home.arpa",
    "metadata",
    "instance-data",
];

const FORBIDDEN_HOST_SUFFIXES: &[&str] = &[
    ".localhost",
    ".local",
    ".internal",
    ".localdomain",
    ".home.arpa",
    ".lan",
    ".corp",
];

pub fn normalize_hostname(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

pub fn is_forbidden_hostname(raw: &str) -> bool {
    let host = normalize_hostname(raw);
    if host.is_empty() {
        return true;
    }
    if FORBIDDEN_HOSTNAMES.contains(&host.as_str()) {
        return true;
    }
    FORBIDDEN_HOST_SUFFIXES.iter().any(|s| host.ends_with(s))
}

/// Returns `true` ONLY for globally routable public IPv4 addresses (RFC 6890 fail-closed).
pub fn is_public_global_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    if a == 0 {
        return false; // 0.0.0.0/8 (This network)
    }
    if a == 10 {
        return false; // 10.0.0.0/8 (RFC 1918)
    }
    if a == 100 && (64..=127).contains(&b) {
        return false; // 100.64.0.0/10 (CGNAT RFC 6598)
    }
    if a == 127 {
        return false; // 127.0.0.0/8 (Loopback)
    }
    if a == 169 && b == 254 {
        return false; // 169.254.0.0/16 (Link-local / Cloud IMDS 169.254.169.254)
    }
    if a == 172 && (16..=31).contains(&b) {
        return false; // 172.16.0.0/12 (RFC 1918)
    }
    if a == 192 && b == 0 && c == 0 {
        return false; // 192.0.0.0/24 (IETF Protocol Assignments RFC 6890)
    }
    if a == 192 && b == 0 && c == 2 {
        return false; // 192.0.2.0/24 (TEST-NET-1 RFC 5737)
    }
    if a == 192 && b == 88 && c == 99 {
        return false; // 192.88.99.0/24 (6to4 Relay Anycast RFC 7526)
    }
    if a == 192 && b == 168 {
        return false; // 192.168.0.0/16 (RFC 1918)
    }
    if a == 198 && (b == 18 || b == 19) {
        return false; // 198.18.0.0/15 (Benchmarking RFC 2544)
    }
    if a == 198 && b == 51 && c == 100 {
        return false; // 198.51.100.0/24 (TEST-NET-2 RFC 5737)
    }
    if a == 203 && b == 0 && c == 113 {
        return false; // 203.0.113.0/24 (TEST-NET-3 RFC 5737)
    }
    if a >= 224 {
        return false; // 224.0.0.0/4 Multicast & 240.0.0.0/4 Reserved/Broadcast
    }
    true
}

/// Returns `true` ONLY for globally routable public IPv6 addresses (RFC 6890 + RFC 8215 + Teredo + NAT64 + ULA).
pub fn is_public_global_ipv6(ip: Ipv6Addr) -> bool {
    let w = ip.segments();

    // :: (unspecified) & ::1 (loopback)
    if ip.is_unspecified() || ip.is_loopback() {
        return false;
    }

    // IPv4-mapped ::ffff:0:0/96
    if w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0xffff {
        let v4 = Ipv4Addr::new(
            (w[6] >> 8) as u8,
            (w[6] & 0xff) as u8,
            (w[7] >> 8) as u8,
            (w[7] & 0xff) as u8,
        );
        return is_public_global_ipv4(v4);
    }

    // IPv4-translated ::ffff:0:0:0/96
    if w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0xffff && w[5] == 0 {
        let v4 = Ipv4Addr::new(
            (w[6] >> 8) as u8,
            (w[6] & 0xff) as u8,
            (w[7] >> 8) as u8,
            (w[7] & 0xff) as u8,
        );
        return is_public_global_ipv4(v4);
    }

    // Deprecated IPv4-compatible ::/96
    if w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0 {
        let v4 = Ipv4Addr::new(
            (w[6] >> 8) as u8,
            (w[6] & 0xff) as u8,
            (w[7] >> 8) as u8,
            (w[7] & 0xff) as u8,
        );
        return is_public_global_ipv4(v4);
    }

    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) — block unconditionally against NAT64 SSRF
    if w[0] == 0x0064 && w[1] == 0xff9b && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0 {
        return false;
    }

    // Local-Use IPv4/IPv6 Translation 64:ff9b:1::/48 (RFC 8215)
    if w[0] == 0x0064 && w[1] == 0xff9b && w[2] == 0x0001 {
        return false;
    }

    // Discard-Only 100::/64 (RFC 6666)
    if w[0] == 0x0100 && w[1] == 0 && w[2] == 0 && w[3] == 0 {
        return false;
    }

    // Teredo tunneling 2001::/32 (RFC 4380)
    if w[0] == 0x2001 && w[1] == 0x0000 {
        return false;
    }

    // Benchmarking 2001:2::/48 (RFC 5180)
    if w[0] == 0x2001 && w[1] == 0x0002 && w[2] == 0x0000 {
        return false;
    }

    // ORCHID 2001:10::/28 (RFC 4843) & ORCHIDv2 2001:20::/28 (RFC 7343)
    if w[0] == 0x2001 && ((w[1] & 0xfff0) == 0x0010 || (w[1] & 0xfff0) == 0x0020) {
        return false;
    }

    // Documentation 2001:db8::/32 (RFC 3849)
    if w[0] == 0x2001 && w[1] == 0x0db8 {
        return false;
    }

    // 6to4 2002::/16 (RFC 3056 / deprecated RFC 7526)
    if w[0] == 0x2002 {
        return false;
    }

    // Unique Local Address (ULA) fc00::/7
    if (w[0] & 0xfe00) == 0xfc00 {
        return false;
    }

    // Link-Local fe80::/10
    if (w[0] & 0xffc0) == 0xfe80 {
        return false;
    }

    // Deprecated Site-Local fec0::/10
    if (w[0] & 0xffc0) == 0xfec0 {
        return false;
    }

    // Multicast ff00::/8
    if (w[0] & 0xff00) == 0xff00 {
        return false;
    }

    // Documentation 3fff::/20 (RFC 9637)
    if w[0] == 0x3fff && (w[1] & 0xf000) == 0x0000 {
        return false;
    }

    // Strict Global Unicast allowlist 2000::/3 (blocks unallocated/reserved space such as 5f00::/16)
    (w[0] & 0xe000) == 0x2000
}

pub fn is_public_global_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_global_ipv4(v4),
        IpAddr::V6(v6) => is_public_global_ipv6(v6),
    }
}

/// Static SSRF validation for any outbound URL (used by `egress_proxy`, `windows`, and `downloader`).
pub fn assert_safe_outbound_url(raw_url: &str) -> AppResult<Url> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::SsrfBlocked(
            "Outbound URL is empty or contains control characters".into(),
        ));
    }

    let parsed = Url::parse(trimmed)
        .map_err(|_| AppError::SsrfBlocked(format!("Malformed outbound URL: {raw_url}")))?;

    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(AppError::SsrfBlocked(format!(
            "Blocked non-HTTP(S) protocol: {}",
            parsed.scheme()
        )));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::SsrfBlocked(
            "Embedded credentials in outbound URL are forbidden".into(),
        ));
    }

    let raw_host = parsed
        .host_str()
        .ok_or_else(|| AppError::SsrfBlocked("Outbound URL missing hostname".into()))?;
    let host = normalize_hostname(raw_host);

    if is_forbidden_hostname(&host) {
        return Err(AppError::SsrfBlocked(format!(
            "Forbidden internal/reserved hostname: {host}"
        )));
    }

    // Strip IPv6 zone ID if present (e.g. fe80::1%eth0)
    let ip_candidate = host.split('%').next().unwrap_or(&host);
    if let Ok(ip) = ip_candidate.parse::<IpAddr>() {
        if !is_public_global_ip(ip) {
            return Err(AppError::SsrfBlocked(format!(
                "Private or reserved IP literal blocked: {ip}"
            )));
        }
    }

    Ok(parsed)
}

/// Resolves DNS ONCE, validates EVERY returned A/AAAA record against `is_public_global_ip`,
/// and returns a pinned `SocketAddr` to connect directly (eliminating DNS rebinding TOCTOU).
pub async fn resolve_and_pin_public_addr(host: &str, port: u16) -> AppResult<SocketAddr> {
    let clean_host = normalize_hostname(host);
    if is_forbidden_hostname(&clean_host) {
        return Err(AppError::SsrfBlocked(format!(
            "Forbidden hostname: {clean_host}"
        )));
    }

    let ip_candidate = clean_host.split('%').next().unwrap_or(&clean_host);
    if let Ok(ip) = ip_candidate.parse::<IpAddr>() {
        if !is_public_global_ip(ip) {
            return Err(AppError::SsrfBlocked(format!(
                "Private/reserved IP blocked: {ip}"
            )));
        }
        return Ok(SocketAddr::new(ip, port));
    }

    let lookup = tokio::time::timeout(
        DNS_LOOKUP_TIMEOUT,
        tokio::net::lookup_host((clean_host.as_str(), port)),
    )
    .await
    .map_err(|_| {
        AppError::SsrfBlocked(format!(
            "DNS resolution timed out after {}s for {clean_host}",
            DNS_LOOKUP_TIMEOUT.as_secs()
        ))
    })?;

    let addrs: Vec<SocketAddr> = lookup
        .map_err(|e| AppError::SsrfBlocked(format!("DNS resolution failed for {clean_host}: {e}")))?
        .collect();

    if addrs.is_empty() {
        return Err(AppError::SsrfBlocked(format!(
            "DNS returned zero records for {clean_host}"
        )));
    }

    for addr in &addrs {
        if !is_public_global_ip(addr.ip()) {
            return Err(AppError::SsrfBlocked(format!(
                "DNS rebinding / SSRF blocked: {clean_host} resolved to private/reserved IP {}",
                addr.ip()
            )));
        }
    }

    // Prefer IPv4 when available, otherwise first validated IPv6
    let chosen = addrs
        .iter()
        .find(|a| a.is_ipv4())
        .copied()
        .unwrap_or(addrs[0]);
    Ok(chosen)
}

#[cfg(test)]
#[derive(Clone)]
struct TestUpstreamOverride {
    host: String,
    pinned_addr: SocketAddr,
}

#[derive(Clone)]
struct ProxyState {
    expected_basic_header: Arc<String>,
    auth_rejected_count: Arc<AtomicU64>,
    ssrf_blocked_count: Arc<AtomicU64>,
    #[cfg(test)]
    test_override: Option<TestUpstreamOverride>,
}

/// Running loopback SSRF-enforcing HTTP/1.1 + CONNECT egress proxy (AD-5).
pub struct EgressProxyHandle {
    port: u16,
    token: String,
    auth_rejected_count: Arc<AtomicU64>,
    ssrf_blocked_count: Arc<AtomicU64>,
    shutdown_tx: watch::Sender<bool>,
}

impl EgressProxyHandle {
    /// Starts the proxy bound exclusively to `127.0.0.1:0` (ephemeral port).
    pub async fn start(auth_token: String) -> AppResult<Self> {
        Self::start_inner(
            auth_token,
            #[cfg(test)]
            None,
        )
        .await
    }

    #[cfg(test)]
    async fn start_with_test_upstream(
        auth_token: String,
        allowed_host: &str,
        upstream_addr: SocketAddr,
    ) -> AppResult<Self> {
        Self::start_inner(
            auth_token,
            Some(TestUpstreamOverride {
                host: normalize_hostname(allowed_host),
                pinned_addr: upstream_addr,
            }),
        )
        .await
    }

    async fn start_inner(
        auth_token: String,
        #[cfg(test)] test_override: Option<TestUpstreamOverride>,
    ) -> AppResult<Self> {
        if auth_token.len() < 32 {
            return Err(AppError::AuthInvalidSession(
                "Egress proxy token requires >= 32 characters of entropy".into(),
            ));
        }

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();

        let creds = format!("deepevil:{auth_token}");
        let encoded = base64::engine::general_purpose::STANDARD.encode(creds.as_bytes());
        let expected_basic_header = Arc::new(format!("Basic {encoded}"));
        let auth_rejected_count = Arc::new(AtomicU64::new(0));
        let ssrf_blocked_count = Arc::new(AtomicU64::new(0));
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let state = ProxyState {
            expected_basic_header,
            auth_rejected_count: Arc::clone(&auth_rejected_count),
            ssrf_blocked_count: Arc::clone(&ssrf_blocked_count),
            #[cfg(test)]
            test_override,
        };

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, _peer)) => {
                                let st = state.clone();
                                tokio::spawn(async move {
                                    let _ = handle_client(stream, st).await;
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        });

        Ok(Self {
            port,
            token: auth_token,
            auth_rejected_count,
            ssrf_blocked_count,
            shutdown_tx,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn proxy_url(&self) -> String {
        format!("http://deepevil:{}@127.0.0.1:{}", self.token, self.port)
    }

    /// Total rejected requests (`407` auth + `403` SSRF).
    pub fn blocked_count(&self) -> u64 {
        self.auth_rejected_count() + self.ssrf_blocked_count()
    }

    /// Count of requests rejected with `407 Proxy Authentication Required`.
    pub fn auth_rejected_count(&self) -> u64 {
        self.auth_rejected_count.load(Ordering::Relaxed)
    }

    /// Count of authenticated requests blocked with `403 ERR_SSRF_BLOCKED`.
    pub fn ssrf_blocked_count(&self) -> u64 {
        self.ssrf_blocked_count.load(Ordering::Relaxed)
    }

    /// Dedicated atomic counter incremented EXCLUSIVELY on `403 ERR_SSRF_BLOCKED` (ALTA-01).
    pub fn ssrf_blocked_counter(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.ssrf_blocked_count)
    }

    pub fn auth_rejected_counter(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.auth_rejected_count)
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

impl Drop for EgressProxyHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn verify_proxy_auth(provided: Option<&str>, expected: &str) -> bool {
    let Some(val) = provided else {
        return false;
    };
    let a = val.trim().as_bytes();
    let b = expected.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

fn is_allowed_egress_port(port: u16) -> bool {
    port == 80 || port == 443
}

fn parse_connect_authority(authority: &str) -> Option<(String, u16)> {
    let trimmed = authority.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('@') {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        let port_str = rest[end + 1..].strip_prefix(':')?;
        let port = port_str.parse::<u16>().ok()?;
        Some((host.to_string(), port))
    } else {
        let (host, port_str) = trimmed.rsplit_once(':')?;
        if host.is_empty() || host.contains(':') {
            return None;
        }
        let port = port_str.parse::<u16>().ok()?;
        Some((host.to_string(), port))
    }
}

async fn resolve_target(state: &ProxyState, host: &str, port: u16) -> AppResult<SocketAddr> {
    #[cfg(not(test))]
    let _ = state;
    if !is_allowed_egress_port(port) {
        return Err(AppError::SsrfBlocked(format!(
            "Egress proxy only allows ports 80 and 443; blocked port {port}"
        )));
    }

    #[cfg(test)]
    if let Some(ref ov) = state.test_override {
        if normalize_hostname(host) == ov.host {
            return Ok(ov.pinned_addr);
        }
    }

    resolve_and_pin_public_addr(host, port).await
}

async fn write_error_response(
    stream: &mut TcpStream,
    status_line: &str,
    extra_header: Option<&str>,
    body: &str,
) {
    let mut resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(hdr) = extra_header {
        resp.push_str(hdr);
        resp.push_str("\r\n");
    }
    resp.push_str("\r\n");
    resp.push_str(body);
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// RFC 9110 §5.6.2 `tchar` check for strict ASCII HTTP token validation (method & header names).
fn is_http_tchar(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

fn is_valid_http_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(is_http_tchar)
}

/// Validates raw header block against bare `\r`, bare `\n`, `\0`, and illegal control bytes (ALTA-03).
fn has_strict_crlf_and_safe_controls(raw: &[u8]) -> bool {
    let mut i = 0;
    while i < raw.len() {
        let b = raw[i];
        match b {
            0x00 => return false,
            b'\r' => {
                if i + 1 >= raw.len() || raw[i + 1] != b'\n' {
                    return false; // Bare CR rejected
                }
                i += 2;
                continue;
            }
            b'\n' => {
                return false; // Bare LF rejected (valid CRLF always advances by 2 above)
            }
            b'\t' => {}
            0x01..=0x1f | 0x7f => return false,
            _ => {}
        }
        i += 1;
    }
    true
}

fn is_standard_hop_by_hop(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "proxy-authorization"
            | "proxy-connection"
            | "connection"
            | "keep-alive"
            | "upgrade"
            | "te"
            | "trailer"
            | "transfer-encoding"
    )
}

async fn handle_client(mut client: TcpStream, state: ProxyState) -> AppResult<()> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];

    let header_end = loop {
        let n = match tokio::time::timeout(HEADER_READ_TIMEOUT, client.read(&mut tmp)).await {
            Ok(Ok(0)) => return Ok(()),
            Ok(Ok(n)) => n,
            Ok(Err(_)) | Err(_) => return Ok(()),
        };
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() > MAX_HEADER_BYTES {
            write_error_response(
                &mut client,
                "431 Request Header Fields Too Large",
                None,
                "Headers too large",
            )
            .await;
            return Ok(());
        }
    };

    let header_bytes = &buf[..header_end];
    let leftover = &buf[header_end + 4..];

    // ALTA-03: Strict framing & control-char rejection before parsing
    if !has_strict_crlf_and_safe_controls(header_bytes) {
        write_error_response(
            &mut client,
            "400 Bad Request",
            None,
            "Illegal control character or bare CR/LF in request headers",
        )
        .await;
        return Ok(());
    }

    let header_str = match std::str::from_utf8(header_bytes) {
        Ok(s) => s,
        Err(_) => {
            write_error_response(&mut client, "400 Bad Request", None, "Invalid UTF-8 headers")
                .await;
            return Ok(());
        }
    };

    let mut lines = header_str.split("\r\n");
    let Some(request_line) = lines.next() else {
        write_error_response(&mut client, "400 Bad Request", None, "Empty request").await;
        return Ok(());
    };

    // ALTA-03: Request-line must have exact arity of 3 single-space tokens, valid ASCII tchar+ method,
    // no control/tab chars, and HTTP/1.0 or HTTP/1.1 version strictly.
    if request_line.bytes().any(|b| b < 0x20 || b == 0x7f) {
        write_error_response(
            &mut client,
            "400 Bad Request",
            None,
            "Control character in request line",
        )
        .await;
        return Ok(());
    }
    let req_parts: Vec<&str> = request_line.split(' ').collect();
    if req_parts.len() != 3 {
        write_error_response(
            &mut client,
            "400 Bad Request",
            None,
            "Malformed request line arity",
        )
        .await;
        return Ok(());
    }
    let (method, target, version) = (req_parts[0], req_parts[1], req_parts[2]);
    if !is_valid_http_token(method) || target.is_empty() {
        write_error_response(
            &mut client,
            "400 Bad Request",
            None,
            "Invalid HTTP method or target",
        )
        .await;
        return Ok(());
    }
    if version != "HTTP/1.0" && version != "HTTP/1.1" {
        write_error_response(
            &mut client,
            "400 Bad Request",
            None,
            "Unsupported HTTP version",
        )
        .await;
        return Ok(());
    }

    let mut proxy_auth: Option<&str> = None;
    let mut raw_headers: Vec<(&str, &str)> = Vec::new();
    let mut connection_nominated: Vec<String> = Vec::new();

    for line in lines {
        if line.is_empty() {
            write_error_response(
                &mut client,
                "400 Bad Request",
                None,
                "Unexpected empty line in header block",
            )
            .await;
            return Ok(());
        }
        let Some((name, val)) = line.split_once(':') else {
            write_error_response(&mut client, "400 Bad Request", None, "Malformed header line")
                .await;
            return Ok(());
        };
        // Header field-name MUST be a strict ASCII token without whitespace
        if !is_valid_http_token(name) {
            write_error_response(
                &mut client,
                "400 Bad Request",
                None,
                "Invalid HTTP header name",
            )
            .await;
            return Ok(());
        }
        let trimmed_val = val.trim_matches(|c| c == ' ' || c == '\t');
        if trimmed_val
            .bytes()
            .any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
        {
            write_error_response(
                &mut client,
                "400 Bad Request",
                None,
                "Illegal control byte in header value",
            )
            .await;
            return Ok(());
        }

        let name_lower = name.to_ascii_lowercase();
        if name_lower == "proxy-authorization" {
            proxy_auth = Some(trimmed_val);
        } else if name_lower == "connection" {
            for token in trimmed_val.split(',') {
                let tok = token.trim().to_ascii_lowercase();
                if !tok.is_empty() {
                    connection_nominated.push(tok);
                }
            }
        }
        raw_headers.push((name, trimmed_val));
    }

    // ALTA-01: 407 increments auth_rejected_count ONLY (never ssrf_blocked_count)
    if !verify_proxy_auth(proxy_auth, &state.expected_basic_header) {
        state.auth_rejected_count.fetch_add(1, Ordering::Relaxed);
        write_error_response(
            &mut client,
            "407 Proxy Authentication Required",
            Some("Proxy-Authenticate: Basic realm=\"DeepEvil Egress\""),
            "ERR_AUTH_INVALID_SESSION",
        )
        .await;
        return Ok(());
    }

    if method.eq_ignore_ascii_case("CONNECT") {
        let Some((host, port)) = parse_connect_authority(target) else {
            write_error_response(&mut client, "400 Bad Request", None, "Invalid CONNECT target")
                .await;
            return Ok(());
        };

        let pinned = match resolve_target(&state, &host, port).await {
            Ok(addr) => addr,
            Err(err) => {
                state.ssrf_blocked_count.fetch_add(1, Ordering::Relaxed);
                write_error_response(
                    &mut client,
                    "403 Forbidden",
                    None,
                    &format!("ERR_SSRF_BLOCKED: {err}"),
                )
                .await;
                return Ok(());
            }
        };

        let mut upstream = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(pinned))
            .await
        {
            Ok(Ok(s)) => s,
            _ => {
                write_error_response(
                    &mut client,
                    "502 Bad Gateway",
                    None,
                    "Upstream connect failed",
                )
                .await;
                return Ok(());
            }
        };

        if client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await
            .is_err()
        {
            return Ok(());
        }
        if !leftover.is_empty() && upstream.write_all(leftover).await.is_err() {
            return Ok(());
        }
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        return Ok(());
    }

    // Standard HTTP proxy request (absolute-URI target)
    let parsed_url = match Url::parse(target) {
        Ok(u) if u.scheme() == "http" => u,
        _ => {
            state.ssrf_blocked_count.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut client,
                "403 Forbidden",
                None,
                "ERR_SSRF_BLOCKED: Only http:// absolute URIs or CONNECT are permitted",
            )
            .await;
            return Ok(());
        }
    };

    if !parsed_url.username().is_empty() || parsed_url.password().is_some() {
        state.ssrf_blocked_count.fetch_add(1, Ordering::Relaxed);
        write_error_response(
            &mut client,
            "403 Forbidden",
            None,
            "ERR_SSRF_BLOCKED: Credentials in URL forbidden",
        )
        .await;
        return Ok(());
    }

    let Some(host) = parsed_url.host_str() else {
        write_error_response(&mut client, "400 Bad Request", None, "Missing host").await;
        return Ok(());
    };
    let port = parsed_url.port_or_known_default().unwrap_or(80);

    let pinned = match resolve_target(&state, host, port).await {
        Ok(addr) => addr,
        Err(err) => {
            state.ssrf_blocked_count.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut client,
                "403 Forbidden",
                None,
                &format!("ERR_SSRF_BLOCKED: {err}"),
            )
            .await;
            return Ok(());
        }
    };

    let mut upstream = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(pinned)).await
    {
        Ok(Ok(s)) => s,
        _ => {
            write_error_response(
                &mut client,
                "502 Bad Gateway",
                None,
                "Upstream connect failed",
            )
            .await;
            return Ok(());
        }
    };

    let mut origin_path = parsed_url.path().to_string();
    if origin_path.is_empty() {
        origin_path.push('/');
    }
    if let Some(q) = parsed_url.query() {
        origin_path.push('?');
        origin_path.push_str(q);
    }

    // ALTA-03: Emit a single canonical `Host:` derived EXCLUSIVELY from `parsed_url`
    // and strip ALL hop-by-hop headers + Connection-nominated headers + client `Host:` headers.
    let canonical_host = if port == 80 {
        host.to_string()
    } else {
        format!("{host}:{port}")
    };

    let mut outbound = format!("{method} {origin_path} {version}\r\nHost: {canonical_host}\r\n");
    for (name, val) in raw_headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host"
            || is_standard_hop_by_hop(&lower)
            || connection_nominated.iter().any(|h| h == &lower)
        {
            continue;
        }
        outbound.push_str(name);
        outbound.push_str(": ");
        outbound.push_str(val);
        outbound.push_str("\r\n");
    }
    outbound.push_str("Connection: close\r\n\r\n");

    if upstream.write_all(outbound.as_bytes()).await.is_err() {
        return Ok(());
    }
    if !leftover.is_empty() && upstream.write_all(leftover).await.is_err() {
        return Ok(());
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn basic_auth_header(token: &str) -> String {
        let enc = base64::engine::general_purpose::STANDARD
            .encode(format!("deepevil:{token}").as_bytes());
        format!("Basic {enc}")
    }

    async fn send_raw_proxy_request(port: u16, req: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(3), s.read_to_end(&mut resp)).await;
        String::from_utf8_lossy(&resp).to_string()
    }

    #[test]
    fn ip_blocklist_covers_rfc6890_rfc8215_teredo_nat64_imds_ula_cgnat() {
        let blocked_ips = [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.0.0.1",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.5",
            "64:ff9b::127.0.0.1",
            "64:ff9b::1.1.1.1",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:2::1",
            "2001:db8::1",
            "2002:7f00:1::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "ff02::1",
        ];

        for raw in blocked_ips {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(
                !is_public_global_ip(ip),
                "Expected IP {raw} to be BLOCKED as non-public"
            );
        }

        for public_raw in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"] {
            let ip: IpAddr = public_raw.parse().unwrap();
            assert!(
                is_public_global_ip(ip),
                "Expected IP {public_raw} to be ALLOWED as public"
            );
        }

        for forbidden_host in [
            "localhost",
            "api.home.arpa",
            "printer.local",
            "db.internal",
            "router.lan",
            "intranet.corp",
            "metadata.google.internal",
        ] {
            assert!(
                is_forbidden_hostname(forbidden_host),
                "Expected hostname {forbidden_host} to be blocked"
            );
        }
    }

    #[tokio::test]
    async fn proxy_requires_407_auth_blocks_non_80_443_and_private_targets() {
        let proxy = EgressProxyHandle::start(TEST_TOKEN.into()).await.unwrap();
        let port = proxy.port();
        assert!(proxy.proxy_url().contains(&format!("127.0.0.1:{port}")));

        // 1. Missing Proxy-Authorization -> 407
        let r407 = send_raw_proxy_request(
            port,
            "GET http://1.1.1.1/ HTTP/1.1\r\nHost: 1.1.1.1\r\n\r\n",
        )
        .await;
        assert!(r407.starts_with("HTTP/1.1 407"), "got: {r407}");

        // 2. Wrong Proxy-Authorization -> 407
        let r407_bad = send_raw_proxy_request(
            port,
            &format!(
                "GET http://1.1.1.1/ HTTP/1.1\r\nHost: 1.1.1.1\r\nProxy-Authorization: {}\r\n\r\n",
                basic_auth_header("wrong_token_00000000000000000000000000")
            ),
        )
        .await;
        assert!(r407_bad.starts_with("HTTP/1.1 407"), "got: {r407_bad}");

        let auth = basic_auth_header(TEST_TOKEN);

        // 3. Non-80/443 port blocked (e.g. 11434 or 8080)
        let r_port = send_raw_proxy_request(
            port,
            &format!("CONNECT 1.1.1.1:8080 HTTP/1.1\r\nHost: 1.1.1.1:8080\r\nProxy-Authorization: {auth}\r\n\r\n"),
        )
        .await;
        assert!(r_port.starts_with("HTTP/1.1 403"), "got: {r_port}");

        // 4. Loopback 127.0.0.1, IMDS 169.254.169.254, RFC1918, Teredo, NAT64, .home.arpa blocked
        for target in [
            "127.0.0.1:80",
            "169.254.169.254:80",
            "10.0.0.1:443",
            "192.168.1.50:443",
            "[::1]:443",
            "[2001::1]:443",
            "[64:ff9b::127.0.0.1]:443",
            "service.home.arpa:443",
            "internal.local:80",
        ] {
            let resp = send_raw_proxy_request(
                port,
                &format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Authorization: {auth}\r\n\r\n"),
            )
            .await;
            assert!(
                resp.starts_with("HTTP/1.1 403") && resp.contains("ERR_SSRF_BLOCKED"),
                "expected 403 SSRF block for {target}, got: {resp}"
            );
        }

        assert_eq!(proxy.auth_rejected_count(), 2, "only 407 must bump auth_rejected_count");
        assert!(
            proxy.ssrf_blocked_count() >= 10,
            "403 SSRF blocks must bump dedicated ssrf_blocked_count"
        );
        assert_eq!(
            proxy.blocked_count(),
            proxy.auth_rejected_count() + proxy.ssrf_blocked_count()
        );
    }

    #[tokio::test]
    async fn proxy_hardened_parser_rejects_smuggling_and_canonicalizes_host_and_hop_by_hop() {
        let proxy = EgressProxyHandle::start(TEST_TOKEN.into()).await.unwrap();
        let port = proxy.port();
        let auth = basic_auth_header(TEST_TOKEN);

        // ALTA-03: Bare LF, bare CR, NUL byte, invalid method, invalid version, extra request-line tokens -> 400
        let malformed_reqs = [
            format!("GET http://1.1.1.1/ HTTP/1.1\nHost: 1.1.1.1\r\nProxy-Authorization: {auth}\r\n\r\n"),
            format!("GET http://1.1.1.1/ HTTP/1.1\rHost: 1.1.1.1\r\nProxy-Authorization: {auth}\r\n\r\n"),
            format!("GET http://1.1.1.1/ HTTP/1.1\r\nX-Evil: a\0b\r\nProxy-Authorization: {auth}\r\n\r\n"),
            format!("G@T http://1.1.1.1/ HTTP/1.1\r\nProxy-Authorization: {auth}\r\n\r\n"),
            format!("GET http://1.1.1.1/ HTTP/2.0\r\nProxy-Authorization: {auth}\r\n\r\n"),
            format!("GET http://1.1.1.1/ EXTRA HTTP/1.1\r\nProxy-Authorization: {auth}\r\n\r\n"),
        ];
        for bad in malformed_reqs {
            let resp = send_raw_proxy_request(port, &bad).await;
            assert!(
                resp.starts_with("HTTP/1.1 400"),
                "expected 400 Bad Request, got: {resp}"
            );
        }
        assert_eq!(
            proxy.ssrf_blocked_count(),
            0,
            "400 syntax errors must NOT inflate ssrf_blocked_count"
        );

        // ALTA-03: Verify hop-by-hop + Connection-nominated headers are stripped and Host is canonicalized
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = upstream.accept().await {
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let received = String::from_utf8_lossy(&buf[..n]).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{received}",
                    received.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });

        let proxy_ok = EgressProxyHandle::start_with_test_upstream(
            TEST_TOKEN.into(),
            "canonical-target.example",
            upstream_addr,
        )
        .await
        .unwrap();

        let crafted = format!(
            "GET http://canonical-target.example/check HTTP/1.1\r\n\
             Host: spoofed-evil.example\r\n\
             Proxy-Authorization: {auth}\r\n\
             Keep-Alive: timeout=5\r\n\
             Upgrade: websocket\r\n\
             TE: trailers\r\n\
             Connection: X-Custom-Hop\r\n\
             X-Custom-Hop: secret-hop\r\n\
             X-Safe-Header: kept-value\r\n\r\n"
        );
        let resp = send_raw_proxy_request(proxy_ok.port(), &crafted).await;
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "got: {resp}");
        assert!(resp.contains("Host: canonical-target.example\r\n"));
        assert!(!resp.contains("spoofed-evil.example"));
        assert!(!resp.to_ascii_lowercase().contains("keep-alive"));
        assert!(!resp.to_ascii_lowercase().contains("upgrade:"));
        assert!(!resp.to_ascii_lowercase().contains("x-custom-hop"));
        assert!(resp.contains("X-Safe-Header: kept-value"));
    }

    #[tokio::test]
    async fn proxy_forwards_validated_public_mock_and_strips_proxy_auth() {
        // Spawn a local mock HTTP server representing an external public origin
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();

        tokio::spawn(async move {
            if let Ok((mut s, _)) = upstream.accept().await {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let leaked_proxy_auth = req.to_ascii_lowercase().contains("proxy-authorization");
                let body = if leaked_proxy_auth {
                    "LEAKED_AUTH"
                } else {
                    "PUBLIC_MOCK_OK"
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });

        let proxy = EgressProxyHandle::start_with_test_upstream(
            TEST_TOKEN.into(),
            "public-mock.example",
            upstream_addr,
        )
        .await
        .unwrap();

        let auth = basic_auth_header(TEST_TOKEN);
        let resp = send_raw_proxy_request(
            proxy.port(),
            &format!(
                "GET http://public-mock.example/article HTTP/1.1\r\nHost: public-mock.example\r\nProxy-Authorization: {auth}\r\n\r\n"
            ),
        )
        .await;

        assert!(resp.starts_with("HTTP/1.1 200 OK"), "got: {resp}");
        assert!(resp.contains("PUBLIC_MOCK_OK"), "got: {resp}");
        assert!(!resp.contains("LEAKED_AUTH"));
    }

    #[tokio::test]
    async fn proxy_connect_tunnel_forwards_validated_public_mock_on_port_443() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();

        tokio::spawn(async move {
            if let Ok((mut s, _)) = upstream.accept().await {
                let mut buf = [0u8; 64];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let _ = s.write_all(b"ECHO:").await;
                let _ = s.write_all(&buf[..n]).await;
                let _ = s.shutdown().await;
            }
        });

        let proxy = EgressProxyHandle::start_with_test_upstream(
            TEST_TOKEN.into(),
            "tunnel-mock.example",
            upstream_addr,
        )
        .await
        .unwrap();

        let mut stream = TcpStream::connect(("127.0.0.1", proxy.port())).await.unwrap();
        let auth = basic_auth_header(TEST_TOKEN);
        let connect_req = format!(
            "CONNECT tunnel-mock.example:443 HTTP/1.1\r\nHost: tunnel-mock.example:443\r\nProxy-Authorization: {auth}\r\n\r\n"
        );
        stream.write_all(connect_req.as_bytes()).await.unwrap();

        let mut hdr_buf = [0u8; 128];
        let n = stream.read(&mut hdr_buf).await.unwrap();
        let hdr = String::from_utf8_lossy(&hdr_buf[..n]);
        assert!(hdr.starts_with("HTTP/1.1 200 Connection Established"), "got: {hdr}");

        stream.write_all(b"HELLO_TUNNEL").await.unwrap();
        let mut body = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(2), stream.read_to_end(&mut body)).await;
        assert_eq!(String::from_utf8_lossy(&body), "ECHO:HELLO_TUNNEL");
    }
}
