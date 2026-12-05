//! Peer sync on the desktop: syncing playlists, likes, deleted songs and
//! songs with this person's other devices on the same network, with no
//! server (crates/music-peer).
//!
//! The node starts when the app asks for it (Settings, or at launch when
//! peer sync is on) and lives until the app quits. This device's key is in
//! the OS credential store, like the server token.

use std::{path::PathBuf, sync::Mutex};

use keyring::Entry;
use music_peer::{Command, Config, Identity, Node, Seed, Status};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

const SERVICE: &str = "com.selfhosted.musicplayer.peer";

#[derive(Default)]
pub struct PeerState {
    node: Mutex<Option<Node>>,
}

/// A second copy of the app on the same computer (for trying peer sync
/// out) sets `MUSIC_PEER_PROFILE` to keep its own key and logs.
fn profile() -> String {
    std::env::var("MUSIC_PEER_PROFILE")
        .ok()
        .filter(|profile| !profile.is_empty() && profile.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(|profile| format!("identity-{profile}"))
        .unwrap_or_else(|| "identity".to_string())
}

fn peer_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to locate application data: {error}"))?;
    Ok(match std::env::var("MUSIC_PEER_PROFILE").ok().filter(|p| !p.is_empty()) {
        Some(profile) => data.join(format!("peer-{profile}")),
        None => data.join("peer"),
    })
}

/// This device's key and certificate, made the first time.
fn identity() -> Result<Identity, String> {
    let entry = Entry::new(SERVICE, &profile()).map_err(|error| format!("Credential store unavailable: {error}"))?;

    match entry.get_password() {
        Ok(saved) => serde_json::from_str(&saved).map_err(|_| "This device's sync key is damaged".to_string()),
        Err(keyring::Error::NoEntry) => {
            let identity = Identity::generate()?;
            let text = serde_json::to_string(&identity).map_err(|error| error.to_string())?;
            entry
                .set_password(&text)
                .map_err(|error| format!("Couldn't save this device's sync key: {error}"))?;
            Ok(identity)
        }
        Err(error) => Err(format!("Couldn't read this device's sync key: {error}")),
    }
}

pub fn node(app: &AppHandle) -> Result<Node, String> {
    let state = app.state::<PeerState>();
    let node = state.node.lock().map_err(|_| "Peer sync failed")?;
    node.clone().ok_or_else(|| "Peer sync hasn't started".to_string())
}

/// Starts this device's node (once), named `device_name`.
#[tauri::command]
pub async fn peer_start(app: AppHandle, state: State<'_, PeerState>, device_name: String) -> Result<Status, String> {
    if let Some(node) = state.node.lock().map_err(|_| "Peer sync failed")?.clone() {
        return Ok(node.status());
    }

    let identity = tauri::async_runtime::spawn_blocking(identity)
        .await
        .map_err(|error| error.to_string())??;
    let dir = peer_dir(&app)?;
    let events = app.clone();

    let runtime = tokio::runtime::Handle::current();
    let node = Node::start(
        Config {
            dir,
            identity,
            device_name: device_name.trim().chars().take(64).collect(),
            events: std::sync::Arc::new(move |name: &str, payload: Value| {
                let _ = events.emit(name, payload);
            }),

            port: None,
            discovery: true,
        },
        runtime,
    )?;

    let mut slot = state.node.lock().map_err(|_| "Peer sync failed")?;
    let node = slot.get_or_insert(node).clone();
    Ok(node.status())
}

#[tauri::command]
pub fn peer_status(app: AppHandle) -> Result<Status, String> {
    Ok(node(&app)?.status())
}

/// Starts a library of this device's own (its playlists, likes and deleted
/// songs as `seed`), for other devices to join.
#[tauri::command]
pub fn peer_create(app: AppHandle, seed: Seed) -> Result<Status, String> {
    let node = node(&app)?;
    node.create_library(seed)?;
    Ok(node.status())
}

#[tauri::command]
pub fn peer_open_pairing(app: AppHandle) -> Result<Status, String> {
    node(&app)?.open_pairing()
}

#[tauri::command]
pub fn peer_close_pairing(app: AppHandle) -> Result<(), String> {
    node(&app)?.close_pairing();
    Ok(())
}

#[tauri::command]
pub fn peer_pairable(app: AppHandle) -> Result<Vec<music_peer::node::Pairable>, String> {
    Ok(node(&app)?.pairable())
}

#[tauri::command]
pub async fn peer_join(app: AppHandle, address: String, code: String, seed: Seed) -> Result<Status, String> {
    let node = node(&app)?;
    node.join(&address, &code, seed).await?;
    Ok(node.status())
}

#[tauri::command]
pub async fn peer_run(app: AppHandle, command: Command) -> Result<Value, String> {
    let node = node(&app)?;
    tauri::async_runtime::spawn_blocking(move || node.run(command))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn peer_document(app: AppHandle) -> Result<Value, String> {
    node(&app)?.document()
}

#[tauri::command]
pub fn peer_sync_now(app: AppHandle) -> Result<(), String> {
    node(&app)?.sync_now();
    Ok(())
}

#[tauri::command]
pub fn peer_add_address(app: AppHandle, address: String) -> Result<Status, String> {
    let node = node(&app)?;
    node.add_address(&address)?;
    Ok(node.status())
}

#[tauri::command]
pub fn peer_remove_address(app: AppHandle, address: String) -> Result<Status, String> {
    let node = node(&app)?;
    node.remove_address(&address)?;
    Ok(node.status())
}

#[tauri::command]
pub fn peer_remove_device(app: AppHandle, device_id: String) -> Result<Status, String> {
    let node = node(&app)?;
    node.remove_device(&device_id)?;
    Ok(node.status())
}

#[tauri::command]
pub fn peer_rename(app: AppHandle, name: String) -> Result<Status, String> {
    let node = node(&app)?;
    node.rename(&name)?;
    Ok(node.status())
}

/// This device's songs after a scan (`Track`s whose `uri` is the path),
/// found in `root`, the music folder.
#[tauri::command]
pub fn peer_set_songs(app: AppHandle, root: String, tracks: Vec<Value>) -> Result<(), String> {
    node(&app)?.set_songs(std::path::Path::new(&root), tracks);
    Ok(())
}

/// The computer keeps every song of the library: those it lacks are pulled
/// into `folder` (the music folder), or none with `None`.
#[tauri::command]
pub fn peer_set_pull_folder(app: AppHandle, folder: Option<String>) -> Result<(), String> {
    node(&app)?.set_pull_folder(folder.map(PathBuf::from));
    Ok(())
}

/// The songs that just arrived, as the library lists them.
#[tauri::command]
pub async fn peer_tracks(paths: Vec<String>) -> Result<Vec<music_core::track::Track>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .iter()
            .filter_map(|path| music_core::library::create_track(std::path::Path::new(path)))
            .collect()
    })
    .await
    .map_err(|error| error.to_string())
}

/// Stops syncing; the app saves the library as this device's own first.
#[tauri::command]
pub fn peer_leave(app: AppHandle) -> Result<Status, String> {
    let node = node(&app)?;
    node.leave()?;
    Ok(node.status())
}

#[tauri::command]
pub async fn peer_record_moved(app: AppHandle, server_id: String, host: String) -> Result<(), String> {
    let node = node(&app)?;
    node.record_moved(&server_id, &host)?;
    node.sync_all().await;
    Ok(())
}
