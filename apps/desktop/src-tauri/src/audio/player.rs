
// rodio renamed `Sink` to `Player`; the alias avoids a clash with this
// module's own `AudioPlayer` and keeps the `sink` naming below.
use rodio::{Decoder, DeviceSinkBuilder, Player as Sink, Source};
use serde::Serialize;
use std::fs::File;
use std::io::BufReader;
use std::path::PathBuf;

use crate::streaming::{Download, Playable};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use super::effects::{EffectsHandle, EffectsSettings, EffectsSource};
use music_audio::loudness::{Loudness, LoudnessAnalyzer};
use super::tap::{SampleTap, TappedSource};
use std::sync::mpsc::{self, Sender, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

type AudioResult = Result<(), String>;
/// Track duration in seconds, when the decoder can determine it.
type LoadResult = Result<Option<f64>, String>;
type StatusResult = Result<PlaybackStatus, String>;

const FADE_DURATION: Duration = Duration::from_millis(50);

/// With normalization on, how long a song not measured yet may wait to be
/// (and, for a server song, to finish downloading) before it starts anyway,
/// at its own level until then.
const MEASURE_WAIT: Duration = Duration::from_secs(5);
/// How often a song waiting to be measured checks whether another was asked for.
const WAIT_SLICE: Duration = Duration::from_millis(25);

/// Everything the frontend needs from one progress poll.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct PlaybackStatus {
    pub position: f64,
    pub finished: bool,
}

enum AudioCommand {
    Play {
        path: Playable,
        reply: SyncSender<LoadResult>,
    },
    Load {
        path: Playable,
        reply: SyncSender<LoadResult>,
    },
    Pause {
        reply: SyncSender<AudioResult>,
    },
    Resume {
        reply: SyncSender<AudioResult>,
    },
    VolumeSet {
        volume: f32,
        reply: SyncSender<AudioResult>,
    },
    SeekPosition {
        position: f64,
        reply: SyncSender<AudioResult>,
    },
    GetStatus {
        reply: SyncSender<StatusResult>,
    },
    /// Stops playback and drops the decoder, closing the audio file so it can
    /// be rewritten or replaced.
    Release {
        reply: SyncSender<AudioResult>,
    },
}

/// Handle to the audio thread. Cheap to clone; all clones talk to the same
/// thread.
#[derive(Clone)]
pub struct AudioPlayer {
    sender: Sender<AudioCommand>,
    /// The latest decoded audio, read by the visualizer.
    tap: SampleTap,
    effects: EffectsHandle,
    normalizer: Normalizer,
    /// Counts Play and Load requests: one that waited (see `MEASURE_WAIT`)
    /// while a newer one came in is dropped.
    requests: Arc<AtomicU64>,
    /// Held while checking that a request is still the newest and sending it,
    /// so an older one can't reach the audio thread after a newer one.
    send_order: Arc<Mutex<()>>,
}

/// What every song is played through: the effects, then the visualizer's tap.
#[derive(Clone)]
struct Chain {
    tap: SampleTap,
    effects: EffectsHandle,
}

