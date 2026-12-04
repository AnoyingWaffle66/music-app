package expo.modules.musicssh

import android.util.Base64
import net.i2p.crypto.eddsa.EdDSAPrivateKey
import net.i2p.crypto.eddsa.EdDSAPublicKey
import net.i2p.crypto.eddsa.spec.EdDSANamedCurveTable
import net.i2p.crypto.eddsa.spec.EdDSAPrivateKeySpec
import net.i2p.crypto.eddsa.spec.EdDSAPublicKeySpec
import net.schmizz.keepalive.KeepAliveProvider
import net.schmizz.sshj.DefaultConfig
import net.schmizz.sshj.SSHClient
import net.schmizz.sshj.common.Buffer
import net.schmizz.sshj.common.KeyType
import net.schmizz.sshj.connection.channel.direct.LocalPortForwarder
import net.schmizz.sshj.connection.channel.direct.Parameters
import net.schmizz.sshj.transport.verification.HostKeyVerifier
import net.schmizz.sshj.userauth.UserAuthException
import net.schmizz.sshj.userauth.keyprovider.KeyPairWrapper
import net.schmizz.sshj.userauth.method.AuthKeyboardInteractive
import net.schmizz.sshj.userauth.method.AuthNone
import net.schmizz.sshj.userauth.method.AuthPassword
import net.schmizz.sshj.userauth.method.AuthPublickey
import net.schmizz.sshj.userauth.method.PasswordResponseProvider
import net.schmizz.sshj.userauth.password.PasswordFinder
import net.schmizz.sshj.userauth.password.Resource
import org.bouncycastle.jce.provider.BouncyCastleProvider
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.UnknownHostException
import java.security.KeyPair
import java.security.MessageDigest
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Security
import java.util.concurrent.TimeUnit
import java.util.regex.Pattern
import kotlin.concurrent.thread

/**
 * One SSH connection to the user's server, as the desktop makes it
 * (apps/desktop/src-tauri/src/ssh/mod.rs): sign in with this device's key,
 * else no authentication (Tailscale SSH), else the password, else
 * keyboard-interactive answered with the password. The server's identity is
 * remembered on first use and a changed one is refused.
 */

private const val CONNECT_TIMEOUT_MS = 15_000
private const val KEEPALIVE_SECONDS = 30
private const val EXEC_TIMEOUT_SECONDS = 60L

private var providerInstalled = false

/** Android's "BC" lacks what sshj needs: put the full BouncyCastle first. */
@Synchronized
fun installBouncyCastle() {
  if (providerInstalled) return
  Security.removeProvider("BC")
  Security.insertProviderAt(BouncyCastleProvider(), 1)
  providerInstalled = true
}

private val ed25519 = EdDSANamedCurveTable.getByName(EdDSANamedCurveTable.ED_25519)

fun newSeed(): ByteArray = ByteArray(32).also { SecureRandom().nextBytes(it) }

fun keyPairFromSeed(seed: ByteArray): KeyPair {
  val private = EdDSAPrivateKey(EdDSAPrivateKeySpec(seed, ed25519))
  val public = EdDSAPublicKey(EdDSAPublicKeySpec(private.a, ed25519))
  return KeyPair(public, private)
}

