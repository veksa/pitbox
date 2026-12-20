# Using pitbox from an agent

pitbox is built so that an agent spends its tokens on decisions, not on driving taps. A turn costs the whole
context it re-reads, so the rules below are about doing fewer turns, not about shorter answers. The MCP
server keeps its own footprint small: frequent actions have a tool each, rarer ones share a tool with an
`action`.

## Start of a session

1. `status` — services, the dev server, devices, forwarded ports.
2. `doctor` (`fix: true` applies remedies) — a wedged adb, forwards that carry no data, a system dialog over
   the screen, a release build where a debug one is expected, settings left by an interrupted run. Run it
   before debugging anything odd.
3. `stand action=up`, then `device action=boot avd=…` if no device is online. A phone on Wi-Fi (Android 11+):
   `device action=pair` answers a QR (an image path) for the person to scan in Developer options → Wireless
   debugging → Pair device with QR code, then `device action=pair value=wait` connects it; or
   `value="<ip:port> <code>"` from its Pair device with pairing code screen. The daemon applies and repairs
   forwards on its own. Devices are leased per session ([parallel.md](parallel.md)): boot your own instead of
   using one `device list` shows as held by someone else, and `device action=release` at the end.
4. At the end of the task, when the stand is no longer needed: `stand action=down` — services stop, devices go
   back, and the project's daemon stops with the browsers it started. `stand action=stop` stops the daemon alone
   (it gives the devices back too); never end a pitbox process by hand.

## Driving the app

- **A known path is a flow, not a sequence of turns.** `run flow=<name>` (or `steps`) executes in the daemon
  and answers with one verdict. On failure: the line, the error, crashes or ANRs, a screenshot path and the
  screen as text — enough to act without another snapshot.
