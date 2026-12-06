use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::process::Command;
use url::Url;

use crate::error::{AppError, AppResult};
use crate::supervisor::{
    apply_host_ld_library_path, resolve_immutable_binary, terminate_child_gracefully,
};

pub const TRUSTED_SYSTEM_LIGHTPANDA_PATHS: &[&str] =
    &["/usr/bin/lightpanda", "/usr/local/bin/lightpanda"];

const CANARY_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LightpandaStatus {
    pub available: bool,
    pub binary_path: Option<String>,
    pub egress_proxy_configured: bool,
}

/// Validates that `egress_proxy_url` is strictly a loopback `http://[user:pass@]127.0.0.1:<port>` URL (ALTA-01).
pub fn validate_egress_proxy_url(raw: &str) -> AppResult<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::LightpandaEgressProxyRequired(
            "Empty or malformed DEEPEVIL_EGRESS_PROXY URL".into(),
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|_| {
        AppError::LightpandaEgressProxyRequired(format!(
            "Malformed DEEPEVIL_EGRESS_PROXY URL: {trimmed}"
        ))
    })?;

    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || parsed.port().is_none()
        || (parsed.path() != "" && parsed.path() != "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(AppError::LightpandaEgressProxyRequired(
            "DEEPEVIL_EGRESS_PROXY must be strictly http://[creds@]127.0.0.1:<port>".into(),
        ));
    }

    Ok(parsed)
}

/// Resolves Lightpanda ONLY from immutable root-owned system paths or verified XDG bin dir.
pub fn resolve_lightpanda_binary(xdg_bin_dir: &Path) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "lightpanda.exe"
    } else {
        "lightpanda"
    };
    resolve_immutable_binary(TRUSTED_SYSTEM_LIGHTPANDA_PATHS, xdg_bin_dir, bin_name)
}

pub fn probe_lightpanda_status(xdg_bin_dir: &Path, egress_proxy_configured: bool) -> LightpandaStatus {
    let bin = resolve_lightpanda_binary(xdg_bin_dir);
    let available = bin.is_some() && egress_proxy_configured;
    LightpandaStatus {
        available,
        binary_path: bin.map(|p| p.to_string_lossy().to_string()),
        egress_proxy_configured,
    }
}

