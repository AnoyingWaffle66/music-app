//! The library as every operation so far leaves it. Every device applies
//! the same operations in the same order ([`Op::order_key`]), so they all
//! end up with the same playlists, likes and deleted songs.
//!
//! The rules, when two devices changed the same thing:
//! - names, likes and the deleted list: the later change wins;
//! - a deleted playlist stays deleted, and changes to it are dropped;
//! - a removed entry stays removed, even if it was moved meanwhile;
//! - entries sort by position, then id (two devices adding at the same spot
//!   both keep their songs).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;
use serde_json::{json, Value};

use crate::ops::{Op, OpKind};

#[derive(Debug, Clone)]
pub struct EntryState {
    pub track_id: String,
    pub pos: String,
    pub added_at: String,
}

#[derive(Debug, Clone)]
pub struct PlaylistState {
    pub name: String,
    pub description: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub entries: HashMap<String, EntryState>,
    removed_entries: HashSet<String>,
}

impl PlaylistState {
    /// Entry ids and their state, in playlist order.
    pub fn ordered(&self) -> Vec<(&String, &EntryState)> {
        let mut entries: Vec<_> = self.entries.iter().collect();
        entries.sort_by(|(a_id, a), (b_id, b)| a.pos.cmp(&b.pos).then_with(|| a_id.cmp(b_id)));
        entries
    }
}

#[derive(Debug, Clone)]
pub struct Like {
    pub liked: bool,
    pub liked_at: String,
}

#[derive(Debug, Clone)]
pub struct DeletedSong {
    pub track: Value,
    pub deleted_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedToServer {
    pub server_id: String,
    pub host: String,
    pub at: String,
}

#[derive(Debug, Clone, Default)]
pub struct State {
    pub playlists: HashMap<String, PlaylistState>,
    deleted_playlists: HashSet<String>,
    pub likes: HashMap<String, Like>,
    /// Songs on the deleted list, by track id.
    pub deleted_songs: HashMap<String, DeletedSong>,
    pub devices: BTreeMap<String, Device>,
    removed_devices: HashSet<String>,
    pub moved_to_server: Option<MovedToServer>,
}

impl State {
    /// The state after `ops`, in any order.
    pub fn from_ops<'a>(ops: impl IntoIterator<Item = &'a Op>) -> State {
        let mut ops: Vec<&Op> = ops.into_iter().collect();
        ops.sort_by(|a, b| a.order_key().cmp(&b.order_key()));

        let mut state = State::default();
        for op in ops {
            state.apply(op);
        }
        state
    }

    pub fn playlist_deleted(&self, playlist_id: &str) -> bool {
        self.deleted_playlists.contains(playlist_id)
    }

    pub fn device_removed(&self, device_id: &str) -> bool {
        self.removed_devices.contains(device_id)
    }

    /// Applies one operation. Only correct in [`Op::order_key`] order: an
    /// operation sorting before ones already applied needs [`State::from_ops`].
    pub fn apply(&mut self, op: &Op) {
        let at = op.at();

        match &op.kind {
            OpKind::CreatePlaylist { playlist_id, name, description, created_at } => {
                if self.deleted_playlists.contains(playlist_id) {
                    return;
                }

                // The same playlist seeded on two devices: one playlist.
                let playlist = self.playlists.entry(playlist_id.clone()).or_insert_with(|| PlaylistState {
                    name: name.clone(),
                    description: description.clone(),
                    created_at: created_at.clone(),
                    updated_at: at.clone(),
                    entries: HashMap::new(),
                    removed_entries: HashSet::new(),
                });

                playlist.name = name.clone();
                if description.is_some() {
                    playlist.description = description.clone();
                }
                playlist.created_at = playlist.created_at.clone().min(created_at.clone());
                playlist.updated_at = at;
            }
            OpKind::RenamePlaylist { playlist_id, name } => {
                if let Some(playlist) = self.playlists.get_mut(playlist_id) {
                    playlist.name = name.clone();
                    playlist.updated_at = at;
                }
            }
            OpKind::DeletePlaylist { playlist_id } => {
                self.playlists.remove(playlist_id);
                self.deleted_playlists.insert(playlist_id.clone());
            }
            OpKind::AddEntry { playlist_id, entry_id, track_id, pos, added_at } => {
                let Some(playlist) = self.playlists.get_mut(playlist_id) else {
                    return;
                };

                if playlist.removed_entries.contains(entry_id) {
                    return;
                }

                playlist.entries.insert(
                    entry_id.clone(),
                    EntryState { track_id: track_id.clone(), pos: pos.clone(), added_at: added_at.clone() },
                );
                playlist.updated_at = at;
            }
            OpKind::RemoveEntry { playlist_id, entry_id } => {
                if let Some(playlist) = self.playlists.get_mut(playlist_id) {
                    playlist.entries.remove(entry_id);
                    playlist.removed_entries.insert(entry_id.clone());
                    playlist.updated_at = at;
                }
            }
            OpKind::MoveEntry { playlist_id, entry_id, pos } => {
                if let Some(playlist) = self.playlists.get_mut(playlist_id) {
                    if let Some(entry) = playlist.entries.get_mut(entry_id) {
                        entry.pos = pos.clone();
                        playlist.updated_at = at;
                    }
                }
            }
            OpKind::SetLiked { track_id, liked, liked_at } => {
                self.likes.insert(track_id.clone(), Like { liked: *liked, liked_at: liked_at.clone() });
            }
            OpKind::ReplaceTrackId { old_id, new_id } => self.replace_track_id(old_id, new_id),
            OpKind::DeleteSong { track, deleted_at } => {
                let Some(id) = track.get("id").and_then(Value::as_str) else {
                    return;
                };

                self.deleted_songs
                    .insert(id.to_string(), DeletedSong { track: track.clone(), deleted_at: deleted_at.clone() });
            }
            OpKind::RestoreSong { track_id } => {
                self.deleted_songs.remove(track_id);
            }
            // Membership is the latest word (in clock order): a device
            // removed and later paired again by a member is back. Its own
            // word doesn't count (a rename while it was away, say): only
            // another device, having checked a code, can let it back in.
            OpKind::AddDevice { device_id, name } => {
                if self.removed_devices.contains(device_id) {
                    if op.device.starts_with(device_id.as_str()) {
                        return;
                    }
                    self.removed_devices.remove(device_id);
                }

                let added_at = self.devices.get(device_id).map_or(at, |device| device.added_at.clone());
                self.devices
                    .insert(device_id.clone(), Device { id: device_id.clone(), name: name.clone(), added_at });
            }
            OpKind::RemoveDevice { device_id } => {
                self.devices.remove(device_id);
                self.removed_devices.insert(device_id.clone());
            }
            OpKind::MovedToServer { server_id, host } => {
                self.moved_to_server = Some(MovedToServer { server_id: server_id.clone(), host: host.clone(), at });
            }
        }
    }

