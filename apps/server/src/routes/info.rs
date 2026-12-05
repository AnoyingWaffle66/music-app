use std::{path::PathBuf, sync::Arc};

use axum::{extract::State, Json};
use serde::Serialize;

use crate::{auth::CurrentDevice, error::ApiResult, now_ms, AppState};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    /// Always "music-server", so a client knows it reached the right thing.
    service: &'static str,
    version: &'static str,
    server_id: String,
    name: String,
}

/// Public: lets a device check an address before pairing.
pub async fn health(State(state): State<Arc<AppState>>) -> Json<Health> {
    Json(Health {
        service: "music-server",
        version: env!("CARGO_PKG_VERSION"),
        server_id: state.server_id.clone(),
        name: state.config.name.clone(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootSettings {
    listen: String,
    data_dir: PathBuf,
    database_path: PathBuf,
    config_path: Option<PathBuf>,
    behind_proxy: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    server_id: String,
    name: String,
    version: &'static str,
    /// Unix ms.
    started_at: i64,
    uptime_seconds: u64,
    library_path: Option<String>,
    /// Free space where songs are stored: the library, else the data dir.
    free_space_bytes: Option<u64>,
    /// Songs in the library; None while no library folder is set.
    track_count: Option<u64>,
    /// Where deleted songs go when no trash folder is set.
    default_trash_path: PathBuf,
    /// Settings from server.toml / environment, shown read-only.
    boot: BootSettings,
    /// Whether the server can send smaller copies of songs (ffmpeg is installed).
    can_convert_songs: bool,
}

pub async fn info(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> ApiResult<Json<Info>> {
    let config = &state.config;
    let space_at = config.library_dir.clone();

    let free_space_bytes = tokio::task::spawn_blocking(move || fs4::available_space(space_at).ok())
        .await
        .ok()
        .flatten();

    Ok(Json(Info {
        server_id: state.server_id.clone(),
        name: config.name.clone(),
        version: env!("CARGO_PKG_VERSION"),
        started_at: state.started_at,
        uptime_seconds: ((now_ms() - state.started_at).max(0) / 1000) as u64,
        library_path: state.library.root().map(|root| root.to_string_lossy().into_owned()),
        free_space_bytes,
        track_count: settings_library_count(&state),
        default_trash_path: config.trash_dir(),
        boot: BootSettings {
            listen: config.listen.to_string(),
            data_dir: config.data_dir.clone(),
            database_path: config.database_path(),
            config_path: config.config_path.clone(),
            behind_proxy: config.behind_proxy,
        },
        can_convert_songs: crate::media::Transcoder::available(),
    }))
}

fn settings_library_count(state: &AppState) -> Option<u64> {
    state.library.root().map(|_| state.library.status().track_count as u64)
}

/// A device is about to remove this server's data: tell the others, so
/// they forget the server instead of waiting for it to come back.
pub async fn retire(CurrentDevice(me): CurrentDevice, State(state): State<Arc<AppState>>) -> axum::http::StatusCode {
    state.events.publish("serverRemoved", serde_json::json!({ "by": me.id }));
    axum::http::StatusCode::NO_CONTENT
}
