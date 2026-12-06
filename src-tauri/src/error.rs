use serde::Serialize;
use thiserror::Error;

/// Canonical domain error types mapped 1:1 to ARCHITECTURE-SPINE.md error codes.
#[derive(Debug, Error)]
pub enum AppError {
    #[error("Outbound target blocked by SSRF guard: {0}")]
    SsrfBlocked(String),

    #[error("Catalog namespace/reference forbidden: {0}")]
    CatalogNamespaceForbidden(String),

    #[error("Invalid catalog schema: {0}")]
    CatalogInvalidSchema(String),

    #[error("Runtime release URL forbidden: {0}")]
    RuntimeUrlForbidden(String),

    #[error("Unsafe archive member path rejected: {0}")]
    RuntimeArchivePathForbidden(String),

    #[error("SHA-256 verification failed: {0}")]
    Sha256Mismatch(String),

    #[error("Session authentication failed: {0}")]
    AuthInvalidSession(String),

    #[error("llama-server failed mandatory 401 auth enforcement probe: {0}")]
    LlamaAuthNotEnforced(String),

    #[error("llama-server GPU OOM fallback exhausted: {0}")]
    LlamaOomFallback(String),

    #[error("llama-server unavailable: {0}")]
    LlamaUnavailable(String),

    #[error("DeepEvil Core Worker unavailable: {0}")]
    CoreWorkerUnavailable(String),

    #[error("Lightpanda runtime unavailable: {0}")]
    LightpandaUnavailable(String),

    #[error("Lightpanda requires loopback SSRF egress proxy: {0}")]
    LightpandaEgressProxyRequired(String),

    #[error("Invalid configuration value: {0}")]
    InvalidConfig(String),

    #[error("Invalid filesystem path: {0}")]
    InvalidPath(String),

    #[error("Symbolic link rejected for sensitive path: {0}")]
    PathSymlinkRejected(String),

    #[error("Model download cancelled: {0}")]
    DownloadCancelled(String),

    #[error("Model download failed: {0}")]
    DownloadFailed(String),

    #[error("Auxiliary window concurrency limit reached: {0}")]
    WindowLimitExceeded(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Serialization error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("Internal error: {0}")]
    Internal(String),
}

impl AppError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::SsrfBlocked(_) => "ERR_SSRF_BLOCKED",
            Self::CatalogNamespaceForbidden(_) => "ERR_CATALOG_NAMESPACE_FORBIDDEN",
            Self::CatalogInvalidSchema(_) => "ERR_CATALOG_INVALID_SCHEMA",
            Self::RuntimeUrlForbidden(_) => "ERR_RUNTIME_URL_FORBIDDEN",
            Self::RuntimeArchivePathForbidden(_) => "ERR_RUNTIME_ARCHIVE_PATH_FORBIDDEN",
            Self::Sha256Mismatch(_) => "ERR_SHA256_MISMATCH",
            Self::AuthInvalidSession(_) => "ERR_AUTH_INVALID_SESSION",
            Self::LlamaAuthNotEnforced(_) => "ERR_LLAMA_AUTH_NOT_ENFORCED",
            Self::LlamaOomFallback(_) => "ERR_LLAMA_OOM_FALLBACK",
            Self::LlamaUnavailable(_) => "ERR_LLAMA_UNAVAILABLE",
            Self::CoreWorkerUnavailable(_) => "ERR_CORE_WORKER_UNAVAILABLE",
            Self::LightpandaUnavailable(_) => "ERR_LIGHTPANDA_UNAVAILABLE",
            Self::LightpandaEgressProxyRequired(_) => "ERR_LIGHTPANDA_EGRESS_PROXY_REQUIRED",
            Self::InvalidConfig(_) => "ERR_INVALID_CONFIG",
            Self::InvalidPath(_) => "ERR_INVALID_PATH",
            Self::PathSymlinkRejected(_) => "ERR_PATH_SYMLINK_REJECTED",
            Self::DownloadCancelled(_) => "ERR_DOWNLOAD_CANCELLED",
            Self::DownloadFailed(_) => "ERR_DOWNLOAD_FAILED",
            Self::WindowLimitExceeded(_) => "ERR_WINDOW_LIMIT_EXCEEDED",
            Self::Io(_) => "ERR_IO",
            Self::Serde(_) => "ERR_SERDE",
            Self::Internal(_) => "ERR_INTERNAL",
        }
    }
}

#[derive(Serialize)]
struct SerializedAppError<'a> {
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'a str>,
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let payload = SerializedAppError {
            code: self.code(),
            message: self.to_string(),
            detail: None,
        };
        payload.serialize(serializer)
    }
}

pub type AppResult<T> = Result<T, AppError>;