private fun sshString(out: ByteArrayOutputStream, bytes: ByteArray) {
  val n = bytes.size
  out.write(byteArrayOf((n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte()))
  out.write(bytes)
}

/** `ssh-ed25519 AAAA… comment`, as it goes in `authorized_keys`. */
fun authorizedLine(seed: ByteArray, comment: String): String {
  val public = keyPairFromSeed(seed).public as EdDSAPublicKey
  val blob = ByteArrayOutputStream()
  sshString(blob, "ssh-ed25519".toByteArray())
  sshString(blob, public.abyte)
  val encoded = Base64.encodeToString(blob.toByteArray(), Base64.NO_WRAP)
  val clean = comment.replace(Regex("[\\r\\n]"), " ").trim()
  return if (clean.isEmpty()) "ssh-ed25519 $encoded" else "ssh-ed25519 $encoded $clean"
}

/** SHA-256 fingerprint, as `ssh-keygen -l` shows it. */
fun fingerprint(key: PublicKey): String {
  val blob = Buffer.PlainBuffer().putPublicKey(key).compactData
  val digest = MessageDigest.getInstance("SHA-256").digest(blob)
  return "SHA256:" + Base64.encodeToString(digest, Base64.NO_WRAP or Base64.NO_PADDING)
}

/** How a connect attempt ended. Expected failures are results, not exceptions. */
sealed class ConnectResult {
  data class Ok(val hostKey: String, val signIn: String) : ConnectResult()
  data class Failed(
    val kind: String,
    val message: String,
    val methods: List<String> = emptyList(),
    /** confirmHostKey: the new server's identity, for the user to check. */
    val fingerprint: String? = null
  ) : ConnectResult()
}

/** `ed25519` for `ssh-ed25519`, as in the server's `/etc/ssh/ssh_host_<kind>_key.pub`. */
private fun hostKeyFile(keyType: String): String = when {
  keyType.contains("ed25519") -> "ed25519"
  keyType.startsWith("ecdsa") -> "ecdsa"
  keyType.contains("rsa") -> "rsa"
  else -> "*"
}

data class ExecResult(val status: Int?, val stdout: String, val stderr: String)

class SshSession(private val onDisconnected: (String) -> Unit) {
  private var client: SSHClient? = null
  private var forwarder: LocalPortForwarder? = null
  private var listener: ServerSocket? = null
  private var tunnelPort: Int? = null

  val isConnected: Boolean
    get() = client?.let { it.isConnected && it.isAuthenticated } ?: false

  @Synchronized
  fun connect(
    host: String,
    port: Int,
    user: String,
    password: String?,
    seed: ByteArray?,
    expectedHostKey: String?
  ): ConnectResult {
    installBouncyCastle()
    close()

    val config = DefaultConfig().apply { keepAliveProvider = KeepAliveProvider.KEEP_ALIVE }
    val ssh = SSHClient(config)
    var seen: String? = null
    var seenType: String? = null

    ssh.addHostKeyVerifier(object : HostKeyVerifier {
      override fun verify(hostname: String?, port: Int, key: PublicKey): Boolean {
        val print = fingerprint(key)
        seen = print
        seenType = KeyType.fromKey(key).toString()
        // A server not seen before stops here, before anything is sent to
        // it: the user checks its fingerprint and joins again with it.
        return expectedHostKey != null && expectedHostKey == print
      }

      override fun findExistingAlgorithms(hostname: String?, port: Int): List<String> = emptyList()
    })
    ssh.connectTimeout = CONNECT_TIMEOUT_MS
    ssh.timeout = CONNECT_TIMEOUT_MS

    try {
      ssh.connect(host, port)
    } catch (error: UnknownHostException) {
      return ConnectResult.Failed("unreachable", "Couldn't find $host. Check the address, and that Tailscale is on.")
    } catch (error: java.net.SocketTimeoutException) {
      return ConnectResult.Failed("unreachable", "$host didn't answer. Check the address, and that Tailscale is on.")
    } catch (error: IOException) {
      val print = seen
      if (expectedHostKey == null && print != null) {
        val type = seenType ?: "unknown"
        return ConnectResult.Failed(
          "confirmHostKey",
          "This phone hasn't connected to $host before. Before your password is sent, check that this is your server: " +
            "its fingerprint should be $print ($type). To see it, run this on the server: " +
            "ssh-keygen -lf /etc/ssh/ssh_host_${hostKeyFile(type)}_key.pub",
          fingerprint = print
        )
      }
      if (expectedHostKey != null && print != null && print != expectedHostKey) {
        return ConnectResult.Failed(
          "hostKeyChanged",
          "The server at $host isn't the one this app joined: its identity changed (was $expectedHostKey, now $print). " +
            "If the server was reinstalled, sign out in Settings and join again."
        )
      }
      return ConnectResult.Failed("unreachable", "Couldn't reach $host: ${error.message ?: error.javaClass.simpleName}")
    }

    // After connecting, reads may wait as long as they need (a long exec).
    ssh.timeout = 0
    ssh.connection.keepAlive.keepAliveInterval = KEEPALIVE_SECONDS

    val hostKey = seen ?: run {
      ssh.disconnectQuietly()
      return ConnectResult.Failed("other", "The server didn't identify itself.")
    }

    var offered: List<String> = emptyList()

    fun attempt(method: net.schmizz.sshj.userauth.method.AuthMethod): Boolean =
      try {
        ssh.auth(user, method)
        true
      } catch (error: UserAuthException) {
        offered = ssh.userAuth.allowedMethods?.toList() ?: offered
        false
      }

    var signIn: String? = null

    if (seed != null && attempt(AuthPublickey(KeyPairWrapper(keyPairFromSeed(seed))))) signIn = "deviceKey"
    if (signIn == null && attempt(AuthNone())) signIn = "none"

    val acceptsPassword = offered.isEmpty() || offered.any { it != "publickey" }

    if (signIn == null && password != null && acceptsPassword) {
      if (attempt(AuthPassword(oneOff(password)))) {
        signIn = "password"
      } else if (attempt(AuthKeyboardInteractive(PasswordResponseProvider(oneOff(password), Pattern.compile(".*", Pattern.DOTALL))))) {
        signIn = "keyboardInteractive"
      }
    }

    if (signIn == null) {
      ssh.disconnectQuietly()
      val keysOnly = offered.isNotEmpty() && offered.all { it == "publickey" }
      val message = when {
        password != null && keysOnly ->
          "The server only accepts SSH keys for $user. Add this phone's key below to the server, then press Join again."
        password != null -> "The server refused the login for $user. Check the username and password."
        else -> "The server no longer accepts this phone's login for $user. Sign in again with your password."
      }
      return ConnectResult.Failed("authFailed", message, offered)
    }

    ssh.transport.disconnectListener = net.schmizz.sshj.transport.DisconnectListener { _, message ->
      onDisconnected(message ?: "The connection to the server dropped.")
    }

    client = ssh
    return ConnectResult.Ok(hostKey, signIn)
  }

  /** Runs `command`, writing `stdin` to it (values never go in the command text). */
  fun exec(command: String, stdin: String?): ExecResult {
    val ssh = client ?: throw IOException("Not connected to the server.")
    ssh.startSession().use { session ->
      val cmd = session.exec(command)
      val stderr = ByteArrayOutputStream()
      val errorReader = thread(name = "ssh-stderr") { cmd.errorStream.copyTo(stderr) }

      cmd.outputStream.use { input -> stdin?.let { input.write(it.toByteArray()) } }

      val stdout = cmd.inputStream.readBytes()
      errorReader.join(EXEC_TIMEOUT_SECONDS * 1000)
      cmd.join(EXEC_TIMEOUT_SECONDS, TimeUnit.SECONDS)

      return ExecResult(cmd.exitStatus, String(stdout), String(stderr.toByteArray()))
    }
  }

  /**
   * Forwards a local port on 127.0.0.1 to the server's 127.0.0.1:[remotePort].
   * Returns the local port. Asking again for the same server port reuses it.
   */
  @Synchronized
  fun openTunnel(remotePort: Int): Int {
    val ssh = client ?: throw IOException("Not connected to the server.")
    tunnelPort?.let { if (forwarder != null) return it }

    val socket = ServerSocket()
    socket.reuseAddress = true
    socket.bind(InetSocketAddress("127.0.0.1", 0))

    val params = Parameters("127.0.0.1", socket.localPort, "127.0.0.1", remotePort)
    val fwd = ssh.newLocalPortForwarder(params, socket)

    thread(name = "ssh-tunnel", isDaemon = true) {
      try {
        fwd.listen()
      } catch (_: IOException) {
        // Closed.
      }
    }

    forwarder = fwd
    listener = socket
    tunnelPort = socket.localPort
    return socket.localPort
  }

  @Synchronized
  fun close() {
    try {
      forwarder?.close()
    } catch (_: IOException) {
    }
    try {
      listener?.close()
    } catch (_: IOException) {
    }
    forwarder = null
    listener = null
    tunnelPort = null

    val ssh = client
    client = null
    if (ssh != null) {
      ssh.transport.disconnectListener = null
      ssh.disconnectQuietly()
    }
  }
}

private fun SSHClient.disconnectQuietly() {
  try {
    disconnect()
  } catch (_: IOException) {
  }
}

/** Answers once with `password` (sshj asks again on a retry; we don't). */
private fun oneOff(password: String): PasswordFinder = object : PasswordFinder {
  override fun reqPassword(resource: Resource<*>?): CharArray = password.toCharArray()
  override fun shouldRetry(resource: Resource<*>?): Boolean = false
}
