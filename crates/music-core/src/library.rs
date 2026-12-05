//! Projects scanner query results into the types used by the application APIs.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use scanner::{db_key::DbKey, metadata::TrackMetadata, SongsDb};
use serde::Serialize;
use uuid::Uuid;

use crate::track::Track;

pub use scanner::progress;
pub use scanner::{
    artwork_cache_path, content_track_id, is_album_cover_file, is_supported_audio_file,
    resolve_artwork_cache_path, SUPPORTED_EXTENSIONS,
};

/// Opening and replacing the on-disk scanner database are serialized with scans
/// so simultaneous desktop commands and background jobs share the same cache.
static LIBRARY_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_library() -> Result<MutexGuard<'static, ()>, String> {
    LIBRARY_LOCK
        .lock()
        .map_err(|_| "library lock was poisoned".into())
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct LibraryData {
    pub tracks: Vec<Track>,
    pub albums: Vec<Album>,
    pub artists: Vec<Artist>,
    pub years: Vec<Year>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Album {
    pub key: String,
    pub name: String,
    pub artist: String,
    pub artist_key: Option<String>,
    pub year: Option<u32>,
    pub duration: Option<f64>,
    pub album_art: Option<String>,
    pub track_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artist {
    pub key: String,
    pub name: String,
    pub artwork: Option<String>,
    pub track_ids: Vec<String>,
    pub album_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Year {
    pub year: i16,
    pub track_ids: Vec<String>,
}

fn known(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value != "Unknown").then(|| value.to_owned())
}

fn number(value: u64) -> Option<u32> {
    u32::try_from(value).ok().filter(|&value| value != 0)
}

fn year(value: i16) -> Option<u32> {
    (value > 0).then_some(value as u32)
}

pub(crate) fn display_track(track: &TrackMetadata<'_>, artwork: &HashMap<Uuid, String>) -> Track {
    Track {
        id: track.id.clone(),
        title: track.track_name.to_string(),
        artist: known(&track.artist_name),
        album: known(&track.album_metadata.release_name),
        album_key: known(&track.album_metadata.release_name)
            .map(|_| track.album_metadata.release_mbid.to_string()),
        artist_keys: track
            .artist_mbids()
            .filter(|(name, _)| known(name).is_some())
            .map(|(_, id)| id.to_string())
            .collect(),
        genre: track.genre.clone(),
        year: year(track.album_metadata.date.year()),
        track_number: number(track.track_number.1),
        disc_number: number(track.track_number.0),
        duration: track.duration.map(|duration| duration.as_secs_f64()),
        isrc: track.isrc.clone(),
        musicbrainz_recording_id: track.musicbrainz_recording_id.clone(),
        cover_art: artwork.get(&track.track_mbid).cloned(),
        album_art: artwork.get(&track.album_metadata.release_mbid).cloned(),
        source_id: "local".into(),
        uri: track.path.to_string_lossy().into_owned(),
    }
}

pub fn create_track(path: &Path) -> Option<Track> {
    Some(display_track(
        &TrackMetadata::new(path).ok()?,
        &HashMap::new(),
    ))
}

pub fn legacy_track_ids(uris: Vec<String>) -> HashMap<String, String> {
    uris.into_iter()
        .map(|uri| {
            let id = scanner::legacy_track_id(&uri);
            (uri, id)
        })
        .collect()
}

pub fn scan_music_folder(path: impl AsRef<Path>, cache_dir: &Path) -> Result<LibraryData, String> {
    scan_music_folder_with_covers(path, cache_dir, None)
}

pub fn scan_music_folder_with_covers(
    path: impl AsRef<Path>,
    cache_dir: &Path,
    cover_root: Option<&Path>,
) -> Result<LibraryData, String> {
    scan_music_folder_with_progress(path, cache_dir, cover_root, &progress::NoProgress)
}

pub fn scan_music_folder_with_progress(
    path: impl AsRef<Path>,
    cache_dir: &Path,
    cover_root: Option<&Path>,
    progress: &dyn progress::MultiProgressBar,
) -> Result<LibraryData, String> {
    let _guard = lock_library()?;
    let artwork_dir = cache_dir.join("artwork");
    let db = SongsDb::open_at(&cache_dir.join("library-db"), &artwork_dir)
        .map_err(|error| error.to_string())?;
    db.scan_with_progress(path.as_ref(), cover_root, progress)
        .map_err(|error| error.to_string())?;
    let artwork = scanner::artwork_names(&artwork_dir).map_err(|error| error.to_string())?;
    read_library(&db, &artwork).map_err(|error| error.to_string())
}

fn read_library(
    db: &SongsDb,
    artwork: &HashMap<Uuid, String>,
) -> Result<LibraryData, scanner::Error> {
    let tracks = db
        .tracks()?
        .map(|track| Ok(display_track(track?.get(), artwork)))
        .collect::<Result<_, scanner::Error>>()?;

    let mut known_albums = HashSet::new();
    let mut albums = Vec::new();
    for entry in db.albums()? {
        let entry = entry?;
        let album = entry.album_metadata();
        let Some(name) = known(&album.release_name) else {
            continue;
        };
        known_albums.insert(album.release_mbid);
        albums.push(Album {
            key: album.release_mbid.to_string(),
            name,
            artist: known(&album.album_artist_name).unwrap_or_else(|| "Unknown artist".into()),
            artist_key: album
                .album_artist_mbids
                .first()
                .filter(|_| {
                    album.album_artist_mbids.len() == 1 && known(&album.album_artist_name).is_some()
                })
                .map(ToString::to_string),
            year: year(album.date.year()),
            duration: album
                .aggregate_metadata
                .len
                .map(|duration| duration.as_secs_f64()),
            album_art: artwork.get(&album.release_mbid).cloned(),
            track_ids: db
                .get_album(entry.db_key())?
                .map(|track| Ok(track?.get().id.clone()))
                .collect::<Result<_, scanner::Error>>()?,
        });
    }

    let mut artists = Vec::new();
    for (id, name) in db.browse_artists()? {
        let mut track_ids = Vec::new();
        let mut seen_albums = HashSet::new();
        let mut album_keys = Vec::new();
        for track in db.artist_releases_and_tracks(id)? {
            let track = track?;
            let release = track.get().album_metadata.release_mbid;
            if known_albums.contains(&release) && seen_albums.insert(release) {
                album_keys.push(release.to_string());
            }
            track_ids.push(track.get().id.clone());
        }
        if let Some(name) = known(&name) {
            artists.push(Artist {
                key: id.to_string(),
                name,
                artwork: artwork.get(&id).cloned(),
                track_ids,
                album_keys,
            });
        }
    }

    let mut years = Vec::new();
    for entry in db.years()? {
        let entry = entry?;
        if let DbKey::YearEntry { year } = entry.db_key() {
            years.push(Year {
                year: *year,
                track_ids: db
                    .get_year(entry.db_key())?
                    .map(|track| Ok(track?.get().id.clone()))
                    .collect::<Result<_, scanner::Error>>()?,
            });
        }
    }
    Ok(LibraryData {
        tracks,
        albums,
        artists,
        years,
    })
}

pub fn extract_and_cache_artwork(
    path: PathBuf,
    cache_dir: PathBuf,
) -> Result<Option<String>, String> {
    let _guard = lock_library()?;
    scanner::extract_and_cache_artwork(&path, &cache_dir)
        .map(|cover| cover.map(|cover| cover.to_string_lossy().into_owned()))
        .map_err(|error| error.to_string())
}
