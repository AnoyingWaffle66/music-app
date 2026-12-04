use rodio::source::{SeekError, UniformSourceIterator};
use rodio::{ChannelCount, Decoder, Sample, SampleRate, Source};
use serde::Serialize;
use std::fs::File;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::tap::{SampleTap, TappedSource};

/// Position within the track currently being rendered by the audio device.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStatus {
    pub load_id: u64,
    pub sequence: u32,
    pub uri: String,
    pub duration: Option<f64>,
    pub position: f64,
    pub finished: bool,
}

#[derive(Clone, Copy)]
pub struct OutputFormat {
    pub channels: ChannelCount,
    pub rate: SampleRate,
}

pub struct PreparedTrack {
    uri: String,
    duration: Option<f64>,
    source: Box<dyn Source + Send>,
}

impl PreparedTrack {
    pub fn open(
        path: String,
        uri: String,
        format: OutputFormat,
        tap: SampleTap,
    ) -> Result<Self, String> {
        // Passing the file directly gives the decoder the byte length needed for m4a.
        let file = File::open(path).map_err(|error| error.to_string())?;
        let decoder = Decoder::try_from(file).map_err(|error| error.to_string())?;
        let duration = decoder
            .total_duration()
            .map(|duration| duration.as_secs_f64());
        let source = UniformSourceIterator::new(decoder, format.channels, format.rate);

        Ok(Self {
            uri,
            duration,
            source: Box::new(TappedSource::new(source, tap)),
        })
    }
}

pub struct PlaybackWindow {
    status: PlaybackStatus,
    revision: u32,
    next: Option<PreparedTrack>,
}

impl PlaybackWindow {
    pub fn status(&self) -> PlaybackStatus {
        self.status.clone()
    }

    pub fn reserve_next(&mut self, load_id: u64, sequence: u32, revision: u32) -> bool {
        if self.status.load_id != load_id
            || self.status.sequence != sequence
            || self.status.finished
            || revision <= self.revision
        {
            return false;
        }

        self.revision = revision;
        self.next = None;
        true
    }

    pub fn accepts_next(&self, load_id: u64, revision: u32) -> bool {
        self.status.load_id == load_id && self.revision == revision && !self.status.finished
    }

    pub fn install_next(&mut self, revision: u32, track: PreparedTrack) {
        if self.revision == revision && !self.status.finished {
            self.next = Some(track);
        }
    }
}

/// A single source for the output device. The next decoder is ready before
/// EOF, so the same audio callback can read the first sample of the next song.
pub struct TrackSequence {
    current: Option<PreparedTrack>,
    window: Arc<Mutex<PlaybackWindow>>,
    format: OutputFormat,
    samples: u64,
    samples_until_report: u32,
}

impl TrackSequence {
    pub fn new(
        mut track: PreparedTrack,
        load_id: u64,
        format: OutputFormat,
    ) -> (Self, Arc<Mutex<PlaybackWindow>>) {
        let window = Arc::new(Mutex::new(PlaybackWindow {
            status: PlaybackStatus {
                load_id,
                sequence: 0,
                uri: std::mem::take(&mut track.uri),
                duration: track.duration,
                position: 0.0,
                finished: false,
            },
            revision: 0,
            next: None,
        }));
        let source = Self {
            current: Some(track),
            window: window.clone(),
            format,
            samples: 0,
            samples_until_report: (format.samples_per_second() / 200).max(1),
        };
        (source, window)
    }

    fn rendered_seconds(&self) -> f64 {
        self.samples as f64 / f64::from(self.format.samples_per_second())
    }

    fn advance(&mut self) {
        let mut window = self.window.lock().unwrap();
        self.current = window.next.take();
        if let Some(track) = &mut self.current {
            self.samples = 0;
            window.status.sequence += 1;
            window.status.uri = std::mem::take(&mut track.uri);
            window.status.duration = track.duration;
            window.status.position = 0.0;
        } else {
            window.status.position = self.rendered_seconds();
            window.status.finished = true;
        }
    }
}