- **New screen → `snapshot` once; after that, actions answer with the diff.** Every action waits for the UI to
  settle (and for the app's network, when the dev server injects the in-app channel). An action that changed
  nothing answers 0.6 s after its input: an effect that comes later shows in the next `snapshot` — look before
  pressing again, with `since=<hash>` (the `screen` line of the last snapshot) to get `unchanged` or only the
  changes; `grep=<words|/re/>`, `in=<selector>` or `interactive` for only those lines of a long screen — and a flow step whose target it brings waits a second for it. A press whose target has
  something painted over its centre (a floating button, an overlay) taps an uncovered part of it and says so in a
  `note`; one covered all over (a floating tab bar over a list's last row) is scrolled out from under it in its
  scroller, or refused with the cover named — never pressed through to the cover. A target further down the list
  than the screen shows (runners read only what is on the screen) is scrolled to — the screen's list down, then back
  up, 8 swipes each way at most — and the note says so. A target still moving (a banner springing in) is read again
  until it stands still, 1.5 s at most, and pressed where it settles: no `wait` before pressing it. A permission request over the app is named in the error of
  a selector that finds nothing, and a press on the app under it is refused naming it (the system takes every tap until it is answered).
- **Selectors:** `@e12` from the last snapshot, `id=…` (testID), `text=…` (the string a line quotes), `label=…`,
  plain words, or `x,y`.
  Prefer ids: they survive copy changes and locales.
- **Jump, do not walk:** `goto route=…` opens a screen by deep link; `as user=…` signs in;
  `state action=restore name=…` brings back a saved device + backend state in seconds.
- **Gestures:** `touch` holds a finger across calls (inspect a scrubber while it is held); `swipe` takes a
  duration for velocity, and with `until` swipes on until a target shows; its direction is the finger's, with
  `until` too (`swipe direction=up` shows what is below, as a flow's `swipe up`; a flow's `scroll down` is the same); `swipe hold=<ms>` keeps the finger down at the end
  and takes the screen meanwhile (the answer adds one line, the image's path); `press kind=doubletap` is a real
  double tap.
- **Apple simulators:** the same tools. `device` takes a simulator name or udid, `install` a `.app` from a
  simulator build. The XCUITest runner is built once (then cached) and started on each simulator in the
  background as soon as `boot` brings it up: starting takes about 3.4 s on iOS (launched with simctl; xcodebuild on
  tvOS, watchOS and visionOS takes longer), and a daemon restart takes over the runner already running instead
  ([parallel.md](parallel.md#the-ui-runners-start)). Called right after the boot, the first UI call waits for the
  start still under way.
  XCUITest cannot hold a finger between calls (`touch`; a held `swipe` can), and `network`, `perf`, display size and animations
  are reported as unsupported (`settings reduceMotion=true` turns on Reduce Motion instead). A simulator types on the keyboard layouts it was given (the Mac's own, with "Use the Same Keyboard Language as macOS"), and pitbox does not change them on a base device: on a layout with no keys for some characters (Cyrillic for a Latin password), or under the strong password sheet of a new-password field, a secure `fill` goes in as a paste and its note says how: `pasted from the edit menu` (a long press on the empty field, then its Paste item — around the keyboard, so whatever the layout) or `pasted with ⌘V` (when no menu came up, or the field already held text). A fill that took neither names both tries. iOS has no back key: `key back` does what a person does instead — presses the
  navigation bar's back button, or swipes in from the left edge when there is none — and its note says which. Something the app draws over the back button (a toast after a save) is waited for to go, up to 6 s, before the press; a button still covered then is gone around with the swipe.
  Apple TV has no touch: drive it with `key`. On iPhone and iPad simulators
  `rotate` turns the device (an error when the app stays as it was), and iPad takes `press kind=right|hover`,
  `swipe via=wheel` and `key keys=["meta+k"]`; the watch takes `swipe via=rotary`. A watch app that talks to its
  iPhone app needs the two paired: `device action=pair value=watch` pairs a watch with your phone (both leased to
  you), `device=watch` then drives it with `app.watch.apple`, and `device action=unpair value=watch` gives it back.
  With an Android phone emulator the same call pairs a Wear OS emulator through pitbox's Data Layer stand-in
  ([wear.md](wear.md)); its answer, asked again, shows the last messages relayed and what each app did with them. A foldable iPhone poses
  as in Xcode's device window: `device action=posture value=closed|half|open|<degrees> [fast|medium|slow]`
  swings the hinge and the app moves between the screens, `value=swap` changes the lit screen at once (motion
  then waits about ten seconds), `rotate` turns the whole phone, 180 upside down. `device action=info` names the
  lit screen (`fold: folded: cover screen …`) and screenshots are of it; `window` stays Android-only.
- **Android phones on USB:** the same tools as on an emulator; network speed profiles stay emulator-only, and a
  named `state` keeps the app's data instead of a snapshot (a debug build, through `run-as`). `network offline` turns airplane mode on and removes the stand's forwards too (on emulators as well) — adb carries
  `adb reverse` past airplane mode — and `network online` brings both back; over wireless adb it is refused,
  airplane mode would cut adb itself. Phones that keep adb from granting permissions or injecting taps (HyperOS,
  MIUI: "USB debugging (Security settings)", then a reboot) are named in the error. An install that Google Play
  Protect holds with "Scan app?" fails after 30 s saying so, instead of hanging; answered, it finishes on its own.
- **Unity apps:** the same tools, once the app carries pitbox's Unity package: its buttons, texts and fields, and the
  places of a 3D scene the app names (`press id=e4`), show in `snapshot`; `console` and `errors` read the player's log
  ([unity.md](unity.md)).
- **TV:** `key` with up/down/left/right/center/back and remote keys (play, next, channel_up, guide…);
  `inspect what=focus`; `inspect what=focus_map` audits D-pad reachability.
- **Foldables, tablets, desktops:** `device action=posture value=closed|half|open|reset`, `device action=rotate
  value=90|auto`, `device action=window value="freeform 0,0,900,1300"`; a mouse through `press kind=right|hover`
  and `swipe via=wheel`; shortcuts as `key keys=["ctrl+c"]`.
- **Watches:** `swipe via=rotary direction=down steps=5` turns the crown; `swipe direction=right` is the
  system back gesture; `device action=wear value="tile show <component>"`, `value="face <package>"`,
  `value="ambient on"`, `value=home`.
- **XR headsets:** `device action=xr value="look 30"` turns the view (emulator), `value=recenter` brings it back,
  `value="panel minimize"` (or close, menu, tidy, info, spatial-audio, close-app) uses the panel's own controls.
- **Glasses:** `touchpad gesture=down|up|forward|back|tap` — the temple touchpad moves focus and presses.
- **Cars:** `device action=car value=night`, `value="drive 20"` (apps not made for driving get blocked),
  `value=park`, `value="rotary cw"`.
- **Home-screen widgets:** `device action=widget value="add <name> app=<label>"` puts the app's widget on the
  home screen from the launcher's own picker or SpringBoard's widget gallery, `value="remove <name>"` takes it off,
  `value="list <app>"` lists the widgets and sizes an app offers, `value=list` the widgets on every home page.
  `<name>` is the widget's name as the picker shows it; `app` is the app's label there (default: the name).
  `size=` picks one size: `4x2` on Android, `small|medium|large|extra large` on iOS; without it the first one
  listed. A home screen with two widgets of one name loses the first in reading order on `remove`. A widget with a
  setup screen answers with `setup: <package>` and a `note`: finish the screen with `press`, the widget then lands
  on the home screen (leaving it unfinished drops the widget).
  Android 10 to 16 on Launcher3 and the launchers built on it (AOSP Launcher3, Pixel Launcher), phones, tablets and
  open foldables, in any system language: a picker without an Add button (before Android 15) gets the preview
  dragged onto the home page's emptiest spot. Another launcher, and the Android desktop shell, are refused by
  name, never tapped at.
  iOS and iPadOS simulators through SpringBoard, in any system language, iPads upright or turned 90°: SpringBoard
  names a widget after its app, so `remove` and `list` go by the app's label, and a widget stack is never taken
  apart or removed. A new widget goes on the last home page. Refused: an iPad turned 270° and the foldable iPhone,
  whose SpringBoard tree does not match the screen.
  A typical answer is about 30 tokens (`widget: Clock · size: 4x2 · via: add button · on: home · ms: 9100`).

## Writing and fixing flows

- **Write a flow while walking the path.** An action given a ref or plain words answers with the step a flow
  would use and the check that proves it (`step: press id=sign-in` / `expect id=home`); copy those lines into the
  flow file. An action given a selector that is
  already a step prints none.
- **A selector that misses names what is there instead:** `nothing matches "id=apply" — closest: @e31 button
  "Apply code" #apply-code → id=apply-code`. On a Compose screen with no ids at all it says that Compose hides its
  test tags until a root sets `testTagsAsResourceId`.
- **A broken flow comes back with `fix?`** — the failed line with the closest control's selector, when one stands
  out. Check it on the screen the flow stopped at (its refs are live), patch the file, and go on with
  `run flow=… from=<line>` instead of running the flow from the start. Never take a fix without looking: a
  renamed control and a missing feature fail the same way.
- **`no change on screen` in a passing run's notes** marks a press that did nothing visible. Follow each press
  that matters with an `expect` of its outcome.

## Bug bash

Many explorations at once, each finding proven before it is reported:

1. Read the app's routes (and the branch's diff, on a branch). Write 5–10 charters: one area, one sentence, one
   posture — a first-time user, numbers and copy, edge input, state after a relaunch, error paths (`net
   action=fail`, `llm action=fail`).
2. Run each charter in a short-lived subagent with its own device (`device=`), so screens never pile up in the
   main context. It reports findings as text: what it did, what it saw, what it expected.
3. Drop findings with a known cause: a limit of the tools, the local stand, the seed data, the intended design.
4. Write each remaining finding as a flow under `flows/bugbash/` that expects the correct behaviour, and run it.
   A finding is a bug only when its flow fails on the expectation (not on a selector that missed).
5. Report confirmed bugs with their flow and failure screenshot first, then what could not be checked locally,
   then the dropped findings with their reasons. Once a bug is fixed its flow passes; move it next to the other
   flows as a regression check.

## Checking instead of looking

- `inspect what=media target=…` — is a video playing (motion between frames, not black). Motion is the largest
  change of one tile of the region, so a mostly still clip with a running timecode reads as playing.
- `inspect what=visual name=…` — the screen against a stored baseline; changed regions in pixels.
- `expect` in flows — presence, absence, focus, playing, paused, `visual`.
- `dev action=embed` — a verification build with no dev server in the loop: the bundle from the running bundler
  into the app's sources (bytecode when possible), then the configured build. Install it, stop the dev server
  (`stand action=down services=["devserver"]`), and the app runs its own bundle against the stand.
- `dev action=fresh` — does the app run the newest code? Ask before debugging a fix that seems not to work.
  It waits for edits to settle, counts edits that reached the app as hot updates (no reload needed), and when
  the last edit did not compile it says so with the bundler's error and code frame — the app still runs the
  code before it.
- `inspect what=network`, `inspect what=tree` — the app's requests and its React tree, from inside. The network
  log is in the order things happened: `#n` is the place in one sequence, `+s` the time since the first line
  shown; socket lines name the socket (`ws#2`), the direction (`→` sent, `←` received) and the frame's number on
  it, with its size and the start of its text. With `device`, only that device's app is read; a device with no
  dev build of its own (a watch paired with the phone that runs it) is said to have none.
- `inspect what=errors` — recent JS errors with source stacks (`src/file.ts:31:39` and the line itself), also
  the ones thrown at startup before any action. Errors during an action or a flow come back with it anyway.
- `inspect what=console level=warn` — the app's console since it started (the newest 300 entries), filtered
  by level and `grep`; each warning and error points at the line that logged it (`← greet  App.tsx:20:35`). On a
  web app (`device=web:<app>`) it is the page's own console from its first load, uncaught errors and rejected
  promises included, and `what=errors` lists those errors: no `js eval` hook needed.
- `inspect what=perf reset=true` → interact → `inspect what=perf` — janky frames, frame times, memory, and
  with a dev server the JS thread over the same window: how busy it was, the functions that took the time
  themselves, and the app's own functions with what they called (`workHard  App.tsx:14`); and React's commits:
  which components rendered how often, their own time, and why (`Button — props onPress ×4`: a new function
  each render; `parent rendered, same props`: a `memo` would skip it); and the JS heap: live bytes before and
  after, bytes allocated, collections. Live bytes depend on when the collector last ran, so a leak shows as a
  trend over repeats of a step, not in one window. With the app open on several devices of a platform, the commits are those of the named device's app (two emulators
  of one model cannot be told apart: the answer says so, measure with one open). About 25 lines. `trace=true` on the reset adds the
  platform's trace (Android, atrace): time per app thread and the long slices grouped by kind, with what took
  the time inside (`Choreographer#doFrame > traversal > draw`), about 8 more lines. It slows the device a
  little while it runs, so it is opt-in.
  Sampling is ~10 ms, so measure an interaction that takes longer than a few samples.
- `app action=open relaunch=true` answers with the cold start: activity, when the JS started running, and the
  bundle it got (bytecode or source, size, cached). In a flow, `open!` adds the time to the first check.
- `js action=eval expr=…` — read the app's state from inside (a store, a module's export, a feature flag);
  promises are awaited, and `await` works at the top. `js action=log at=src/Home.tsx:42 exprs=["user.id","items.length"]` → interact →
  `js action=hits` — what the line saw each time it ran, without editing code or a rebuild; one failing
  expression does not hide the others. `js action=clear` when done. The first logpoint reloads an app that runs
  bytecode (the runtime needs source to read locals), so set it before reaching the screen you care about; a
  file the bundle does not hold, or a line with no code within five lines, fails before that reload. A line the
  runtime cannot stop at (a comment, a closing brace) takes the next place it can, within five lines, and the
  answer names the line it landed on.
  A logpoint lives in the running JS runtime: after a reload or a cold start (a notification tap that starts the
  app, a crash) pitbox places it again in the new runtime, on the device it was set for, but code that ran during
  start-up before that is not seen — `js action=hits` says so, and with 0 hits it says whether the line simply has
  not run. To catch start-up code, start the app first and reach the line by navigating.
- Screenshots last: `inspect what=screenshot` (downscaled) only when text and checks are not enough. Its answer
  says how the image maps to `press x,y`: the image is smaller than the screen by its scale (and Apple devices tap
  in points, not pixels), so a point read off the image is multiplied by the factor it gives. A watch's screen is
  not downscaled. A `press` at a point names the control it hit, or says that it hit no element.

## Web apps

`device: "web:<name>"` (from `web` in the config) drives a web app in a browser with the same tools: `snapshot`,
`press`, `fill`, `wait`, `swipe` (scrolls), `key` (`back` is the history), `inspect what=visual|screenshot`,
`run` with flows. Give the page `data-testid`s the way an app gets `testID`s: they become `id=` selectors. A flow
can mix devices — `device web:admin` … `device Pixel_8` — to act in a panel and check the phone.

- **A target only partly in sight** (cut by the window's edge or by a scroller or `overflow: hidden` strip around
  it) is scrolled into the middle of them before `press`, `fill`, `longpress` or `doubletap`, and the click lands on
  the middle of what shows of it that nothing covers — no `mouse wheel` step to bring it in first. The answer says
  so. `scroll … until` (and `swipe … until`) goes on until all of the target shows, not only its centre.

- **Right after a page loads** (`open`, `open!`, a link, a reload) the app on it is still booting: a button drawn
  before its script attached the handler takes no click. The first pointer action after a new document (`press`,
  `press?`, `fill`, `mouse`) waits for the page's load, its network to go quiet and the DOM to stand still, a few
  seconds at most, once — no `wait 1s` after `open!`.

- **A phone in the browser.** `settings emulate="iPhone 15"` (any Playwright device; or `size=390x844 density=3
  touch=true mobile=true`, `userAgent`, `dark`, `locale`) switches the page to that screen and input in place: a new
  browser context with the same cookies and storage, so a login stays, and the same page reloaded.
  `emulate=reset` goes back to the config's. With touch on, `press`, `press kind=longpress` (a held finger; on a
  Mac also the browser's long-press gesture with `contextmenu` — Chromium on Linux and Windows makes no gesture of
  a synthesized touch, so there the page's own long-press handlers fire and `contextmenu` does not), `doubletap`,
  `swipe` (a finger drag: the page scrolls, swipe handlers fire) and `touch down|move|up` send touch events instead
  of the mouse.
- **Downloads.** `app action=downloads` lists the files the page downloaded (name, size, type, path under
  `.pitbox/downloads/<app>/`; a repeated name gets `-2`); `timeout=10` waits for a new one — one no earlier answer
  showed — so `press` the button, then `app action=downloads timeout=10`. `grep` filters by name.
- **Relaunch keeps the login.** `app action=open relaunch=true` (`open!` in a flow) is a new tab in the same
  profile; `fresh=true` starts from a clean one.

## Mac apps

`device: "mac:<name>"` (from `mac` in the config; `mac` alone with one app) drives a native app on this Mac with the
same tools: `snapshot`, `press`, `fill`, `type`, `key` (`meta+k` is ⌘K), `swipe` and `scroll … until` (they scroll
what is under the pointer), `mouse right|hover|wheel`, `wait`, `inspect what=screenshot|visual|media`, `app
action=open|stop|logs`, and `run` with flows; a crash comes back with its step. Web views (WKWebView) come in the same
tree as native controls, with the page's `id`s as `id=` selectors. `open` starts the app without its saved windows
(`-ApplePersistenceIgnoreState YES`, so no "unexpectedly quit while reopening windows" alert after a crash) and fails
at once, quoting it, when a SecurityAgent prompt (a keychain item, a password) is up and holds the app back.

- **One window at a time.** A snapshot covers the app's window in front, with its sheets; points are from that
  window's top left, and screenshots are of it alone. An open menu comes first (`— menu`), the app's items in the
  menu bar after (`— menu bar`: press one to open its menu, then its item), and the app's other windows last, one
  line each (`— other windows`): pressing one brings it to the front. `device action=window value="Settings"` (a
  title, part of one, or `#2`) keeps snapshots and input on that window whatever is in front; `value=front` goes
  back to following the front one, and no value lists the windows. In a flow: `window "Settings"`.
- **Input goes to the app only.** Before each action the app is brought to the front; if it does not come (a modal
  panel of another app, a full-screen app), the action fails and nothing is sent — a person's terminal in front never
  gets the keys. Keys and text are posted to the app's process; a click lands only where the window under the point
  is the app's. Text goes in as characters whatever the keyboard layout, and through the pasteboard when a field
  does not take it that way; keys go by their place on the keyboard, so shortcuts work on a Cyrillic layout too.
- **Permissions** belong to the app that started pitbox: Accessibility (everything) and Screen Recording (images).
  `doctor` names that app and where to turn each on; a call without them fails at once with the same hint.
- Not on a Mac: `install`, `app action=clear` (the app keeps its data where it chooses), `settings`, `network`,
  `touch`, rotation.

## Network and backend

- `net action=fail|mock|delay|freeze|offline|clear` — rules applied inside the app (a WebSocket can be frozen
  open; `fail` with `kind=ws` closes the open ones and refuses new ones; `delay` with `kind=ws` holds back what
  they receive, so the server has done its work before the app hears of it). With `device` they are that device's app's
  alone, so a session with several devices can take one offline; without it, every app's on the dev server.
- Project tools from the config appear as `tool_<name>` (an SQL query, a protocol call, a seed script).
- `stand action=logs name=<service>` — the tail of a stand service's log, with `grep`.
- `llm` (with `mocks.llm` in the config) — the LLM mock: `action=log` shows each request's prompt and where its
  reply came from; `reply text=…`, `fail status=429`, `delay ms=…` force an answer, a provider error or a slow
  answer for prompts matching `match` (or all; `once=true` for one request); `clear` drops the rules. Tests the
  paths around a model without editing fixtures.
- `push` — a push notification with no credentials: `title`, `body`, `data` (or `file`, `apns`, `fcm`) answers
  with what the system showed ("notification posted", "banner shown", "delivered with the app in front"), so no
  screenshot is needed; `action=tap` opens the latest notification, `action=log` lists what the backend sent
  through the stand's push gateway (`mocks.push`). Test the app in front, in the background (`key home` first)
  and not running (`app action=stop` first). `push action=respond value=<action>` answers a delivered notification
  with one of its actions (`text` for a reply; an unknown one lists them) — on iOS through the app's
  `PitboxNotifications` hook, since the simulator does not show the actions reliably. See [push.md](push.md).
- `trace` — what the backend did for the last action (or `id=`, an action's `trace` in its JSON answer): every action stamps
  one W3C trace id on the app's requests, and this finds it in all stand services' and actors' logs. The
  backend has to log the trace id of the `traceparent` header for it to be found.

## Variants

`run flow=<name> matrix=true` runs a flow over the config's devices, font scales, themes and locales;
screenshots (`screenshot <name> full`) and visual baselines are kept per variant.

`settings reduceMotion=true` (false to undo) is the system's reduced motion, for an app that draws a still version
of its motion: Reduce Motion on an iOS simulator (Settings > Accessibility > Motion; devicectl on an iPhone), the
window, transition and animator scales at 0 on Android (Accessibility > Remove animations), `prefers-reduced-motion`
in a web app. A running app hears of it at once — React Native's `AccessibilityInfo.isReduceMotionEnabled()` and
its `reduceMotionChanged` on both platforms — and an app launched after it reads it at start (what reads it only
then, such as Reanimated's `useReducedMotion`, needs `open!`). In a flow it is the step `settings reduceMotion=true`; the device keeps it after the run, so a flow that
needs motion says `settings reduceMotion=false`. `device action=info` shows it. An Android emulator pitbox boots slim
has the animation scales at 0, so its apps see reduced motion until `reduceMotion=false` (or `android.slim.animations:
true` in the config).