/// Startup canary test proving Lightpanda traffic routes through `egress_proxy` and gets
/// blocked with `403 ERR_SSRF_BLOCKED` (NOT `407` auth failure!) rather than hitting loopback directly (AD-5 / ALTA-01).
pub async fn verify_lightpanda_egress_canary(
    lightpanda_bin: &Path,
    egress_proxy_url: &str,
    ssrf_blocked_counter: Arc<AtomicU64>,
) -> AppResult<()> {
    let parsed_proxy = validate_egress_proxy_url(egress_proxy_url)?;
    let validated_proxy_str = parsed_proxy.as_str();

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let canary_port = listener.local_addr()?.port();
    let direct_hit = Arc::new(AtomicBool::new(false));
    let direct_hit_clone = Arc::clone(&direct_hit);

    let canary_task = tokio::spawn(async move {
        if let Ok((mut s, _)) = listener.accept().await {
            direct_hit_clone.store(true, Ordering::SeqCst);
            let _ = s
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nCANARY_LEAKED")
                .await;
        }
    });

    let before_ssrf_blocks = ssrf_blocked_counter.load(Ordering::Relaxed);
    let canary_url = format!("http://127.0.0.1:{canary_port}/canary");

    let mut cmd = Command::new(lightpanda_bin);
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HTTP_PROXY", validated_proxy_str)
        .env("HTTPS_PROXY", validated_proxy_str)
        .env("http_proxy", validated_proxy_str)
        .env("https_proxy", validated_proxy_str)
        .env("ALL_PROXY", validated_proxy_str)
        .env("all_proxy", validated_proxy_str)
        .env("NO_PROXY", "")
        .env("no_proxy", "")
        .args(["fetch", "--dump", &canary_url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    apply_host_ld_library_path(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| {
        canary_task.abort();
        AppError::LightpandaUnavailable(format!("Failed to spawn Lightpanda canary: {e}"))
    })?;

    let wait_res = tokio::time::timeout(CANARY_TIMEOUT, child.wait()).await;
    if wait_res.is_err() {
        terminate_child_gracefully(&mut child, Duration::from_millis(500)).await;
        canary_task.abort();
        return Err(AppError::LightpandaUnavailable(
            "Lightpanda canary timed out before confirming proxy enforcement".into(),
        ));
    }

    canary_task.abort();

    if direct_hit.load(Ordering::SeqCst) {
        return Err(AppError::SsrfBlocked(
            "Lightpanda bypassed egress proxy and reached loopback canary directly".into(),
        ));
    }

    // ALTA-01: Must observe an authenticated `403 ERR_SSRF_BLOCKED` hit on `ssrf_blocked_counter`
    // (a `407` auth rejection will NOT increment `ssrf_blocked_counter`).
    let after_ssrf_blocks = ssrf_blocked_counter.load(Ordering::Relaxed);
    if after_ssrf_blocks <= before_ssrf_blocks {
        return Err(AppError::LightpandaEgressProxyRequired(
            "Lightpanda canary did not register a verified 403 SSRF block on egress_proxy".into(),
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::egress_proxy::EgressProxyHandle;

    #[test]
    fn validate_egress_proxy_url_strictly_parses_loopback_http() {
        assert!(validate_egress_proxy_url("http://deepevil:secret@127.0.0.1:43210").is_ok());
        assert!(validate_egress_proxy_url("http://127.0.0.1:8080/").is_ok());

        for bad in [
            "http://evil.example/?x=127.0.0.1:8080",
            "http://127.0.0.1.evil.com:8080",
            "https://127.0.0.1:8080",
            "http://127.0.0.1",
            "http://192.168.1.50:8080",
            "http://127.0.0.1:8080/path",
            "http://127.0.0.1:8080?q=1",
        ] {
            let err = validate_egress_proxy_url(bad).unwrap_err();
            assert_eq!(
                err.code(),
                "ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED",
                "expected proxy URL rejection for {bad}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn canary_fails_when_proxy_returns_407_and_passes_only_on_403_ssrf_block() {
        use base64::Engine;
        use std::os::unix::fs::PermissionsExt;
        use tempfile::TempDir;

        let token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let proxy = EgressProxyHandle::start(token.into()).await.unwrap();
        let expected_creds = format!("deepevil:{token}");
        let auth_b64 = base64::engine::general_purpose::STANDARD.encode(&expected_creds);

        let tmp = TempDir::new().unwrap();
        let fake_lp = tmp.path().join("fake-lightpanda.sh");

        // Script 1: sends an unauthenticated request to HTTP_PROXY (triggers 407, NOT 403)
        // Uses bash /dev/tcp built-in so the Rust unit test has zero external runtime deps in CI.
        std::fs::write(
            &fake_lp,
            "#!/bin/bash\n\
             set -eu\n\
             proxy=\"${HTTP_PROXY#http://}\"\n\
             proxy=\"${proxy#*@}\"\n\
             proxy=\"${proxy%%/*}\"\n\
             port=\"${proxy##*:}\"\n\
             exec 3<>\"/dev/tcp/127.0.0.1/${port}\"\n\
             printf 'GET http://127.0.0.1:80/canary HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n' >&3\n\
             read -r -t 2 _ <&3 || true\n\
             exec 3>&-\n\
             exit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_lp, std::fs::Permissions::from_mode(0o700)).unwrap();

        let err = verify_lightpanda_egress_canary(
            &fake_lp,
            &proxy.proxy_url(),
            proxy.ssrf_blocked_counter(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.code(),
            "ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED",
            "407 auth failure must NEVER satisfy Lightpanda canary"
        );
        assert_eq!(proxy.auth_rejected_count(), 1);
        assert_eq!(proxy.ssrf_blocked_count(), 0);

        // Script 2: authenticates with Proxy-Authorization and targets the canary URL (triggers 403)
        let fake_lp_ok = tmp.path().join("fake-lightpanda-ok.sh");
        let script_ok = format!(
            "#!/bin/bash\n\
             set -eu\n\
             proxy=\"${{HTTP_PROXY#http://}}\"\n\
             creds=\"${{proxy%%@*}}\"\n\
             hostport=\"${{proxy#*@}}\"\n\
             hostport=\"${{hostport%%/*}}\"\n\
             port=\"${{hostport##*:}}\"\n\
             target=\"${{!#}}\"\n\
             [ \"${{creds}}\" = \"{expected_creds}\" ] || exit 2\n\
             exec 3<>\"/dev/tcp/127.0.0.1/${{port}}\"\n\
             printf 'GET %s HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nProxy-Authorization: Basic %s\\r\\n\\r\\n' \"${{target}}\" \"{auth_b64}\" >&3\n\
             read -r -t 2 _ <&3 || true\n\
             exec 3>&-\n\
             exit 1\n"
        );
        std::fs::write(&fake_lp_ok, script_ok).unwrap();
        std::fs::set_permissions(&fake_lp_ok, std::fs::Permissions::from_mode(0o700)).unwrap();

        verify_lightpanda_egress_canary(
            &fake_lp_ok,
            &proxy.proxy_url(),
            proxy.ssrf_blocked_counter(),
        )
        .await
        .expect("Authenticated 403 SSRF block on egress_proxy MUST satisfy Lightpanda canary");
        assert_eq!(proxy.ssrf_blocked_count(), 1);
    }
}
