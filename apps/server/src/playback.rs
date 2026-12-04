//! What every paired device is playing, remote control between devices,
//! and listening history.
//!
//! Devices report their playback state (opaque to the server, as JSON) and
//! the server shares it with the others (`playback` events), so any device
//! can show what's playing elsewhere and take it over. Commands are relayed
//! to the device they're for over its events connection (`command`).

use std::{collections::HashMap, sync::Mutex};

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    collections::check_id,
    error::{ApiError, ApiResult},
    iso_time, now_ms, AppState,
};

/// A reported state bigger than this is refused (a queue of ~25k songs).
pub const MAX_STATE_BYTES: usize = 1024 * 1024;
/// Plays kept in the history; older ones are dropped.
const HISTORY_LIMIT: i64 = 10_000;
pub const MAX_HISTORY_PAGE: i64 = 500;

/// Devices with an open events connection (a device may have several).
#[derive(Default)]
pub struct Presence(Mutex<HashMap<String, usize>>);

impl Presence {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, usize>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Returns whether the device just came online.
    pub fn connect(&self, device_id: &str) -> bool {
        let mut online = self.lock();
        let count = online.entry(device_id.to_string()).or_insert(0);
        *count += 1;
        *count == 1
    }

    /// Returns whether the device just went offline.
    pub fn disconnect(&self, device_id: &str) -> bool {
        let mut online = self.lock();
        match online.get_mut(device_id) {
            Some(count) if *count > 1 => {
                *count -= 1;
                false
            }
            Some(_) => {
                online.remove(device_id);
                true
            }
            None => false,
        }
    }

    pub fn is_online(&self, device_id: &str) -> bool {
        self.lock().contains_key(device_id)
    }
}

pub fn publish_presence(state: &AppState, device_id: &str, online: bool) {
    state.events.publish("presence", json!({ "deviceId": device_id, "online": online }));
}

// ---------- Playback state ----------

/// Saves what `device_id` is playing and tells the other devices.
pub fn report(state: &AppState, device_id: &str, device_name: &str, playback: Value) -> ApiResult<()> {
    if !playback.is_object() {
        return Err(ApiError::invalid("state", "Send the playback state as an object."));
    }

    let json = playback.to_string();
    if json.len() > MAX_STATE_BYTES {
        return Err(ApiError::invalid("state", "That playback state is too large."));
    }

    let now = now_ms();

    state.db.with(|db| {
        db.execute(
            "INSERT INTO device_playback (device_id, state, updated_at_ms) VALUES (?1, ?2, ?3)
             ON CONFLICT (device_id) DO UPDATE SET state = excluded.state, updated_at_ms = excluded.updated_at_ms",
            params![device_id, json, now],
        )
        .map(|_| ())
    })?;

    state.events.publish(
        "playback",
        json!({ "deviceId": device_id, "deviceName": device_name, "state": playback, "updatedAt": now }),
    );

    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePlayback {
    device_id: String,
    device_name: String,
    /// The device asking.
    current: bool,
    /// Connected for live updates (and so for remote control) right now.
    online: bool,
    /// As last reported; null if it never played anything.
    state: Option<Value>,
    /// Unix ms of the last report.
    updated_at: Option<i64>,
}

/// Every paired device with what it last reported playing.
pub fn devices(state: &AppState, me: &str) -> ApiResult<Vec<DevicePlayback>> {
    let reported: HashMap<String, (String, i64)> = state.db.with(|db| {
        db.prepare("SELECT device_id, state, updated_at_ms FROM device_playback")?
            .query_map([], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?))))?
            .collect()
    })?;

    Ok(state
        .db
        .devices()?
        .into_iter()
        .map(|device| {
            let report = reported.get(&device.id);

            DevicePlayback {
                current: device.id == me,
                online: state.presence.is_online(&device.id),
                state: report.and_then(|(json, _)| serde_json::from_str(json).ok()),
                updated_at: report.map(|(_, at)| *at),
                device_id: device.id,
                device_name: device.name,
            }
        })
        .collect())
}

// ---------- Remote control ----------

/// What one device can ask another to do.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Command {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
    /// Seconds into the song.
    Seek { position: f64 },
}

/// Relays `command` to `target`, which must be online.
pub fn send(state: &AppState, from: &str, target: &str, command: Command) -> ApiResult<()> {
    if !state.db.devices()?.iter().any(|device| device.id == target) {
        return Err(ApiError::NotFound("No such device.".into()));
    }

    if !state.presence.is_online(target) {
        return Err(ApiError::invalid("device", "That device isn't connected right now."));
    }

    if let Command::Seek { position } = command {
        if !position.is_finite() || position < 0.0 {
            return Err(ApiError::invalid("position", "Seek to a time in the song."));
        }
    }

    state.events.publish("command", json!({ "target": target, "from": from, "command": command }));
    Ok(())
}

// ---------- Listening history ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Play {
    track_id: String,
    played_at: String,
    /// The device it played on, if it's still paired.
    device_name: Option<String>,
}

pub fn record_play(state: &AppState, device_id: &str, track_id: &str) -> ApiResult<()> {
    check_id("trackId", track_id)?;
    let now = now_ms();

    state.db.with(|db| {
        db.execute(
            "INSERT INTO listening_history (track_id, device_id, played_at, played_at_ms) VALUES (?1, ?2, ?3, ?4)",
            params![track_id, device_id, iso_time(now), now],
        )?;
        db.execute(
            "DELETE FROM listening_history WHERE id <= (SELECT MAX(id) FROM listening_history) - ?1",
            params![HISTORY_LIMIT],
        )
        .map(|_| ())
    })?;

    state.events.publish("history", json!({ "trackId": track_id }));
    Ok(())
}

/// The most recent plays first, each song once: playing it again moves it
/// to the top rather than listing it twice.
pub fn history(state: &AppState, limit: i64) -> ApiResult<Vec<Play>> {
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);

    state.db.with(|db| {
        db.prepare(
            "SELECT h.track_id, h.played_at, d.name FROM listening_history h
             LEFT JOIN devices d ON d.id = h.device_id
             WHERE h.id IN (SELECT MAX(id) FROM listening_history GROUP BY track_id)
             ORDER BY h.id DESC LIMIT ?1",
        )?
        .query_map(params![limit], |row| {
            Ok(Play { track_id: row.get(0)?, played_at: row.get(1)?, device_name: row.get(2)? })
        })?
        .collect()
    })
}
