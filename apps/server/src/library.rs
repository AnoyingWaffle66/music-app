//! The server's song library: the tracks found in the library folder, kept
//! in memory and rescanned on demand, on start, and when files change.
//!
//! Tracks are sent to devices with `uri` set to the file's path relative to
//! the library folder (with `/`), so no server paths leak out and devices
//! can't depend on them.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, RwLock,
    },
    time::Duration,
};

use music_core::{library::{self as core_library, LibraryData}, track::Track};
use core_library::progress::{CallbackProgress, ScanProgress};
use notify::{RecursiveMode, Watcher};
use serde::Serialize;

use crate::now_ms;

/// Waits for file changes to settle before rescanning (a copy of an album
/// is many events).
const WATCH_DEBOUNCE: Duration = Duration::from_secs(3);

/// Files the server writes while receiving an upload; never scanned.
pub const UPLOAD_TEMP_PREFIX: &str = ".upload-";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryStatus {
    pub library_path: Option<String>,
    pub scanning: bool,
    pub progress: Option<ScanProgress>,
    pub track_count: usize,
    /// Unix ms of the last finished scan.
    pub scanned_at: Option<i64>,
    /// Why the last scan failed, if it did.
    pub error: Option<String>,
}

#[derive(Default)]
struct Snapshot {
    root: Option<PathBuf>,
    /// Scanner query results, with relative URIs.
    data: LibraryData,
    /// Track id → absolute path.
    paths: HashMap<String, PathBuf>,
    scanning: bool,
    progress: Option<(uuid::Uuid, ScanProgress)>,
    scanned_at: Option<i64>,
    error: Option<String>,
}

pub struct Library {
    snapshot: RwLock<Snapshot>,
    /// Owns the scanner database and its artwork cache.
    cache_dir: PathBuf,
    /// Set when another scan is wanted while one runs; it runs once more.
    rescan: AtomicBool,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    /// Told whenever the songs change (scan, upload, removal).
    on_change: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    on_progress: Mutex<Option<ProgressListener>>,
}

type ProgressListener = Box<dyn Fn(Option<ScanProgress>) + Send + Sync>;

