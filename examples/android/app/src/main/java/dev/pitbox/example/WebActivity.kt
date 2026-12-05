package dev.pitbox.example

import android.app.Activity
import android.os.Bundle
import android.webkit.WebView

/**
 * Opened by `pitboxexample://web`: a page in a WebView, the way a hybrid app shows one. Its controls carry test ids
 * that the accessibility tree does not report: pitbox reads them through the WebView's DevTools.
 */
class WebActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // On in debug builds of hybrid apps; what lets DevTools (and pitbox) into the page.
    WebView.setWebContentsDebuggingEnabled(true)
    val web = WebView(this)
    web.settings.javaScriptEnabled = true
    web.loadDataWithBaseURL(
      "https://app.example.test/",
      """<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:sans-serif;padding:16px">
        <h1>Web page</h1>
        <button data-testid="web_press" style="font-size:20px;padding:12px" onclick="document.querySelector('[data-testid=web_result]').textContent='Pressed in the web view'">Press here</button>
        <p data-testid="web_result">Not pressed</p>
        <input id="web_name" placeholder="Name in the page" style="font-size:18px">
      </body>""",
      "text/html", "utf-8", null,
    )
    setContentView(web)
  }
}
