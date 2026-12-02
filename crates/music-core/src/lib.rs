//! The music app's core: everything about songs that isn't playback or UI.
//!
//! The desktop app wraps this in Tauri commands for local mode; the
//! self-hosted server will run the same code behind its HTTP API.

pub mod cover;
pub mod delete;
pub mod library;
pub mod online;
pub mod spotify;
pub mod storage;
pub mod track;
pub mod user_data;
