//! The server's SQLite database: paired devices, pairing codes, settings.

use std::{path::Path, sync::Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::error::ApiResult;

/// Each entry upgrades the schema by one version (SQLite's `user_version`).
/// Append only: released migrations must never change.
const MIGRATIONS: &[&str] = &["
    CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE devices (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        token_hash   TEXT NOT NULL UNIQUE,
        created_at   INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE pairing_codes (
        code_hash  TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
    );

    CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
", "
    -- Playlists, likes and deleted songs, shared by every paired device.
    -- Timestamps are ISO 8601 strings, as the apps use them.
    CREATE TABLE playlists (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
    );

    CREATE TABLE playlist_entries (
        entry_id    TEXT PRIMARY KEY,
        playlist_id TEXT NOT NULL REFERENCES playlists (id) ON DELETE CASCADE,
        position    INTEGER NOT NULL,
        track_id    TEXT NOT NULL,
        added_at    TEXT NOT NULL
    );
    CREATE INDEX playlist_entries_order ON playlist_entries (playlist_id, position);
    CREATE INDEX playlist_entries_track ON playlist_entries (track_id);

    CREATE TABLE likes (
        track_id TEXT PRIMARY KEY,
        liked_at TEXT NOT NULL
    );

    CREATE TABLE deleted_songs (
        track_id      TEXT PRIMARY KEY,
        -- The song as it was listed, as JSON.
        track         TEXT NOT NULL,
        deleted_at    TEXT NOT NULL,
        deleted_at_ms INTEGER NOT NULL,
        -- The file in the trash; NULL once purged.
        trash_path    TEXT
    );
", "
    -- Spotify imports run by the server.
    CREATE TABLE spotify_import_items (
        spotify_id    TEXT PRIMARY KEY,
        -- The whole item as the apps see it, as JSON.
        item          TEXT NOT NULL,
        status        TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
    );

    -- Spotify playlist → the playlist it was imported into, so a re-import
    -- updates it instead of making another.
    CREATE TABLE spotify_playlist_links (
        spotify_playlist_id TEXT PRIMARY KEY,
        playlist_id         TEXT NOT NULL
    );

    -- Where songs sit in their Spotify playlist, to place late arrivals.
    CREATE TABLE spotify_positions (
        playlist_id TEXT NOT NULL,
        track_id    TEXT NOT NULL,
        position    INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, track_id)
    );
", "
    -- What each device is playing, as it last reported it (JSON).
    CREATE TABLE device_playback (
        device_id     TEXT PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
        state         TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE listening_history (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id     TEXT NOT NULL,
        device_id    TEXT,
        played_at    TEXT NOT NULL,
        played_at_ms INTEGER NOT NULL
    );
    CREATE INDEX listening_history_time ON listening_history (played_at_ms);
"];

/// How long `last_seen_at` may lag, so every request doesn't write.
const LAST_SEEN_GRANULARITY_MS: i64 = 60_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Unix milliseconds.
    pub created_at: i64,
    pub last_seen_at: i64,
}

/// One connection behind a mutex: every query is a few microseconds, and
/// SQLite serializes writes anyway.
pub struct Db(Mutex<Connection>);

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("Couldn't create {}: {}", parent.display(), error))?;
        }

        let connection = Connection::open(path)
            .map_err(|error| format!("Couldn't open {}: {}", path.display(), error))?;

        // WAL lets `music-server pairing-code` write while the server runs.
        connection
            .execute_batch("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;")
            .map_err(|error| error.to_string())?;

        Self::migrated(connection)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Self {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        Self::migrated(connection).unwrap()
    }

    fn migrated(mut connection: Connection) -> Result<Self, String> {
        let version: usize = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;

        if version > MIGRATIONS.len() {
            return Err(format!(
                "The database is from a newer server version (schema {}, this server knows {}).",
                version,
                MIGRATIONS.len()
            ));
        }

        for (index, migration) in MIGRATIONS.iter().enumerate().skip(version) {
            let transaction = connection.transaction().map_err(|error| error.to_string())?;
            transaction
                .execute_batch(migration)
                .and_then(|_| transaction.pragma_update(None, "user_version", index + 1))
                .and_then(|_| transaction.commit())
                .map_err(|error| format!("Database migration {} failed: {}", index + 1, error))?;
        }

        Ok(Self(Mutex::new(connection)))
    }

    pub(crate) fn with<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> ApiResult<T> {
        let connection = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(query(&connection)?)
    }

    /// Runs `work` in a transaction, committed only if it succeeds. `work`
    /// may fail with an [`crate::error::ApiError`] (e.g. not found).
    pub(crate) fn transaction<T>(
        &self,
        work: impl FnOnce(&rusqlite::Transaction) -> ApiResult<T>,
    ) -> ApiResult<T> {
        let mut connection = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let transaction = connection.transaction()?;
        let result = work(&transaction)?;
        transaction.commit()?;
        Ok(result)
    }

    // ---------- Meta ----------

    /// A random id that identifies this server to devices, created once.
    pub fn server_id(&self) -> ApiResult<String> {
        self.with(|db| {
            let existing: Option<String> = db
                .query_row("SELECT value FROM meta WHERE key = 'server_id'", [], |row| row.get(0))
                .optional()?;

            if let Some(id) = existing {
                return Ok(id);
            }

            let id = uuid::Uuid::new_v4().to_string();
            db.execute("INSERT INTO meta (key, value) VALUES ('server_id', ?1)", params![id])?;
            Ok(id)
        })
    }

    // ---------- Devices ----------

    pub fn add_device(&self, device: &Device, token_hash: &str) -> ApiResult<()> {
        self.with(|db| {
            db.execute(
                "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![device.id, device.name, token_hash, device.created_at, device.last_seen_at],
            )
            .map(|_| ())
        })
    }

    /// The device with this token, marking it seen at `now`.
    pub fn device_by_token(&self, token_hash: &str, now: i64) -> ApiResult<Option<Device>> {
        self.with(|db| {
            let device = db
                .query_row(
                    "SELECT id, name, created_at, last_seen_at FROM devices WHERE token_hash = ?1",
                    params![token_hash],
                    device_from_row,
                )
                .optional()?;

            if let Some(device) = &device {
                if now - device.last_seen_at >= LAST_SEEN_GRANULARITY_MS {
                    db.execute(
                        "UPDATE devices SET last_seen_at = ?2 WHERE id = ?1",
                        params![device.id, now],
                    )?;
                }
            }

            Ok(device)
        })
    }

    pub fn devices(&self) -> ApiResult<Vec<Device>> {
        self.with(|db| {
            db.prepare("SELECT id, name, created_at, last_seen_at FROM devices ORDER BY created_at")?
                .query_map([], device_from_row)?
                .collect()
        })
    }

    pub fn device_count(&self) -> ApiResult<usize> {
        self.with(|db| db.query_row("SELECT COUNT(*) FROM devices", [], |row| row.get(0)))
    }

    /// Returns false when there's no such device.
    pub fn rename_device(&self, id: &str, name: &str) -> ApiResult<bool> {
        self.with(|db| {
            db.execute("UPDATE devices SET name = ?2 WHERE id = ?1", params![id, name])
                .map(|changed| changed > 0)
        })
    }

    /// Returns false when there's no such device.
    pub fn remove_device(&self, id: &str) -> ApiResult<bool> {
        self.with(|db| db.execute("DELETE FROM devices WHERE id = ?1", params![id]).map(|changed| changed > 0))
    }

    // ---------- Pairing codes ----------

    pub fn add_pairing_code(&self, code_hash: &str, expires_at: i64) -> ApiResult<()> {
        self.with(|db| {
            db.execute(
                "INSERT INTO pairing_codes (code_hash, expires_at) VALUES (?1, ?2)",
                params![code_hash, expires_at],
            )
            .map(|_| ())
        })
    }

    /// Uses up the code if it exists and hasn't expired. Expired codes are
    /// cleaned up on the way.
    pub fn take_pairing_code(&self, code_hash: &str, now: i64) -> ApiResult<bool> {
        self.with(|db| {
            db.execute("DELETE FROM pairing_codes WHERE expires_at <= ?1", params![now])?;
            db.execute("DELETE FROM pairing_codes WHERE code_hash = ?1", params![code_hash])
                .map(|changed| changed > 0)
        })
    }

    pub fn clear_pairing_codes(&self) -> ApiResult<()> {
        self.with(|db| db.execute("DELETE FROM pairing_codes", []).map(|_| ()))
    }

    // ---------- Settings ----------

    pub fn setting(&self, key: &str) -> ApiResult<Option<String>> {
        self.with(|db| {
            db.query_row("SELECT value FROM settings WHERE key = ?1", params![key], |row| row.get(0))
                .optional()
        })
    }

    pub fn set_setting(&self, key: &str, value: &str) -> ApiResult<()> {
        self.with(|db| {
            db.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map(|_| ())
        })
    }
}

fn device_from_row(row: &rusqlite::Row) -> rusqlite::Result<Device> {
    Ok(Device {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
        last_seen_at: row.get(3)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_apply_once_and_server_id_is_stable() {
        let db = Db::open_in_memory();
        let id = db.server_id().unwrap();
        assert_eq!(db.server_id().unwrap(), id);
    }

    #[test]
    fn pairing_codes_are_single_use_and_expire() {
        let db = Db::open_in_memory();
        db.add_pairing_code("a", 1_000).unwrap();
        db.add_pairing_code("b", 1_000).unwrap();

        assert!(db.take_pairing_code("a", 500).unwrap());
        assert!(!db.take_pairing_code("a", 500).unwrap());
        assert!(!db.take_pairing_code("b", 1_000).unwrap());
    }
}
