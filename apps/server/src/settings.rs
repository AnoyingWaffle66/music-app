//! Settings any paired device can change while the server runs, stored as
//! one JSON document in the database. Boot settings are in `config.rs`.

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};

use crate::{
    db::Db,
    error::{ApiError, ApiResult},
};

const SETTINGS_KEY: &str = "server";

pub const MAX_CONCURRENT_DOWNLOADS: u32 = 8;
pub const MAX_TRASH_RETENTION_DAYS: u32 = 365;
pub const DEFAULT_NAMING_TEMPLATE: &str = "{albumArtist}/{album}/{track:02} - {title}";

/// Placeholders a naming template may use. `track` and `disc` also take a
/// zero-padded width, e.g. `{track:02}`.
const TEMPLATE_FIELDS: &[&str] = &["albumArtist", "artist", "album", "title", "track", "disc", "year"];
const PADDABLE_FIELDS: &[&str] = &["track", "disc"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerSettings {
    /// The folder songs are read from and downloaded into. None until set.
    pub library_path: Option<String>,
    /// Rescan when files in the library change.
    pub watch_library: bool,
    /// Where a download is saved, relative to the library, without extension.
    pub naming_template: String,
    pub max_concurrent_downloads: u32,
    /// Where deleted songs go; None means `<data dir>/trash`.
    pub trash_path: Option<String>,
    /// Deleted songs older than this are removed for good.
    pub trash_retention_days: u32,
    /// Update yt-dlp at most daily before downloading.
    pub yt_dlp_auto_update: bool,
    /// The Client ID of the Spotify developer app used for imports.
    pub spotify_client_id: Option<String>,
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            library_path: None,
            watch_library: true,
            naming_template: DEFAULT_NAMING_TEMPLATE.to_string(),
            max_concurrent_downloads: 2,
            trash_path: None,
            trash_retention_days: 30,
            yt_dlp_auto_update: true,
            spotify_client_id: None,
        }
    }
}

/// A partial update. For nullable settings, an explicit `null` clears it and
/// a missing key leaves it alone.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatch {
    #[serde(default, deserialize_with = "present")]
    pub library_path: Option<Option<String>>,
    pub watch_library: Option<bool>,
    pub naming_template: Option<String>,
    pub max_concurrent_downloads: Option<u32>,
    #[serde(default, deserialize_with = "present")]
    pub trash_path: Option<Option<String>>,
    pub trash_retention_days: Option<u32>,
    pub yt_dlp_auto_update: Option<bool>,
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

pub fn load(db: &Db) -> ApiResult<ServerSettings> {
    match db.setting(SETTINGS_KEY)? {
        // Missing keys fall back to defaults, so settings saved by older
        // versions keep loading.
        Some(json) => serde_json::from_str(&json)
            .map_err(|error| ApiError::Internal(format!("Stored settings are unreadable: {}", error))),
        None => Ok(ServerSettings::default()),
    }
}

