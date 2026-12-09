//! Settings > Equalizer on the phone (crates/music-audio).
//!
//! The sound goes through `EqualizerAudioProcessor` (Kotlin), which hands
//! each buffer to a [`Processor`] here over JNI. Every processor reads the
//! one [`EffectsHandle`]: the settings, and how loud the song playing is.
//!
//! Which song is playing comes from the processor (when the player tells it
//! a new song starts, before its sound) or from the playlist moving on,
//! whichever is first: see [`track_changed`].

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{mpsc, LazyLock, Mutex, MutexGuard, OnceLock},
    time::Duration,
};

use jni::{
    objects::{JClass, JFloatArray, JString},
    sys::{jint, jlong},
    JNIEnv,
};
use music_audio::{
    effects::{EffectsHandle, EffectsSettings, Processor},
    loudness::LoudnessAnalyzer,
};
use serde_json::Value;

use crate::{arg, ok};

static EFFECTS: LazyLock<EffectsHandle> = LazyLock::new(EffectsHandle::new);

/// Set up with the rest of music-core (it keeps its measurements in the app's data).
static ANALYZER: OnceLock<LoudnessAnalyzer> = OnceLock::new();

/// A song playing while it downloads is played from an address of the
/// phone's own, not its file: what that address's song is, once it's all here.
static FILES: LazyLock<Mutex<HashMap<String, PathBuf>>> = LazyLock::new(Default::default);

struct Playing {
    /// Bumped for each new song, so a late measurement of an earlier song is dropped.
    generation: u64,
    uri: Option<String>,
}

static PLAYING: Mutex<Playing> = Mutex::new(Playing { generation: 0, uri: None });

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn init(data_dir: &std::path::Path) {
    let _ = ANALYZER.set(LoudnessAnalyzer::new(Some(data_dir.join("loudness.json"))));
}

/// The file a song's address (`file://…`, a path, or a stream's address) is.
fn file_of(uri: &str) -> Option<PathBuf> {
    if let Some(file) = lock(&FILES).get(uri) {
        return Some(file.clone());
    }
    if let Some(path) = uri.strip_prefix("file://") {
        return Some(PathBuf::from(percent_decode(path)));
    }
    uri.starts_with('/').then(|| PathBuf::from(uri))
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) = u8::from_str_radix(&text[i + 1..i + 3], 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A new song is playing (or none). Tells the effects how loud it is: at
/// once if it was measured, else once it is (it plays at its own level meanwhile).
fn track_changed(uri: Option<String>) {
    let generation = {
        let mut playing = lock(&PLAYING);
        if playing.uri == uri {
            return;
        }
        playing.generation += 1;
        playing.uri = uri.clone();
        playing.generation
    };
    measure_playing(generation, uri);
}

fn measure_playing(generation: u64, uri: Option<String>) {
    let file = uri.as_deref().and_then(file_of);
    let analyzer = ANALYZER.get();
    let known = file.as_ref().zip(analyzer).and_then(|(file, analyzer)| analyzer.lookup(file));
    apply(generation, known);

    if known.is_none() && EFFECTS.settings().normalize {
        if let (Some(file), Some(analyzer)) = (file, analyzer) {
            analyzer.analyze_now(file, move |loudness| apply(generation, loudness));
        }
    }
}

/// Only if the song is still the one playing.
fn apply(generation: u64, loudness: Option<music_audio::loudness::Loudness>) {
    let playing = lock(&PLAYING);
    if playing.generation == generation {
        EFFECTS.set_track_loudness(loudness);
    }
}

/// Measures the song playing again (normalization was just turned on, or
/// its file just arrived).
fn remeasure_playing() {
    let (generation, uri) = {
        let playing = lock(&PLAYING);
        (playing.generation, playing.uri.clone())
    };
    measure_playing(generation, uri);
}

fn files(uris: Vec<String>) -> Vec<PathBuf> {
    uris.iter().filter_map(|uri| file_of(uri)).filter(|file| file.is_file()).collect()
}

/// The equalizer's calls from JavaScript, through `NativeCore.call`.
pub fn dispatch(method: &str, args: &Value) -> Option<Result<Value, Value>> {
    let analyzer = ANALYZER.get();
    let result = match method {
        "setAudioEffects" => (|| {
            let settings: EffectsSettings = arg(args, "settings")?;
            let normalize = settings.normalize;
            let previous = EFFECTS.set(settings);
            if normalize && !previous.normalize {
                remeasure_playing();
            }
            if !normalize {
                if let Some(analyzer) = analyzer {
                    analyzer.clear_background();
                }
            }
            ok(())
        })(),
        // Measures a song before it plays, waiting at most `waitMs`. True once it's measured.
        "measureLoudness" => (|| {
            let uri: String = arg(args, "uri")?;
            let wait: u64 = arg(args, "waitMs")?;
            let (Some(file), Some(analyzer)) = (file_of(&uri), analyzer) else { return ok(false) };
            if analyzer.lookup(&file).is_some() {
                return ok(true);
            }
            let (sender, receiver) = mpsc::channel();
            analyzer.analyze_now(file, move |loudness| {
                let _ = sender.send(loudness.is_some());
            });
            ok(receiver.recv_timeout(Duration::from_millis(wait)).unwrap_or(false))
        })(),
        // `uri` (a stream's address) is the song now all in `file`.
        "songFile" => (|| {
            let uri: String = arg(args, "uri")?;
            let file: String = arg(args, "file")?;
            let Some(file) = file_of(&file) else { return ok(()) };
            lock(&FILES).insert(uri.clone(), file);
            if lock(&PLAYING).uri.as_deref() == Some(uri.as_str()) {
                remeasure_playing();
            }
            ok(())
        })(),
        "analyzeSoon" => (|| {
            let uris: Vec<String> = arg(args, "uris")?;
            if let (Some(analyzer), true) = (analyzer, EFFECTS.settings().normalize) {
                analyzer.analyze_soon(files(uris));
            }
            ok(())
        })(),
        "analyzeLibrary" => (|| {
            let uris: Vec<String> = arg(args, "uris")?;
            if let (Some(analyzer), true) = (analyzer, EFFECTS.settings().normalize) {
                analyzer.analyze_in_background(files(uris));
            }
            ok(())
        })(),
        "loudnessBacklog" => ok(analyzer.map_or(0, LoudnessAnalyzer::backlog)),
        _ => return None,
    };
    Some(result)
}

// ---------- The processor, called on the player's audio thread ----------

struct NativeProcessor {
    processor: Processor,
    samples: Vec<f32>,
}

/// A panic must not unwind into the JVM.
fn guarded<T>(fallback: T, run: impl FnOnce() -> T) -> T {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)).unwrap_or(fallback)
}