impl AudioPlayer {
    /// `loudness_file` keeps songs' measured loudness between runs.
    pub fn new(loudness_file: Option<PathBuf>) -> Result<Self, String> {
        let (sender, receiver) = mpsc::channel();
        let (init_sender, init_receiver) = mpsc::sync_channel(1);
        let tap = SampleTap::new();
        let effects = EffectsHandle::new();
        let normalizer = Normalizer::new(effects.clone(), LoudnessAnalyzer::new(loudness_file));
        let thread_chain = Chain { tap: tap.clone(), effects: effects.clone() };
        let thread_normalizer = normalizer.clone();

        thread::spawn(move || {
            // Audio stops when this is dropped, so it lives as long as the
            // thread. The app holds it until exit, so the drop message is noise.
            let mut device_sink = match DeviceSinkBuilder::open_default_sink() {
                Ok(device_sink) => device_sink,
                Err(error) => {
                    let _ = init_sender.send(Err(error.to_string()));
                    return;
                }
            };
            device_sink.log_on_drop(false);

            let _ = init_sender.send(Ok(()));

            let mut sink: Option<Sink> = None;
            let mut volume = 0.05f32;
            // The song playing as it downloads, opened without seeking; see `open_stream`.
            let mut streamed: Option<Arc<Download>> = None;

            while let Ok(command) = receiver.recv() {
                match command {
                    AudioCommand::Play { path, reply } => {
                        thread_normalizer.track_changed(&path);
                        let result = play_audio(
                            path,
                            device_sink.mixer(),
                            &mut sink,
                            &mut streamed,
                            volume,
                            &thread_chain,
                        );

                        send_reply(reply, result);
                    }

                    AudioCommand::Load { path, reply } => {
                        thread_normalizer.track_changed(&path);
                        let result = play_audio(
                            path,
                            device_sink.mixer(),
                            &mut sink,
                            &mut streamed,
                            volume,
                            &thread_chain,
                        );

                        if result.is_ok() {
                            if let Some(current_sink) = &sink {
                                current_sink.pause();
                            }
                        }

                        send_reply(reply, result);
                    }

                    AudioCommand::Pause { reply } => {
                        if let Some(current_sink) = &sink {
                            fade_volume(current_sink, volume, 0.0, FADE_DURATION);
                            current_sink.pause();
                            // Paused, so restoring the volume is inaudible.
                            current_sink.set_volume(volume);
                        }

                        send_reply(reply, Ok(()));
                    }

                    AudioCommand::Resume { reply } => {
                        if let Some(current_sink) = &sink {
                            // Still paused, so dropping the volume is inaudible.
                            current_sink.set_volume(0.0);
                            current_sink.play();
                            fade_volume(current_sink, 0.0, volume, FADE_DURATION);
                        }

                        send_reply(reply, Ok(()));
                    }

                    AudioCommand::VolumeSet { volume: new_volume, reply } => {
                        volume = new_volume.clamp(0.0, 1.0);

                        if let Some(current_sink) = &sink {
                            current_sink.set_volume(volume);
                        }

                        send_reply(reply, Ok(()));
                    }

                    AudioCommand::SeekPosition { position, reply } => {
                        // A song opened as it downloads can't seek back: reopen it
                        // seekable first (which may wait for the rest of it).
                        if let (Some(download), Some(current_sink)) = (streamed.take(), &sink) {
                            let paused = current_sink.is_paused();
                            if let Err(error) = open_seekable(&download, device_sink.mixer(), &mut sink, volume, &thread_chain, paused) {
                                send_reply(reply, Err(error));
                                continue;
                            }
                        }

                        let result = if let Some(current_sink) = &sink {
                            if !position.is_finite() || position < 0.0 {
                                Err("Invalid seek position".to_string())
                            } else {
                                // Fade out before changing the playback position.
                                fade_volume(current_sink, volume, 0.0, FADE_DURATION);

                                let seek_result = current_sink
                                    .try_seek(Duration::from_secs_f64(position))
                                    .map_err(|e| e.to_string());

                                // Restore the user's volume, even if seeking failed.
                                fade_volume(current_sink, 0.0, volume, FADE_DURATION);

                                seek_result
                            }
                        } else {
                            Err("No song is currently playing".to_string())
                        };

                        send_reply(reply, result);
                    }

                    AudioCommand::GetStatus { reply } => {
                        let result = match &sink {
                            Some(current_sink) => Ok(PlaybackStatus {
                                position: current_sink.get_pos().as_secs_f64(),
                                finished: current_sink.empty(),
                            }),
                            None => Err("No song is currently playing".to_string()),
                        };

                        send_reply(reply, result);
                    }

                    AudioCommand::Release { reply } => {
                        thread_normalizer.track_released();
                        streamed = None;
                        if let Some(old_sink) = sink.take() {
                            old_sink.stop();
                        }

                        send_reply(reply, Ok(()));
                    }
                }
            }
        });

        init_receiver
            .recv()
            .map_err(|e| e.to_string())??;

        Ok(Self {
            sender,
            tap,
            effects,
            normalizer,
            requests: Arc::new(AtomicU64::new(0)),
            send_order: Arc::new(Mutex::new(())),
        })
    }

