//! Two or three devices making changes offline, then swapping operations:
//! they must end up with the same library, however the changes arrive.

use serde_json::{json, Value};

use crate::{
    state::State,
    store::{Command, Seed, Store, VersionVector},
};

fn device(dir: &tempfile::TempDir, id: &str) -> Store {
    Store::open(&dir.path().join(id), id).unwrap()
}

fn run(store: &mut Store, command: Value) -> Value {
    store.run(serde_json::from_value::<Command>(command).unwrap()).unwrap()
}

/// Both directions, as a sync does.
fn sync(a: &mut Store, b: &mut Store) {
    let to_b = a.ops_since(&b.version_vector(), usize::MAX);
    b.receive(to_b).unwrap();
    let to_a = b.ops_since(&a.version_vector(), usize::MAX);
    a.receive(to_a).unwrap();
}

fn entries(store: &Store, playlist: &str) -> Vec<String> {
    store.document()["playlists"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == playlist)
        .map(|p| p["entries"].as_array().unwrap().iter().map(|e| e["trackId"].as_str().unwrap().to_string()).collect())
        .unwrap_or_default()
}

#[test]
fn offline_edits_converge() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    let mut b = device(&dir, "bb");

    let playlist = run(&mut a, json!({ "type": "createPlaylist", "name": "Mix" }));
    let id = playlist["id"].as_str().unwrap().to_string();
    run(&mut a, json!({ "type": "addTracks", "playlistId": id, "trackIds": ["1", "2", "3"] }));
    sync(&mut a, &mut b);
    assert_eq!(entries(&b, &id), ["1", "2", "3"]);

    // Offline: a moves 3 to the front, b adds 4 and removes 2.
    let doc = a.document();
    let third = doc["playlists"][0]["entries"][2]["entryId"].as_str().unwrap().to_string();
    run(&mut a, json!({ "type": "moveEntry", "playlistId": id, "entryId": third, "toIndex": 0 }));
    let second = doc["playlists"][0]["entries"][1]["entryId"].as_str().unwrap().to_string();
    run(&mut b, json!({ "type": "addTracks", "playlistId": id, "trackIds": ["4"] }));
    run(&mut b, json!({ "type": "removeEntry", "playlistId": id, "entryId": second }));
    run(&mut b, json!({ "type": "setLiked", "trackId": "4", "liked": true }));

    sync(&mut a, &mut b);

    assert_eq!(entries(&a, &id), ["3", "1", "4"]);
    assert_eq!(a.document(), b.document());
    assert_eq!(a.document()["likedTracks"][0]["trackId"], "4");
}

#[test]
fn order_of_arrival_does_not_matter() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    let mut b = device(&dir, "bb");
    let mut c = device(&dir, "cc");

    let playlist = run(&mut a, json!({ "type": "createPlaylist", "name": "P", "id": "p" }));
    assert_eq!(playlist["id"], "p");
    run(&mut a, json!({ "type": "addTracks", "playlistId": "p", "trackIds": ["x"] }));
    sync(&mut a, &mut b);
    sync(&mut a, &mut c);

    run(&mut a, json!({ "type": "renamePlaylist", "playlistId": "p", "name": "From a" }));
    run(&mut b, json!({ "type": "renamePlaylist", "playlistId": "p", "name": "From b" }));
    run(&mut b, json!({ "type": "addTracks", "playlistId": "p", "trackIds": ["y"] }));
    run(&mut c, json!({ "type": "addTracks", "playlistId": "p", "trackIds": ["z"] }));
    run(&mut c, json!({ "type": "setLiked", "trackId": "x", "liked": true }));
    run(&mut a, json!({ "type": "setLiked", "trackId": "x", "liked": false }));

    // Different paths: a↔b then b↔c then a↔c, versus c↔a then a↔b then b↔c.
    let ops: Vec<_> = [&a, &b, &c]
        .iter()
        .flat_map(|store| store.ops_since(&VersionVector::new(), usize::MAX))
        .collect();

    sync(&mut a, &mut b);
    sync(&mut b, &mut c);
    sync(&mut a, &mut c);
    sync(&mut a, &mut b);

    assert_eq!(a.document(), b.document());
    assert_eq!(b.document(), c.document());

    // Rebuilding from the same operations in reverse gives the same state.
    let reversed = State::from_ops(ops.iter().rev());
    assert_eq!(reversed.document("local"), a.document());

    let mut tracks = entries(&a, "p");
    tracks.sort();
    assert_eq!(tracks, ["x", "y", "z"]);
}

