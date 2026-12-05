package expo.modules.musicssh

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/**
 * Playing a server song while it downloads.
 *
 * The player can't sign its requests to the server, so songs are downloaded
 * first. Here the download writes the song's partial file as usual, and a
 * small HTTP server on 127.0.0.1 hands the player that file as it grows:
 * reads past what's in wait for it. So the song starts once its first bytes
 * are in, is still downloaded once, and ends up where the download puts it.
 */
class SongStreams {
  private class Download(val part: File, val target: File, val length: Long) {
    private val lock = Object()
    private var written = 0L
    private var done = false
    private var error: String? = null
    private val waiters = mutableListOf<(String?) -> Unit>()

    fun wrote(bytes: Int) = synchronized(lock) {
      written += bytes
      lock.notifyAll()
    }

    fun end(failure: String?) {
      val toCall = synchronized(lock) {
        done = true
        error = failure
        lock.notifyAll()
        waiters.toList().also { waiters.clear() }
      }
      toCall.forEach { it(failure) }
    }

    /** Calls `then` (with the error, if it failed) once the download ends. */
    fun whenDone(then: (String?) -> Unit) {
      val ended = synchronized(lock) {
        if (!done) waiters.add(then)
        done
      }
      if (ended) then(error)
    }

    /** Bytes readable from `position` now, waiting for at least one (0 at the end). */
    fun available(position: Long): Long {
      synchronized(lock) {
        var waitedSince = System.currentTimeMillis()
        var lastWritten = written
        while (true) {
          if (position >= length) return 0
          if (written > position) return written - position
          error?.let { throw IOException(it) }
          if (done) return 0
          lock.wait(1000)
          if (written != lastWritten) {
            lastWritten = written
            waitedSince = System.currentTimeMillis()
          } else if (System.currentTimeMillis() - waitedSince > STALL_TIMEOUT_MS) {
            throw IOException("The song stopped downloading.")
          }
        }
      }
    }

    /** The file to read: the partial one until it's renamed into place. */
    fun open(): RandomAccessFile =
      try {
        RandomAccessFile(part, "r")
      } catch (_: IOException) {
        RandomAccessFile(target, "r")
      }
  }

  private val downloads = ConcurrentHashMap<String, Download>()
  @Volatile private var server: ServerSocket? = null

  /**
   * Starts downloading `url` to `partPath`, moved to `targetPath` when it's
   * all there. Calls `started` with the address the player can play it
   * from (null when the song's length isn't known: then it plays once
   * downloaded) or with an error, and `finished` when it ends.
   */
  fun download(
    url: String,
    headers: Map<String, String>,
    partPath: String,
    targetPath: String,
    started: (Result<String?>) -> Unit,
    finished: (String?) -> Unit
  ) {
    thread(name = "song-download", isDaemon = true) {
      val part = File(partPath)
      val target = File(targetPath)
      var download: Download? = null
      var startedYet = false
      try {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
          connectTimeout = 15_000
          readTimeout = 60_000
          headers.forEach { (name, value) -> setRequestProperty(name, value) }
        }
        val status = connection.responseCode
        if (status !in 200..299) throw HttpError(status)
        val length = connection.contentLengthLong

        part.parentFile?.mkdirs()
        part.delete()
        part.outputStream().use { out ->
          if (length > 0) {
            val key = UUID.randomUUID().toString()
            download = Download(part, target, length).also { downloads[key] = it }
            startedYet = true
            started(Result.success("http://127.0.0.1:${port()}/$key"))
          } else {
            startedYet = true
            started(Result.success(null))
          }

          connection.inputStream.use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
              val read = input.read(buffer)
              if (read < 0) break
              out.write(buffer, 0, read)
              // On disk before a reader is told it's there.
              out.flush()
              download?.wrote(read)
            }
          }
        }

