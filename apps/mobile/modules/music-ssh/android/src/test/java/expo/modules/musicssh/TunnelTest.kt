package expo.modules.musicssh

import net.schmizz.sshj.SSHClient
import net.schmizz.sshj.transport.verification.PromiscuousVerifier
import org.apache.sshd.server.SshServer
import org.apache.sshd.server.forward.AcceptAllForwardingFilter
import org.apache.sshd.server.keyprovider.SimpleGeneratorHostKeyProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread

/** The tunnel through a real SSH server, in this process. */
class TunnelTest {
  private lateinit var server: SshServer
  private lateinit var ssh: SSHClient

  @Before
  fun connect() {
    server = SshServer.setUpDefaultServer().apply {
      host = "127.0.0.1"
      port = 0
      keyPairProvider = SimpleGeneratorHostKeyProvider()
      setPasswordAuthenticator { _, _, _ -> true }
      forwardingFilter = AcceptAllForwardingFilter.INSTANCE
      start()
    }
    ssh = newSshClient().apply {
      addHostKeyVerifier(PromiscuousVerifier())
      connect("127.0.0.1", server.port)
      authPassword("u", "p")
    }
  }

  @After
  fun disconnect() {
    ssh.disconnect()
    server.stop(true)
  }

  /** The server program: answers every connection with "hi". */
  private fun program(port: Int): ServerSocket {
    val socket = ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"))
    thread(isDaemon = true) {
      while (!socket.isClosed) {
        try {
          socket.accept().use { it.getOutputStream().write("hi".toByteArray()) }
        } catch (_: java.io.IOException) {
        }
      }
    }
    return socket
  }

  /** What comes back through the tunnel ("" when it's dropped); fails when nothing does. */
  private fun ask(port: Int): String = Socket().use {
    it.connect(InetSocketAddress("127.0.0.1", port), 5_000)
    it.soTimeout = 5_000
    try {
      String(it.getInputStream().readBytes())
    } catch (_: java.net.SocketException) {
      ""
    }
  }

  @Test
  fun keepsForwardingAfterTheServerProgramWasAway() {
    val first = program(0)
    val remotePort = first.localPort
    val tunnel = Tunnel(ssh, remotePort)
    assertEquals("hi", ask(tunnel.port))

    // Not running: connections are dropped at once, not left hanging.
    first.close()
    repeat(3) { assertEquals("", ask(tunnel.port)) }

    program(remotePort).use { assertEquals("hi", ask(tunnel.port)) }
    tunnel.close()
  }

  @Test
  fun stopsItsThreadWhenClosed() {
    val tunnel = Tunnel(ssh, program(0).localPort)
    assertEquals("hi", ask(tunnel.port))
    tunnel.close()
    tunnel.worker.join(5_000)
    assertFalse("the tunnel thread is still running", tunnel.worker.isAlive)
  }

  @Test
  fun stopsItsThreadWhenClosedAtOnce() {
    val tunnel = Tunnel(ssh, program(0).localPort)
    tunnel.close()
    tunnel.worker.join(5_000)
    assertFalse("the tunnel thread is still running", tunnel.worker.isAlive)
  }

  @Test
  fun sendsKeepalivesOnceConnected() {
    assertTrue(ssh.connection.keepAlive.isAlive)
  }
}
