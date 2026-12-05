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

/// Tells other devices playlists or likes changed (`by`: who changed them).
fn changed<T>(state: &AppState, by: &str, result: ApiResult<T>) -> ApiResult<T> {
    if result.is_ok() {
        state.events.publish("collections", serde_json::json!({ "by": by }));
    }
    result
}

fn deleted_changed<T>(state: &AppState, result: ApiResult<T>) -> ApiResult<T> {
    if result.is_ok() {
        state.events.publish("deletedSongs", serde_json::json!({}));
    }
    result
}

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
    /// Chosen by the device for playlists made offline.
    id: Option<String>,
}

pub async fn create(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Json(body): Json<NewPlaylist>) -> ApiResult<(StatusCode, Json<Playlist>)> {
    let db = state.clone();
    let result = blocking(move || collections::create_playlist(&db.db, &body.name, body.description, body.id)).await;
    changed(&state, &d.id, result).map(|playlist| (StatusCode::CREATED, Json(playlist)))
}

#[derive(Deserialize)]
pub struct Rename {
    name: String,
}

pub async fn rename(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Path(id): Path<String>, Json(body): Json<Rename>) -> ApiResult<Json<Playlist>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::rename_playlist(&db.db, &id, &body.name).map(Json)).await)
}

pub async fn delete(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<StatusCode> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::delete_playlist(&db.db, &id)).await).map(|_| StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTracks {
    track_ids: Vec<String>,
}

pub async fn add_tracks(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Path(id): Path<String>, Json(body): Json<AddTracks>) -> ApiResult<Json<Playlist>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::add_tracks(&db.db, &id, &body.track_ids).map(Json)).await)
}

pub async fn remove_entry(
    CurrentDevice(d): CurrentDevice,
    State(state): AppStateRef,
    Path((id, entry_id)): Path<(String, String)>,
) -> ApiResult<Json<Playlist>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::remove_entry(&db.db, &id, &entry_id).map(Json)).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveEntry {
    to_index: i64,
}

pub async fn move_entry(
    CurrentDevice(d): CurrentDevice,
    State(state): AppStateRef,
    Path((id, entry_id)): Path<(String, String)>,
    Json(body): Json<MoveEntry>,
) -> ApiResult<Json<Playlist>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::move_entry(&db.db, &id, &entry_id, body.to_index).map(Json)).await)
}

#[derive(Deserialize)]
pub struct ImportPlaylists {
    playlists: Vec<Playlist>,
}

/// Adds a device's playlists, keeping ids; ones the server has are skipped.
pub async fn import(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Json(body): Json<ImportPlaylists>) -> ApiResult<Json<ImportResult>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::import_playlists(&db.db, body.playlists).map(Json)).await)
}

pub async fn likes(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Vec<LikedTrack>>> {
    blocking(move || collections::likes(&state.db).map(Json)).await
}

pub async fn like(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Path(track_id): Path<String>) -> ApiResult<Json<Vec<LikedTrack>>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::set_liked(&db.db, &track_id, true).map(Json)).await)
}

pub async fn unlike(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Path(track_id): Path<String>) -> ApiResult<Json<Vec<LikedTrack>>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::set_liked(&db.db, &track_id, false).map(Json)).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LikedAt {
    liked_at: String,
}

pub async fn set_liked_at(
    CurrentDevice(d): CurrentDevice,
    State(state): AppStateRef,
    Path(track_id): Path<String>,
    Json(body): Json<LikedAt>,
) -> ApiResult<Json<Vec<LikedTrack>>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::set_liked_at(&db.db, &track_id, &body.liked_at).map(Json)).await)
}

#[derive(Deserialize)]
pub struct ImportLikes {
    likes: Vec<LikedTrack>,
}

pub async fn import_likes(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Json(body): Json<ImportLikes>) -> ApiResult<Json<Vec<LikedTrack>>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::like_tracks(&db.db, body.likes).map(Json)).await)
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

pub async fn replace_track_ids(CurrentDevice(d): CurrentDevice, State(state): AppStateRef, Json(body): Json<ReplaceIds>) -> ApiResult<Json<Changed>> {
    let db = state.clone();
    changed(&state, &d.id, blocking(move || collections::replace_track_ids(&db.db, &body.changes).map(|changed| Json(Changed { changed }))).await)
}

// ---------- Deleted songs ----------

/// Moves the song to the server's trash and lists it as deleted.
pub async fn delete_track(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let work = state.clone();
    deleted_changed(&state, blocking(move || trash::delete_song(&work, &id).map(Json)).await)
}

pub async fn deleted(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Vec<Value>>> {
    blocking(move || trash::deleted_songs(&state).map(Json)).await
}

#[derive(Deserialize)]
pub struct ImportDeleted {
    songs: Vec<Value>,
}

#[derive(Serialize)]
pub struct Imported {
    added: usize,
}

/// Lists songs deleted before the library moved here (from peer sync).
pub async fn import_deleted(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<ImportDeleted>) -> ApiResult<Json<Imported>> {
    let work = state.clone();
    deleted_changed(&state, blocking(move || trash::import(&work, body.songs).map(|added| Json(Imported { added }))).await)
}

pub async fn forget(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<StatusCode> {
    let work = state.clone();
    deleted_changed(&state, blocking(move || trash::forget(&work, &id)).await).map(|_| StatusCode::NO_CONTENT)
}

pub async fn restore(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> ApiResult<Json<Track>> {
    let work = state.clone();
    deleted_changed(&state, blocking(move || trash::restore(&work, &id).map(Json)).await)
}
