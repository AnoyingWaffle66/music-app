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
}
