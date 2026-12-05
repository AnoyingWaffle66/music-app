//! Lighter copies of covers and songs, for devices on a slow link: small
//! cover thumbnails, and songs converted to 128 kbps AAC (with ffmpeg,
//! when the server has it). Both are made once and kept on disk.

use std::{
    collections::HashMap,
    env,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ImageReader};
use tokio::sync::Semaphore;

// ---------- Cover thumbnails ----------

/// Thumbnail edges a device may ask for; others round up to the next.
const THUMBNAIL_SIZES: [u32; 3] = [128, 256, 512];
const THUMBNAIL_QUALITY: u8 = 82;

/// The supported edge for a requested one: the next size up, else the largest.
pub fn thumbnail_size(requested: u32) -> u32 {
    THUMBNAIL_SIZES
        .iter()
        .copied()
        .find(|&size| size >= requested)
        .unwrap_or(THUMBNAIL_SIZES[THUMBNAIL_SIZES.len() - 1])
}

/// A JPEG of `cover` (a cached cover named by its content hash) fitting
/// `size`×`size`, kept in `thumbs/` beside it. The cover itself when it's
/// already that small. Blocking.
pub fn thumbnail(cover: &Path, size: u32) -> Result<PathBuf, String> {
    let stem = cover
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| "The cover has no name.".to_string())?;
    let dir = cover.parent().unwrap_or(Path::new(".")).join("thumbs");
    let target = dir.join(format!("{stem}-{size}.jpg"));
    if target.is_file() {
        return Ok(target);
    }

    let bytes = std::fs::read(cover).map_err(|error| format!("Couldn't read the cover: {error}"))?;
    let image = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|error| error.to_string())?
        .decode()
        .map_err(|error| format!("Couldn't read the cover: {error}"))?;

    if image.width() <= size && image.height() <= size {
        return Ok(cover.to_path_buf());
    }

    let small = image.resize(size, size, FilterType::Triangle).to_rgb8();
    let mut encoded = Vec::new();
    JpegEncoder::new_with_quality(&mut encoded, THUMBNAIL_QUALITY)
        .encode_image(&small)
        .map_err(|error| format!("Couldn't shrink the cover: {error}"))?;

    std::fs::create_dir_all(&dir).map_err(|error| format!("Couldn't create {}: {error}", dir.display()))?;
    let temp = dir.join(format!(".{stem}-{size}.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&temp, &encoded).map_err(|error| format!("Couldn't save the thumbnail: {error}"))?;
    if let Err(error) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        if !target.is_file() {
            return Err(format!("Couldn't save the thumbnail: {error}"));
        }
    }
    Ok(target)
}

// ---------- Smaller songs ----------

/// The bitrate of converted songs.
const SMALL_BITRATE_KBPS: u64 = 128;
/// Songs at or under this are sent as they are: converting wouldn't save much.
const KEEP_UNDER_KBPS: u64 = 192;
/// Conversions running at once; the rest wait.
const PARALLEL_CONVERSIONS: usize = 2;
/// A song taking longer than this to convert is sent as it is.
const CONVERSION_TIMEOUT: Duration = Duration::from_secs(300);
/// Converted songs kept, the least recently sent removed above it.
const CACHE_LIMIT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// What `/file?quality=small` sends: the converted copy, or the song itself.
pub enum SmallSong {
    Converted(PathBuf),
    Original,
}

pub struct Transcoder {
    dir: PathBuf,
    slots: Semaphore,
    /// One lock per song being converted, so asking twice converts once.
    converting: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
}