#[test]
fn receiving_twice_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    let mut b = device(&dir, "bb");

    run(&mut a, json!({ "type": "setLiked", "trackId": "t", "liked": true }));
    let ops = a.ops_since(&VersionVector::new(), usize::MAX);

    assert!(b.receive(ops.clone()).unwrap());
    assert!(!b.receive(ops).unwrap());
    assert_eq!(b.document()["likedTracks"].as_array().unwrap().len(), 1);

    // Reopened from disk, b has the same.
    drop(b);
    let b = device(&dir, "bb");
    assert_eq!(b.document(), a.document());
}

#[test]
fn deleted_playlist_ignores_later_edits() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    let mut b = device(&dir, "bb");

    run(&mut a, json!({ "type": "createPlaylist", "name": "P", "id": "p" }));
    sync(&mut a, &mut b);

    run(&mut a, json!({ "type": "deletePlaylist", "playlistId": "p" }));
    run(&mut b, json!({ "type": "addTracks", "playlistId": "p", "trackIds": ["late"] }));
    run(&mut b, json!({ "type": "renamePlaylist", "playlistId": "p", "name": "Renamed" }));
    sync(&mut a, &mut b);

    assert_eq!(a.document()["playlists"], json!([]));
    assert_eq!(a.document(), b.document());
}

#[test]
fn concurrent_moves_to_the_same_spot_can_be_moved_again() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    let mut b = device(&dir, "bb");

    run(&mut a, json!({ "type": "createPlaylist", "name": "P", "id": "p" }));
    run(&mut a, json!({ "type": "addTracks", "playlistId": "p", "trackIds": ["1", "2", "3", "4"] }));
    sync(&mut a, &mut b);

    let doc = a.document();
    let entry = |i: usize| doc["playlists"][0]["entries"][i]["entryId"].as_str().unwrap().to_string();

    // Both put a different song between 1 and 2: the same position key.
    run(&mut a, json!({ "type": "moveEntry", "playlistId": "p", "entryId": entry(2), "toIndex": 1 }));
    run(&mut b, json!({ "type": "moveEntry", "playlistId": "p", "entryId": entry(3), "toIndex": 1 }));
    sync(&mut a, &mut b);
    assert_eq!(a.document(), b.document());
    assert_eq!(entries(&a, "p")[0], "1");

    // Moving the first one between the two that share a key still works.
    run(&mut a, json!({ "type": "moveEntry", "playlistId": "p", "entryId": entry(0), "toIndex": 1 }));
    let order = entries(&a, "p");
    assert_eq!(order.len(), 4);
    assert_eq!(order[1], "1");
    sync(&mut a, &mut b);
    assert_eq!(a.document(), b.document());
}

#[test]
fn seeding_reproduces_the_local_document() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");

    let local = json!({
        "version": 1,
        "userId": "local",
        "playlists": [{
            "id": "p1", "ownerId": "local", "name": "Old", "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-02T00:00:00.000Z",
            "entries": [
                { "entryId": "e1", "trackId": "b", "addedAt": "2026-01-01T00:00:00.000Z" },
                { "entryId": "e2", "trackId": "a", "addedAt": "2026-01-01T00:00:00.000Z" },
                { "entryId": "e3", "trackId": "b", "addedAt": "2026-01-03T00:00:00.000Z" }
            ]
        }],
        "likedTracks": [
            { "trackId": "a", "likedAt": "2026-01-01T00:00:00.000Z" },
            { "trackId": "c", "likedAt": "2026-02-01T00:00:00.000Z" }
        ],
    });

    let mut seed: Seed = serde_json::from_value(local.clone()).unwrap();
    seed.deleted_songs = vec![json!({ "id": "gone", "title": "Gone", "sourceId": "local", "uri": "/x.mp3",
        "deletedAt": "2026-03-01T00:00:00.000Z" })];
    a.seed(seed).unwrap();

    let doc = a.document();
    assert_eq!(doc["playlists"][0]["entries"], local["playlists"][0]["entries"]);
    assert_eq!(doc["playlists"][0]["name"], "Old");
    assert_eq!(doc["playlists"][0]["createdAt"], local["playlists"][0]["createdAt"]);
    assert_eq!(doc["likedTracks"], local["likedTracks"]);
    assert_eq!(a.state().deleted_songs_json()[0]["deletedAt"], "2026-03-01T00:00:00.000Z");

    // The same playlist seeded on a second device stays one playlist.
    let mut b = device(&dir, "bb");
    b.seed(serde_json::from_value(local).unwrap()).unwrap();
    sync(&mut a, &mut b);
    assert_eq!(a.document(), b.document());
    assert_eq!(a.document()["playlists"].as_array().unwrap().len(), 1);
    assert_eq!(entries(&a, "p1").len(), 3);
}

