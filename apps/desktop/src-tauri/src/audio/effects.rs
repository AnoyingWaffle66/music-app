//! Plays songs through the equalizer (crates/music-audio): a rodio source
//! wrapping a [`Processor`].

use rodio::source::SeekError;
use rodio::{ChannelCount, Sample, SampleRate, Source};
use std::time::Duration;

pub use music_audio::effects::{EffectsHandle, EffectsSettings};
use music_audio::effects::Processor;

/// Passes a source through the effects. When nothing is set it hands the
/// samples on untouched.
pub struct EffectsSource<S: Source> {
    inner: S,
    processor: Processor,
    /// The frame being handed out, and the next sample of it to hand out.
    frame: Vec<f32>,
    position: usize,
}

impl<S: Source> EffectsSource<S> {
    pub fn new(inner: S, handle: EffectsHandle) -> Self {
        let processor = Processor::new(handle, inner.channels().get(), inner.sample_rate().get());
        Self { inner, processor, frame: Vec::new(), position: 0 }
    }
}

impl<S: Source> Iterator for EffectsSource<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        if let Some(&sample) = self.frame.get(self.position) {
            self.position += 1;
            return Some(sample as Sample);
        }

        // The next frame, whole: width and balance need every channel at once.
        let channels = self.inner.channels().get().max(1);
        let sample_rate = self.inner.sample_rate().get();
        self.frame.clear();
        self.position = 0;
        self.frame.push(self.inner.next()? as f32);
        for _ in 1..channels {
            match self.inner.next() {
                Some(sample) => self.frame.push(sample as f32),
                None => break,
            }
        }

        self.processor.configure(channels, sample_rate);
        // A cut-off last frame is passed on as it is.
        self.processor.process_frame(&mut self.frame);

        self.position = 1;
        Some(self.frame[0] as Sample)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let pending = self.frame.len() - self.position;
        let (low, high) = self.inner.size_hint();
        (low + pending, high.map(|high| high + pending))
    }
}

impl<S: Source> Source for EffectsSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        let pending = self.frame.len() - self.position;
        if pending == 0 {
            return self.inner.current_span_len();
        }
        // Read ahead past the end of a span: what's left of it is this frame.
        if self.inner.channels().get() != self.processor.channels()
            || self.inner.sample_rate().get() != self.processor.sample_rate()
        {
            return Some(pending);
        }
        self.inner.current_span_len().map(|len| len + pending)
    }

    fn channels(&self) -> ChannelCount {
        if self.position < self.frame.len() {
            ChannelCount::new(self.processor.channels()).unwrap_or(self.inner.channels())
        } else {
            self.inner.channels()
        }
    }

    fn sample_rate(&self) -> SampleRate {
        if self.position < self.frame.len() {
            SampleRate::new(self.processor.sample_rate()).unwrap_or(self.inner.sample_rate())
        } else {
            self.inner.sample_rate()
        }
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    // The default implementation reports seeking as unsupported, so this
    // must be forwarded or seeking would break.
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.inner.try_seek(pos)?;
        self.processor.reset();
        self.frame.clear();
        self.position = 0;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;

    fn source(samples: Vec<Sample>) -> SamplesBuffer {
        SamplesBuffer::new(ChannelCount::new(2).unwrap(), SampleRate::new(48_000).unwrap(), samples)
    }

    #[test]
    fn flat_settings_pass_samples_through_untouched() {
        let input: Vec<Sample> = (0..2000).map(|i| ((i as Sample) * 0.01).sin() * 0.5).collect();
        let output: Vec<Sample> = EffectsSource::new(source(input.clone()), EffectsHandle::new()).collect();
        assert_eq!(output, input);
    }

    #[test]
    fn frames_stay_whole() {
        let handle = EffectsHandle::new();
        handle.set(EffectsSettings { balance: -1.0, ..Default::default() });
        let input: Vec<Sample> = (0..2000).map(|i| if i % 2 == 0 { 0.5 } else { 0.25 }).collect();
        let output: Vec<Sample> = EffectsSource::new(source(input), handle).collect();
        assert_eq!(output.len(), 2000);
        assert!(output.chunks(2).all(|frame| frame[1] == 0.0 && frame[0] == 0.5));
    }
}
