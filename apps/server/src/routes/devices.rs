use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};

use super::pairing::check_device_name;
use crate::{
    auth::CurrentDevice,
    db::Device,
    error::{ApiError, ApiResult},
    AppState,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    #[serde(flatten)]
    device: Device,
    /// The device making the request.
    current: bool,
}

pub async fn list(CurrentDevice(me): CurrentDevice, State(state): State<Arc<AppState>>) -> ApiResult<Json<Vec<DeviceView>>> {
    let devices = state
        .db
        .devices()?
        .into_iter()
        .map(|device| DeviceView { current: device.id == me.id, device })
        .collect();

    Ok(Json(devices))
}

#[derive(Deserialize)]
pub struct RenameRequest {
    name: String,
}

pub async fn rename_current(
    CurrentDevice(me): CurrentDevice,
    State(state): State<Arc<AppState>>,
    Json(request): Json<RenameRequest>,
) -> ApiResult<Json<DeviceView>> {
    let name = check_device_name(&request.name)?;
    state.db.rename_device(&me.id, &name)?;

    Ok(Json(DeviceView { device: Device { name, ..me }, current: true }))
}

/// Revokes a device's access. A device may remove itself (unpairing).
pub async fn remove(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    if state.db.remove_device(&id)? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::NotFound("No such device.".into()))
    }
}
