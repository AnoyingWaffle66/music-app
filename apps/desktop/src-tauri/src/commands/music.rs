
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use lofty::{
    file::{AudioFile, TaggedFileExt},
    probe::Probe,
    tag::ItemKey,
    config::ParseOptions
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;
use uuid::Uuid;
use tauri::{AppHandle, Manager};

use crate::models::track::Track;
use crate::storage::atomic_write;

/// Must match the decoders enabled on `rodio` in Cargo.toml: a listed format
/// that can't be decoded shows up in the library but fails to play. Opus and
/// WMA are left out because symphonia has no decoder for them.
const SUPPORTED_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "wav", "ogg", "oga",
    "m4a", "aac", "aiff", "aif",
];

fn is_supported_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            SUPPORTED_EXTENSIONS
                .iter()
                .any(|supported| ext.eq_ignore_ascii_case(supported))
        })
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

// ------------------------------------------------------------
// Music scanning
// ------------------------------------------------------------

/// Stable across rescans and restarts, so React keys and anything that refers
/// to a track by id (e.g. future playlists) survive a rescan.
pub(crate) fn track_id(uri: &str) -> String {
    blake3::hash(uri.as_bytes()).to_hex().as_str()[..32].to_string()
}

pub(crate) fn create_track(path: &Path) -> Option<Track> {
    let metadata = Probe::open(path)
        .ok()
        .and_then(|probe| {
            probe
                .options(ParseOptions::new().read_cover_art(false))
                .read()
                .ok()
        });

    let tag = metadata.as_ref().and_then(|file| {
        file.primary_tag().or_else(|| file.first_tag())
    });

    let title = get_metadata_string(tag, ItemKey::TrackTitle)
        .or_else(|| {
            path.file_stem()
                .and_then(|name| name.to_str())
                .map(String::from)
        })?;

    let artist = get_metadata_string(tag, ItemKey::TrackArtist);
    let album = get_metadata_string(tag, ItemKey::AlbumTitle);
    let genre = get_metadata_string(tag, ItemKey::Genre);

    // lofty maps ID3v2 TDRC, MP4 ©day and Vorbis DATE to RecordingDate;
    // only APE/Vorbis "YEAR" maps to Year.
    let year = get_metadata_string(tag, ItemKey::Year)
        .or_else(|| get_metadata_string(tag, ItemKey::RecordingDate))
        .and_then(|value| {
            value.get(..4)
                .and_then(|digits| digits.parse::<u32>().ok())
        });

    let track_number = get_metadata_string(tag, ItemKey::TrackNumber)
        .and_then(|value| value.parse::<u32>().ok());

    let disc_number = get_metadata_string(tag, ItemKey::DiscNumber)
        .and_then(|value| value.parse::<u32>().ok());

    let isrc = get_metadata_string(tag, ItemKey::Isrc);
    let musicbrainz_recording_id = get_metadata_string(tag, ItemKey::MusicBrainzRecordingId);

    let duration = metadata.as_ref()
        .map(|file| file.properties().duration().as_secs_f64());

    let uri = path.to_string_lossy().into_owned();

    Some(Track {
        id: track_id(&uri),
        title,
        artist,
        album,
        genre,
        year,
        track_number,
        disc_number,
        duration,
        isrc,
        musicbrainz_recording_id,

        // Artwork is loaded separately when requested.
        cover_art: None,

        source_id: "local".to_string(),
        uri,
    })
}

// ------------------------------------------------------------
// Library index (skips re-reading tags for unchanged files)
// ------------------------------------------------------------

/// Bump when `Track` or the extraction logic changes so stale indexes are
/// discarded instead of serving outdated metadata.
const LIBRARY_INDEX_VERSION: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct FileFingerprint {
    modified_secs: u64,
    modified_nanos: u32,
    size: u64,
}

