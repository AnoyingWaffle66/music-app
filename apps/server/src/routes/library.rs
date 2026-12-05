//! The song library: listing, rescanning, serving files and covers, and
//! receiving uploads.

use std::{
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use axum::{
    body::Body,
    extract::{Path as UrlPath, Query, Request, State},
    http::{header, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use http_body_util::BodyExt;
use music_core::{library as core_library, track::Track};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::{
    auth::CurrentDevice,
    error::{ApiError, ApiResult},
    library::{free_path, LibraryStatus, UPLOAD_TEMP_PREFIX},
    AppState,
};

/// Largest single upload. Songs are far smaller; this stops a runaway
/// request from filling the disk.
pub const MAX_UPLOAD_BYTES: usize = 2 * 1024 * 1024 * 1024;

#[derive(Serialize)]
pub struct LibraryListing {
    status: LibraryStatus,
    #[serde(flatten)]
    data: core_library::LibraryData,
}

pub async fn list(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> Json<LibraryListing> {
    Json(LibraryListing { status: state.library.status(), data: state.library.catalog() })
}

pub async fn status(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> Json<LibraryStatus> {
    Json(state.library.status())
}

/// Starts a rescan; poll the status to see it finish.
pub async fn scan(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> ApiResult<(StatusCode, Json<LibraryStatus>)> {
    if state.library.root().is_none() {
        return Err(ApiError::invalid("libraryPath", "Choose the server's library folder first."));
    }

    state.library.scan();
    Ok((StatusCode::ACCEPTED, Json(state.library.status())))
}

fn song_path(state: &AppState, id: &str) -> ApiResult<PathBuf> {
    state
        .library
        .path_of(id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))
}

/// The song's file, with Range support so players can seek and resume.
pub async fn file(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    request: Request,
) -> ApiResult<Response> {
    let path = song_path(&state, &id)?;

    let response = ServeFile::new(path)
        .oneshot(request)
        .await
        // Serving a file reports problems as responses, never as errors.
        .unwrap_or_else(|never| match never {});

    if response.status() == StatusCode::NOT_FOUND {
        // Gone since the last scan.
        state.library.scan();
        return Err(ApiError::NotFound("The song's file is gone from the server.".into()));
    }

    Ok(response.map(Body::new))
}

#[derive(Deserialize)]
pub struct ArtworkQuery {
    #[serde(default)]
    embedded: bool,
}

/// The song's embedded cover, with the album cover as a fallback.
pub async fn artwork(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    Query(query): Query<ArtworkQuery>,
    request: Request,
) -> ApiResult<Response> {
    let cache_dir = state.config.data_dir.join("artwork");
    let track = state.library.track(&id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))?;
    let cover = track.cover_art.or_else(|| if query.embedded { None } else { track.album_art })
        .and_then(|name| {
            if query.embedded {
                core_library::artwork_cache_path(&cache_dir, &name)
                    .filter(|path| path.symlink_metadata().is_ok_and(|metadata| metadata.is_file()))
            } else {
                core_library::resolve_artwork_cache_path(&cache_dir, &name).ok().flatten()
            }
        })
        .ok_or_else(|| ApiError::NotFound("This song has no cover.".into()))?;

    Ok(serve_artwork(cover, request).await)
}

/// Serves scanner artwork referenced by the library listing.
pub async fn album_artwork(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(name): UrlPath<String>,
    request: Request,
) -> ApiResult<Response> {
    let path = core_library::resolve_artwork_cache_path(&state.config.data_dir.join("artwork"), &name)
        .ok().flatten()
        .ok_or_else(|| ApiError::NotFound("No such album cover.".into()))?;
    Ok(serve_artwork(path, request).await)
}

async fn serve_artwork(cover: PathBuf, request: Request) -> Response {
    let mut response = ServeFile::new(cover)
        .oneshot(request)
        .await
        // Serving a file reports problems as responses, never as errors.
        .unwrap_or_else(|never| match never {})
        .map(Body::new);

    // MBID filenames also identify covers across edits.
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));

    response
}

#[derive(Deserialize)]
pub struct UploadQuery {
    /// Where to put the file, relative to the library, e.g. `Artist/Album/01 - Song.mp3`.
    path: String,
}

#[derive(Serialize)]
pub struct UploadResult {
    track: Track,
    /// False when the server already had this song (the upload is dropped).
    created: bool,
}

/// A relative path inside the library to a supported audio file.
fn check_upload_path(path: &str) -> ApiResult<PathBuf> {
    let relative = PathBuf::from(path.trim().replace('\\', "/"));
    let invalid = || ApiError::invalid("path", "Give a path inside the library, like Artist/Album/Song.mp3.");

    if path.trim().is_empty()
        || path.len() > 1024
        || relative.is_absolute()
        || relative.components().any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(invalid());
    }

    let name = relative.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

    if name.starts_with('.') {
        return Err(invalid());
    }

    if !core_library::is_supported_audio_file(&relative) {
        return Err(ApiError::invalid(
            "path",
            format!("Only these formats can be uploaded: {}.", core_library::SUPPORTED_EXTENSIONS.join(", ")),
        ));
    }

    Ok(relative)
}

/// Adds a song to the library from the request body. The file goes to
/// `path` (numbered if taken). If the server already has the same audio,
/// nothing is stored and the existing song is returned.
pub async fn upload(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    Query(query): Query<UploadQuery>,
    body: Body,
) -> ApiResult<(StatusCode, Json<UploadResult>)> {
    let relative = check_upload_path(&query.path)?;
    let root = state
        .library
        .root()
        .ok_or_else(|| ApiError::invalid("libraryPath", "Choose the server's library folder first."))?;

    // Next to the library, not in a temp dir, so the final move is a rename
    // on the same disk. The prefix keeps scans and the watcher away.
    let temp = root.join(format!("{}{}.part", UPLOAD_TEMP_PREFIX, uuid::Uuid::new_v4()));

    let received = receive(body, &temp).await;
    if let Err(error) = received {
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(error);
    }

    let library = state.library.clone();
    let result = tokio::task::spawn_blocking(move || -> ApiResult<(StatusCode, UploadResult)> {
        let cleanup = |error: ApiError| {
            let _ = std::fs::remove_file(&temp);
            error
        };

        // Same audio already here: keep the existing file.
        if let Some(id) = core_library::content_track_id(&temp) {
            if let Some(track) = library.track(&id) {
                let _ = std::fs::remove_file(&temp);
                return Ok((StatusCode::OK, UploadResult { track, created: false }));
            }
        } else {
            return Err(cleanup(ApiError::invalid("file", "That file isn't audio this server can read.")));
        }

        let destination = free_path(&root, &relative);

        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| cleanup(ApiError::Internal(format!("Couldn't create {}: {}", parent.display(), error))))?;
        }

        std::fs::rename(&temp, &destination)
            .map_err(|error| cleanup(ApiError::Internal(format!("Couldn't save the song: {}", error))))?;

        let track = library
            .add_file(&destination)
            .ok_or_else(|| ApiError::Internal("The uploaded song couldn't be read back.".into()))?;

        Ok((StatusCode::CREATED, UploadResult { track, created: true }))
    })
    .await
    .map_err(|error| ApiError::Internal(error.to_string()))??;

    Ok((result.0, Json(result.1)))
}

async fn receive(body: Body, temp: &Path) -> ApiResult<()> {
    let io = |error: std::io::Error| ApiError::Internal(format!("Couldn't store the upload: {}", error));

    let mut file = tokio::fs::File::create(temp).await.map_err(io)?;
    let mut body = body;
    let mut size = 0usize;

    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|error| ApiError::invalid("file", format!("The upload was interrupted: {}", error)))?;

        if let Ok(data) = frame.into_data() {
            size += data.len();

            if size > MAX_UPLOAD_BYTES {
                return Err(ApiError::invalid("file", "That file is too large."));
            }

            file.write_all(&data).await.map_err(io)?;
        }
    }

    if size == 0 {
        return Err(ApiError::invalid("file", "The upload was empty."));
    }

    file.flush().await.map_err(io)?;
    file.sync_all().await.map_err(io)
}
