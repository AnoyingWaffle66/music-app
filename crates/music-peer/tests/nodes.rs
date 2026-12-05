//! Two devices in one process, over real TLS on localhost.

use std::sync::{Arc, Mutex};

use music_peer::{Command, Config, Identity, Node, Seed};
use serde_json::{json, Value};

struct Device {
    node: Node,
    events: Arc<Mutex<Vec<String>>>,
    _dir: tempfile::TempDir,
}

fn device(name: &str) -> Device {
    let dir = tempfile::tempdir().unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let node = Node::start(
        Config {
            dir: dir.path().join("peer"),
            identity: Identity::generate().unwrap(),
            device_name: name.into(),
            events: Arc::new(move |name: &str, _payload: Value| seen.lock().unwrap().push(name.to_string())),
            port: Some(0),
            discovery: false,
        },
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    Device { node, events, _dir: dir }
}

fn seed(value: Value) -> Seed {
    serde_json::from_value(value).unwrap()
}

fn command(value: Value) -> Command {
    serde_json::from_value(value).unwrap()
}

fn address(device: &Device) -> String {
    format!("127.0.0.1:{}", device.node.port())
}

fn code(device: &Device) -> String {
    device.node.open_pairing().unwrap().pairing_code.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn pair_and_sync() {
    let desktop = device("Desktop");
    let phone = device("Phone");

    desktop
        .node
        .create_library(seed(json!({ "likedTracks": [{ "trackId": "a", "likedAt": "2026-01-01T00:00:00.000Z" }] })))
        .unwrap();

    // A wrong code fails, and uses up a try.
    let right = code(&desktop);
    let error = phone.node.join(&address(&desktop), "WRONGCDE", seed(json!({}))).await.unwrap_err();
    assert_eq!(error, "Wrong code");
    assert!(!phone.node.enabled());

    phone
        .node
        .join(
            &address(&desktop),
            &right.to_lowercase(),
            seed(json!({ "likedTracks": [{ "trackId": "b", "likedAt": "2026-01-02T00:00:00.000Z" }] })),
        )
        .await
        .unwrap();
    assert!(phone.node.enabled());
    assert!(desktop.node.status().pairing_code.is_none(), "a used code is withdrawn");
    // The address typed to join is kept, for after a restart.
    assert_eq!(phone.node.status().manual_addresses, [address(&desktop)]);

    phone.node.sync_all().await;

    let liked = |device: &Device| -> Vec<String> {
        let mut ids: Vec<String> = device.node.document().unwrap()["likedTracks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|like| like["trackId"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };
    assert_eq!(liked(&desktop), ["a", "b"]);
    assert_eq!(liked(&phone), ["a", "b"]);
    assert!(desktop.events.lock().unwrap().contains(&"peer:changed".to_string()));

    // Both know both devices.
    let names = |device: &Device| -> Vec<String> {
        let mut names: Vec<String> = device.node.status().devices.into_iter().map(|d| d.name).collect();
        names.sort();
        names
    };
    assert_eq!(names(&desktop), ["Desktop", "Phone"]);
    assert_eq!(names(&phone), ["Desktop", "Phone"]);

    // A change on the desktop reaches the phone when the desktop syncs (it
    // learned the phone's address when the phone called).
    desktop.node.run(command(json!({ "type": "createPlaylist", "name": "Road", "id": "road" }))).unwrap();
    desktop.node.sync_all().await;
    assert_eq!(phone.node.document().unwrap()["playlists"][0]["name"], "Road");

    // Removed, the phone can't sync any more, and is told it was removed.
    let phone_id = phone.node.device_id().to_string();
    desktop.node.remove_device(&phone_id).unwrap();
    desktop.node.sync_all().await;
    desktop.node.run(command(json!({ "type": "renamePlaylist", "playlistId": "road", "name": "Later" }))).unwrap();
    phone.node.sync_all().await;
    desktop.node.sync_all().await;
    assert_eq!(phone.node.document().unwrap()["playlists"][0]["name"], "Road");
    assert!(phone.events.lock().unwrap().contains(&"peer:removed".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn strangers_and_used_up_codes() {
    let desktop = device("Desktop");
    let stranger = device("Stranger");
    desktop.node.create_library(seed(json!({}))).unwrap();

    // Not showing a code: joining fails.
    let error = stranger.node.join(&address(&desktop), "AAAABBBB", seed(json!({}))).await.unwrap_err();
    assert!(error.contains("isn't showing a pairing code"), "{error}");

    // Five wrong tries use the code up; then even the right one fails.
    let right = code(&desktop);
    for _ in 0..5 {
        let _ = stranger.node.join(&address(&desktop), "AAAABBBB", seed(json!({}))).await;
    }
    assert!(stranger.node.join(&address(&desktop), &right, seed(json!({}))).await.is_err());
    assert!(desktop.node.status().pairing_code.is_none());

    // A device that isn't in the library can't sync with it.
    stranger.node.create_library(seed(json!({}))).unwrap();
    stranger.node.add_address(&address(&desktop)).unwrap();
    stranger.node.sync_all().await;
    assert_eq!(desktop.node.status().devices.len(), 1);
    assert_eq!(stranger.node.status().devices.len(), 1);
}

/// A short mono 16-bit WAV whose samples depend on `seed` (so ids differ).
fn wav(seed: u8) -> Vec<u8> {
    let samples: Vec<u8> = (0..16_000u32)
        .flat_map(|i| (((i * (seed as u32 + 3)) % 2000) as i16 - 1000).to_le_bytes())
        .collect();
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + samples.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&8000u32.to_le_bytes());
    out.extend_from_slice(&16000u32.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(samples.len() as u32).to_le_bytes());
    out.extend_from_slice(&samples);
    out
}

/// A song file in `folder`, and its `Track` as the apps list it.
fn song(folder: &std::path::Path, relative: &str, seed: u8, title: &str) -> (String, Value) {
    let path = folder.join(relative);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, wav(seed)).unwrap();
    let id = music_core::library::content_track_id(&path).expect("the test file has audio");
    let track = json!({ "id": id, "title": title, "sourceId": "local", "uri": path.to_string_lossy() });
    (id, track)
}

async fn eventually(mut check: impl FnMut() -> bool) -> bool {
    for _ in 0..100 {
        if check() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread")]
async fn songs_move_between_devices() {
    let desktop = device("Desktop");
    let phone = device("Phone");
    desktop.node.create_library(seed(json!({}))).unwrap();
    let code = code(&desktop);
    phone.node.join(&address(&desktop), &code, seed(json!({}))).await.unwrap();

    let desktop_music = tempfile::tempdir().unwrap();
    let phone_music = tempfile::tempdir().unwrap();

    // The phone has two songs; one is on the deleted list, so it stays put.
    let (kept_id, kept) = song(phone_music.path(), "Artist/Album/One.wav", 1, "One");
    let (gone_id, gone) = song(phone_music.path(), "Gone.wav", 2, "Gone");
    phone.node.set_songs(phone_music.path(), vec![kept, gone.clone()]);
    phone
        .node
        .run(command(json!({ "type": "deleteSongs", "tracks": [gone] })))
        .unwrap();

    // The desktop has one of its own.
    let (own_id, own) = song(desktop_music.path(), "Own.wav", 3, "Own");
    desktop.node.set_songs(desktop_music.path(), vec![own]);
    desktop.node.set_pull_folder(Some(desktop_music.path().to_path_buf()));

    phone.node.sync_all().await;
    desktop.node.sync_all().await;

    let arrived = desktop_music.path().join("Artist").join("Album").join("One.wav");
    assert!(eventually(|| arrived.exists()).await, "the phone's song reaches the desktop");
    assert_eq!(music_core::library::content_track_id(&arrived).as_deref(), Some(kept_id.as_str()));
    assert!(!desktop_music.path().join("Gone.wav").exists(), "deleted songs aren't pulled");
    assert!(desktop.events.lock().unwrap().contains(&"peer:files".to_string()));
    let _ = gone_id;

    // The phone lists the desktop's own song, and plays it through its proxy.
    phone.node.sync_all().await;
    let remote = phone.node.remote_songs();
    assert_eq!(remote.len(), 1, "{remote:?}");
    assert_eq!(remote[0]["id"], own_id.as_str());
    assert_eq!(remote[0]["uri"], "Own.wav");

    let proxy = phone.node.song_proxy().unwrap();
    let bytes = reqwest::get(format!("{proxy}/{own_id}.wav")).await.unwrap().bytes().await.unwrap();
    assert_eq!(bytes.as_ref(), wav(3).as_slice());

    // A range, as players ask for.
    let response = reqwest::Client::new()
        .get(format!("{proxy}/{own_id}.wav"))
        .header("Range", "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 206);
    assert_eq!(response.bytes().await.unwrap().as_ref(), b"RIFF");

    // Without the token, nothing.
    let wrong = reqwest::get(format!("http://{}/nottoken/{own_id}.wav", proxy.trim_start_matches("http://").split('/').next().unwrap()))
        .await
        .unwrap();
    assert_eq!(wrong.status(), 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn moving_to_a_server_reaches_the_others() {
    let desktop = device("Desktop");
    let phone = device("Phone");
    desktop.node.create_library(seed(json!({}))).unwrap();
    let code = code(&desktop);
    phone.node.join(&address(&desktop), &code, seed(json!({}))).await.unwrap();
    // The desktop learns where the phone is when the phone first syncs.
    phone.node.sync_all().await;

    desktop.node.record_moved("server-1", "my-server").unwrap();
    desktop.node.sync_all().await;

    let moved = phone.node.status().moved_to_server.expect("the phone heard of the move");
    assert_eq!(moved.host, "my-server");
    assert!(phone.events.lock().unwrap().contains(&"peer:moved".to_string()));

    // The desktop can tell the phone has heard: it synced after the move.
    let phone_row = desktop.node.status().devices.into_iter().find(|d| !d.this_device).unwrap();
    assert!(phone_row.last_sync_at.unwrap() >= desktop.node.status().moved_to_server.unwrap().at);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_stops_syncing_shows_offline_at_once() {
    let desktop = device("Desktop");
    let phone = device("Phone");
    desktop.node.create_library(seed(json!({}))).unwrap();
    let phone_code = code(&desktop);
    phone.node.join(&address(&desktop), &phone_code, seed(json!({}))).await.unwrap();
    phone.node.sync_all().await;

    let phone_online = |desktop: &Device| {
        desktop.node.status().devices.into_iter().find(|d| !d.this_device).is_some_and(|d| d.online)
    };
    assert!(phone_online(&desktop));

    // Stopping says goodbye: the desktop shows it offline without waiting.
    phone.node.leave().unwrap();
    assert!(eventually(|| !phone_online(&desktop)).await, "the desktop heard the goodbye");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_can_leave_be_removed_and_pair_again() {
    let desktop = device("Desktop");
    let phone = device("Phone");
    desktop.node.create_library(seed(json!({}))).unwrap();
    let first = code(&desktop);
    phone.node.join(&address(&desktop), &first, seed(json!({}))).await.unwrap();
    phone.node.run(command(json!({ "type": "createPlaylist", "name": "Before", "id": "before" }))).unwrap();
    phone.node.sync_all().await;
    assert_eq!(desktop.node.document().unwrap()["playlists"][0]["name"], "Before");

    // The phone stops; the desktop removes it from its list.
    phone.node.leave().unwrap();
    let phone_id = phone.node.device_id().to_string();
    desktop.node.remove_device(&phone_id).unwrap();

    // Paired again, it's back on the list…
    let second = code(&desktop);
    phone.node.join(&address(&desktop), &second, seed(json!({}))).await.unwrap();
    phone.node.sync_all().await;
    let listed = desktop.node.status().devices.into_iter().any(|d| d.id == phone_id);
    assert!(listed, "the phone is a member again");

    // …and what it changes now reaches the desktop (its new log isn't
    // mistaken for the old one), and the other way.
    phone.node.run(command(json!({ "type": "createPlaylist", "name": "After", "id": "after" }))).unwrap();
    phone.node.sync_all().await;
    let names = |device: &Device| -> Vec<String> {
        let mut names: Vec<String> = device.node.document().unwrap()["playlists"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap().to_string())
            .collect();
        names.sort();
        names
    };
    assert_eq!(names(&desktop), ["After", "Before"]);
    desktop.node.run(command(json!({ "type": "renamePlaylist", "playlistId": "after", "name": "Later" }))).unwrap();
    desktop.node.sync_all().await;
    assert_eq!(names(&phone), ["Before", "Later"]);
}
