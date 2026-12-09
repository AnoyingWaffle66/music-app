//! Sound shaping applied to every song (Settings > Equalizer): loudness
//! normalization, preamp, bass and treble, a 10-band graphic EQ, stereo
//! width and balance, and a limiter so boosts can't clip.
//!
//! The settings live in an [`EffectsHandle`] shared with the UI side. The
//! audio thread never waits on it for long: it checks a version counter once
//! per frame and copies the settings only when they changed.

use rodio::source::SeekError;
use rodio::{ChannelCount, Sample, SampleRate, Source};
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use super::loudness::{normalization_gain_db, Loudness};

/// Centre frequencies of the graphic EQ's bands, in Hz.
pub const BAND_FREQUENCIES: [f64; 10] = [
    31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];
/// About one octave wide, so neighbouring bands meet without big gaps.
const BAND_Q: f64 = 1.41;
const BASS_HZ: f64 = 100.0;
const TREBLE_HZ: f64 = 8000.0;
/// Bass, treble and the EQ's own filters, in processing order.
const FILTER_COUNT: usize = BAND_FREQUENCIES.len() + 2;

/// The most any single gain setting may boost or cut, in dB.
const MAX_SETTING_DB: f32 = 12.0;
/// The limiter keeps peaks under −1 dBFS.
const LIMIT_CEILING: f64 = 0.891;
/// How quickly gain changes (preamp, a song's measured loudness arriving)
/// are followed, so they don't click.
const GAIN_SMOOTHING_SECONDS: f64 = 0.15;
const LIMITER_RELEASE_SECONDS: f64 = 0.15;

/// What the user set, as the frontend sends it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EffectsSettings {
    /// Whether the EQ, preamp, balance and width apply. Normalization has its
    /// own switch.
    pub enabled: bool,
    pub preamp_db: f32,
    pub bass_db: f32,
    pub treble_db: f32,
    /// Gains of the bands at [`BAND_FREQUENCIES`], in dB.
    pub bands: [f32; 10],
    /// −1 (left only) to 1 (right only).
    pub balance: f32,
    /// 0 (mono) to 2 (twice as wide); 1 leaves the stereo image as it is.
    pub width: f32,
    /// Whether songs are brought to `target_lufs`.
    pub normalize: bool,
    pub target_lufs: f32,
}

impl Default for EffectsSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            preamp_db: 0.0,
            bass_db: 0.0,
            treble_db: 0.0,
            bands: [0.0; 10],
            balance: 0.0,
            width: 1.0,
            normalize: false,
            target_lufs: -14.0,
        }
    }
}

fn clamp_finite(value: f32, min: f32, max: f32, fallback: f32) -> f32 {
    if value.is_finite() { value.clamp(min, max) } else { fallback }
}

impl EffectsSettings {
    /// Values kept in range, so a bad message can't make the output blow up.
    fn sanitized(mut self) -> Self {
        let db = |value: f32| clamp_finite(value, -MAX_SETTING_DB, MAX_SETTING_DB, 0.0);
        self.preamp_db = db(self.preamp_db);
        self.bass_db = db(self.bass_db);
        self.treble_db = db(self.treble_db);
        for band in &mut self.bands {
            *band = db(*band);
        }
        self.balance = clamp_finite(self.balance, -1.0, 1.0, 0.0);
        self.width = clamp_finite(self.width, 0.0, 2.0, 1.0);
        self.target_lufs = clamp_finite(self.target_lufs, -30.0, -5.0, -14.0);
        self
    }
}

struct Shared {
    settings: Mutex<EffectsSettings>,
    /// The current song's measured loudness, once known.
    loudness: Mutex<Option<Loudness>>,
    /// Bumped on every change, so sources know to re-read.
    version: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Shared handle to the settings. Cheap to clone.
#[derive(Clone)]
pub struct EffectsHandle(Arc<Shared>);

impl EffectsHandle {
    pub fn new() -> Self {
        Self(Arc::new(Shared {
            settings: Mutex::new(EffectsSettings::default()),
            loudness: Mutex::new(None),
            version: AtomicU64::new(1),
        }))
    }

    pub fn settings(&self) -> EffectsSettings {
        lock(&self.0.settings).clone()
    }

