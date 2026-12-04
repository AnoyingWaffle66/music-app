package expo.modules.musiccore

import android.content.Context
import android.content.ContentResolver
import android.net.Uri
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import java.io.File
import java.io.IOException
import java.util.UUID

private const val EXTERNAL_STORAGE = "com.android.externalstorage.documents"
private const val MAX_COVER_BYTES = 15 * 1024 * 1024
private val coverName = Regex("(cover|folder|album|front)\\.(jpe?g|png|webp|gif|bmp|tiff?|avif)", RegexOption.IGNORE_CASE)

/** Uses the persisted grant from the folder picker for images the audio permission can't open. */
internal fun stageFolderCovers(context: Context, root: File): File? {
  val resolver = context.contentResolver
  val tree = resolver.persistedUriPermissions.firstNotNullOfOrNull { grant ->
    val uri = grant.uri
    if (!grant.isReadPermission || uri.authority != EXTERNAL_STORAGE || !DocumentsContract.isTreeUri(uri)) {
      return@firstNotNullOfOrNull null
    }
    val id = DocumentsContract.getTreeDocumentId(uri)
    val volume = id.substringBefore(':')
    val base = if (volume == "primary") Environment.getExternalStorageDirectory() else File("/storage", volume)
    val grantedFolder = File(base, id.substringAfter(':', "")).normalize()
    uri.takeIf { grantedFolder == root.normalize() }
  } ?: return null

  val output = File(context.cacheDir, "library-covers-${UUID.randomUUID()}")
  val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE)

  fun visit(documentId: String, folder: File, destination: File) {
    val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, documentId)
    val directories = mutableListOf<Pair<String, String>>()
    resolver.query(children, columns, null, null, null)?.use { cursor ->
      while (cursor.moveToNext()) {
        val id = cursor.getString(0)
        val name = cursor.getString(1) ?: continue
        if (name.isEmpty() || name.startsWith('.') || '/' in name || '\\' in name) continue
        val source = File(folder, name)
        if (cursor.getString(2) == Document.MIME_TYPE_DIR) {
          if (source.isDirectory) directories.add(id to name)
        } else if (coverName.matches(name) && !source.canRead() &&
          (cursor.isNull(3) || cursor.getLong(3) <= MAX_COVER_BYTES)
        ) {
          val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
          val target = File(destination, name)
          copyCover(resolver, uri, target)
        }
      }
    }
    for ((id, name) in directories) {
      visit(id, File(folder, name), File(destination, name))
    }
  }

  try {
    visit(DocumentsContract.getTreeDocumentId(tree), root, output)
  } catch (_: SecurityException) {
    // A removed or revoked document can disappear during the scan.
  } catch (_: IOException) {
    // Keep any covers already collected.
  }
  return output.takeIf { it.isDirectory }
}

private fun copyCover(resolver: ContentResolver, uri: Uri, target: File) {
  try {
    resolver.openInputStream(uri)?.use { stream ->
      target.parentFile?.mkdirs()
      target.outputStream().use { output ->
        val buffer = ByteArray(16 * 1024)
        var written = 0
        while (true) {
          val count = stream.read(buffer)
          if (count == -1) break
          written += count
          if (written > MAX_COVER_BYTES) throw IOException("Album cover is too large")
          output.write(buffer, 0, count)
        }
      }
    }
  } catch (_: IOException) {
    target.delete()
  } catch (_: SecurityException) {
    target.delete()
  }
}
