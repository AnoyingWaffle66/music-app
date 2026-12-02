//! Browsing the server's folders, so a device can pick the library or
//! trash folder on a disk it can't see. Lists folder names only.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    extract::{Query, State},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    auth::CurrentDevice,
    error::{ApiError, ApiResult},
    AppState,
};

#[derive(Deserialize)]
pub struct DirsQuery {
    /// The folder to list; absent lists the roots (drives on Windows).
    path: Option<String>,
}

#[derive(Serialize)]
pub struct DirEntry {
    name: String,
    path: String,
}

#[derive(Serialize)]
pub struct DirListing {
    /// None for the list of roots.
    path: Option<String>,
    /// None at a root; going up from a root lists the roots.
    parent: Option<String>,
    entries: Vec<DirEntry>,
}

pub async fn list_dirs(
    _device: CurrentDevice,
    State(_state): State<Arc<AppState>>,
    Query(query): Query<DirsQuery>,
) -> ApiResult<Json<DirListing>> {
    let listing = tokio::task::spawn_blocking(move || match query.path.filter(|p| !p.trim().is_empty()) {
        None => Ok(roots()),
        Some(path) => list(Path::new(path.trim())),
    })
    .await
    .map_err(|error| ApiError::Internal(error.to_string()))??;

    Ok(Json(listing))
}

fn entry(path: PathBuf) -> DirEntry {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());

    DirEntry { name, path: path.to_string_lossy().into_owned() }
}

fn roots() -> DirListing {
    let entries = if cfg!(windows) {
        (b'A'..=b'Z')
            .map(|letter| PathBuf::from(format!("{}:\\", letter as char)))
            .filter(|drive| drive.is_dir())
            .map(entry)
            .collect()
    } else {
        vec![entry(PathBuf::from("/"))]
    };

    DirListing { path: None, parent: None, entries }
}

/// Hidden and system folders nobody keeps music in.
fn is_hidden(name: &str) -> bool {
    name.starts_with('.') || name.starts_with('$') || name == "System Volume Information"
}

fn list(path: &Path) -> ApiResult<DirListing> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(ApiError::NotFound("That folder doesn't exist on the server.".into()));
    }

    let read = std::fs::read_dir(path)
        .map_err(|error| ApiError::invalid("path", format!("The server can't open that folder: {}", error)))?;

    let mut entries: Vec<DirEntry> = read
        .flatten()
        .filter(|item| item.path().is_dir())
        .filter(|item| !is_hidden(&item.file_name().to_string_lossy()))
        .map(|item| entry(item.path()))
        .collect();

    entries.sort_by_key(|entry| entry.name.to_lowercase());

    Ok(DirListing {
        path: Some(path.to_string_lossy().into_owned()),
        parent: path.parent().map(|parent| parent.to_string_lossy().into_owned()),
        entries,
    })
}