    /// Replaces the settings, returning the previous ones.
    pub fn set(&self, settings: EffectsSettings) -> EffectsSettings {
        let previous = std::mem::replace(&mut *lock(&self.0.settings), settings.sanitized());
        self.0.version.fetch_add(1, Ordering::Release);
        previous
    }

    /// The current song's loudness: `None` while it's unknown (no change in level).
    pub fn set_track_loudness(&self, loudness: Option<Loudness>) {
        *lock(&self.0.loudness) = loudness;
        self.0.version.fetch_add(1, Ordering::Release);
    }

    fn version(&self) -> u64 {
        self.0.version.load(Ordering::Acquire)
    }

    fn params(&self, sample_rate: u32) -> Params {
        let settings = self.settings();
        let loudness = *lock(&self.0.loudness);
        Params::new(&settings, loudness, sample_rate)
    }
}

/// Coefficients of one biquad filter, normalized so a0 = 1.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Coeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

impl Coeffs {
    fn normalized(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Self {
        Self { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
    }

    // The filters below are from Robert Bristow-Johnson's Audio EQ Cookbook.

    fn peaking(frequency: f64, q: f64, gain_db: f64, sample_rate: f64) -> Self {
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * frequency / sample_rate;
        let (sin, cos) = w0.sin_cos();
        let alpha = sin / (2.0 * q);
        Self::normalized(
            1.0 + alpha * a,
            -2.0 * cos,
            1.0 - alpha * a,
            1.0 + alpha / a,
            -2.0 * cos,
            1.0 - alpha / a,
        )
    }

    /// Shelf slope S = 1: as steep as it goes without a bump.
    fn shelf(frequency: f64, gain_db: f64, sample_rate: f64, high: bool) -> Self {
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * frequency / sample_rate;
        let (sin, cos) = w0.sin_cos();
        let alpha = sin / 2.0 * 2f64.sqrt();
        let root = 2.0 * a.sqrt() * alpha;
        // A high shelf is the low shelf with the sign of cos flipped (and
        // b1 and a1 negated).
        let (cos, sign) = if high { (-cos, -1.0) } else { (cos, 1.0) };
        Self::normalized(
            a * ((a + 1.0) - (a - 1.0) * cos + root),
            sign * 2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
            a * ((a + 1.0) - (a - 1.0) * cos - root),
            (a + 1.0) + (a - 1.0) * cos + root,
            sign * -2.0 * ((a - 1.0) + (a + 1.0) * cos),
            (a + 1.0) + (a - 1.0) * cos - root,
        )
    }
}

/// Everything the processing needs, worked out from the settings once per change.
#[derive(Clone, Debug)]
struct Params {
    /// Anything to do beyond the gain.
    shaping: bool,
    /// Preamp and normalization, linear.
    gain: f64,
    /// `None` where a filter is flat (or above what the sample rate can hold).
    filters: [Option<Coeffs>; FILTER_COUNT],
    width: f64,
    left: f64,
    right: f64,
}

impl Params {
    fn new(settings: &EffectsSettings, loudness: Option<Loudness>, sample_rate: u32) -> Self {
        let rate = f64::from(sample_rate.max(1));
        let normalization_db = match (settings.normalize, loudness) {
            (true, Some(loudness)) => normalization_gain_db(&loudness, f64::from(settings.target_lufs)),
            _ => 0.0,
        };

        let mut filters = [None; FILTER_COUNT];
        let mut preamp_db = 0.0;
        let mut width = 1.0;
        let mut balance = 0.0;

        if settings.enabled {
            preamp_db = f64::from(settings.preamp_db);
            width = f64::from(settings.width);
            balance = f64::from(settings.balance);

            // Filters past ~0.45 of the sample rate would be unstable or meaningless.
            let usable = |frequency: f64| frequency < rate * 0.45;
            if settings.bass_db != 0.0 && usable(BASS_HZ) {
                filters[0] = Some(Coeffs::shelf(BASS_HZ, f64::from(settings.bass_db), rate, false));
            }
            for (index, (&frequency, &gain)) in BAND_FREQUENCIES.iter().zip(&settings.bands).enumerate() {
                if gain != 0.0 && usable(frequency) {
                    filters[index + 1] = Some(Coeffs::peaking(frequency, BAND_Q, f64::from(gain), rate));
                }
            }
            if settings.treble_db != 0.0 && usable(TREBLE_HZ) {
                filters[FILTER_COUNT - 1] = Some(Coeffs::shelf(TREBLE_HZ, f64::from(settings.treble_db), rate, true));
            }
        }

        // Balance turns the other side down rather than this side up.
        let left = (1.0 - balance).min(1.0);
        let right = (1.0 + balance).min(1.0);

        Self {
            shaping: filters.iter().any(Option::is_some) || width != 1.0 || balance != 0.0,
            gain: 10f64.powf((preamp_db + normalization_db) / 20.0),
            filters,
            width,
            left,
            right,
        }
    }

    fn is_identity(&self) -> bool {
        !self.shaping && self.gain == 1.0
    }
}

/// Passes a source through the effects. When nothing is set it hands the
/// samples on untouched.
pub struct EffectsSource<S: Source> {
    inner: S,
    handle: EffectsHandle,
    /// The settings version `params` was made from.
    version: u64,
    params: Params,
    sample_rate: u32,
    channels: u16,
    /// Filter memory: `[z1, z2]` for each filter and channel.
    state: Vec<[f64; 2]>,
    /// The gain applied now, moving towards `params.gain`.
    gain: f64,
    gain_step: f64,
    limiter_gain: f64,
    limiter_release: f64,
    /// Whether the last frame went through untouched.
    bypassed: bool,
    /// The frame being handed out, and the next sample of it to hand out.
    frame: Vec<Sample>,
    position: usize,
}

impl<S: Source> EffectsSource<S> {
    pub fn new(inner: S, handle: EffectsHandle) -> Self {
        let sample_rate = inner.sample_rate().get();
        let channels = inner.channels().get();
        let version = handle.version();
        let params = handle.params(sample_rate);
        // A song starts at its level, not fading towards it.
        let gain = params.gain;

        let mut source = Self {
            inner,
            handle,
            version,
            params,
            sample_rate,
            channels,
            state: Vec::new(),
            gain,
            gain_step: 0.0,
            limiter_gain: 1.0,
            limiter_release: 0.0,
            bypassed: true,
            frame: Vec::with_capacity(usize::from(channels)),
            position: 0,
        };
        source.configure();
        source
    }

    /// After a change of sample rate or channel count.
    fn configure(&mut self) {
        let rate = f64::from(self.sample_rate.max(1));
        self.gain_step = 1.0 - (-1.0 / (GAIN_SMOOTHING_SECONDS * rate)).exp();
        self.limiter_release = 1.0 - (-1.0 / (LIMITER_RELEASE_SECONDS * rate)).exp();
        self.state = vec![[0.0; 2]; FILTER_COUNT * usize::from(self.channels)];
        self.params = self.handle.params(self.sample_rate);
        self.version = self.handle.version();
    }

    fn refresh(&mut self) {
        let params = self.handle.params(self.sample_rate);
        // A filter turned off starts from silence when it's turned back on.
        let channels = usize::from(self.channels);
        for (index, filter) in params.filters.iter().enumerate() {
            if filter.is_none() {
                self.state[index * channels..(index + 1) * channels].fill([0.0; 2]);
            }
        }
        self.params = params;
    }

    fn reset(&mut self) {
        self.state.fill([0.0; 2]);
        self.limiter_gain = 1.0;
        self.gain = self.params.gain;
        self.frame.clear();
        self.position = 0;
    }

    fn process_frame(&mut self) {
        if self.params.is_identity() && (self.gain - 1.0).abs() < 1e-4 {
            self.gain = 1.0;
            if !self.bypassed {
                self.bypassed = true;
                self.state.fill([0.0; 2]);
                self.limiter_gain = 1.0;
            }
            return;
        }
        self.bypassed = false;

        self.gain += (self.params.gain - self.gain) * self.gain_step;
        let channels = usize::from(self.channels);

        let mut frame = [0f64; 8];
        let count = self.frame.len().min(frame.len());
        for (channel, out) in frame.iter_mut().enumerate().take(count) {
            let mut x = f64::from(self.frame[channel]) * self.gain;
            for (index, filter) in self.params.filters.iter().enumerate() {
                let Some(c) = filter else { continue };
                let z = &mut self.state[index * channels + channel];
                // Transposed direct form II.
                let y = c.b0 * x + z[0];
                z[0] = c.b1 * x - c.a1 * y + z[1];
                z[1] = c.b2 * x - c.a2 * y;
                x = y;
            }
            *out = x;
        }

        if count == 2 {
            let mid = (frame[0] + frame[1]) * 0.5;
            let side = (frame[0] - frame[1]) * 0.5 * self.params.width;
            frame[0] = (mid + side) * self.params.left;
            frame[1] = (mid - side) * self.params.right;
        }

        // Instant attack, smooth release: peaks never pass the ceiling.
        let peak = frame[..count].iter().fold(0f64, |peak, x| peak.max(x.abs()));
        let target = if peak > LIMIT_CEILING { LIMIT_CEILING / peak } else { 1.0 };
        if target < self.limiter_gain {
            self.limiter_gain = target;
        } else {
            self.limiter_gain += (target - self.limiter_gain) * self.limiter_release;
        }

        for (sample, x) in self.frame.iter_mut().zip(&frame[..count]) {
            *sample = (x * self.limiter_gain).clamp(-1.0, 1.0) as Sample;
        }
    }
}

impl<S: Source> Iterator for EffectsSource<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        if let Some(&sample) = self.frame.get(self.position) {
            self.position += 1;
            return Some(sample);
        }

        // The next frame, whole: width and balance need every channel at once.
        let channels = self.inner.channels().get().max(1);
        let sample_rate = self.inner.sample_rate().get();
        self.frame.clear();
        self.position = 0;
        self.frame.push(self.inner.next()?);
        for _ in 1..channels {
            match self.inner.next() {
                Some(sample) => self.frame.push(sample),
                None => break,
            }
        }

        if channels != self.channels || sample_rate != self.sample_rate {
            self.channels = channels;
            self.sample_rate = sample_rate;
            self.configure();
        }
        let version = self.handle.version();
        if version != self.version {
            self.version = version;
            self.refresh();
        }

        // A cut-off last frame is passed on as it is.
        if self.frame.len() == usize::from(channels) {
            self.process_frame();
        }

        self.position = 1;
        Some(self.frame[0])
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
        if self.inner.channels().get() != self.channels || self.inner.sample_rate().get() != self.sample_rate {
            return Some(pending);
        }
        self.inner.current_span_len().map(|len| len + pending)
    }

