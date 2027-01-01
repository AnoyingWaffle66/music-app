package expo.modules.musicssh

import net.schmizz.keepalive.KeepAliveProvider
import net.schmizz.keepalive.KeepAliveRunner
import net.schmizz.sshj.DefaultConfig
import net.schmizz.sshj.SSHClient
import net.schmizz.sshj.connection.channel.direct.Parameters
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread

private const val KEEPALIVE_SECONDS = 30
/** Unanswered keepalives before the connection counts as lost. */
private const val KEEPALIVE_MISSES = 3

/** An SSH client that notices when its server stops answering (its disconnect listener is told). */
fun newSshClient(): SSHClient {
  val ssh = SSHClient(DefaultConfig().apply { keepAliveProvider = KeepAliveProvider.KEEP_ALIVE })
  // Before connecting: that's when sshj starts sending them, and only if they're on.
  (ssh.connection.keepAlive as KeepAliveRunner).apply {
    keepAliveInterval = KEEPALIVE_SECONDS
    setMaxAliveCount(KEEPALIVE_MISSES)
  }
  return ssh
}

/** Forwards a local port on 127.0.0.1 to the server's 127.0.0.1:[remotePort], until closed. */
class Tunnel(ssh: SSHClient, remotePort: Int) {
  /** Remembers the connection being forwarded: sshj leaves it open when it can't be. */
  private class Listener : ServerSocket() {
    @Volatile var latest: Socket? = null
    override fun accept(): Socket = super.accept().also { latest = it }
  }

  private val listener = Listener().apply {
    reuseAddress = true
    bind(InetSocketAddress("127.0.0.1", 0))
  }

  val port: Int = listener.localPort

  private val forwarder = ssh.newLocalPortForwarder(Parameters("127.0.0.1", port, "127.0.0.1", remotePort), listener)

  /** Forwards connections until closed. Internal so tests can see it end. */
  internal val worker: Thread = thread(name = "ssh-tunnel", isDaemon = true) {
    while (!listener.isClosed) {
      try {
        forwarder.listen()
      } catch (_: IOException) {
        // Closed, or one connection couldn't be forwarded (refused, or no
        // answer in time). sshj stops listening after that: drop that
        // connection, and carry on with the next.
        try {
          listener.latest?.close()
        } catch (_: IOException) {
        }
      }
    }
  }

  fun close() {
    // Interrupt first: sshj's listen() only stops when its thread is
    // interrupted. It ignores accept() failing on a closed socket, so closing
    // the socket alone leaves it spinning at full CPU forever.
    worker.interrupt()
    try {
      listener.close()
    } catch (_: IOException) {
    }
  }
}
