//! Deleting songs from the server's library.
//!
//! A deleted song's file moves to the trash folder (a setting; by default
//! `<data dir>/trash`) and the song goes on the deleted-songs list, so
//! playlists and likes can still show it and it can be put back. Files in
//! the trash are removed for good after the retention period; the song stays
//! on the list until a device forgets it.

use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use music_core::{lyrics::sidecar_path, track::Track};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;

use crate::{
    error::{ApiError, ApiResult},
    iso_time,
    library::free_path,
    now_ms, parse_iso_time, settings, AppState,
};

const PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

pub fn trash_dir(state: &AppState) -> ApiResult<PathBuf> {
    Ok(state.config.trash_dir())
}

/// Moves a file, copying across disks when a rename can't.
fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }

    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(from, to)?;
            fs::remove_file(from)
        }
    }
}

/// Removes folders left empty by a move, from `dir` up to (not including) `root`.
fn remove_empty_parents(mut dir: PathBuf, root: &Path) {
    while dir.starts_with(root) && dir != root {
        if fs::remove_dir(&dir).is_err() {
            break;
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
}

/// A deleted song as devices see it: the song as it was listed, plus when
/// it was deleted and whether it can still be put back.
fn deleted_song(track_json: &str, deleted_at: &str, in_trash: bool) -> Value {
    let mut song: Value = serde_json::from_str(track_json).unwrap_or_else(|_| Value::Object(Default::default()));

    if let Value::Object(fields) = &mut song {
        fields.insert("deletedAt".into(), Value::String(deleted_at.into()));
        fields.insert("inTrash".into(), Value::Bool(in_trash));
    }

    song
}

/// Moves song `id` to the trash and lists it as deleted.
pub fn delete_song(state: &AppState, id: &str) -> ApiResult<Value> {
    let track = state
        .library
        .track(id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))?;
    let path = state
        .library
        .path_of(id)
        .ok_or_else(|| ApiError::NotFound("No such song on the server.".into()))?;
    let root = state.library.root().ok_or_else(|| ApiError::NotFound("The server has no library.".into()))?;

    let file_name = path.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "song".into());
    // One folder per song, so two songs with the same file name don't clash.
    let in_trash = trash_dir(state)?.join(id).join(file_name);

    if in_trash.exists() {
        let _ = fs::remove_file(&in_trash);
    }

    move_file(&path, &in_trash)
        .map_err(|error| ApiError::Internal(format!("Couldn't move the song to the trash: {}", error)))?;
    move_lyrics(&path, &in_trash);

    if let Some(parent) = path.parent() {
        remove_empty_parents(parent.to_path_buf(), &root);
    }

    state.library.remove(id);

    let now = now_ms();
    let deleted_at = iso_time(now);
    let track_json = serde_json::to_string(&track).map_err(|error| ApiError::Internal(error.to_string()))?;

    state.db.with(|db| {
        db.execute(
            "INSERT INTO deleted_songs (track_id, track, deleted_at, deleted_at_ms, trash_path)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (track_id) DO UPDATE SET
                track = excluded.track, deleted_at = excluded.deleted_at,
                deleted_at_ms = excluded.deleted_at_ms, trash_path = excluded.trash_path",
            params![id, track_json, deleted_at, now, in_trash.to_string_lossy()],
        )
    })?;

    println!("Deleted \"{}\" (moved to the trash)", track.title);

    Ok(deleted_song(&track_json, &deleted_at, true))
}

/// Lists songs deleted elsewhere (a library moving here from peer sync):
/// on the list, with no file in the trash. Songs already listed, or in the
/// library, are left alone, so sending the same list twice adds nothing.
/// Returns how many were added.
pub fn import(state: &AppState, songs: Vec<Value>) -> ApiResult<usize> {
    let mut added = 0;

    for mut song in songs {
        let Some(id) = song.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
        if id.is_empty() || id.len() > 128 || state.library.contains(&id) {
            continue;
        }

        let deleted_at_ms = song
            .get("deletedAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_time)
            .unwrap_or_else(now_ms);

        // Kept as the song was listed, less what the list adds itself.
        if let Value::Object(fields) = &mut song {
            for key in ["deletedAt", "inTrash", "trashUri"] {
                fields.remove(key);
            }
        }
        if serde_json::from_value::<Track>(song.clone()).is_err() {
            continue;
        }
        let track_json = serde_json::to_string(&song).map_err(|error| ApiError::Internal(error.to_string()))?;

        added += state.db.with(|db| {
            db.execute(
                "INSERT INTO deleted_songs (track_id, track, deleted_at, deleted_at_ms, trash_path)
                 VALUES (?1, ?2, ?3, ?4, NULL)
                 ON CONFLICT (track_id) DO NOTHING",
                params![id, track_json, iso_time(deleted_at_ms), deleted_at_ms],
            )
        })?;
    }

    Ok(added)
}

/// Newest first. Songs that are back in the library (put back by hand, or
/// downloaded again) drop off the list.
pub fn deleted_songs(state: &AppState) -> ApiResult<Vec<Value>> {
    let rows: Vec<(String, String, String, Option<String>)> = state.db.with(|db| {
        db.prepare("SELECT track_id, track, deleted_at, trash_path FROM deleted_songs ORDER BY deleted_at_ms DESC")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
            .collect()
    })?;

    let mut songs = Vec::with_capacity(rows.len());

    for (id, track, deleted_at, trash_path) in rows {
        if state.library.contains(&id) {
            state.db.with(|db| db.execute("DELETE FROM deleted_songs WHERE track_id = ?1", params![id]))?;
            continue;
        }

        let in_trash = trash_path.map(|path| Path::new(&path).is_file()).unwrap_or(false);
        songs.push(deleted_song(&track, &deleted_at, in_trash));
    }

    Ok(songs)
}

fn trash_entry(state: &AppState, id: &str) -> ApiResult<(String, Option<PathBuf>)> {
    state
        .db
        .with(|db| {
            db.query_row(
                "SELECT track, trash_path FROM deleted_songs WHERE track_id = ?1",
                params![id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?.map(PathBuf::from))),
            )
            .optional()
        })?
        .ok_or_else(|| ApiError::NotFound("That song isn't on the deleted list.".into()))
}

