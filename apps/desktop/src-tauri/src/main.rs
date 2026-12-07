// Release builds start as a GUI program, so Windows doesn't open a console
// window beside the app. Debug builds keep the console for logs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    music_player::run();
}
