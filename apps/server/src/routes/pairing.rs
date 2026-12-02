use std::{sync::Arc, time::Duration};

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};

use crate::{
    auth::{self, CurrentDevice},
    db::Device,
    error::{ApiError, ApiResult},
    now_ms, AppState,
};

/// Wrong codes allowed within [`FAILURE_WINDOW_MS`] before every code is
/// cancelled. With 31^8 possible codes and a 10-minute lifetime, guessing
/// one is hopeless anyway; this stops anyone from trying for long.
pub const MAX_FAILED_ATTEMPTS: usize = 20;
const FAILURE_WINDOW_MS: i64 = 10 * 60 * 1000;
/// Slows down each wrong guess (not in tests, which make many on purpose).
const FAILURE_DELAY: Duration = if cfg!(test) { Duration::ZERO } else { Duration::from_millis(300) };
const MAX_DEVICE_NAME_CHARS: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    code: String,
    device_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    device_id: String,
    /// Sent once; the server only keeps its hash.
    token: String,
    server_id: String,
    server_name: String,
}

pub fn check_device_name(name: &str) -> ApiResult<String> {
    let name = name.trim();

    if name.is_empty() || name.chars().count() > MAX_DEVICE_NAME_CHARS {
        return Err(ApiError::invalid(
            "deviceName",
            format!("Name this device (up to {} characters).", MAX_DEVICE_NAME_CHARS),
        ));
    }

    Ok(name.to_string())
}

/// Trades a pairing code for a device token.
pub async fn pair(State(state): State<Arc<AppState>>, Json(request): Json<PairRequest>) -> ApiResult<Json<PairResponse>> {
    let name = check_device_name(&request.device_name)?;
    let code = auth::normalize_code(&request.code);
    let now = now_ms();

    if !state.db.take_pairing_code(&auth::hash_secret(&code), now)? {
        let locked_out = {
            let mut failures = state.pairing_failures.lock().unwrap_or_else(|p| p.into_inner());
            failures.retain(|&at| now - at < FAILURE_WINDOW_MS);
            failures.push(now);

            let locked_out = failures.len() >= MAX_FAILED_ATTEMPTS;
            if locked_out {
                failures.clear();
            }
            locked_out
        };

        if locked_out {
            state.db.clear_pairing_codes()?;
            eprintln!("Too many wrong pairing codes: all pairing codes were cancelled.");
            return Err(ApiError::RateLimited(
                "Too many wrong codes. All pairing codes were cancelled; get a new one from the server.".into(),
            ));
        }

        tokio::time::sleep(FAILURE_DELAY).await;
        return Err(ApiError::InvalidPairingCode);
    }

    let token = auth::new_token();
    let device = Device {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        created_at: now,
        last_seen_at: now,
    };

    state.db.add_device(&device, &auth::hash_secret(&token))?;
    println!("Paired a new device: {}", device.name);

    Ok(Json(PairResponse {
        device_id: device.id,
        token,
        server_id: state.server_id.clone(),
        server_name: state.config.name.clone(),
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    code: String,
    /// Unix ms.
    expires_at: i64,
}

/// A paired device makes a code so another device can pair.
pub async fn create_code(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> ApiResult<Json<PairingCode>> {
    let (code, expires_at) = auth::create_pairing_code(&state)?;
    Ok(Json(PairingCode { code, expires_at }))
}
