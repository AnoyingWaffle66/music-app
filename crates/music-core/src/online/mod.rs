//! Online search (Deezer, with MusicBrainz as fallback) and downloads (yt-dlp).
//!
//! [`OnlineService`] is independent of how progress reaches the UI: callers
//! pass an `emit` callback (Tauri events on the desktop).

mod deezer;
mod download;
pub mod library_match;
mod musicbrainz;
mod redownload;
mod text;
mod tools;
mod track;
mod youtube;

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
};

use serde::Serialize;
use tokio::sync::watch;

use crate::lyrics::Lyrics;

pub use download::{render_destination, DownloadState, DownloadUpdate, DEFAULT_NAMING_TEMPLATE};
pub use musicbrainz::core_title;
pub use track::{OnlineSource, OnlineTrack};
pub use tools::{ToolPaths, ToolsStatus};

use download::{download_audio, run_pipeline, DownloadManager, PipelineContext, PipelineResult};
use deezer::Deezer;
use musicbrainz::MusicBrainz;
pub use redownload::{RedownloadResult, RedownloadUpdate, REDOWNLOAD_EVENT};
use redownload::Redownloads;
use tools::Tools;

pub const DOWNLOAD_EVENT: &str = "download:update";

/// Errors sent to the frontend as `{ kind, message }`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum OnlineError {
    /// A newer search replaced this one; the UI should ignore it.
    Superseded,
    /// The service kept answering 503/429 (or Deezer's quota error) after retries.
    Busy(String),
    Network(String),
    /// yt-dlp couldn't be installed, updated or started.
    Tools(String),
    /// yt-dlp failed (region lock, age gate, YouTube changes, …).
    Download(String),
    Cancelled,
    Other(String),
}

impl std::fmt::Display for OnlineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Superseded => write!(f, "superseded by a newer search"),
            Self::Cancelled => write!(f, "cancelled"),
            Self::Busy(message)
            | Self::Network(message)
            | Self::Tools(message)
            | Self::Download(message)
            | Self::Other(message) => write!(f, "{}", message),
        }
    }
}

impl From<reqwest::Error> for OnlineError {
    fn from(error: reqwest::Error) -> Self {
        OnlineError::Network(error.to_string())
    }
}

/// A job's cancellation signal.
#[derive(Clone)]
pub struct Cancel(watch::Receiver<bool>);

impl Cancel {
    pub(crate) fn new(receiver: watch::Receiver<bool>) -> Self {
        Self(receiver)
    }

