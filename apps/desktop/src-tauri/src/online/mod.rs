//! Online search (MusicBrainz) and downloads (yt-dlp).
//!
//! The frontend only sees the commands and the `download:update` event
//! below, so this can later move behind the self-hosted server without UI
//! changes.

mod download;
mod musicbrainz;
mod text;
mod tools;
mod youtube;

use std::{process::Stdio, sync::Arc};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch;

pub use download::{DownloadState, DownloadUpdate};
pub use musicbrainz::OnlineTrack;
pub use tools::ToolsStatus;

use download::{run_pipeline, DownloadManager, PipelineContext, PipelineResult};
use musicbrainz::MusicBrainz;
use tools::Tools;

pub const DOWNLOAD_EVENT: &str = "download:update";

/// Errors sent to the frontend as `{ kind, message }`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum OnlineError {
    /// A newer search replaced this one; the UI should ignore it.
    Superseded,
    /// MusicBrainz kept answering 503/429 after retries.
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
    fn new(receiver: watch::Receiver<bool>) -> Self {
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
    musicbrainz: MusicBrainz,
    tools: Tools,
    downloads: DownloadManager,
}

impl OnlineState {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let paths = app.path();
        let data_dir = paths.app_data_dir().map_err(|error| error.to_string())?;
        let cache_dir = paths.app_cache_dir().map_err(|error| error.to_string())?;

        Ok(Self {
            musicbrainz: MusicBrainz::new().map_err(|error| error.to_string())?,
            tools: Tools::new(data_dir.join("bin")).map_err(|error| error.to_string())?,
            downloads: DownloadManager::new(cache_dir.join("downloads")),
        })
    }
}

// ------------------------------------------------------------
// Commands
// ------------------------------------------------------------

/// Ranked MusicBrainz results, best first (up to 50). Fails with
/// `superseded` when a newer search started meanwhile.
#[tauri::command]
pub async fn online_search(
    query: String,
    state: State<'_, Arc<OnlineState>>,
) -> Result<Vec<OnlineTrack>, OnlineError> {
    state.musicbrainz.search(&query).await
}

/// The MusicBrainz recording for a track known by title/artist/ISRC (used
/// when importing from Spotify), or null when nothing matches confidently.
#[tauri::command]
pub async fn online_match(
    title: String,
    artist: String,
    isrc: Option<String>,
    length_ms: Option<u64>,
    state: State<'_, Arc<OnlineState>>,
) -> Result<Option<OnlineTrack>, OnlineError> {
    state
        .musicbrainz
        .find_recording(&title, &artist, isrc.as_deref(), length_ms)
        .await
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
