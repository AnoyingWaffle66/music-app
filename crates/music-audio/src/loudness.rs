//! How loud each song is (EBU R128 integrated loudness), for volume
//! normalization. Songs are measured on a background thread, by decoding the
//! whole file, and the results are kept in a file (`loudness.json` in the
//! app's data) so each song is measured once.

use ebur128::{EbuR128, Mode};
use serde::{Deserialize, Serialize};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as DecodeError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

/// The most normalization may turn a song up or down, in dB.
const MAX_BOOST_DB: f64 = 12.0;
const MAX_CUT_DB: f64 = 15.0;
/// Turning a song up stops where its loudest peak reaches this (−1 dBFS).
const PEAK_CEILING_DB: f64 = -1.0;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Loudness {
    /// Integrated loudness in LUFS; −∞ (stored as null) for silence.
    #[serde(with = "finite_or_null")]
    pub integrated_lufs: f64,
    /// The loudest sample, linear (1.0 = full scale).
    pub sample_peak: f64,
}

/// JSON has no −∞: silence is stored as null.
mod finite_or_null {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
        if value.is_finite() { serializer.serialize_f64(*value) } else { serializer.serialize_none() }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
        Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(f64::NEG_INFINITY))
    }
}

/// The gain, in dB, that brings a song to `target_lufs`: within limits, and
/// never turned up so far that its peaks would clip.
pub fn normalization_gain_db(loudness: &Loudness, target_lufs: f64) -> f64 {
    if !loudness.integrated_lufs.is_finite() {
        return 0.0;
    }
    let gain = (target_lufs - loudness.integrated_lufs).clamp(-MAX_CUT_DB, MAX_BOOST_DB);
    if gain <= 0.0 || loudness.sample_peak <= 0.0 {
        return gain;
    }
    let headroom = PEAK_CEILING_DB - 20.0 * loudness.sample_peak.log10();
    gain.min(headroom.max(0.0))
}

