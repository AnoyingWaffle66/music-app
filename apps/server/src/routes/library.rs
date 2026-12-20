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
use music_core::{library as core_library, lyrics::LyricsResult, track::Track};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::{
    auth::CurrentDevice,
    media::{self, SmallSong},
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
    tracks: Vec<Track>,
}

pub async fn list(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> Json<LibraryListing> {
    Json(LibraryListing { status: state.library.status(), tracks: state.library.tracks() })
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

/// The song's lyrics: its `.lrc`, else LRCLIB's (saved beside it). A song
/// LRCLIB had nothing for isn't asked about again.
pub async fn lyrics(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<LyricsResult>> {
    lyrics_of(&state, &id, false).await
}

/// Searches LRCLIB again for a song that had no lyrics.
pub async fn refresh_lyrics(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<LyricsResult>> {
    lyrics_of(&state, &id, true).await
}

async fn lyrics_of(state: &AppState, id: &str, refresh: bool) -> ApiResult<Json<LyricsResult>> {
    let path = song_path(state, id)?;
    let track = state
        .library
        .track(id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))?;
    let lyrics = state
        .online
        .lyrics()
        .ok_or_else(|| ApiError::Internal("Lyrics aren't available.".into()))?;

    Ok(Json(lyrics.lyrics_for(&path, &track, refresh).await?))
}

#[derive(Deserialize)]
pub struct FileQuery {
    /// `small`: a 128 kbps AAC copy when the song is bigger than that and
    /// the server can convert it, else the song itself.
    quality: Option<String>,
}

/// Header saying which file a `quality=small` request got: `m4a` for the
/// converted copy. Absent when it's the song's own file.
pub const SONG_FORMAT_HEADER: &str = "x-song-format";

/// The song's file, with Range support so players can seek and resume.
pub async fn file(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    Query(query): Query<FileQuery>,
    request: Request,
) -> ApiResult<Response> {
    let path = song_path(&state, &id)?;

    let converted = match query.quality.as_deref() {
        Some("small") if path.is_file() => {
            let duration = state.library.track(&id).and_then(|track| track.duration);
            match state.transcoder.small(&path, duration).await {
                SmallSong::Converted(converted) => Some(converted),
                SmallSong::Original => None,
            }
        }
        _ => None,
    };
    let is_converted = converted.is_some();

    let mut response = ServeFile::new(converted.unwrap_or(path))
        .oneshot(request)
        .await
        // Serving a file reports problems as responses, never as errors.
        .unwrap_or_else(|never| match never {});

    if response.status() == StatusCode::NOT_FOUND {
        // Gone since the last scan.
        state.library.scan();
        return Err(ApiError::NotFound("The song's file is gone from the server.".into()));
    }

    if is_converted {
        response.headers_mut().insert(SONG_FORMAT_HEADER, HeaderValue::from_static("m4a"));
    }
    Ok(response.map(Body::new))
}

#[derive(Deserialize)]
pub struct ArtworkQuery {
    /// Longest edge wanted, in pixels: a small JPEG instead of the full
    /// cover (rounded up to 128, 256 or 512).
    size: Option<u32>,
}

/// The cover embedded in the song, or 404 when it has none.
pub async fn artwork(
    _device: CurrentDevice,
    State(state): State<Arc<AppState>>,
    UrlPath(id): UrlPath<String>,
    Query(query): Query<ArtworkQuery>,
    request: Request,
) -> ApiResult<Response> {
    let path = song_path(&state, &id)?;
    let cache_dir = state.config.data_dir.join("artwork");

    let size = query.size.map(media::thumbnail_size);

    let cover = tokio::task::spawn_blocking(move || -> ApiResult<PathBuf> {
        let cover = core_library::extract_and_cache_artwork(path, cache_dir)
            .map_err(ApiError::Internal)?
            .map(PathBuf::from)
            .ok_or_else(|| ApiError::NotFound("This song has no cover.".into()))?;
        Ok(match size {
            // A cover that can't be shrunk is still a cover.
            Some(size) => media::thumbnail(&cover, size).unwrap_or(cover),
            None => cover,
        })
    })
    .await
    .map_err(|error| ApiError::Internal(error.to_string()))??;

    let mut response = ServeFile::new(cover)
        .oneshot(request)
        .await
        // Serving a file reports problems as responses, never as errors.
        .unwrap_or_else(|never| match never {})
        .map(Body::new);

    // Covers change rarely; devices keep their own copy anyway.
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=86400"));

    Ok(response)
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
