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

use music_core::{library as core_library, track::Track};
use notify::{RecursiveMode, Watcher};
use serde::Serialize;

use crate::now_ms;

/// Waits for file changes to settle before rescanning (a copy of an album
/// is many events).
const WATCH_DEBOUNCE: Duration = Duration::from_secs(3);

/// How often the library folder is checked: a network drive can drop out
/// (a stale NFS mount) while the server runs.
const FOLDER_CHECK_INTERVAL: Duration = Duration::from_secs(30);
/// A check taking longer than this means the drive stopped answering.
const FOLDER_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// Files the server writes while receiving an upload; never scanned.
pub const UPLOAD_TEMP_PREFIX: &str = ".upload-";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryStatus {
    pub library_path: Option<String>,
    pub scanning: bool,
    pub track_count: usize,
    /// Unix ms of the last finished scan.
    pub scanned_at: Option<i64>,
    /// Why the last scan failed, if it did.
    pub error: Option<String>,
    /// Why the library folder can't be read right now (e.g. a network drive
    /// that dropped out), if it can't. The songs found before stay listed.
    pub folder_problem: Option<String>,
}

#[derive(Default)]
struct Snapshot {
    root: Option<PathBuf>,
    /// Sorted by title, with relative uris.
    tracks: Vec<Track>,
    /// Track id → absolute path.
    paths: HashMap<String, PathBuf>,
    scanning: bool,
    scanned_at: Option<i64>,
    error: Option<String>,
    folder_problem: Option<String>,
}

pub struct Library {
    snapshot: RwLock<Snapshot>,
    /// Where the scan index (unchanged files aren't re-read) is kept.
    index_path: PathBuf,
    /// Set when another scan is wanted while one runs; it runs once more.
    rescan: AtomicBool,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    /// Whether the folder is to be watched (see `configure`).
    watching: AtomicBool,
    /// A folder check is running (it may hang on a drive that stopped answering).
    checking: Arc<AtomicBool>,
    /// Told whenever the songs change (scan, upload, removal).
    on_change: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

/// `path` relative to `root`, with `/` separators.
pub fn relative_uri(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

fn by_title(tracks: &mut [Track]) {
    tracks.sort_by_cached_key(|track| track.title.to_lowercase());
}

impl Library {
    pub fn new(index_path: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            snapshot: RwLock::new(Snapshot::default()),
            index_path,
            rescan: AtomicBool::new(false),
            watcher: Mutex::new(None),
            watching: AtomicBool::new(false),
            checking: Arc::new(AtomicBool::new(false)),
            on_change: Mutex::new(None),
        })
    }

