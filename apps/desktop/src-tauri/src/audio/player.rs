use rodio::{Decoder, OutputStream, OutputStreamHandle, Sink};
use std::fs::File;
use std::io::BufReader;

pub struct AudioPlayer {
    _stream: OutputStream,
    stream_handle: OutputStreamHandle,
    sink: Option<Sink>,
}

impl AudioPlayer {
    pub fn new() -> Result<Self, String> {
        let (stream, stream_handle) =
            OutputStream::try_default()
                .map_err(|e| e.to_string())?;

        Ok(Self {
            _stream: stream,
            stream_handle,
            sink: None,
        })
    }

    pub fn play(&mut self, path: String) -> Result<(), String> {
        let file = File::open(path)
            .map_err(|e| e.to_string())?;

        let source = Decoder::new(BufReader::new(file))
            .map_err(|e| e.to_string())?;

        let sink = Sink::try_new(&self.stream_handle)
            .map_err(|e| e.to_string())?;

        sink.append(source);

        self.sink = Some(sink);

        Ok(())
    }

    pub fn pause(&self) {
        if let Some(sink) = &self.sink {
            sink.pause();
        }
    }

    pub fn resume(&self) {
        if let Some(sink) = &self.sink {
            sink.play();
        }
    }

    pub fn stop(&mut self) {
        if let Some(sink) = self.sink.take() {
            sink.stop();
        }
    }

    pub fn set_volume(&self, volume: f32) {
        if let Some(sink) = &self.sink {
            sink.set_volume(volume.clamp(0.0, 1.0));
        }
    }
}