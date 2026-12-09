//! Playing from the paired server.
//!
//! Server songs have uris like `musicserver:<track id>.<ext>`. Before one is
//! played, its file is downloaded into a local cache and the player gets that
//! path, so playback itself works exactly as for local files (and keeps
//! working offline for cached songs). Covers are downloaded into the artwork
//! cache the asset protocol already serves. The cache is trimmed to a size
//! limit, least recently played first.
//!
//! The link to the server can be slow, so a song someone is waiting for
//! goes first: covers and songs fetched ahead wait while one downloads.
//! With "smaller songs" on, the server sends a 128 kbps copy where it can,
//! saved as `<id>~s.m4a` (originals are preferred when both are here).

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::server_credentials::server_token_get;
use crate::streaming::{Download, Playable};

pub const SERVER_URI_PREFIX: &str = "musicserver:";
pub const UPLOAD_EVENT: &str = "upload:update";

const GB: u64 = 1024 * 1024 * 1024;

/// How much the song cache may take: a fifth of the free disk space, but
/// between 1 and 10 GB.
fn automatic_max_bytes(dir: &Path) -> u64 {
    let probe = dir.ancestors().find(|path| path.exists()).unwrap_or(dir);
    let free = fs4::available_space(probe).unwrap_or(5 * GB);
    (free / 5).clamp(GB, 10 * GB)
}
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ARTWORK_EXTENSIONS: &[&str] = &["jpg", "png", "webp", "gif", "bmp"];
/// Covers downloading at once.
const PARALLEL_COVERS: usize = 4;
/// Edge, in pixels, of the covers in lists (what `size=` asks the server for).
const SMALL_COVER_SIZE: u32 = 256;
/// What a smaller song copy's file name ends with, before `.m4a`.
const SMALL_SUFFIX: &str = "~s";
/// Response header saying the server sent its converted copy (`m4a`).
const SONG_FORMAT_HEADER: &str = "x-song-format";

fn safe_part(part: &str, max: usize) -> bool {
    !part.is_empty() && part.len() <= max && part.chars().all(|c| c.is_ascii_alphanumeric())
}

/// Whether `id` can be a server song's id. Ids come from the server and end
/// up in file names and URLs here, so anything else is refused.
pub fn is_track_id(id: &str) -> bool {
    safe_part(id, 64)
}

fn check_track_id(id: &str) -> Result<(), String> {
    if is_track_id(id) { Ok(()) } else { Err("Invalid song id from the server.".into()) }
}

/// `(track id, extension)` of a server uri.
pub fn parse_server_uri(uri: &str) -> Option<(&str, &str)> {
    let (id, extension) = uri.strip_prefix(SERVER_URI_PREFIX)?.rsplit_once('.')?;
    (is_track_id(id) && safe_part(extension, 5)).then_some((id, extension))
}

#[derive(Clone)]
struct Active {
    url: String,
    token: String,
}

pub struct ServerCache {
    http: reqwest::Client,
    tracks_dir: PathBuf,
    /// Songs of playlists marked for download: kept, outside the size limit.
    pinned_dir: PathBuf,
    artwork_dir: PathBuf,
    library_dir: PathBuf,
    active: Mutex<Option<Active>>,
    max_bytes: AtomicU64,
    /// Server songs this device also has in its music folder: track id →
    /// file. Played from there, with nothing to download.
    local_files: Mutex<HashMap<String, PathBuf>>,
    /// One lock per track being downloaded, so concurrent requests for the
    /// same song share one download.
    downloads: tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Songs the server said have no cover, for this session.
    no_artwork: Mutex<HashSet<String>>,
    upload_cancelled: AtomicBool,
    /// Ask the server for smaller copies of songs.
    small_songs: AtomicBool,
    /// Songs someone is waiting for (track id → requests): while there are
    /// any, other downloads wait, see [`ServerCache::wait_turn`].
    urgent: Mutex<HashMap<String, usize>>,
    /// Woken whenever a song stops being waited for.
    turn: tokio::sync::Notify,
    cover_slots: tokio::sync::Semaphore,
    /// Songs downloading now, playable as they arrive (track id → download).
    streams: Mutex<HashMap<String, Arc<Download>>>,
    /// Woken whenever a song starts downloading.
    stream_started: tokio::sync::Notify,
}

/// Marks a song as waited for while it lives.
struct Urgent<'a> {
    cache: &'a ServerCache,
    id: String,
}