    /// Never fires; for work that isn't tied to a job.
    #[cfg(test)]
    pub fn never() -> Self {
        let (_, receiver) = watch::channel(false);
        Self(receiver)
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    pub fn check(&self) -> Result<(), OnlineError> {
        if self.is_cancelled() {
            Err(OnlineError::Cancelled)
        } else {
            Ok(())
        }
    }

    /// Resolves when cancelled. Pends forever if the sender is gone, since
    /// that means nobody can cancel any more.
    pub async fn cancelled(&mut self) {
        if self.0.wait_for(|cancelled| *cancelled).await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// Runs a command to completion, capturing output. Cancelling drops the
/// child, which kills it (commands are built with `kill_on_drop`).
pub(crate) async fn run_to_end(
    mut command: tokio::process::Command,
    cancel: &mut Cancel,
) -> Result<std::process::Output, OnlineError> {
    cancel.check()?;

    command.stdout(Stdio::piped()).stderr(Stdio::piped());

    let child = command
        .spawn()
        .map_err(|error| OnlineError::Tools(format!("Couldn't start yt-dlp: {}", error)))?;

    tokio::select! {
        output = child.wait_with_output() => {
            output.map_err(|error| OnlineError::Download(error.to_string()))
        }
        _ = cancel.cancelled() => Err(OnlineError::Cancelled),
    }
}

/// yt-dlp's most useful message is its last "ERROR:" line.
pub(crate) fn last_error_line(stderr: &[u8]) -> String {
    let stderr = String::from_utf8_lossy(stderr);

    stderr
        .lines()
        .rev()
        .find(|line| line.contains("ERROR"))
        .or_else(|| stderr.lines().rev().find(|line| !line.trim().is_empty()))
        .map(|line| line.trim().trim_start_matches("ERROR:").trim().to_string())
        .unwrap_or_else(|| "yt-dlp failed".to_string())
}

/// Which searches are current, per caller. A search that a newer one from
/// the same caller overtakes gives up (`Superseded`), so typing doesn't
/// queue stale requests; searches from different callers (devices sharing
/// a server) don't cancel each other.
#[derive(Default)]
pub(crate) struct SearchGenerations(std::sync::Mutex<std::collections::HashMap<String, u64>>);

impl SearchGenerations {
    pub fn start(&self, scope: &str) -> u64 {
        let mut generations = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let generation = generations.entry(scope.to_string()).or_insert(0);
        *generation += 1;
        *generation
    }

    pub fn is_current(&self, scope: &str, generation: u64) -> bool {
        let generations = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        generations.get(scope) == Some(&generation)
    }
}

/// Runs `future` to completion on a fresh runtime, for tests.
#[cfg(test)]
pub(crate) fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime")
        .block_on(future)
}

/// Search, matching, previews and downloads. Shared between callers behind
/// an `Arc`; downloads run as tasks on the current Tokio runtime.
pub struct OnlineService {
    deezer: Deezer,
    musicbrainz: MusicBrainz,
    tools: Tools,
    downloads: DownloadManager,
    redownloads: Redownloads,
    /// See [`render_destination`]; None for the default layout.
    naming_template: std::sync::RwLock<Option<String>>,
    /// While true, queued downloads wait; running ones finish.
    paused: watch::Sender<bool>,
    /// Downloads save the song's lyrics next to it when set.
    lyrics: Option<Arc<Lyrics>>,
}

impl OnlineService {
    /// `tools_dir` holds the yt-dlp this installs and keeps updated;
    /// `downloads_dir` holds each job's work folder while it runs.
    pub fn new(tools_dir: PathBuf, downloads_dir: PathBuf) -> Result<Self, String> {
        Ok(Self {
            deezer: Deezer::new().map_err(|error| error.to_string())?,
            musicbrainz: MusicBrainz::new().map_err(|error| error.to_string())?,
            tools: Tools::new(tools_dir).map_err(|error| error.to_string())?,
            downloads: DownloadManager::new(downloads_dir),
            redownloads: Redownloads::new(),
            naming_template: std::sync::RwLock::new(None),
            paused: watch::Sender::new(false),
            lyrics: None,
        })
    }

    /// Applies download settings: where songs go in the library (None: the
    /// default layout), how many download at once, and whether yt-dlp
    /// updates itself. Call within a Tokio runtime.
    pub fn configure(&self, naming_template: Option<String>, max_concurrent: usize, auto_update: bool) {
        *self.naming_template.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = naming_template;
        self.downloads.set_max_concurrent(max_concurrent);
        self.tools.set_auto_update(auto_update);
    }

    /// Like [`Self::new`], but yt-dlp is the app's own (the phone ships it
    /// and updates it): every yt-dlp command is built from `tools`.
    pub fn with_tools(tools: ToolPaths, downloads_dir: PathBuf) -> Result<Self, String> {
        Ok(Self {
            deezer: Deezer::new().map_err(|error| error.to_string())?,
            musicbrainz: MusicBrainz::new().map_err(|error| error.to_string())?,
            tools: Tools::external(tools).map_err(|error| error.to_string())?,
            downloads: DownloadManager::new(downloads_dir),
            redownloads: Redownloads::new(),
            naming_template: std::sync::RwLock::new(None),
            paused: watch::Sender::new(false),
            lyrics: None,
        })
    }

    /// Downloads also fetch each song's lyrics, saved as an `.lrc` beside it.
    pub fn with_lyrics(mut self, lyrics: Arc<Lyrics>) -> Self {
        self.lyrics = Some(lyrics);
        self
    }

    pub fn lyrics(&self) -> Option<&Arc<Lyrics>> {
        self.lyrics.as_ref()
    }

    /// Pauses or resumes downloads. Paused, queued downloads stay queued and
    /// nothing new starts; ones already running finish.
    pub fn set_downloads_paused(&self, paused: bool) {
        self.paused.send_replace(paused);
    }

    pub fn downloads_paused(&self) -> bool {
        *self.paused.borrow()
    }

    /// A download slot, once downloads aren't paused.
    async fn download_slot(&self) -> Result<tokio::sync::OwnedSemaphorePermit, OnlineError> {
        let mut paused = self.paused.subscribe();
        loop {
            paused
                .wait_for(|paused| !*paused)
                .await
                .map_err(|_| OnlineError::Other("Download queue closed".into()))?;
            let permit = self
                .downloads
                .slots()
                .acquire_owned()
                .await
                .map_err(|_| OnlineError::Other("Download queue closed".into()))?;
            // Paused while waiting for the slot: give it back and wait again.
            if !*self.paused.borrow() {
                return Ok(permit);
            }
        }
    }

    /// Updates (or installs) yt-dlp now.
    pub async fn update_tools(&self) -> Result<ToolsStatus, OnlineError> {
        self.tools.update_now().await
    }

    /// Ranked results, best first: from `source` when one is given (the
    /// user picked it), else from Deezer, or from MusicBrainz when Deezer
    /// fails or finds nothing (MusicBrainz's query tolerates typos).
    /// Fails with `superseded` when a newer search from the same `scope`
    /// (one per device) started meanwhile.
    pub async fn search(
        &self,
        query: &str,
        scope: &str,
        source: Option<OnlineSource>,
    ) -> Result<Vec<OnlineTrack>, OnlineError> {
        match source {
            Some(OnlineSource::Deezer) => return self.deezer.search(query, scope).await,
            Some(OnlineSource::Musicbrainz) => return self.musicbrainz.search(query, scope).await,
            None => {}
        }

        match self.deezer.search(query, scope).await {
            Ok(results) if !results.is_empty() => return Ok(results),
            Ok(_) => {}
            Err(OnlineError::Superseded) => return Err(OnlineError::Superseded),
            Err(error) => eprintln!("Deezer search failed, using MusicBrainz: {}", error),
        }

        self.musicbrainz.search(query, scope).await
    }

    /// The online track for a song known by title/artist/ISRC (used when
    /// importing from Spotify), or None when nothing matches confidently.
    /// Tries Deezer first, then MusicBrainz.
    pub async fn find_recording(
        &self,
        title: &str,
        artist: &str,
        isrc: Option<&str>,
        length_ms: Option<u64>,
    ) -> Result<Option<OnlineTrack>, OnlineError> {
        match self.deezer.find_recording(title, artist, isrc, length_ms).await {
            Ok(Some(track)) => return Ok(Some(track)),
            Ok(None) => {}
            Err(error) => eprintln!("Deezer match failed, using MusicBrainz: {}", error),
        }

        self.musicbrainz.find_recording(title, artist, isrc, length_ms).await
    }

    /// A fresh 30-second preview URL for a Deezer result (search results'
    /// URLs expire), or None when there is none.
    pub async fn preview_url(&self, recording_id: &str) -> Result<Option<String>, OnlineError> {
        self.deezer.preview_url(recording_id).await
    }

    /// What's installed, without installing anything.
    pub async fn tools_status(&self) -> ToolsStatus {
        self.tools.status().await
    }

    /// Installs/updates yt-dlp now instead of on the first download.
    pub async fn prepare_tools(&self) -> Result<ToolsStatus, OnlineError> {
        self.tools.ensure().await?;
        Ok(self.tools.status().await)
    }

    /// Starts downloading `track` into `music_folder` and returns the job
    /// id; progress goes to `emit`. Asking for a recording that's already
    /// downloading returns the existing job's id.
    ///
    /// `source_url` downloads that YouTube video instead of searching for
    /// one (used after a `needsChoice` result). Non-YouTube links are
    /// rejected. Must be called within a Tokio runtime.
    pub fn start_download(
        self: &Arc<Self>,
        track: OnlineTrack,
        music_folder: PathBuf,
        source_url: Option<String>,
        emit: impl Fn(DownloadUpdate) + Send + Sync + 'static,
    ) -> Result<String, OnlineError> {
        let source_url = source_url
            .as_deref()
            .map(youtube::validate_source_url)
            .transpose()?;

        let (job_id, mut cancel) = match self.downloads.register(&track.recording_id) {
            Ok(registered) => registered,
            Err(existing) => return Ok(existing),
        };

        let service = Arc::clone(self);
        let id = job_id.clone();

        let emit = {
            let job_id = job_id.clone();
            let recording_id = track.recording_id.clone();

            move |state: DownloadState| {
                emit(DownloadUpdate {
                    job_id: job_id.clone(),
                    recording_id: recording_id.clone(),
                    state,
                })
            }
        };

        emit(DownloadState::Queued);

        tokio::spawn(async move {
            let mut pipeline_cancel = cancel.clone();
            let run = async {
                let _permit = service.download_slot().await?;
                let context = PipelineContext {
                    tools: &service.tools,
                    deezer: &service.deezer,
                    musicbrainz: &service.musicbrainz,
                    lyrics: service.lyrics.as_deref(),
                    placement: service.downloads.placement(),
                    job_dir: service.downloads.job_dir(&id),
                    music_folder,
                    naming_template: service
                        .naming_template
                        .read()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone(),
                };

                run_pipeline(context, &track, source_url.as_deref(), &mut pipeline_cancel, &emit).await
            };

            let outcome = tokio::select! {
                result = run => result,
                _ = cancel.cancelled() => Err(OnlineError::Cancelled),
            };

            service.downloads.finish(&id);

            emit(match outcome {
                Ok(PipelineResult::Done(track)) => DownloadState::Done { track },
                Ok(PipelineResult::NeedsChoice(candidates)) => DownloadState::NeedsChoice { candidates },
                Err(OnlineError::Cancelled) => DownloadState::Cancelled,
                Err(error) => DownloadState::Failed { error },
            });
        });

        Ok(job_id)
    }

    /// Cancels a queued or running download. Returns false if it wasn't running.
    pub fn cancel_download(&self, job_id: &str) -> bool {
        self.downloads.cancel(job_id)
    }

    /// Downloads new audio for the song `track_id` at `path` from a YouTube
    /// link, without touching the song yet. Resolves once the audio is ready
    /// to commit with [`Self::redownload_commit`]; progress goes to `emit`.
    pub async fn redownload_prepare(
        &self,
        track_id: String,
        path: &Path,
        url: &str,
        music_folder: &Path,
        emit: impl Fn(RedownloadUpdate) + Send + Sync,
    ) -> Result<(), OnlineError> {
        let url = youtube::validate_source_url(url)?;
        redownload::check_song_path(path, music_folder)?;

        let job_dir = self.downloads.job_dir(&format!("redl-{}", uuid::Uuid::new_v4()));
        let mut cancel = self.redownloads.register(&track_id, job_dir.clone())?;

        let emit = |state: DownloadState| {
            emit(RedownloadUpdate { track_id: track_id.clone(), state })
        };

        emit(DownloadState::Preparing);

        let outcome: Result<PathBuf, OnlineError> = async {
            let tools = self.tools.ensure().await?;
            cancel.check()?;

            let slots = self.downloads.slots();
            let _permit = tokio::select! {
                permit = slots.acquire_owned() => permit
                    .map_err(|_| OnlineError::Other("Download queue closed".into()))?,
                _ = cancel.cancelled() => return Err(OnlineError::Cancelled),
            };

            tokio::fs::create_dir_all(&job_dir)
                .await
                .map_err(|error| OnlineError::Other(format!("Couldn't create download folder: {}", error)))?;

            emit(DownloadState::Downloading { progress: None });
            let audio = download_audio(&tools, &url, &job_dir, &mut cancel.clone(), &emit).await?;
            cancel.check()?;

            Ok(audio)
        }
        .await;

        match outcome {
            Ok(audio) => {
                self.redownloads.set_staged(&track_id, audio);
                emit(DownloadState::Tagging);
                Ok(())
            }
            Err(error) => {
                self.redownloads.discard(&track_id);
                emit(match &error {
                    OnlineError::Cancelled => DownloadState::Cancelled,
                    error => DownloadState::Failed { error: error.clone() },
                });
                Err(error)
            }
        }
    }

    /// Swaps the audio downloaded by [`Self::redownload_prepare`] in for
    /// the song `track_id` at `path`, keeping its tags. Ids come from the
    /// audio, so the result's track has a new id; callers update references
    /// to the old one (see `user_data::migrate_track_id`).
    pub async fn redownload_commit(
        &self,
        track_id: String,
        path: PathBuf,
    ) -> Result<RedownloadResult, OnlineError> {
        let (staged, job_dir) = self
            .redownloads
            .take_staged(&track_id)
            .ok_or_else(|| OnlineError::Other("No re-download is ready for this song.".into()))?;

        let result = tokio::task::spawn_blocking(move || {
            let result = redownload::commit(&path, &staged, track_id);
            let _ = std::fs::remove_dir_all(&job_dir);
            result
        })
        .await
        .map_err(|error| OnlineError::Other(error.to_string()))?
        .map_err(OnlineError::Other)?;

        // New audio, new id: the old id's "no lyrics" record no longer applies.
        if let Some(lyrics) = &self.lyrics {
            lyrics.forget(&result.old_id);
        }

        Ok(result)
    }

    /// Cancels a re-download in progress, or discards one that's ready but
    /// not committed. Returns false if there was none.
    pub fn cancel_redownload(&self, track_id: &str) -> bool {
        let existed = self.redownloads.take_staged(track_id).map(|(_, dir)| {
            let _ = std::fs::remove_dir_all(dir);
        });

        if existed.is_some() {
            return true;
        }

        // Still downloading: signal it; `redownload_prepare` cleans up.
        self.redownloads.cancel(track_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `cargo test -p music-core search_uses_the_picked_source -- --ignored`
    #[tokio::test]
    #[ignore = "network"]
    async fn search_uses_the_picked_source() {
        let work = std::env::temp_dir().join("music-core-search-source-test");
        let service = OnlineService::new(work.join("bin"), work.join("downloads")).unwrap();

        for source in [OnlineSource::Deezer, OnlineSource::Musicbrainz] {
            let results = service.search("radiohead creep", "test", Some(source)).await.unwrap();
            assert!(!results.is_empty(), "{source:?} found nothing");
            assert!(results.iter().all(|track| track.source == source), "{source:?} returned another source's results");
        }
    }

    #[test]
    fn searches_only_supersede_their_own_scope() {
        let searches = SearchGenerations::default();
        let a1 = searches.start("a");
        let b1 = searches.start("b");
        let a2 = searches.start("a");

        assert!(!searches.is_current("a", a1));
        assert!(searches.is_current("a", a2));
        assert!(searches.is_current("b", b1));
    }

    #[test]
    fn paused_downloads_wait_and_can_be_cancelled() {
        let dir = std::env::temp_dir().join(format!("music-core-pause-{}", std::process::id()));
        let service = Arc::new(OnlineService::new(dir.join("bin"), dir.join("downloads")).expect("service"));
        service.set_downloads_paused(true);
        assert!(service.downloads_paused());

        let track: OnlineTrack = serde_json::from_value(serde_json::json!({
            "recordingId": "test-recording",
            "title": "Song",
            "artistCredit": "Artist",
            "artists": [],
            "disambiguation": null,
            "lengthMs": null,
            "isrc": null,
            "release": null,
            "coverUrl": null,
        }))
        .expect("track");

        let states = block_on(async {
            let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
            let job = service
                .start_download(track, dir.join("music"), None, move |update| {
                    let _ = sender.send(update.state);
                })
                .expect("started");

            // Still queued a while later: nothing starts while paused.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            assert!(service.cancel_download(&job));

            let mut states = Vec::new();
            while let Some(state) = receiver.recv().await {
                states.push(state);
            }
            states
        });

        assert!(matches!(states.as_slice(), [DownloadState::Queued, DownloadState::Cancelled]), "{:?}", states);
        let _ = std::fs::remove_dir_all(dir);
    }
}
