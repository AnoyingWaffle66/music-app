use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use lofty::{
    file::{AudioFile, TaggedFileExt},
    probe::Probe,
    tag::ItemKey,
};
use walkdir::WalkDir;
use uuid::Uuid;

use crate::models::track::Track;

const SUPPORTED_EXTENSIONS: &[&str] = &[
    "mp3",
    "flac",
    "wav",
    "ogg",
    "oga",
    "opus",
    "m4a",
    "aac",
    "wma",
    "aiff",
    "aif",
];

fn is_supported_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| SUPPORTED_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

fn get_metadata_string(
    tag: Option<&lofty::tag::Tag>,
    key: ItemKey,
) -> Option<String> {
    tag.and_then(|tag| tag.get_string(&key))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(String::from)
}

fn create_track(path: PathBuf) -> Option<Track> {
    let metadata = Probe::open(&path)
        .ok()
        .and_then(|probe| probe.read().ok());

    let tag = metadata.as_ref().and_then(|file| {
        file.primary_tag().or_else(|| file.first_tag())
    });

    // Use the filename if no title metadata exists.
    let title = get_metadata_string(tag, ItemKey::TrackTitle)
        .or_else(|| {
            path.file_stem()
                .and_then(|name| name.to_str())
                .map(String::from)
        })?;

    let artist = get_metadata_string(tag, ItemKey::TrackArtist);
    let album = get_metadata_string(tag, ItemKey::AlbumTitle);
    let genre = get_metadata_string(tag, ItemKey::Genre);

    let year = get_metadata_string(tag, ItemKey::Year)
        .and_then(|value| value.get(..4).and_then(|digits| digits.parse::<u32>().ok()));

    let track_number = get_metadata_string(tag, ItemKey::TrackNumber)
        .and_then(|value| value.parse::<u32>().ok());

    let disc_number = get_metadata_string(tag, ItemKey::DiscNumber)
        .and_then(|value| value.parse::<u32>().ok());

    let duration = metadata
        .as_ref()
        .map(|file| file.properties().duration().as_secs_f64());

    let cover_art = tag.as_ref().and_then(|tag| {
        tag.pictures().first().map(|picture| {
            let mime = picture
                .mime_type()
                .map(|mime| mime.as_str())
                .unwrap_or("image/jpeg");
            let encoded = BASE64.encode(picture.data());
            format!("data:{mime};base64,{encoded}")
        })
    });

    Some(Track {
        id: Uuid::new_v4().to_string(),
        title,
        artist,
        album,
        genre,
        year,
        track_number,
        disc_number,
        duration,
        cover_art,
        source_id: "local".to_string(),
        uri: path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub fn scan_music_folder(path: String) -> Result<Vec<Track>, String> {
    let root = PathBuf::from(&path);

    if !root.exists() {
        return Err(format!("Directory does not exist: {}", path));
    }

    if !root.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    let mut tracks = Vec::new();

    for entry in WalkDir::new(&root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        let file_path = entry.path();

        if !file_path.is_file() || !is_supported_audio_file(file_path) {
            continue;
        }

        if let Some(track) = create_track(file_path.to_path_buf()) {
            tracks.push(track);
        }
    }

    // Keep the resulting library in a predictable order.
    tracks.sort_by(|a, b| {
        a.title.to_lowercase().cmp(&b.title.to_lowercase())
    });

    Ok(tracks)
}