    /// Sets what to call when the songs change. Called without locks held.
    pub fn set_on_change(&self, callback: impl Fn() + Send + Sync + 'static) {
        *self.on_change.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::new(callback));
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
            track_count: snapshot.tracks.len(),
            scanned_at: snapshot.scanned_at,
            error: snapshot.error.clone(),
            folder_problem: snapshot.folder_problem.clone(),
        }
    }

    pub fn tracks(&self) -> Vec<Track> {
        self.read().tracks.clone()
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
        self.read().tracks.iter().find(|track| track.id == id).cloned()
    }

    /// Points the library at `root` (None: no library) and whether to watch
    /// it, rescanning when the folder changed. Call within a Tokio runtime.
    pub fn configure(self: &Arc<Self>, root: Option<PathBuf>, watch: bool) {
        let changed = {
            let mut snapshot = self.write();
            let changed = snapshot.root != root;

            if changed {
                *snapshot = Snapshot { root: root.clone(), scanning: snapshot.scanning, ..Snapshot::default() };
            }

            changed
        };

        self.watching.store(watch, Ordering::SeqCst);
        self.set_watch(if watch { root.clone() } else { None });

        if changed && root.is_some() {
            self.scan();
        }
    }

    /// Checks the library folder now and then from here on, so a drive that
    /// drops out is reported, and picked up again once it's back. Call
    /// within a Tokio runtime.
    pub fn start_folder_checks(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);

        tokio::spawn(async move {
            loop {
                let Some(library) = weak.upgrade() else { return };
                library.check_folder().await;
                drop(library);

                tokio::time::sleep(FOLDER_CHECK_INTERVAL).await;
            }
        });
    }

    /// Whether the library folder can be read; follows it dropping out and
    /// coming back.
    pub async fn check_folder(self: &Arc<Self>) {
        let Some(root) = self.root() else { return };
        let not_answering = || {
            format!(
                "The music folder {} isn't answering. If it's on a network drive, check the drive on the server.",
                root.display()
            )
        };

        // A hung drive keeps its check's thread stuck: don't pile up more.
        if self.checking.swap(true, Ordering::SeqCst) {
            self.set_folder_problem(&root, Some(not_answering()));
            return;
        }

        let checking = Arc::clone(&self.checking);
        let path = root.clone();
        let check = tokio::task::spawn_blocking(move || {
            let problem = core_library::folder_problem(&path);
            checking.store(false, Ordering::SeqCst);
            problem
        });

        let problem = match tokio::time::timeout(FOLDER_CHECK_TIMEOUT, check).await {
            Ok(Ok(problem)) => problem,
            Ok(Err(_)) => {
                self.checking.store(false, Ordering::SeqCst);
                return;
            }
            Err(_) => Some(not_answering()),
        };

        self.set_folder_problem(&root, problem);
    }

    fn set_folder_problem(self: &Arc<Self>, root: &Path, problem: Option<String>) {
        let recovered = {
            let mut snapshot = self.write();

            if snapshot.root.as_deref() != Some(root) || snapshot.folder_problem == problem {
                return;
            }

            match &problem {
                Some(problem) => eprintln!("Library folder unreachable: {}", problem),
                None => println!("Library folder reachable again: {}", root.display()),
            }

            let recovered = snapshot.folder_problem.is_some() && problem.is_none();
            snapshot.folder_problem = problem;
            recovered
        };

        if recovered {
            // The old watch was on the drive that dropped out.
            if self.watching.load(Ordering::SeqCst) {
                self.set_watch(Some(root.to_path_buf()));
            }
            self.scan();
        }

        self.changed();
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
            let index_path = self.index_path.clone();
            let scan_root = root.clone();

            let result = tokio::task::spawn_blocking(move || {
                core_library::scan_music_folder(scan_root.to_string_lossy().into_owned(), index_path)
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
                        Ok(tracks) => {
                            snapshot.paths = tracks
                                .iter()
                                .map(|track| (track.id.clone(), PathBuf::from(&track.uri)))
                                .collect();
                            snapshot.tracks = tracks
                                .into_iter()
                                .map(|mut track| {
                                    track.uri = relative_uri(&root, Path::new(&track.uri));
                                    track.source_id = "server".into();
                                    track
                                })
                                .collect();
                            snapshot.error = None;
                            println!("Library scanned: {} songs", snapshot.tracks.len());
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

    /// Takes a song out of the library (its file was moved away).
    pub fn remove(&self, id: &str) {
        let mut snapshot = self.write();
        snapshot.tracks.retain(|track| track.id != id);
        snapshot.paths.remove(id);
        drop(snapshot);
        self.changed();
    }

    /// Adds a file just placed in the library (an upload) without a full
    /// rescan. Returns its track with a relative uri.
    pub fn add_file(&self, path: &Path) -> Option<Track> {
        let mut track = core_library::create_track(path)?;
        let mut snapshot = self.write();
        let root = snapshot.root.clone()?;

        track.uri = relative_uri(&root, path);
        track.source_id = "server".into();

        snapshot.tracks.retain(|existing| existing.id != track.id);
        snapshot.tracks.push(track.clone());
        by_title(&mut snapshot.tracks);
        snapshot.paths.insert(track.id.clone(), path.to_path_buf());

        // A scan that's running may have walked past this file already.
        if snapshot.scanning {
            self.rescan.store(true, Ordering::SeqCst);
        }

        drop(snapshot);
        self.changed();

        Some(track)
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
                } else if core_library::is_supported_audio_file(path) {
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