    fn channels(&self) -> ChannelCount {
        if self.position < self.frame.len() {
            ChannelCount::new(self.channels).unwrap_or(self.inner.channels())
        } else {
            self.inner.channels()
        }
    }

    fn sample_rate(&self) -> SampleRate {
        if self.position < self.frame.len() {
            SampleRate::new(self.sample_rate).unwrap_or(self.inner.sample_rate())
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
        self.reset();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;

    const RATE: u32 = 48_000;

    fn sine(frequency: f64, amplitude: f64, seconds: f64) -> Vec<Sample> {
        let count = (f64::from(RATE) * seconds) as usize;
        (0..count)
            .map(|i| (amplitude * (2.0 * PI * frequency * i as f64 / f64::from(RATE)).sin()) as Sample)
            .collect()
    }

    fn stereo(left: &[Sample], right: &[Sample]) -> Vec<Sample> {
        left.iter().zip(right).flat_map(|(&l, &r)| [l, r]).collect()
    }

    fn run(samples: Vec<Sample>, channels: u16, settings: EffectsSettings) -> Vec<Sample> {
        let handle = EffectsHandle::new();
        handle.set(settings);
        let buffer = SamplesBuffer::new(
            ChannelCount::new(channels).unwrap(),
            SampleRate::new(RATE).unwrap(),
            samples,
        );
        EffectsSource::new(buffer, handle).collect()
    }

    /// RMS over the second half, after the filters have settled.
    fn rms(samples: &[Sample]) -> f64 {
        let tail = &samples[samples.len() / 2..];
        (tail.iter().map(|&s| f64::from(s) * f64::from(s)).sum::<f64>() / tail.len() as f64).sqrt()
    }

    fn db(ratio: f64) -> f64 {
        20.0 * ratio.log10()
    }

    #[test]
    fn flat_settings_pass_samples_through_untouched() {
        let input = stereo(&sine(440.0, 0.5, 0.2), &sine(660.0, 0.3, 0.2));
        assert_eq!(run(input.clone(), 2, EffectsSettings::default()), input);
    }

    #[test]
    fn a_band_boosts_its_own_frequency_only() {
        let mut settings = EffectsSettings::default();
        settings.bands[5] = 6.0; // 1 kHz

        let at_1k = sine(1000.0, 0.1, 1.0);
        let boosted = db(rms(&run(at_1k.clone(), 1, settings.clone())) / rms(&at_1k));
        assert!((boosted - 6.0).abs() < 0.3, "1 kHz changed by {boosted} dB");

        let at_100 = sine(100.0, 0.1, 1.0);
        let untouched = db(rms(&run(at_100.clone(), 1, settings)) / rms(&at_100));
        assert!(untouched.abs() < 0.3, "100 Hz changed by {untouched} dB");
    }

    #[test]
    fn bass_and_treble_shelves_reach_their_gain() {
        let settings = EffectsSettings { bass_db: 6.0, treble_db: -6.0, ..Default::default() };

        let low = sine(30.0, 0.1, 1.0);
        let low_change = db(rms(&run(low.clone(), 1, settings.clone())) / rms(&low));
        assert!((low_change - 6.0).abs() < 0.5, "30 Hz changed by {low_change} dB");

        let high = sine(16000.0, 0.1, 1.0);
        let high_change = db(rms(&run(high.clone(), 1, settings)) / rms(&high));
        assert!((high_change + 6.0).abs() < 0.5, "16 kHz changed by {high_change} dB");
    }

    #[test]
    fn the_limiter_keeps_boosts_from_clipping() {
        let settings = EffectsSettings { preamp_db: 12.0, bass_db: 12.0, ..Default::default() };
        let output = run(sine(60.0, 0.9, 0.5), 1, settings);
        assert!(output.iter().all(|s| s.abs() <= 1.0));
        assert!(output.iter().all(|s| f64::from(s.abs()) <= LIMIT_CEILING + 1e-6));
    }

    #[test]
    fn zero_width_is_mono() {
        let input = stereo(&sine(440.0, 0.5, 0.1), &sine(660.0, 0.3, 0.1));
        let output = run(input, 2, EffectsSettings { width: 0.0, ..Default::default() });
        for frame in output.chunks(2) {
            assert!((frame[0] - frame[1]).abs() < 1e-6);
        }
    }

    #[test]
    fn full_left_balance_silences_the_right() {
        let input = stereo(&sine(440.0, 0.5, 0.1), &sine(660.0, 0.5, 0.1));
        let output = run(input.clone(), 2, EffectsSettings { balance: -1.0, ..Default::default() });
        for (out, original) in output.chunks(2).zip(input.chunks(2)) {
            assert_eq!(out[1], 0.0);
            assert!((out[0] - original[0]).abs() < 1e-6);
        }
    }

    #[test]
    fn the_effects_switch_turns_everything_but_normalization_off() {
        let mut settings = EffectsSettings { enabled: false, preamp_db: 6.0, balance: 1.0, ..Default::default() };
        settings.bands = [12.0; 10];
        let input = sine(440.0, 0.5, 0.1);
        assert_eq!(run(input.clone(), 1, settings), input);
    }

    #[test]
    fn normalization_applies_the_measured_gain() {
        let handle = EffectsHandle::new();
        handle.set(EffectsSettings { normalize: true, target_lufs: -14.0, ..Default::default() });
        // 6 dB too loud.
        handle.set_track_loudness(Some(Loudness { integrated_lufs: -8.0, sample_peak: 0.5 }));

        let input = sine(440.0, 0.25, 0.5);
        let buffer = SamplesBuffer::new(ChannelCount::new(1).unwrap(), SampleRate::new(RATE).unwrap(), input.clone());
        let output: Vec<Sample> = EffectsSource::new(buffer, handle).collect();
        let change = db(rms(&output) / rms(&input));
        assert!((change + 6.0).abs() < 0.1, "changed by {change} dB");
    }

    #[test]
    fn bad_values_are_kept_in_range() {
        let settings = EffectsSettings { preamp_db: f32::NAN, bass_db: 99.0, width: -3.0, ..Default::default() }.sanitized();
        assert_eq!(settings.preamp_db, 0.0);
        assert_eq!(settings.bass_db, MAX_SETTING_DB);
        assert_eq!(settings.width, 0.0);
    }
}