impl Transcoder {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            slots: Semaphore::new(PARALLEL_CONVERSIONS),
            converting: Mutex::new(HashMap::new()),
        }
    }

    /// Whether songs can be converted here (ffmpeg is installed).
    pub fn available() -> bool {
        ffmpeg().is_some()
    }

    /// A smaller copy of the song at `path`, made on first use. `duration`
    /// (seconds) tells whether the song is already small enough.
    pub async fn small(&self, path: &Path, duration: Option<f64>) -> SmallSong {
        let Some(ffmpeg) = ffmpeg() else { return SmallSong::Original };
        let Ok(metadata) = tokio::fs::metadata(path).await else { return SmallSong::Original };

        if let Some(seconds) = duration.filter(|seconds| *seconds > 0.0) {
            let kbps = (metadata.len() as f64 * 8.0 / seconds / 1000.0) as u64;
            if kbps <= KEEP_UNDER_KBPS {
                return SmallSong::Original;
            }
        }

        // Named by the song's path, size and time: an edited song gets a new copy.
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map_or(0, |time| time.as_millis());
        let key = blake3::hash(format!("{}\n{}\n{}", path.display(), metadata.len(), modified).as_bytes());
        let target = self.dir.join(format!("{}.m4a", &key.to_hex()[..32]));

        let lock = {
            let mut converting = self.converting.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            converting.entry(target.clone()).or_default().clone()
        };
        let _converting = lock.lock().await;

        let result = if target.is_file() {
            touch(&target);
            SmallSong::Converted(target.clone())
        } else {
            match self.convert(&ffmpeg, path, &target).await {
                Ok(()) => {
                    let dir = self.dir.clone();
                    tokio::task::spawn_blocking(move || trim(&dir, CACHE_LIMIT_BYTES));
                    SmallSong::Converted(target.clone())
                }
                Err(error) => {
                    eprintln!("Couldn't convert {}: {}", path.display(), error);
                    SmallSong::Original
                }
            }
        };

        self.converting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&target);
        result
    }

    async fn convert(&self, ffmpeg: &Path, source: &Path, target: &Path) -> Result<(), String> {
        let _slot = self.slots.acquire().await.map_err(|error| error.to_string())?;
        tokio::fs::create_dir_all(&self.dir)
            .await
            .map_err(|error| format!("Couldn't create {}: {error}", self.dir.display()))?;

        let partial = target.with_extension(format!("{}.part.m4a", uuid::Uuid::new_v4()));
        let mut command = tokio::process::Command::new(ffmpeg);
        command
            .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"])
            .arg(source)
            .args(["-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a"])
            .arg(format!("{SMALL_BITRATE_KBPS}k"))
            // Index first, so players can start and seek before the end arrives.
            .args(["-movflags", "+faststart", "-f", "mp4"])
            .arg(&partial)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let output = match tokio::time::timeout(CONVERSION_TIMEOUT, command.output()).await {
            Ok(Ok(output)) => output,
            Ok(Err(error)) => return Err(format!("Couldn't start ffmpeg: {error}")),
            Err(_) => {
                let _ = tokio::fs::remove_file(&partial).await;
                return Err("ffmpeg took too long".into());
            }
        };

        if !output.status.success() {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        tokio::fs::rename(&partial, target).await.map_err(|error| {
            let _ = std::fs::remove_file(&partial);
            format!("Couldn't save the converted song: {error}")
        })
    }
}

fn ffmpeg() -> Option<PathBuf> {
    let name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    env::split_paths(&env::var_os("PATH")?)
        .chain(["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"].map(PathBuf::from))
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

/// Marks a converted song as just used, for [`trim`].
fn touch(path: &Path) {
    if let Ok(file) = std::fs::File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Removes the least recently used converted songs above `limit` bytes.
fn trim(dir: &Path, limit: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".m4a"))
        .filter(|entry| !entry.file_name().to_string_lossy().contains(".part"))
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            Some((metadata.modified().ok()?, metadata.len(), entry.path()))
        })
        .collect();

    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    files.sort_by_key(|(modified, _, _)| *modified);
    for (_, size, path) in files {
        if total <= limit {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnail_sizes_round_up() {
        assert_eq!(thumbnail_size(1), 128);
        assert_eq!(thumbnail_size(128), 128);
        assert_eq!(thumbnail_size(129), 256);
        assert_eq!(thumbnail_size(300), 512);
        assert_eq!(thumbnail_size(4000), 512);
    }

    #[test]
    fn thumbnails_shrink_big_covers_and_keep_small_ones() {
        let dir = env::temp_dir().join(format!("music-thumbs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let big = dir.join("big.png");
        image::RgbImage::from_pixel(1000, 800, image::Rgb([200, 30, 30])).save(&big).unwrap();
        let thumb = thumbnail(&big, 256).unwrap();
        assert_eq!(thumb, dir.join("thumbs").join("big-256.jpg"));
        let small = image::open(&thumb).unwrap();
        assert_eq!((small.width(), small.height()), (256, 205));
        // Made once.
        assert_eq!(thumbnail(&big, 256).unwrap(), thumb);

        let tiny = dir.join("tiny.png");
        image::RgbImage::from_pixel(100, 100, image::Rgb([0, 0, 0])).save(&tiny).unwrap();
        assert_eq!(thumbnail(&tiny, 256).unwrap(), tiny);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trim_removes_the_oldest_first() {
        let dir = env::temp_dir().join(format!("music-trim-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        for (index, name) in ["old.m4a", "mid.m4a", "new.m4a"].iter().enumerate() {
            let path = dir.join(name);
            std::fs::write(&path, vec![0u8; 100]).unwrap();
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1000 + index as u64)).unwrap();
        }
        trim(&dir, 200);
        assert!(!dir.join("old.m4a").exists());
        assert!(dir.join("mid.m4a").exists() && dir.join("new.m4a").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
