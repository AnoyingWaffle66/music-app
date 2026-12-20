//! The music app's core: everything about songs that isn't playback or UI.
//!
//! The desktop app wraps this in Tauri commands for local mode, the phone
//! calls it over JNI (crates/music-mobile), and the self-hosted server runs
//! the same code behind its HTTP API.

pub mod cover;
#[cfg(feature = "recycle-bin")]
pub mod delete;
pub mod http;
pub mod library;
pub mod lyrics;
pub mod online;
pub mod spotify;
pub mod storage;
pub mod track;
pub mod user_data;
