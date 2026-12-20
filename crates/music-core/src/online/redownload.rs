//! Re-downloading a song's audio from a YouTube link while keeping its tags.
//!
//! This happens in two steps so the song can keep playing during the slow part:
//! - `prepare` downloads the audio into `<app cache>/downloads/redl-<id>/`.
//! - `commit` copies the original's tags (read at that moment, so a cover
//!   changed in the meantime is kept) onto the new audio, then swaps the file
//!   into place. The frontend releases the file from the player around the
//!   commit only.
//!
//! Downloads are always m4a. An m4a song keeps its path, and so its id. Any
//! other format is saved as `<same name>.m4a`, and every user's playlists and
//! likes are pointed at the new id.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex as StdMutex,
};

use lofty::{
    config::WriteOptions,
    file::{AudioFile, TaggedFileExt},
    probe::Probe,
};
use serde::Serialize;
use tokio::sync::watch;

use super::{download::DownloadState, Cancel, OnlineError};
use crate::{
    cover::{rename_with_retry, sibling_temp},
    library::create_track,
    lyrics::sidecar_path,
    track::Track,
};

pub const REDOWNLOAD_EVENT: &str = "redownload:update";

/// Progress for one song. Uses the download states `preparing`,
/// `downloading`, `tagging`, `failed` and `cancelled`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedownloadUpdate {
    pub track_id: String,
    #[serde(flatten)]
    pub state: DownloadState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedownloadResult {
    pub track: Track,
    /// Differs from `track.id` when the file moved to a new `.m4a` path.
    pub old_id: String,
}

struct Job {
    cancel: watch::Sender<bool>,
    job_dir: PathBuf,
    /// The downloaded audio, once `prepare` finished.
    staged: Option<PathBuf>,
}

/// Re-downloads keyed by the song's track id. One per song at a time.
pub struct Redownloads {
    jobs: StdMutex<HashMap<String, Job>>,
}

impl Redownloads {
    pub fn new() -> Self {
        Self { jobs: StdMutex::new(HashMap::new()) }
    }

    pub fn register(&self, track_id: &str, job_dir: PathBuf) -> Result<Cancel, OnlineError> {
        let mut jobs = self.jobs.lock().unwrap();

        if jobs.contains_key(track_id) {
            return Err(OnlineError::Other("This song is already being re-downloaded.".into()));
        }

        let (sender, receiver) = watch::channel(false);
        jobs.insert(track_id.to_string(), Job { cancel: sender, job_dir, staged: None });

        Ok(Cancel::new(receiver))
    }

    pub fn set_staged(&self, track_id: &str, staged: PathBuf) {
        if let Some(job) = self.jobs.lock().unwrap().get_mut(track_id) {
            job.staged = Some(staged);
        }
    }

    /// Removes the job and deletes its work folder.
    pub fn discard(&self, track_id: &str) {
        if let Some(job) = self.jobs.lock().unwrap().remove(track_id) {
            let _ = job.cancel.send(true);
            let _ = fs::remove_dir_all(&job.job_dir);
        }
    }

    /// Signals a running download to stop. Returns false if none is running.
    pub fn cancel(&self, track_id: &str) -> bool {
        match self.jobs.lock().unwrap().get(track_id) {
            Some(job) => {
                let _ = job.cancel.send(true);
                true
            }
            None => false,
        }
    }

    /// Takes a finished download for committing.
    pub fn take_staged(&self, track_id: &str) -> Option<(PathBuf, PathBuf)> {
        let mut jobs = self.jobs.lock().unwrap();
        let staged = jobs.get(track_id)?.staged.clone()?;
        let job = jobs.remove(track_id)?;

        Some((staged, job.job_dir))
    }
}

/// Checks that `path` is an existing file inside `music_folder`.
pub fn check_song_path(path: &Path, music_folder: &Path) -> Result<(), OnlineError> {
    let not_found = || OnlineError::Other("The song's file no longer exists.".into());
    let file = path.canonicalize().map_err(|_| not_found())?;

    if !file.is_file() {
        return Err(not_found());
    }

    let folder = music_folder
        .canonicalize()
        .map_err(|_| OnlineError::Other("Music folder not found.".into()))?;

    if file.starts_with(&folder) {
        Ok(())
    } else {
        Err(OnlineError::Other("Only songs in the music folder can be re-downloaded.".into()))
    }
}

fn is_m4a(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("m4a"))
}

/// Where the new audio goes: the same path for an m4a, otherwise the same
/// name as `.m4a`, with a " (2)" style suffix if that's taken.
pub(crate) fn target_path(original: &Path) -> PathBuf {
    if is_m4a(original) {
        return original.to_path_buf();
    }

    let stem = original
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Track".into());

    let mut candidate = original.with_file_name(format!("{}.m4a", stem));
    let mut n = 2;

    while candidate.exists() {
        candidate = original.with_file_name(format!("{} ({}).m4a", stem, n));
        n += 1;
    }

    candidate
}