/// `path` made absolute and canonical where it exists, for comparing.
fn comparable(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn overlap(a: &Path, b: &Path) -> bool {
    let (a, b) = (comparable(a), comparable(b));
    a.starts_with(&b) || b.starts_with(&a)
}

/// Why `library` can't be the music library, if it can't: it mustn't
/// overlap the server's data folder (database, temporary downloads, the
/// default trash), whose files a scan would pick up, nor the trash, whose
/// deleted songs would come back.
pub fn folder_conflict(library: &Path, data_dir: &Path, trash: &Path) -> Option<String> {
    if overlap(library, data_dir) {
        return Some(format!(
            "The library can't be the server's data folder ({}), or be inside it or contain it: it holds the database and unfinished downloads. Choose a separate folder for your music.",
            data_dir.display()
        ));
    }

    if overlap(library, trash) {
        return Some(format!(
            "The library and the trash folder ({}) can't be inside each other: deleted songs would come back. Choose separate folders.",
            trash.display()
        ));
    }

    None
}

/// The trash folder these settings use.
pub fn trash_dir(settings: &ServerSettings, data_dir: &Path) -> PathBuf {
    settings.trash_path.as_ref().map(PathBuf::from).unwrap_or_else(|| data_dir.join("trash"))
}

/// Validates `patch` against the current settings and saves the result.
/// `data_dir` is the server's data folder, which the library must stay out of.
pub fn update(db: &Db, patch: SettingsPatch, data_dir: &Path) -> ApiResult<ServerSettings> {
    let changes_folders = patch.library_path.is_some() || patch.trash_path.is_some();
    let patch_changed_library = patch.library_path.is_some();
    let mut settings = load(db)?;

    if let Some(path) = patch.library_path {
        settings.library_path = path
            .map(|path| check_writable_folder("libraryPath", &path))
            .transpose()?;
    }

    if let Some(watch) = patch.watch_library {
        settings.watch_library = watch;
    }

    if let Some(template) = patch.naming_template {
        settings.naming_template = check_naming_template(&template)?;
    }

    if let Some(count) = patch.max_concurrent_downloads {
        if !(1..=MAX_CONCURRENT_DOWNLOADS).contains(&count) {
            return Err(ApiError::invalid(
                "maxConcurrentDownloads",
                format!("Choose between 1 and {} downloads at a time.", MAX_CONCURRENT_DOWNLOADS),
            ));
        }
        settings.max_concurrent_downloads = count;
    }

    if let Some(path) = patch.trash_path {
        settings.trash_path = path
            .map(|path| check_writable_folder("trashPath", &path))
            .transpose()?;
    }

    if let Some(days) = patch.trash_retention_days {
        if !(1..=MAX_TRASH_RETENTION_DAYS).contains(&days) {
            return Err(ApiError::invalid(
                "trashRetentionDays",
                format!("Keep deleted songs between 1 and {} days.", MAX_TRASH_RETENTION_DAYS),
            ));
        }
        settings.trash_retention_days = days;
    }

    if let Some(update) = patch.yt_dlp_auto_update {
        settings.yt_dlp_auto_update = update;
    }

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

    if changes_folders {
        if let Some(library) = &settings.library_path {
            if let Some(conflict) = folder_conflict(Path::new(library), data_dir, &trash_dir(&settings, data_dir)) {
                // Blame whichever folder this request changed.
                let field = if patch_changed_library { "libraryPath" } else { "trashPath" };
                return Err(ApiError::invalid(field, conflict));
            }
        }
    }

    let json = serde_json::to_string(&settings).map_err(|error| ApiError::Internal(error.to_string()))?;
    db.set_setting(SETTINGS_KEY, &json)?;

    Ok(settings)
}

/// An absolute path to an existing folder the server can write to.
/// Returns it as given (trimmed), so it reads back the way it was typed.
fn check_writable_folder(field: &'static str, path: &str) -> ApiResult<String> {
    let path = path.trim();
    let folder = Path::new(path);

    if path.is_empty() || !folder.is_absolute() {
        return Err(ApiError::invalid(field, "Enter a full path to a folder on the server."));
    }

    if !folder.is_dir() {
        return Err(ApiError::invalid(field, "That folder doesn't exist on the server."));
    }

    let probe = folder.join(format!(".music-server-write-test-{}", uuid::Uuid::new_v4()));

    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            Ok(path.to_string())
        }
        Err(error) => Err(ApiError::invalid(
            field,
            format!("The server can't write to that folder: {}", error),
        )),
    }
}