/// Moves the song's `.lrc` along with it, when it has one.
fn move_lyrics(song_from: &Path, song_to: &Path) {
    let (from, to) = (sidecar_path(song_from), sidecar_path(song_to));

    if from.is_file() && !to.exists() {
        if let Err(error) = move_file(&from, &to) {
            eprintln!("Couldn't move {}: {}", from.display(), error);
        }
    }
}

fn remove_from_trash(file: &Path) {
    let _ = fs::remove_file(file);
    let _ = fs::remove_file(sidecar_path(file));
    if let Some(folder) = file.parent() {
        let _ = fs::remove_dir(folder);
    }
}

/// Takes a song off the deleted list and removes its file from the trash.
pub fn forget(state: &AppState, id: &str) -> ApiResult<()> {
    let Ok((_, trash_path)) = trash_entry(state, id) else { return Ok(()) };

    if let Some(file) = trash_path {
        remove_from_trash(&file);
    }

    state.db.with(|db| db.execute("DELETE FROM deleted_songs WHERE track_id = ?1", params![id]).map(|_| ()))
}

/// Puts a deleted song back where it was (numbered if the name is taken).
pub fn restore(state: &AppState, id: &str) -> ApiResult<Track> {
    let (track_json, trash_path) = trash_entry(state, id)?;
    let gone = || ApiError::NotFound("The song's file is no longer in the trash.".into());
    let file = trash_path.filter(|file| file.is_file()).ok_or_else(gone)?;

    let root = state
        .library
        .root()
        .ok_or_else(|| ApiError::invalid("libraryPath", "Choose the server's library folder first."))?;

    let relative = serde_json::from_str::<Value>(&track_json)
        .ok()
        .and_then(|track| track["uri"].as_str().map(PathBuf::from))
        .filter(|path| path.is_relative() && !path.as_os_str().is_empty())
        .unwrap_or_else(|| PathBuf::from(file.file_name().unwrap_or_default()));

    let destination = free_path(&root, &relative);

    move_file(&file, &destination)
        .map_err(|error| ApiError::Internal(format!("Couldn't put the song back: {}", error)))?;
    move_lyrics(&file, &destination);
    remove_from_trash(&file);

    let track = state
        .library
        .add_file(&destination)
        .ok_or_else(|| ApiError::Internal("The restored song couldn't be read.".into()))?;

    state.db.with(|db| db.execute("DELETE FROM deleted_songs WHERE track_id = ?1", params![id]))?;

    Ok(track)
}

/// Removes trash files older than the retention period for good. The songs
/// stay on the deleted list (playlists still show them).
pub fn purge(state: &AppState) -> ApiResult<usize> {
    let days = settings::TRASH_RETENTION_DAYS;
    let cutoff = now_ms() - days * DAY_MS;

    let expired: Vec<(String, String)> = state.db.with(|db| {
        db.prepare("SELECT track_id, trash_path FROM deleted_songs WHERE trash_path IS NOT NULL AND deleted_at_ms < ?1")?
            .query_map(params![cutoff], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    })?;

    for (id, path) in &expired {
        remove_from_trash(Path::new(path));
        state.db.with(|db| db.execute("UPDATE deleted_songs SET trash_path = NULL WHERE track_id = ?1", params![id]))?;
    }

    if !expired.is_empty() {
        println!("Emptied {} song(s) from the trash", expired.len());
    }

    Ok(expired.len())
}

/// Purges the trash now and then every hour.
pub fn spawn_purger(state: std::sync::Arc<AppState>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(PURGE_INTERVAL);

        loop {
            interval.tick().await;

            let state = state.clone();
            let result = tokio::task::spawn_blocking(move || purge(&state)).await;

            if let Ok(Err(error)) = result {
                eprintln!("Emptying the trash failed: {:?}", error);
            }
        }
    });
}