impl Drop for Urgent<'_> {
    fn drop(&mut self) {
        let mut urgent = lock(&self.cache.urgent);
        if let Some(count) = urgent.get_mut(&self.id) {
            *count -= 1;
            if *count == 0 {
                urgent.remove(&self.id);
            }
        }
        drop(urgent);
        self.cache.turn.notify_waiters();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Marks a cached file as just used, for least-recently-used trimming.
fn touch(path: &Path) {
    if let Ok(file) = fs::File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

fn describe_status(status: reqwest::StatusCode, what: &str) -> String {
    match status.as_u16() {
        401 => "This device isn't paired with the server anymore.".into(),
        404 => format!("This {} isn't on the server anymore.", what),
        code => format!("The server failed to send the {} (HTTP {}).", what, code),
    }
}

impl ServerCache {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let cache_dir = app.path().app_cache_dir().map_err(|error| error.to_string())?;
        Self::in_dirs(&cache_dir, crate::commands::artwork_cache_dir(app)?)
    }

    /// Songs go in `<cache_dir>/server-tracks`, covers in `artwork_dir`.
    fn in_dirs(cache_dir: &Path, artwork_dir: PathBuf) -> Result<Self, String> {
        Ok(Self {
            http: reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .build()
                .map_err(|error| error.to_string())?,
            tracks_dir: cache_dir.join("server-tracks"),
            pinned_dir: cache_dir.join("server-pinned"),
            artwork_dir,
            library_dir: cache_dir.join("server-library"),
            active: Mutex::new(None),
            max_bytes: AtomicU64::new(automatic_max_bytes(&cache_dir.join("server-tracks"))),
            local_files: Mutex::new(HashMap::new()),
            downloads: tokio::sync::Mutex::new(HashMap::new()),
            no_artwork: Mutex::new(HashSet::new()),
            upload_cancelled: AtomicBool::new(false),
            small_songs: AtomicBool::new(false),
            urgent: Mutex::new(HashMap::new()),
            turn: tokio::sync::Notify::new(),
            cover_slots: tokio::sync::Semaphore::new(PARALLEL_COVERS),
            streams: Mutex::new(HashMap::new()),
            stream_started: tokio::sync::Notify::new(),
        })
    }

    fn mark_urgent(&self, id: &str) -> Urgent<'_> {
        *lock(&self.urgent).entry(id.to_string()).or_default() += 1;
        Urgent { cache: self, id: id.to_string() }
    }

    /// Waits while another song is being fetched for someone waiting. Work
    /// for that same song (its cover, or the song itself) goes straight on.
    async fn wait_turn(&self, id: &str) {
        loop {
            // Made before checking, so a wake-up between the two isn't lost.
            let woken = self.turn.notified();
            {
                let urgent = lock(&self.urgent);
                if urgent.is_empty() || urgent.contains_key(id) {
                    return;
                }
            }
            woken.await;
        }
    }

    fn active(&self) -> Result<Active, String> {
        lock(&self.active).clone().ok_or_else(|| "This device isn't connected to a server.".to_string())
    }

    fn local_file(&self, id: &str) -> Option<PathBuf> {
        lock(&self.local_files).get(id).filter(|path| path.is_file()).cloned()
    }

    fn track_path(&self, id: &str, extension: &str) -> PathBuf {
        self.tracks_dir.join(format!("{}.{}", id, extension))
    }

    fn pinned_path(&self, id: &str, extension: &str) -> PathBuf {
        self.pinned_dir.join(format!("{}.{}", id, extension))
    }

    /// The song's file in `dir`: the original, else a smaller copy.
    fn saved_in(dir: &Path, id: &str, extension: &str) -> Option<PathBuf> {
        [dir.join(format!("{}.{}", id, extension)), dir.join(format!("{}{}.m4a", id, SMALL_SUFFIX))]
            .into_iter()
            .find(|path| path.is_file())
    }

    /// Keeps server song `id` on this device for good (until unpinned):
    /// moved from the cache if it's there, else downloaded.
    async fn pin(&self, id: &str, extension: &str) -> Result<(), String> {
        if Self::saved_in(&self.pinned_dir, id, extension).is_some() {
            return Ok(());
        }

        let gate = self.downloads.lock().await.entry(id.to_string()).or_default().clone();
        let result = {
            let _downloading = gate.lock().await;

            if Self::saved_in(&self.pinned_dir, id, extension).is_some() {
                Ok(())
            } else if let Some(cached) = Self::saved_in(&self.tracks_dir, id, extension) {
                tokio::fs::create_dir_all(&self.pinned_dir).await.map_err(|error| error.to_string())?;
                let name = cached.file_name().unwrap_or_default();
                tokio::fs::rename(&cached, self.pinned_dir.join(name)).await.map_err(|error| error.to_string())
            } else {
                self.wait_turn(id).await;
                self.download_track(id, &self.pinned_dir, extension).await.map(|_| ())
            }
        };

        self.downloads.lock().await.remove(id);
        result
    }

    /// The local path to play for `uri`: itself for local files, the cached
    /// copy (downloaded first if needed) for server songs.
    pub async fn resolve(&self, uri: &str) -> Result<String, String> {
        match parse_server_uri(uri) {
            Some((id, _)) if self.local_file(id).is_some() => {
                Ok(self.local_file(id).unwrap_or_default().to_string_lossy().into_owned())
            }
            Some((id, extension)) => {
                let _waiting = self.mark_urgent(id);
                self.ensure_track(id, extension, false)
                    .await
                    .map(|path| path.to_string_lossy().into_owned())
            }
            None => Ok(uri.to_string()),
        }
    }

    /// Where `uri` is on this device right now, if it is. Never downloads.
    pub fn local_path(&self, uri: &str) -> Option<PathBuf> {
        match parse_server_uri(uri) {
            None => Some(PathBuf::from(uri)).filter(|path| path.is_file()),
            Some((id, extension)) => self
                .local_file(id)
                .or_else(|| Self::saved_in(&self.pinned_dir, id, extension))
                .or_else(|| Self::saved_in(&self.tracks_dir, id, extension)),
        }
    }

    /// What the player opens for `uri`: like [`Self::resolve`], but a server
    /// song still downloading is played as it arrives, not after.
    pub async fn resolve_playable(self: &Arc<Self>, uri: &str) -> Result<Playable, String> {
        let here = match parse_server_uri(uri) {
            None => true,
            Some((id, extension)) => {
                self.local_file(id).is_some()
                    || Self::saved_in(&self.pinned_dir, id, extension).is_some()
                    || Self::saved_in(&self.tracks_dir, id, extension).is_some()
            }
        };
        let Some((id, extension)) = parse_server_uri(uri).filter(|_| !here) else {
            return self.resolve(uri).await.map(Playable::File);
        };

        // Downloaded in the background, kept waited-for until it's all here.
        let mut fetch = {
            let cache = Arc::clone(self);
            let (id, extension) = (id.to_string(), extension.to_string());
            tauri::async_runtime::spawn(async move {
                let _waiting = cache.mark_urgent(&id);
                cache.ensure_track(&id, &extension, false).await
            })
        };

        loop {
            // Made before checking, so a download starting between the two isn't missed.
            let started = self.stream_started.notified();
            tokio::pin!(started);
            started.as_mut().enable();

            if let Some(download) = lock(&self.streams).get(id).cloned() {
                return Ok(Playable::Stream(download));
            }

            tokio::select! {
                done = &mut fetch => {
                    let path = done.map_err(|error| error.to_string())??;
                    return Ok(Playable::File(path.to_string_lossy().into_owned()));
                }
                _ = &mut started => {}
            }
        }
    }

    /// The song's file here, downloaded if needed. `ahead`: fetched before
    /// it's wanted, so it waits for songs someone is waiting for.
    async fn ensure_track(&self, id: &str, extension: &str, ahead: bool) -> Result<PathBuf, String> {
        if let Some(pinned) = Self::saved_in(&self.pinned_dir, id, extension) {
            return Ok(pinned);
        }

        if let Some(path) = Self::saved_in(&self.tracks_dir, id, extension) {
            touch(&path);
            return Ok(path);
        }

        if ahead {
            self.wait_turn(id).await;
        }

        let gate = self.downloads.lock().await.entry(id.to_string()).or_default().clone();
        let result = {
            let _downloading = gate.lock().await;

            // Another request may have finished it while we waited.
            match Self::saved_in(&self.tracks_dir, id, extension) {
                Some(path) => Ok(path),
                None => self.download_track(id, &self.tracks_dir, extension).await,
            }
        };

        self.downloads.lock().await.remove(id);
        let path = result?;

        let keep = path.clone();
        let cache = (self.tracks_dir.clone(), self.max_bytes.load(Ordering::Relaxed));
        let _ = tokio::task::spawn_blocking(move || trim_cache(&cache.0, cache.1, &keep)).await;

        Ok(path)
    }

    /// Downloads song `id` into `dir`, as `<id>.<extension>`, or as
    /// `<id>~s.m4a` when the server sent a smaller copy. Returns the file.
    async fn download_track(&self, id: &str, dir: &Path, extension: &str) -> Result<PathBuf, String> {
        let small = self.small_songs.load(Ordering::Relaxed);
        self.download(id, small, |converted| {
            if converted {
                dir.join(format!("{}{}.m4a", id, SMALL_SUFFIX))
            } else {
                dir.join(format!("{}.{}", id, extension))
            }
        })
        .await
    }

    /// Downloads song `id` as it is to `path` (to keep, so never a smaller copy).
    async fn download_original(&self, id: &str, path: &Path) -> Result<(), String> {
        self.download(id, false, |_| path.to_path_buf()).await.map(|_| ())
    }

    /// Downloads song `id` (`small`: asking for a smaller copy) to the path
    /// `place` gives for whether the server converted it.
    async fn download(&self, id: &str, small: bool, place: impl FnOnce(bool) -> PathBuf) -> Result<PathBuf, String> {
        use tokio::io::AsyncWriteExt;

        check_track_id(id)?;
        let active = self.active().map_err(|_| {
            "This song isn't saved on this device, and there's no connection to the server.".to_string()
        })?;

        let mut request = self.http.get(format!("{}/api/tracks/{}/file", active.url, id)).bearer_auth(&active.token);
        if small {
            request = request.query(&[("quality", "small")]);
        }
        let mut response = request
            .send()
            .await
            .map_err(|_| "Couldn't reach the server to play this song.".to_string())?;

        if !response.status().is_success() {
            return Err(describe_status(response.status(), "song"));
        }

        let converted = response
            .headers()
            .get(SONG_FORMAT_HEADER)
            .is_some_and(|value| value.as_bytes() == b"m4a");
        let path = place(converted);
        let path = path.as_path();

        if let Some(folder) = path.parent() {
            tokio::fs::create_dir_all(folder).await.map_err(|error| error.to_string())?;
        }

        let partial = path.with_extension(format!("{}.part", uuid_suffix()));
        let io = |error: std::io::Error| format!("Couldn't save the song: {}", error);

        // Playable while it downloads, when its length is known (see `streaming`).
        let stream = response.content_length().map(|len| Download::new(partial.clone(), path.to_path_buf(), len));

        let written: Result<(), String> = async {
            let mut file = tokio::fs::File::create(&partial).await.map_err(io)?;
            if let Some(stream) = &stream {
                lock(&self.streams).insert(id.to_string(), Arc::clone(stream));
                self.stream_started.notify_waiters();
            }

            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| "The connection to the server dropped while loading the song.".to_string())?
            {
                file.write_all(&chunk).await.map_err(io)?;
                if let Some(stream) = &stream {
                    // On disk before a reader is told it's there.
                    file.flush().await.map_err(io)?;
                    stream.wrote(chunk.len() as u64);
                }
            }

            file.flush().await.map_err(io)?;
            drop(file);
            tokio::fs::rename(&partial, path).await.map_err(io)
        }
        .await;

        if let Some(stream) = &stream {
            let mut streams = lock(&self.streams);
            if streams.get(id).is_some_and(|current| Arc::ptr_eq(current, stream)) {
                streams.remove(id);
            }
            drop(streams);
            match &written {
                Ok(()) => stream.finish(),
                Err(error) => stream.fail(error.clone()),
            }
        }

        if written.is_err() {
            let _ = tokio::fs::remove_file(&partial).await;
        }

        written.map(|()| path.to_path_buf())
    }

    fn artwork_base(&self, id: &str, small: bool) -> PathBuf {
        self.artwork_dir.join(if small { format!("server-{}-s", id) } else { format!("server-{}", id) })
    }

    fn saved_artwork(base: &Path) -> Option<PathBuf> {
        ARTWORK_EXTENSIONS.iter().map(|extension| base.with_extension(extension)).find(|path| path.is_file())
    }

    /// The cached cover of server song `id`, downloading it if needed. None
    /// when it has none, or when the server can't be reached. `small`: a
    /// thumbnail for lists (the full cover does too, if it's here).
    pub async fn artwork(&self, id: &str, small: bool) -> Result<Option<String>, String> {
        check_track_id(id)?;
        let full = self.artwork_base(id, false);
        let base = self.artwork_base(id, small);
        let saved = || {
            Self::saved_artwork(&full)
                .or_else(|| small.then(|| Self::saved_artwork(&base)).flatten())
                .map(|path| path.to_string_lossy().into_owned())
        };

        if let Some(path) = saved() {
            return Ok(Some(path));
        }

        if lock(&self.no_artwork).contains(id) {
            return Ok(None);
        }

        let Ok(active) = self.active() else { return Ok(None) };

        // Covers wait for a song someone is waiting for, a few at a time.
        self.wait_turn(id).await;
        let _slot = self.cover_slots.acquire().await.map_err(|error| error.to_string())?;
        if let Some(path) = saved() {
            return Ok(Some(path));
        }

        let mut request = self.http.get(format!("{}/api/tracks/{}/artwork", active.url, id)).bearer_auth(&active.token);
        if small {
            request = request.query(&[("size", SMALL_COVER_SIZE)]);
        }
        let response = match request.send().await {
            Ok(response) => response,
            // Offline: show the placeholder, try again next time.
            Err(_) => return Ok(None),
        };

        if response.status() == reqwest::StatusCode::NOT_FOUND {
            lock(&self.no_artwork).insert(id.to_string());
            return Ok(None);
        }

        if !response.status().is_success() {
            return Ok(None);
        }

        let extension = match response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
        {
            "image/png" => "png",
            "image/webp" => "webp",
            "image/gif" => "gif",
            "image/bmp" => "bmp",
            _ => "jpg",
        };

        let bytes = response.bytes().await.map_err(|error| error.to_string())?;
        let path = base.with_extension(extension);

        music_core::storage::atomic_write(&path, &bytes)?;

        Ok(Some(path.to_string_lossy().into_owned()))
    }

    /// Downloads `uris` one after another in the background, so the next
    /// songs in the queue play instantly (and offline).
    pub fn prefetch(self: &Arc<Self>, uris: Vec<String>) {
        let cache = Arc::clone(self);

        tauri::async_runtime::spawn(async move {
            for uri in uris {
                if let Some((id, extension)) = parse_server_uri(&uri) {
                    if let Err(error) = cache.ensure_track(id, extension, true).await {
                        eprintln!("Prefetch of {} failed: {}", uri, error);
                        break;
                    }
                }
            }
        });
    }
}

