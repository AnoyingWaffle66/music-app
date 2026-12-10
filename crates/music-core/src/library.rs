//! The music folder: scanning it into tracks (with an index that skips
//! unchanged files), track ids, and extracting embedded cover art.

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

use crate::track::Track;
use crate::storage::atomic_write;

/// Must match the decoders enabled on `rodio` in Cargo.toml: a listed format
/// that can't be decoded shows up in the library but fails to play. Opus and
/// WMA are left out because symphonia has no decoder for them.
pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "wav", "ogg", "oga",
    "m4a", "aac", "aiff", "aif",
];

pub fn is_supported_audio_file(path: &Path) -> bool {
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

/// How much encoded audio a track id covers. Enough to tell any two
/// recordings or encodes apart, while reading only the start of each file.
const CONTENT_ID_BYTES: usize = 1024 * 1024;

fn short_hash(hash: blake3::Hash) -> String {
    hash.to_hex().as_str()[..32].to_string()
}

/// The id tracks had before ids were based on content: a hash of the file's
/// path. Still used for files whose audio can't be read, and to migrate
/// playlists, likes and the saved queue from old ids.
pub fn legacy_track_id(uri: &str) -> String {
    short_hash(blake3::hash(uri.as_bytes()))
}

/// Identifies a song by its encoded audio: a hash of the first
/// [`CONTENT_ID_BYTES`] of the default track's packets, plus its sample rate
/// and length. Tags and embedded covers live outside the packets, so editing
/// them keeps the id; moving, renaming or copying the file to another device
/// keeps it too. Replacing the audio (a re-download) changes it.
///
/// None when the file can't be demuxed.
pub fn content_track_id(path: &Path) -> Option<String> {
    use symphonia::core::{
        formats::FormatOptions, io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
    };

    let file = fs::File::open(path).ok()?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|ext| ext.to_str()) {
        hint.with_extension(extension);
    }

    let mut format = symphonia::default::get_probe()
        .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
        .ok()?
        .format;

    let track = format.default_track()?;
    let audio_track = track.id;

    let mut hasher = blake3::Hasher::new();
    hasher.update(b"music-track-v1\0");
    hasher.update(&track.codec_params.sample_rate.unwrap_or(0).to_le_bytes());
    hasher.update(&track.codec_params.n_frames.unwrap_or(0).to_le_bytes());

    let mut hashed = 0;

    while hashed < CONTENT_ID_BYTES {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            // End of stream, or data past the audio that isn't a packet.
            Err(_) => break,
        };

        if packet.track_id() != audio_track {
            continue;
        }

        hasher.update(&packet.data);
        hashed += packet.data.len();
    }

    // A file with no audio packets has nothing to identify it by.
    (hashed > 0).then(|| short_hash(hasher.finalize()))
}

/// The id for the file at `path`: its content id, or the path-based id when
/// the audio can't be read.
pub fn track_id_for(path: &Path) -> String {
    content_track_id(path).unwrap_or_else(|| legacy_track_id(&path.to_string_lossy()))
}

/// Copies of the same audio share a content id, but ids must be unique. The
/// copy whose path (relative to `root`) sorts first keeps the content id; the
/// others get one derived from it and their relative path, which is the same
/// on every device that has the same folder layout.
fn disambiguate_duplicate_ids(tracks: &mut [Track], root: &Path) {
    let relative = |track: &Track| -> String {
        let path = Path::new(&track.uri);
        path.strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    };

    let mut by_id: HashMap<String, Vec<usize>> = HashMap::new();

    for (index, track) in tracks.iter().enumerate() {
        by_id.entry(track.id.clone()).or_default().push(index);
    }

    for (id, mut indices) in by_id {
        if indices.len() < 2 {
            continue;
        }

        indices.sort_by_cached_key(|&index| relative(&tracks[index]));

        for &index in &indices[1..] {
            let key = format!("{}\0{}", id, relative(&tracks[index]));
            tracks[index].id = short_hash(blake3::hash(key.as_bytes()));
        }
    }
}

/// Maps each uri to the path-based id it had before content ids, so the
/// frontend can migrate ids it saved.
pub fn legacy_track_ids(uris: Vec<String>) -> HashMap<String, String> {
    uris.into_iter()
        .map(|uri| {
            let id = legacy_track_id(&uri);
            (uri, id)
        })
        .collect()
}

