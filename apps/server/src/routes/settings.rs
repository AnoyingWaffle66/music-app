use std::sync::Arc;

use axum::{extract::State, Json};

use crate::{
    auth::CurrentDevice,
    error::ApiResult,
    settings::{self, ServerSettings, SettingsPatch},
    AppState,
};

pub async fn get(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> ApiResult<Json<ServerSettings>> {
    Ok(Json(settings::load(&state.db)?))
}

/// Changes the settings in the body; the others are kept. Returns them all.
pub async fn update(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    Json(patch): Json<SettingsPatch>,
) -> ApiResult<Json<ServerSettings>> {
    // Validating folders touches the disk; keep it off the async workers.
    let db_state = state.clone();
    let settings = tokio::task::spawn_blocking(move || settings::update(&db_state.db, patch, &db_state.config.data_dir))
        .await
        .map_err(|error| crate::error::ApiError::Internal(error.to_string()))??;

    state.apply_library_settings(&settings);

    Ok(Json(settings))
}
