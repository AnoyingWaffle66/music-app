//! Tauri commands for Spotify import; the work happens in
//! `music_core::spotify::SpotifyClient`.

use music_core::spotify::{
    SpotifyClient, SpotifyError, SpotifyGrant, SpotifyLibrary, SpotifyStatus, SpotifyTrack, SpotifyUser, TrackSource,
};
use tauri::{AppHandle, Manager, State};

/// The client with its session saved in `<app data>/spotify.json`.
pub fn create_client(app: &AppHandle) -> Result<SpotifyClient, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("spotify.json");

    SpotifyClient::new(path)
}

#[tauri::command]
pub async fn spotify_status(spotify: State<'_, SpotifyClient>) -> Result<SpotifyStatus, SpotifyError> {
    spotify.status().await
}

/// Opens the Spotify login in the browser and waits (up to 5 minutes) for
/// the user to approve. Returns the connected account.
#[tauri::command]
pub async fn spotify_connect(
    client_id: String,
    spotify: State<'_, SpotifyClient>,
) -> Result<SpotifyUser, SpotifyError> {
    spotify
        .connect(client_id, |url| {
            tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
        })
        .await
}

/// Logs in like `spotify_connect` but keeps nothing here: the tokens are
/// handed to the paired server, which runs imports (server mode). Only one
/// client may hold a Spotify login, since its refresh token can change.
#[tauri::command]
pub async fn spotify_authorize(
    client_id: String,
    spotify: State<'_, SpotifyClient>,
) -> Result<SpotifyGrant, SpotifyError> {
    spotify
        .authorize(client_id, |url| {
            tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
        })
        .await
}

#[tauri::command]
pub fn spotify_cancel_connect(spotify: State<'_, SpotifyClient>) {
    spotify.cancel_connect()
}

#[tauri::command]
pub async fn spotify_disconnect(spotify: State<'_, SpotifyClient>) -> Result<(), SpotifyError> {
    spotify.disconnect().await
}

#[tauri::command]
pub async fn spotify_library(spotify: State<'_, SpotifyClient>) -> Result<SpotifyLibrary, SpotifyError> {
    spotify.library().await
}

#[tauri::command]
pub async fn spotify_tracks(
    source: TrackSource,
    spotify: State<'_, SpotifyClient>,
) -> Result<Vec<SpotifyTrack>, SpotifyError> {
    spotify.tracks(source).await
}
