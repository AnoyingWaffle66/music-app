//! Tauri commands for online search and downloads; the work happens in
//! `music_core::online::OnlineService`. Progress reaches the frontend as the
//! `download:update` and `redownload:update` events.

use std::{path::PathBuf, sync::Arc};

use music_core::online::{
    DownloadUpdate, OnlineError, OnlineService, OnlineSource, OnlineTrack, RedownloadResult, RedownloadUpdate,
    ToolsStatus, DOWNLOAD_EVENT, REDOWNLOAD_EVENT,
};
use music_core::{
    lyrics::{Lyrics, LyricsResult},
    track::Track,
};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::users_dir;

type Online<'a> = State<'a, Arc<OnlineService>>;

/// The service with yt-dlp under `<app data>/bin` and download work folders
/// under `<app cache>/downloads`.
pub fn create_service(app: &AppHandle) -> Result<OnlineService, String> {
    let paths = app.path();
    let data_dir = paths.app_data_dir().map_err(|error| error.to_string())?;
    let cache_dir = paths.app_cache_dir().map_err(|error| error.to_string())?;

    let lyrics = Lyrics::new(&data_dir)?;

    Ok(OnlineService::new(data_dir.join("bin"), cache_dir.join("downloads"))?.with_lyrics(Arc::new(lyrics)))
}

/// The lyrics of a song in the music folder (`track.uri` is its path): its
/// `.lrc`, else LRCLIB's, saved as one. `refresh` searches again for a song
/// that had none.
#[tauri::command]
pub async fn track_lyrics(track: Track, refresh: bool, online: Online<'_>) -> Result<LyricsResult, OnlineError> {
    let lyrics = online
        .lyrics()
        .ok_or_else(|| OnlineError::Other("Lyrics aren't available.".into()))?;
    let path = PathBuf::from(&track.uri);

    if !path.is_absolute() {
        return Err(OnlineError::Other("Only songs on this computer have lyrics here.".into()));
    }

    lyrics.lyrics_for(&path, &track, refresh).await
}

#[tauri::command]
pub async fn online_search(
    query: String,
    source: Option<OnlineSource>,
    online: Online<'_>,
) -> Result<Vec<OnlineTrack>, OnlineError> {
    online.search(&query, "local", source).await
}

#[tauri::command]
pub async fn online_match(
    title: String,
    artist: String,
    isrc: Option<String>,
    length_ms: Option<u64>,
    online: Online<'_>,
) -> Result<Option<OnlineTrack>, OnlineError> {
    online.find_recording(&title, &artist, isrc.as_deref(), length_ms).await
}

#[tauri::command]
pub async fn online_preview_url(recording_id: String, online: Online<'_>) -> Result<Option<String>, OnlineError> {
    online.preview_url(&recording_id).await
}

#[tauri::command]
pub async fn downloader_status(online: Online<'_>) -> Result<ToolsStatus, OnlineError> {
    Ok(online.tools_status().await)
}

#[tauri::command]
pub async fn prepare_downloader(online: Online<'_>) -> Result<ToolsStatus, OnlineError> {
    online.prepare_tools().await
}

/// Starts downloading `track` into `music_folder` and returns the job id.
#[tauri::command]
pub async fn start_download(
    app: AppHandle,
    track: OnlineTrack,
    music_folder: String,
    source_url: Option<String>,
    online: Online<'_>,
) -> Result<String, OnlineError> {
    online.start_download(track, music_folder.into(), source_url, move |update: DownloadUpdate| {
        if let Err(error) = app.emit(DOWNLOAD_EVENT, update) {
            eprintln!("Failed to emit download update: {}", error);
        }
    })
}

#[tauri::command]
pub fn cancel_download(job_id: String, online: Online<'_>) -> bool {
    online.cancel_download(&job_id)
}

/// Paused, queued downloads wait; running ones finish.
#[tauri::command]
pub fn set_downloads_paused(paused: bool, online: Online<'_>) {
    online.set_downloads_paused(paused);
}

#[tauri::command]
pub async fn redownload_prepare(
    app: AppHandle,
    track_id: String,
    path: String,
    url: String,
    music_folder: String,
    online: Online<'_>,
) -> Result<(), OnlineError> {
    let emit = move |update: RedownloadUpdate| {
        if let Err(error) = app.emit(REDOWNLOAD_EVENT, update) {
            eprintln!("Failed to emit re-download update: {}", error);
        }
    };

    online
        .redownload_prepare(track_id, path.as_ref(), &url, music_folder.as_ref(), emit)
        .await
}

/// Swaps in the re-downloaded audio, then points every user's playlists
/// and likes at the song's new id.
#[tauri::command]
pub async fn redownload_commit(
    app: AppHandle,
    track_id: String,
    path: String,
    online: Online<'_>,
) -> Result<RedownloadResult, OnlineError> {
    let result = online.redownload_commit(track_id, PathBuf::from(path)).await?;

    if result.track.id != result.old_id {
        let users_dir = users_dir(&app).map_err(OnlineError::Other)?;
        let (old_id, new_id) = (result.old_id.clone(), result.track.id.clone());

        tauri::async_runtime::spawn_blocking(move || {
            music_core::user_data::migrate_track_id(&users_dir, &old_id, &new_id)
        })
        .await
        .map_err(|error| OnlineError::Other(error.to_string()))?;
    }

    Ok(result)
}

#[tauri::command]
pub fn cancel_redownload(track_id: String, online: Online<'_>) -> bool {
    online.cancel_redownload(&track_id)
}
