//! Playlists, likes and deleted songs.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use music_core::track::Track;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    auth::CurrentDevice,
    collections::{self, ImportResult, LikedTrack, Playlist},
    error::{ApiError, ApiResult},
    trash, AppState,
};

type AppStateRef = State<Arc<AppState>>;

/// Runs blocking work (database and file moves) off the async workers.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> ApiResult<T> + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| ApiError::Internal(error.to_string()))?
}

#[derive(Serialize)]
pub struct Collections {
    playlists: Vec<Playlist>,
    likes: Vec<LikedTrack>,
}

/// Playlists and likes in one request, for loading.
pub async fn all(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Collections>> {
    blocking(move || {
        Ok(Json(Collections { playlists: collections::playlists(&state.db)?, likes: collections::likes(&state.db)? }))
    })
    .await
}

pub async fn playlists(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Vec<Playlist>>> {
    blocking(move || collections::playlists(&state.db).map(Json)).await
}

#[derive(Deserialize)]
pub struct NewPlaylist {
    name: String,
    description: Option<String>,
}

pub async fn create(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<NewPlaylist>) -> ApiResult<(StatusCode, Json<Playlist>)> {
    blocking(move || collections::create_playlist(&state.db, &body.name, body.description))
        .await
        .map(|playlist| (StatusCode::CREATED, Json(playlist)))
}

#[derive(Deserialize)]
pub struct Rename {
    name: String,
}

pub async fn rename(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>, Json(body): Json<Rename>) -> ApiResult<Json<Playlist>> {
    blocking(move || collections::rename_playlist(&state.db, &id, &body.name).map(Json)).await
}

pub async fn delete(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<StatusCode> {
    blocking(move || collections::delete_playlist(&state.db, &id)).await.map(|_| StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTracks {
    track_ids: Vec<String>,
}

pub async fn add_tracks(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>, Json(body): Json<AddTracks>) -> ApiResult<Json<Playlist>> {
    blocking(move || collections::add_tracks(&state.db, &id, &body.track_ids).map(Json)).await
}

pub async fn remove_entry(
    _d: CurrentDevice,
    State(state): AppStateRef,
    Path((id, entry_id)): Path<(String, String)>,
) -> ApiResult<Json<Playlist>> {
    blocking(move || collections::remove_entry(&state.db, &id, &entry_id).map(Json)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveEntry {
    to_index: i64,
}

pub async fn move_entry(
    _d: CurrentDevice,
    State(state): AppStateRef,
    Path((id, entry_id)): Path<(String, String)>,
    Json(body): Json<MoveEntry>,
) -> ApiResult<Json<Playlist>> {
    blocking(move || collections::move_entry(&state.db, &id, &entry_id, body.to_index).map(Json)).await
}

#[derive(Deserialize)]
pub struct ImportPlaylists {
    playlists: Vec<Playlist>,
}

/// Adds a device's playlists, keeping ids; ones the server has are skipped.
pub async fn import(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<ImportPlaylists>) -> ApiResult<Json<ImportResult>> {
    blocking(move || collections::import_playlists(&state.db, body.playlists).map(Json)).await
}

pub async fn likes(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Vec<LikedTrack>>> {
    blocking(move || collections::likes(&state.db).map(Json)).await
}

pub async fn like(_d: CurrentDevice, State(state): AppStateRef, Path(track_id): Path<String>) -> ApiResult<Json<Vec<LikedTrack>>> {
    blocking(move || collections::set_liked(&state.db, &track_id, true).map(Json)).await
}

pub async fn unlike(_d: CurrentDevice, State(state): AppStateRef, Path(track_id): Path<String>) -> ApiResult<Json<Vec<LikedTrack>>> {
    blocking(move || collections::set_liked(&state.db, &track_id, false).map(Json)).await
}

#[derive(Deserialize)]
pub struct ImportLikes {
    likes: Vec<LikedTrack>,
}

pub async fn import_likes(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<ImportLikes>) -> ApiResult<Json<Vec<LikedTrack>>> {
    blocking(move || collections::like_tracks(&state.db, body.likes).map(Json)).await
}

#[derive(Deserialize)]
pub struct ReplaceIds {
    /// Old id → new id.
    changes: HashMap<String, String>,
}

#[derive(Serialize)]
pub struct Changed {
    changed: bool,
}

pub async fn replace_track_ids(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<ReplaceIds>) -> ApiResult<Json<Changed>> {
    blocking(move || collections::replace_track_ids(&state.db, &body.changes).map(|changed| Json(Changed { changed }))).await
}

// ---------- Deleted songs ----------

/// Moves the song to the server's trash and lists it as deleted.
pub async fn delete_track(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    blocking(move || trash::delete_song(&state, &id).map(Json)).await
}

pub async fn deleted(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Vec<Value>>> {
    blocking(move || trash::deleted_songs(&state).map(Json)).await
}

pub async fn forget(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<StatusCode> {
    blocking(move || trash::forget(&state, &id)).await.map(|_| StatusCode::NO_CONTENT)
}

pub async fn restore(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<Json<Track>> {
    blocking(move || trash::restore(&state, &id).map(Json)).await
}
