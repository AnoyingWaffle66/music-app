//! Online search, downloads, re-downloads and cover changes, run on the
//! server into its library, with progress for every device as events.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use music_core::{
    cover::{self, CoverSource},
    online::{DownloadState, DownloadUpdate, OnlineError, OnlineTrack, RedownloadUpdate},
    track::Track,
};
use serde_json::{json, Value};

use crate::{
    collections,
    error::{ApiError, ApiResult},
    library::relative_uri,
    now_ms, AppState,
};

/// Finished jobs stay listed this long for devices that connect late.
const FINISHED_JOB_TTL_MS: i64 = 10 * 60 * 1000;
/// Jobs that stopped for the user (no sure match, or failed) stay listed
/// until they're dismissed or started again, up to this long, so a device
/// that missed the event (a phone in the background) still offers them.
const STOPPED_JOB_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

impl From<OnlineError> for ApiError {
    fn from(error: OnlineError) -> Self {
        ApiError::Online(error)
    }
}

fn library_root(state: &AppState) -> ApiResult<PathBuf> {
    state
        .library
        .root()
        .ok_or_else(|| ApiError::invalid("libraryPath", "Choose the server's library folder first."))
}

/// A download update as devices get it: a finished song is added to the
/// library first, and listed with its path inside the library. `online` is
/// what's being downloaded, so devices that didn't start it can show it.
fn publish_download(state: &AppState, mut update: DownloadUpdate, online: &OnlineTrack) {
    if let DownloadState::Done { track } = &mut update.state {
        match state.library.add_file(Path::new(&track.uri)) {
            Some(listed) => *track = listed,
            None => {
                update.state = DownloadState::Failed {
                    error: OnlineError::Other("The downloaded song couldn't be read.".into()),
                }
            }
        }
    }

    crate::spotify_import::on_download(state, &update);

    let mut value = serde_json::to_value(&update).unwrap_or_default();
    value["onlineTrack"] = serde_json::to_value(online).unwrap_or_default();

    {
        let mut jobs = state.downloads.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = now_ms();

        // A new job for the same song replaces the old one's row.
        jobs.retain(|id, (job, at)| {
            is_listed(job, *at, now) && (id == &update.job_id || job["recordingId"].as_str() != Some(update.recording_id.as_str()))
        });
        jobs.insert(update.job_id.clone(), (value.clone(), now));
    }

    state.events.publish("download", value);
}

/// Whether a job last updated at `at` is still listed for devices.
fn is_listed(job: &Value, at: i64, now: i64) -> bool {
    // `DownloadUpdate` flattens its state: `{ jobId, recordingId, state, … }`.
    match job["state"].as_str() {
        Some("done" | "cancelled") => now - at < FINISHED_JOB_TTL_MS,
        Some("failed" | "needsChoice") => now - at < STOPPED_JOB_TTL_MS,
        _ => true,
    }
}

/// Where the paused flag is kept, so a restart doesn't start downloads again.
const PAUSED_SETTING: &str = "downloadsPaused";

/// Applies the saved paused flag. At start, before imports resume.
pub fn load_paused(state: &AppState) {
    let paused = state.db.setting(PAUSED_SETTING).ok().flatten().as_deref() == Some("true");
    state.online.set_downloads_paused(paused);
}

pub fn downloads_paused(state: &AppState) -> bool {
    state.online.downloads_paused()
}

/// Pauses or resumes downloads, and Spotify import matching with them:
/// queued downloads wait, running ones finish. Every device is told with a
/// `downloadsPaused` event.
pub fn set_downloads_paused(state: &Arc<AppState>, paused: bool) -> ApiResult<()> {
    state.db.set_setting(PAUSED_SETTING, if paused { "true" } else { "false" })?;
    state.online.set_downloads_paused(paused);
    state.events.publish("downloadsPaused", json!({ "paused": paused }));
    if !paused {
        crate::spotify_import::spawn_worker(state);
    }
    Ok(())
}

/// Starts downloading `track` into the library. Returns the job id.
pub fn start_download(state: &Arc<AppState>, track: OnlineTrack, source_url: Option<String>) -> ApiResult<String> {
    let root = library_root(state)?;
    let events_state = Arc::clone(state);
    let online = track.clone();

    Ok(state
        .online
        .start_download(track, root, source_url, move |update| publish_download(&events_state, update, &online))?)
}