    // Shared request/response handling.
    fn send_command<T>(
        &self,
        build: impl FnOnce(SyncSender<Result<T, String>>) -> AudioCommand,
    ) -> Result<T, String> {
        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);

        self.sender
            .send(build(reply_sender))
            .map_err(|e| e.to_string())?;

        reply_receiver
            .recv()
            .map_err(|e| e.to_string())?
    }

    /// Starts playing `path` and returns its duration, if known.
    pub fn play(&self, path: Playable) -> LoadResult {
        self.open(path, |path, reply| AudioCommand::Play { path, reply })
    }

    /// Loads `path` paused and returns its duration, if known.
    pub fn load(&self, path: Playable) -> LoadResult {
        self.open(path, |path, reply| AudioCommand::Load { path, reply })
    }

    /// With normalization on, a song is measured before it starts, so it
    /// starts at the right level rather than moving to it as it plays.
    fn open(
        &self,
        path: Playable,
        build: impl FnOnce(Playable, SyncSender<LoadResult>) -> AudioCommand,
    ) -> LoadResult {
        let ticket = self.requests.fetch_add(1, Ordering::SeqCst) + 1;
        let superseded = || self.requests.load(Ordering::SeqCst) != ticket;

        if self.effects.settings().normalize {
            self.normalizer.wait_measured(&path, Instant::now() + MEASURE_WAIT, &superseded);
        }

        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);
        {
            let _order = self.send_order.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if superseded() {
                // Another song was asked for while this one was measured: it plays instead.
                return Ok(None);
            }
            self.sender
                .send(build(path, reply_sender))
                .map_err(|e| e.to_string())?;
        }

        reply_receiver
            .recv()
            .map_err(|e| e.to_string())?
    }

    pub fn pause(&self) -> AudioResult {
        self.send_command(|reply| AudioCommand::Pause { reply })
    }

    pub fn resume(&self) -> AudioResult {
        self.send_command(|reply| AudioCommand::Resume { reply })
    }

    pub fn set_volume(&self, volume: f32) -> AudioResult {
        self.send_command(|reply| AudioCommand::VolumeSet {
            volume: volume.clamp(0.0, 1.0),
            reply,
        })
    }

    pub fn seek(&self, position: f64) -> AudioResult {
        self.send_command(|reply| AudioCommand::SeekPosition {
            position,
            reply,
        })
    }

    pub fn status(&self) -> StatusResult {
        self.send_command(|reply| AudioCommand::GetStatus { reply })
    }

    /// Stops playback and closes the current file.
    pub fn release(&self) -> AudioResult {
        self.send_command(|reply| AudioCommand::Release { reply })
    }

    /// Applies new equalizer settings to the song playing and the ones after.
    /// Doesn't go through the audio thread: the song picks them up as it plays.
    pub fn set_effects(&self, settings: EffectsSettings) {
        let normalize = settings.normalize;
        let previous = self.effects.set(settings);
        if normalize && !previous.normalize {
            self.normalizer.measure_current();
        }
        if !normalize {
            self.normalizer.analyzer.clear_background();
        }
    }

    /// Measures upcoming songs ahead of time, so they start at the right level.
    pub fn analyze_loudness(&self, paths: Vec<PathBuf>) {
        if self.effects.settings().normalize {
            self.normalizer.analyzer.analyze_soon(paths);
        }
    }

    /// Measures the whole library in the background, so songs start right
    /// away instead of waiting to be measured first.
    pub fn analyze_library(&self, paths: Vec<PathBuf>) {
        if self.effects.settings().normalize {
            self.normalizer.analyzer.analyze_in_background(paths);
        }
    }

    /// How many library songs are left to measure.
    pub fn loudness_backlog(&self) -> usize {
        self.normalizer.analyzer.backlog()
    }

    /// The latest audio for the visualizer. Reads the tap directly rather than
    /// going through the audio thread, so it never waits behind a fade or seek.
    pub fn visualizer_frame(&self) -> Vec<u8> {
        self.tap.frame_bytes()
    }
}