        if (part.length() == 0L) throw IOException("Got an empty file.")
        if (length > 0 && part.length() != length) throw IOException("The download ended early.")
        target.delete()
        if (!part.renameTo(target)) throw IOException("Couldn't save the song.")
        download?.end(null)
        finished(null)
      } catch (error: Exception) {
        part.delete()
        val message = when (error) {
          is HttpError -> error.message
          else -> error.message ?: "The download failed."
        } ?: "The download failed."
        download?.end(message)
        if (!startedYet) started(Result.failure(error)) else finished(message)
      }
    }
  }

  class HttpError(val status: Int) : IOException("HTTP $status")

  @Synchronized
  private fun port(): Int {
    server?.let { if (!it.isClosed) return it.localPort }
    val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    server = socket
    thread(name = "song-relay", isDaemon = true) {
      while (!socket.isClosed) {
        val client = try { socket.accept() } catch (_: IOException) { break }
        thread(name = "song-relay-client", isDaemon = true) { serve(client) }
      }
    }
    return socket.localPort
  }

  /** Answers one player request: `GET /<key>`, with an optional `Range: bytes=N-[M]`. */
  private fun serve(client: Socket) {
    client.use { socket ->
      try {
        val input = socket.getInputStream()
        val out = socket.getOutputStream()
        val requestLine = readLine(input) ?: return
        var range: String? = null
        while (true) {
          val line = readLine(input) ?: break
          if (line.isEmpty()) break
          val colon = line.indexOf(':')
          if (colon > 0 && line.substring(0, colon).trim().equals("range", ignoreCase = true)) {
            range = line.substring(colon + 1).trim()
          }
        }

        val parts = requestLine.split(" ")
        val method = parts.getOrNull(0) ?: ""
        val key = parts.getOrNull(1)?.trimStart('/') ?: ""
        val download = downloads[key]
        if (download == null || (method != "GET" && method != "HEAD")) {
          respond(out, "404 Not Found", listOf("Content-Length: 0"))
          return
        }

        val length = download.length
        var start = 0L
        var end = length - 1
        val partial = range != null && range.startsWith("bytes=")
        if (partial) {
          val (from, to) = range!!.removePrefix("bytes=").split(",")[0].split("-").let {
            it.getOrNull(0)?.trim() to it.getOrNull(1)?.trim()
          }
          if (from.isNullOrEmpty()) {
            // `bytes=-N`: the last N bytes.
            start = (length - (to?.toLongOrNull() ?: 0)).coerceAtLeast(0)
          } else {
            start = from.toLongOrNull() ?: 0
            to?.toLongOrNull()?.let { end = minOf(it, length - 1) }
          }
          if (start >= length) {
            respond(out, "416 Range Not Satisfiable", listOf("Content-Range: bytes */$length", "Content-Length: 0"))
            return
          }
        }

        val headers = mutableListOf(
          "Content-Type: ${contentType(download.target.name)}",
          "Accept-Ranges: bytes",
          "Content-Length: ${end - start + 1}"
        )
        if (partial) headers.add("Content-Range: bytes $start-$end/$length")
        respond(out, if (partial) "206 Partial Content" else "200 OK", headers)
        if (method == "HEAD") return

        download.open().use { file ->
          file.seek(start)
          val buffer = ByteArray(64 * 1024)
          var position = start
          while (position <= end) {
            val ready = download.available(position)
            if (ready <= 0) break
            val wanted = minOf(buffer.size.toLong(), ready, end - position + 1).toInt()
            val read = file.read(buffer, 0, wanted)
            if (read < 0) break
            out.write(buffer, 0, read)
            position += read
          }
          out.flush()
        }
      } catch (_: IOException) {
        // The player let go (skipped, or seeking elsewhere), or the download failed.
      }
    }
  }

  private fun respond(out: OutputStream, status: String, headers: List<String>) {
    val text = buildString {
      append("HTTP/1.1 ").append(status).append("\r\n")
      headers.forEach { append(it).append("\r\n") }
      append("Connection: close\r\n\r\n")
    }
    out.write(text.toByteArray(Charsets.ISO_8859_1))
    out.flush()
  }

  private fun readLine(input: InputStream): String? {
    val line = StringBuilder()
    while (true) {
      val byte = input.read()
      if (byte < 0) return if (line.isEmpty()) null else line.toString()
      if (byte == '\n'.code) return line.toString().trimEnd('\r')
      line.append(byte.toChar())
      if (line.length > 8192) throw IOException("Request line too long.")
    }
  }

  private fun contentType(name: String): String =
    when (name.substringAfterLast('.', "").lowercase()) {
      "mp3" -> "audio/mpeg"
      "m4a", "mp4", "aac" -> "audio/mp4"
      "flac" -> "audio/flac"
      "ogg", "opus" -> "audio/ogg"
      "wav" -> "audio/wav"
      else -> "application/octet-stream"
    }

  fun close() {
    try { server?.close() } catch (_: IOException) {}
    server = null
  }

  companion object {
    /** A reader gives up when no new bytes arrive for this long. */
    const val STALL_TIMEOUT_MS = 60_000L
  }
}