#[test]
fn replaced_ids_and_deleted_songs() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    let mut b = device(&dir, "bb");

    run(&mut a, json!({ "type": "createPlaylist", "name": "P", "id": "p" }));
    run(&mut a, json!({ "type": "addTracks", "playlistId": "p", "trackIds": ["old"] }));
    run(&mut a, json!({ "type": "setLiked", "trackId": "old", "liked": true }));
    let deleted = run(&mut a, json!({ "type": "deleteSongs", "tracks": [{ "id": "old", "title": "Song", "sourceId": "local", "uri": "/s.mp3" }] }));
    assert_eq!(deleted[0]["id"], "old");
    sync(&mut a, &mut b);

    assert_eq!(run(&mut b, json!({ "type": "replaceTrackIds", "changes": { "old": "new" } })), json!(true));
    assert_eq!(run(&mut b, json!({ "type": "replaceTrackIds", "changes": { "unused": "x" } })), json!(false));
    sync(&mut a, &mut b);

    assert_eq!(entries(&a, "p"), ["new"]);
    assert_eq!(a.document()["likedTracks"][0]["trackId"], "new");
    assert_eq!(a.state().deleted_songs_json()[0]["id"], "new");

    run(&mut a, json!({ "type": "restoreSongs", "trackIds": ["new"] }));
    sync(&mut a, &mut b);
    assert!(b.state().deleted_songs.is_empty());
}

#[test]
fn a_cut_short_log_is_repaired() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(&dir, "aa");
    run(&mut a, json!({ "type": "setLiked", "trackId": "t", "liked": true }));
    drop(a);

    let path = dir.path().join("aa").join("logs").join("aa.jsonl");
    let mut text = std::fs::read_to_string(&path).unwrap();
    text.push_str("{\"device\":\"aa\",\"seq\":2,\"ms\":");
    std::fs::write(&path, text).unwrap();

    let mut a = device(&dir, "aa");
    assert_eq!(a.version_vector()["aa"], 1);
    run(&mut a, json!({ "type": "setLiked", "trackId": "u", "liked": true }));
    drop(a);
    let a = device(&dir, "aa");
    assert_eq!(a.document()["likedTracks"].as_array().unwrap().len(), 2);
}

#[test]
fn only_another_device_lets_a_removed_one_back() {
    use crate::ops::OpKind;
    let add = |id: &str| OpKind::AddDevice { device_id: id.into(), name: id.into() };

    let dir = tempfile::tempdir().unwrap();
    let mut desktop = device(&dir, "aa");
    // "bb" in its own log, as a device writes it (id plus a random part).
    let mut phone = device(&dir, "bb01020304");
    phone.record(vec![add("bb")]).unwrap();
    sync(&mut desktop, &mut phone);

    desktop.record(vec![OpKind::RemoveDevice { device_id: "bb".into() }]).unwrap();
    sync(&mut desktop, &mut phone);
    assert!(desktop.state().device_removed("bb"));

    // Renaming itself while away doesn't bring it back…
    phone.record(vec![add("bb")]).unwrap();
    sync(&mut desktop, &mut phone);
    assert!(desktop.state().device_removed("bb"));

    // …pairing it again from another device does.
    desktop.record(vec![add("bb")]).unwrap();
    sync(&mut desktop, &mut phone);
    assert!(!desktop.state().device_removed("bb"));
    assert!(phone.state().devices.contains_key("bb"));
}
