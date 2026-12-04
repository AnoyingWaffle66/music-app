use std::{collections::HashMap, path::PathBuf};

use music_core::library::{
    self,
    progress::{CallbackProgress, ScanProgress},
    LibraryData,
};
use tauri::{ipc::Channel, AppHandle, Manager};

use super::artwork_cache_dir;

#[tauri::command]
pub async fn scan_music_folder(
    app: AppHandle,
    path: String,
    progress: Channel<ScanProgress>,
    rebuild_cache: Option<bool>,
) -> Result<LibraryData, String> {
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to locate application cache: {}", error))?;

    tauri::async_runtime::spawn_blocking(move || {
        let reporter = CallbackProgress(|update| {
            let _ = progress.send(update);
        });
        if rebuild_cache.unwrap_or(false) {
            library::rebuild_music_folder(path, &cache_dir, &reporter)
        } else {
            library::scan_music_folder_with_progress(path, &cache_dir, None, &reporter)
        }
    })
    .await
    .map_err(|error| format!("Music scanning task failed: {}", error))?
}

/// The cached cover of the song at `path` (a file, or a server song).
#[tauri::command]
pub async fn get_track_artwork(
    app: AppHandle,
    path: String,
    server: tauri::State<'_, std::sync::Arc<crate::server_cache::ServerCache>>,
) -> Result<Option<String>, String> {
    if let Some((id, _)) = crate::server_cache::parse_server_uri(&path) {
        return server.artwork(id).await;
    }

    let cache_dir = artwork_cache_dir(&app)?;

    tauri::async_runtime::spawn_blocking(move || {
        library::extract_and_cache_artwork(PathBuf::from(path), cache_dir)
    })
    .await
    .map_err(|error| format!("Artwork extraction task failed: {}", error))?
}

/// Returns the cached image for an album, fetching it from the paired server if needed.
#[tauri::command]
pub async fn get_album_artwork(
    name: String,
    server: tauri::State<'_, std::sync::Arc<crate::server_cache::ServerCache>>,
) -> Result<Option<String>, String> {
    server.album_artwork(&name).await
}

/// Maps each uri to the path-based id it had before content ids, so the
/// frontend can migrate ids it saved.
#[tauri::command]
pub fn legacy_track_ids(uris: Vec<String>) -> HashMap<String, String> {
    library::legacy_track_ids(uris)
}

/// A music folder for this device when it has none: `<Music>/Music Player`
/// (created). Used to bring a server's songs back to the device.
#[tauri::command]
pub fn default_music_folder(app: AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .audio_dir()
        .or_else(|_| app.path().home_dir().map(|home| home.join("Music")))
        .map_err(|error| format!("Can't find a folder for music: {}", error))?;
    let folder = base.join("Music Player");

    std::fs::create_dir_all(&folder)
        .map_err(|error| format!("Couldn't create {}: {}", folder.display(), error))?;
    Ok(folder.to_string_lossy().into_owned())
}