/// A relative path of literal text and `{field}` placeholders that names the
/// song (it must contain `{title}`), staying inside the library.
fn check_naming_template(template: &str) -> ApiResult<String> {
    let template = template.trim().replace('\\', "/");
    let invalid = |message: &str| ApiError::invalid("namingTemplate", message);

    if template.is_empty() {
        return Err(invalid("Enter a naming template."));
    }

    let path = PathBuf::from(&template);

    if path.is_absolute()
        || template.starts_with('/')
        || path.components().any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(invalid("The template must be a path inside the library, without “..”."));
    }

    let mut has_title = false;
    let mut rest = template.as_str();

    while let Some(start) = rest.find(['{', '}']) {
        if rest[start..].starts_with('}') {
            return Err(invalid("The template has a “}” without a matching “{”."));
        }

        let end = rest[start..]
            .find('}')
            .map(|end| start + end)
            .ok_or_else(|| invalid("The template has a “{” without a matching “}”."))?;

        let placeholder = &rest[start + 1..end];
        let (name, width) = match placeholder.split_once(':') {
            Some((name, width)) => (name, Some(width)),
            None => (placeholder, None),
        };

        if !TEMPLATE_FIELDS.contains(&name) {
            return Err(invalid(&format!(
                "Unknown placeholder {{{}}}. Use {}.",
                placeholder,
                TEMPLATE_FIELDS.iter().map(|f| format!("{{{}}}", f)).collect::<Vec<_>>().join(", ")
            )));
        }

        if let Some(width) = width {
            let valid = PADDABLE_FIELDS.contains(&name)
                && width.len() == 2
                && width.starts_with('0')
                && width[1..].parse::<u8>().is_ok_and(|n| (1..=4).contains(&n));

            if !valid {
                return Err(invalid(&format!(
                    "{{{}}} isn't valid. Only track and disc can be padded, e.g. {{track:02}}.",
                    placeholder
                )));
            }
        }

        has_title |= name == "title";
        rest = &rest[end + 1..];
    }

    if !has_title {
        return Err(invalid("The template must include {title}."));
    }

    Ok(template)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn templates() {
        assert!(check_naming_template(DEFAULT_NAMING_TEMPLATE).is_ok());
        assert_eq!(
            check_naming_template(r"{artist}\{title}").unwrap(),
            "{artist}/{title}"
        );
        assert!(check_naming_template("{artist}").is_err());
        assert!(check_naming_template("../{title}").is_err());
        assert!(check_naming_template("/abs/{title}").is_err());
        assert!(check_naming_template("{nope}/{title}").is_err());
        assert!(check_naming_template("{title:02}").is_err());
        assert!(check_naming_template("{track:5}{title}").is_err());
        assert!(check_naming_template("{title").is_err());
        assert!(check_naming_template("title}").is_err());
    }

    #[test]
    fn patches_validate_and_persist() {
        let db = Db::open_in_memory();
        assert_eq!(load(&db).unwrap(), ServerSettings::default());

        let too_many: SettingsPatch = serde_json::from_str(r#"{"maxConcurrentDownloads": 9}"#).unwrap();
        assert!(update(&db, too_many, Path::new("/server-data")).is_err());

        let missing: SettingsPatch =
            serde_json::from_str(r#"{"libraryPath": "/definitely/not/here"}"#).unwrap();
        assert!(update(&db, missing, Path::new("/server-data")).is_err());

        let dir = std::env::temp_dir().to_string_lossy().into_owned();
        let patch: SettingsPatch = serde_json::from_value(serde_json::json!({
            "libraryPath": dir,
            "maxConcurrentDownloads": 4,
            "spotifyClientId": "0123456789abcdef0123456789abcdef",
        }))
        .unwrap();
        let saved = update(&db, patch, Path::new("/server-data")).unwrap();
        assert_eq!(saved.library_path.as_deref(), Some(dir.as_str()));
        assert_eq!(load(&db).unwrap(), saved);

        // null clears; a missing key keeps.
        let clear: SettingsPatch = serde_json::from_str(r#"{"spotifyClientId": null}"#).unwrap();
        let cleared = update(&db, clear, Path::new("/server-data")).unwrap();
        assert_eq!(cleared.spotify_client_id, None);
        assert_eq!(cleared.library_path.as_deref(), Some(dir.as_str()));

        let unknown = serde_json::from_str::<SettingsPatch>(r#"{"nope": 1}"#);
        assert!(unknown.is_err());
    }

    #[test]
    fn library_stays_out_of_the_data_folder_and_trash() {
        let root = std::env::temp_dir().join(format!("folders-{}", uuid::Uuid::new_v4()));
        let data = root.join("data");
        let music = root.join("music");
        for dir in [&data, &data.join("songs"), &music, &music.join("trash")] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let db = Db::open_in_memory();
        let set = |patch: serde_json::Value| update(&db, serde_json::from_value(patch).unwrap(), &data);

        // The data folder itself, inside it, or containing it.
        for bad in [&data, &data.join("songs"), &root] {
            let error = set(serde_json::json!({ "libraryPath": bad.to_string_lossy() })).unwrap_err();
            assert!(matches!(error, ApiError::Invalid { field: Some("libraryPath"), .. }), "{}", bad.display());
        }

        set(serde_json::json!({ "libraryPath": music.to_string_lossy() })).unwrap();

        // A trash inside the library is refused, and blamed on the trash.
        let error = set(serde_json::json!({ "trashPath": music.join("trash").to_string_lossy() })).unwrap_err();
        assert!(matches!(error, ApiError::Invalid { field: Some("trashPath"), .. }));

        std::fs::remove_dir_all(root).unwrap();
    }
}
