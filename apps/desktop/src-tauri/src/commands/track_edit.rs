use music_core::cover::{self, CoverResult, CoverSource};
use tauri::AppHandle;

use super::artwork_cache_dir;

/// Embeds a new front cover in the song at `path`, from a local image or a
/// link. Only JPG and PNG are accepted. The frontend releases the file from
/// the player first if it's the current song.
#[tauri::command]
pub async fn set_track_cover(
    app: AppHandle,
    path: String,
    source: CoverSource,
) -> Result<CoverResult, String> {
    cover::set_cover(path, source, artwork_cache_dir(&app)?).await
}
