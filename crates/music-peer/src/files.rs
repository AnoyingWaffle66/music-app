//! Songs between devices.
//!
//! Each device tells its node which songs it has (after every scan), and
//! serves them to the other devices of the library. After each sync a
//! device asks the ones it reached what they have:
//!
//! - a device that keeps everything (the computer) pulls every song it
//!   lacks into its music folder, checking each file's audio against its
//!   id before keeping it;
//! - a device that keeps only some (the phone) lists the others' songs and
//!   fetches the ones it wants through a proxy on `127.0.0.1`, which calls
//!   the device that has them over mutual TLS (the phone's player can't).
//!
//! Songs on the deleted list are never pulled.

use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use axum::{
    body::Body,
    extract::{Path as UrlPath, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::node::{base_url, json_or_error, require_member, ApiError, Caller, Inner, Node};

/// A song this device has.
#[derive(Clone)]
struct LocalSong {
    path: PathBuf,
    entry: InventoryEntry,
}

/// A song as devices list it to each other.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryEntry {
    pub id: String,
    /// Where it is under the music folder, with `/` between folders.
    pub path: String,
    pub size: u64,
    /// The song's `Track` (title, artist…), without its `uri`.
    pub track: Value,
}

#[derive(Default)]
pub(crate) struct Files {
    /// This device's songs, by id.
    local: HashMap<String, LocalSong>,
    /// Pull every song the others have into this folder (the computer).
    pull_into: Option<PathBuf>,
    /// What each device reached last had.
    remote: HashMap<String, Vec<InventoryEntry>>,
    /// Songs that failed to arrive, not tried again until the next start.
    failed: HashSet<String>,
    pulling: bool,
    proxy: Option<(u16, String)>,
}

impl Files {
    /// Left the library: the others' songs aren't this device's to list.
    pub(crate) fn forget_others(&mut self) {
        self.remote.clear();
        self.failed.clear();
        self.pull_into = None;
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Node {
    /// This device's songs (`Track`s whose `uri` is the file's path), found
    /// under `root` (the music folder).
    pub fn set_songs(&self, root: &Path, tracks: Vec<Value>) {
        let local = tracks
            .into_iter()
            .filter_map(|mut track| {
                let id = track.get("id")?.as_str()?.to_string();
                let path = PathBuf::from(track.get("uri")?.as_str()?);
                let relative = relative_path(root, &path)?;
                let size = std::fs::metadata(&path).ok()?.len();
                track.as_object_mut()?.remove("uri");
                Some((id.clone(), LocalSong { path, entry: InventoryEntry { id, path: relative, size, track } }))
            })
            .collect();

        lock(&self.0.files).local = local;
    }

    /// Keep every song of the library in `folder` (or stop, with `None`).
    pub fn set_pull_folder(&self, folder: Option<PathBuf>) {
        lock(&self.0.files).pull_into = folder;
        self.0.kick_sync();
    }

    /// The songs other devices have and this one doesn't, as `Track`s whose
    /// `uri` is their path on that device (for its extension).
    pub fn remote_songs(&self) -> Vec<Value> {
        let files = lock(&self.0.files);
        let deleted: HashSet<String> = lock(&self.0.store)
            .as_ref()
            .map(|store| store.state().deleted_songs.keys().cloned().collect())
            .unwrap_or_default();
        let mut seen = HashSet::new();

        files
            .remote
            .values()
            .flatten()
            .filter(|entry| !files.local.contains_key(&entry.id) && !deleted.contains(&entry.id))
            .filter(|entry| seen.insert(entry.id.clone()))
            .map(|entry| {
                let mut track = entry.track.clone();
                if let Some(object) = track.as_object_mut() {
                    object.insert("id".into(), json!(entry.id));
                    object.insert("uri".into(), json!(entry.path));
                }
                track
            })
            .collect()
    }

    /// Where the phone's player fetches songs this device doesn't have:
    /// `http://127.0.0.1:<port>/<token>/<id>.<ext>`. Started on first use.
    pub fn song_proxy(&self) -> Result<String, String> {
        let mut files = lock(&self.0.files);
        if let Some((port, token)) = &files.proxy {
            return Ok(format!("http://127.0.0.1:{port}/{token}"));
        }

        let listener =
            std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|error| format!("Couldn't start the song proxy: {error}"))?;
        listener.set_nonblocking(true).map_err(|error| error.to_string())?;
        let port = listener.local_addr().map_err(|error| error.to_string())?.port();

        // Other apps on the phone can reach 127.0.0.1 too: only one that
        // knows the token gets songs.
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();

        let router = Router::new()
            .route("/{token}/{file}", get(proxy_song))
            .with_state(ProxyState { inner: Arc::downgrade(&self.0), token: token.clone() });

        let _guard = self.0.runtime.enter();
        let listener = tokio::net::TcpListener::from_std(listener).map_err(|error| error.to_string())?;
        self.0.runtime.spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        files.proxy = Some((port, token.clone()));
        Ok(format!("http://127.0.0.1:{port}/{token}"))
    }
}

/// `path` under `root`, as `a/b/c.mp3`; `None` outside it.
fn relative_path(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = relative
        .components()
        .map(|part| match part {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Option<_>>()?;
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// A path another device sent, made safe to use under our folder: plain
/// names only, and an audio file's extension. `None` if nothing's left.
fn safe_relative(path: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in path.split(['/', '\\']) {
        let part = part.trim();
        if part.is_empty() || part == "." || part == ".." || part.contains(':') || part.starts_with('.') {
            continue;
        }
        let clean: String = part.chars().filter(|c| !c.is_control() && !"<>\"|?*".contains(*c)).collect();
        if !clean.is_empty() {
            out.push(clean);
        }
    }
    (out.components().count() > 0 && music_core::library::is_supported_audio_file(&out)).then_some(out)
}

/// A free path for `relative` under `root`: itself, or numbered.
fn free_path(root: &Path, relative: &Path) -> PathBuf {
    let wanted = root.join(relative);
    if !wanted.exists() {
        return wanted;
    }
    let stem = wanted.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let extension = wanted.extension().map(|e| e.to_string_lossy().into_owned());
    let parent = wanted.parent().map(Path::to_path_buf).unwrap_or_else(|| root.to_path_buf());
    (2..)
        .map(|n| match &extension {
            Some(ext) => parent.join(format!("{stem} ({n}).{ext}")),
            None => parent.join(format!("{stem} ({n})")),
        })
        .find(|candidate| !candidate.exists())
        .expect("some numbered name is free")
}

pub(crate) fn routes() -> Router<Arc<Inner>> {
    Router::new()
        .route("/peer/inventory", get(inventory))
        .route("/peer/files/{id}", get(serve_file))
}

async fn inventory(
    State(inner): State<Arc<Inner>>,
    Extension(caller): Extension<Caller>,
) -> Result<Json<Vec<InventoryEntry>>, ApiError> {
    require_member(&inner, &caller)?;
    let files = lock(&inner.files);
    Ok(Json(files.local.values().map(|song| song.entry.clone()).collect()))
}

async fn serve_file(
    State(inner): State<Arc<Inner>>,
    Extension(caller): Extension<Caller>,
    UrlPath(id): UrlPath<String>,
    request: Request,
) -> Result<Response, ApiError> {
    require_member(&inner, &caller)?;
    let path = lock(&inner.files)
        .local
        .get(&id)
        .map(|song| song.path.clone())
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "This device doesn't have that song".into()))?;

    let response = match tower_http::services::ServeFile::new(path).oneshot(request).await {
        Ok(response) => response,
        Err(never) => match never {},
    };
    Ok(response.map(Body::new))
}

/// After a sync: what the reached devices have, then pulling what's missing.
pub(crate) async fn after_sync(inner: &Arc<Inner>, client: &reqwest::Client, reached: &HashSet<String>) {
    let mut changed = false;

    for device in reached {
        let Some(addresses) = addresses_of(inner, device) else { continue };
        for address in addresses {
            let Ok(base) = base_url(&address) else { continue };
            let response = client.get(format!("{base}/peer/inventory")).send().await;
            let Ok(response) = response else { continue };
            if crate::node::peer_device(&response).as_deref() != Some(device.as_str()) {
                continue;
            }
            if let Ok(entries) = json_or_error::<Vec<InventoryEntry>>(response).await {
                let mut files = lock(&inner.files);
                let entries: Vec<InventoryEntry> = entries.into_iter().filter(|entry| !entry.id.is_empty()).collect();
                let ids = |list: &[InventoryEntry]| list.iter().map(|entry| entry.id.clone()).collect::<HashSet<_>>();
                if files.remote.get(device).map(|old| ids(old)) != Some(ids(&entries)) {
                    changed = true;
                }
                files.remote.insert(device.clone(), entries);
            }
            break;
        }
    }

    if changed {
        inner.emit("peer:files", json!({ "kind": "inventory" }));
    }

    let start = {
        let mut files = lock(&inner.files);
        let start = files.pull_into.is_some() && !files.pulling;
        if start {
            files.pulling = true;
        }
        start
    };

    if start {
        let inner = inner.clone();
        let client = client.clone();
        inner.runtime.clone().spawn(async move {
            pull_missing(&inner, &client).await;
            lock(&inner.files).pulling = false;
        });
    }
}

fn addresses_of(inner: &Inner, device: &str) -> Option<Vec<String>> {
    let peers = lock(&inner.peers);
    let peer = peers.get(device)?;
    Some(peer.addresses.iter().map(ToString::to_string).collect())
}

/// Brings every song the others have (and this device lacks) into the
/// music folder, one at a time.
async fn pull_missing(inner: &Arc<Inner>, client: &reqwest::Client) {
    let Some(folder) = lock(&inner.files).pull_into.clone() else { return };
    let deleted: HashSet<String> = lock(&inner.store)
        .as_ref()
        .map(|store| store.state().deleted_songs.keys().cloned().collect())
        .unwrap_or_default();

    let wanted: Vec<(String, InventoryEntry)> = {
        let files = lock(&inner.files);
        let mut seen = HashSet::new();
        files
            .remote
            .iter()
            .flat_map(|(device, entries)| entries.iter().map(move |entry| (device.clone(), entry.clone())))
            .filter(|(_, entry)| {
                !files.local.contains_key(&entry.id) && !deleted.contains(&entry.id) && !files.failed.contains(&entry.id)
            })
            .filter(|(_, entry)| seen.insert(entry.id.clone()))
            .collect()
    };

    if wanted.is_empty() {
        return;
    }

    let total = wanted.len();
    let mut received = Vec::new();

    for (done, (device, entry)) in wanted.into_iter().enumerate() {
        inner.emit("peer:files", json!({ "kind": "progress", "done": done, "total": total }));

        match fetch(inner, client, &device, &entry, &folder).await {
            Ok(path) => {
                lock(&inner.files).local.insert(
                    entry.id.clone(),
                    LocalSong { path: path.clone(), entry: InventoryEntry { path: entry.path.clone(), ..entry.clone() } },
                );
                received.push(path.to_string_lossy().into_owned());
            }
            Err(error) => {
                eprintln!("Couldn't get song {} from {device}: {error}", entry.id);
                lock(&inner.files).failed.insert(entry.id.clone());
            }
        }

        // Stopped meanwhile (left the library, or the folder changed).
        if lock(&inner.files).pull_into.as_ref() != Some(&folder) || lock(&inner.store).is_none() {
            break;
        }
    }

    inner.emit("peer:files", json!({ "kind": "received", "paths": received, "total": total }));
}

/// Downloads one song into `folder`, checking its audio is the song asked for.
async fn fetch(
    inner: &Arc<Inner>,
    client: &reqwest::Client,
    device: &str,
    entry: &InventoryEntry,
    folder: &Path,
) -> Result<PathBuf, String> {
    let relative = safe_relative(&entry.path).ok_or("The other device sent an unusable file name")?;
    let addresses = addresses_of(inner, device).ok_or("That device can't be reached")?;
    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    let temp = folder.join(format!(".peer-{}.part", uuid::Uuid::new_v4()));

    let mut last_error = String::from("That device can't be reached");

    for address in addresses {
        let base = base_url(&address)?;
        let result = async {
            let response = client
                .get(format!("{base}/peer/files/{}", entry.id))
                .timeout(Duration::from_secs(60 * 30))
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if crate::node::peer_device(&response).as_deref() != Some(device) {
                return Err("A different device answered".to_string());
            }
            if !response.status().is_success() {
                return Err(format!("The other device answered {}", response.status()));
            }

            let mut file = std::fs::File::create(&temp).map_err(|error| error.to_string())?;
            let mut stream = response.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|error| error.to_string())?;
                file.write_all(&chunk).map_err(|error| error.to_string())?;
            }
            file.sync_all().map_err(|error| error.to_string())?;
            Ok(())
        }
        .await;

        match result {
            Ok(()) => {
                last_error.clear();
                break;
            }
            Err(error) => {
                let _ = std::fs::remove_file(&temp);
                last_error = error;
            }
        }
    }

    if !last_error.is_empty() {
        return Err(last_error);
    }

    // The audio must be the song asked for (tags may differ; the id doesn't).
    let check = temp.clone();
    let id = tokio::task::spawn_blocking(move || music_core::library::content_track_id(&check))
        .await
        .ok()
        .flatten();
    if id.as_deref() != Some(entry.id.as_str()) {
        let _ = std::fs::remove_file(&temp);
        return Err("The file's audio isn't the song asked for".into());
    }

    let target = free_path(folder, &relative);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&temp, &target).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        error.to_string()
    })?;
    Ok(target)
}

