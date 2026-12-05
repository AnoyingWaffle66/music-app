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
            files: None,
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