/// Measures a whole file.
pub fn measure(path: &Path) -> Result<Loudness, String> {
    let text = |error: DecodeError| error.to_string();
    let file = File::open(path).map_err(|error| error.to_string())?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|extension| extension.to_str()) {
        hint.with_extension(extension);
    }
    let mut format = symphonia::default::get_probe()
        .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(text)?
        .format;
    let track = format
        .tracks()
        .iter()
        .find(|track| track.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("The file has no audio")?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(text)?;

    let mut meter: Option<(EbuR128, usize)> = None;
    let mut samples: Option<SampleBuffer<f32>> = None;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            // The end of the file.
            Err(DecodeError::IoError(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(DecodeError::ResetRequired) => break,
            Err(error) => return Err(error.to_string()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            // A damaged packet: skipped, as a player would.
            Err(DecodeError::DecodeError(_)) => continue,
            Err(error) => return Err(error.to_string()),
        };

        let spec = *decoded.spec();
        let channels = spec.channels.count();
        if meter.is_none() {
            let created = EbuR128::new(channels as u32, spec.rate, Mode::I | Mode::SAMPLE_PEAK)
                .map_err(|error| error.to_string())?;
            meter = Some((created, channels));
        }
        let Some((meter, meter_channels)) = meter.as_mut() else { continue };
        // A change of channel count mid-file (rare) can't be measured on: skipped.
        if channels != *meter_channels {
            continue;
        }
        if samples.as_ref().is_none_or(|buffer| buffer.capacity() < decoded.capacity() * channels) {
            samples = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let Some(buffer) = samples.as_mut() else { continue };
        buffer.copy_interleaved_ref(decoded);
        meter.add_frames_f32(buffer.samples()).map_err(|error| error.to_string())?;
    }

    let (meter, channels) = meter.ok_or("The file has no audio")?;
    let integrated_lufs = meter.loudness_global().map_err(|error| error.to_string())?;
    let mut sample_peak = 0f64;
    for channel in 0..channels as u32 {
        sample_peak = sample_peak.max(meter.sample_peak(channel).map_err(|error| error.to_string())?);
    }
    Ok(Loudness { integrated_lufs, sample_peak })
}

/// Identifies a file by its path and size: a different song saved at the
/// same path (a re-download) gets measured again.
///
/// Not by when it was modified: the song cache marks a file as just used by
/// setting that time each time it plays (`touch` in server_cache.rs), which
/// would have every play measure the song again.
fn cache_key(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    let mut hasher = blake3::Hasher::new();
    hasher.update(path.to_string_lossy().as_bytes());
    hasher.update(&metadata.len().to_le_bytes());
    Some(hasher.finalize().to_hex()[..32].to_string())
}

type Done = Box<dyn FnOnce(Option<Loudness>) + Send>;

/// The cache is written at most this often while measuring (a whole library
/// is thousands of songs), and once nothing is left to measure.
const SAVE_INTERVAL: Duration = Duration::from_secs(10);

struct Job {
    path: PathBuf,
    done: Option<Done>,
}

/// What waits to be measured, most urgent first.
#[derive(Default)]
struct Queues {
    /// A song about to play, waiting on it.
    now: VecDeque<Job>,
    /// The next songs in the queue.
    soon: VecDeque<Job>,
    /// The rest of the library.
    background: VecDeque<Job>,
}

impl Queues {
    fn pop(&mut self) -> Option<Job> {
        self.now.pop_front().or_else(|| self.soon.pop_front()).or_else(|| self.background.pop_front())
    }

    fn contains(&self, path: &Path) -> bool {
        [&self.now, &self.soon, &self.background]
            .into_iter()
            .any(|queue| queue.iter().any(|job| job.path == path))
    }

    fn add_now(&mut self, job: Job) {
        // Moved up rather than measured twice.
        for queue in [&mut self.soon, &mut self.background] {
            queue.retain(|other| other.path != job.path);
        }
        self.now.push_front(job);
    }

    fn add_soon(&mut self, path: PathBuf) {
        self.background.retain(|job| job.path != path);
        if !self.contains(&path) {
            self.soon.push_back(Job { path, done: None });
        }
    }

    fn set_background(&mut self, paths: impl IntoIterator<Item = PathBuf>) {
        self.background.clear();
        for path in paths {
            if !self.contains(&path) {
                self.background.push_back(Job { path, done: None });
            }
        }
    }
}

struct State {
    cache: HashMap<String, Loudness>,
    queues: Queues,
    /// Measurements not saved yet.
    unsaved: bool,
}

struct Shared {
    state: Mutex<State>,
    work: Condvar,
    /// Where the cache is saved; `None` keeps it in memory only.
    file: Option<PathBuf>,
}

fn lock(shared: &Shared) -> MutexGuard<'_, State> {
    shared.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Measures songs one at a time on its own thread. Cheap to clone.
#[derive(Clone)]
pub struct LoudnessAnalyzer(Arc<Shared>);

impl LoudnessAnalyzer {
    /// `file` is where measurements are kept between runs.
    pub fn new(file: Option<PathBuf>) -> Self {
        let cache = file
            .as_deref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();

        let shared = Arc::new(Shared {
            state: Mutex::new(State { cache, queues: Queues::default(), unsaved: false }),
            work: Condvar::new(),
            file,
        });

        let worker = Arc::clone(&shared);
        thread::Builder::new()
            .name("loudness".into())
            .spawn(move || run(&worker))
            .expect("Failed to start the loudness thread");

        Self(shared)
    }

    /// The song's loudness, if it was measured already.
    pub fn lookup(&self, path: &Path) -> Option<Loudness> {
        let key = cache_key(path)?;
        lock(&self.0).cache.get(&key).copied()
    }

    /// Measures `path` before anything else waiting, then calls `done`
    /// (with `None` if it can't be measured).
    pub fn analyze_now(&self, path: PathBuf, done: impl FnOnce(Option<Loudness>) + Send + 'static) {
        lock(&self.0).queues.add_now(Job { path, done: Some(Box::new(done)) });
        self.0.work.notify_one();
    }

    /// Measures `paths` (the next songs to play) before the rest of the
    /// library, skipping songs measured already.
    pub fn analyze_soon(&self, paths: Vec<PathBuf>) {
        let mut state = lock(&self.0);
        for path in paths {
            if !is_known(&state, &path) {
                state.queues.add_soon(path);
            }
        }
        self.0.work.notify_one();
    }

    /// Measures `paths` when there's nothing more urgent, skipping songs
    /// measured already. Replaces the songs given last time.
    pub fn analyze_in_background(&self, paths: Vec<PathBuf>) {
        // Each key reads the file's size: done before locking, so a song
        // starting meanwhile isn't kept waiting.
        let keyed: Vec<(Option<String>, PathBuf)> = paths.into_iter().map(|path| (cache_key(&path), path)).collect();
        let mut state = lock(&self.0);
        let unknown: Vec<PathBuf> = keyed
            .into_iter()
            .filter(|(key, _)| key.as_ref().is_none_or(|key| !state.cache.contains_key(key)))
            .map(|(_, path)| path)
            .collect();
        state.queues.set_background(unknown);
        self.0.work.notify_one();
    }

    /// Stops measuring the library (songs about to play still are).
    pub fn clear_background(&self) {
        let mut state = lock(&self.0);
        state.queues.background.clear();
        state.queues.soon.clear();
    }

    /// How many songs of the library are left to measure.
    pub fn backlog(&self) -> usize {
        let state = lock(&self.0);
        state.queues.soon.len() + state.queues.background.len()
    }
}

fn is_known(state: &State, path: &Path) -> bool {
    cache_key(path).is_some_and(|key| state.cache.contains_key(&key))
}

fn run(shared: &Shared) {
    let mut last_save = Instant::now();
    loop {
        let job = {
            let mut state = lock(shared);
            loop {
                if let Some(job) = state.queues.pop() {
                    break job;
                }
                // Nothing left: a good time to save.
                if state.unsaved {
                    state.unsaved = false;
                    let bytes = serde_json::to_vec(&state.cache);
                    drop(state);
                    if let (Some(file), Ok(bytes)) = (&shared.file, bytes) {
                        save(file, &bytes);
                    }
                    last_save = Instant::now();
                    state = lock(shared);
                    continue;
                }
                state = shared.work.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        };

        let key = cache_key(&job.path);
        let known = key.as_ref().and_then(|key| lock(shared).cache.get(key).copied());
        let result = known.or_else(|| {
            let measured = measure(&job.path).ok()?;
            if let Some(key) = key {
                let mut state = lock(shared);
                state.cache.insert(key, measured);
                state.unsaved = true;
                if shared.file.is_some() && last_save.elapsed() >= SAVE_INTERVAL {
                    state.unsaved = false;
                    let bytes = serde_json::to_vec(&state.cache);
                    drop(state);
                    if let (Some(file), Ok(bytes)) = (&shared.file, bytes) {
                        save(file, &bytes);
                    }
                    last_save = Instant::now();
                }
            }
            Some(measured)
        });

        if let Some(done) = job.done {
            done(result);
        }
    }
}

/// Written beside and renamed over, so a crash mid-write can't lose the cache.
fn save(file: &Path, bytes: &[u8]) {
    let temporary = file.with_extension("json.tmp");
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&temporary, bytes).is_ok() {
        let _ = std::fs::rename(&temporary, file);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::mpsc;
    use std::time::Duration;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("loudness-{}-{}", std::process::id(), name));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A 16-bit stereo WAV of a 1 kHz sine at `amplitude`, `seconds` long.
    fn write_wav(path: &Path, amplitude: f64, seconds: u32) {
        let rate = 48_000u32;
        let frames = rate * seconds;
        let data_len = frames * 4;
        let mut bytes = Vec::with_capacity(44 + data_len as usize);
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&rate.to_le_bytes());
        bytes.extend_from_slice(&(rate * 4).to_le_bytes());
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            let value = amplitude * (2.0 * std::f64::consts::PI * 1000.0 * f64::from(i) / f64::from(rate)).sin();
            let sample = (value * f64::from(i16::MAX)) as i16;
            bytes.extend_from_slice(&sample.to_le_bytes());
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        File::create(path).unwrap().write_all(&bytes).unwrap();
    }

    #[test]
    fn measures_a_sine() {
        let dir = temp_dir("sine");
        let path = dir.join("sine.wav");
        // A full-scale 1 kHz sine in one channel is −3.01 LUFS by definition;
        // the second channel adds 3.01 back, so −20 dBFS in both is −20 LUFS.
        write_wav(&path, 0.1, 5);
        let loudness = measure(&path).unwrap();
        assert!((loudness.integrated_lufs + 20.0).abs() < 0.3, "{} LUFS", loudness.integrated_lufs);
        assert!((loudness.sample_peak - 0.1).abs() < 0.01);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn gain_reaches_the_target_within_limits() {
        let quiet_peaks = |lufs| Loudness { integrated_lufs: lufs, sample_peak: 0.1 };
        assert_eq!(normalization_gain_db(&quiet_peaks(-8.0), -14.0), -6.0);
        assert_eq!(normalization_gain_db(&quiet_peaks(-20.0), -14.0), 6.0);
        assert_eq!(normalization_gain_db(&quiet_peaks(-60.0), -14.0), MAX_BOOST_DB);
        assert_eq!(normalization_gain_db(&quiet_peaks(10.0), -14.0), -MAX_CUT_DB);
        assert_eq!(normalization_gain_db(&quiet_peaks(f64::NEG_INFINITY), -14.0), 0.0);
    }

    #[test]
    fn gain_stops_short_of_clipping_peaks() {
        // Peaks at −3 dBFS leave 2 dB before −1 dBFS.
        let peaky = Loudness { integrated_lufs: -24.0, sample_peak: 10f64.powf(-3.0 / 20.0) };
        assert!((normalization_gain_db(&peaky, -14.0) - 2.0).abs() < 1e-9);
        // Already at full scale: left as it is, not turned down.
        let full = Loudness { integrated_lufs: -24.0, sample_peak: 1.0 };
        assert_eq!(normalization_gain_db(&full, -14.0), 0.0);
    }

    #[test]
    fn measurements_are_saved_and_read_back() {
        let dir = temp_dir("cache");
        let song = dir.join("song.wav");
        let cache = dir.join("loudness.json");
        write_wav(&song, 0.2, 1);

        let analyzer = LoudnessAnalyzer::new(Some(cache.clone()));
        let (sender, receiver) = mpsc::channel();
        analyzer.analyze_now(song.clone(), move |loudness| sender.send(loudness).unwrap());
        let measured = receiver.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();
        assert_eq!(analyzer.lookup(&song), Some(measured));

        // Saved once there's nothing left to measure, just after `done`.
        let saved = (0..200).any(|_| {
            std::thread::sleep(Duration::from_millis(10));
            LoudnessAnalyzer::new(Some(cache.clone())).lookup(&song) == Some(measured)
        });
        assert!(saved);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_song_marked_as_used_stays_measured() {
        let dir = temp_dir("touched");
        let song = dir.join("song.wav");
        write_wav(&song, 0.2, 1);

        let analyzer = LoudnessAnalyzer::new(None);
        let (sender, receiver) = mpsc::channel();
        analyzer.analyze_now(song.clone(), move |loudness| sender.send(loudness).unwrap());
        receiver.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();

        // What the song cache does each time a song plays.
        let file = File::options().write(true).open(&song).unwrap();
        file.set_modified(std::time::SystemTime::now() + Duration::from_secs(60)).unwrap();
        drop(file);

        assert!(analyzer.lookup(&song).is_some());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn songs_about_to_play_go_before_the_library() {
        let path = |name: &str| PathBuf::from(name);
        let mut queues = Queues::default();
        queues.set_background(["a", "b", "c", "d"].map(path));
        queues.add_soon(path("c"));
        queues.add_now(Job { path: path("d"), done: None });
        // Already queued (as soon): not queued twice.
        queues.set_background(["a", "b", "c", "d"].map(path));

        let order: Vec<PathBuf> = std::iter::from_fn(|| queues.pop()).map(|job| job.path).collect();
        assert_eq!(order, ["d", "c", "a", "b"].map(path));
    }

    #[test]
    fn silence_round_trips_through_json() {
        let silent = Loudness { integrated_lufs: f64::NEG_INFINITY, sample_peak: 0.0 };
        let json = serde_json::to_string(&silent).unwrap();
        assert_eq!(serde_json::from_str::<Loudness>(&json).unwrap(), silent);
    }
}
