//! Live updates for paired devices, over a WebSocket at `/api/events`.
//!
//! Browsers can't send headers when opening a WebSocket, and a token in the
//! URL would end up in proxy logs, so a device authenticates with its first
//! message, `{"token": "..."}`. After `{"type": "ready"}`, every event is
//! `{"type": "...", "payload": ...}`:
//!
//! - `download`, `redownload`: progress, as the desktop's own events.
//! - `downloadsPaused`: `{ paused }`, downloads were paused or resumed.
//! - `redownloadDone`: `{ oldId, track }` once a song's audio was replaced.
//! - `library`: the library changed (scan, upload, download, delete…).
//! - `cover`: `{ trackId }`, a song's cover changed.
//! - `collections`: `{ by }`, playlists or likes changed by device `by`.
//! - `deletedSongs`: the deleted-songs list changed.
//! - `playback`: `{ deviceId, deviceName, state, updatedAt }`, what a device plays.
//! - `presence`: `{ deviceId, online }`, a device connected or left.
//! - `command`: `{ target, from, command }`, for device `target` to carry out.
//! - `history`: `{ trackId }`, a song was listened to.
//! - `resync`: this device fell behind and missed events; reload everything.

use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::{auth, now_ms, AppState};

/// Events kept for slow devices before they're told to resync.
const BACKLOG: usize = 256;
const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// Connections allowed to wait for their sign-in message at once; more are
/// refused, so nobody can tie the server up with idle sockets.
pub const MAX_PENDING_SOCKETS: usize = 32;
/// Devices only send their sign-in message (and closes), all tiny.
const MAX_INCOMING_MESSAGE_BYTES: usize = 16 * 1024;
/// Keeps proxies and NAT from dropping a quiet connection.
const PING_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct Events(broadcast::Sender<String>);

impl Events {
    pub fn new() -> Self {
        Self(broadcast::channel(BACKLOG).0)
    }

    pub fn publish(&self, kind: &str, payload: Value) {
        let message = json!({ "type": kind, "payload": payload }).to_string();
        // No subscribers is fine.
        let _ = self.0.send(message);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.0.subscribe()
    }
}

#[derive(Deserialize)]
struct Hello {
    token: String,
}

/// Counts a connection as waiting to sign in, until dropped.
struct Pending(Arc<AppState>);

impl Pending {
    fn start(state: &Arc<AppState>) -> Option<Self> {
        let pending = &state.pending_sockets;
        let mut current = pending.load(Ordering::Relaxed);

        loop {
            if current >= MAX_PENDING_SOCKETS {
                return None;
            }
            match pending.compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Relaxed) {
                Ok(_) => return Some(Self(state.clone())),
                Err(actual) => current = actual,
            }
        }
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.0.pending_sockets.fetch_sub(1, Ordering::AcqRel);
    }
}

pub async fn connect(State(state): State<Arc<AppState>>, upgrade: WebSocketUpgrade) -> Response {
    let Some(pending) = Pending::start(&state) else {
        return (StatusCode::SERVICE_UNAVAILABLE, "Too many connections are signing in; try again shortly.").into_response();
    };

    upgrade
        .max_message_size(MAX_INCOMING_MESSAGE_BYTES)
        .max_frame_size(MAX_INCOMING_MESSAGE_BYTES)
        .on_upgrade(move |socket| serve(socket, state, pending))
}

async fn authenticate(socket: &mut WebSocket, state: &AppState) -> Option<String> {
    let first = tokio::time::timeout(AUTH_TIMEOUT, socket.recv()).await.ok()??.ok()?;
    let Message::Text(text) = first else { return None };
    let hello: Hello = serde_json::from_str(&text).ok()?;

    state
        .db
        .device_by_token(&auth::hash_secret(&hello.token), now_ms())
        .ok()
        .flatten()
        .map(|device| device.id)
}

async fn serve(mut socket: WebSocket, state: Arc<AppState>, pending: Pending) {
    let Some(device_id) = authenticate(&mut socket, &state).await else {
        let refusal = json!({ "type": "unauthorized" }).to_string();
        let _ = socket.send(Message::Text(refusal.into())).await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    };
    drop(pending);

    // Subscribe before answering, so nothing between "ready" and the loop is lost.
    let mut events = state.events.subscribe();

    let ready = json!({ "type": "ready", "payload": { "deviceId": device_id } }).to_string();
    if socket.send(Message::Text(ready.into())).await.is_err() {
        return;
    }

    if state.presence.connect(&device_id) {
        crate::playback::publish_presence(&state, &device_id, true);
    }

    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.tick().await;

    loop {
        tokio::select! {
            event = events.recv() => {
                let text = match event {
                    Ok(text) => text,
                    Err(broadcast::error::RecvError::Lagged(_)) => json!({ "type": "resync" }).to_string(),
                    Err(broadcast::error::RecvError::Closed) => break,
                };

                if socket.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => match incoming {
                // Devices only listen; anything but a close is ignored.
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
            _ = ping.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }

                // A revoked device stops getting events.
                if !matches!(state.db.devices().map(|all| all.iter().any(|d| d.id == device_id)), Ok(true)) {
                    let _ = socket.send(Message::Text(json!({ "type": "unauthorized" }).to_string().into())).await;
                    break;
                }
            }
        }
    }

    let _ = socket.send(Message::Close(None)).await;

    if state.presence.disconnect(&device_id) {
        crate::playback::publish_presence(&state, &device_id, false);
    }
}
