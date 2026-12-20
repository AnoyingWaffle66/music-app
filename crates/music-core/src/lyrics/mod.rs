//! Song lyrics, kept as an `.lrc` file next to the song (`Song.m4a` →
//! `Song.lrc`).
//!
//! A sidecar that exists always wins, whether the user made it or it came
//! from LRCLIB, and is never overwritten. Songs without one are looked up on
//! LRCLIB when they're downloaded or first asked about; a song LRCLIB has
//! nothing for is recorded (see [`store`]) and not asked about again unless
//! the user asks for a fresh search.

pub mod lrclib;
mod store;

use std::{
    fs,
    future::Future,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use serde::Serialize;

use crate::{online::OnlineError, track::Track};

pub use lrclib::{Lookup, LyricsQuery};
pub use store::MissingKind;

use lrclib::Lrclib;
use store::MissingStore;

pub const MISSING_FILE: &str = "lyrics-missing.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LyricsStatus {
    Found,
    None,
    Instrumental,
}

/// Sent to the frontend as `{ status, lrc? }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsResult {
    pub status: LyricsStatus,
    /// The `.lrc` text: timestamped lines, or plain text when unsynced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lrc: Option<String>,
}

impl LyricsResult {
    fn found(lrc: String) -> Self {
        Self { status: LyricsStatus::Found, lrc: Some(lrc) }
    }

    fn missing(kind: MissingKind) -> Self {
        let status = match kind {
            MissingKind::None => LyricsStatus::None,
            MissingKind::Instrumental => LyricsStatus::Instrumental,
        };
        Self { status, lrc: None }
    }
}

/// Where the lyrics of the song at `audio` live.
pub fn sidecar_path(audio: &Path) -> PathBuf {
    audio.with_extension("lrc")
}

/// What to ask LRCLIB for a song.
pub fn query_for(track: &Track) -> LyricsQuery {
    LyricsQuery {
        title: track.title.clone(),
        artist: track.artist.clone(),
        album: track.album.clone(),
        duration: track.duration,
    }
}

/// Reads a sidecar, or None if there isn't one. Tolerates a BOM and
/// non-UTF-8 bytes (hand-made files from other players).
fn read_sidecar(path: &Path) -> Result<Option<String>, OnlineError> {
    match fs::read(path) {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            Ok(Some(text.trim_start_matches('\u{feff}').to_string()))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(OnlineError::Other(format!("Couldn't read the lyrics file: {}", error))),
    }
}

/// Writes `text` to `path` unless a file is already there (it wins).
fn write_sidecar(path: &Path, text: &str) -> std::io::Result<()> {
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)?;

    file.write_all(text.as_bytes()).inspect_err(|_| {
        drop(fs::remove_file(path));
    })
}

/// Lyrics lookups and the record of songs that have none. Shared behind an `Arc`.
pub struct Lyrics {
    lrclib: Lrclib,
    missing: MissingStore,
}

impl Lyrics {
    /// Keeps its record of songs without lyrics in `data_dir`.
    pub fn new(data_dir: &Path) -> Result<Self, String> {
        Ok(Self {
            lrclib: Lrclib::new().map_err(|error| error.to_string())?,
            missing: MissingStore::new(data_dir.join(MISSING_FILE)),
        })
    }

    /// Asks LRCLIB about a song, without saving anything.
    pub async fn lookup(&self, query: &LyricsQuery) -> Result<Lookup, OnlineError> {
        self.lrclib.lookup(query).await
    }

    /// Saves what LRCLIB said about the song `track_id` at `audio`: a sidecar
    /// with its lyrics (unless one exists), or a record that it has none.
    pub fn save(&self, audio: &Path, track_id: &str, lookup: Lookup) -> Result<LyricsResult, OnlineError> {
        let (synced, plain) = match lookup {
            Lookup::NotFound => {
                self.missing.record(track_id, MissingKind::None);
                return Ok(LyricsResult::missing(MissingKind::None));
            }
            Lookup::Found { instrumental: true, synced: None, plain: None } => {
                self.missing.record(track_id, MissingKind::Instrumental);
                return Ok(LyricsResult::missing(MissingKind::Instrumental));
            }
            Lookup::Found { synced, plain, .. } => (synced, plain),
        };

        let Some(text) = synced.or(plain) else {
            self.missing.record(track_id, MissingKind::Instrumental);
            return Ok(LyricsResult::missing(MissingKind::Instrumental));
        };

        self.missing.forget(track_id);

        let path = sidecar_path(audio);
        match write_sidecar(&path, &text) {
            Ok(()) => Ok(LyricsResult::found(text)),
            // Someone put one there meanwhile: theirs wins.
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(read_sidecar(&path)?
                .map(LyricsResult::found)
                .unwrap_or_else(|| LyricsResult::found(text))),
            Err(error) => {
                // Still show them; they'll be fetched again next time.
                eprintln!("Couldn't save lyrics to {}: {}", path.display(), error);
                Ok(LyricsResult::found(text))
            }
        }
    }

    /// Forgets that a song has no lyrics (e.g. its audio was replaced).
    pub fn forget(&self, track_id: &str) {
        self.missing.forget(track_id);
    }

    /// The lyrics of `track`, whose file is `audio`: its sidecar, else what
    /// LRCLIB has (saved as a sidecar). A song recorded as having none isn't
    /// looked up again unless `refresh`.
    pub async fn lyrics_for(&self, audio: &Path, track: &Track, refresh: bool) -> Result<LyricsResult, OnlineError> {
        self.resolve(audio, track, refresh, |query| async move { self.lrclib.lookup(&query).await })
            .await
    }

