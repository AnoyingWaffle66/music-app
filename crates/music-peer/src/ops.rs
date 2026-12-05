//! The changes devices exchange. Each device writes only its own numbered
//! operations, so the same change reaching a device twice (from two peers)
//! is recognized by `(device, seq)` and applied once.

use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One change, in the order its device made it (`seq` counts from 1).
/// `ms` and `counter` are a hybrid logical clock: wall time, kept ahead of
/// every operation the device had seen, so a change made after seeing
/// another always sorts after it even when clocks disagree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Op {
    pub device: String,
    pub seq: u64,
    pub ms: u64,
    #[serde(default)]
    pub counter: u32,
    #[serde(flatten)]
    pub kind: OpKind,
}

impl Op {
    /// The order every device applies operations in.
    pub fn order_key(&self) -> (u64, u32, &str, u64) {
        (self.ms, self.counter, &self.device, self.seq)
    }

    /// When the change was made, as JavaScript writes dates.
    pub fn at(&self) -> String {
        iso_time(self.ms as i64)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum OpKind {
    CreatePlaylist {
        playlist_id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        created_at: String,
    },
    RenamePlaylist {
        playlist_id: String,
        name: String,
    },
    DeletePlaylist {
        playlist_id: String,
    },
    AddEntry {
        playlist_id: String,
        entry_id: String,
        track_id: String,
        pos: String,
        added_at: String,
    },
    RemoveEntry {
        playlist_id: String,
        entry_id: String,
    },
    MoveEntry {
        playlist_id: String,
        entry_id: String,
        pos: String,
    },
    /// Liking again, or changing `liked_at`, is the same operation.
    SetLiked {
        track_id: String,
        liked: bool,
        liked_at: String,
    },
    /// A song's audio was replaced: playlists, likes and the deleted list
    /// point at the new id from here on.
    ReplaceTrackId {
        old_id: String,
        new_id: String,
    },
    /// The song as it was listed (a `Track`), kept to show it greyed out.
    DeleteSong {
        track: Value,
        deleted_at: String,
    },
    /// Taken off the deleted list: restored, or dismissed.
    RestoreSong {
        track_id: String,
    },
    AddDevice {
        device_id: String,
        name: String,
    },
    RemoveDevice {
        device_id: String,
    },
    /// The library moved to a server; peer sync stops on every device.
    MovedToServer {
        server_id: String,
        host: String,
    },
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// `new Date(ms).toISOString()`.
pub fn iso_time(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let in_day = ms.rem_euclid(86_400_000);

    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_times_match_javascript() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(1_796_174_817_281), "2026-12-02T01:26:57.281Z");
    }

    #[test]
    fn ops_serialize_flat() {
        let op = Op {
            device: "d".into(),
            seq: 1,
            ms: 5,
            counter: 0,
            kind: OpKind::RemoveEntry { playlist_id: "p".into(), entry_id: "e".into() },
        };
        let json = serde_json::to_value(&op).unwrap();
        assert_eq!(json["type"], "removeEntry");
        assert_eq!(json["playlistId"], "p");
        assert_eq!(serde_json::from_value::<Op>(json).unwrap(), op);
    }
}
