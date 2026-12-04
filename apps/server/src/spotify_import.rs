//! Spotify imports, run by the server so they finish with every device
//! closed. Mirrors apps/desktop/src/spotify/import-store.ts.
//!
//! Songs already in the library go straight into their playlists (at their
//! Spotify position) and likes (with Spotify's date). The rest become import
//! items, matched online one at a time; a match already in the library is
//! placed at once, else it's downloaded and placed when the download
//! finishes. Items, playlist links and positions are kept in the database.
//!
//! Devices follow along through `spotifyImport` events: `{ item }` when one
//! changes, `{ removed: [ids] }`, or `{ fetching }` while reading Spotify.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use music_core::{
    online::{library_match::{LibraryIndex, MatchInput}, DownloadState, DownloadUpdate, OnlineTrack},
    spotify::{SpotifyPlaylist, SpotifyTrack, TrackSource},
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    collections::{self, LikedTrack},
    error::{ApiError, ApiResult},
    iso_time, now_ms, online, AppState,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Target {
    Liked { liked_at: String },
    Playlist { playlist_id: String, position: i64 },
}

/// pending → matching → (downloading →) done; or unmatched / cancelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Waiting to be matched (or, with `online`, downloaded).
    Pending,
    Matching,
    /// A download runs (or failed; retrying the download finishes it).
    Downloading,
    /// No confident online match; a device can pick one.
    Unmatched,
    /// The download was cancelled.
    Cancelled,
    Done,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Matching => "matching",
            Status::Downloading => "downloading",
            Status::Unmatched => "unmatched",
            Status::Cancelled => "cancelled",
            Status::Done => "done",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    pub spotify: SpotifyTrack,
    pub status: Status,
    /// The online track it was matched to.
    pub online: Option<OnlineTrack>,
    pub error: Option<String>,
    pub targets: Vec<Target>,
}

/// What's running, shared by the whole server.
#[derive(Default)]
pub struct Importer {
    running: AtomicBool,
    /// Bumped by "cancel all", so a running worker stops.
    generation: AtomicU64,
    /// What's being read from Spotify right now, for the apps to show.
    fetching: Mutex<Option<String>>,
    /// Playlist placements one at a time, so concurrent arrivals see each other.
    placing: Mutex<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportState {
    items: Vec<ImportItem>,
    fetching: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    in_library: usize,
    queued: usize,
}

// ---------- Storage ----------

fn save(state: &AppState, item: &ImportItem) -> ApiResult<()> {
    let json = serde_json::to_string(item).map_err(|error| ApiError::Internal(error.to_string()))?;

    state.db.with(|db| {
        db.execute(
            "INSERT INTO spotify_import_items (spotify_id, item, status, updated_at_ms) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (spotify_id) DO UPDATE SET item = excluded.item, status = excluded.status,
                updated_at_ms = excluded.updated_at_ms",
            params![item.spotify.spotify_id, json, item.status.as_str(), now_ms()],
        )
        .map(|_| ())
    })?;

    state.events.publish("spotifyImport", json!({ "item": item }));
    Ok(())
}

fn item(state: &AppState, spotify_id: &str) -> ApiResult<Option<ImportItem>> {
    let json: Option<String> = state.db.with(|db| {
        db.query_row("SELECT item FROM spotify_import_items WHERE spotify_id = ?1", params![spotify_id], |row| row.get(0))
            .optional()
    })?;

    Ok(json.and_then(|json| serde_json::from_str(&json).ok()))
}

fn items(state: &AppState) -> ApiResult<Vec<ImportItem>> {
    let rows: Vec<String> = state.db.with(|db| {
        db.prepare("SELECT item FROM spotify_import_items ORDER BY rowid")?
            .query_map([], |row| row.get(0))?
            .collect()
    })?;

    Ok(rows.iter().filter_map(|json| serde_json::from_str(json).ok()).collect())
}

fn remove(state: &AppState, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }

    state.db.with(|db| {
        let mut delete = db.prepare("DELETE FROM spotify_import_items WHERE spotify_id = ?1")?;
        for id in ids {
            delete.execute(params![id])?;
        }
        Ok(())
    })?;

    state.events.publish("spotifyImport", json!({ "removed": ids }));
    Ok(())
}

fn set_fetching(state: &AppState, fetching: Option<String>) {
    *state.importer.fetching.lock().unwrap_or_else(|p| p.into_inner()) = fetching.clone();
    state.events.publish("spotifyImport", json!({ "fetching": fetching }));
}

pub fn import_state(state: &AppState) -> ApiResult<ImportState> {
    Ok(ImportState {
        items: items(state)?,
        fetching: state.importer.fetching.lock().unwrap_or_else(|p| p.into_inner()).clone(),
    })
}

// ---------- Placing songs ----------

fn remember_positions(state: &AppState, playlist_id: &str, positions: &HashMap<String, i64>) -> ApiResult<()> {
    state.db.with(|db| {
        let mut insert = db.prepare_cached(
            "INSERT INTO spotify_positions (playlist_id, track_id, position) VALUES (?1, ?2, ?3)
             ON CONFLICT (playlist_id, track_id) DO NOTHING",
        )?;
        for (track_id, position) in positions {
            insert.execute(params![playlist_id, track_id, position])?;
        }
        Ok(())
    })
}

