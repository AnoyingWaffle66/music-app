//! Online search, downloads, re-downloads, covers and yt-dlp.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    Json,
};
use music_core::{
    cover::CoverSource,
    online::{OnlineSource, OnlineTrack, ToolsStatus},
    track::Track,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    auth::CurrentDevice,
    error::{ApiError, ApiResult},
    online, AppState,
};

type AppStateRef = State<Arc<AppState>>;

/// A cover image's largest size (matches the desktop's limit).
pub const MAX_COVER_BYTES: usize = music_core::cover::MAX_COVER_BYTES;

#[derive(Deserialize)]
pub struct SearchQuery {
    q: String,
    /// Only this source; without it, Deezer then MusicBrainz.
    source: Option<OnlineSource>,
}

/// Searches `source`, or Deezer then MusicBrainz. A newer search from the same device
/// makes this one fail with the online error `superseded`.
pub async fn search(CurrentDevice(device): CurrentDevice, State(state): AppStateRef, Query(query): Query<SearchQuery>) -> ApiResult<Json<Vec<OnlineTrack>>> {
    Ok(Json(state.online.search(&query.q, &device.id, query.source).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchRequest {
    title: String,
    artist: String,
    isrc: Option<String>,
    length_ms: Option<u64>,
}

pub async fn find_match(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<MatchRequest>) -> ApiResult<Json<Option<OnlineTrack>>> {
    Ok(Json(state.online.find_recording(&body.title, &body.artist, body.isrc.as_deref(), body.length_ms).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewQuery {
    recording_id: String,
}

#[derive(Serialize)]
pub struct Preview {
    url: Option<String>,
}

pub async fn preview(_d: CurrentDevice, State(state): AppStateRef, Query(query): Query<PreviewQuery>) -> ApiResult<Json<Preview>> {
    Ok(Json(Preview { url: state.online.preview_url(&query.recording_id).await? }))
}

pub async fn tools(_d: CurrentDevice, State(state): AppStateRef) -> Json<ToolsStatus> {
    Json(state.online.tools_status().await)
}

pub async fn update_tools(_d: CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<ToolsStatus>> {
    Ok(Json(state.online.update_tools().await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    track: OnlineTrack,
    source_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    job_id: String,
}

/// Downloads into the server's library; progress comes as `download` events.
pub async fn start_download(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<DownloadRequest>) -> ApiResult<(StatusCode, Json<Started>)> {
    let job_id = online::start_download(&state, body.track, body.source_url)?;
    Ok((StatusCode::ACCEPTED, Json(Started { job_id })))
}

pub async fn downloads(_d: CurrentDevice, State(state): AppStateRef) -> Json<Vec<Value>> {
    Json(online::downloads(&state))
}

#[derive(Serialize, Deserialize)]
pub struct Paused {
    paused: bool,
}

pub async fn downloads_paused(_d: CurrentDevice, State(state): AppStateRef) -> Json<Paused> {
    Json(Paused { paused: online::downloads_paused(&state) })
}

/// Pauses or resumes downloads (a `downloadsPaused` event tells every device).
pub async fn set_downloads_paused(_d: CurrentDevice, State(state): AppStateRef, Json(body): Json<Paused>) -> ApiResult<Json<Paused>> {
    online::set_downloads_paused(&state, body.paused)?;
    Ok(Json(body))
}

pub async fn cancel_download(_d: CurrentDevice, State(state): AppStateRef, Path(job_id): Path<String>) -> StatusCode {
    if online::cancel_download(&state, &job_id) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

#[derive(Deserialize)]
pub struct RedownloadRequest {
    url: String,
}

/// Replaces a song's audio in the background (`redownload` events, then
/// `redownloadDone`).
pub async fn redownload(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>, Json(body): Json<RedownloadRequest>) -> ApiResult<StatusCode> {
    online::start_redownload(&state, id, body.url)?;
    Ok(StatusCode::ACCEPTED)
}

pub async fn cancel_redownload(_d: CurrentDevice, State(state): AppStateRef, Path(id): Path<String>) -> StatusCode {
    if state.online.cancel_redownload(&id) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

#[derive(Deserialize)]
pub struct CoverLink {
    url: String,
}

/// A new front cover: the image itself as the body, or JSON `{ "url": … }`.
pub async fn set_cover(
    _d: CurrentDevice,
    State(state): AppStateRef,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Track>> {
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));

    if is_json {
        let link: CoverLink = serde_json::from_slice(&body).map_err(|_| ApiError::invalid("url", "Send { \"url\": … }."))?;
        return Ok(Json(online::set_cover(&state, &id, CoverSource::Url { url: link.url }).await?));
    }

    if body.is_empty() {
        return Err(ApiError::invalid("cover", "Send the image."));
    }

    // `set_cover` reads images from files; hand it a temporary one.
    let temp = state.config.data_dir.join("tmp").join(format!("cover-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(temp.parent().unwrap_or(&temp))
        .await
        .map_err(|error| ApiError::Internal(error.to_string()))?;
    tokio::fs::write(&temp, &body).await.map_err(|error| ApiError::Internal(error.to_string()))?;

    let result = online::set_cover(&state, &id, CoverSource::File { path: temp.to_string_lossy().into_owned() }).await;
    let _ = tokio::fs::remove_file(&temp).await;

    Ok(Json(result?))
}
