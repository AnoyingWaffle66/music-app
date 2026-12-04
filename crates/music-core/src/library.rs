//! Projects scanner query results into the types used by the application APIs.

use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use scanner::{
    db_key::DbKey,
    metadata::{TrackMetadata, TrackYoke},
    SongsDb,
};
use serde::Serialize;
use uuid::Uuid;

use crate::track::Track;

pub use scanner::progress;
pub use scanner::{
    artwork_cache_path, content_track_id, is_album_cover_file, is_supported_audio_file,
    SUPPORTED_EXTENSIONS,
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
    #[serde(rename = "albumArtists")]
    pub album_artists: Vec<Artist>,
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
    scan_cached_library(path.as_ref(), cache_dir, cover_root, progress)
}

/// Drops the generated library index and artwork before scanning again.
pub fn rebuild_music_folder(
    path: impl AsRef<Path>,
    cache_dir: &Path,
    progress: &dyn progress::MultiProgressBar,
) -> Result<LibraryData, String> {
    let _guard = lock_library()?;
    let root = path
        .as_ref()
        .canonicalize()
        .map_err(|error| format!("Couldn't open the music folder: {error}"))?;
    if !root.is_dir() {
        return Err("The music path is not a directory.".into());
    }

    fs::create_dir_all(cache_dir)
        .map_err(|error| format!("Couldn't open the app cache: {error}"))?;
    let cache_root = cache_dir
        .canonicalize()
        .map_err(|error| format!("Couldn't open the app cache: {error}"))?;
    let directories = [cache_root.join("library-db"), cache_root.join("artwork")];
    if directories.iter().any(|dir| root.starts_with(dir)) {
        return Err("Choose a music folder outside the library cache.".into());
    }

    for dir in directories {
        match fs::remove_dir_all(&dir) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(format!("Couldn't clear {}: {error}", dir.display())),
        }
    }

    scan_cached_library(&root, cache_dir, None, progress)
}

fn scan_cached_library(
    path: &Path,
    cache_dir: &Path,
    cover_root: Option<&Path>,
    progress: &dyn progress::MultiProgressBar,
) -> Result<LibraryData, String> {
    let artwork_dir = cache_dir.join("artwork");
    let db = SongsDb::open_at(&cache_dir.join("library-db"), &artwork_dir)
        .map_err(|error| error.to_string())?;
    db.scan_with_progress(path, cover_root, progress)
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
        if let Some(name) = known(&name) {
            artists.push(read_artist(
                id,
                name,
                db.artist_releases_and_tracks(id)?,
                &known_albums,
                artwork,
            )?);
        }
    }

    let mut album_artists = Vec::new();
    for entry in db.album_artists()? {
        let entry = entry?;
        if let DbKey::AlbumArtistEntry { name, mbid } = entry.db_key() {
            if let Some(name) = known(name) {
                album_artists.push(read_artist(
                    *mbid,
                    name,
                    db.get_album_artist_by_mbid(*mbid)?,
                    &known_albums,
                    artwork,
                )?);
            }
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
        album_artists,
        years,
    })
}

