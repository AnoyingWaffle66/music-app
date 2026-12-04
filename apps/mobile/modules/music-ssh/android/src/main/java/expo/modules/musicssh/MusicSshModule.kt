package expo.modules.musicssh

import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class ConnectOptions : Record {
  @Field val host: String = ""
  @Field val port: Int = 22
  @Field val user: String = ""
  @Field val password: String? = null
  /** This device's Ed25519 key: its 32-byte seed, base64. */
  @Field val deviceKey: String? = null
  /** The server's fingerprint, remembered from the first connection. */
  @Field val expectedHostKey: String? = null
}

class SshException(message: String, cause: Throwable? = null) : CodedException("ERR_SSH", message, cause)

/**
 * The phone's SSH connection to the user's server: one at a time. See
 * SshSession for how it signs in.
 */
class MusicSshModule : Module() {
  private val session = SshSession { message ->
    sendEvent("onDisconnected", mapOf("message" to message))
  }

  override fun definition() = ModuleDefinition {
    Name("MusicSsh")

    Events("onDisconnected")

    /** A new device key: `{ deviceKey (seed, base64), authorizedKey }`. */
    Function("generateDeviceKey") { comment: String ->
      val seed = newSeed()
      mapOf(
        "deviceKey" to Base64.encodeToString(seed, Base64.NO_WRAP),
        "authorizedKey" to authorizedLine(seed, comment)
      )
    }

    /** The `authorized_keys` line for a saved device key. */
    Function("authorizedKey") { deviceKey: String, comment: String ->
      authorizedLine(Base64.decode(deviceKey, Base64.NO_WRAP), comment)
    }

    AsyncFunction("connect") Coroutine { options: ConnectOptions ->
      withContext(Dispatchers.IO) {
        val seed = options.deviceKey?.let { Base64.decode(it, Base64.NO_WRAP) }
        when (val result = session.connect(options.host, options.port, options.user, options.password, seed, options.expectedHostKey)) {
          is ConnectResult.Ok -> mapOf("ok" to true, "hostKey" to result.hostKey, "signIn" to result.signIn)
          is ConnectResult.Failed -> mapOf(
            "ok" to false,
            "kind" to result.kind,
            "message" to result.message,
            "methods" to result.methods,
            "fingerprint" to result.fingerprint
          )
        }
      }
    }

    AsyncFunction("exec") Coroutine { command: String, stdin: String? ->
      withContext(Dispatchers.IO) {
        try {
          val result = session.exec(command, stdin)
          mapOf("status" to result.status, "stdout" to result.stdout, "stderr" to result.stderr)
        } catch (error: Exception) {
          throw SshException(error.message ?: "The command failed.", error)
        }
      }
    }

    AsyncFunction("openTunnel") Coroutine { remotePort: Int ->
      withContext(Dispatchers.IO) {
        try {
          session.openTunnel(remotePort)
        } catch (error: Exception) {
          throw SshException(error.message ?: "Couldn't open the tunnel to the server.", error)
        }
      }
    }

    Function("isConnected") { session.isConnected }

    AsyncFunction("disconnect") Coroutine { ->
      withContext(Dispatchers.IO) { session.close() }
    }

    OnDestroy { session.close() }
  }
}
