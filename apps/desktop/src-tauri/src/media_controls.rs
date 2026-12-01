//! Registers the player with the OS media session: Windows SMTC, macOS Now
//! Playing, Linux MPRIS. The OS routes hardware media keys (play/pause, next,
//! previous) to the active session, so they work while the app is in the
//! background, and its media overlay shows the current track.
//!
//! Button presses are forwarded to the frontend as `media-control` events;
//! the frontend owns playback and pushes metadata/state back via the
//! commands below.

use std::cell::RefCell;
use std::time::Duration;

use serde::Serialize;
use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition,
    PlatformConfig,
};
use tauri::{AppHandle, Emitter, Runtime};

thread_local! {
    // `MediaControls` isn't `Send` on every platform and macOS requires it to
    // be used from the main thread, so it lives there and commands hop over.
    static CONTROLS: RefCell<Option<MediaControls>> = const { RefCell::new(None) };
}

#[derive(Clone, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum MediaControlPayload {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
    Stop,
    /// The OS seek bar was moved.
    Seek { position: f64 },
}

fn to_payload(event: MediaControlEvent) -> Option<MediaControlPayload> {
    Some(match event {
        MediaControlEvent::Play => MediaControlPayload::Play,
        MediaControlEvent::Pause => MediaControlPayload::Pause,
        MediaControlEvent::Toggle => MediaControlPayload::Toggle,
        MediaControlEvent::Next => MediaControlPayload::Next,
        MediaControlEvent::Previous => MediaControlPayload::Previous,
        MediaControlEvent::Stop => MediaControlPayload::Stop,
        MediaControlEvent::SetPosition(MediaPosition(position)) => MediaControlPayload::Seek {
            position: position.as_secs_f64(),
        },
        _ => return None,
    })
}

fn create<R: Runtime>(app: &AppHandle<R>) -> Result<MediaControls, String> {
    #[cfg(windows)]
    let hwnd = {
        use tauri::Manager;

        let window = app
            .get_webview_window("main")
            .ok_or("Main window not found")?;
        let hwnd = window.hwnd().map_err(|error| error.to_string())?;

        Some(hwnd.0 as *mut std::ffi::c_void)
    };
    #[cfg(not(windows))]
    let hwnd = None;

    let config = PlatformConfig {
        dbus_name: "com.selfhosted.musicplayer",
        display_name: "Music Player",
        hwnd,
    };

    let mut controls = MediaControls::new(config).map_err(|error| format!("{:?}", error))?;
    let handle = app.clone();

    controls
        .attach(move |event| {
            if let Some(payload) = to_payload(event) {
                let _ = handle.emit("media-control", payload);
            }
        })
        .map_err(|error| format!("{:?}", error))?;

    Ok(controls)
}

/// Call from `setup` (main thread). Failure (e.g. no D-Bus session on Linux)
/// only disables OS media controls.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    match create(app) {
        Ok(controls) => CONTROLS.with(|cell| *cell.borrow_mut() = Some(controls)),
        Err(error) => eprintln!("OS media controls unavailable: {}", error),
    }
}

fn with_controls<R: Runtime, F>(app: &AppHandle<R>, update: F) -> Result<(), String>
where
    F: FnOnce(&mut MediaControls) -> Result<(), souvlaki::Error> + Send + 'static,
{
    app.run_on_main_thread(move || {
        CONTROLS.with(|cell| {
            if let Some(controls) = cell.borrow_mut().as_mut() {
                if let Err(error) = update(controls) {
                    eprintln!("Failed to update OS media controls: {:?}", error);
                }
            }
        });
    })
    .map_err(|error| error.to_string())
}

fn to_duration(seconds: Option<f64>) -> Option<Duration> {
    seconds
        .filter(|s| s.is_finite() && *s >= 0.0)
        .map(Duration::from_secs_f64)
}

/// `cover_path` is a local file (the artwork cache).
#[tauri::command]
pub fn media_set_metadata<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    cover_path: Option<String>,
    duration_secs: Option<f64>,
) -> Result<(), String> {
    with_controls(&app, move |controls| {
        let cover_url = cover_path.map(|path| format!("file://{}", path));

        controls.set_metadata(MediaMetadata {
            title: Some(&title),
            artist: artist.as_deref(),
            album: album.as_deref(),
            cover_url: cover_url.as_deref(),
            duration: to_duration(duration_secs).filter(|d| !d.is_zero()),
        })
    })
}

/// `state` is "playing", "paused" or "stopped".
#[tauri::command]
pub fn media_set_playback<R: Runtime>(
    app: AppHandle<R>,
    state: String,
    position_secs: Option<f64>,
) -> Result<(), String> {
    let progress = to_duration(position_secs).map(MediaPosition);
    let playback = match state.as_str() {
        "playing" => MediaPlayback::Playing { progress },
        "paused" => MediaPlayback::Paused { progress },
        _ => MediaPlayback::Stopped,
    };

    with_controls(&app, move |controls| controls.set_playback(playback))
}
