//! Spotify: the server's connection (handed over by a device that logged
//! in) and imports, which the server runs.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use music_core::{
    online::OnlineTrack,
    spotify::{SpotifyGrant, SpotifyLibrary, SpotifyStatus, SpotifyUser},
};

use crate::{
    auth::CurrentDevice,
    error::ApiResult,
    settings::{self, SettingsPatch},
    spotify_import::{self, ImportItem, ImportState, ImportSummary, Selection},
    AppState,
};

type AppStateRef = State<Arc<AppState>>;

pub async fn status(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<SpotifyStatus>> {
    Ok(Json(state.spotify.status().await?))
}

/// Takes over a Spotify login made on a device. The device logs in (only a
/// browser can) and hands its refresh token here.
pub async fn connect(_d: CurrentDevice, State(state): AppStateRef, Json(grant): Json<SpotifyGrant>) -> ApiResult<Json<SpotifyUser>> {
    let client_id = grant.client_id.clone();
    let user = state.spotify.adopt(grant).await?;

    // Remembered for the next login, on any device.
    let patch = SettingsPatch { spotify_client_id: Some(Some(client_id)), ..SettingsPatch::default() };
    let _ = settings::update(&state.db, patch, &state.config.data_dir);

    Ok(Json(user))
}

pub async fn disconnect(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<StatusCode> {
    state.spotify.disconnect().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn library(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<SpotifyLibrary>> {
    Ok(Json(state.spotify.library().await?))
}

pub async fn import_state(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<ImportState>> {
    Ok(Json(spotify_import::import_state(&state)?))
}

/// Reads the selection from Spotify and queues what's missing. Answers once
/// Spotify has been read (big libraries take a while).
pub async fn start(_d: CurrentDevice, State(state): AppStateRef, Json(selection): Json<Selection>) -> ApiResult<Json<ImportSummary>> {
    Ok(Json(spotify_import::start(&state, selection).await?))
}

pub async fn retry(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<Json<ImportItem>> {
    Ok(Json(spotify_import::retry(&state, &id)?))
}

pub async fn choose(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>, Json(online): Json<OnlineTrack>) -> ApiResult<Json<ImportItem>> {
    Ok(Json(spotify_import::choose(&state, &id, online)?))
}

pub async fn skip(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<StatusCode> {
    spotify_import::skip(&state, &id)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn clear_finished(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<StatusCode> {
    spotify_import::clear_finished(&state)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn cancel_all(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<StatusCode> {
    spotify_import::cancel_all(&state)?;
    Ok(StatusCode::NO_CONTENT)
}
