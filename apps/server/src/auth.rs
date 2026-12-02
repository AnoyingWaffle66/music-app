//! Device pairing and tokens.
//!
//! There are no accounts: the server is the account, and every paired device
//! has full access. A device pairs by sending a one-time code (printed by
//! the server, or made by an already paired device) and gets a random token
//! back. Only hashes of codes and tokens are stored.

use std::sync::Arc;

use axum::{extract::FromRequestParts, http::request::Parts};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

use crate::{db::Device, error::ApiError, now_ms, AppState};

/// Easy to read aloud and type: no 0/O, 1/I/L.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH: usize = 8;
pub const PAIRING_CODE_TTL_MS: i64 = 10 * 60 * 1000;

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the OS random number generator failed");
    bytes
}

/// A new device token: 256 random bits.
pub fn new_token() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<32>())
}

pub fn hash_secret(secret: &str) -> String {
    blake3::hash(secret.as_bytes()).to_hex().to_string()
}

/// A new pairing code, as stored (no separator). Shown with [`format_code`].
pub fn new_pairing_code() -> String {
    // 256 is not a multiple of the alphabet's size, so reject the top of the
    // range rather than favour the first letters.
    let limit = 256 - 256 % CODE_ALPHABET.len();
    let mut code = String::with_capacity(CODE_LENGTH);

    while code.len() < CODE_LENGTH {
        for byte in random_bytes::<16>() {
            if (byte as usize) < limit && code.len() < CODE_LENGTH {
                code.push(CODE_ALPHABET[byte as usize % CODE_ALPHABET.len()] as char);
            }
        }
    }

    code
}

/// `ABCD-EFGH`.
pub fn format_code(code: &str) -> String {
    let (first, second) = code.split_at(code.len() / 2);
    format!("{}-{}", first, second)
}

/// Accepts codes typed in any case, with or without the dash or spaces.
pub fn normalize_code(input: &str) -> String {
    input
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// Creates a pairing code valid for [`PAIRING_CODE_TTL_MS`]. Returns it
/// formatted, with its expiry (Unix ms).
pub fn create_pairing_code(state: &AppState) -> Result<(String, i64), ApiError> {
    let code = new_pairing_code();
    let expires_at = now_ms() + PAIRING_CODE_TTL_MS;

    state.db.add_pairing_code(&hash_secret(&code), expires_at)?;

    Ok((format_code(&code), expires_at))
}

/// The device making the request, from its `Authorization: Bearer` token.
/// Handlers that take this reject unpaired requests with 401.
pub struct CurrentDevice(pub Device);

impl FromRequestParts<Arc<AppState>> for CurrentDevice {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Arc<AppState>) -> Result<Self, Self::Rejection> {
        let token = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .ok_or(ApiError::Unauthorized)?;

        state
            .db
            .device_by_token(&hash_secret(token), now_ms())?
            .map(CurrentDevice)
            .ok_or(ApiError::Unauthorized)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_use_the_alphabet_and_normalize_back() {
        for _ in 0..100 {
            let code = new_pairing_code();
            assert_eq!(code.len(), CODE_LENGTH);
            assert!(code.bytes().all(|b| CODE_ALPHABET.contains(&b)));

            let typed = format_code(&code).to_lowercase().replace('-', " - ");
            assert_eq!(normalize_code(&typed), code);
        }
    }

    #[test]
    fn tokens_are_unique() {
        assert_ne!(new_token(), new_token());
        assert_eq!(new_token().len(), 43);
    }
}