/// Cancels a running download, or dismisses one that stopped to ask for a
/// source or failed: its row goes away on every device, and Spotify import
/// songs waiting for it are dropped, so a restart doesn't start them again.
/// False if there's no such job.
pub fn cancel_download(state: &AppState, job_id: &str) -> bool {
    if state.online.cancel_download(job_id) {
        return true;
    }

    let job = {
        let mut jobs = state.downloads.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let stopped = jobs
            .get(job_id)
            .is_some_and(|(job, _)| matches!(job["state"].as_str(), Some("failed" | "needsChoice")));
        if !stopped {
            return false;
        }
        jobs.remove(job_id).map(|(job, _)| job)
    };
    let Some(job) = job else { return false };
    let recording_id = job["recordingId"].as_str().unwrap_or_default().to_string();

    crate::spotify_import::drop_waiting(state, &recording_id);

    let update = DownloadUpdate { job_id: job_id.to_string(), recording_id, state: DownloadState::Cancelled };
    let mut value = serde_json::to_value(&update).unwrap_or_default();
    value["onlineTrack"] = job["onlineTrack"].clone();
    state.events.publish("download", value);
    true
}

/// The latest state of recent download jobs, oldest update first.
pub fn downloads(state: &AppState) -> Vec<Value> {
    let jobs = state.downloads.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = now_ms();

    let mut listed: Vec<_> = jobs.values().filter(|(job, at)| is_listed(job, *at, now)).collect();
    listed.sort_by_key(|(_, at)| *at);
    listed.into_iter().map(|(job, _)| job.clone()).collect()
}

/// Replaces song `id`'s audio from a YouTube link, keeping its tags, in the
/// background. Progress goes out as `redownload` events and the result as
/// `redownloadDone` (the song gets a new id; playlists and likes follow).
pub fn start_redownload(state: &Arc<AppState>, id: String, url: String) -> ApiResult<()> {
    let root = library_root(state)?;
    let path = state
        .library
        .path_of(&id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))?;
    let state = Arc::clone(state);

    tokio::spawn(async move {
        let emit = {
            let state = Arc::clone(&state);
            move |update: RedownloadUpdate| {
                state.events.publish("redownload", serde_json::to_value(&update).unwrap_or_default())
            }
        };

        let failed = |error: OnlineError| {
            let state = if matches!(error, OnlineError::Cancelled) {
                DownloadState::Cancelled
            } else {
                DownloadState::Failed { error }
            };
            RedownloadUpdate { track_id: id.clone(), state }
        };

        if state.online.redownload_prepare(id.clone(), &path, &url, &root, &emit).await.is_err() {
            // `redownload_prepare` already reported how it failed.
            return;
        }

        let result = match state.online.redownload_commit(id.clone(), path.clone()).await {
            Ok(result) => result,
            Err(error) => {
                emit(failed(error));
                return;
            }
        };

        let new_path = PathBuf::from(&result.track.uri);
        state.library.remove(&id);
        let Some(track) = state.library.add_file(&new_path) else {
            emit(failed(OnlineError::Other("The new audio couldn't be read back.".into())));
            return;
        };

        let changes = HashMap::from([(id.clone(), track.id.clone())]);
        let db_state = Arc::clone(&state);
        let moved = tokio::task::spawn_blocking(move || collections::replace_track_ids(&db_state.db, &changes)).await;

        if !matches!(moved, Ok(Ok(_))) {
            eprintln!("Couldn't point playlists at the re-downloaded song {}", track.id);
        }

        state.events.publish("redownloadDone", json!({ "oldId": id, "track": track }));
        state.events.publish("collections", json!({ "by": null }));
    });

    Ok(())
}

/// Embeds a new cover in song `id`, from image bytes or a link.
pub async fn set_cover(state: &Arc<AppState>, id: &str, source: CoverSource) -> ApiResult<Track> {
    let path = state
        .library
        .path_of(id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))?;
    let root = library_root(state)?;

    let result = cover::set_cover(path.to_string_lossy().into_owned(), source, state.config.data_dir.join("artwork"))
        .await
        .map_err(|message| ApiError::invalid("cover", message))?;

    // Tags only: the song keeps its id; list it again with the new tags.
    let track = state.library.add_file(&path).unwrap_or_else(|| {
        let mut track = result.track;
        track.uri = relative_uri(&root, &path);
        track
    });

    state.events.publish("cover", json!({ "trackId": id }));
    Ok(track)
}
