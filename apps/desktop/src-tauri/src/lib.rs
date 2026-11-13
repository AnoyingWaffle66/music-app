
mod audio;

use audio::player::AudioPlayer;
use tauri::State;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(
            AudioPlayer::new()
                .expect("Failed to initialize audio output")
        )
        .invoke_handler(tauri::generate_handler![
            play_file,
            pause_file
        ])
        .run(tauri::generate_context!())
        .expect("Error while running Tauri application");
}
