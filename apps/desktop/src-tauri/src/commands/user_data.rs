//! Per-user JSON documents (playlists, liked tracks) stored under
//! `<app data>/users/<user id>/`. The frontend owns the document's schema;
//! this side only validates that it is JSON and stores it atomically.

use std::{fs, io::ErrorKind, path::PathBuf};

use tauri::{AppHandle, Manager};

use crate::storage::atomic_write;

const USER_LIBRARY_FILE: &str = "library.json";

/// User ids become directory names, so only allow a conservative character
/// set. This blocks path traversal (`..`, `/`) once ids come from a server.
fn validate_user_id(user_id: &str) -> Result<(), String> {
    let valid = !user_id.is_empty()
        && user_id.len() <= 64
        && user_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');

    if valid {
        Ok(())
    } else {
        Err(format!("Invalid user id: {:?}", user_id))
    }
}

fn user_library_path(app: &AppHandle, user_id: &str) -> Result<PathBuf, String> {
    validate_user_id(user_id)?;

    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to locate application data: {}", error))?
        .join("users")
        .join(user_id)
        .join(USER_LIBRARY_FILE))
}

/// Returns the user's library document, or `None` if none has been saved yet.
#[tauri::command]
pub async fn read_user_library(
    app: AppHandle,
    user_id: String,
) -> Result<Option<String>, String> {
    let path = user_library_path(&app, &user_id)?;

    tauri::async_runtime::spawn_blocking(move || match fs::read_to_string(&path) {
        Ok(contents) => Ok(Some(contents)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Failed to read user library: {}", error)),
    })
    .await
    .map_err(|error| format!("User library task failed: {}", error))?
}

/// Replaces the user's library document. Rejects anything that is not JSON so
/// a frontend bug can't leave an unreadable file behind.
#[tauri::command]
pub async fn write_user_library(
    app: AppHandle,
    user_id: String,
    contents: String,
) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(&contents)
        .map_err(|error| format!("User library is not valid JSON: {}", error))?;

    let path = user_library_path(&app, &user_id)?;

    tauri::async_runtime::spawn_blocking(move || {
        atomic_write(&path, contents.as_bytes())
            .map_err(|error| format!("Failed to save user library: {}", error))
    })
    .await
    .map_err(|error| format!("User library task failed: {}", error))?
}

#[cfg(test)]
mod tests {
    use super::validate_user_id;

    #[test]
    fn accepts_simple_ids() {
        assert!(validate_user_id("local").is_ok());
        assert!(validate_user_id("user_42-a").is_ok());
    }

    #[test]
    fn rejects_unsafe_ids() {
        for id in ["", "..", "a/b", "a\\b", "../etc", "a b", &"x".repeat(65)] {
            assert!(validate_user_id(id).is_err(), "{:?} should be rejected", id);
        }
    }
}
