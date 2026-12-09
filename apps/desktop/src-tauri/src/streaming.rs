//! Playing a server song while it downloads.
//!
//! A song still downloading is written to its partial file as usual. The
//! player reads that same file through a [`StreamReader`], which waits for
//! bytes that haven't arrived yet. So playback starts once the first bytes
//! are in, the song is still downloaded once, and it ends up in the cache
//! as before.

use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

/// A reader gives up when no new bytes arrive for this long.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// What the player opens: a file that's all here, or one still arriving.
pub enum Playable {
    File(String),
    Stream(Arc<Download>),
}

enum Progress {
    Running,
    Done,
    Failed(String),
}

struct State {
    written: u64,
    progress: Progress,
}

/// A song being downloaded to `partial`, `len` bytes in all, renamed to
/// `finished` once it's all there.
pub struct Download {
    partial: PathBuf,
    finished: PathBuf,
    len: u64,
    state: Mutex<State>,
    changed: Condvar,
}

impl Download {
    pub fn new(partial: PathBuf, finished: PathBuf, len: u64) -> Arc<Self> {
        Arc::new(Self {
            partial,
            finished,
            len,
            state: Mutex::new(State { written: 0, progress: Progress::Running }),
            changed: Condvar::new(),
        })
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `bytes` more are in the file (written and flushed).
    pub fn wrote(&self, bytes: u64) {
        self.state().written += bytes;
        self.changed.notify_all();
    }

    pub fn finish(&self) {
        self.state().progress = Progress::Done;
        self.changed.notify_all();
    }

    pub fn fail(&self, error: String) {
        self.state().progress = Progress::Failed(error);
        self.changed.notify_all();
    }

    /// Where the song is once it's all here.
    pub fn finished_path(&self) -> &Path {
        &self.finished
    }

    /// Waits for the download to end: true once the song is all at
    /// [`Self::finished_path`], false if it failed.
    pub fn wait_finished(&self) -> bool {
        let mut state = self.state();
        loop {
            match state.progress {
                Progress::Done => return true,
                Progress::Failed(_) => return false,
                Progress::Running => {}
            }
            state = self.changed.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    /// Like [`Self::wait_finished`], but gives up after `timeout`: `None` if
    /// it's still downloading by then.
    pub fn wait_finished_for(&self, timeout: Duration) -> Option<bool> {
        let (state, _) = self
            .changed
            .wait_timeout_while(self.state(), timeout, |state| matches!(state.progress, Progress::Running))
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match state.progress {
            Progress::Done => Some(true),
            Progress::Failed(_) => Some(false),
            Progress::Running => None,
        }
    }

    /// A reader of the song from its start. A reader already open keeps
    /// reading when the download ends and the file is renamed.
    pub fn reader(self: &Arc<Self>) -> io::Result<StreamReader> {
        // The rename is atomic: if the partial file is gone, the finished one is there.
        let file = File::open(&self.partial).or_else(|_| File::open(&self.finished))?;
        Ok(StreamReader { file, position: 0, download: Arc::clone(self) })
    }

    /// How many bytes from `position` on can be read now, waiting until
    /// there's at least one (0 at the end of the song).
    fn available_from(&self, position: u64) -> io::Result<u64> {
        let mut state = self.state();
        loop {
            if position >= self.len {
                return Ok(0);
            }
            if state.written > position {
                return Ok(state.written - position);
            }
            match &state.progress {
                Progress::Running => {}
                Progress::Done => return Ok(0),
                Progress::Failed(error) => return Err(io::Error::other(error.clone())),
            }

            let (next, timeout) = self
                .changed
                .wait_timeout(state, STALL_TIMEOUT)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
            if timeout.timed_out() && state.written <= position && matches!(state.progress, Progress::Running) {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "The song stopped downloading."));
            }
        }
    }
}

/// Reads a song as it downloads: reads past what's in wait for it.
pub struct StreamReader {
    file: File,
    position: u64,
    download: Arc<Download>,
}

impl Read for StreamReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let available = self.download.available_from(self.position)?;
        let wanted = buf.len().min(usize::try_from(available).unwrap_or(usize::MAX));
        let read = self.file.read(&mut buf[..wanted])?;
        self.position += read as u64;
        Ok(read)
    }
}

impl Seek for StreamReader {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let target = match to {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::End(offset) => self.download.len.checked_add_signed(offset),
            SeekFrom::Current(offset) => self.position.checked_add_signed(offset),
        }
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Seek before the start of the song."))?;

