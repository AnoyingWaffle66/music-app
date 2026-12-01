//! Per-user JSON documents (playlists, liked tracks) stored under
//! `<app data>/users/<user id>/`. The frontend owns the document's schema;
//! this side only validates that it is JSON and stores it atomically.

use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use serde_json::Value;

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

/// Replaces every `"trackId"` value equal to `old_id` with `new_id`, anywhere
/// in the document. Returns whether anything changed. Matching on the key
/// rather than a schema keeps this working as the frontend's format evolves.
pub(crate) fn replace_track_ids(value: &mut Value, old_id: &str, new_id: &str) -> bool {
    match value {
        Value::Object(map) => {
            let mut changed = false;

            for (key, child) in map.iter_mut() {
                if key == "trackId" && child.as_str() == Some(old_id) {
                    *child = Value::String(new_id.to_string());
                    changed = true;
                } else {
                    changed |= replace_track_ids(child, old_id, new_id);
                }
            }

            changed
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |changed, item| replace_track_ids(item, old_id, new_id) | changed),
        _ => false,
    }
}

/// Points every user's playlists and likes at a song's new id after its file
/// moved (e.g. re-downloaded as .m4a). Unreadable documents are skipped and
/// logged rather than failing the whole move.
pub(crate) fn migrate_track_id(app: &AppHandle, old_id: &str, new_id: &str) -> Result<(), String> {
    let users_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to locate application data: {}", error))?
        .join("users");

    migrate_track_id_in(&users_dir, old_id, new_id);
    Ok(())
}

fn migrate_track_id_in(users_dir: &Path, old_id: &str, new_id: &str) {
    let Ok(entries) = fs::read_dir(users_dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path().join(USER_LIBRARY_FILE);

        let Ok(contents) = fs::read_to_string(&path) else {
            continue;
        };

        let mut document: Value = match serde_json::from_str(&contents) {
            Ok(document) => document,
            Err(error) => {
                eprintln!("Skipping unreadable library {}: {}", path.display(), error);
                continue;
            }
        };

        if !replace_track_ids(&mut document, old_id, new_id) {
            continue;
        }

        let result = serde_json::to_vec(&document)
            .map_err(|error| error.to_string())
            .and_then(|bytes| atomic_write(&path, &bytes));

        if let Err(error) = result {
            eprintln!("Couldn't update library {}: {}", path.display(), error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{replace_track_ids, validate_user_id};
    use serde_json::json;

    #[test]
    fn replaces_track_ids_everywhere() {
        let mut document = json!({
            "playlists": [{ "entries": [
                { "id": "e1", "trackId": "old" },
                { "id": "e2", "trackId": "other" }
            ]}],
            "likes": [{ "trackId": "old", "likedAt": "x" }],
            "name": "old"
        });

        assert!(replace_track_ids(&mut document, "old", "new"));
        assert_eq!(document["playlists"][0]["entries"][0]["trackId"], "new");
        assert_eq!(document["playlists"][0]["entries"][1]["trackId"], "other");
        assert_eq!(document["likes"][0]["trackId"], "new");
        // Only "trackId" values are touched.
        assert_eq!(document["name"], "old");
        assert!(!replace_track_ids(&mut document, "old", "new"));
    }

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
