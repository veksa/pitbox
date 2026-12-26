# Features

What pitbox does, by area. Each tool is also described by the MCP server itself; the CLI prints the same
compact text. The CLI refuses a flag the command does not take (`pitbox visual home --maks id=clock`: `unknown
flag --maks — did you mean --mask?`, exit 1) instead of dropping it; `pitbox help` lists each command's flags, and
`--config`, `--device`, `--json` and `--help` work with every command. A word that starts with `--` goes after a
lone `--` (`pitbox type -- --verbose`).

## The stand

- **Services from a config.** Services start in dependency order and are health-checked; anything already
  answering its probe is adopted instead of started twice; logs go to files; services outlive agent sessions
  and daemon restarts, and only `down` stops them — the whole stand down also gives the devices back and stops the
  project's daemon with the browsers it started.
- **Actors** (extra users of the app), **project tools** (a protocol call, an SQL query) and an
  **OpenAI-compatible LLM mock** with forced replies, errors and delays.
- **Named states** — an emulator snapshot, or the app's data on a phone or simulator, plus the backend — Postgres schemas dumped and restored in one transaction, Redis emptied, migrations re-applied — restored
  in seconds.
- **Trace ids** — a `traceparent` on every request an action causes, and `trace` to read what the services
  logged for it.
- **Forwards that really work** — stand ports are forwarded to every device and re-forwarded when a device
  reconnects; when `adb reverse` lists its forwards but carries no data, emulators switch to a relay inside the
  runner through the emulator's host alias.

## Devices

- **Android** — phones, foldables, tablets, desktops, TV, XR headsets, AI glasses, watches and cars, emulators
  and hardware (a phone on Wi-Fi pairs from a QR code): boot, install, open apps and deep links, logs,
  settings, network conditions, screenshots, keys.
- **Apple simulators** — iPhone, foldable iPhone, iPad, Apple TV, Apple Watch and Vision Pro, through `simctl`
  and an XCUITest runner built on the Mac on first use. A Mac can serve its simulators to pitbox on another
  machine (`pitbox serve-devices`). On Vision Pro: windows, ornaments, attachments, system menus (an item the
  menu drops is pressed again), sliders (a swipe drags them by its length, and `hold` keeps the finger down at the
  end) and keys from the simulator's hardware keyboard (`space`, arrows, letters, `escape`, combinations: what an
  app reads through GameController, which XCUITest's own keys never reach). Out of reach, because the simulator
  gives a test no way in: a tap, double tap or pinch-drag on a space's 3D content (XCUITest sees the entity but
  it has no activation point, a tap at its coordinates reaches no window and is reported as an error, and the
  simulator's pointer messages arrive without a target), and game controllers (the simulator accepts a gamepad
  message, and no app receives it).
- **Physical iPhones and iPads** — on a cable or the network, named to be used: apps, the UI runner, flows,
  checks, screenshots, rotation, crashes with their stack, the stand on the device's own localhost; the runner
  signed by the Mac's Apple Development team, a free Personal Team included ([config.md](config.md#physical-iphones-and-ipads)).
- **Web apps** — a browser through Playwright as one more device (`web:<name>`): the same snapshots,
  selectors, actions, checks and flows as on a phone, page errors reported with the action that caused them.
  One flow can switch between a web app and a phone. A phone in the browser — a Playwright device preset or a
  size, scale, mobile, touch and user agent, switched at run time with the login kept — and touch input for taps,
  long presses, swipes and a held finger; downloads saved and listed; a relaunch that keeps the profile. A tab the page opens (a sign-in or payment
  popup, a `target=_blank` link) is followed and left when it closes, both said in the action's note. A `<select>` shows its choice (`select "Canada" (Country)`) and
  `fill` chooses by what an option says; a scroller's line says how far it goes (`[5 pages 0%]`). Frames, from other sites too (an
  embedded card form, a sign-in widget), are read, pressed and typed into as part of the page.
- **Mac apps** — a native app on this Mac as one more device (`mac:<name>`), read and driven through the
  Accessibility API by a small runner built on first use: AppKit, SwiftUI and web views (WKWebView) in one tree,
  several windows (the front one, or one picked by title), the app's menu bar items and open menus, screenshots
  and visual checks of the window alone, crashes with their step. Input goes only to the app: it is brought to the
  front first, or the action fails with nothing sent. `doctor` says which permission is missing and where to turn
  it on.
- **Parallel sessions** — each device is leased to the session that drives it ([parallel.md](parallel.md)): a
  device another session holds is refused with its holder's name, `boot` picks a free twin or makes a new
  instance, `shutdown` touches only your own, and a shell lease (`pitbox lease acquire`) covers scripts that call
  `simctl` or `adb` themselves.