#[derive(Clone)]
struct ProxyState {
    inner: std::sync::Weak<Inner>,
    token: String,
}

/// The phone's player asks here for `<id>.<ext>`; the song comes from a
/// device that has it.
async fn proxy_song(
    State(state): State<ProxyState>,
    UrlPath((token, file)): UrlPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if token != state.token {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(inner) = state.inner.upgrade() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let id = file.split('.').next().unwrap_or("").to_string();

    let holders: Vec<String> = {
        let files = lock(&inner.files);
        files
            .remote
            .iter()
            .filter(|(_, entries)| entries.iter().any(|entry| entry.id == id))
            .map(|(device, _)| device.clone())
            .collect()
    };

    let Ok(client) = inner.member_client() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };

    for device in holders {
        for address in addresses_of(&inner, &device).unwrap_or_default() {
            let Ok(base) = base_url(&address) else { continue };
            let mut request = client.get(format!("{base}/peer/files/{id}")).timeout(Duration::from_secs(60 * 30));
            if let Some(range) = headers.get(header::RANGE) {
                request = request.header(header::RANGE, range);
            }
            let Ok(response) = request.send().await else { continue };
            if crate::node::peer_device(&response).as_deref() != Some(device.as_str()) {
                continue;
            }
            if !response.status().is_success() {
                continue;
            }

            let mut out = Response::builder().status(response.status().as_u16());
            for name in [header::CONTENT_TYPE, header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES] {
                if let Some(value) = response.headers().get(name.as_str()) {
                    if let Ok(value) = HeaderValue::from_bytes(value.as_bytes()) {
                        out = out.header(name, value);
                    }
                }
            }
            let body = Body::from_stream(response.bytes_stream());
            return out.body(body).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        }
    }

    (StatusCode::NOT_FOUND, "No device that has this song can be reached").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_from_other_devices_stay_inside() {
        assert_eq!(safe_relative("A/B/song.mp3"), Some(PathBuf::from("A").join("B").join("song.mp3")));
        assert_eq!(safe_relative("../../etc/x.mp3"), Some(PathBuf::from("etc").join("x.mp3")));
        assert_eq!(safe_relative("C:\\x\\y.flac"), Some(PathBuf::from("x").join("y.flac")));
        assert_eq!(safe_relative("/abs/.hidden/z.m4a"), Some(PathBuf::from("abs").join("z.m4a")));
        assert_eq!(safe_relative("a/b/notes.txt"), None);
        assert_eq!(safe_relative(".."), None);
    }

    #[test]
    fn relative_paths_use_slashes() {
        let root = Path::new("/music");
        assert_eq!(relative_path(root, Path::new("/music/A/B/x.mp3")).as_deref(), Some("A/B/x.mp3"));
        assert_eq!(relative_path(root, Path::new("/elsewhere/x.mp3")), None);
    }
}
