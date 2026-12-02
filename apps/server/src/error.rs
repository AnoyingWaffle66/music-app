//! Errors returned to clients as `{ "error": { "kind", "message", "field"? } }`.

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

#[derive(Debug)]
pub enum ApiError {
    /// Missing, unknown or revoked device token.
    Unauthorized,
    /// A pairing code that's wrong, used or expired.
    InvalidPairingCode,
    /// Too many wrong pairing codes; all codes were cancelled.
    RateLimited(String),
    NotFound(String),
    /// A request value that doesn't pass validation. `field` names it, so
    /// the client can show the message next to the right input.
    Invalid { field: Option<&'static str>, message: String },
    /// Search, matching or downloading failed (sent as the apps' own
    /// online error, `{ kind, message }`, under `online`).
    Online(music_core::online::OnlineError),
    Internal(String),
}

impl ApiError {
    pub fn invalid(field: &'static str, message: impl Into<String>) -> Self {
        Self::Invalid { field: Some(field), message: message.into() }
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Internal(format!("Database error: {}", error))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, kind, message, field) = match self {
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "This device isn't paired with the server (or was removed from it).".to_string(),
                None,
            ),
            Self::InvalidPairingCode => (
                StatusCode::UNAUTHORIZED,
                "invalidPairingCode",
                "That pairing code is wrong or expired. Get a new one from the server.".to_string(),
                None,
            ),
            Self::RateLimited(message) => (StatusCode::TOO_MANY_REQUESTS, "rateLimited", message, None),
            Self::NotFound(message) => (StatusCode::NOT_FOUND, "notFound", message, None),
            Self::Invalid { field, message } => (StatusCode::UNPROCESSABLE_ENTITY, "invalid", message, field),
            Self::Online(error) => {
                let body = json!({ "error": { "kind": "online", "message": error.to_string(), "online": error } });
                return (StatusCode::BAD_GATEWAY, Json(body)).into_response();
            }
            Self::Internal(message) => {
                eprintln!("Internal error: {}", message);
                (StatusCode::INTERNAL_SERVER_ERROR, "internal", message, None)
            }
        };

        let mut error = json!({ "kind": kind, "message": message });

        if let Some(field) = field {
            error["field"] = json!(field);
        }

        (status, Json(json!({ "error": error }))).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;