fn read_artist(
    id: Uuid,
    name: String,
    tracks: impl Iterator<Item = Result<TrackYoke, scanner::Error>>,
    known_albums: &HashSet<Uuid>,
    artwork: &HashMap<Uuid, String>,
) -> Result<Artist, scanner::Error> {
    let mut track_ids = Vec::new();
    let mut seen_albums = HashSet::new();
    let mut album_keys = Vec::new();
    for track in tracks {
        let track = track?;
        let track = track.get();
        let release = track.album_metadata.release_mbid;
        if known_albums.contains(&release) && seen_albums.insert(release) {
            album_keys.push(release.to_string());
        }
        track_ids.push(track.id.clone());
    }
    Ok(Artist {
        key: id.to_string(),
        name,
        artwork: artwork.get(&id).cloned(),
        track_ids,
        album_keys,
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

#[cfg(test)]
mod tests {
    use super::*;

    const WAVE: &[u8] = b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0";

    #[test]
    fn artist_catalog_requires_track_credits_for_artists() {
        use lofty::{
            config::WriteOptions,
            tag::{Accessor, ItemKey, Tag, TagExt, TagType},
        };

        let temp = std::env::temp_dir().join(format!("album-artists-test-{}", Uuid::new_v4()));
        let music = temp.join("music");
        fs::create_dir_all(&music).unwrap();

        for (index, (performer, album, album_artist)) in [
            ("Guest Singer", "Single", "Solo Act"),
            ("Guest Singer", "Compilation", "Various Artists"),
            ("Other Singer", "Compilation", "Various Artists"),
            ("Other Singer", "Guest Release", "Guest Singer"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut tag = Tag::new(TagType::Id3v2);
            tag.set_title(format!("Song {index}"));
            tag.set_artist(performer.into());
            tag.set_album(album.into());
            tag.insert_text(ItemKey::AlbumArtist, album_artist.into());
            let mut wave = Vec::new();
            tag.dump_to(&mut wave, WriteOptions::default()).unwrap();
            wave.extend_from_slice(WAVE);
            *wave.last_mut().unwrap() = index as u8;
            fs::write(music.join(format!("{index}.wav")), wave).unwrap();
        }

        let catalog = scan_music_folder(&music, &temp.join("cache")).unwrap();
        fs::remove_dir_all(temp).unwrap();

        let names: Vec<_> = catalog
            .artists
            .iter()
            .map(|artist| artist.name.as_str())
            .collect();
        assert_eq!(names, ["Guest Singer", "Other Singer"]);
        let guest = &catalog.artists[0];
        let guest_tracks: HashSet<_> = catalog
            .tracks
            .iter()
            .filter(|track| track.artist_keys.contains(&guest.key))
            .map(|track| &track.id)
            .collect();
        assert_eq!(guest.track_ids.len(), 2);
        assert_eq!(guest.track_ids.iter().collect::<HashSet<_>>(), guest_tracks);
        let guest_release = catalog
            .albums
            .iter()
            .find(|album| album.name == "Guest Release")
            .unwrap();
        assert_eq!(guest.album_keys.len(), 2);
        assert!(!guest.album_keys.contains(&guest_release.key));
        let names: Vec<_> = catalog
            .album_artists
            .iter()
            .map(|artist| artist.name.as_str())
            .collect();
        assert_eq!(names, ["Guest Singer", "Solo Act", "Various Artists"]);
        let guest_album_artist = &catalog.album_artists[0];
        assert_eq!(guest_album_artist.key, guest.key);
        assert_eq!(guest_album_artist.track_ids, guest_release.track_ids);
        assert_eq!(guest_album_artist.album_keys, [guest_release.key.clone()]);

        let compilation = catalog
            .albums
            .iter()
            .find(|album| album.name == "Compilation")
            .unwrap();
        let album_artist = &catalog.album_artists[2];
        assert_eq!(
            compilation.artist_key.as_deref(),
            Some(album_artist.key.as_str())
        );
        assert_eq!(album_artist.album_keys, [compilation.key.clone()]);
        assert_eq!(album_artist.track_ids, compilation.track_ids);
        assert_eq!(album_artist.track_ids.len(), 2);
    }

    #[test]
    fn rebuild_replaces_both_caches_and_rereads_unchanged_file_metadata() {
        let temp = std::env::temp_dir().join(format!("library-rebuild-test-{}", Uuid::new_v4()));
        let music = temp.join("music");
        let cache = temp.join("cache");
        fs::create_dir_all(&music).unwrap();
        let song = music.join("song.wav");
        fs::write(&song, WAVE).unwrap();
        let original = scan_music_folder(&music, &cache).unwrap();
        assert_eq!(original.tracks.len(), 1);

        let old_db = cache.join("library-db/obsolete");
        let old_artwork = cache.join("artwork/obsolete.jpg");
        fs::write(&old_db, b"index").unwrap();
        fs::write(&old_artwork, b"cover").unwrap();
        assert!(
            rebuild_music_folder(cache.join("artwork"), &cache, &progress::NoProgress).is_err()
        );
        assert!(old_db.is_file() && old_artwork.is_file());

        let mtime = fs::metadata(&song).unwrap().modified().unwrap();
        let mut replacement = WAVE.to_vec();
        *replacement.last_mut().unwrap() = 1;
        fs::write(&song, &replacement).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&song)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let incremental = scan_music_folder(&music, &cache).unwrap();
        assert_eq!(incremental.tracks[0].id, original.tracks[0].id);

        let rebuilt = rebuild_music_folder(&music, &cache, &progress::NoProgress).unwrap();
        assert_eq!(rebuilt.tracks.len(), 1);
        assert_ne!(rebuilt.tracks[0].id, original.tracks[0].id);
        assert!(!old_db.exists() && !old_artwork.exists());
        assert!(cache.join("artwork").is_dir() && cache.join("library-db").is_dir());
        assert_eq!(fs::read(&song).unwrap(), replacement);
        fs::remove_dir_all(temp).unwrap();
    }
}