fn uuid_suffix() -> String {
    format!("{:x}", SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0))
}

/// Cached song files with their size and last use, skipping partial ones.
fn cached_files(dir: &Path) -> Vec<(PathBuf, u64, SystemTime)> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };

    entries
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().ends_with(".part"))
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| {
                (entry.path(), metadata.len(), metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH))
            })
        })
        .collect()
}

/// Deletes the least recently used files until the cache fits `max_bytes`.
/// `keep` (the song about to play) is never deleted; files in use by the
/// player can't be deleted on Windows and are skipped.
fn trim_cache(dir: &Path, max_bytes: u64, keep: &Path) {
    let mut files = cached_files(dir);
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();

    if total <= max_bytes {
        return;
    }

    files.sort_by_key(|(_, _, used)| *used);

    for (path, size, _) in files {
        if total <= max_bytes {
            break;
        }

        if path != keep && fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

// ------------------------------------------------------------
// Commands
// ------------------------------------------------------------

type Cache<'a> = State<'a, Arc<ServerCache>>;

/// Sets the server that songs are fetched from (its token is read from the
/// credential store), or none.
#[tauri::command]
pub fn server_set_active(url: Option<String>, server_id: Option<String>, cache: Cache<'_>) -> Result<(), String> {
    let active = match (url, server_id) {
        (Some(url), Some(server_id)) => server_token_get(server_id)?.map(|token| Active {
            url: url.trim_end_matches('/').to_string(),
            token,
        }),
        _ => None,
    };

    *lock(&cache.active) = active;
    lock(&cache.no_artwork).clear();
    Ok(())
}

/// Sets how much the cache of played songs may hold, trimming it to fit;
/// none chooses from the free disk space.
#[tauri::command]
pub fn server_cache_configure(max_bytes: Option<u64>, cache: Cache<'_>) {
    let max = max_bytes.map_or_else(|| automatic_max_bytes(&cache.tracks_dir), |bytes| bytes.max(1));
    cache.max_bytes.store(max, Ordering::Relaxed);

    let dir = cache.tracks_dir.clone();
    std::thread::spawn(move || trim_cache(&dir, max, Path::new("")));
}

/// The server songs this device also has in its music folder (id → file).
#[tauri::command]
pub fn server_set_local_files(files: HashMap<String, String>, cache: Cache<'_>) {
    *lock(&cache.local_files) = files.into_iter().map(|(id, path)| (id, PathBuf::from(path))).collect();
}

/// Whether to ask the server for smaller copies of songs (128 kbps).
#[tauri::command]
pub fn server_song_quality(small: bool, cache: Cache<'_>) {
    cache.small_songs.store(small, Ordering::Relaxed);
}

#[tauri::command]
pub fn server_prefetch(uris: Vec<String>, cache: Cache<'_>) {
    cache.prefetch(uris);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheUsage {
    bytes: u64,
    files: usize,
    /// Songs of downloaded playlists.
    pinned_bytes: u64,
    pinned_files: usize,
}

#[tauri::command]
pub async fn server_cache_usage(cache: Cache<'_>) -> Result<CacheUsage, String> {
    let (dir, pinned) = (cache.tracks_dir.clone(), cache.pinned_dir.clone());

    tauri::async_runtime::spawn_blocking(move || {
        let files = cached_files(&dir);
        let pinned = cached_files(&pinned);
        CacheUsage {
            bytes: files.iter().map(|(_, size, _)| size).sum(),
            files: files.len(),
            pinned_bytes: pinned.iter().map(|(_, size, _)| size).sum(),
            pinned_files: pinned.len(),
        }
    })
    .await
    .map_err(|error| error.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinProgress {
    done: usize,
    total: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinSummary {
    saved: usize,
    failed: usize,
}

pub const PIN_EVENT: &str = "pin:progress";

/// The id of a cached or pinned file (its name without the extension, or
/// the smaller-copy suffix).
fn file_id(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_string_lossy();
    Some(stem.strip_suffix(SMALL_SUFFIX).unwrap_or(&stem).to_string())
}

/// Makes the songs kept for good exactly `uris` (the songs of downloaded
/// playlists): saves the missing ones (progress as `pin:progress` events)
/// and hands the others back to the size-limited cache.
#[tauri::command]
pub async fn server_pin_sync(app: AppHandle, uris: Vec<String>, cache: Cache<'_>) -> Result<PinSummary, String> {
    let wanted: Vec<(String, String)> = uris
        .iter()
        .filter_map(|uri| parse_server_uri(uri).map(|(id, ext)| (id.to_string(), ext.to_string())))
        .collect();
    let wanted_ids: HashSet<&str> = wanted.iter().map(|(id, _)| id.as_str()).collect();

    // Unpinned first, so their space counts against the limit again.
    for (path, _, _) in cached_files(&cache.pinned_dir) {
        if file_id(&path).is_some_and(|id| !wanted_ids.contains(id.as_str())) {
            let _ = fs::create_dir_all(&cache.tracks_dir);
            if let Some(name) = path.file_name() {
                let _ = fs::rename(&path, cache.tracks_dir.join(name));
            }
        }
    }

    let total = wanted.len();
    let mut summary = PinSummary { saved: 0, failed: 0 };

    for (index, (id, extension)) in wanted.iter().enumerate() {
        match cache.pin(id, extension).await {
            Ok(()) => summary.saved += 1,
            Err(error) => {
                summary.failed += 1;
                // No connection: the rest would fail too.
                if cache.active().is_err() {
                    return Err(error);
                }
            }
        }

        let _ = app.emit(PIN_EVENT, PinProgress { done: index + 1, total });
    }

    let keep = PathBuf::new();
    let (dir, max) = (cache.tracks_dir.clone(), cache.max_bytes.load(Ordering::Relaxed));
    let _ = tauri::async_runtime::spawn_blocking(move || trim_cache(&dir, max, &keep)).await;

    Ok(summary)
}

/// Server songs that play without a connection: kept, cached, or in the
/// music folder.
#[tauri::command]
pub async fn server_offline_ids(cache: Cache<'_>) -> Result<Vec<String>, String> {
    let (tracks, pinned) = (cache.tracks_dir.clone(), cache.pinned_dir.clone());
    let local: Vec<String> = lock(&cache.local_files)
        .iter()
        .filter(|(_, path)| path.is_file())
        .map(|(id, _)| id.clone())
        .collect();

    tauri::async_runtime::spawn_blocking(move || {
        let mut ids: HashSet<String> = local.into_iter().collect();
        for (path, _, _) in cached_files(&tracks).into_iter().chain(cached_files(&pinned)) {
            if let Some(id) = file_id(&path) {
                ids.insert(id);
            }
        }
        ids.into_iter().collect()
    })
    .await
    .map_err(|error| error.to_string())
}

/// Deletes every cached song (but not the one playing, which is in use, nor
/// songs of downloaded playlists).
#[tauri::command]
pub async fn server_cache_clear(cache: Cache<'_>) -> Result<(), String> {
    let dir = cache.tracks_dir.clone();

    tauri::async_runtime::spawn_blocking(move || {
        for (path, _, _) in cached_files(&dir) {
            let _ = fs::remove_file(path);
        }
    })
    .await
    .map_err(|error| error.to_string())
}

/// Deletes every server song on this device, downloaded playlists too
/// (the server is being removed).
#[tauri::command]
pub async fn server_cache_clear_all(cache: Cache<'_>) -> Result<(), String> {
    let dirs = [cache.tracks_dir.clone(), cache.pinned_dir.clone(), cache.library_dir.clone()];
    lock(&cache.local_files).clear();

    tauri::async_runtime::spawn_blocking(move || {
        for dir in dirs {
            let _ = fs::remove_dir_all(dir);
        }
    })
    .await
    .map_err(|error| error.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyBackFile {
    id: String,
    /// Where it goes in the folder, e.g. `Artist/Album/01 - Song.m4a`.
    relative_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyBackSummary {
    copied: usize,
    /// Already in the folder.
    skipped: usize,
    failed: usize,
}

pub const COPY_BACK_EVENT: &str = "copyback:progress";

/// A relative path that stays inside the folder.
fn safe_relative(path: &str) -> Option<PathBuf> {
    let relative = PathBuf::from(path.replace(std::path::MAIN_SEPARATOR, "/").replace(char::from(92), "/"));
    relative
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)))
        .then_some(relative)
        .filter(|relative| !relative.as_os_str().is_empty())
}

/// Copies the server's songs into `folder`, keeping the server's layout
/// (before removing the server). Songs saved on this device are copied
/// from here; the rest are downloaded. Progress as `copyback:progress`.
#[tauri::command]
pub async fn server_copy_back(
    app: AppHandle,
    folder: String,
    files: Vec<CopyBackFile>,
    cache: Cache<'_>,
) -> Result<CopyBackSummary, String> {
    let folder = PathBuf::from(folder);
    let total = files.len();
    let mut summary = CopyBackSummary { copied: 0, skipped: 0, failed: 0 };

    for (index, file) in files.iter().enumerate() {
        let _ = app.emit(COPY_BACK_EVENT, PinProgress { done: index, total });

        let Some(relative) = safe_relative(&file.relative_path).filter(|_| is_track_id(&file.id)) else {
            summary.failed += 1;
            continue;
        };
        let destination = folder.join(relative);

        if destination.exists() || cache.local_file(&file.id).is_some() {
            summary.skipped += 1;
            continue;
        }

        let extension = destination.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        let saved = [cache.pinned_path(&file.id, &extension), cache.track_path(&file.id, &extension)]
            .into_iter()
            .find(|path| path.is_file());

        let result = match saved {
            Some(saved) => {
                let copy = async {
                    if let Some(parent) = destination.parent() {
                        tokio::fs::create_dir_all(parent).await?;
                    }
                    tokio::fs::copy(&saved, &destination).await.map(|_| ())
                };
                copy.await.map_err(|error| error.to_string())
            }
            None => cache.download_original(&file.id, &destination).await,
        };

        match result {
            Ok(()) => summary.copied += 1,
            Err(error) => {
                summary.failed += 1;
                eprintln!("Couldn't copy {} back: {}", file.relative_path, error);
                if cache.active().is_err() {
                    return Err(error);
                }
            }
        }
    }

    let _ = app.emit(COPY_BACK_EVENT, PinProgress { done: total, total });
    Ok(summary)
}

fn library_file(cache: &ServerCache, server_id: &str) -> Result<PathBuf, String> {
    if server_id.is_empty() || !server_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Invalid server id".into());
    }

    Ok(cache.library_dir.join(format!("{}.json", server_id)))
}

/// Keeps the server's song list on this device, for browsing offline.
#[tauri::command]
pub async fn server_library_save(server_id: String, contents: String, cache: Cache<'_>) -> Result<(), String> {
    let path = library_file(&cache, &server_id)?;

    tauri::async_runtime::spawn_blocking(move || music_core::storage::atomic_write(&path, contents.as_bytes()))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn server_library_load(server_id: String, cache: Cache<'_>) -> Result<Option<String>, String> {
    let path = library_file(&cache, &server_id)?;

    tauri::async_runtime::spawn_blocking(move || fs::read_to_string(path).ok())
        .await
        .map_err(|error| error.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadFile {
    /// The local file.
    path: String,
    /// Where it goes in the server's library, e.g. `Artist/Album/Song.mp3`.
    relative_path: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadProgress {
    done: usize,
    total: usize,
    uploaded: usize,
    /// Already on the server, so not stored again.
    existing: usize,
    failed: usize,
    /// The file being sent, relative.
    current: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadFailure {
    relative_path: String,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadSummary {
    uploaded: usize,
    existing: usize,
    failures: Vec<UploadFailure>,
    cancelled: bool,
}

/// Sends local songs to the server's library one by one, reporting progress
/// as `upload:update` events. Stops early on a lost connection or when
/// cancelled with `server_upload_cancel`.
#[tauri::command]
pub async fn server_upload(app: AppHandle, files: Vec<UploadFile>, cache: Cache<'_>) -> Result<UploadSummary, String> {
    let active = cache.active()?;
    cache.upload_cancelled.store(false, Ordering::SeqCst);

    let mut progress = UploadProgress {
        done: 0,
        total: files.len(),
        uploaded: 0,
        existing: 0,
        failed: 0,
        current: None,
    };
    let mut failures = Vec::new();
    let emit = |progress: &UploadProgress| {
        let _ = app.emit(UPLOAD_EVENT, progress.clone());
    };

    for file in files {
        if cache.upload_cancelled.load(Ordering::SeqCst) {
            return Ok(UploadSummary { uploaded: progress.uploaded, existing: progress.existing, failures, cancelled: true });
        }

        progress.current = Some(file.relative_path.clone());
        emit(&progress);

        let outcome: Result<bool, (String, bool)> = async {
            let bytes = tokio::fs::read(&file.path)
                .await
                .map_err(|error| (format!("Couldn't read the file: {}", error), false))?;

            let response = cache
                .http
                .put(format!("{}/api/library/files", active.url))
                .query(&[("path", file.relative_path.as_str())])
                .bearer_auth(&active.token)
                .body(bytes)
                .send()
                .await
                .map_err(|_| ("Lost the connection to the server.".to_string(), true))?;

            match response.status().as_u16() {
                201 => Ok(true),
                200 => Ok(false),
                401 => Err(("This device isn't paired with the server anymore.".to_string(), true)),
                _ => {
                    let message = response
                        .json::<serde_json::Value>()
                        .await
                        .ok()
                        .and_then(|body| body["error"]["message"].as_str().map(String::from))
                        .unwrap_or_else(|| "The server refused the file.".into());
                    Err((message, false))
                }
            }
        }
        .await;

        progress.done += 1;

        match outcome {
            Ok(true) => progress.uploaded += 1,
            Ok(false) => progress.existing += 1,
            Err((error, fatal)) => {
                progress.failed += 1;
                failures.push(UploadFailure { relative_path: file.relative_path, error: error.clone() });

                if fatal {
                    progress.current = None;
                    emit(&progress);
                    return Err(error);
                }
            }
        }
    }

    progress.current = None;
    emit(&progress);

    Ok(UploadSummary { uploaded: progress.uploaded, existing: progress.existing, failures, cancelled: false })
}

#[tauri::command]
pub fn server_upload_cancel(cache: Cache<'_>) {
    cache.upload_cancelled.store(true, Ordering::SeqCst);
}

impl ServerCache {
    /// Drops the cached cover of server song `id`, so the next lookup
    /// fetches the new one.
    fn forget_artwork(&self, id: &str) {
        if !is_track_id(id) {
            return;
        }
        for small in [false, true] {
            let base = self.artwork_base(id, small);
            for extension in ARTWORK_EXTENSIONS {
                let _ = fs::remove_file(base.with_extension(extension));
            }
        }

        lock(&self.no_artwork).remove(id);
    }
}

/// A song's cover changed on the server (here or on another device).
#[tauri::command]
pub fn server_artwork_forget(track_id: String, cache: Cache<'_>) {
    cache.forget_artwork(&track_id);
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CoverSource {
    File { path: String },
    Url { url: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCoverResult {
    /// As the server lists it (uri relative to its library).
    track: serde_json::Value,
    /// The new cover in the artwork cache.
    artwork_path: Option<String>,
}

/// Sets a server song's cover from a local image (sent to the server) or a
/// link (fetched by the server), then caches the new cover here.
#[tauri::command]
pub async fn server_set_cover(track_id: String, source: CoverSource, cache: Cache<'_>) -> Result<ServerCoverResult, String> {
    check_track_id(&track_id)?;
    let active = cache.active()?;
    let url = format!("{}/api/tracks/{}/cover", active.url, track_id);
    let request = cache.http.put(url).bearer_auth(&active.token);

    let request = match source {
        CoverSource::File { path } => {
            let bytes = tokio::fs::read(&path)
                .await
                .map_err(|error| format!("Couldn't read the image: {}", error))?;

            if bytes.len() > music_core::cover::MAX_COVER_BYTES {
                return Err("That image is too large.".into());
            }

            request.body(bytes)
        }
        CoverSource::Url { url } => request.json(&serde_json::json!({ "url": url })),
    };

    let response = request.send().await.map_err(|_| "Couldn't reach the server.".to_string())?;
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_default();

    if !status.is_success() {
        return Err(body["error"]["message"].as_str().map(String::from).unwrap_or_else(|| describe_status(status, "cover")));
    }

    cache.forget_artwork(&track_id);
    let artwork_path = cache.artwork(&track_id, false).await?;

    Ok(ServerCoverResult { track: body, artwork_path })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_server_uris() {
        assert_eq!(parse_server_uri("musicserver:abc123.m4a"), Some(("abc123", "m4a")));
        assert_eq!(parse_server_uri("C:\\Music\\a.mp3"), None);
        assert_eq!(parse_server_uri("musicserver:../x.mp3"), None);
        assert_eq!(parse_server_uri("musicserver:abc"), None);
    }

    /// Against a running music-server whose library holds at least one song:
    /// MUSIC_TEST_SERVER=http://127.0.0.1:4613 MUSIC_TEST_TOKEN=<device token>
    /// cargo test -p music-player -- --ignored live_server
    #[test]
    #[ignore]
    fn live_server_round_trip() {
        let url = std::env::var("MUSIC_TEST_SERVER").expect("MUSIC_TEST_SERVER");
        let token = std::env::var("MUSIC_TEST_TOKEN").expect("MUSIC_TEST_TOKEN");
        let dir = std::env::temp_dir().join(format!("cache-live-{}", uuid_suffix()));

        tauri::async_runtime::block_on(async {
            let cache = Arc::new(ServerCache::in_dirs(&dir, dir.join("artwork")).unwrap());

            // Not connected: a clear error, not a hang.
            let offline = cache.resolve("musicserver:abc.mp3").await.unwrap_err();
            assert!(offline.contains("connection"), "{}", offline);

            *lock(&cache.active) = Some(Active { url: url.clone(), token: token.clone() });

            let listing: serde_json::Value = cache.http.get(format!("{}/api/library", url))
                .bearer_auth(&token).send().await.unwrap().json().await.unwrap();
            let track = &listing["tracks"][0];
            let id = track["id"].as_str().expect("the server library needs a song").to_string();
            let extension = track["uri"].as_str().unwrap().rsplit_once('.').unwrap().1.to_lowercase();
            let uri = format!("{}{}.{}", SERVER_URI_PREFIX, id, extension);

            // Two plays at once share one download.
            let (a, b) = tokio::join!(cache.resolve(&uri), cache.resolve(&uri));
            let (a, b) = (a.unwrap(), b.unwrap());
            assert_eq!(a, b);
            assert!(Path::new(&a).is_file());
            assert_eq!(cached_files(&cache.tracks_dir).len(), 1, "no stray partial files");

            // Local paths pass through untouched.
            assert_eq!(cache.resolve("C:/music/x.mp3").await.unwrap(), "C:/music/x.mp3");

            // The server's own bytes, unchanged.
            let original = cache.http.get(format!("{}/api/tracks/{}/file", url, id))
                .bearer_auth(&token).send().await.unwrap().bytes().await.unwrap();
            assert_eq!(fs::read(&a).unwrap(), original.to_vec());

            // A song without a cover: None, and remembered.
            let _ = cache.artwork(&id, false).await.unwrap();

            // Cached songs still play once the server is gone.
            *lock(&cache.active) = None;
            assert_eq!(cache.resolve(&uri).await.unwrap(), a);

            // A revoked/wrong token explains itself.
            *lock(&cache.active) = Some(Active { url: url.clone(), token: "wrong".into() });
            let error = cache.resolve(&format!("{}other.mp3", SERVER_URI_PREFIX)).await.unwrap_err();
            assert!(error.contains("paired"), "{}", error);
        });

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn smaller_copies_count_as_the_song_but_originals_come_first() {
        let dir = std::env::temp_dir().join(format!("cache-small-{}", uuid_suffix()));
        let cache = ServerCache::in_dirs(&dir, dir.join("artwork")).unwrap();
        fs::create_dir_all(&cache.tracks_dir).unwrap();

        let small = cache.tracks_dir.join("abc~s.m4a");
        fs::write(&small, vec![1u8; 10]).unwrap();
        assert_eq!(file_id(&small).as_deref(), Some("abc"));
        assert_eq!(ServerCache::saved_in(&cache.tracks_dir, "abc", "flac"), Some(small.clone()));

        // Pinning moves the smaller copy as it is.
        tauri::async_runtime::block_on(cache.pin("abc", "flac")).unwrap();
        assert!(cache.pinned_dir.join("abc~s.m4a").is_file());

        fs::write(cache.pinned_path("abc", "flac"), vec![1u8; 10]).unwrap();
        assert_eq!(ServerCache::saved_in(&cache.pinned_dir, "abc", "flac"), Some(cache.pinned_path("abc", "flac")));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn other_downloads_wait_while_a_song_is_waited_for() {
        let dir = std::env::temp_dir().join(format!("cache-turn-{}", uuid_suffix()));
        let cache = Arc::new(ServerCache::in_dirs(&dir, dir.join("artwork")).unwrap());

        tauri::async_runtime::block_on(async {
            let waiting = cache.mark_urgent("song");

            // The same song's work goes on.
            tokio::time::timeout(Duration::from_millis(100), cache.wait_turn("song")).await.unwrap();

            let other = {
                let cache = Arc::clone(&cache);
                tokio::spawn(async move { cache.wait_turn("other").await })
            };
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(!other.is_finished());

            drop(waiting);
            tokio::time::timeout(Duration::from_millis(500), other).await.unwrap().unwrap();
        });
    }

    #[test]
    fn pinning_moves_cached_songs_and_keeps_them_out_of_trimming() {
        let dir = std::env::temp_dir().join(format!("cache-pin-{}", uuid_suffix()));
        let cache = ServerCache::in_dirs(&dir, dir.join("artwork")).unwrap();
        fs::create_dir_all(&cache.tracks_dir).unwrap();
        fs::write(cache.track_path("abc", "mp3"), vec![1u8; 100]).unwrap();

        tauri::async_runtime::block_on(async {
            // Cached already: moved, not downloaded (there's no server).
            cache.pin("abc", "mp3").await.unwrap();
            assert!(cache.pinned_path("abc", "mp3").is_file());
            assert!(!cache.track_path("abc", "mp3").exists());

            // Playing it uses the kept copy.
            let path = cache.resolve("musicserver:abc.mp3").await.unwrap();
            assert_eq!(PathBuf::from(path), cache.pinned_path("abc", "mp3"));

            // Not cached and no connection: a clear error.
            assert!(cache.pin("missing", "mp3").await.is_err());
        });

        // Trimming the cache to nothing leaves kept songs alone.
        trim_cache(&cache.tracks_dir, 0, Path::new(""));
        assert!(cache.pinned_path("abc", "mp3").is_file());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ids_from_the_server_never_leave_the_cache_folders() {
        let dir = std::env::temp_dir().join(format!("cache-ids-{}", uuid_suffix()));
        let cache = ServerCache::in_dirs(&dir, dir.join("artwork")).unwrap();

        // A file next to the artwork folder that a crafted id would reach.
        fs::create_dir_all(&dir).unwrap();
        let victim = dir.join("victim.jpg");
        fs::write(&victim, b"keep me").unwrap();

        assert!(is_track_id("0123456789abcdef0123456789abcdef"));
        for bad in ["../victim", "x/../../victim", "..", "", "a b", "a\\b", &"a".repeat(65)] {
            assert!(!is_track_id(bad), "{:?}", bad);
            cache.forget_artwork(bad);
            assert!(tauri::async_runtime::block_on(cache.artwork(bad, false)).is_err());
        }
        cache.forget_artwork("x/../../victim");
        assert!(victim.is_file(), "nothing outside the artwork folder is touched");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn copied_back_songs_stay_inside_the_folder() {
        assert_eq!(safe_relative("Artist/Album/01 - Song.m4a"), Some(PathBuf::from("Artist/Album/01 - Song.m4a")));
        assert_eq!(safe_relative(&format!("Artist{}Song.mp3", char::from(92))), Some(PathBuf::from("Artist/Song.mp3")));
        assert_eq!(safe_relative("../escape.mp3"), None);
        assert_eq!(safe_relative("/etc/passwd"), None);
        assert_eq!(safe_relative(""), None);
    }

    #[test]
    fn trims_least_recently_used_first() {
        let dir = std::env::temp_dir().join(format!("cache-trim-{}", uuid_suffix()));
        fs::create_dir_all(&dir).unwrap();

        let old = dir.join("old.mp3");
        let mid = dir.join("mid.mp3");
        let new = dir.join("new.mp3");

        for (path, age) in [(&old, 300), (&mid, 200), (&new, 100)] {
            fs::write(path, vec![0u8; 100]).unwrap();
            let file = fs::File::options().write(true).open(path).unwrap();
            file.set_modified(SystemTime::now() - Duration::from_secs(age)).unwrap();
        }
        fs::write(dir.join("x.mp3.part"), vec![0u8; 1000]).unwrap();

        // Fits 2 of 3; the oldest goes, partial downloads don't count.
        trim_cache(&dir, 200, &new);
        assert!(!old.exists() && mid.exists() && new.exists());

        // `keep` survives even when it's the oldest.
        touch(&mid);
        trim_cache(&dir, 100, &new);
        assert!(new.exists() && !mid.exists());

        fs::remove_dir_all(&dir).unwrap();
    }
}