// Handles the actual playback setup.
fn play_audio(
    path: Playable,
    mixer: &rodio::mixer::Mixer,
    sink: &mut Option<Sink>,
    streamed: &mut Option<Arc<Download>>,
    volume: f32,
    chain: &Chain,
) -> LoadResult {
    *streamed = None;
    match path {
        Playable::File(path) => {
            let file = File::open(path).map_err(|e| e.to_string())?;

            // `try_from(File)` passes the file length to the decoder; MP4/m4a can't
            // be opened without it.
            let source = Decoder::try_from(file).map_err(|e| e.to_string())?;
            start_source(source, mixer, sink, volume, chain, false)
        }
        Playable::Stream(download) => {
            match open_stream(&download, false) {
                Ok(source) => {
                    let duration = start_source(source, mixer, sink, volume, chain, false)?;
                    *streamed = Some(download);
                    Ok(duration)
                }
                // Not playable from the start alone (an MP4 with its index at the end):
                // seekable, it opens once the whole song is here.
                Err(_) => start_source(open_stream(&download, true)?, mixer, sink, volume, chain, false),
            }
        }
    }
}

/// A decoder of a song as it downloads (reads wait for bytes not there yet).
///
/// Not `seekable`, it reads the song from the start only: a seekable MP4
/// reader first walks the whole file (songs downloaded from YouTube are in
/// many fragments), so it would wait for all of it. Seekable, it can seek.
fn open_stream(download: &Arc<Download>, seekable: bool) -> Result<Decoder<BufReader<crate::streaming::StreamReader>>, String> {
    let reader = download.reader().map_err(|e| e.to_string())?;
    Decoder::builder()
        .with_data(BufReader::new(reader))
        .with_byte_len(download.len())
        .with_seekable(seekable)
        .build()
        .map_err(|e| e.to_string())
}

/// Swaps the song playing as it downloads for a seekable decoder of it,
/// from its start: the caller seeks.
fn open_seekable(
    download: &Arc<Download>,
    mixer: &rodio::mixer::Mixer,
    sink: &mut Option<Sink>,
    volume: f32,
    chain: &Chain,
    paused: bool,
) -> Result<(), String> {
    start_source(open_stream(download, true)?, mixer, sink, volume, chain, paused).map(|_| ())
}

fn start_source<S: Source + Send + 'static>(
    source: S,
    mixer: &rodio::mixer::Mixer,
    sink: &mut Option<Sink>,
    volume: f32,
    chain: &Chain,
    paused: bool,
) -> LoadResult {
    let new_sink = Sink::connect_new(mixer);
    if paused {
        new_sink.pause();
    }

    // Get the duration before moving the source into the sink.
    let song_duration = source
        .total_duration()
        .map(|d| d.as_secs_f64());

    new_sink.set_volume(volume);

    if let Some(old_sink) = sink.take() {
        old_sink.stop();
    }

    // The tap is after the effects, so the visualizer shows what is heard
    // (a bass boost, say), but before the volume.
    new_sink.append(TappedSource::new(
        EffectsSource::new(source, chain.effects.clone()),
        chain.tap.clone(),
    ));
    *sink = Some(new_sink);

    Ok(song_duration)
}

// Smoothly transitions the sink volume between two levels.
fn fade_volume(
    sink: &Sink,
    start_volume: f32,
    target_volume: f32,
    duration: Duration,
) {
    const FADE_STEPS: u32 = 10;

    let step_duration = duration / FADE_STEPS;

    for step in 1..=FADE_STEPS {
        let progress = step as f32 / FADE_STEPS as f32;

        let current_volume =
            start_volume + (target_volume - start_volume) * progress;

        sink.set_volume(current_volume);

        thread::sleep(step_duration);
    }
}

/// The song playing, for measuring how loud it is.
#[derive(Clone)]
enum Track {
    File(PathBuf),
    /// Measured once it's all downloaded.
    Stream(Arc<Download>),
}

struct Current {
    /// Bumped for each new song, so a late measurement of an earlier song is dropped.
    generation: u64,
    track: Option<Track>,
}

