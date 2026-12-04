package expo.modules.musiccore

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import androidx.annotation.RequiresApi
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import java.io.Serializable

/** No input: the settings screen is always this app's own. */
class AllFilesAccessInput : Serializable

/**
 * Android's "All files access" screen for this app (Android 11+). Without
 * it, an app may only save songs by path in the standard folders (Music,
 * Download…), not in one like `/storage/emulated/0/MyMusic`. The screen
 * gives no useful result code, so the result is whether access is on now.
 */
@RequiresApi(Build.VERSION_CODES.R)
class AllFilesAccessContract : AppContextActivityResultContract<AllFilesAccessInput, Boolean> {
  override fun createIntent(context: Context, input: AllFilesAccessInput): Intent =
    Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:${context.packageName}"))

  override fun parseResult(input: AllFilesAccessInput, resultCode: Int, intent: Intent?): Boolean =
    Environment.isExternalStorageManager()
}
