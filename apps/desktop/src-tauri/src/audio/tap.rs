//! Copies the decoded audio into a small ring buffer so the frontend's
//! visualizer can read the most recent samples.

use rodio::source::SeekError;
use rodio::{ChannelCount, Sample, SampleRate, Source};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Mono samples kept for the visualizer (enough for one 2048-point FFT plus slack).
const RING_CAPACITY: usize = 4096;
/// Samples sent to the frontend per request.
pub const FRAME_SAMPLES: usize = 2048;
/// Samples collected locally before taking the lock, so the audio thread
/// doesn't lock once per sample.
const CHUNK: usize = 512;

struct TapState {
    ring: Vec<f32>,
    /// Next write position in `ring`.
    write: usize,
    sample_rate: u32,
}

/// Shared handle to the latest audio. Cheap to clone.
#[derive(Clone)]
pub struct SampleTap {
    state: Arc<Mutex<TapState>>,
}

impl SampleTap {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(TapState {
                ring: vec![0.0; RING_CAPACITY],
                write: 0,
                sample_rate: 44_100,
            })),
        }
    }

    /// Silences the buffer (new track, seek) so stale audio isn't shown.
    pub fn clear(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.ring.fill(0.0);
        }
    }

    fn push(&self, samples: &[f32], sample_rate: u32) {
        let Ok(mut state) = self.state.lock() else { return };

        state.sample_rate = sample_rate;

        for &sample in samples {
            let write = state.write;
            state.ring[write] = sample;
            state.write = (write + 1) % RING_CAPACITY;
        }
    }

    /// Little-endian bytes: the sample rate as `f32`, then the latest
    /// `FRAME_SAMPLES` mono samples, oldest first.
    pub fn frame_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity((FRAME_SAMPLES + 1) * 4);

        let Ok(state) = self.state.lock() else {
            bytes.resize((FRAME_SAMPLES + 1) * 4, 0);
            return bytes;
        };

        bytes.extend_from_slice(&(state.sample_rate as f32).to_le_bytes());

        let start = (state.write + RING_CAPACITY - FRAME_SAMPLES) % RING_CAPACITY;

        for i in 0..FRAME_SAMPLES {
            let sample = state.ring[(start + i) % RING_CAPACITY];
            bytes.extend_from_slice(&sample.to_le_bytes());
        }

        bytes
    }
}

/// Passes a source through unchanged while copying a mono mix of it into a
/// `SampleTap`. Sits before the player's volume, so the visualizer doesn't
/// depend on the volume slider.
pub struct TappedSource<S: Source> {
    inner: S,
    tap: SampleTap,
    pending: Vec<f32>,
    /// Sum of the current frame's channels so far.
    frame_sum: f32,
    /// Index of the next sample within its frame.
    channel: u16,
    channels: u16,
}

impl<S: Source> TappedSource<S> {
    pub fn new(inner: S, tap: SampleTap) -> Self {
        tap.clear();

        let channels = inner.channels().get();

        Self {
            inner,
            tap,
            pending: Vec::with_capacity(CHUNK),
            frame_sum: 0.0,
            channel: 0,
            channels,
        }
    }

    fn flush(&mut self) {
        self.tap.push(&self.pending, self.inner.sample_rate().get());
        self.pending.clear();
    }
}

impl<S: Source> Iterator for TappedSource<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        let sample = self.inner.next()?;

        if self.channel == 0 {
            // The channel count can change between spans; re-read at each frame.
            self.channels = self.inner.channels().get().max(1);
        }

        self.frame_sum += sample as f32;
        self.channel += 1;

        if self.channel >= self.channels {
            self.pending.push(self.frame_sum / self.channels as f32);
            self.frame_sum = 0.0;
            self.channel = 0;

            if self.pending.len() >= CHUNK {
                self.flush();
            }
        }

        Some(sample)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<S: Source> Source for TappedSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    // The default implementation reports seeking as unsupported, so this
    // must be forwarded or seeking would break.
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.inner.try_seek(pos)?;

        self.pending.clear();
        self.frame_sum = 0.0;
        self.channel = 0;
        self.tap.clear();

        Ok(())
    }
}