    fn replace_track_id(&mut self, old_id: &str, new_id: &str) {
        if old_id == new_id {
            return;
        }

        for playlist in self.playlists.values_mut() {
            for entry in playlist.entries.values_mut() {
                if entry.track_id == old_id {
                    entry.track_id = new_id.to_string();
                }
            }
        }

        // A song liked under both ids keeps one like, the earliest.
        if let Some(old) = self.likes.remove(old_id) {
            match self.likes.get_mut(new_id) {
                Some(new) if new.liked && old.liked => {
                    if old.liked_at < new.liked_at {
                        new.liked_at = old.liked_at;
                    }
                }
                Some(new) if new.liked => {}
                _ => {
                    self.likes.insert(new_id.to_string(), old);
                }
            }
        }

        if let Some(mut song) = self.deleted_songs.remove(old_id) {
            song.track["id"] = json!(new_id);
            self.deleted_songs.insert(new_id.to_string(), song);
        }
    }

    /// The playlists and likes as the apps' local document (version 1, see
    /// packages/sync/src/local-store.ts).
    pub fn document(&self, user_id: &str) -> Value {
        let mut playlists: Vec<(&String, &PlaylistState)> = self.playlists.iter().collect();
        playlists.sort_by(|(a_id, a), (b_id, b)| a.created_at.cmp(&b.created_at).then_with(|| a_id.cmp(b_id)));

        let playlists: Vec<Value> = playlists
            .into_iter()
            .map(|(id, playlist)| playlist_json(id, playlist, user_id))
            .collect();

        json!({
            "version": 1,
            "userId": user_id,
            "playlists": playlists,
            "likedTracks": self.liked_tracks(),
        })
    }

    pub fn playlist_json(&self, playlist_id: &str, user_id: &str) -> Option<Value> {
        self.playlists.get(playlist_id).map(|playlist| playlist_json(playlist_id, playlist, user_id))
    }

    pub fn liked_tracks(&self) -> Vec<Value> {
        let mut likes: Vec<(&String, &Like)> = self.likes.iter().filter(|(_, like)| like.liked).collect();
        likes.sort_by(|(a_id, a), (b_id, b)| a.liked_at.cmp(&b.liked_at).then_with(|| a_id.cmp(b_id)));
        likes
            .into_iter()
            .map(|(id, like)| json!({ "trackId": id, "likedAt": like.liked_at }))
            .collect()
    }

    /// The deleted list, newest first, each a `Track` plus `deletedAt`.
    pub fn deleted_songs_json(&self) -> Vec<Value> {
        let mut songs: Vec<&DeletedSong> = self.deleted_songs.values().collect();
        songs.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at));
        songs
            .into_iter()
            .map(|song| {
                let mut track = song.track.clone();
                if let Some(object) = track.as_object_mut() {
                    object.insert("deletedAt".into(), json!(song.deleted_at));
                }
                track
            })
            .collect()
    }
}

fn playlist_json(id: &str, playlist: &PlaylistState, user_id: &str) -> Value {
    let entries: Vec<Value> = playlist
        .ordered()
        .into_iter()
        .map(|(entry_id, entry)| json!({ "entryId": entry_id, "trackId": entry.track_id, "addedAt": entry.added_at }))
        .collect();

    let mut value = json!({
        "id": id,
        "ownerId": user_id,
        "name": playlist.name,
        "createdAt": playlist.created_at,
        "updatedAt": playlist.updated_at,
        "entries": entries,
    });

    if let Some(description) = &playlist.description {
        value["description"] = json!(description);
    }

    value
}
