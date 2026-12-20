mod audio;
mod commands;
mod firewall;
mod media_controls;
mod online;
mod peer;
mod server_cache;
mod server_credentials;
mod spotify;
mod ssh;
mod streaming;

use std::sync::Arc;

use audio::effects::EffectsSettings;
use audio::player::{AudioPlayer, PlaybackStatus};
use tauri::{Manager, State};

/// Runs a blocking audio-thread request off both the main thread and the
/// async runtime's worker threads. Sync Tauri commands run on the main thread,
/// so calling the player directly would stall the event loop during fades and
/// file decoding.
async fn with_player<T, F>(
    player: State<'_, AudioPlayer>,
    request: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&AudioPlayer) -> Result<T, String> + Send + 'static,
{
    let player = player.inner().clone();

    tauri::async_runtime::spawn_blocking(move || request(&player))
        .await
        .map_err(|error| format!("Audio task failed: {}", error))?
}

/// Loads a track paused. Returns its duration in seconds, if known. A
/// server song is fetched into the cache first.
#[tauri::command]
async fn load_file(
    path: String,
    player: State<'_, AudioPlayer>,
    cache: State<'_, Arc<server_cache::ServerCache>>,
) -> Result<Option<f64>, String> {
    let path = cache.resolve_playable(&path).await?;
    with_player(player, move |player| player.load(path)).await
}

/// Starts playing a track. Returns its duration in seconds, if known. A
/// server song is fetched into the cache first.
#[tauri::command]
async fn play_file(
    path: String,
    player: State<'_, AudioPlayer>,
    cache: State<'_, Arc<server_cache::ServerCache>>,
) -> Result<Option<f64>, String> {
    let path = cache.resolve_playable(&path).await?;
    with_player(player, move |player| player.play(path)).await
}

#[tauri::command]
async fn pause_file(
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    with_player(player, |player| player.pause()).await
}

#[tauri::command]
async fn set_volume(
    volume: f32,
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    with_player(player, move |player| player.set_volume(volume)).await
}

/// Settings > Equalizer. Applies to the song playing right away.
#[tauri::command]
fn set_audio_effects(settings: EffectsSettings, player: State<'_, AudioPlayer>) {
    player.set_effects(settings);
}

/// Measures how loud upcoming songs are ahead of time (for volume
/// normalization). Songs not on this device yet are measured when they play.
#[tauri::command]
fn analyze_loudness(
    uris: Vec<String>,
    player: State<'_, AudioPlayer>,
    cache: State<'_, Arc<server_cache::ServerCache>>,
) {
    let paths = uris.iter().filter_map(|uri| cache.local_path(uri)).collect();
    player.analyze_loudness(paths);
}

/// Measures the whole library in the background (for volume normalization),
/// replacing the list sent last time. Server songs are measured once they're
/// on this device.
#[tauri::command]
async fn analyze_library(
    uris: Vec<String>,
    player: State<'_, AudioPlayer>,
    cache: State<'_, Arc<server_cache::ServerCache>>,
) -> Result<(), String> {
    let player = player.inner().clone();
    let cache = Arc::clone(cache.inner());
    // Thousands of files to look up: kept off the main thread.
    tauri::async_runtime::spawn_blocking(move || {
        let paths = uris.iter().filter_map(|uri| cache.local_path(uri)).collect();
        player.analyze_library(paths);
    })
    .await
    .map_err(|error| error.to_string())
}

/// How many library songs are left to measure.
#[tauri::command]
fn loudness_backlog(player: State<'_, AudioPlayer>) -> usize {
    player.loudness_backlog()
}

#[tauri::command]
async fn resume_file(
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    with_player(player, |player| player.resume()).await
}

#[tauri::command]
async fn seek_file(
    location: f64,
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    with_player(player, move |player| player.seek(location)).await
}

/// Stops playback and closes the current file, so it can be replaced.
#[tauri::command]
async fn release_file(
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    with_player(player, |player| player.release()).await
}

/// Current position and whether the track has finished, in one round-trip.
#[tauri::command]
async fn get_playback_status(
    player: State<'_, AudioPlayer>,
) -> Result<PlaybackStatus, String> {
    with_player(player, |player| player.status()).await
}