pub fn create_track(path: &Path) -> Option<Track> {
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
        id: track_id_for(path),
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
/// Version 3: ids are content ids instead of path hashes.
const LIBRARY_INDEX_VERSION: u32 = 3;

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

/// Scans `path` for supported audio files and returns their tracks, sorted
/// by title. `index_path` caches each file's track by mtime and size, so
/// unchanged files aren't read again. Blocking: reads every new file.
/// Why the music folder at `path` can't be read right now, in words for
/// the user, or None when it can. A network drive that dropped out shows up
/// here as a stale file handle or a lost connection.
pub fn folder_problem(path: &Path) -> Option<String> {
    match std::fs::read_dir(path) {
        Ok(_) => None,
        Err(error) => Some(describe_folder_error(path, &error)),
    }
}

/// `ESTALE` and `ENOTCONN`: a network drive (NFS, SMB, sshfs) that lost
/// its connection to the machine sharing it.
fn is_lost_mount(error: &std::io::Error) -> bool {
    let Some(code) = error.raw_os_error() else { return false };

    if cfg!(target_os = "linux") || cfg!(target_os = "android") {
        code == 116 || code == 107
    } else if cfg!(target_os = "macos") {
        code == 70 || code == 57
    } else {
        false
    }
}

fn describe_folder_error(path: &Path, error: &std::io::Error) -> String {
    let folder = path.display();

    if is_lost_mount(error) {
        return format!(
            "The music folder {} is on a network drive that stopped responding ({}).              Remount the drive on the server; the songs come back by themselves once it's reachable.",
            folder, error
        );
    }

    match error.kind() {
        std::io::ErrorKind::NotFound => format!(
            "The music folder {} doesn't exist. If it's on a drive, check that the drive is mounted.",
            folder
        ),
        std::io::ErrorKind::PermissionDenied => format!("No permission to read the music folder {}.", folder),
        _ if path.exists() && !path.is_dir() => format!("The music folder {} isn't a folder.", folder),
        _ => format!("Can't read the music folder {}: {}", folder, error),
    }
}

pub fn scan_music_folder(
    path: String,
    index_path: PathBuf,
) -> Result<Vec<Track>, String> {
    let root = PathBuf::from(&path);

    if let Some(problem) = folder_problem(&root) {
        return Err(problem);
    }

    // Walking is cheap (directory reads + stat); tag parsing is the
    // expensive part, so collect candidates first and parse them in parallel.
    // Hidden files and folders are skipped: half-written downloads and
    // covers (`.Song.part.m4a`), Android's trash (`.trashed-…`), macOS's
    // `._Song.mp3` shadows.
    let candidates: Vec<(PathBuf, Option<FileFingerprint>)> = WalkDir::new(&root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.'))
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

    // The index keeps each file's own content id; duplicates are resolved
    // per scan, since which copy keeps the id depends on the others.
    let mut tracks: Vec<Track> = scanned.into_iter().map(|(_, track)| track).collect();

    disambiguate_duplicate_ids(&mut tracks, &root);

    tracks.sort_by_cached_key(|track| track.title.to_lowercase());

    Ok(tracks)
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

pub fn extract_and_cache_artwork(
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

#[cfg(test)]
mod tests {
    use super::*;
    use lofty::{
        config::WriteOptions,
        tag::{Accessor, Tag, TagType},
    };

    /// A mono 16-bit WAV whose samples follow `seed`, long enough to span
    /// several packets.
    fn write_wav(path: &Path, seed: u16) {
        let samples: Vec<u8> = (0..44_100u32)
            .flat_map(|i| ((i as u16).wrapping_mul(seed)).to_le_bytes())
            .collect();

        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + samples.len() as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes()); // PCM
        bytes.extend_from_slice(&1u16.to_le_bytes()); // mono
        bytes.extend_from_slice(&44_100u32.to_le_bytes());
        bytes.extend_from_slice(&(44_100u32 * 2).to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(samples.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&samples);

        fs::write(path, bytes).unwrap();
    }

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("track-id-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn content_id_survives_tag_edits_and_moves() {
        let dir = temp_dir();
        let path = dir.join("song.wav");
        write_wav(&path, 7);

        let before = content_track_id(&path).expect("wav should be readable");
        let size_before = fs::metadata(&path).unwrap().len();

        let mut tagged = lofty::read_from_path(&path).unwrap();
        let mut tag = Tag::new(TagType::Id3v2);
        tag.set_title("A new title".into());
        tag.set_artist("Someone".into());
        tagged.insert_tag(tag);
        tagged.save_to_path(&path, WriteOptions::default()).unwrap();

        // The tag really was written, so the file's bytes changed.
        assert!(fs::metadata(&path).unwrap().len() > size_before);
        assert_eq!(content_track_id(&path).as_deref(), Some(before.as_str()));

        let moved = dir.join("elsewhere").join("renamed.wav");
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::rename(&path, &moved).unwrap();
        assert_eq!(content_track_id(&moved).as_deref(), Some(before.as_str()));

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn different_audio_gets_a_different_id() {
        let dir = temp_dir();
        write_wav(&dir.join("a.wav"), 7);
        write_wav(&dir.join("b.wav"), 11);

        assert_ne!(
            content_track_id(&dir.join("a.wav")),
            content_track_id(&dir.join("b.wav"))
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn unreadable_files_fall_back_to_the_path_id() {
        let dir = temp_dir();
        let path = dir.join("broken.mp3");
        fs::write(&path, b"not audio").unwrap();

        assert_eq!(content_track_id(&path), None);
        assert_eq!(track_id_for(&path), legacy_track_id(&path.to_string_lossy()));

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn duplicate_copies_get_unique_stable_ids() {
        let root = Path::new("/music");
        let track = |uri: &str| create_track_stub("same", uri);
        let mut tracks = vec![
            track("/music/b/copy.wav"),
            track("/music/a/original.wav"),
            create_track_stub("other", "/music/c.wav"),
        ];

        disambiguate_duplicate_ids(&mut tracks, root);

        // The copy whose relative path sorts first keeps the content id.
        assert_eq!(tracks[1].id, "same");
        assert_ne!(tracks[0].id, "same");
        assert_eq!(tracks[2].id, "other");

        // The same layout gives the same ids, whatever order the scan found them in.
        let mut again = vec![track("/music/a/original.wav"), track("/music/b/copy.wav")];
        disambiguate_duplicate_ids(&mut again, root);
        assert_eq!(again[1].id, tracks[0].id);
    }

    fn create_track_stub(id: &str, uri: &str) -> Track {
        Track {
            id: id.into(),
            title: "t".into(),
            artist: None,
            album: None,
            genre: None,
            year: None,
            track_number: None,
            disc_number: None,
            duration: None,
            isrc: None,
            musicbrainz_recording_id: None,
            cover_art: None,
            source_id: "local".into(),
            uri: uri.into(),
        }
    }
}
