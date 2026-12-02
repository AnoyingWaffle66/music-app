//! The few settings a device can change while the server runs, stored as
//! one JSON document in the database. Everything else is fixed by the app
//! (constants below) or a boot setting (`config.rs`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};

use crate::{
    db::Db,
    error::{ApiError, ApiResult},
};

const SETTINGS_KEY: &str = "server";

/// Where downloads go in the library. Fixed so every server is laid out the same.
pub const NAMING_TEMPLATE: &str = music_core::online::DEFAULT_NAMING_TEMPLATE;
pub const MAX_CONCURRENT_DOWNLOADS: usize = 2;
/// Deleted songs stay in the trash this long before they're removed for good.
pub const TRASH_RETENTION_DAYS: i64 = 30;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerSettings {
    /// The Client ID of the Spotify developer app used for imports.
    pub spotify_client_id: Option<String>,
}

/// A partial update. An explicit `null` clears a value; a missing key
/// leaves it alone.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatch {
    #[serde(default, deserialize_with = "present")]
    pub spotify_client_id: Option<Option<String>>,
}

/// Tells a present `null` (Some(None)) from a missing key (None).
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Settings saved by older servers (with many more keys) still load: the
/// keys that are gone are ignored.
pub fn load(db: &Db) -> ApiResult<ServerSettings> {
    match db.setting(SETTINGS_KEY)? {
        Some(json) => serde_json::from_str(&json)
            .map_err(|error| ApiError::Internal(format!("Stored settings are unreadable: {}", error))),
        None => Ok(ServerSettings::default()),
    }
}

/// Validates `patch` against the current settings and saves the result.
pub fn update(db: &Db, patch: SettingsPatch) -> ApiResult<ServerSettings> {
    let mut settings = load(db)?;

    if let Some(client_id) = patch.spotify_client_id {
        settings.spotify_client_id = match client_id.map(|id| id.trim().to_string()) {
            None => None,
            Some(id) if id.is_empty() => None,
            Some(id) if id.len() == 32 && id.chars().all(|c| c.is_ascii_alphanumeric()) => Some(id),
            Some(_) => {
                return Err(ApiError::invalid(
                    "spotifyClientId",
                    "A Spotify Client ID is 32 letters and digits.",
                ))
            }
        };
    }

    let json = serde_json::to_string(&settings).map_err(|error| ApiError::Internal(error.to_string()))?;
    db.set_setting(SETTINGS_KEY, &json)?;

    Ok(settings)
}

/// `path` made absolute and canonical where it exists, for comparing.
fn comparable(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// Why `library` can't be the music library, if it can't: it mustn't
/// overlap the server's data folder (database, unfinished downloads, the
/// trash), whose files a scan would pick up and whose deleted songs would
/// come back.
pub fn folder_conflict(library: &Path, data_dir: &Path) -> Option<String> {
    let (a, b) = (comparable(library), comparable(data_dir));

    (a.starts_with(&b) || b.starts_with(&a)).then(|| {
        format!(
            "The library folder ({}) can't be the server's data folder ({}), or be inside it or contain it.",
            library.display(),
            data_dir.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_settings_load_and_the_client_id_is_validated() {
        let db = Db::open_in_memory();
        assert_eq!(load(&db).unwrap(), ServerSettings::default());

        // Saved by a server from before settings were trimmed.
        db.set_setting(
            SETTINGS_KEY,
            r#"{"libraryPath":"/music","namingTemplate":"{title}","spotifyClientId":"0123456789abcdef0123456789abcdef"}"#,
        )
        .unwrap();
        assert_eq!(load(&db).unwrap().spotify_client_id.as_deref(), Some("0123456789abcdef0123456789abcdef"));

        let bad: SettingsPatch = serde_json::from_str(r#"{"spotifyClientId": "short"}"#).unwrap();
        assert!(update(&db, bad).is_err());

        let clear: SettingsPatch = serde_json::from_str(r#"{"spotifyClientId": null}"#).unwrap();
        assert_eq!(update(&db, clear).unwrap().spotify_client_id, None);

        // Settings that are now fixed can't be sent.
        assert!(serde_json::from_str::<SettingsPatch>(r#"{"namingTemplate": "{title}"}"#).is_err());
    }

    #[test]
    fn the_library_stays_out_of_the_data_folder() {
        let root = std::env::temp_dir().join(format!("folders-{}", uuid::Uuid::new_v4()));
        let data = root.join("data");
        std::fs::create_dir_all(data.join("inside")).unwrap();
        std::fs::create_dir_all(root.join("library")).unwrap();

        assert!(folder_conflict(&data, &data).is_some());
        assert!(folder_conflict(&data.join("inside"), &data).is_some());
        assert!(folder_conflict(&root, &data).is_some());
        assert!(folder_conflict(&root.join("library"), &data).is_none());

        std::fs::remove_dir_all(root).unwrap();
    }
}
