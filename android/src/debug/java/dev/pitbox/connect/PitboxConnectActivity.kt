package dev.pitbox.connect

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Process

/**
 * Handles `pitbox.<applicationId>://connect?devserver=host:port[&name=host:port…]`: saves the hosts and restarts the
 * app on them. Does nothing in a non-debuggable build.
 *
 * The link is public: any web page or app on the phone can open it, and a debug build pointed at another dev server
 * runs that server's code with the app's data and sessions. So a link from outside (a scanned QR code) asks the
 * person first, naming the hosts. pitbox opens it through [ADB_ALIAS], an alias only the shell may start (the DUMP
 * permission, never an installed app's), and that one applies at once.
 */
class PitboxConnectActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val link = intent?.data
    if (link == null || !PitboxConnect.isDebuggable(this)) {
      finish()
      return
    }
    if (intent.component?.className == ADB_ALIAS) {
      connect(link)
      return
    }
    val hosts = link.queryParameterNames.joinToString("\n") { "$it: ${link.getQueryParameter(it).orEmpty().ifEmpty { "(forget)" }}" }
    AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
      .setTitle("Point this debug app at other servers?")
      .setMessage("$hosts\n\nOnly connect to servers you run.")
      .setPositiveButton("Connect") { _, _ -> connect(link) }
      .setNegativeButton("Cancel") { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun connect(link: Uri) {
    PitboxConnect.save(this, link)
    // A cold start, so the next process reads the new host before anything is loaded.
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
      startActivity(it)
    }
    finish()
    Process.killProcess(Process.myPid())
  }

  companion object {
    /** The alias pitbox starts by name from adb: `am start -n <app>/dev.pitbox.connect.PitboxConnectFromAdb -d <link>`. */
    const val ADB_ALIAS = "dev.pitbox.connect.PitboxConnectFromAdb"
  }
}
