
mod audio;
mod commands;
mod models;

use audio::player::AudioPlayer;
use tauri::State;

#[tauri::command]
fn load_file(
    path: String,
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.load(path)
}

#[tauri::command]
fn play_file(
    path: String,
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.play(path)
}

#[tauri::command]
fn pause_file(
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.pause()
}

#[tauri::command]
fn set_volume(
    volume: f32,
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.set_volume(volume)
}

#[tauri::command]
fn resume_file(
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.resume()
}

#[tauri::command]
fn seek_file(
    location: f64,
    player: State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.seek(location)
}

#[tauri::command]
fn get_position(
    player: State<'_, AudioPlayer>,
) -> Result<f64, String> {
    player.get_position()
}
#[tauri::command]
fn get_duration(
    player: State<'_, AudioPlayer>,
) -> Result<f64, String> {
    player.get_duration()
}

#[tauri::command]
fn is_end(
    player: State<'_, AudioPlayer>,
) -> Result<bool, String> {
    player.is_end()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(
            AudioPlayer::new()
                .expect("Failed to initialize audio output")
        )
        .invoke_handler(tauri::generate_handler![
            commands::music::scan_music_folder,
            load_file,
            play_file,
            pause_file,
            set_volume,
            resume_file,
            seek_file,
            get_position,
            get_duration,
            is_end
        ])
        .run(tauri::generate_context!())
        .expect("Error while running Tauri application");
}
