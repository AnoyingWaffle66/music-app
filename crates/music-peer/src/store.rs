//! This device's copy of every device's operations, kept on disk as one
//! append-only file per device (`<dir>/logs/<device>.jsonl`), and the state
//! they add up to.
//!
//! Only this device appends its own operations; the others' are copies,
//! received in order. A device has everything another made up to some
//! `seq`, so "what do you have?" is a version vector: device → last seq.

use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    ops::{now_ms, Op, OpKind},
    position,
    state::State,
};

/// The user id playlists belong to in peer mode, as in local mode.
pub const USER_ID: &str = "local";

pub type VersionVector = BTreeMap<String, u64>;

/// What the apps ask for: the operations on playlists, likes and the
/// deleted list that `UserLibraryStore` and the deleted-songs list offer.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Command {
    CreatePlaylist { name: String, description: Option<String>, id: Option<String> },
    RenamePlaylist { playlist_id: String, name: String },
    DeletePlaylist { playlist_id: String },
    AddTracks { playlist_id: String, track_ids: Vec<String> },
    RemoveEntry { playlist_id: String, entry_id: String },
    MoveEntry { playlist_id: String, entry_id: String, to_index: usize },
    SetLiked { track_id: String, liked: bool },
    SetLikedAt { track_id: String, liked_at: String },
    LikeTracks { likes: Vec<LikedTrack> },
    ReplaceTrackIds { changes: HashMap<String, String> },
    /// `track` is the song as listed (a `Track`).
    DeleteSongs { tracks: Vec<Value> },
    RestoreSongs { track_ids: Vec<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LikedTrack {
    pub track_id: String,
    pub liked_at: String,
}

/// A device's existing playlists and likes (its local document), to start
/// peer mode with.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Seed {
    #[serde(default)]
    pub playlists: Vec<SeedPlaylist>,
    #[serde(default)]
    pub liked_tracks: Vec<LikedTrack>,
    /// `Track`s plus `deletedAt`.
    #[serde(default)]
    pub deleted_songs: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedPlaylist {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub created_at: String,
    #[serde(default)]
    pub entries: Vec<SeedEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedEntry {
    pub entry_id: String,
    pub track_id: String,
    pub added_at: String,
}

pub struct Store {
    dir: PathBuf,
    device: String,
    /// Every device's operations, in seq order.
    logs: HashMap<String, Vec<Op>>,
    state: State,
    /// The clock's last reading: (ms, counter).
    clock: (u64, u32),
}

impl Store {
    /// Opens the logs under `dir` (created if missing) as `device`.
    pub fn open(dir: &Path, device: &str) -> Result<Store, String> {
        let logs_dir = dir.join("logs");
        fs::create_dir_all(&logs_dir).map_err(|error| format!("Couldn't create {}: {error}", logs_dir.display()))?;

        let mut logs = HashMap::new();

        for entry in fs::read_dir(&logs_dir).map_err(|error| error.to_string())?.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
            let Some(owner) = name.strip_suffix(".jsonl") else { continue };
            if !valid_device_id(owner) {
                continue;
            }

            logs.insert(owner.to_string(), read_log(&path, owner)?);
        }

        let clock = logs
            .values()
            .flatten()
            .map(|op| (op.ms, op.counter))
            .max()
            .unwrap_or((0, 0));
        let state = State::from_ops(logs.values().flatten());

        Ok(Store { dir: dir.to_path_buf(), device: device.to_string(), logs, state, clock })
    }

    pub fn device(&self) -> &str {
        &self.device
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn document(&self) -> Value {
        self.state.document(USER_ID)
    }

    pub fn version_vector(&self) -> VersionVector {
        self.logs.iter().map(|(device, ops)| (device.clone(), ops.len() as u64)).collect()
    }

    /// Whether this device has made any change yet.
    pub fn is_empty(&self) -> bool {
        self.logs.values().all(Vec::is_empty)
    }

    /// Operations a device with `theirs` hasn't got, oldest first per device,
    /// at most `limit` of them.
    pub fn ops_since(&self, theirs: &VersionVector, limit: usize) -> Vec<Op> {
        let mut out = Vec::new();

        for (device, ops) in &self.logs {
            let have = theirs.get(device).copied().unwrap_or(0) as usize;
            for op in ops.iter().skip(have) {
                if out.len() >= limit {
                    return out;
                }
                out.push(op.clone());
            }
        }

        out
    }

    /// Takes other devices' operations. Ones already here are skipped, and
    /// so are ones after a gap (they'll come again in order). Returns
    /// whether anything was added.
    pub fn receive(&mut self, ops: Vec<Op>) -> Result<bool, String> {
        let mut by_device: BTreeMap<String, Vec<Op>> = BTreeMap::new();
        for op in ops {
            // This device's own operations only ever come from itself.
            if op.device != self.device && valid_device_id(&op.device) {
                by_device.entry(op.device.clone()).or_default().push(op);
            }
        }

        let mut added = false;

        for (device, mut ops) in by_device {
            ops.sort_by_key(|op| op.seq);
            let log = self.logs.entry(device.clone()).or_default();
            let mut fresh = Vec::new();

            for op in ops {
                let next = (log.len() + fresh.len()) as u64 + 1;
                if op.seq == next {
                    fresh.push(op);
                } else if op.seq > next {
                    break;
                }
            }

            if fresh.is_empty() {
                continue;
            }

            append(&log_path(&self.dir, &device), &fresh)?;
            for op in &fresh {
                self.clock = self.clock.max((op.ms, op.counter));
            }
            log.extend(fresh);
            added = true;
        }

        if added {
            self.state = State::from_ops(self.logs.values().flatten());
        }

        Ok(added)
    }

    /// Appends this device's own operations, each stamped after everything
    /// seen so far, and applies them.
    pub fn record(&mut self, kinds: Vec<OpKind>) -> Result<Vec<Op>, String> {
        if kinds.is_empty() {
            return Ok(Vec::new());
        }

        let log_len = self.logs.get(&self.device).map_or(0, Vec::len) as u64;
        let mut ops = Vec::with_capacity(kinds.len());

        for (i, kind) in kinds.into_iter().enumerate() {
            let wall = now_ms();
            self.clock = if wall > self.clock.0 { (wall, 0) } else { (self.clock.0, self.clock.1 + 1) };

            ops.push(Op {
                device: self.device.clone(),
                seq: log_len + i as u64 + 1,
                ms: self.clock.0,
                counter: self.clock.1,
                kind,
            });
        }

        append(&log_path(&self.dir, &self.device), &ops)?;

        for op in &ops {
            self.state.apply(op);
        }
        self.logs.entry(self.device.clone()).or_default().extend(ops.iter().cloned());

        Ok(ops)
    }

    /// Carries out a command; the answer is what the matching
    /// `UserLibraryStore` method returns.
    pub fn run(&mut self, command: Command) -> Result<Value, String> {
        match command {
            Command::CreatePlaylist { name, description, id } => {
                let playlist_id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let created_at = crate::ops::iso_time(now_ms() as i64);

                // A playlist made offline and sent again keeps its first version.
                if !self.state.playlists.contains_key(&playlist_id) {
                    self.record(vec![OpKind::CreatePlaylist {
                        playlist_id: playlist_id.clone(),
                        name,
                        description: description.filter(|d| !d.is_empty()),
                        created_at,
                    }])?;
                }

                self.playlist(&playlist_id)
            }
            Command::RenamePlaylist { playlist_id, name } => {
                self.playlist(&playlist_id)?;
                self.record(vec![OpKind::RenamePlaylist { playlist_id: playlist_id.clone(), name }])?;
                self.playlist(&playlist_id)
            }
            Command::DeletePlaylist { playlist_id } => {
                if !self.state.playlist_deleted(&playlist_id) {
                    self.record(vec![OpKind::DeletePlaylist { playlist_id }])?;
                }
                Ok(Value::Null)
            }
            Command::AddTracks { playlist_id, track_ids } => {
                let last = {
                    let playlist = self.playlist_state(&playlist_id)?;
                    playlist.ordered().last().map(|(_, entry)| entry.pos.clone())
                };
                let added_at = crate::ops::iso_time(now_ms() as i64);
                let positions = position::after_n(last.as_deref(), track_ids.len());

                let ops = track_ids
                    .into_iter()
                    .zip(positions)
                    .map(|(track_id, pos)| OpKind::AddEntry {
                        playlist_id: playlist_id.clone(),
                        entry_id: uuid::Uuid::new_v4().to_string(),
                        track_id,
                        pos,
                        added_at: added_at.clone(),
                    })
                    .collect();

                self.record(ops)?;
                self.playlist(&playlist_id)
            }
            Command::RemoveEntry { playlist_id, entry_id } => {
                if self.playlist_state(&playlist_id)?.entries.contains_key(&entry_id) {
                    self.record(vec![OpKind::RemoveEntry { playlist_id: playlist_id.clone(), entry_id }])?;
                }
                self.playlist(&playlist_id)
            }
            Command::MoveEntry { playlist_id, entry_id, to_index } => {
                self.move_entry(&playlist_id, &entry_id, to_index)?;
                self.playlist(&playlist_id)
            }
            Command::SetLiked { track_id, liked } => {
                let is_liked = self.state.likes.get(&track_id).is_some_and(|like| like.liked);
                if is_liked != liked {
                    let liked_at = crate::ops::iso_time(now_ms() as i64);
                    self.record(vec![OpKind::SetLiked { track_id, liked, liked_at }])?;
                }
                Ok(json!(self.state.liked_tracks()))
            }
            Command::SetLikedAt { track_id, liked_at } => {
                if self.state.likes.get(&track_id).is_some_and(|like| like.liked) {
                    self.record(vec![OpKind::SetLiked { track_id, liked: true, liked_at }])?;
                }
                Ok(json!(self.state.liked_tracks()))
            }
            Command::LikeTracks { likes } => {
                let mut seen = std::collections::HashSet::new();
                let ops = likes
                    .into_iter()
                    .filter(|like| !self.state.likes.get(&like.track_id).is_some_and(|l| l.liked))
                    .filter(|like| seen.insert(like.track_id.clone()))
                    .map(|like| OpKind::SetLiked { track_id: like.track_id, liked: true, liked_at: like.liked_at })
                    .collect();
                self.record(ops)?;
                Ok(json!(self.state.liked_tracks()))
            }
            Command::ReplaceTrackIds { changes } => {
                let used = |id: &str, state: &State| {
                    state.likes.contains_key(id)
                        || state.deleted_songs.contains_key(id)
                        || state
                            .playlists
                            .values()
                            .any(|playlist| playlist.entries.values().any(|entry| entry.track_id == id))
                };

                let mut changes: Vec<(String, String)> =
                    changes.into_iter().filter(|(old, new)| old != new && used(old, &self.state)).collect();
                changes.sort();

                let changed = !changes.is_empty();
                self.record(
                    changes
                        .into_iter()
                        .map(|(old_id, new_id)| OpKind::ReplaceTrackId { old_id, new_id })
                        .collect(),
                )?;
                Ok(json!(changed))
            }
            Command::DeleteSongs { tracks } => {
                let deleted_at = crate::ops::iso_time(now_ms() as i64);
                let ops = tracks
                    .into_iter()
                    .filter(|track| track.get("id").and_then(Value::as_str).is_some())
                    .map(|track| OpKind::DeleteSong { track: strip_deleted_at(track), deleted_at: deleted_at.clone() })
                    .collect();
                self.record(ops)?;
                Ok(json!(self.state.deleted_songs_json()))
            }
            Command::RestoreSongs { track_ids } => {
                let ops = track_ids
                    .into_iter()
                    .filter(|id| self.state.deleted_songs.contains_key(id))
                    .map(|track_id| OpKind::RestoreSong { track_id })
                    .collect();
                self.record(ops)?;
                Ok(json!(self.state.deleted_songs_json()))
            }
        }
    }

    /// Turns a device's existing playlists, likes and deleted songs into
    /// operations, so they join the group's.
    pub fn seed(&mut self, seed: Seed) -> Result<(), String> {
        let mut ops = Vec::new();

        for playlist in seed.playlists {
            ops.push(OpKind::CreatePlaylist {
                playlist_id: playlist.id.clone(),
                name: playlist.name,
                description: playlist.description.filter(|d| !d.is_empty()),
                created_at: playlist.created_at,
            });

            let positions = position::after_n(None, playlist.entries.len());
            for (entry, pos) in playlist.entries.into_iter().zip(positions) {
                ops.push(OpKind::AddEntry {
                    playlist_id: playlist.id.clone(),
                    entry_id: entry.entry_id,
                    track_id: entry.track_id,
                    pos,
                    added_at: entry.added_at,
                });
            }
        }

        for like in seed.liked_tracks {
            ops.push(OpKind::SetLiked { track_id: like.track_id, liked: true, liked_at: like.liked_at });
        }

        for song in seed.deleted_songs {
            let deleted_at = song
                .get("deletedAt")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| crate::ops::iso_time(now_ms() as i64));
            if song.get("id").and_then(Value::as_str).is_some() {
                ops.push(OpKind::DeleteSong { track: strip_deleted_at(song), deleted_at });
            }
        }

        self.record(ops)?;
        Ok(())
    }

    fn playlist_state(&self, playlist_id: &str) -> Result<&crate::state::PlaylistState, String> {
        self.state
            .playlists
            .get(playlist_id)
            .ok_or_else(|| format!("Playlist not found: {playlist_id}"))
    }

    fn playlist(&self, playlist_id: &str) -> Result<Value, String> {
        self.state
            .playlist_json(playlist_id, USER_ID)
            .ok_or_else(|| format!("Playlist not found: {playlist_id}"))
    }

    fn move_entry(&mut self, playlist_id: &str, entry_id: &str, to_index: usize) -> Result<(), String> {
        let ordered: Vec<(String, String)> = self
            .playlist_state(playlist_id)?
            .ordered()
            .into_iter()
            .map(|(id, entry)| (id.clone(), entry.pos.clone()))
            .collect();

        let Some(from) = ordered.iter().position(|(id, _)| id == entry_id) else {
            return Ok(());
        };

        let mut others = ordered.clone();
        others.remove(from);
        let to = to_index.min(others.len());

        if to == from {
            return Ok(());
        }

        let before = to.checked_sub(1).map(|i| others[i].1.clone());
        let after = others.get(to).map(|(_, pos)| pos.clone());

        let mut ops = Vec::new();

        let pos = match (&before, &after) {
            // Two entries at the same position (added at the same spot on two
            // devices): nothing fits between, so spread the playlist out first.
            (Some(a), Some(b)) if a >= b => {
                let fresh = position::after_n(None, others.len());
                for ((id, _), pos) in others.iter().zip(&fresh) {
                    ops.push(OpKind::MoveEntry {
                        playlist_id: playlist_id.to_string(),
                        entry_id: id.clone(),
                        pos: pos.clone(),
                    });
                }
                let before = to.checked_sub(1).map(|i| fresh[i].as_str());
                position::between(before, fresh.get(to).map(String::as_str))
            }
            _ => position::between(before.as_deref(), after.as_deref()),
        };

        ops.push(OpKind::MoveEntry { playlist_id: playlist_id.to_string(), entry_id: entry_id.to_string(), pos });
        self.record(ops)?;
        Ok(())
    }
}

fn strip_deleted_at(mut track: Value) -> Value {
    if let Some(object) = track.as_object_mut() {
        object.remove("deletedAt");
    }
    track
}

/// Device ids name files, so only hex is allowed.
pub fn valid_device_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn log_path(dir: &Path, device: &str) -> PathBuf {
    dir.join("logs").join(format!("{device}.jsonl"))
}

/// A device's log. A line cut short by a crash, and anything after a gap in
/// the numbering, is dropped (and rewritten so appends continue cleanly).
fn read_log(path: &Path, owner: &str) -> Result<Vec<Op>, String> {
    let file = File::open(path).map_err(|error| format!("Couldn't read {}: {error}", path.display()))?;
    let mut ops = Vec::new();
    let mut clean = true;

    for line in BufReader::new(file).lines() {
        let Ok(line) = line else {
            clean = false;
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Op>(&line) {
            Ok(op) if op.device == owner && op.seq == ops.len() as u64 + 1 => ops.push(op),
            _ => {
                clean = false;
                break;
            }
        }
    }

    if !clean {
        let mut text = String::new();
        for op in &ops {
            text.push_str(&serde_json::to_string(op).map_err(|error| error.to_string())?);
            text.push('\n');
        }
        write_atomic(path, text.as_bytes())?;
    }

    Ok(ops)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(|error| error.to_string())?;
    fs::rename(&temp, path).map_err(|error| {
        let _ = fs::remove_file(&temp);
        error.to_string()
    })
}

fn append(path: &Path, ops: &[Op]) -> Result<(), String> {
    let mut text = String::new();
    for op in ops {
        text.push_str(&serde_json::to_string(op).map_err(|error| error.to_string())?);
        text.push('\n');
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Couldn't open {}: {error}", path.display()))?;
    file.write_all(text.as_bytes())
        .and_then(|_| file.sync_data())
        .map_err(|error| format!("Couldn't save changes: {error}"))
}
