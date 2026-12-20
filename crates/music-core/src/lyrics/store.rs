//! Songs LRCLIB had no lyrics for, so they aren't looked up again. Kept in
//! one JSON file (`lyrics-missing.json`) keyed by track id.

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::storage::atomic_write;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MissingKind {
    /// LRCLIB had nothing.
    None,
    /// LRCLIB says the song has no words.
    Instrumental,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MissingRecord {
    kind: MissingKind,
    /// Seconds since the Unix epoch.
    checked_at: u64,
}

pub struct MissingStore {
    path: PathBuf,
    /// Loaded on first use.
    records: Mutex<Option<HashMap<String, MissingRecord>>>,
}

impl MissingStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, records: Mutex::new(None) }
    }

    fn with_records<T>(&self, use_records: impl FnOnce(&mut HashMap<String, MissingRecord>) -> T) -> T {
        let mut guard = self.records.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let records = guard.get_or_insert_with(|| self.load());
        use_records(records)
    }

    fn load(&self) -> HashMap<String, MissingRecord> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                eprintln!("Ignoring unreadable {}: {}", self.path.display(), error);
                HashMap::new()
            }),
            Err(error) if error.kind() == ErrorKind::NotFound => HashMap::new(),
            Err(error) => {
                eprintln!("Couldn't read {}: {}", self.path.display(), error);
                HashMap::new()
            }
        }
    }

    fn save(&self, records: &HashMap<String, MissingRecord>) {
        let result = serde_json::to_vec(records)
            .map_err(|error| error.to_string())
            .and_then(|bytes| atomic_write(&self.path, &bytes));

        if let Err(error) = result {
            eprintln!("Couldn't save {}: {}", self.path.display(), error);
        }
    }

    pub fn get(&self, track_id: &str) -> Option<MissingKind> {
        self.with_records(|records| records.get(track_id).map(|record| record.kind))
    }

    pub fn record(&self, track_id: &str, kind: MissingKind) {
        let checked_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs())
            .unwrap_or(0);

        self.with_records(|records| {
            records.insert(track_id.to_string(), MissingRecord { kind, checked_at });
            self.save(records);
        });
    }

    pub fn forget(&self, track_id: &str) {
        self.with_records(|records| {
            if records.remove(track_id).is_some() {
                self.save(records);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_survive_a_reload() {
        let dir = std::env::temp_dir().join(format!("lyrics-store-{}", uuid::Uuid::new_v4()));
        let path = dir.join("lyrics-missing.json");

        let store = MissingStore::new(path.clone());
        assert_eq!(store.get("a"), None);
        store.record("a", MissingKind::None);
        store.record("b", MissingKind::Instrumental);
        store.forget("b");

        let reloaded = MissingStore::new(path);
        assert_eq!(reloaded.get("a"), Some(MissingKind::None));
        assert_eq!(reloaded.get("b"), None);

        let _ = fs::remove_dir_all(dir);
    }
}
