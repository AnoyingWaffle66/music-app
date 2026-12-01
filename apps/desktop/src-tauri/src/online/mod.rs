//! Online search (Deezer, with MusicBrainz as fallback) and downloads (yt-dlp).
//!
//! The frontend only sees the commands and the `download:update` event
//! below, so this can later move behind the self-hosted server without UI
//! changes.

mod deezer;
mod download;
mod musicbrainz;
mod redownload;
mod text;
mod tools;
mod track;
mod youtube;

use std::{process::Stdio, sync::Arc};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch;

pub use download::{DownloadState, DownloadUpdate};
pub use track::OnlineTrack;
pub use tools::ToolsStatus;

use download::{download_audio, run_pipeline, DownloadManager, PipelineContext, PipelineResult};
use deezer::Deezer;
use musicbrainz::MusicBrainz;
use redownload::{RedownloadResult, RedownloadUpdate, Redownloads, REDOWNLOAD_EVENT};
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

pub struct OnlineState {
    deezer: Deezer,
    musicbrainz: MusicBrainz,
    tools: Tools,
    downloads: DownloadManager,
    redownloads: Redownloads,
}

impl OnlineState {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let paths = app.path();
        let data_dir = paths.app_data_dir().map_err(|error| error.to_string())?;
        let cache_dir = paths.app_cache_dir().map_err(|error| error.to_string())?;

        Ok(Self {
            deezer: Deezer::new().map_err(|error| error.to_string())?,
            musicbrainz: MusicBrainz::new().map_err(|error| error.to_string())?,
            tools: Tools::new(data_dir.join("bin")).map_err(|error| error.to_string())?,
            downloads: DownloadManager::new(cache_dir.join("downloads")),
            redownloads: Redownloads::new(),
        })
    }
}

// ------------------------------------------------------------
// Commands
// ------------------------------------------------------------

/// Ranked results, best first: from Deezer, or from MusicBrainz when Deezer
/// fails or finds nothing (MusicBrainz's query tolerates typos). Fails with
/// `superseded` when a newer search started meanwhile.
#[tauri::command]
pub async fn online_search(
    query: String,
    state: State<'_, Arc<OnlineState>>,
) -> Result<Vec<OnlineTrack>, OnlineError> {
    match state.deezer.search(&query).await {
        Ok(results) if !results.is_empty() => return Ok(results),
        Ok(_) => {}
        Err(OnlineError::Superseded) => return Err(OnlineError::Superseded),
        Err(error) => eprintln!("Deezer search failed, using MusicBrainz: {}", error),
    }

    state.musicbrainz.search(&query).await
}

/// The online track for a song known by title/artist/ISRC (used when
/// importing from Spotify), or null when nothing matches confidently. Tries
/// Deezer first, then MusicBrainz.
#[tauri::command]
pub async fn online_match(
    title: String,
    artist: String,
    isrc: Option<String>,
    length_ms: Option<u64>,
    state: State<'_, Arc<OnlineState>>,
) -> Result<Option<OnlineTrack>, OnlineError> {
    match state.deezer.find_recording(&title, &artist, isrc.as_deref(), length_ms).await {
        Ok(Some(track)) => return Ok(Some(track)),
        Ok(None) => {}
        Err(error) => eprintln!("Deezer match failed, using MusicBrainz: {}", error),
    }

    state
        .musicbrainz
        .find_recording(&title, &artist, isrc.as_deref(), length_ms)
        .await
}

/// A fresh 30-second preview URL for a Deezer result (search results' URLs
/// expire), or null when there is none.
#[tauri::command]
pub async fn online_preview_url(
    recording_id: String,
    state: State<'_, Arc<OnlineState>>,
) -> Result<Option<String>, OnlineError> {
    state.deezer.preview_url(&recording_id).await
}

/// What's installed, without installing anything.
#[tauri::command]
pub async fn downloader_status(state: State<'_, Arc<OnlineState>>) -> Result<ToolsStatus, OnlineError> {
    Ok(state.tools.status().await)
}

/// Installs/updates yt-dlp now instead of on the first download.
#[tauri::command]
pub async fn prepare_downloader(state: State<'_, Arc<OnlineState>>) -> Result<ToolsStatus, OnlineError> {
    state.tools.ensure().await?;
    Ok(state.tools.status().await)
}

