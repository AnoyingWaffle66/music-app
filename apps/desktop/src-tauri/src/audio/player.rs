
// rodio renamed `Sink` to `Player`; the alias avoids a clash with this
// module's own `AudioPlayer` and keeps the `sink` naming below.
use rodio::{Decoder, DeviceSinkBuilder, Player as Sink, Source};
use serde::Serialize;
use std::fs::File;
use std::io::BufReader;

use crate::streaming::{Download, Playable};
use std::sync::Arc;

use super::tap::{SampleTap, TappedSource};
use std::sync::mpsc::{self, Sender, SyncSender};
use std::thread;
use std::time::Duration;

type AudioResult = Result<(), String>;
/// Track duration in seconds, when the decoder can determine it.
type LoadResult = Result<Option<f64>, String>;
type StatusResult = Result<PlaybackStatus, String>;

const FADE_DURATION: Duration = Duration::from_millis(50);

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
}

impl AudioPlayer {
    pub fn new() -> Result<Self, String> {
        let (sender, receiver) = mpsc::channel();
        let (init_sender, init_receiver) = mpsc::sync_channel(1);
        let tap = SampleTap::new();
        let thread_tap = tap.clone();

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
                        let result = play_audio(
                            path,
                            device_sink.mixer(),
                            &mut sink,
                            &mut streamed,
                            volume,
                            &thread_tap,
                        );

                        send_reply(reply, result);
                    }

                    AudioCommand::Load { path, reply } => {
                        let result = play_audio(
                            path,
                            device_sink.mixer(),
                            &mut sink,
                            &mut streamed,
                            volume,
                            &thread_tap,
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
                            if let Err(error) = open_seekable(&download, device_sink.mixer(), &mut sink, volume, &thread_tap, paused) {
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

        Ok(Self { sender, tap })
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
        self.send_command(|reply| AudioCommand::Play { path, reply })
    }

    /// Loads `path` paused and returns its duration, if known.
    pub fn load(&self, path: Playable) -> LoadResult {
        self.send_command(|reply| AudioCommand::Load { path, reply })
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
    tap: &SampleTap,
) -> LoadResult {
    *streamed = None;
    match path {
        Playable::File(path) => {
            let file = File::open(path).map_err(|e| e.to_string())?;

            // `try_from(File)` passes the file length to the decoder; MP4/m4a can't
            // be opened without it.
            let source = Decoder::try_from(file).map_err(|e| e.to_string())?;
            start_source(source, mixer, sink, volume, tap, false)
        }
        Playable::Stream(download) => {
            match open_stream(&download, false) {
                Ok(source) => {
                    let duration = start_source(source, mixer, sink, volume, tap, false)?;
                    *streamed = Some(download);
                    Ok(duration)
                }
                // Not playable from the start alone (an MP4 with its index at the end):
                // seekable, it opens once the whole song is here.
                Err(_) => start_source(open_stream(&download, true)?, mixer, sink, volume, tap, false),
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
    tap: &SampleTap,
    paused: bool,
) -> Result<(), String> {
    start_source(open_stream(download, true)?, mixer, sink, volume, tap, paused).map(|_| ())
}

fn start_source<S: Source + Send + 'static>(
    source: S,
    mixer: &rodio::mixer::Mixer,
    sink: &mut Option<Sink>,
    volume: f32,
    tap: &SampleTap,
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

    new_sink.append(TappedSource::new(source, tap.clone()));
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

// Shared reply handling.
fn send_reply<T>(
    reply: SyncSender<Result<T, String>>,
    result: Result<T, String>,
) {
    let _ = reply.send(result);
}