        // Moving within the file needs nothing there yet: reading does.
        self.file.seek(SeekFrom::Start(target))?;
        self.position = target;
        Ok(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn reads_wait_for_bytes_still_downloading() {
        let dir = std::env::temp_dir().join(format!("stream-{}-{}", std::process::id(), line!()));
        std::fs::create_dir_all(&dir).unwrap();
        let partial = dir.join("song.part");
        let data: Vec<u8> = (0..=255u8).cycle().take(10_000).collect();

        let mut file = File::create(&partial).unwrap();
        file.write_all(&data[..1000]).unwrap();
        file.flush().unwrap();
        let finished = dir.join("song.flac");
        let download = Download::new(partial.clone(), finished.clone(), data.len() as u64);
        download.wrote(1000);

        let mut reader = download.reader().unwrap();
        assert_eq!(reader.seek(SeekFrom::End(0)).unwrap(), 10_000);
        reader.seek(SeekFrom::Start(0)).unwrap();

        let writer = {
            let download = Arc::clone(&download);
            let data = data.clone();
            std::thread::spawn(move || {
                for chunk in data[1000..].chunks(3000) {
                    std::thread::sleep(Duration::from_millis(30));
                    file.write_all(chunk).unwrap();
                    file.flush().unwrap();
                    download.wrote(chunk.len() as u64);
                }
                drop(file);
                // Renamed while the reader has it open, as the cache does.
                std::fs::rename(&partial, &finished).unwrap();
                download.finish();
            })
        };

        let mut read = Vec::new();
        reader.read_to_end(&mut read).unwrap();
        assert_eq!(read, data);
        writer.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failed_download_ends_reads_with_its_error() {
        let dir = std::env::temp_dir().join(format!("stream-{}-{}", std::process::id(), line!()));
        std::fs::create_dir_all(&dir).unwrap();
        let partial = dir.join("song.part");
        File::create(&partial).unwrap();
        let download = Download::new(partial, dir.join("song.flac"), 100);
        let mut reader = download.reader().unwrap();

        download.fail("dropped".into());
        let error = reader.read(&mut [0u8; 10]).unwrap_err();
        assert_eq!(error.to_string(), "dropped");
        drop(reader);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

/// Real songs fed in at a slow link's speed: how long until they're playing.
/// STREAM_TEST_DIR=<folder of songs> cargo test -p music-player -- --ignored --nocapture streams_real_songs
#[cfg(test)]
mod live {
    use super::*;
    use rodio::{Decoder, Source};
    use std::{io::{BufReader, Write}, time::Instant};

    /// About what a home connection's upload gives (3.6 Mbit/s).
    const BYTES_PER_SECOND: usize = 450 * 1024;

    #[test]
    #[ignore]
    fn streams_real_songs() {
        let dir = PathBuf::from(std::env::var("STREAM_TEST_DIR").expect("STREAM_TEST_DIR"));
        let out = std::env::temp_dir().join(format!("stream-live-{}", std::process::id()));
        std::fs::create_dir_all(&out).unwrap();

        for entry in std::fs::read_dir(&dir).unwrap().flatten().take(6) {
            let data = std::fs::read(entry.path()).unwrap();
            let partial = out.join("song.part");
            let download = Download::new(partial.clone(), out.join("song.done"), data.len() as u64);
            let mut file = File::create(&partial).unwrap();
            let started = Instant::now();

            let writer = {
                let download = Arc::clone(&download);
                std::thread::spawn(move || {
                    for chunk in data.chunks(BYTES_PER_SECOND / 20) {
                        std::thread::sleep(Duration::from_millis(50));
                        file.write_all(chunk).unwrap();
                        file.flush().unwrap();
                        download.wrote(chunk.len() as u64);
                    }
                    download.finish();
                })
            };

            let reader = download.reader().unwrap();
            let decoder = Decoder::builder()
                .with_data(BufReader::new(reader))
                .with_byte_len(download.len())
                .with_seekable(false)
                .build()
                .unwrap();
            let opened = started.elapsed();
            let rate = decoder.sample_rate().get() as usize * decoder.channels().get() as usize;
            let total = decoder.total_duration();
            let mut decoder = decoder;
            // The first second of sound.
            for _ in 0..rate {
                decoder.next().unwrap();
            }
            let first_second = started.elapsed();
            // And the rest: none of it lost.
            let rest = decoder.by_ref().count();
            let decoded = Duration::from_secs_f64((rate + rest) as f64 / rate as f64);
            let whole = Duration::from_secs_f64(download.len() as f64 / BYTES_PER_SECOND as f64);

            println!(
                "{}: {:.1} MB, opened {:?}, first second of sound {:?}, whole file would take {:?}, length {:?}, decoded {:?}",
                entry.file_name().to_string_lossy(),
                download.len() as f64 / 1e6,
                opened,
                first_second,
                whole,
                total,
                decoded
            );
            drop(decoder);
            writer.join().unwrap();
            let _ = std::fs::remove_file(&partial);
        }
        let _ = std::fs::remove_dir_all(&out);
    }
}
