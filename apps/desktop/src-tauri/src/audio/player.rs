
use rodio::{Decoder, OutputStream, Sink, Source};
use std::fs::File;
use std::io::BufReader;
use std::sync::mpsc::{self, Sender, SyncSender};
use std::thread;
use std::time::Duration;

type AudioResult = Result<(), String>;
type DurationResult = Result<f64, String>;
type BoolResult = Result<bool, String>;

enum AudioCommand {
    Play {
        path: String,
        reply: SyncSender<AudioResult>,
    },
    Load {
        path: String,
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
    GetPosition {
        reply: SyncSender<DurationResult>,
    },
    GetDuration {
        reply: SyncSender<DurationResult>,
    },
    IsEnd {
        reply: SyncSender<BoolResult>,
    }
}

pub struct AudioPlayer {
    sender: Sender<AudioCommand>,
}

impl AudioPlayer {
    pub fn new() -> Result<Self, String> {
        let (sender, receiver) = mpsc::channel();
        let (init_sender, init_receiver) = mpsc::sync_channel(1);

        thread::spawn(move || {
            let (stream, stream_handle) = match OutputStream::try_default() {
                Ok(output) => output,
                Err(error) => {
                    let _ = init_sender.send(Err(error.to_string()));
                    return;
                }
            };

            // Keep the output stream alive for the lifetime of this thread.
            let _stream = stream;

            let _ = init_sender.send(Ok(()));

            let mut sink: Option<Sink> = None;
            let mut volume = 0.05f32;
            let mut duration: Option<f64> = None;

            while let Ok(command) = receiver.recv() {
                match command {
                    AudioCommand::Play { path, reply } => {
                        let result = play_audio(
                            path,
                            &stream_handle,
                            &mut sink,
                            volume,
                            &mut duration,
                        );

                        send_reply(reply, result);
                    }

                    AudioCommand::Load { path, reply } => {
                        let result = play_audio(
                            path,
                            &stream_handle,
                            &mut sink,
                            volume,
                            &mut duration,
                        );

                        if let Ok(()) = result {
                            if let Some(current_sink) = &sink {
                                current_sink.pause();
                            }
                        }

                        send_reply(reply, result);
                    }

                    AudioCommand::Pause { reply } => {
                        if let Some(current_sink) = &sink {
                            fade_volume(
                                current_sink,
                                volume,
                                0.0,
                                Duration::from_millis(50)
                            );
                            current_sink.pause();
                            fade_volume(
                                current_sink,
                                0.0,
                                volume,
                                Duration::from_millis(50)
                            );
                        }

                        send_reply(reply, Ok(()));
                    }

                    AudioCommand::Resume { reply } => {
                        if let Some(current_sink) = &sink {
                            fade_volume(
                                current_sink,
                                volume,
                                0.0,
                                Duration::from_millis(50)
                            );
                            current_sink.play();
                            fade_volume(
                                current_sink,
                                0.0,
                                volume,
                                Duration::from_millis(50)
                            );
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
                        let result = if let Some(current_sink) = &sink {
                            if !position.is_finite() || position < 0.0 {
                                Err("Invalid seek position".to_string())
                            } else {
                                // Fade out before changing the playback position.
                                fade_volume(
                                    current_sink,
                                    volume,
                                    0.0,
                                    Duration::from_millis(50),
                                );

                                // Perform the seek.
                                let seek_result = current_sink
                                    .try_seek(Duration::from_secs_f64(position))
                                    .map_err(|e| e.to_string());

                                // Restore the user's volume, even if seeking failed.
                                fade_volume(
                                    current_sink,
                                    0.0,
                                    volume,
                                    Duration::from_millis(50),
                                );

                                seek_result
                            }
                        } else {
                            Err("No song is currently playing".to_string())
                        };

                        send_reply(reply, result);
                    }

                    AudioCommand::GetPosition { reply } => {
                        let result = match &sink {
                            Some(current_sink) => {
                                Ok(current_sink.get_pos().as_secs_f64())
                            }
                            None => Err("No song is currently playing".to_string()),
                        };

                        send_reply(reply, result);
                    }

                    AudioCommand::GetDuration { reply } => {
                        let result = match duration {
                            Some(value) => Ok(value),
                            None => Err("No song duration available".to_string()),
                        };

                        send_reply(reply, result);
                    }

                    AudioCommand::IsEnd { reply } => {
                        let result = match &sink {
                            Some(current_sink) => {
                                Ok(is_end(current_sink))
                            }
                            None => Err("Something went wrong I think?".to_string())
                        };

                        send_reply(reply, result);
                    }
                }

                // send_reply(reply, result);
            }
        });

        init_receiver
            .recv()
            .map_err(|e| e.to_string())??;

        Ok(Self { sender })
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
    
    pub fn play(&self, path: String) -> AudioResult {
        self.send_command(|reply| AudioCommand::Play { path, reply })
    }
    
    pub fn load(&self, path: String) -> AudioResult {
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
    
    pub fn get_position(&self) -> DurationResult {
        self.send_command(|reply| AudioCommand::GetPosition { reply })
    }

    pub fn get_duration(&self) -> DurationResult {
        self.send_command(|reply| AudioCommand::GetDuration { reply })
    }

    pub fn is_end(&self) -> BoolResult {
        self.send_command(|reply| AudioCommand::IsEnd { reply })
    }
}

// Handles the actual playback setup.
fn play_audio(
    path: String,
    stream_handle: &rodio::OutputStreamHandle,
    sink: &mut Option<Sink>,
    volume: f32,
    duration: &mut Option<f64>,
) -> AudioResult {
    let file = File::open(path).map_err(|e| e.to_string())?;

    let source = Decoder::new(BufReader::new(file))
        .map_err(|e| e.to_string())?;

    let new_sink = Sink::try_new(stream_handle)
        .map_err(|e| e.to_string())?;

    // Get the duration before moving the source into the sink.
    let song_duration = source
        .total_duration()
        .map(|d| d.as_secs_f64());

    new_sink.set_volume(volume);

    if let Some(old_sink) = sink.take() {
        old_sink.stop();
    }

    new_sink.append(source);
    *sink = Some(new_sink);

    *duration = song_duration;

    Ok(())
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

fn is_end(sink: &Sink) -> bool {
    sink.empty()
}

// Shared reply handling.
fn send_reply<T>(
    reply: SyncSender<Result<T, String>>,
    result: Result<T, String>,
) {
    let _ = reply.send(result);
}