/// # Safety
/// `handle` is from `effectsCreate` and not released yet.
unsafe fn processor<'a>(handle: jlong) -> Option<&'a mut NativeProcessor> {
    (handle as *mut NativeProcessor).as_mut()
}

/// `NativeCore.effectsCreate(channels, sampleRate)`: a processor's handle.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_effectsCreate<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
    channels: jint,
    sample_rate: jint,
) -> jlong {
    guarded(0, || {
        let processor = Processor::new(EFFECTS.clone(), channels.clamp(1, 64) as u16, sample_rate.max(1) as u32);
        Box::into_raw(Box::new(NativeProcessor { processor, samples: Vec::new() })) as jlong
    })
}

/// `NativeCore.effectsConfigure(handle, channels, sampleRate)`.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_effectsConfigure<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
    channels: jint,
    sample_rate: jint,
) {
    guarded((), || {
        // SAFETY: Kotlin passes a handle it created and hasn't released.
        if let Some(native) = unsafe { processor(handle) } {
            native.processor.configure(channels.clamp(1, 64) as u16, sample_rate.max(1) as u32);
        }
    })
}

/// `NativeCore.effectsProcess(handle, samples, count)`: the first `count`
/// interleaved samples, in place.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_effectsProcess<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
    samples: JFloatArray<'local>,
    count: jint,
) {
    guarded((), || {
        // SAFETY: Kotlin passes a handle it created and hasn't released.
        let Some(native) = (unsafe { processor(handle) }) else { return };
        let count = usize::try_from(count).unwrap_or(0);
        native.samples.resize(count, 0.0);
        if env.get_float_array_region(&samples, 0, &mut native.samples).is_err() {
            let _ = env.exception_clear();
            return;
        }
        native.processor.process(&mut native.samples);
        if env.set_float_array_region(&samples, 0, &native.samples).is_err() {
            let _ = env.exception_clear();
        }
    })
}

/// `NativeCore.effectsReset(handle)`: after a seek or a new song.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_effectsReset<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
) {
    guarded((), || {
        // SAFETY: Kotlin passes a handle it created and hasn't released.
        if let Some(native) = unsafe { processor(handle) } {
            native.processor.reset();
        }
    })
}

/// `NativeCore.effectsRelease(handle)`: the handle can't be used after.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_effectsRelease<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
) {
    guarded((), || {
        if handle != 0 {
            // SAFETY: made by `Box::into_raw` in effectsCreate, released once.
            drop(unsafe { Box::from_raw(handle as *mut NativeProcessor) });
        }
    })
}

/// `NativeCore.effectsTrack(uri)`: the song now playing (null for none).
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_effectsTrack<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    uri: JString<'local>,
) {
    let uri: Option<String> = if uri.is_null() { None } else { env.get_string(&uri).ok().map(Into::into) };
    guarded((), || track_changed(uri));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_addresses_become_paths() {
        assert_eq!(
            file_of("file:///storage/emulated/0/Music/A%20song%20%28live%29.m4a"),
            Some(PathBuf::from("/storage/emulated/0/Music/A song (live).m4a"))
        );
        assert_eq!(file_of("/data/song.mp3"), Some(PathBuf::from("/data/song.mp3")));
        assert_eq!(file_of("http://127.0.0.1:4000/song"), None);
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%e2%9c%93"), "✓");
    }
}
