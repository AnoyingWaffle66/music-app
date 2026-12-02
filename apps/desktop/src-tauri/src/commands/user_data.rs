//! Per-user library documents under `<app data>/users/`.

use music_core::user_data;
use tauri::AppHandle;

use super::users_dir;

/// Returns the user's library document, or `None` if none has been saved yet.
#[tauri::command]
pub async fn read_user_library(app: AppHandle, user_id: String) -> Result<Option<String>, String> {
    let path = user_data::user_library_path(&users_dir(&app)?, &user_id)?;

    tauri::async_runtime::spawn_blocking(move || user_data::read_user_library(&path))
        .await
        .map_err(|error| format!("User library task failed: {}", error))?
}

/// Replaces the user's library document. Rejects anything that is not JSON.
#[tauri::command]
pub async fn write_user_library(app: AppHandle, user_id: String, contents: String) -> Result<(), String> {
    let path = user_data::user_library_path(&users_dir(&app)?, &user_id)?;

    tauri::async_runtime::spawn_blocking(move || user_data::write_user_library(&path, &contents))
        .await
        .map_err(|error| format!("User library task failed: {}", error))?
}
