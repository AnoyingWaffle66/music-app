//! Now playing on every device, remote control, and listening history.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::Value;

use crate::{
    auth::CurrentDevice,
    error::ApiResult,
    playback::{self, Command, DevicePlayback, Play},
    AppState,
};

type AppStateRef = State<Arc<AppState>>;

/// What this device is playing now (shared with the others).
pub async fn report(CurrentDevice(me): CurrentDevice, State(state): AppStateRef, Json(body): Json<Value>) -> ApiResult<StatusCode> {
    playback::report(&state, &me.id, &me.name, body)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn devices(CurrentDevice(me): CurrentDevice, State(state): AppStateRef) -> ApiResult<Json<Vec<DevicePlayback>>> {
    Ok(Json(playback::devices(&state, &me.id)?))
}

/// Asks another (online) device to play, pause, skip or seek.
pub async fn command(
    CurrentDevice(me): CurrentDevice,
    State(state): AppStateRef,
    Path(target): Path<String>,
    Json(command): Json<Command>,
) -> ApiResult<StatusCode> {
    playback::send(&state, &me.id, &target, command)?;
    Ok(StatusCode::ACCEPTED)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPlay {
    track_id: String,
}

/// A song was listened to (the device decides what counts).
pub async fn record(CurrentDevice(me): CurrentDevice, State(state): AppStateRef, Json(body): Json<NewPlay>) -> ApiResult<StatusCode> {
    playback::record_play(&state, &me.id, &body.track_id)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    limit: Option<i64>,
}

pub async fn history(_d: CurrentDevice, State(state): AppStateRef, Query(query): Query<HistoryQuery>) -> ApiResult<Json<Vec<Play>>> {
    Ok(Json(playback::history(&state, query.limit.unwrap_or(100))?))
}
