//! Tauri commands for local mode: thin wrappers that resolve app folders and
//! run `music_core` off the main thread.

pub mod music;
pub mod track_delete;
pub mod track_edit;
pub mod user_data;

use std::path::PathBuf;

use tauri::{AppHandle, Manager};

/// `<app cache>/artwork`, where embedded covers are extracted to. The asset
/// protocol is scoped to this folder (see tauri.conf.json).
pub fn artwork_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to locate application cache: {}", error))?
        .join("artwork"))
}

/// `<app data>/users`, holding each user's library document.
pub fn users_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to locate application data: {}", error))?
        .join("users"))
}