    async fn resolve<F, Fut>(&self, audio: &Path, track: &Track, refresh: bool, fetch: F) -> Result<LyricsResult, OnlineError>
    where
        F: FnOnce(LyricsQuery) -> Fut,
        Fut: Future<Output = Result<Lookup, OnlineError>>,
    {
        if let Some(text) = read_sidecar(&sidecar_path(audio))? {
            return Ok(LyricsResult::found(text));
        }

        if !refresh {
            if let Some(kind) = self.missing.get(&track.id) {
                return Ok(LyricsResult::missing(kind));
            }
        }

        let lookup = fetch(query_for(track)).await?;
        self.save(audio, &track.id, lookup)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::online::block_on;

    fn setup(name: &str) -> (PathBuf, Lyrics, PathBuf, Track) {
        let dir = std::env::temp_dir().join(format!("lyrics-{}-{}", name, uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("Song.m4a");
        fs::write(&audio, b"audio").unwrap();

        let track = Track {
            id: "track-1".into(),
            title: "Song".into(),
            artist: Some("Artist".into()),
            album: Some("Album".into()),
            genre: None,
            year: None,
            track_number: None,
            disc_number: None,
            duration: Some(200.0),
            isrc: None,
            musicbrainz_recording_id: None,
            cover_art: None,
            source_id: "local".into(),
            uri: audio.to_string_lossy().into_owned(),
        };

        let lyrics = Lyrics::new(&dir).unwrap();
        (dir, lyrics, audio, track)
    }

    fn found(text: &str) -> Lookup {
        Lookup::Found { synced: Some(text.into()), plain: None, instrumental: false }
    }

    #[test]
    fn a_sidecar_wins_without_asking() {
        let (dir, lyrics, audio, track) = setup("sidecar");
        fs::write(sidecar_path(&audio), "\u{feff}[00:01.00] mine").unwrap();

        let result = block_on(lyrics.resolve(&audio, &track, false, |_| async {
            panic!("shouldn't ask LRCLIB");
            #[allow(unreachable_code)]
            Ok(Lookup::NotFound)
        }))
        .unwrap();

        assert_eq!(result, LyricsResult::found("[00:01.00] mine".into()));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn found_lyrics_are_saved_next_to_the_song() {
        let (dir, lyrics, audio, track) = setup("found");

        let result =
            block_on(lyrics.resolve(&audio, &track, false, |query| async move {
                assert_eq!(query.title, "Song");
                assert_eq!(query.duration, Some(200.0));
                Ok(found("[00:01.00] hello"))
            }))
            .unwrap();

        assert_eq!(result, LyricsResult::found("[00:01.00] hello".into()));
        assert_eq!(fs::read_to_string(sidecar_path(&audio)).unwrap(), "[00:01.00] hello");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn plain_lyrics_are_used_when_unsynced() {
        let (dir, lyrics, audio, track) = setup("plain");
        let lookup = Lookup::Found { synced: None, plain: Some("words".into()), instrumental: false };

        let result = lyrics.save(&audio, &track.id, lookup).unwrap();

        assert_eq!(result, LyricsResult::found("words".into()));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn saving_never_overwrites_a_sidecar() {
        let (dir, lyrics, audio, track) = setup("no-clobber");
        fs::write(sidecar_path(&audio), "mine").unwrap();

        let result = lyrics.save(&audio, &track.id, found("[00:01.00] theirs")).unwrap();

        assert_eq!(result, LyricsResult::found("mine".into()));
        assert_eq!(fs::read_to_string(sidecar_path(&audio)).unwrap(), "mine");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn songs_without_lyrics_are_asked_about_once() {
        let (dir, lyrics, audio, track) = setup("missing");
        let asked = AtomicUsize::new(0);
        let ask = |_| async {
            asked.fetch_add(1, Ordering::SeqCst);
            Ok(Lookup::NotFound)
        };

        let none = LyricsResult { status: LyricsStatus::None, lrc: None };
        assert_eq!(block_on(lyrics.resolve(&audio, &track, false, ask)).unwrap(), none);
        assert_eq!(block_on(lyrics.resolve(&audio, &track, false, ask)).unwrap(), none);
        assert_eq!(asked.load(Ordering::SeqCst), 1);

        // Remembered across restarts.
        let reopened = Lyrics::new(&dir).unwrap();
        assert_eq!(block_on(reopened.resolve(&audio, &track, false, ask)).unwrap(), none);
        assert_eq!(asked.load(Ordering::SeqCst), 1);

        // A fresh search asks again, and a hit clears the record.
        let result =
            block_on(reopened.resolve(&audio, &track, true, |_| async { Ok(found("[00:01.00] at last")) })).unwrap();
        assert_eq!(result.status, LyricsStatus::Found);
        assert_eq!(MissingStore::new(dir.join(MISSING_FILE)).get(&track.id), None);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn instrumentals_are_recorded() {
        let (dir, lyrics, audio, track) = setup("instrumental");
        let lookup = Lookup::Found { synced: None, plain: None, instrumental: true };

        let result = lyrics.save(&audio, &track.id, lookup).unwrap();

        assert_eq!(result.status, LyricsStatus::Instrumental);
        assert!(!sidecar_path(&audio).exists());
        let again = block_on(lyrics.resolve(&audio, &track, false, |_| async {
            Err(OnlineError::Network("shouldn't ask".into()))
        }))
        .unwrap();
        assert_eq!(again.status, LyricsStatus::Instrumental);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn failures_to_ask_record_nothing() {
        let (dir, lyrics, audio, track) = setup("offline");

        let result = block_on(lyrics.resolve(&audio, &track, false, |_| async {
            Err(OnlineError::Network("offline".into()))
        }));

        assert!(matches!(result, Err(OnlineError::Network(_))));
        assert_eq!(lyrics.missing.get(&track.id), None);
        let _ = fs::remove_dir_all(dir);
    }
}