/// Starts downloading `track` into `music_folder` and returns the job id.
/// Progress arrives as `download:update` events. Asking for a recording
/// that's already downloading returns the existing job's id.
///
/// `source_url` downloads that YouTube video instead of searching for one
/// (used after a `needsChoice` result). Non-YouTube links are rejected.
#[tauri::command]
pub async fn start_download(
    app: AppHandle,
    track: OnlineTrack,
    music_folder: String,
    source_url: Option<String>,
    state: State<'_, Arc<OnlineState>>,
) -> Result<String, OnlineError> {
    let source_url = source_url
        .as_deref()
        .map(youtube::validate_source_url)
        .transpose()?;

    let (job_id, mut cancel) = match state.downloads.register(&track.recording_id) {
        Ok(registered) => registered,
        Err(existing) => return Ok(existing),
    };

    let state = state.inner().clone();
    let id = job_id.clone();

    let emit = {
        let app = app.clone();
        let job_id = job_id.clone();
        let recording_id = track.recording_id.clone();

        move |state: DownloadState| {
            let update = DownloadUpdate {
                job_id: job_id.clone(),
                recording_id: recording_id.clone(),
                state,
            };

            if let Err(error) = app.emit(DOWNLOAD_EVENT, update) {
                eprintln!("Failed to emit download update: {}", error);
            }
        }
    };

    emit(DownloadState::Queued);

    tauri::async_runtime::spawn(async move {
        let slots = state.downloads.slots();

        let outcome = tokio::select! {
            permit = slots.acquire_owned() => match permit {
                Ok(_permit) => {
                    let context = PipelineContext {
                        tools: &state.tools,
                        deezer: &state.deezer,
                        musicbrainz: &state.musicbrainz,
                        placement: state.downloads.placement(),
                        job_dir: state.downloads.job_dir(&id),
                        music_folder: music_folder.into(),
                    };

                    run_pipeline(context, &track, source_url.as_deref(), &mut cancel.clone(), &emit).await
                }
                Err(_) => Err(OnlineError::Other("Download queue closed".into())),
            },
            _ = cancel.cancelled() => Err(OnlineError::Cancelled),
        };

        state.downloads.finish(&id);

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
#[tauri::command]
pub fn cancel_download(job_id: String, state: State<'_, Arc<OnlineState>>) -> bool {
    state.downloads.cancel(&job_id)
}

// ------------------------------------------------------------
// Re-downloading a song's audio
// ------------------------------------------------------------

/// Downloads new audio for the song at `path` from a YouTube link, without
/// touching the song yet. Resolves once the audio is ready to commit with
/// `redownload_commit`. Progress arrives as `redownload:update` events.
#[tauri::command]
pub async fn redownload_prepare(
    app: AppHandle,
    path: String,
    url: String,
    music_folder: String,
    state: State<'_, Arc<OnlineState>>,
) -> Result<(), OnlineError> {
    let url = youtube::validate_source_url(&url)?;
    let original = std::path::PathBuf::from(&path);
    redownload::check_song_path(&original, std::path::Path::new(&music_folder))?;

    let track_id = crate::commands::music::track_id(&path);
    let job_dir = state.downloads.job_dir(&format!("redl-{}", uuid::Uuid::new_v4()));
    let mut cancel = state.redownloads.register(&track_id, job_dir.clone())?;

    let emit = {
        let app = app.clone();
        let track_id = track_id.clone();

        move |state: DownloadState| {
            let update = RedownloadUpdate { track_id: track_id.clone(), state };

            if let Err(error) = app.emit(REDOWNLOAD_EVENT, update) {
                eprintln!("Failed to emit re-download update: {}", error);
            }
        }
    };

    emit(DownloadState::Preparing);

    let state = state.inner().clone();

    let outcome: Result<std::path::PathBuf, OnlineError> = async {
        let tools = state.tools.ensure().await?;
        cancel.check()?;

        let slots = state.downloads.slots();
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
            state.redownloads.set_staged(&track_id, audio);
            emit(DownloadState::Tagging);
            Ok(())
        }
        Err(error) => {
            state.redownloads.discard(&track_id);
            emit(match &error {
                OnlineError::Cancelled => DownloadState::Cancelled,
                error => DownloadState::Failed { error: error.clone() },
            });
            Err(error)
        }
    }
}

/// Swaps the audio downloaded by `redownload_prepare` in for the song at
/// `path`, keeping its tags. When the song wasn't an m4a its id changes, and
/// every user's playlists and likes are updated to match.
#[tauri::command]
pub async fn redownload_commit(
    app: AppHandle,
    path: String,
    state: State<'_, Arc<OnlineState>>,
) -> Result<RedownloadResult, OnlineError> {
    let track_id = crate::commands::music::track_id(&path);
    let (staged, job_dir) = state
        .redownloads
        .take_staged(&track_id)
        .ok_or_else(|| OnlineError::Other("No re-download is ready for this song.".into()))?;

    let result = tauri::async_runtime::spawn_blocking(move || {
        let result = redownload::commit(std::path::Path::new(&path), &staged);
        let _ = std::fs::remove_dir_all(&job_dir);
        result
    })
    .await
    .map_err(|error| OnlineError::Other(error.to_string()))?
    .map_err(OnlineError::Other)?;

    if result.track.id != result.old_id {
        let (old_id, new_id) = (result.old_id.clone(), result.track.id.clone());
        let app = app.clone();

        tauri::async_runtime::spawn_blocking(move || {
            crate::commands::user_data::migrate_track_id(&app, &old_id, &new_id)
        })
        .await
        .map_err(|error| OnlineError::Other(error.to_string()))?
        .map_err(OnlineError::Other)?;
    }

    Ok(result)
}

/// Cancels a re-download in progress, or discards one that's ready but not
/// committed. Returns false if there was none.
#[tauri::command]
pub fn cancel_redownload(path: String, state: State<'_, Arc<OnlineState>>) -> bool {
    let track_id = crate::commands::music::track_id(&path);
    let existed = state.redownloads.take_staged(&track_id).map(|(_, dir)| {
        let _ = std::fs::remove_dir_all(dir);
    });

    if existed.is_some() {
        return true;
    }

    // Still downloading: signal it; `redownload_prepare` cleans up.
    state.redownloads.cancel(&track_id)
}
