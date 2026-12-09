package expo.modules.musiccore

/**
 * crates/music-mobile over JNI. Every call blocks until it's done, so call
 * from a background thread. Answers are JSON: `{"ok": value}` or
 * `{"err": error}`.
 */
object NativeCore {
  init {
    System.loadLibrary("music_mobile")
  }

  /** Progress and requests from Rust, on Rust's threads. */
  interface Listener {
    fun onEvent(name: String, json: String)
  }

  @JvmStatic external fun init(setup: String, listener: Listener): String

  @JvmStatic external fun call(method: String, args: String): String

  // The equalizer (crates/music-mobile/src/audio.rs), for EqualizerAudioProcessor.
  // These don't need `init` and are quick: fine on the player's audio thread.

  /** A new processor's handle; release it with [effectsRelease]. */
  @JvmStatic external fun effectsCreate(channels: Int, sampleRate: Int): Long

  @JvmStatic external fun effectsConfigure(handle: Long, channels: Int, sampleRate: Int)

  /** Processes the first `count` interleaved samples in place. */
  @JvmStatic external fun effectsProcess(handle: Long, samples: FloatArray, count: Int)

  /** After a seek or a new song. */
  @JvmStatic external fun effectsReset(handle: Long)

  @JvmStatic external fun effectsRelease(handle: Long)

  /** The song now playing (its address), or null for none. */
  @JvmStatic external fun effectsTrack(uri: String?)
}
