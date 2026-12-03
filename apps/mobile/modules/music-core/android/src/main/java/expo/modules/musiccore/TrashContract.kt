package expo.modules.musiccore

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts.StartIntentSenderForResult
import androidx.annotation.RequiresApi
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import java.io.Serializable

/** Songs to move into (or back out of) Android's trash. */
data class TrashInput(val uris: ArrayList<String>, val trash: Boolean) : Serializable

/**
 * Android's own "Move to trash?" / "Restore?" dialog (Android 11+). Files
 * in the trash are deleted for good after 30 days.
 */
@RequiresApi(Build.VERSION_CODES.R)
class TrashContract : AppContextActivityResultContract<TrashInput, Boolean> {
  override fun createIntent(context: Context, input: TrashInput): Intent {
    val request = MediaStore.createTrashRequest(
      context.contentResolver,
      input.uris.map(Uri::parse),
      input.trash
    )

    return Intent(StartIntentSenderForResult.ACTION_INTENT_SENDER_REQUEST).putExtra(
      StartIntentSenderForResult.EXTRA_INTENT_SENDER_REQUEST,
      IntentSenderRequest.Builder(request.intentSender).build()
    )
  }

  override fun parseResult(input: TrashInput, resultCode: Int, intent: Intent?): Boolean =
    resultCode == Activity.RESULT_OK
}
