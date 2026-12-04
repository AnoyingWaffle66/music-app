// rodio renamed `Sink` to `Player`; the alias avoids a clash with this
// module's own `AudioPlayer` and keeps the `sink` naming below.
use rodio::{DeviceSinkBuilder, Player as Sink};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

pub use super::sequence::PlaybackStatus;
use super::sequence::{OutputFormat, PlaybackWindow, PreparedTrack, TrackSequence};
use super::tap::SampleTap;

type AudioResult = Result<(), String>;
/// Track duration in seconds, when the decoder can determine it.
type LoadResult = Result<Option<f64>, String>;
type StatusResult = Result<PlaybackStatus, String>;

const FADE_DURATION: Duration = Duration::from_millis(50);

enum AudioCommand {
    Load {
        track: PreparedTrack,
        load_id: u64,
        paused: bool,
        reply: SyncSender<LoadResult>,
    },
    ReserveNext {
        load_id: u64,
        sequence: u32,
        revision: u32,
        reply: SyncSender<Result<bool, String>>,
    },
    InstallNext {
        path: String,
        uri: String,
        load_id: u64,
        revision: u32,
        reply: SyncSender<AudioResult>,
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
        load_id: u64,
        reply: SyncSender<AudioResult>,
    },
}

/// Handle to the audio thread. Cheap to clone; all clones talk to the same
/// thread.
#[derive(Clone)]
pub struct AudioPlayer {
    sender: Sender<AudioCommand>,
    format: OutputFormat,
    latest_load: Arc<AtomicU64>,
    /// The latest decoded audio, read by the visualizer.
    tap: SampleTap,
}

impl AudioPlayer {
    pub fn new() -> Result<Self, String> {
        let (sender, receiver) = mpsc::channel();
        let (init_sender, init_receiver) = mpsc::sync_channel(1);
        let tap = SampleTap::new();
        let thread_tap = tap.clone();
        let latest_load = Arc::new(AtomicU64::new(0));
        let requested_load = latest_load.clone();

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

            let format = OutputFormat {
                channels: device_sink.config().channel_count(),
                rate: device_sink.config().sample_rate(),
            };
            let _ = init_sender.send(Ok(format));

            let mut sink: Option<Sink> = None;
            let mut window: Option<Arc<Mutex<PlaybackWindow>>> = None;
            let mut volume = 0.05f32;

            while let Ok(command) = receiver.recv() {
                match command {
                    AudioCommand::Load {
                        track,
                        load_id,
                        paused,
                        reply,
                    } => {
                        if load_id != requested_load.load(Ordering::Acquire) {
                            send_reply(reply, Err("Playback request was superseded".into()));
                            continue;
                        }

                        if let Some(old_sink) = sink.take() {
                            old_sink.stop();
                        }
                        thread_tap.clear();
                        let (source, new_window) = TrackSequence::new(track, load_id, format);
                        let duration = new_window.lock().unwrap().status().duration;
                        let (new_sink, output) = Sink::new();
                        new_sink.set_volume(volume);
                        if paused {
                            new_sink.pause();
                        }
                        new_sink.append(source);
                        device_sink.mixer().add(output);
                        sink = Some(new_sink);
                        window = Some(new_window);
                        send_reply(reply, Ok(duration));
                    }

                    AudioCommand::ReserveNext {
                        load_id,
                        sequence,
                        revision,
                        reply,
                    } => {
                        let reserved = window.as_ref().is_some_and(|window| {
                            window
                                .lock()
                                .unwrap()
                                .reserve_next(load_id, sequence, revision)
                        });
                        send_reply(reply, Ok(reserved));
                    }

                    AudioCommand::InstallNext {
                        path,
                        uri,
                        load_id,
                        revision,
                        reply,
                    } => {
                        let result = window.as_ref().map_or(Ok(()), |window| {
                            if window.lock().unwrap().accepts_next(load_id, revision) {
                                let track =
                                    PreparedTrack::open(path, uri, format, thread_tap.clone())?;
                                window.lock().unwrap().install_next(revision, track);
                            }
                            Ok(())
                        });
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

                    AudioCommand::VolumeSet {
                        volume: new_volume,
                        reply,
                    } => {
                        volume = new_volume.clamp(0.0, 1.0);

                        if let Some(current_sink) = &sink {
                            current_sink.set_volume(volume);
                        }

                        send_reply(reply, Ok(()));
                    }

                    AudioCommand::SeekPosition { position, reply } => {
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
                        let result = window
                            .as_ref()
                            .map(|window| window.lock().unwrap().status())
                            .ok_or_else(|| "No song is currently playing".to_string());

                        send_reply(reply, result);
                    }

                    AudioCommand::Release { load_id, reply } => {
                        if load_id == requested_load.load(Ordering::Acquire) {
                            if let Some(old_sink) = sink.take() {
                                old_sink.stop();
                                old_sink.sleep_until_end();
                            }
                            window = None;
                        }

                        send_reply(reply, Ok(()));
                    }
                }
            }
        });

        let format = init_receiver.recv().map_err(|e| e.to_string())??;

        Ok(Self {
            sender,
            format,
            latest_load,
            tap,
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

        reply_receiver.recv().map_err(|e| e.to_string())?
    }

    pub fn request_load(&self, load_id: u64) {
        self.latest_load.fetch_max(load_id, Ordering::AcqRel);
    }

    pub fn load(&self, path: String, uri: String, load_id: u64, paused: bool) -> LoadResult {
        let track = PreparedTrack::open(path, uri, self.format, self.tap.clone())?;
        self.send_command(|reply| AudioCommand::Load {
            track,
            load_id,
            paused,
            reply,
        })
    }

    pub fn reserve_next(&self, load_id: u64, sequence: u32, revision: u32) -> Result<bool, String> {
        self.send_command(|reply| AudioCommand::ReserveNext {
            load_id,
            sequence,
            revision,
            reply,
        })
    }

    pub fn install_next(
        &self,
        path: String,
        uri: String,
        load_id: u64,
        revision: u32,
    ) -> AudioResult {
        self.send_command(|reply| AudioCommand::InstallNext {
            path,
            uri,
            load_id,
            revision,
            reply,
        })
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
        self.send_command(|reply| AudioCommand::SeekPosition { position, reply })
    }

    pub fn status(&self) -> StatusResult {
        self.send_command(|reply| AudioCommand::GetStatus { reply })
    }

    /// Stops playback and closes the current file.
    pub fn release(&self, load_id: u64) -> AudioResult {
        self.send_command(|reply| AudioCommand::Release { load_id, reply })
    }

    /// The latest audio for the visualizer. Reads the tap directly rather than
    /// going through the audio thread, so it never waits behind a fade or seek.
    pub fn visualizer_frame(&self) -> Vec<u8> {
        self.tap.frame_bytes()
    }
}

// Smoothly transitions the sink volume between two levels.
fn fade_volume(sink: &Sink, start_volume: f32, target_volume: f32, duration: Duration) {
    const FADE_STEPS: u32 = 10;

    let step_duration = duration / FADE_STEPS;

    for step in 1..=FADE_STEPS {
        let progress = step as f32 / FADE_STEPS as f32;

        let current_volume = start_volume + (target_volume - start_volume) * progress;

        sink.set_volume(current_volume);

        thread::sleep(step_duration);
    }
}

// Shared reply handling.
fn send_reply<T>(reply: SyncSender<Result<T, String>>, result: Result<T, String>) {
    let _ = reply.send(result);
}