/// `path` relative to `root`, with `/` separators.
pub fn relative_uri(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

impl Library {
    pub fn new(cache_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            snapshot: RwLock::new(Snapshot::default()),
            cache_dir,
            rescan: AtomicBool::new(false),
            watcher: Mutex::new(None),
            on_change: Mutex::new(None),
            on_progress: Mutex::new(None),
        })
    }

    /// Sets what to call when the songs change. Called without locks held.
    pub fn set_on_change(&self, callback: impl Fn() + Send + Sync + 'static) {
        *self.on_change.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::new(callback));
    }

    /// The listener receives ordered updates and must not call back into the library.
    pub fn set_on_progress(&self, callback: impl Fn(Option<ScanProgress>) + Send + Sync + 'static) {
        *self.on_progress.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Box::new(callback));
    }

    fn notify_progress(&self, progress: Option<ScanProgress>) {
        if let Some(callback) = self.on_progress.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_ref() {
            callback(progress);
        }
    }

    fn report_progress(&self, root: &Path, scan_id: uuid::Uuid, progress: Option<ScanProgress>) {
        let mut snapshot = self.write();
        if snapshot.root.as_deref() == Some(root)
            && (progress.is_some() || snapshot.progress.is_some_and(|(active, _)| active == scan_id))
        {
            snapshot.progress = progress.map(|progress| (scan_id, progress));
            self.notify_progress(progress);
        }
    }

    fn scan_path(&self, root: &Path) -> Result<LibraryData, String> {
        let scan_id = uuid::Uuid::new_v4();
        let reporter = CallbackProgress(|progress| self.report_progress(root, scan_id, Some(progress)));
        let result = core_library::scan_music_folder_with_progress(root, &self.cache_dir, None, &reporter);
        self.report_progress(root, scan_id, None);
        result
    }

    fn changed(&self) {
        let callback = self.on_change.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        if let Some(callback) = callback {
            callback();
        }
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, Snapshot> {
        self.snapshot.read().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, Snapshot> {
        self.snapshot.write().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn status(&self) -> LibraryStatus {
        let snapshot = self.read();

        LibraryStatus {
            library_path: snapshot.root.as_ref().map(|root| root.to_string_lossy().into_owned()),
            scanning: snapshot.scanning,
            progress: snapshot.progress.map(|(_, progress)| progress),
            track_count: snapshot.data.tracks.len(),
            scanned_at: snapshot.scanned_at,
            error: snapshot.error.clone(),
        }
    }

    pub fn tracks(&self) -> Vec<Track> {
        self.read().data.tracks.clone()
    }

    pub fn catalog(&self) -> LibraryData {
        self.read().data.clone()
    }

    pub fn root(&self) -> Option<PathBuf> {
        self.read().root.clone()
    }

    pub fn path_of(&self, id: &str) -> Option<PathBuf> {
        self.read().paths.get(id).cloned()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.read().paths.contains_key(id)
    }

    pub fn track(&self, id: &str) -> Option<Track> {
        self.read().data.tracks.iter().find(|track| track.id == id).cloned()
    }

    /// Points the library at `root` (None: no library) and whether to watch
    /// it, rescanning when the folder changed. Call within a Tokio runtime.
    pub fn configure(self: &Arc<Self>, root: Option<PathBuf>, watch: bool) {
        let changed = {
            let mut snapshot = self.write();
            let changed = snapshot.root != root;

            if changed {
                if snapshot.progress.is_some() {
                    self.notify_progress(None);
                }
                *snapshot = Snapshot { root: root.clone(), scanning: snapshot.scanning, ..Snapshot::default() };
            }

            changed
        };

        self.set_watch(if watch { root.clone() } else { None });

        if changed && root.is_some() {
            self.scan();
        }
    }

    /// Rescans in the background. A scan asked for while one runs makes it
    /// run once more when done, so the newest files are always picked up.
    pub fn scan(self: &Arc<Self>) {
        {
            let mut snapshot = self.write();

            if snapshot.root.is_none() {
                return;
            }

            if snapshot.scanning {
                self.rescan.store(true, Ordering::SeqCst);
                return;
            }

            snapshot.scanning = true;
        }

        let library = Arc::clone(self);
        tokio::spawn(async move { library.run_scans().await });
    }

    async fn run_scans(self: Arc<Self>) {
        loop {
            self.rescan.store(false, Ordering::SeqCst);

            let Some(root) = self.root() else {
                // The library was unset meanwhile.
                self.write().scanning = false;
                break;
            };
            let library = Arc::clone(&self);
            let scan_root = root.clone();

            let result = tokio::task::spawn_blocking(move || {
                library.scan_path(&scan_root)
            })
            .await
            .map_err(|error| error.to_string())
            .and_then(|result| result);

            {
                let mut snapshot = self.write();

                // The folder changed during the scan: its result is stale.
                if snapshot.root.as_ref() != Some(&root) {
                    self.rescan.store(true, Ordering::SeqCst);
                } else {
                    match result {
                        Ok(data) => {
                            Self::publish(&mut snapshot, &root, data);
                            println!("Library scanned: {} songs", snapshot.data.tracks.len());
                        }
                        Err(error) => {
                            eprintln!("Library scan failed: {}", error);
                            snapshot.error = Some(error);
                        }
                    }

                    snapshot.scanned_at = Some(now_ms());
                }

                if !self.rescan.load(Ordering::SeqCst) {
                    snapshot.scanning = false;
                    drop(snapshot);
                    self.changed();
                    break;
                }
            }
        }
    }

    /// Shows why the library folder isn't in use (as the status's error).
    pub fn set_problem(&self, problem: Option<String>) {
        self.write().error = problem;
        self.changed();
    }

    fn publish(snapshot: &mut Snapshot, root: &Path, mut data: LibraryData) {
        let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_owned());
        snapshot.paths = data.tracks.iter()
            .map(|track| (track.id.clone(), PathBuf::from(&track.uri)))
            .collect();
        for track in &mut data.tracks {
            track.uri = relative_uri(&canonical_root, Path::new(&track.uri));
            track.source_id = "server".into();
        }
        snapshot.data = data;
        snapshot.error = None;
    }

    fn refresh_catalog(&self, root: &Path) -> Option<()> {
        let data = match self.scan_path(root) {
            Ok(data) => data,
            Err(error) => {
                self.set_problem(Some(error));
                return None;
            }
        };
        {
            let mut snapshot = self.write();
            if snapshot.root.as_deref() != Some(root) {
                return None;
            }
            if snapshot.scanning {
                self.rescan.store(true, Ordering::SeqCst);
            }
            Self::publish(&mut snapshot, root, data);
        }
        self.changed();
        Some(())
    }

    /// Updates scanner queries after a song's file was moved away.
    pub fn remove(&self, _id: &str) {
        if let Some(root) = self.root() {
            self.refresh_catalog(&root);
        }
    }

    /// Indexes an uploaded, edited, or restored file and returns its listing entry.
    pub fn add_file(&self, path: &Path) -> Option<Track> {
        let root = self.root()?;
        let path = path.canonicalize().ok()?;
        self.refresh_catalog(&root)?;
        let snapshot = self.read();
        let id = snapshot.paths.iter().find_map(|(id, stored)| (stored == &path).then_some(id))?;
        snapshot.data.tracks.iter().find(|track| &track.id == id).cloned()
    }

    fn set_watch(self: &Arc<Self>, root: Option<PathBuf>) {
        let mut slot = self.watcher.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = None;

        let Some(root) = root else { return };

        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<()>();

        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            let Ok(event) = event else { return };

            use notify::{event::ModifyKind, EventKind};

            // Songs: any change to their contents or name. Folders: only being
            // added, removed or renamed (a moved album). Windows also reports
            // a folder as "modified" when a file in it is merely read, which
            // every scan does; reacting to that would rescan after each scan.
            let structural = matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
            );
            let content = !event.kind.is_access()
                && !matches!(event.kind, EventKind::Modify(ModifyKind::Metadata(_)));

            let relevant = event.paths.iter().any(|path| {
                let name = path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();

                if name.starts_with(UPLOAD_TEMP_PREFIX) {
                    false
                } else if core_library::is_supported_audio_file(path) || core_library::is_album_cover_file(path) {
                    content
                } else {
                    path.extension().is_none() && structural
                }
            });

            if relevant {
                let _ = sender.send(());
            }
        });

        let mut watcher = match watcher {
            Ok(watcher) => watcher,
            Err(error) => {
                eprintln!("Can't watch the library for changes: {}", error);
                return;
            }
        };

        if let Err(error) = watcher.watch(&root, RecursiveMode::Recursive) {
            eprintln!("Can't watch {}: {}", root.display(), error);
            return;
        }

        *slot = Some(watcher);

        // Ends when the watcher (and so the sender) is dropped.
        let library = Arc::downgrade(self);
        tokio::spawn(async move {
            while receiver.recv().await.is_some() {
                // Let the burst finish, then scan once.
                loop {
                    match tokio::time::timeout(WATCH_DEBOUNCE, receiver.recv()).await {
                        Ok(Some(())) => continue,
                        Ok(None) => return,
                        Err(_) => break,
                    }
                }

                match library.upgrade() {
                    Some(library) => library.scan(),
                    None => return,
                }
            }
        });
    }
}