impl OutputFormat {
    fn samples_per_second(self) -> u32 {
        self.rate.get() * u32::from(self.channels.get())
    }
}

impl Iterator for TrackSequence {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        loop {
            if let Some(sample) = self.current.as_mut()?.source.next() {
                self.samples += 1;
                self.samples_until_report -= 1;
                if self.samples_until_report == 0 {
                    self.window.lock().unwrap().status.position = self.rendered_seconds();
                    self.samples_until_report = (self.format.samples_per_second() / 200).max(1);
                }
                return Some(sample);
            }
            self.advance();
        }
    }
}

impl Source for TrackSequence {
    fn current_span_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> ChannelCount {
        self.format.channels
    }

    fn sample_rate(&self) -> SampleRate {
        self.format.rate
    }

    fn total_duration(&self) -> Option<Duration> {
        None
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), SeekError> {
        if let Some(track) = self.current.as_mut() {
            track.source.try_seek(position)?;
            self.samples =
                (position.as_secs_f64() * f64::from(self.format.samples_per_second())) as u64;
            self.window.lock().unwrap().status.position = position.as_secs_f64();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::{buffer::SamplesBuffer, mixer, Player};

    const FORMAT: OutputFormat = OutputFormat {
        channels: ChannelCount::new(2).unwrap(),
        rate: SampleRate::new(48_000).unwrap(),
    };

    fn track(uri: &str, level: f32, channels: u16, rate: u32) -> PreparedTrack {
        let channels = ChannelCount::new(channels).unwrap();
        let samples = vec![level; (rate / 100 * u32::from(channels.get())) as usize];
        let buffer = SamplesBuffer::new(channels, SampleRate::new(rate).unwrap(), samples);
        PreparedTrack {
            uri: uri.into(),
            duration: Some(0.01),
            source: Box::new(UniformSourceIterator::new(
                buffer,
                FORMAT.channels,
                FORMAT.rate,
            )),
        }
    }

    #[test]
    fn mixer_joins_tracks_without_silent_samples() {
        let first_samples = track("same", 0.25, 1, 24_000).source.count();
        let (source, window) = TrackSequence::new(track("same", 0.25, 1, 24_000), 1, FORMAT);
        {
            let mut window = window.lock().unwrap();
            assert!(window.reserve_next(1, 0, 1));
            window.install_next(1, track("same", 0.5, 2, 48_000));
        }

        let (mixer, mut output) = mixer::mixer(FORMAT.channels, FORMAT.rate);
        let (player, input) = Player::new();
        player.append(source);
        mixer.add(input);

        // Compare the mixer output to the tracks' samples after format conversion.
        for _ in 0..first_samples {
            assert_eq!(output.next(), Some(0.25));
        }
        assert_eq!(window.lock().unwrap().status().sequence, 0);
        assert_eq!(output.next(), Some(0.5));
        let status = window.lock().unwrap().status();
        assert_eq!(status.sequence, 1);
        assert_eq!(status.position, 0.0);
        assert!(!status.finished);
        for _ in 0..959 {
            assert_eq!(output.next(), Some(0.5));
        }
        assert_eq!(output.next(), Some(0.0));
        assert!(window.lock().unwrap().status().finished);
    }

    #[test]
    fn cancelled_track_cannot_be_installed_after_a_queue_change() {
        let (mut source, window) = TrackSequence::new(track("first", 0.25, 2, 48_000), 1, FORMAT);
        {
            let mut window = window.lock().unwrap();
            assert!(window.reserve_next(1, 0, 1));
            window.install_next(1, track("removed", 0.5, 2, 48_000));
            assert!(window.reserve_next(1, 0, 2));
            window.install_next(1, track("old download", 0.5, 2, 48_000));
            assert!(!window.reserve_next(1, 0, 1));
            window.install_next(2, track("next", 0.75, 2, 48_000));
        }
        assert_eq!(source.nth(960), Some(0.75));
        assert_eq!(window.lock().unwrap().status().uri, "next");
        assert!(!window.lock().unwrap().reserve_next(1, 0, 3));
    }
}