/// Copies the original's tags and pictures onto the new m4a. An original
/// whose tags can't be read (perhaps why it's being replaced) leaves the new
/// file untagged; the title then still comes from the unchanged file name.
fn copy_tags(original: &Path, staged: &Path) -> Result<(), String> {
    let source_tag = Probe::open(original)
        .and_then(|probe| probe.read())
        .ok()
        .and_then(|file| file.primary_tag().or_else(|| file.first_tag()).cloned());

    let Some(mut tag) = source_tag else {
        return Ok(());
    };

    let tag_error = |error: lofty::error::LoftyError| format!("Couldn't tag the new audio: {}", error);
    let mut file = Probe::open(staged).and_then(|probe| probe.read()).map_err(tag_error)?;
    let tag_type = file.primary_tag_type();

    file.remove(tag_type);
    // Converts e.g. ID3v2 to MP4 atoms; pictures are kept.
    tag.re_map(tag_type);
    file.insert_tag(tag);
    file.save_to_path(staged, WriteOptions::default()).map_err(tag_error)
}

/// Moves `from` to `to`, copying when they're on different drives.
fn place(from: &Path, to: &Path) -> Result<(), String> {
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }

    fs::copy(from, to).map(|_| ()).map_err(|error| {
        let _ = fs::remove_file(to);
        format!("Couldn't copy the new audio into the music folder: {}", error)
    })
}

/// Tags the staged audio and swaps it in for `original`. The original is kept
/// as a backup until the new file is in place, and restored on failure.
fn swap_in(original: &Path, staged: &Path) -> Result<PathBuf, String> {
    if !original.is_file() {
        return Err("The song's file no longer exists.".into());
    }

    copy_tags(original, staged)?;

    let target = target_path(original);
    // Next to the target first, so a slow cross-drive copy happens before
    // the original is touched.
    let incoming = sibling_temp(&target, "redownload.part");
    place(staged, &incoming)?;

    let backup = sibling_temp(original, "redownload-backup");

    if let Err(error) = rename_with_retry(original, &backup) {
        let _ = fs::remove_file(&incoming);
        return Err(format!("Couldn't replace the song file (is it open elsewhere?): {}", error));
    }

    if let Err(error) = rename_with_retry(&incoming, &target) {
        let _ = rename_with_retry(&backup, original);
        let _ = fs::remove_file(&incoming);
        return Err(format!("Couldn't replace the song file: {}", error));
    }

    if let Err(error) = fs::remove_file(&backup) {
        eprintln!("Couldn't remove {}: {}", backup.display(), error);
    }

    Ok(target)
}

/// Keeps the song's `.lrc` beside it when the swap renamed the song.
fn move_lyrics(original: &Path, target: &Path) {
    let (from, to) = (sidecar_path(original), sidecar_path(target));

    if from == to || !from.exists() || to.exists() {
        return;
    }

    if let Err(error) = fs::rename(&from, &to) {
        eprintln!("Couldn't move {} to {}: {}", from.display(), to.display(), error);
    }
}

/// Swaps the downloaded audio in for the song `old_id`. Returns the re-read
/// song and its old id.
pub fn commit(original: &Path, staged: &Path, old_id: String) -> Result<RedownloadResult, String> {
    let target = swap_in(original, staged)?;
    move_lyrics(original, &target);
    let track = create_track(&target).ok_or("The new audio couldn't be read back.")?;

    Ok(RedownloadResult { track, old_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m4a_keeps_its_path() {
        let path = Path::new("/music/Artist/01 - Song.m4a");
        assert_eq!(target_path(path), path);

        let upper = Path::new("/music/Artist/01 - Song.M4A");
        assert_eq!(target_path(upper), upper);
    }

    #[test]
    fn lyrics_follow_a_renamed_song() {
        let dir = std::env::temp_dir().join(format!("redl-lyrics-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Song.lrc"), b"[00:01.00] hi").unwrap();

        move_lyrics(&dir.join("Song.mp3"), &dir.join("Song (2).m4a"));

        assert!(!dir.join("Song.lrc").exists());
        assert_eq!(fs::read_to_string(dir.join("Song (2).lrc")).unwrap(), "[00:01.00] hi");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn other_formats_become_m4a_with_a_free_name() {
        let dir = std::env::temp_dir().join(format!("redl-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let original = dir.join("Song.mp3");
        assert_eq!(target_path(&original), dir.join("Song.m4a"));

        fs::write(dir.join("Song.m4a"), b"").unwrap();
        assert_eq!(target_path(&original), dir.join("Song (2).m4a"));

        fs::remove_dir_all(&dir).unwrap();
    }
}
