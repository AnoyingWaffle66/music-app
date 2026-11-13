
use rodio::{Decoder, OutputStream, Sink};
use std::fs::File;
use std::io::BufReader;
use std::sync::mpsc::{self, Sender, SyncSender};
use std::thread;

enum AudioCommand {
    Play {
        path: String,
        reply: SyncSender<Result<(), String>>,
    },
    Pause {
        reply: SyncSender<Result<(), String>>,
    },
    Resume {
        reply: SyncSender<Result<(), String>>,
    },
    VolumeSet {
        volume: f32,
        reply: SyncSender<Result<(), String>>,
    }
}

pub struct AudioPlayer {
    sender: Sender<AudioCommand>,
    // volume: f32,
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
            let mut volume = 1.0f32;
            let mut current_pos = 0.0;

            while let Ok(command) = receiver.recv() {
                match command {
                    AudioCommand::Play { path, reply } => {
                        let result = (|| {
                            let file = File::open(path)
                                .map_err(|e| e.to_string())?;

                            let source = Decoder::new(BufReader::new(file))
                                .map_err(|e| e.to_string())?;

                            let new_sink = Sink::try_new(&stream_handle)
                                .map_err(|e| e.to_string())?;

                            new_sink.set_volume(volume);

                            if let Some(old_sink) = sink.take() {
                                old_sink.stop();
                            }

                            new_sink.append(source);
                            sink = Some(new_sink);

                            Ok(())
                        })();

                        let _ = reply.send(result);
                    }

                    AudioCommand::Pause { reply } => {
                        if let Some(current_sink) = &sink {
                            current_sink.pause();
                            current_pos = current_sink.get_pos().as_secs_f32();
                        }

                        let _ = reply.send(Ok(()));
                    }

                    AudioCommand::Resume { reply } => {
                        if let Some(current_sink) = &sink {
                            let _ = current_sink.try_seek(std::time::Duration::from_secs_f32(current_pos));
                            current_sink.play();
                        }

                        let _ = reply.send(Ok(()));
                    }

                    AudioCommand::VolumeSet { reply, volume: new_volume} => {
                        volume = new_volume.clamp(0.0, 1.0);

                        if let Some(current_sink) = &sink {
                            current_sink.set_volume(volume.clamp(0.0, 1.0));
                        }

                        let _ = reply.send(Ok(()));
                    }
                }
            }
        });

        init_receiver
            .recv()
            .map_err(|e| e.to_string())??;

        Ok(Self { sender })
    }

    pub fn play(&self, path: String) -> Result<(), String> {
        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);

        self.sender
            .send(AudioCommand::Play {
                path,
                reply: reply_sender,
            })
            .map_err(|e| e.to_string())?;

        reply_receiver
            .recv()
            .map_err(|e| e.to_string())?
    }

    pub fn pause(&self) -> Result<(), String> {
        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);

        self.sender
            .send(AudioCommand::Pause {
                reply: reply_sender,
            })
            .map_err(|e| e.to_string())?;

        reply_receiver
            .recv()
            .map_err(|e| e.to_string())?
    }

    pub fn resume(&self) -> Result<(), String> {
        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);

        self.sender
            .send(AudioCommand::Resume {
                reply: reply_sender,
            })
            .map_err(|e| e.to_string())?;

        reply_receiver
            .recv()
            .map_err(|e| e.to_string())?
    }

    pub fn set_volume(&self, volume: f32) -> Result<(), String> {
        let volume = volume.clamp(0.0, 1.0);

        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);

        self.sender
            .send(AudioCommand::VolumeSet { volume: volume, reply: reply_sender })
            .map_err(|e| e.to_string())?;

        reply_receiver
            .recv()
            .map_err(|e| e.to_string())?
    }
}