- **What only some devices have** — fold and unfold a foldable (`posture`), rotate, run the app in a freeform
  window and resize it, a mouse (right click, hover, wheel) and keyboard shortcuts for tablets and desktops; a
  watch's crown, buttons, tiles, watch face and ambient state; an XR headset's view (turn, move, recenter) and
  panel controls; speech into a microphone from a WAV (`mic`: an emulator booted with `--audio`, or an iOS simulator through a
  loopback driver on the Mac; emulators and simulators are silent without `--audio`);
  the temple touchpad of AI glasses; a simulated GPS position or a route travelled at a speed (`location`, on emulators,
  Android phones, simulators and web apps); a car's day-night mode, driving restrictions and rotary
  controller; TV remote and media keys; the app's home-screen widgets added, removed and listed on phones and
  tablets (`widget`: Android 10 to 16 on Launcher3 and Pixel Launcher, iOS and iPadOS simulators).
- **Watch pairing** — an Apple Watch simulator paired with the session's iPhone simulator in one call (`device
  action=pair value=watch`), both leased; then `device=watch` drives the watch and its app (`app.watch.apple`).
  A watch in another session's pair is never taken; one is cloned when none is free, and what pitbox paired or
  created goes when the session gives the devices back ([parallel.md](parallel.md#watch-pairs)). The same call
  with an Android phone emulator pairs a Wear OS emulator through a stand-in for the Data Layer — no Play Store
  companion, no Google account: messages both ways, capabilities, the app's `WearableListenerService` woken from
  not running ([wear.md](wear.md)).

## UI automation

- **The screen as short lines with refs** (`@e3 button "Sign in"`), not a dump of the accessibility tree. On Android a
  field's error is on its line (`field "R2D2" error "Letters only"`) and a toast is read in a window of its own while it
  shows (both found by `text=`); the nodes of a WebView's page count as on screen though Chromium says they are not, and in a debuggable
  WebView (a debug build of a hybrid app) they get the page's test ids (`data-testid`, `id`) through its DevTools.
  On iOS the app actually in front is read when it is not the project's (Safari after a link, Settings), an in-app
  browser or photo picker that iOS 26 draws in another process is read with the app, and a view tree too deep for
  one XCUITest snapshot is read in pieces.
- **Unity apps**, which draw everything into one surface: pitbox's Unity package in a development build gives the
  buttons, texts, fields, lists and the named places of a 3D scene (`press id=e4`) as lines like any other app's, says
  when the screen stands still, and serves the player's log; `pitbox build` runs the Editor's command line and caches
  the app by fingerprint ([Unity apps](unity.md)).
- **Screenshots with the refs drawn on** (`shot --marks`, MCP `inspect what=screenshot marks=true`): each node of the
  snapshot framed and labelled `e3` for `@e3`, drawn on the device by every runner, for matching what is seen to
  what can be pressed.
- **Actions that wait for the UI to settle** and answer with what changed: quiet for 120 ms, then followed until
  two reads agree with every node where it was (a sheet still sliding in is waited for). A screen that did not
  change is watched for 0.6 s after the input — from the end of the requests the action started, for apps on the
  dev server and web pages (streams and requests open over 2 s are not waited for) — and a step whose target is not there yet waits a second for it. In an app on pitbox's dev server a
  tap also waits for a round of hot updates to end, and for one that may follow a fresh registration (React
  Native's "Refreshing…" view takes a touch while it shows or goes: up to 1.5 s, right after a launch or an edit). Exact gestures (double tap, swipe
  velocity), D-pad keys and focus for TV, a finger held across calls (inspect a scrubber mid-drag).
- **Taps that land** — the visible part of a covered target is tapped and what covers its centre is named; a target
  covered all over is scrolled out from under the cover, or refused (never a silent tap on the cover; on iOS, whose
  tree lists in reading order, not painting order, a cover is only a guess: the tap goes ahead with a note, so a
  button of a sheet over a step is pressed — except a tab bar or toolbar listed after the target, which the system
  always draws over its screen's content; a navigation bar is listed before its content, so an overlay listed ahead
  of it, such as a banner over a large title, is pressed); a
  tap that only closed the keyboard (a list that spends the first tap on it; on iOS the scroller and its scroll
  indicator moving as the keyboard's inset goes still count as only the keyboard) is pressed again where the target is
  now; a target still moving when it is read (a banner springing in, a toast sliding down) is read again until three
  separate reads over a quarter second have its frame in one place — within an eighth of its smaller side, 2 points at
  least; a read the runner answers from the tree it read just before is not a separate one, and two reads either side
  of a spring's turning point agree while it still swings — before a press, long press, double tap, a fill's tap, a
  `touch down` or a mouse right-click or hover goes to it. The reads of the step before count, so a target already seen
  standing still costs nothing more, and one seen for the first time about a quarter second; one that is still
  moving after 1.5 s is pressed where it was last seen, with a note saying so (`press x,y` goes where it is told);
  with the keyboard up a tap waits for its target to stand still (a form lifting its submit above the keyboard
  a moment after a field changed moves it under the finger), so no press is sent twice to make up for a miss; a
  keyboard over the target, once it stands still, is scrolled out from under when the target is in a list, else closed
  with back (never with return, which submits a single-line field's form or types a new line in a multi-line one: on
  iOS, which has no back, the action fails with a hint instead); system sheets that cover the app (permission requests, the save
  password offer) are named in snapshots and failed waits; a button of an iOS permission request is tapped once
  its alert stops animating in (the system drops a tap before, and the alert then outlives even a relaunch of the
  app), and one that stays on screen after the press is pressed again and said, or the press fails; on iOS a
  fill or a type after a press types only once its field holds the keyboard focus (a tap moves it a moment after it
  returns, and keys typed before go to the field focused before); a field a fill's tap left without focus is tapped
  once more, and the fill fails naming the field that holds the focus rather than typing there; a field that moves or
  grows as it takes the focus is typed into where it is now, its keyboard left up; a field that
  dropped typed keys is typed again key by key, both said in the note — the field is told by its id (without one,
  by its label and placeholder), not by where it is, as a form scrolls it above the keyboard while it is typed into,
  and a retype whose field lost the focus taps it where it is now before giving up, while a field one look between two
  keys misses (the key just typed re-renders it) is looked at again for a second before the retype stops; a fill whose last key makes the
  app move on (an entered code submits itself: the field goes with the screen, or stays and gives up the focus) is
  done, said in the note, and never typed again, while a field gone with keys still to type fails saying how many
  went in; React Native's
  warnings toast is kept away in apps on pitbox's dev server and closed elsewhere when it covers the target.
- **Fast on busy screens** — taps on a screen with a playing video take milliseconds (the platform's
  wait-for-animations is skipped). On iOS the runner skips XCUITest's wait for the app around every event and
  query (pitbox settles by comparing trees instead), taps as one synthesized touch (about 250 ms instead of 400),
  and keeps XCUITest's waits only between the keys it types and before a touch or typing, where an app still animating
  would drop it (for its animations too only in an app without the probe below, which says itself when the target
  stands still: an animation that never ends, a playing video, would hold the touch until XCUITest gave up). An app pitbox launches on an iOS or visionOS simulator gets a small probe (`runners/apple/Probe`, loaded
  through `DYLD_INSERT_LIBRARIES`) that says from the app's main thread whether anything still moves — an
  animation that ends, a view controller transition, a scroll view gliding on, a main thread slow to answer — so an
  action waits for the app instead of comparing trees, and a target is known to stand still without reading it again (while something else of the app still animates after a quarter second — images fading in, a carousel — the target's own frame decides, as without the probe)
  (a press on Settings: 0.93 s instead of 1.5 s; a back: 0.83 s instead of 1.16 s). The accessibility tree catches up
  a read after the app stops (up to about 110 ms), so a changed screen is still looked at once more. Apps launched
  outside pitbox settle by trees as before, and so do tvOS apps (their tree holds the next screen as soon as a push
  starts: trees agree 0.4 s before the probe would) and watchOS apps (a push there moves nothing the probe sees).

## Checks instead of screenshots

- `media` — is the video playing, or black.
- `visual` — the screen against a baseline, changed regions in pixels, with masks.
- `focus_map` — D-pad reachability, traps and irreversible moves.
- `perf` — janky frames, frame-time percentiles, memory; the JS thread's profile (the functions that took the
  time, mapped to source lines); React's commits (which components rendered, their own time and why); the JS
  heap; and on Android the platform's trace (time per thread, the long slices and what took the time).
  Budgets in flows: `expect perf janky<5 js<300 renders:Row<=40 mounts:Home<=1`.
- `app_tree` — the React tree from inside the app.
- Crashes, ANRs and JS errors come back with the step they happened in; JS stacks are mapped to source files
  and lines by the bundler, bytecode included. A simulator app's crash is read from the Mac's crash report, found
  by what is in it (macOS rewrites and touches old reports); macOS saves almost no new report of an app while it keeps
  25 of it in `~/Library/Logs/DiagnosticReports`, and then the answer says so within a few seconds — the app stopped, how many
  reports are kept, where to remove old ones — instead of waiting for a report that never comes.

## Media

- **Sound in and out** — files, tones, noise and silence played into the microphone of an Android emulator or an iOS simulator
  (there through a loopback driver on the Mac) once the app records (noise mixed in at an SNR, stopped mid-sound, in the background); what the app plays on an emulator captured to a WAV
  and checked: is there sound, how long, how loud, which frequency, and what it says through your own transcriber.
- **Screen recordings around a flow** — `capture start` / `capture stop` on emulators, simulators, phones and iPhones (as screenshots), with
  the emulator's sound, fps and size; frames taken out to look at.
- **Camera, gallery, calls, volumes, permissions** — an emulator's camera fed a picture or a clip that can change
  while it runs, files into Photos or MediaStore, an incoming call, volumes and the ringer, mic and camera
  permissions granted, revoked and reset. What iOS simulators cannot do is said, with the reason
  ([media.md](media.md)).

## Push notifications

- **`push` with no credentials** — title, body and data, or a raw APNs payload, FCM message or payload file,
  converted for the platform: `simctl push` on simulators; on Android the message goes to the app's own
  FirebaseMessagingService through the connect library's debug-only receiver, so expo-notifications and React
  Native Firebase behave as with real FCM — in front, in the background, not running.
- **A verdict, not a screenshot** — "notification posted … · channel …", "banner shown …", "delivered with the app
  in front"; `push tap` opens the latest notification, `push clear`, `push grant`, `push status`.
- **The push gateway** — the stand answers APNs (HTTP/2) and FCM (v1 and legacy) requests from the project's
  server and delivers them to the running device; `@veksa/pitbox/push` has `sendToPitbox`.
  See [push.md](push.md).
- **Live Activities on the iOS simulator** — a stand-in, since the simulator takes no Live Activity push:
  `push activity start|update|end` and the gateway's Live Activity pushes go to a debug-only hook
  (`PitboxLiveActivity`) that calls ActivityKit, routed by the push tokens the app reports
  ([push.md](push.md#live-activities)).

## Dev server

- **Your bundler behind pitbox's proxy** (`yarn start` as it is): a native file watcher on every platform
  (Metro crawls every directory on Windows otherwise), the main bundle built before the device asks, and, with
  `bytecode: true`, Hermes bytecode compiled on the host so the app skips parsing megabytes of source. Never
  slower than the bundler alone: while bytecode compiles, the device gets source.
- **Cold start, measured** — `open!` reports the activity, when the JS bundle started running and what it was
  served (bytecode or source, cached or not); a flow adds the time to its first check.
- **An embedded build** with the bundle inside, for a pass with no dev server.
- **No dev launcher needed** — the connect libraries point a debug build at the dev server from a link
  (`pitbox qr` puts it in a QR code for a phone, `open` uses it on emulators). On iOS and tvOS simulators no
  library is needed: `open` saves the dev server in the app's defaults (`RCT_jsLocation`) and passes it as
  launch arguments. See [install.md](install.md#connect-libraries).

## Inside the app, with no app code

For React Native dev bundles served through pitbox:

- `fresh` — whether the app runs the newest code (a new bundle or hot updates) or a stale bundle, and the
  compile error of an edit that broke the build. Hot updates keep working when the app runs host bytecode.
- **Network** — the app's request log; rules applied inside the app (fail, mock, delay, a WebSocket frozen
  open, offline); in-flight requests count toward "the UI has settled".
- **Console** — the app's console from its start, warnings and errors with the source line that logged them.
- **The JS runtime as tools**, through the bundler's debugger channel next to a person's DevTools: `js eval`
  runs an expression in the app (statements and promises fine, values as compact text); `js log <file:line>
  [expr…]` is a logpoint — the values each time the line runs, locals included, without stopping the app or
  editing code.

## Flows

A line-per-step script the daemon runs on its own (`open`, `goto <route>`, `as <user>`, `press`, `fill`,
`scroll … until`, `wait`, `expect`, `tool … contains`, …): one call, one verdict, and on failure the line, the
error and the screen. A flow can switch devices; `matrix` runs it over devices × font scales × themes ×
locales with full-size screenshots per variant (store screenshots). Sessions can be recorded into flows. A suite runs every flow of a folder, picked by `# tags:`, split over devices, with a JUnit report
for CI.
Reference: [flows.md](flows.md).

## Doctor and docs

- `doctor` — known failures with remedies (`doctor --fix`): a wedged adb, forwards that carry no data, a
  system dialog over the screen, a release build where a debug one is expected, settings left by an
  interrupted run, a stand port outside the project's block ([config.md](config.md#ports)). Projects add their
  own rules.
- `docs` — the lines of a long checklist or knowledge base that a step needs, not the whole file.
