package expo.modules.musiccore

import android.Manifest
import android.content.Context
import android.content.Intent
import android.media.MediaScannerConnection
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import androidx.annotation.RequiresApi
import android.os.Environment
import com.yausername.youtubedl_android.YoutubeDL
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

class MusicCoreException(message: String, cause: Throwable? = null) : CodedException("ERR_MUSIC_CORE", message, cause)

/**
 * The phone's own music: music-core (Rust, crates/music-mobile) for the
 * library, covers, online search, downloads and Spotify; yt-dlp from
 * youtubedl-android; and the Android pieces around them (the audio
 * permission, the media index, the trash).
 */
class MusicCoreModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw MusicCoreException("No React context")

  private var trashLauncher: AppContextActivityResultLauncher<TrashInput, Boolean>? = null
  private var allFilesLauncher: AppContextActivityResultLauncher<AllFilesAccessInput, Boolean>? = null

  /** Held while peer sync looks for devices: Android drops mDNS packets without it. */
  private var multicastLock: WifiManager.MulticastLock? = null

  private val listener = object : NativeCore.Listener {
    override fun onEvent(name: String, json: String) {
      when (name) {
        "download:update" -> sendEvent("onDownload", mapOf("json" to json))
        "redownload:update" -> sendEvent("onRedownload", mapOf("json" to json))
        "peer:status", "peer:changed", "peer:removed", "peer:paired", "peer:moved", "peer:files" ->
          sendEvent("onPeer", mapOf("name" to name, "json" to json))
        // The Spotify login: Spotify redirects back to music-core's
        // loopback port once the user approves.
        "open-url" -> {
          val url = JSONArray("[$json]").getString(0)
          val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          context.startActivity(intent)
        }
      }
    }
  }

  /**
   * "Music and audio" (Android 13+), else storage. Up to Android 10 that
   * includes writing, which later versions grant by folder instead.
   */
  private val audioPermissions: Array<String>
    get() = when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(Manifest.permission.READ_MEDIA_AUDIO)
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
      else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE)
    }

  override fun definition() = ModuleDefinition {
    Name("MusicCore")

    Events("onDownload", "onRedownload", "onPeer")

    RegisterActivityContracts {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        trashLauncher = registerForActivityResult(TrashContract())
        allFilesLauncher = registerForActivityResult(AllFilesAccessContract())
      }
    }

    /**
     * Unpacks yt-dlp's Python (first run, or after an app update) and
     * starts music-core. Safe to call again.
     */
    AsyncFunction("start") Coroutine { ->
      withContext(Dispatchers.IO) { start() }
    }

    /** One music-core call (see crates/music-mobile): JSON in, JSON out. */
    AsyncFunction("call") Coroutine { method: String, args: String ->
      withContext(Dispatchers.IO) { NativeCore.call(method, args) }
    }

    /** Updates yt-dlp from its GitHub releases; returns its version. */
    AsyncFunction("updateYtDlp") Coroutine { ->
      withContext(Dispatchers.IO) {
        val youtubeDl = YoutubeDL.getInstance()
        youtubeDl.updateYoutubeDL(context, YoutubeDL.UpdateChannel.STABLE)
        youtubeDl.version(context)
      }
    }

    /**
     * Peer sync finds devices with mDNS (multicast), which Android filters
     * out unless an app holds a multicast lock. Held while the app is open
     * and syncing with devices; released in the background to save battery.
     */
    Function("setPeerDiscovery") { on: Boolean ->
      if (on) {
        if (multicastLock?.isHeld != true) {
          val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
          multicastLock = wifi.createMulticastLock("music-peer").apply {
            setReferenceCounted(false)
            acquire()
          }
        }
      } else {
        multicastLock?.takeIf { it.isHeld }?.release()
        multicastLock = null
      }
    }

    /** The phone's Music folder (`/storage/emulated/0/Music`). */
    Function("defaultMusicFolder") {
      Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC).absolutePath
    }

    AsyncFunction("getAudioPermission") { promise: Promise ->
      Permissions.getPermissionsWithPermissionsManager(appContext.permissions, promise, *audioPermissions)
    }

    AsyncFunction("requestAudioPermission") { promise: Promise ->
      Permissions.askForPermissionsWithPermissionsManager(appContext.permissions, promise, *audioPermissions)
    }

    /**
     * Whether the app can create songs in a folder by path, which is what
     * music-core does. Android 11+ allows that only in its standard folders
     * (Music, Download…) unless the app has "All files access". Tries it,
     * with an audio file name, as Music/ takes nothing else.
     */
    AsyncFunction("canWriteFolder") Coroutine { path: String ->
      withContext(Dispatchers.IO) { canWrite(File(path)) }
    }

    /** Whether the app has "All files access" (always, before Android 11). */
    Function("hasAllFilesAccess") {
      Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()
    }

    /** Opens Android's "All files access" screen; returns whether it's on afterwards. */
    AsyncFunction("requestAllFilesAccess") Coroutine { ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()) {
        return@Coroutine true
      }
      val launcher = allFilesLauncher ?: throw MusicCoreException("Android's settings aren't available")
      launcher.launch(AllFilesAccessInput())
      Environment.isExternalStorageManager()
    }

    /**
     * Adds files to Android's media index (new downloads, copied songs) so
     * other apps and the trash can see them. Returns each file's media uri,
     * or null where the index refused it.
     */
    AsyncFunction("scanFiles") Coroutine { paths: List<String> ->
      paths.map { mediaUri(it)?.toString() }
    }

    /**
     * Moves songs to Android's trash after its own confirmation. Returns
     * the media uri of each song (to restore it), or null when the user
     * said no. Before Android 11, which has no trash, deletes them.
     */
    AsyncFunction("trash") Coroutine { paths: List<String> ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        withContext(Dispatchers.IO) {
          paths.forEach { path ->
            val file = File(path)
            if (file.exists() && !file.delete()) {
              throw MusicCoreException("Couldn't delete ${file.name}")
            }
          }
        }
        return@Coroutine paths.map { "" }
      }

      val uris = paths.map { path ->
        mediaUri(path)?.toString() ?: throw MusicCoreException("Android doesn't know ${File(path).name}")
      }
      val launcher = trashLauncher ?: throw MusicCoreException("The trash isn't available")
      launcher.launch(TrashInput(ArrayList(uris), true))

      // The dialog's result code isn't reliable here (React Native's
      // activity hands it on late or not at all), so look: a trashed
      // file is renamed away from its path.
      val trashed = withContext(Dispatchers.IO) { paths.all { !File(it).exists() } }
      if (trashed) uris else null
    }

    /** Takes songs back out of Android's trash, after its confirmation. */
    AsyncFunction("untrash") Coroutine { uris: List<String> ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        return@Coroutine false
      }
      val launcher = trashLauncher ?: throw MusicCoreException("The trash isn't available")
      launcher.launch(TrashInput(ArrayList(uris), false))
      // As for trash(): ask the media index rather than the result code.
      withContext(Dispatchers.IO) { uris.none { isTrashed(Uri.parse(it)) } }
    }
  }

  private fun start(): String {
    val context = context
    val youtubeDl = YoutubeDL.getInstance()
    youtubeDl.init(context)

    // The same command and environment youtubedl-android's own execute()
    // builds, so music-core can run yt-dlp itself.
    val nativeDir = File(context.applicationInfo.nativeLibraryDir)
    val baseDir = File(context.noBackupFilesDir, "youtubedl-android")
    val packages = File(baseDir, "packages")
    val pythonDir = File(packages, "python")
    val ytdlp = File(File(baseDir, "yt-dlp"), "yt-dlp")
    val quickJs = File(nativeDir, "libqjs.so")

    val env = JSONArray()
      .put(JSONArray().put("LD_LIBRARY_PATH").put("${pythonDir.absolutePath}/usr/lib"))
      .put(JSONArray().put("SSL_CERT_FILE").put("${pythonDir.absolutePath}/usr/etc/tls/cert.pem"))
      .put(JSONArray().put("PATH").put("${System.getenv("PATH")}:${nativeDir.absolutePath}"))
      .put(JSONArray().put("PYTHONHOME").put("${pythonDir.absolutePath}/usr"))
      .put(JSONArray().put("HOME").put("${pythonDir.absolutePath}/usr"))
      .put(JSONArray().put("TMPDIR").put(context.cacheDir.absolutePath))

    val setup = JSONObject()
      .put("dataDir", context.filesDir.absolutePath)
      .put("cacheDir", context.cacheDir.absolutePath)
      .put("ytdlpProgram", File(nativeDir, "libpython.so").absolutePath)
      .put(
        "ytdlpArgs",
        JSONArray()
          .put(ytdlp.absolutePath)
          .put("--no-cache-dir")
      )
      .put("ytdlpEnv", env)
      .put(
        "jsRuntimeArgs",
        if (quickJs.exists()) {
          JSONArray().put("--js-runtimes").put("quickjs:${quickJs.absolutePath}")
        } else {
          JSONArray()
        }
      )

    return NativeCore.init(setup.toString(), listener)
  }

  private fun canWrite(folder: File): Boolean {
    val probe = File(folder, ".music-write-test-${System.nanoTime()}.m4a")
    return try {
      folder.mkdirs()
      probe.outputStream().use { it.write(0) }
      true
    } catch (error: Exception) {
      false
    } finally {
      probe.delete()
    }
  }

  /** Whether a media item is in Android's trash (false once it's gone for good). */
  @RequiresApi(Build.VERSION_CODES.R)
  private fun isTrashed(uri: Uri): Boolean {
    val query = Bundle().apply {
      putInt(MediaStore.QUERY_ARG_MATCH_TRASHED, MediaStore.MATCH_INCLUDE)
    }
    context.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.IS_TRASHED), query, null)?.use { cursor ->
      return cursor.moveToFirst() && cursor.getInt(0) == 1
    }
    return false
  }

  /** The media index's uri for a file, adding the file to it if needed. */
  private suspend fun mediaUri(path: String): Uri? = suspendCancellableCoroutine { continuation ->
    MediaScannerConnection.scanFile(context, arrayOf(path), null) { _, uri ->
      if (continuation.isActive) continuation.resume(uri)
    }
  }
}
