//! Playlists and likes, shared by every paired device. Mirrors the apps'
//! `UserLibraryStore` (packages/shared-types), so a device can use the
//! server in place of its local store without UI changes.

use std::collections::HashMap;

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

use crate::{
    db::Db,
    error::{ApiError, ApiResult},
    iso_now,
};

/// Every playlist on the server belongs to the server's one "account".
pub const OWNER_ID: &str = "server";

pub const MAX_NAME_CHARS: usize = 200;
const MAX_DESCRIPTION_CHARS: usize = 2000;
/// Per request; a big import is sent in several.
pub const MAX_TRACK_IDS: usize = 10_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub entry_id: String,
    pub track_id: String,
    pub added_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub owner_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub entries: Vec<PlaylistEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LikedTrack {
    pub track_id: String,
    pub liked_at: String,
}

fn not_found() -> ApiError {
    ApiError::NotFound("No such playlist.".into())
}

pub fn check_name(name: &str) -> ApiResult<String> {
    let name = name.trim();

    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(ApiError::invalid(
            "name",
            format!("Name the playlist (up to {} characters).", MAX_NAME_CHARS),
        ));
    }

    Ok(name.to_string())
}

fn check_description(description: Option<String>) -> ApiResult<Option<String>> {
    match description.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()) {
        Some(d) if d.chars().count() > MAX_DESCRIPTION_CHARS => Err(ApiError::invalid(
            "description",
            format!("Keep the description under {} characters.", MAX_DESCRIPTION_CHARS),
        )),
        other => Ok(other),
    }
}

/// Ids are content hashes (or UUIDs for entries/playlists): short and plain.
pub fn check_id(field: &'static str, id: &str) -> ApiResult<()> {
    let valid = !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');

    if valid {
        Ok(())
    } else {
        Err(ApiError::invalid(field, "Invalid id."))
    }
}

pub fn check_track_ids(ids: &[String]) -> ApiResult<()> {
    if ids.len() > MAX_TRACK_IDS {
        return Err(ApiError::invalid("trackIds", format!("Send at most {} songs at a time.", MAX_TRACK_IDS)));
    }

    ids.iter().try_for_each(|id| check_id("trackIds", id))
}

// ---------- Reading ----------

fn entries_of(tx: &rusqlite::Connection, playlist_id: &str) -> rusqlite::Result<Vec<PlaylistEntry>> {
    tx.prepare_cached(
        "SELECT entry_id, track_id, added_at FROM playlist_entries
         WHERE playlist_id = ?1 ORDER BY position",
    )?
    .query_map(params![playlist_id], |row| {
        Ok(PlaylistEntry { entry_id: row.get(0)?, track_id: row.get(1)?, added_at: row.get(2)? })
    })?
    .collect()
}