impl FileFingerprint {
    fn from_metadata(metadata: &fs::Metadata) -> Option<Self> {
        let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;

        Some(Self {
            modified_secs: modified.as_secs(),
            modified_nanos: modified.subsec_nanos(),
            size: metadata.len(),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct IndexedTrack {
    fingerprint: FileFingerprint,
    track: Track,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LibraryIndex {
    version: u32,
    tracks: HashMap<String, IndexedTrack>,
}

fn load_library_index(index_path: &Path) -> HashMap<String, IndexedTrack> {
    fs::read(index_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<LibraryIndex>(&bytes).ok())
        .filter(|index| index.version == LIBRARY_INDEX_VERSION)
        .map(|index| index.tracks)
        .unwrap_or_default()
}

fn save_library_index(
    index_path: &Path,
    tracks: HashMap<String, IndexedTrack>,
) -> Result<(), String> {
    let index = LibraryIndex {
        version: LIBRARY_INDEX_VERSION,
        tracks,
    };

    let bytes = serde_json::to_vec(&index).map_err(|error| error.to_string())?;

    atomic_write(index_path, &bytes)
}

fn scan_music_folder_blocking(
    path: String,
    index_path: PathBuf,
) -> Result<Vec<Track>, String> {
    let root = PathBuf::from(&path);

    if !root.exists() {
        return Err(format!("Directory does not exist: {}", path));
    }

    if !root.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    // Walking is cheap (directory reads + stat); tag parsing is the
    // expensive part, so collect candidates first and parse them in parallel.
    let candidates: Vec<(PathBuf, Option<FileFingerprint>)> = WalkDir::new(&root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .filter(|entry| is_supported_audio_file(entry.path()))
        .map(|entry| {
            let fingerprint = entry
                .metadata()
                .ok()
                .and_then(|metadata| FileFingerprint::from_metadata(&metadata));

            (entry.into_path(), fingerprint)
        })
        .collect();

    let previous = load_library_index(&index_path);

    let scanned: Vec<(Option<FileFingerprint>, Track)> = candidates
        .into_par_iter()
        .filter_map(|(file_path, fingerprint)| {
            let uri = file_path.to_string_lossy();

            if let (Some(fingerprint), Some(indexed)) =
                (fingerprint, previous.get(uri.as_ref()))
            {
                if indexed.fingerprint == fingerprint {
                    return Some((Some(fingerprint), indexed.track.clone()));
                }
            }

            create_track(&file_path).map(|track| (fingerprint, track))
        })
        .collect();

    // Only files from this scan are kept, so removed files drop out of the
    // index. Files without a usable mtime are never indexed.
    let index: HashMap<String, IndexedTrack> = scanned
        .iter()
        .filter_map(|(fingerprint, track)| {
            fingerprint.map(|fingerprint| {
                (
                    track.uri.clone(),
                    IndexedTrack {
                        fingerprint,
                        track: track.clone(),
                    },
                )
            })
        })
        .collect();

    if let Err(error) = save_library_index(&index_path, index) {
        // The index is only an accelerator; a failed write costs a slower
        // next scan, not correctness.
        eprintln!("Failed to save library index: {}", error);
    }

    let mut tracks: Vec<Track> = scanned.into_iter().map(|(_, track)| track).collect();

    tracks.sort_by_cached_key(|track| track.title.to_lowercase());

    Ok(tracks)
}

#[tauri::command]
pub async fn scan_music_folder(
    app: AppHandle,
    path: String,
) -> Result<Vec<Track>, String> {
    let index_path = app.path()
        .app_cache_dir()
        .map_err(|error| {
            format!("Failed to locate application cache: {}", error)
        })?
        .join("library-index.json");

    tauri::async_runtime::spawn_blocking(move || {
        scan_music_folder_blocking(path, index_path)
    })
    .await
    .map_err(|error| format!("Music scanning task failed: {}", error))?
}

// ------------------------------------------------------------
// Artwork extraction and caching
// ------------------------------------------------------------

fn artwork_extension(mime: &str) -> &'static str {
    match mime.to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/tiff" => "tiff",
        _ => "jpg",
    }
}

pub(crate) fn extract_and_cache_artwork(
    path: PathBuf,
    cache_dir: PathBuf,
) -> Result<Option<String>, String> {
    if !path.is_file() {
        return Ok(None);
    }

    // Only read metadata when artwork is actually requested.
    let tagged_file = match Probe::open(&path)
        .and_then(|probe| probe.read())
    {
        Ok(file) => file,
        Err(_) => return Ok(None),
    };

    let tag = tagged_file.primary_tag()
        .or_else(|| tagged_file.first_tag());

    let picture = match tag.and_then(|tag| tag.pictures().first()) {
        Some(picture) => picture,
        None => return Ok(None),
    };

    let image_data = picture.data();

    if image_data.is_empty() {
        return Ok(None);
    }

    let mime = picture.mime_type()
        .map(|mime| mime.as_str())
        .unwrap_or("image/jpeg");

    // Content-based hashing means identical artwork shares one file,
    // even when it comes from different music files.
    let hash = blake3::hash(image_data);
    let hash_string = hash.to_hex().to_string();

    let extension = artwork_extension(mime);

    fs::create_dir_all(&cache_dir)
        .map_err(|error| {
            format!("Failed to create artwork cache: {}", error)
        })?;

    let cache_path = cache_dir.join(format!(
        "{}.{}",
        hash_string,
        extension
    ));

    // Reuse existing artwork without writing it again.
    if !cache_path.exists() {
        // Write to a unique temporary file to avoid exposing
        // partially written images to simultaneous requests.
        let temp_path = cache_dir.join(format!(
            ".{}.{}.tmp",
            hash_string,
            Uuid::new_v4()
        ));

        fs::write(&temp_path, image_data)
            .map_err(|error| {
                format!("Failed to write artwork cache: {}", error)
            })?;

        if let Err(error) = fs::rename(&temp_path, &cache_path) {
            if cache_path.exists() {
                // Another request may have written the same artwork.
                let _ = fs::remove_file(&temp_path);
            } else {
                let _ = fs::remove_file(&temp_path);

                return Err(format!(
                    "Failed to cache artwork: {}",
                    error
                ));
            }
        }
    }

    Ok(Some(cache_path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn get_track_artwork(
    app: AppHandle,
    path: String,
) -> Result<Option<String>, String> {
    let cache_dir = app.path()
        .app_cache_dir()
        .map_err(|error| {
            format!("Failed to locate application cache: {}", error)
        })?
        .join("artwork");

    tauri::async_runtime::spawn_blocking(move || {
        extract_and_cache_artwork(
            PathBuf::from(path),
            cache_dir,
        )
    })
    .await
    .map_err(|error| {
        format!("Artwork extraction task failed: {}", error)
    })?
}
