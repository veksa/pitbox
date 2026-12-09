package dev.pitbox.runner

import android.app.Instrumentation
import android.app.UiAutomation
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Bundle
import android.util.Log
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.PrintWriter
import kotlin.concurrent.thread

/**
 * Entry point: `am instrument -w dev.pitbox.runner/.RunnerInstrumentation`.
 *
 * Serves newline-delimited JSON on an abstract local socket (`pitbox-runner`): one request per line
 * (`{"id":1,"cmd":"tree",...}`), one answer per line (`{"id":1,"ok":true,...}`). The host reaches it through
 * `adb forward tcp:0 localabstract:pitbox-runner`. Several hosts (one pitbox daemon per project) can be connected at
 * once; their commands run one at a time. The instrumentation stays alive until it gets `shutdown` or the host kills
 * it.
 *
 * It drives the whole UI of the device, so only adb may talk to it: a connection whose peer is not adbd (the shell
 * user, or root after `adb root`) is closed unread. A TCP port on the device's loopback, as it once was, let any app
 * on a phone connect. A line that is not JSON closes the connection too: a web page on the host that reaches the
 * forward's port sends an HTTP request line first.
 */
class RunnerInstrumentation : Instrumentation() {
  @Volatile private var running = true
  @Volatile private var server: LocalServerSocket? = null

  override fun onCreate(arguments: Bundle?) {
    super.onCreate(arguments)
    start()
  }

  override fun onStart() {
    val automation = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
    val commands = Commands(this, automation)
    commands.configure()
    try {
      // Closed by hand, not with `use`: a LocalServerSocket is Closeable only from Android 9 (API 28), and before
      // it the cast `use` makes throws, so the runner ended before it was ready.
      val server = LocalServerSocket(SOCKET)
      this.server = server
      try {
        Log.i(TAG, "listening on @$SOCKET")
        // The host waits for this line on the instrumentation's output before it connects.
        sendStatus(0, Bundle().apply { putString("pitbox", "ready @$SOCKET") })
        while (running) {
          val socket = server.accept()
          val uid = runCatching { socket.peerCredentials.uid }.getOrDefault(-1)
          if (uid != SHELL_UID && uid != ROOT_UID) {
            Log.w(TAG, "refused a connection from uid $uid: only adb may drive the runner")
            runCatching { socket.close() }
            continue
          }
          thread(name = "pitbox-client", isDaemon = true) { serve(socket, commands) }
        }
      } finally {
        runCatching { server.close() }
      }
    } catch (e: Exception) {
      Log.e(TAG, "runner stopped", e)
    }
    finish(0, Bundle())
  }

  private fun serve(socket: LocalSocket, commands: Commands) {
    socket.use { s ->
      val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
      val writer = PrintWriter(s.getOutputStream().bufferedWriter(Charsets.UTF_8), false)
      while (running) {
        val line = reader.readLine() ?: break
        if (line.isBlank()) continue
        val reply = JSONObject()
        var cmd = "?"
        val req = try {
          JSONObject(line)
        } catch (e: Exception) {
          Log.w(TAG, "closed a connection that sent a line that is not JSON")
          break
        }
        try {
          reply.put("id", req.opt("id"))
          cmd = req.getString("cmd")
          if (cmd == "shutdown") {
            running = false
            reply.put("ok", true)
            // Unblocks the accept loop, which a close of a local server socket does not: a connection of its own
            // wakes it (refused, as it is not adb's), and the loop sees it should stop.
            runCatching { LocalSocket().use { it.connect(LocalSocketAddress(SOCKET)) } }
            runCatching { server?.close() }
          } else {
            // One device, one UiAutomation: commands from different hosts must not interleave.
            val result = synchronized(commands) { commands.run(cmd, req) }
            reply.put("ok", true)
            for (key in result.keys()) reply.put(key, result.get(key))
          }
        } catch (e: Throwable) {
          // The host gets one line; the stack goes to logcat (`app-logs --all --grep pitbox`). Not the request:
          // it can carry text typed into a password field.
          Log.w(TAG, "$cmd failed", e)
          reply.put("ok", false)
          reply.put("error", "${e.javaClass.simpleName}: ${e.message}")
        }
        writer.print(reply.toString())
        writer.print('\n')
        writer.flush()
      }
    }
  }

  companion object {
    const val TAG = "pitbox"
    /** The abstract socket's name; the host forwards to it. */
    const val SOCKET = "pitbox-runner"
    /** adbd's user on a normal build, and root's after `adb root`. */
    const val SHELL_UID = 2000
    const val ROOT_UID = 0
  }
}