fn playlist_in(tx: &rusqlite::Connection, id: &str) -> ApiResult<Playlist> {
    let row = tx
        .query_row(
            "SELECT name, description, created_at, updated_at FROM playlists WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(not_found)?;

    Ok(Playlist {
        id: id.to_string(),
        owner_id: OWNER_ID.into(),
        name: row.0,
        description: row.1,
        created_at: row.2,
        updated_at: row.3,
        entries: entries_of(tx, id)?,
    })
}

/// One playlist.
pub fn playlist(db: &Db, id: &str) -> ApiResult<Playlist> {
    db.transaction(|tx| playlist_in(tx, id))
}

/// Every playlist, oldest first (the order the apps create them in).
pub fn playlists(db: &Db) -> ApiResult<Vec<Playlist>> {
    db.transaction(|tx| {
        let ids: Vec<String> = tx
            .prepare("SELECT id FROM playlists ORDER BY created_at, rowid")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;

        ids.iter().map(|id| playlist_in(tx, id)).collect()
    })
}

pub fn likes(db: &Db) -> ApiResult<Vec<LikedTrack>> {
    db.with(|db| {
        db.prepare("SELECT track_id, liked_at FROM likes ORDER BY liked_at, rowid")?
            .query_map([], |row| Ok(LikedTrack { track_id: row.get(0)?, liked_at: row.get(1)? }))?
            .collect()
    })
}

// ---------- Playlists ----------

fn touch(tx: &Transaction, id: &str) -> ApiResult<()> {
    let changed = tx.execute("UPDATE playlists SET updated_at = ?2 WHERE id = ?1", params![id, iso_now()])?;

    if changed == 0 {
        return Err(not_found());
    }

    Ok(())
}

/// Creates a playlist. A device may choose its `id` (playlists made
/// offline, sent later): if that playlist exists already, it's returned
/// as it is, so sending the same creation twice is harmless.
pub fn create_playlist(db: &Db, name: &str, description: Option<String>, id: Option<String>) -> ApiResult<Playlist> {
    let name = check_name(name)?;
    let description = check_description(description)?;
    let id = match id {
        Some(id) => {
            check_id("id", &id)?;
            id
        }
        None => uuid::Uuid::new_v4().to_string(),
    };
    let now = iso_now();

    db.transaction(|tx| {
        let exists = tx
            .query_row("SELECT 1 FROM playlists WHERE id = ?1", params![id], |_| Ok(()))
            .optional()?
            .is_some();

        if exists {
            return playlist_in(tx, &id);
        }

        tx.execute(
            "INSERT INTO playlists (id, name, description, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
            params![id, name, description, now],
        )?;
        playlist_in(tx, &id)
    })
}

pub fn rename_playlist(db: &Db, id: &str, name: &str) -> ApiResult<Playlist> {
    let name = check_name(name)?;

    db.transaction(|tx| {
        tx.execute("UPDATE playlists SET name = ?2 WHERE id = ?1", params![id, name])?;
        touch(tx, id)?;
        playlist_in(tx, id)
    })
}

/// Deleting a playlist that's already gone is fine (another device did it).
pub fn delete_playlist(db: &Db, id: &str) -> ApiResult<()> {
    db.with(|db| db.execute("DELETE FROM playlists WHERE id = ?1", params![id]).map(|_| ()))
}

/// Appends `track_ids` in order. Duplicates are allowed.
pub fn add_tracks(db: &Db, id: &str, track_ids: &[String]) -> ApiResult<Playlist> {
    check_track_ids(track_ids)?;
    let now = iso_now();

    db.transaction(|tx| {
        touch(tx, id)?;

        let next: i64 = tx.query_row(
            "SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_entries WHERE playlist_id = ?1",
            params![id],
            |row| row.get(0),
        )?;

        let mut insert = tx.prepare_cached(
            "INSERT INTO playlist_entries (entry_id, playlist_id, position, track_id, added_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;

        for (offset, track_id) in track_ids.iter().enumerate() {
            insert.execute(params![uuid::Uuid::new_v4().to_string(), id, next + offset as i64, track_id, now])?;
        }

        drop(insert);
        playlist_in(tx, id)
    })
}

/// Rewrites positions 0..n in `order`.
fn renumber(tx: &Transaction, playlist_id: &str, order: &[String]) -> rusqlite::Result<()> {
    let mut update = tx.prepare_cached(
        "UPDATE playlist_entries SET position = ?3 WHERE playlist_id = ?1 AND entry_id = ?2",
    )?;

    for (position, entry_id) in order.iter().enumerate() {
        update.execute(params![playlist_id, entry_id, position as i64])?;
    }

    Ok(())
}

/// Removing an entry that's already gone is fine (another device did it).
pub fn remove_entry(db: &Db, id: &str, entry_id: &str) -> ApiResult<Playlist> {
    db.transaction(|tx| {
        touch(tx, id)?;
        tx.execute(
            "DELETE FROM playlist_entries WHERE playlist_id = ?1 AND entry_id = ?2",
            params![id, entry_id],
        )?;
        playlist_in(tx, id)
    })
}

/// Moves `entry_id` so it ends up at `to_index` (clamped) in the result.
pub fn move_entry(db: &Db, id: &str, entry_id: &str, to_index: i64) -> ApiResult<Playlist> {
    db.transaction(|tx| {
        let mut order: Vec<String> = entries_of(tx, id)?.into_iter().map(|e| e.entry_id).collect();

        let from = order
            .iter()
            .position(|e| e == entry_id)
            .ok_or_else(|| ApiError::NotFound("That song isn't in the playlist anymore.".into()))?;
        let to = to_index.clamp(0, order.len() as i64 - 1) as usize;

        if from != to {
            let moved = order.remove(from);
            order.insert(to, moved);
            renumber(tx, id, &order)?;
            touch(tx, id)?;
        }

        playlist_in(tx, id)
    })
}

#[derive(Debug, Serialize)]
pub struct ImportResult {
    pub imported: usize,
    /// Already on the server (same id), left as they are.
    pub skipped: usize,
}

/// Adds playlists from a device, keeping their ids, entries and dates.
/// Playlists the server already has (same id) are skipped.
pub fn import_playlists(db: &Db, playlists: Vec<Playlist>) -> ApiResult<ImportResult> {
    for playlist in &playlists {
        check_id("id", &playlist.id)?;
        check_name(&playlist.name)?;
        for entry in &playlist.entries {
            check_id("entryId", &entry.entry_id)?;
            check_id("trackId", &entry.track_id)?;
        }
    }

    db.transaction(|tx| {
        let mut result = ImportResult { imported: 0, skipped: 0 };

        for playlist in playlists {
            let exists = tx
                .query_row("SELECT 1 FROM playlists WHERE id = ?1", params![playlist.id], |_| Ok(()))
                .optional()?
                .is_some();

            if exists {
                result.skipped += 1;
                continue;
            }

            tx.execute(
                "INSERT INTO playlists (id, name, description, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    playlist.id,
                    check_name(&playlist.name)?,
                    check_description(playlist.description)?,
                    playlist.created_at,
                    playlist.updated_at
                ],
            )?;

            // Entry ids are UUIDs, but don't let a clash abort the import.
            let mut insert = tx.prepare_cached(
                "INSERT INTO playlist_entries (entry_id, playlist_id, position, track_id, added_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (entry_id) DO NOTHING",
            )?;

            for (position, entry) in playlist.entries.iter().enumerate() {
                insert.execute(params![entry.entry_id, playlist.id, position as i64, entry.track_id, entry.added_at])?;
            }

            result.imported += 1;
        }

        Ok(result)
    })
}

// ---------- Likes ----------

pub fn set_liked(db: &Db, track_id: &str, liked: bool) -> ApiResult<Vec<LikedTrack>> {
    check_id("trackId", track_id)?;

    db.with(|db| {
        if liked {
            db.execute(
                "INSERT INTO likes (track_id, liked_at) VALUES (?1, ?2) ON CONFLICT (track_id) DO NOTHING",
                params![track_id, iso_now()],
            )?;
        } else {
            db.execute("DELETE FROM likes WHERE track_id = ?1", params![track_id])?;
        }
        Ok(())
    })?;

    likes(db)
}

/// Changes when a liked song was liked, which is what orders Liked Songs.
pub fn set_liked_at(db: &Db, track_id: &str, liked_at: &str) -> ApiResult<Vec<LikedTrack>> {
    check_id("trackId", track_id)?;
    if liked_at.is_empty() || liked_at.len() > 64 {
        return Err(ApiError::invalid("likedAt", "Send the time as an ISO 8601 string."));
    }

    let changed = db.with(|db| {
        Ok(db.execute("UPDATE likes SET liked_at = ?2 WHERE track_id = ?1", params![track_id, liked_at])?)
    })?;
    if changed == 0 {
        return Err(ApiError::NotFound("That song isn't liked.".into()));
    }

    likes(db)
}

/// Likes many songs keeping their given dates; already liked ones stay as they are.
pub fn like_tracks(db: &Db, liked: Vec<LikedTrack>) -> ApiResult<Vec<LikedTrack>> {
    if liked.len() > MAX_TRACK_IDS {
        return Err(ApiError::invalid("likes", format!("Send at most {} likes at a time.", MAX_TRACK_IDS)));
    }

    liked.iter().try_for_each(|like| check_id("trackId", &like.track_id))?;

    db.transaction(|tx| {
        let mut insert = tx.prepare_cached(
            "INSERT INTO likes (track_id, liked_at) VALUES (?1, ?2) ON CONFLICT (track_id) DO NOTHING",
        )?;

        for like in &liked {
            insert.execute(params![like.track_id, like.liked_at])?;
        }

        Ok(())
    })?;

    likes(db)
}

// ---------- Track ids ----------

/// Points every playlist entry and like for each old id at its new id (a
/// song whose audio was replaced). A song liked under both keeps one like.
/// Returns whether anything changed.
pub fn replace_track_ids(db: &Db, changes: &HashMap<String, String>) -> ApiResult<bool> {
    for (old, new) in changes {
        check_id("changes", old)?;
        check_id("changes", new)?;
    }

    db.transaction(|tx| {
        let mut changed = false;

        for (old, new) in changes.iter().filter(|(old, new)| old != new) {
            changed |= tx.execute(
                "UPDATE playlist_entries SET track_id = ?2 WHERE track_id = ?1",
                params![old, new],
            )? > 0;

            let liked_new = tx
                .query_row("SELECT 1 FROM likes WHERE track_id = ?1", params![new], |_| Ok(()))
                .optional()?
                .is_some();

            changed |= if liked_new {
                tx.execute("DELETE FROM likes WHERE track_id = ?1", params![old])?
            } else {
                tx.execute("UPDATE likes SET track_id = ?2 WHERE track_id = ?1", params![old, new])?
            } > 0;
        }

        Ok(changed)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(playlist: &Playlist) -> Vec<&str> {
        playlist.entries.iter().map(|e| e.track_id.as_str()).collect()
    }

    #[test]
    fn playlists_add_move_remove_like_the_local_store() {
        let db = Db::open_in_memory();
        let playlist = create_playlist(&db, "  Road trip ", None, None).unwrap();
        assert_eq!(playlist.name, "Road trip");
        assert_eq!(playlist.owner_id, OWNER_ID);

        let tracks: Vec<String> = ["a", "b", "c", "a"].iter().map(|s| s.to_string()).collect();
        let playlist = add_tracks(&db, &playlist.id, &tracks).unwrap();
        assert_eq!(ids(&playlist), ["a", "b", "c", "a"]);

        // Move the first "a" to the end; clamped past it.
        let first = playlist.entries[0].entry_id.clone();
        let playlist = move_entry(&db, &playlist.id, &first, 99).unwrap();
        assert_eq!(ids(&playlist), ["b", "c", "a", "a"]);
        assert_eq!(playlist.entries[3].entry_id, first);

        let playlist = move_entry(&db, &playlist.id, &first, -5).unwrap();
        assert_eq!(ids(&playlist), ["a", "b", "c", "a"]);

        let playlist = remove_entry(&db, &playlist.id, &first).unwrap();
        assert_eq!(ids(&playlist), ["b", "c", "a"]);
        // Appending after a removal continues after the last position.
        let playlist = add_tracks(&db, &playlist.id, &["d".to_string()]).unwrap();
        assert_eq!(ids(&playlist), ["b", "c", "a", "d"]);

        let renamed = rename_playlist(&db, &playlist.id, "Trip").unwrap();
        assert_eq!(renamed.name, "Trip");
        assert!(rename_playlist(&db, &playlist.id, "  ").is_err());

        delete_playlist(&db, &playlist.id).unwrap();
        assert!(playlists(&db).unwrap().is_empty());
        // Entries went with it.
        let left: i64 = db.with(|db| db.query_row("SELECT COUNT(*) FROM playlist_entries", [], |r| r.get(0))).unwrap();
        assert_eq!(left, 0);
        assert!(matches!(add_tracks(&db, &playlist.id, &tracks), Err(ApiError::NotFound(_))));
    }

    #[test]
    fn likes_and_id_replacement() {
        let db = Db::open_in_memory();
        set_liked(&db, "a", true).unwrap();
        set_liked(&db, "a", true).unwrap();
        let liked = like_tracks(&db, vec![
            LikedTrack { track_id: "b".into(), liked_at: "2020-01-01T00:00:00.000Z".into() },
            LikedTrack { track_id: "a".into(), liked_at: "1999-01-01T00:00:00.000Z".into() },
        ]).unwrap();
        assert_eq!(liked.len(), 2);
        // An existing like keeps its date.
        assert_ne!(liked.iter().find(|l| l.track_id == "a").unwrap().liked_at, "1999-01-01T00:00:00.000Z");

        let playlist = create_playlist(&db, "P", None, None).unwrap();
        add_tracks(&db, &playlist.id, &["a".to_string(), "x".to_string()]).unwrap();

        // a → b: b is already liked, so a's like goes; the entry moves.
        let changes = HashMap::from([("a".to_string(), "b".to_string())]);
        assert!(replace_track_ids(&db, &changes).unwrap());
        assert_eq!(likes(&db).unwrap().iter().map(|l| l.track_id.as_str()).collect::<Vec<_>>(), ["b"]);
        assert_eq!(ids(&playlists(&db).unwrap()[0]), ["b", "x"]);
        assert!(!replace_track_ids(&db, &changes).unwrap());

        let liked = set_liked(&db, "b", false).unwrap();
        assert!(liked.is_empty());
    }

    #[test]
    fn liked_at_reorders_likes() {
        let db = Db::open_in_memory();
        like_tracks(&db, vec![
            LikedTrack { track_id: "a".into(), liked_at: "2020-01-01T00:00:00.000Z".into() },
            LikedTrack { track_id: "b".into(), liked_at: "2021-01-01T00:00:00.000Z".into() },
        ]).unwrap();

        let liked = set_liked_at(&db, "a", "2022-01-01T00:00:00.000Z").unwrap();
        assert_eq!(liked.iter().map(|l| l.track_id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert!(matches!(set_liked_at(&db, "x", "2022-01-01T00:00:00.000Z"), Err(ApiError::NotFound(_))));
        assert!(set_liked_at(&db, "a", "").is_err());
    }

    #[test]
    fn playlists_can_be_created_with_a_chosen_id_once() {
        let db = Db::open_in_memory();
        let id = "33333333-3333-3333-3333-333333333333".to_string();
        let made = create_playlist(&db, "Offline", None, Some(id.clone())).unwrap();
        assert_eq!(made.id, id);

        // Sent again (an offline change replayed twice): the same playlist.
        let again = create_playlist(&db, "Other name", None, Some(id.clone())).unwrap();
        assert_eq!(again.name, "Offline");
        assert_eq!(playlists(&db).unwrap().len(), 1);

        assert!(create_playlist(&db, "Bad", None, Some("../x".into())).is_err());
    }

    #[test]
    fn imports_keep_ids_and_skip_known_playlists() {
        let db = Db::open_in_memory();
        let playlist = Playlist {
            id: "11111111-1111-1111-1111-111111111111".into(),
            owner_id: "local".into(),
            name: "Mine".into(),
            description: Some("desc".into()),
            created_at: "2024-01-01T00:00:00.000Z".into(),
            updated_at: "2024-02-01T00:00:00.000Z".into(),
            entries: vec![
                PlaylistEntry { entry_id: "e1".into(), track_id: "a".into(), added_at: "2024-01-02T00:00:00.000Z".into() },
                PlaylistEntry { entry_id: "e2".into(), track_id: "b".into(), added_at: "2024-01-03T00:00:00.000Z".into() },
            ],
        };

        let result = import_playlists(&db, vec![playlist.clone()]).unwrap();
        assert_eq!((result.imported, result.skipped), (1, 0));

        let stored = &playlists(&db).unwrap()[0];
        assert_eq!(stored.id, playlist.id);
        assert_eq!(stored.entries, playlist.entries);
        assert_eq!(stored.created_at, playlist.created_at);
        assert_eq!(stored.owner_id, OWNER_ID);

        let again = import_playlists(&db, vec![playlist]).unwrap();
        assert_eq!((again.imported, again.skipped), (0, 1));
    }
}