fn positions(state: &AppState, playlist_id: &str) -> ApiResult<HashMap<String, i64>> {
    state.db.with(|db| {
        db.prepare("SELECT track_id, position FROM spotify_positions WHERE playlist_id = ?1")?
            .query_map(params![playlist_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    })
}

/// Adds `track_id` to a playlist and moves it to where Spotify has it:
/// before the first song that comes later on Spotify. Songs added by hand
/// (no Spotify position) stay where they are.
fn place_in_playlist(state: &AppState, playlist_id: &str, track_id: &str, position: i64) -> ApiResult<()> {
    remember_positions(state, playlist_id, &HashMap::from([(track_id.to_string(), position)]))?;

    let playlist = match collections::playlist(&state.db, playlist_id) {
        // Already there (an earlier import): only its place is fixed.
        Ok(playlist) if playlist.entries.iter().any(|e| e.track_id == track_id) => playlist,
        Ok(_) => collections::add_tracks(&state.db, playlist_id, &[track_id.to_string()])?,
        // Deleted meanwhile: nothing to place into.
        Err(ApiError::NotFound(_)) => return Ok(()),
        Err(error) => return Err(error),
    };

    let positions = positions(state, playlist_id)?;
    let Some(entry) = playlist.entries.iter().rev().find(|e| e.track_id == track_id) else { return Ok(()) };
    let others: Vec<_> = playlist.entries.iter().filter(|e| e.entry_id != entry.entry_id).collect();
    let index = others
        .iter()
        .position(|e| positions.get(&e.track_id).copied().unwrap_or(-1) > position)
        .unwrap_or(others.len());

    if playlist.entries.iter().position(|e| e.entry_id == entry.entry_id) != Some(index) {
        collections::move_entry(&state.db, playlist_id, &entry.entry_id, index as i64)?;
    }

    Ok(())
}

/// Puts a song that's now in the library where the item wants it.
fn apply_targets(state: &AppState, item: &ImportItem, track_id: &str) -> ApiResult<()> {
    let _placing = state.importer.placing.lock().unwrap_or_else(|p| p.into_inner());
    let mut likes = Vec::new();

    for target in &item.targets {
        match target {
            Target::Liked { liked_at } => likes.push(LikedTrack { track_id: track_id.into(), liked_at: liked_at.clone() }),
            Target::Playlist { playlist_id, position } => place_in_playlist(state, playlist_id, track_id, *position)?,
        }
    }

    if !likes.is_empty() {
        collections::like_tracks(&state.db, likes)?;
    }

    state.events.publish("collections", json!({ "by": null }));
    Ok(())
}

// ---------- Starting an import ----------

fn match_input(track: &SpotifyTrack) -> MatchInput {
    MatchInput {
        recording_id: None,
        isrc: track.isrc.clone(),
        title: track.title.clone(),
        artist: track.artists.first().cloned().unwrap_or_default(),
        length_ms: (track.duration_ms > 0).then_some(track.duration_ms),
    }
}

/// The playlist a Spotify playlist was imported into before, or a new one
/// (named "Name (Spotify)" if the name is taken).
fn playlist_for(state: &AppState, playlist: &SpotifyPlaylist) -> ApiResult<String> {
    let linked: Option<String> = state.db.with(|db| {
        db.query_row(
            "SELECT l.playlist_id FROM spotify_playlist_links l JOIN playlists p ON p.id = l.playlist_id
             WHERE l.spotify_playlist_id = ?1",
            params![playlist.id],
            |row| row.get(0),
        )
        .optional()
    })?;

    if let Some(id) = linked {
        return Ok(id);
    }

    let taken: Vec<String> = collections::playlists(&state.db)?.into_iter().map(|p| p.name.to_lowercase()).collect();
    let name = std::iter::once(playlist.name.clone())
        .chain((1..).map(|n| if n == 1 { format!("{} (Spotify)", playlist.name) } else { format!("{} (Spotify {})", playlist.name, n) }))
        .find(|name| !taken.contains(&name.to_lowercase()))
        .expect("some name is free");

    let created = collections::create_playlist(&state.db, &name, None, None)?;

    state.db.with(|db| {
        db.execute(
            "INSERT INTO spotify_playlist_links (spotify_playlist_id, playlist_id) VALUES (?1, ?2)
             ON CONFLICT (spotify_playlist_id) DO UPDATE SET playlist_id = excluded.playlist_id",
            params![playlist.id, created.id],
        )
    })?;

    Ok(created.id)
}

/// Queues a missing song, merging targets when it's already queued.
fn queue(state: &AppState, track: &SpotifyTrack, target: Target, added: &mut HashMap<String, ImportItem>) -> ApiResult<()> {
    let existing = match added.get(&track.spotify_id) {
        Some(item) => Some(item.clone()),
        None => item(state, &track.spotify_id)?,
    };

    let mut item = match existing {
        Some(item) if item.status != Status::Done => item,
        _ => ImportItem { spotify: track.clone(), status: Status::Pending, online: None, error: None, targets: Vec::new() },
    };

    let duplicate = item.targets.iter().any(|t| match (t, &target) {
        (Target::Liked { .. }, Target::Liked { .. }) => true,
        (Target::Playlist { playlist_id: a, .. }, Target::Playlist { playlist_id: b, .. }) => a == b,
        _ => false,
    });

    if !duplicate {
        item.targets.push(target);
    }

    added.insert(track.spotify_id.clone(), item);
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    #[serde(default)]
    liked: bool,
    #[serde(default)]
    playlists: Vec<SpotifyPlaylist>,
}

/// Reads the selection from Spotify, fills playlists and likes with songs
/// already in the library, and queues the rest.
pub async fn start(state: &Arc<AppState>, selection: Selection) -> ApiResult<ImportSummary> {
    let result = read_selection(state, selection).await;
    set_fetching(state, None);

    let (added, in_library) = result?;

    for item in added.values() {
        save(state, item)?;
    }

    state.events.publish("collections", json!({ "by": null }));
    spawn_worker(state);

    Ok(ImportSummary { in_library, queued: added.len() })
}

async fn read_selection(state: &Arc<AppState>, selection: Selection) -> ApiResult<(HashMap<String, ImportItem>, usize)> {
    let library = state.library.tracks();
    let index = LibraryIndex::new(&library);
    let mut added = HashMap::new();
    let mut in_library = 0;

    for playlist in &selection.playlists {
        set_fetching(state, Some(format!("Reading “{}”…", playlist.name)));

        let tracks = state.spotify.tracks(TrackSource::Playlist { id: playlist.id.clone() }).await?;
        let playlist_id = playlist_for(state, playlist)?;
        let mut local_ids = Vec::new();
        let mut positions = HashMap::new();

        for (position, track) in tracks.iter().enumerate() {
            match index.find_loosely(&match_input(track)) {
                Some(local) => {
                    local_ids.push(local.id.clone());
                    positions.entry(local.id.clone()).or_insert(position as i64);
                }
                None => queue(state, track, Target::Playlist { playlist_id: playlist_id.clone(), position: position as i64 }, &mut added)?,
            }
        }

        remember_positions(state, &playlist_id, &positions)?;

        // Re-imports only add what the playlist doesn't have yet.
        let existing: std::collections::HashSet<String> =
            collections::playlist(&state.db, &playlist_id)?.entries.into_iter().map(|e| e.track_id).collect();
        let mut seen = std::collections::HashSet::new();
        let new_ids: Vec<String> = local_ids
            .iter()
            .filter(|id| !existing.contains(*id) && seen.insert((*id).clone()))
            .cloned()
            .collect();

        collections::add_tracks(&state.db, &playlist_id, &new_ids)?;
        in_library += local_ids.len();
    }

    if selection.liked {
        set_fetching(state, Some("Reading your Liked Songs…".into()));

        let tracks = state.spotify.tracks(TrackSource::Liked).await?;
        let now = now_ms();
        let mut likes = Vec::new();

        for (index_in_list, track) in tracks.iter().enumerate() {
            // Spotify lists the newest first; keep that order without dates.
            let liked_at = track.added_at.clone().unwrap_or_else(|| iso_time(now - index_in_list as i64 * 1000));

            match index.find_loosely(&match_input(track)) {
                Some(local) => likes.push(LikedTrack { track_id: local.id.clone(), liked_at }),
                None => queue(state, track, Target::Liked { liked_at }, &mut added)?,
            }
        }

        in_library += likes.len();
        collections::like_tracks(&state.db, likes)?;
    }

    Ok((added, in_library))
}

// ---------- Matching and downloading ----------

/// Works through pending items one at a time, until none are left. Only one
/// worker runs at once.
pub fn spawn_worker(state: &Arc<AppState>) {
    if state.importer.running.swap(true, Ordering::SeqCst) {
        return;
    }

    let state = Arc::clone(state);

    tokio::spawn(async move {
        let generation = state.importer.generation.load(Ordering::SeqCst);

        loop {
            // Paused downloads pause matching too; resuming starts a worker.
            if state.importer.generation.load(Ordering::SeqCst) != generation || state.online.downloads_paused() {
                break;
            }

            let next = items(&state).ok().and_then(|items| items.into_iter().find(|i| i.status == Status::Pending));
            let Some(item) = next else { break };

            if let Err(error) = process(&state, item.clone()).await {
                eprintln!("Spotify import of \"{}\" failed: {:?}", item.spotify.title, error);
                let _ = save(&state, &ImportItem { status: Status::Unmatched, error: Some(format!("{:?}", error)), ..item });
            }
        }

        state.importer.running.store(false, Ordering::SeqCst);

        // Items queued after the loop decided to stop.
        let more = items(&state).map(|items| items.iter().any(|i| i.status == Status::Pending)).unwrap_or(false);
        if more && state.importer.generation.load(Ordering::SeqCst) == generation && !state.online.downloads_paused() {
            spawn_worker(&state);
        }
    });
}

async fn process(state: &Arc<AppState>, mut item: ImportItem) -> ApiResult<()> {
    let online = match item.online.clone() {
        Some(online) => online,
        None => {
            item.status = Status::Matching;
            item.error = None;
            save(state, &item)?;

            let input = &item.spotify;
            let found = state
                .online
                .find_recording(
                    &input.title,
                    input.artists.first().map(String::as_str).unwrap_or(""),
                    input.isrc.as_deref(),
                    (input.duration_ms > 0).then_some(input.duration_ms),
                )
                .await;

            // Skipped meanwhile.
            let Some(current) = self::item(state, &item.spotify.spotify_id)? else { return Ok(()) };
            item = current;

            match found {
                Ok(Some(online)) => online,
                Ok(None) => {
                    item.status = Status::Unmatched;
                    item.error = Some("No confident match online.".into());
                    return save(state, &item);
                }
                Err(error) => {
                    item.status = Status::Unmatched;
                    item.error = Some(error.to_string());
                    return save(state, &item);
                }
            }
        }
    };

    let library = state.library.tracks();
    if let Some(local) = LibraryIndex::new(&library).find_online(&online) {
        item.status = Status::Done;
        item.online = Some(online);
        save(state, &item)?;
        return apply_targets(state, &item, &local.id);
    }

    item.status = Status::Downloading;
    item.online = Some(online.clone());
    item.error = None;
    save(state, &item)?;

    if let Err(error) = online::start_download(state, online, None) {
        item.status = Status::Unmatched;
        item.error = Some(match error {
            ApiError::Invalid { message, .. } => message,
            other => format!("{:?}", other),
        });
        save(state, &item)?;
    }

    Ok(())
}

/// Called with every download update: a finished download places the
/// songs waiting for it; a cancelled one marks them cancelled.
pub fn on_download(state: &AppState, update: &DownloadUpdate) {
    let (status, track_id) = match &update.state {
        DownloadState::Done { track } => (Status::Done, Some(track.id.clone())),
        DownloadState::Cancelled => (Status::Cancelled, None),
        _ => return,
    };

    let Ok(all) = items(state) else { return };

    for mut item in all {
        let waiting = item.online.as_ref().is_some_and(|o| o.recording_id == update.recording_id);
        if !waiting || item.status == Status::Done || (status == Status::Cancelled && item.status != Status::Downloading) {
            continue;
        }

        item.status = status;
        item.error = (status == Status::Cancelled).then(|| "Download cancelled.".to_string());

        if save(state, &item).is_ok() {
            if let Some(track_id) = &track_id {
                if let Err(error) = apply_targets(state, &item, track_id) {
                    eprintln!("Couldn't place \"{}\": {:?}", item.spotify.title, error);
                }
            }
        }
    }
}

/// The user dismissed the download of `recording_id` after it stopped (no
/// confident source, or failed): the songs waiting for it are dropped.
pub fn drop_waiting(state: &AppState, recording_id: &str) {
    let Ok(all) = items(state) else { return };

    let waiting: Vec<String> = all
        .into_iter()
        .filter(|item| {
            item.status == Status::Downloading && item.online.as_ref().is_some_and(|o| o.recording_id == recording_id)
        })
        .map(|item| item.spotify.spotify_id)
        .collect();

    if let Err(error) = remove(state, &waiting) {
        eprintln!("Couldn't drop the import songs waiting for {}: {:?}", recording_id, error);
    }
}

/// After a restart: matching and downloads that were running start again.
pub fn resume(state: &Arc<AppState>) {
    if let Ok(all) = items(state) {
        for mut item in all {
            if matches!(item.status, Status::Matching | Status::Downloading) {
                item.status = Status::Pending;
                let _ = save(state, &item);
            }
        }
    }

    spawn_worker(state);
}

// ---------- Actions ----------

fn update(state: &Arc<AppState>, spotify_id: &str, change: impl FnOnce(&mut ImportItem)) -> ApiResult<ImportItem> {
    let mut item = item(state, spotify_id)?.ok_or_else(|| ApiError::NotFound("No such import item.".into()))?;
    change(&mut item);
    save(state, &item)?;
    spawn_worker(state);
    Ok(item)
}

/// Tries again: re-downloads the same match, or re-matches if there's none.
pub fn retry(state: &Arc<AppState>, spotify_id: &str) -> ApiResult<ImportItem> {
    update(state, spotify_id, |item| {
        item.status = Status::Pending;
        item.error = None;
    })
}

/// Uses `online` (picked on a device) instead of the automatic match.
pub fn choose(state: &Arc<AppState>, spotify_id: &str, online: OnlineTrack) -> ApiResult<ImportItem> {
    update(state, spotify_id, |item| {
        item.status = Status::Pending;
        item.online = Some(online);
        item.error = None;
    })
}

pub fn skip(state: &AppState, spotify_id: &str) -> ApiResult<()> {
    remove(state, &[spotify_id.to_string()])
}

pub fn clear_finished(state: &AppState) -> ApiResult<()> {
    let done: Vec<String> = items(state)?
        .into_iter()
        .filter(|item| item.status == Status::Done)
        .map(|item| item.spotify.spotify_id)
        .collect();
    remove(state, &done)
}

/// Drops every unfinished item. Running downloads are cancelled separately.
pub fn cancel_all(state: &AppState) -> ApiResult<()> {
    state.importer.generation.fetch_add(1, Ordering::SeqCst);

    let unfinished: Vec<String> = items(state)?
        .into_iter()
        .filter(|item| item.status != Status::Done)
        .map(|item| item.spotify.spotify_id)
        .collect();
    remove(state, &unfinished)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Arc<AppState> {
        let config = crate::config::Config {
            listen: crate::config::DEFAULT_LISTEN.parse().unwrap(),
            data_dir: std::env::temp_dir().join(format!("import-test-{}", uuid::Uuid::new_v4())),
            library_dir: std::env::temp_dir().join(format!("import-library-{}", uuid::Uuid::new_v4())),
            name: "Test".into(),
            behind_proxy: false,
            config_path: None,
        };
        Arc::new(AppState::new(config, crate::db::Db::open_in_memory()).unwrap())
    }

    fn spotify(id: &str) -> SpotifyTrack {
        SpotifyTrack { spotify_id: id.into(), title: id.into(), artists: vec!["A".into()], album: None, duration_ms: 1000, isrc: None, added_at: None }
    }

    fn online_track(recording_id: &str) -> OnlineTrack {
        serde_json::from_value(json!({
            "recordingId": recording_id, "source": "deezer", "title": "t", "artistCredit": "A",
            "artists": [], "lengthMs": null, "disambiguation": null, "isrc": null, "release": null
        }))
        .unwrap()
    }

    fn order(state: &AppState, playlist_id: &str) -> Vec<String> {
        collections::playlist(&state.db, playlist_id).unwrap().entries.into_iter().map(|e| e.track_id).collect()
    }

    #[tokio::test]
    async fn late_songs_land_in_their_spotify_place_and_downloads_finish_items() {
        let state = state();
        let playlist = collections::create_playlist(&state.db, "Mix", None, None).unwrap().id;

        // Spotify order: a(0) b(1) c(2) d(3). a and d were in the library.
        remember_positions(&state, &playlist, &HashMap::from([("a".to_string(), 0), ("d".to_string(), 3)])).unwrap();
        collections::add_tracks(&state.db, &playlist, &["a".into(), "d".into()]).unwrap();
        // A song added by hand (no Spotify position) stays at the end.
        collections::add_tracks(&state.db, &playlist, &["mine".into()]).unwrap();

        let target = |position| Target::Playlist { playlist_id: playlist.clone(), position };

        // c arrives before b; each lands before the next later song.
        let c = ImportItem { spotify: spotify("c"), status: Status::Downloading, online: Some(online_track("rc")), error: None, targets: vec![target(2)] };
        save(&state, &c).unwrap();
        on_download(&state, &DownloadUpdate {
            job_id: "j1".into(),
            recording_id: "rc".into(),
            state: DownloadState::Done { track: music_core::track::Track { id: "c".into(), ..track_stub() } },
        });
        assert_eq!(order(&state, &playlist), ["a", "c", "d", "mine"]);
        assert_eq!(item(&state, "c").unwrap().unwrap().status, Status::Done);

        let b = ImportItem {
            spotify: spotify("b"),
            status: Status::Done,
            online: None,
            error: None,
            targets: vec![target(1), Target::Liked { liked_at: "2021-01-01T00:00:00.000Z".into() }],
        };
        apply_targets(&state, &b, "b").unwrap();
        assert_eq!(order(&state, &playlist), ["a", "b", "c", "d", "mine"]);
        assert_eq!(collections::likes(&state.db).unwrap()[0].liked_at, "2021-01-01T00:00:00.000Z");

        // Placing again doesn't duplicate.
        apply_targets(&state, &b, "b").unwrap();
        assert_eq!(order(&state, &playlist), ["a", "b", "c", "d", "mine"]);

        // A cancelled download marks its waiting items cancelled.
        let e = ImportItem { spotify: spotify("e"), status: Status::Downloading, online: Some(online_track("re")), error: None, targets: vec![target(4)] };
        save(&state, &e).unwrap();
        on_download(&state, &DownloadUpdate { job_id: "j2".into(), recording_id: "re".into(), state: DownloadState::Cancelled });
        assert_eq!(item(&state, "e").unwrap().unwrap().status, Status::Cancelled);

        clear_finished(&state).unwrap();
        let left: Vec<_> = items(&state).unwrap().into_iter().map(|i| i.spotify.spotify_id).collect();
        assert_eq!(left, ["e"]);
        cancel_all(&state).unwrap();
        assert!(items(&state).unwrap().is_empty());

        // Dismissing a download that stopped drops the songs waiting for it
        // (only those), so a restart doesn't start them again.
        let f = ImportItem { spotify: spotify("f"), status: Status::Downloading, online: Some(online_track("rf")), error: None, targets: vec![target(5)] };
        let g = ImportItem { spotify: spotify("g"), status: Status::Downloading, online: Some(online_track("rg")), error: None, targets: vec![target(6)] };
        save(&state, &f).unwrap();
        save(&state, &g).unwrap();
        drop_waiting(&state, "rf");
        let left: Vec<_> = items(&state).unwrap().into_iter().map(|i| i.spotify.spotify_id).collect();
        assert_eq!(left, ["g"]);
    }

    fn track_stub() -> music_core::track::Track {
        music_core::track::Track {
            id: String::new(), title: "t".into(), artist: None, album: None, genre: None, year: None,
            track_number: None, disc_number: None, duration: None, isrc: None,
            musicbrainz_recording_id: None, cover_art: None, source_id: "server".into(), uri: "t.m4a".into(),
        }
    }

    #[test]
    fn items_round_trip_in_the_apps_shape() {
        let item = ImportItem {
            spotify: SpotifyTrack {
                spotify_id: "s1".into(),
                title: "Song".into(),
                artists: vec!["A".into()],
                album: None,
                duration_ms: 1000,
                isrc: None,
                added_at: None,
            },
            status: Status::Pending,
            online: None,
            error: None,
            targets: vec![
                Target::Liked { liked_at: "2020-01-01T00:00:00.000Z".into() },
                Target::Playlist { playlist_id: "p".into(), position: 3 },
            ],
        };

        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(json["spotify"]["spotifyId"], "s1");
        assert_eq!(json["status"], "pending");
        assert_eq!(json["targets"][0], json!({ "kind": "liked", "likedAt": "2020-01-01T00:00:00.000Z" }));
        assert_eq!(json["targets"][1], json!({ "kind": "playlist", "playlistId": "p", "position": 3 }));

        let back: ImportItem = serde_json::from_value(json).unwrap();
        assert_eq!(back.targets, item.targets);
    }
}
