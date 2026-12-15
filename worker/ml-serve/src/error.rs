//! Error contract of `rift_ml.serve.app`. Each variant maps to the FastAPI exception
//! handler the Python sidecar would select for the equivalent exception.

use serde_json::{Value, json};

#[derive(Debug, Clone)]
pub enum ApiError {
    /// `HTTPException(503, {"code": "model_untrained", "slot": ...})`.
    Untrained(String),
    /// `FileNotFoundError` → 503 `data_unavailable`.
    DataUnavailable(String),
    /// `UnsupportedPatch` → 422 `unsupported_patch`.
    UnsupportedPatch(String),
    /// `ValueError`, `KeyError`, `IndexError`, `TypeError` → 422 `invalid_request`.
    Invalid(String),
    /// `HTTPException(404, {"code": "match_not_found"})`.
    NotFound,
    /// FastAPI request validation (`{"detail": [...]}`).
    Validation(Value),
    /// Every inference permit stayed busy past `RIFT_ML_QUEUE_TIMEOUT_MS` → 503 `overloaded`.
    Overloaded,
    /// Any exception without a registered handler (for example `AttributeError`).
    Internal(String),
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn status(&self) -> u16 {
        match self {
            ApiError::Untrained(_) | ApiError::DataUnavailable(_) | ApiError::Overloaded => 503,
            ApiError::UnsupportedPatch(_) | ApiError::Invalid(_) | ApiError::Validation(_) => 422,
            ApiError::NotFound => 404,
            ApiError::Internal(_) => 500,
        }
    }

    /// `None` means the plain-text `Internal Server Error` body.
    pub fn body(&self) -> Option<Value> {
        Some(match self {
            ApiError::Untrained(slot) => json!({"code": "model_untrained", "slot": slot}),
            ApiError::DataUnavailable(_) => {
                json!({"ok": false, "error": {"code": "data_unavailable"}})
            }
            ApiError::UnsupportedPatch(patch) => {
                json!({"ok": false, "error": {"code": "unsupported_patch", "patch": patch}})
            }
            ApiError::Invalid(_) => json!({"code": "invalid_request"}),
            ApiError::NotFound => json!({"code": "match_not_found"}),
            ApiError::Overloaded => json!({"ok": false, "error": {"code": "overloaded"}}),
            ApiError::Validation(detail) => json!({"detail": detail}),
            ApiError::Internal(_) => return None,
        })
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for ApiError {}

pub fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::Invalid(message.into())
}

pub fn internal(message: impl Into<String>) -> ApiError {
    ApiError::Internal(message.into())
}

impl From<anyhow::Error> for ApiError {
    fn from(error: anyhow::Error) -> Self {
        match error.downcast::<ApiError>() {
            Ok(api) => api,
            Err(other) => ApiError::Internal(format!("{other:#}")),
        }
    }
}