/// A free path for `relative` under `root`: itself, or with " (2)", " (3)"…
/// before the extension when taken.
pub fn free_path(root: &Path, relative: &Path) -> PathBuf {
    let wanted = root.join(relative);

    if !wanted.exists() {
        return wanted;
    }

    let stem = wanted.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let extension = wanted.extension().map(|e| e.to_string_lossy().into_owned());
    let parent = wanted.parent().map(Path::to_path_buf).unwrap_or_else(|| root.to_path_buf());

    (2..)
        .map(|n| {
            let name = match &extension {
                Some(ext) => format!("{} ({}).{}", stem, n, ext),
                None => format!("{} ({})", stem, n),
            };
            parent.join(name)
        })
        .find(|candidate| !candidate.exists())
        .expect("some numbered name is free")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_uris_use_forward_slashes() {
        let root = Path::new("/music");
        assert_eq!(relative_uri(root, Path::new("/music/A/B/01 - x.m4a")), "A/B/01 - x.m4a");
    }

    #[test]
    fn free_paths_number_taken_names() {
        let root = std::env::temp_dir().join(format!("free-path-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("A")).unwrap();

        assert_eq!(free_path(&root, Path::new("A/x.mp3")), root.join("A/x.mp3"));
        std::fs::write(root.join("A/x.mp3"), b"").unwrap();
        assert_eq!(free_path(&root, Path::new("A/x.mp3")), root.join("A").join("x (2).mp3"));

        std::fs::remove_dir_all(root).unwrap();
    }
}
