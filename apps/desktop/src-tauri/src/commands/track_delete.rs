use std::path::Path;

use music_core::delete::{delete_file, DeleteError};

/// Deletes the song at `path`, which must be inside `music_folder`. The
/// frontend releases the file from the player first if it's loaded.
#[tauri::command]
pub async fn delete_track(path: String, music_folder: String, permanent: bool) -> Result<(), DeleteError> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_file(Path::new(&path), Path::new(&music_folder), permanent)
    })
    .await
    .map_err(|error| DeleteError::other(error.to_string()))?
}