/// Keeps the effects told how loud the song playing is, measuring it when
/// it hasn't been yet. Cheap to clone.
#[derive(Clone)]
struct Normalizer {
    effects: EffectsHandle,
    analyzer: LoudnessAnalyzer,
    current: Arc<Mutex<Current>>,
}

impl Normalizer {
    fn new(effects: EffectsHandle, analyzer: LoudnessAnalyzer) -> Self {
        Self {
            effects,
            analyzer,
            current: Arc::new(Mutex::new(Current { generation: 0, track: None })),
        }
    }

    fn current(&self) -> MutexGuard<'_, Current> {
        self.current.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn track_changed(&self, playable: &Playable) {
        let track = match playable {
            Playable::File(path) => Track::File(PathBuf::from(path)),
            Playable::Stream(download) => Track::Stream(Arc::clone(download)),
        };
        let generation = {
            let mut current = self.current();
            current.generation += 1;
            current.track = Some(track.clone());
            // Unknown until measured: played at its own level meanwhile.
            self.effects.set_track_loudness(None);
            current.generation
        };
        if self.effects.settings().normalize {
            self.measure(generation, track);
        }
    }

    fn track_released(&self) {
        let mut current = self.current();
        current.generation += 1;
        current.track = None;
        self.effects.set_track_loudness(None);
    }

    /// Normalization was just turned on: measure the song playing.
    fn measure_current(&self) {
        let (generation, track) = {
            let current = self.current();
            (current.generation, current.track.clone())
        };
        if let Some(track) = track {
            self.measure(generation, track);
        }
    }

    fn measure(&self, generation: u64, track: Track) {
        match track {
            Track::File(path) => self.measure_file(generation, path),
            Track::Stream(download) => {
                let this = self.clone();
                thread::spawn(move || {
                    if download.wait_finished() {
                        this.measure_file(generation, download.finished_path().to_path_buf());
                    }
                });
            }
        }
    }

    /// Waits until `playable` is measured, `deadline` passes or `superseded`.
    fn wait_measured(&self, playable: &Playable, deadline: Instant, superseded: &dyn Fn() -> bool) {
        let path = match playable {
            Playable::File(path) => PathBuf::from(path),
            Playable::Stream(download) => {
                // Measured once it's all here: on a fast link, that's soon.
                match wait_until(deadline, superseded, |slice| download.wait_finished_for(slice)) {
                    Some(true) => download.finished_path().to_path_buf(),
                    _ => return,
                }
            }
        };
        if self.analyzer.lookup(&path).is_some() {
            return;
        }

        let (sender, receiver) = mpsc::channel();
        self.analyzer.analyze_now(path, move |_| {
            let _ = sender.send(());
        });
        // Measured or not, the result is in the cache for `track_changed`.
        wait_until(deadline, superseded, |slice| receiver.recv_timeout(slice).ok());
    }

    fn measure_file(&self, generation: u64, path: PathBuf) {
        if let Some(loudness) = self.analyzer.lookup(&path) {
            self.apply(generation, Some(loudness));
            return;
        }
        let this = self.clone();
        self.analyzer.analyze_now(path, move |loudness| this.apply(generation, loudness));
    }

    /// Only if the song is still the one playing.
    fn apply(&self, generation: u64, loudness: Option<Loudness>) {
        let current = self.current();
        if current.generation == generation {
            self.effects.set_track_loudness(loudness);
        }
    }
}

/// Polls `ready` (given how long it may block) until it gives a value, the
/// deadline passes or `superseded`.
fn wait_until<T>(
    deadline: Instant,
    superseded: &dyn Fn() -> bool,
    mut ready: impl FnMut(Duration) -> Option<T>,
) -> Option<T> {
    loop {
        if superseded() {
            return None;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        if let Some(value) = ready(left.min(WAIT_SLICE)) {
            return Some(value);
        }
    }
}

// Shared reply handling.
fn send_reply<T>(
    reply: SyncSender<Result<T, String>>,
    result: Result<T, String>,
) {
    let _ = reply.send(result);
}
