mod audio;

use audio::player::AudioPlayer;
use std::sync::Mutex;

#[tauri::command]
fn pause_track(
    player: tauri::State<'_, Mutex<AudioPlayer>>,
) -> Result<(), String> {
    let player = player.lock()
        .map_err(|e| e.to_string())?;

    player.pause();

    Ok(())
}

#[tauri::command]
fn play_track(
    path: String,
    player: tauri::State<'_, std::sync::Mutex<AudioPlayer>>,
) -> Result <(), String> {
    player.lock()
        .map_err(|e| e.to_string())?
        .play(path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Mutex::new(
            AudioPlayer::new().expect("Failed to initialize audio player")
        ))
        .invoke_handler(tauri::generate_handler![
            pause_track
        ])
        .run(tauri::generate_context!())
        .expect("Error while running Tauri application");
}