/// The latest audio samples for the visualizer, as raw little-endian `f32`s
/// (sample rate first). Binary so it stays cheap at 60 requests a second.
/// Async so it runs on the runtime's workers instead of the main thread; it
/// only copies the tap under a briefly held lock, so it needs no blocking task.
#[tauri::command]
async fn get_visualizer_samples(
    player: State<'_, AudioPlayer>,
) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(player.visualizer_frame()))
}

/// The app replaces the WebView's right-click menu (which has "Inspect
/// Element"), so dev builds point at the keyboard shortcut instead.
#[cfg(debug_assertions)]
fn print_devtools_hint() {
    let shortcut = if cfg!(target_os = "macos") {
        "Cmd+Option+I"
    } else {
        "Ctrl+Shift+I"
    };

    println!("\n  DevTools: press {} in the app window to open the inspector.\n", shortcut);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(debug_assertions)]
    print_devtools_hint();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            app.manage(Arc::new(online::create_service(app.handle())?));
            app.manage(spotify::create_client(app.handle())?);
            app.manage(Arc::new(server_cache::ServerCache::new(app.handle())?));
            app.manage(Arc::new(ssh::SshState::default()));
            app.manage(peer::PeerState::default());
            let loudness_file = app.path().app_data_dir().ok().map(|dir| dir.join("loudness.json"));
            app.manage(AudioPlayer::new(loudness_file).expect("Failed to initialize audio output"));
            media_controls::init(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::music::scan_music_folder,
            commands::music::get_track_artwork,
            commands::track_edit::set_track_cover,
            commands::track_delete::delete_track,
            commands::user_data::read_user_library,
            commands::user_data::write_user_library,
            online::online_search,
            online::track_lyrics,
            online::downloader_status,
            online::prepare_downloader,
            online::start_download,
            online::cancel_download,
            online::set_downloads_paused,
            online::online_match,
            online::online_preview_url,
            online::redownload_prepare,
            online::redownload_commit,
            commands::music::legacy_track_ids,
            online::cancel_redownload,
            spotify::spotify_status,
            spotify::spotify_connect,
            spotify::spotify_authorize,
            spotify::spotify_cancel_connect,
            spotify::spotify_disconnect,
            spotify::spotify_library,
            spotify::spotify_tracks,
            server_credentials::server_token_get,
            server_credentials::server_token_set,
            server_credentials::server_token_delete,
            server_credentials::default_device_name,
            server_cache::server_set_active,
            server_cache::server_cache_configure,
            server_cache::server_prefetch,
            server_cache::server_song_quality,
            server_cache::server_set_local_files,
            server_cache::server_pin_sync,
            server_cache::server_offline_ids,
            server_cache::server_cache_clear_all,
            server_cache::server_copy_back,
            commands::music::default_music_folder,
            server_cache::server_cache_usage,
            server_cache::server_cache_clear,
            server_cache::server_library_save,
            server_cache::server_library_load,
            server_cache::server_upload,
            server_cache::server_upload_cancel,
            server_cache::server_artwork_forget,
            server_cache::server_set_cover,
            ssh::commands::ssh_connect,
            ssh::commands::ssh_connected,
            ssh::commands::ssh_disconnect,
            ssh::commands::ssh_remove,
            ssh::commands::ssh_forget,
            ssh::commands::ssh_can_install,
            ssh::commands::ssh_set_library_dir,
            ssh::commands::ssh_restart_server,
            peer::peer_start,
            firewall::peer_firewall_status,
            firewall::peer_firewall_allow,
            peer::peer_status,
            peer::peer_create,
            peer::peer_open_pairing,
            peer::peer_close_pairing,
            peer::peer_pairable,
            peer::peer_join,
            peer::peer_run,
            peer::peer_document,
            peer::peer_sync_now,
            peer::peer_add_address,
            peer::peer_remove_address,
            peer::peer_remove_device,
            peer::peer_rename,
            peer::peer_leave,
            peer::peer_record_moved,
            peer::peer_set_songs,
            peer::peer_set_pull_folder,
            peer::peer_tracks,
            load_file,
            play_file,
            pause_file,
            set_volume,
            set_audio_effects,
            analyze_loudness,
            analyze_library,
            loudness_backlog,
            resume_file,
            seek_file,
            get_playback_status,
            release_file,
            get_visualizer_samples,
            media_controls::media_set_metadata,
            media_controls::media_set_playback
        ])
        .run(tauri::generate_context!())
        .expect("Error while running Tauri application");
}
