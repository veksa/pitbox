# Flows

A flow is a plain text file, one step per line, that the pitbox daemon runs on its own. The caller makes one
call and gets one verdict: `✓ flow passed: N steps in T`, or the failing line with the error, any crashes,
ANRs or JS errors (with source stacks), a screenshot path and the screen as text. A flow that passes still
lists the JS errors the app threw on the way. Under the verdict, `time:` splits the run by where it went (the
settle phases of the actions: target, input, quiet, network, snapshot, stabilise, grace, follow; the rest by kind:
wait, sleep, open, tool, shot) and `slowest:` names the three slowest steps with their phases; the JSON answer has
every step's time (`timing.steps`) and the runner's round trips (`timing.calls`).

```
# Cold start, search, a card by deep link, a database check.
open!
wait id=home-screen 40
press id=search
fill id=search-input "lamp"
wait text~=lamp 10
key back
goto product id=4
wait id=product-screen 15
tool sql query="select title from products where id = 4" contains "Desk lamp"
```

Files live in the `flows` directory of the project (`flows` in the config) and are run by name:

```sh
pitbox run smoke                     # flows/smoke.flow
pitbox run checkout user=buyer       # with parameters: ${user} in the steps
pitbox run --steps "open
wait id=home"                        # inline, no file
pitbox run smoke --device Pixel_8    # on a given device
```

Over MCP: `run` with `flow`, `steps`, `params`, `device`, `from`; `matrix: true` runs it once per variant (see
[config](config.md#matrix)).

## When a flow breaks

A step whose selector matches nothing fails with the controls on screen that look most like what it asked for,
and, when one of them stands out, the step rewritten for it:

```
✗ flow failed at line 7: press id=apply
  nothing matches "id=apply" — closest: @e31 button "Apply code" #apply-code → id=apply-code
  fix? line 7: press id=apply-code
```

The fix is offered only when its selector finds that control on the failed screen, and it is a suggestion, never
applied: a step only ever acts on the control it names. The failed screen stays
as it was and its refs are live, so the step can be tried there (`press @e31`), the file patched, and the rest of
the flow run from the broken line with `pitbox run checkout --from 7` (MCP: `from: 7`). A `press` that passed but
changed nothing on screen is named in the notes of the run: it may have passed the wrong way.

## Syntax

- One step per line; blank lines and lines starting with `#` are ignored.
- Tokens are separated by spaces. Quotes keep spaces together: `fill id=email "a b@example.test"`. A quote
  inside a selector stays part of it: `press text="Get started"`.
- Steps take words, never CLI options: a token a step does not know (`--mask`, `--timeout=5`) is refused before
  the run with the file, the line and the word it likely meant (`visual home --mask id=clock` → did you mean
  `mask id=clock`?), instead of being skipped. Text a step types, fills or looks for may start with `--`.
- `${name}` anywhere is replaced by a run parameter, or by a value a `copy … as name` or `tool … as name` step set
  earlier in the run (an order number the app shows, a code a tool printed); a name nothing sets before it fails
  before the first step.
- `android:`, `ios:`, `web:` or `mac:` before a step runs it on that platform only (`ios: key back` where
  Android has a back key the flow already pressed); on another one it is passed.
- `retry <2-10> <step>` runs the step again when it fails, up to that many times in all (a backend that answers
  late, a flaky seed); `retry 3 run checkout` retries a whole sub-flow. A pass after a failure is in the notes.
- The whole file is checked before it runs: an unknown step, a missing argument or one a step does not take
  (`swipe up fast`, `sleep 2sec`) fails with its line number, not half-way through.

## Selectors

Steps that act on the screen take a selector:

| Selector | Matches |
|---|---|
| `id=start` | the node with this id (a React Native `testID`, an Android resource id) |
| `text=Get started` · `text~=Get` | exact text (case-insensitive) · text containing; the quoted string of a line, so a control with no text matches by its label |
| `label=Close` · `label~=Clo` | accessibility label, exact · containing: the content description on Android; on iOS, where the label is what a line quotes as text (an element's value is shown as its label), it matches the text when no label does |
| `Get started` | plain words: id, text or label, exact first, then containing |
| `540,1200` | a point on the screen: pixels on Android, points on Apple devices, CSS pixels on a web page |
| `@e12` | a ref from the last snapshot (interactive use; flows should not rely on refs) |
| `text~=/Order #\d+/` | a regular expression between slashes after `~=` (any field, any case): counters, prices, dates |
| `text~="From scratch"` · `text="Say \"hi\""` | a quoted value, after `=` or `~=` alike: the quotes are not part of it, and a double-quoted one is read as a JSON string (`\"`, `\n`) — the form of the selectors pitbox records |

A selector can be narrowed, in the brackets a line shows and with one relation to another selector:

| Narrowed | Matches |
|---|---|
| `id=terms [on]` · `[off]` · `[checked]` · `[selected]` · `[focused]` · `[disabled]` · `[enabled]` | only nodes in that state (several in one bracket: `[on disabled]`) |
| `text=Add [2]` | the second match in reading order |
| `text=Add in text=Lamp` | the match that shares the smallest container with the other selector's: the Add button of the row that says Lamp; with a container's selector (`in id=cart`), a match inside it |
| `text=Price right-of text=Total` · `left-of` · `below` · `above` | the nearest match on that side of the other selector's target, preferring the same row or column |

The selector after a relation word names its field (`id=`, `text=`, `label=`), a ref or quoted words, so plain words
like `Log in to continue` stay one selector, and a text that ends in brackets (`text=Inbox [2]`) is still found as
written. A narrowed selector that finds nothing says how many nodes matched its base and which.

When several nodes match, a node of an alert or a sheet on top wins (whatever matches behind it cannot be tapped),
then one whose centre is in sight and nothing is drawn over (not a row of a screen a page has slid over, which an
Android tree still lists, nor one its list has scrolled half out of the top), then interactive ones, then reading order. Prefer `id=`: ids survive copy changes and
locales.

## Steps

### App and navigation

| Step | Does |
|---|---|
| `open` | launches the app — through its connect link when there is one (`app.connect` in the config), so it always talks to this dev server; on Android a build without the connect library (a release build) has nothing that takes the link, and is launched from its launcher activity instead |
| `open [target] key=value…` · `open! key=value…` | starts the app again with launch arguments: on Android intent extras typed as the activity reads them (`true`/`false` a boolean, a whole number an int or a long, a decimal a float, else a string), on Apple `-key value` (what UserDefaults reads). A test mode, a feature switch, a server to use |
| `open!` | the same after force-stopping the app (a cold start). The verdict gets a note: `cold start: activity 640 ms · JS running at 2.9s · wait id=home at 4.1s` — the activity, the moment the dev bundle started running, and the first `wait`/`expect` after it. On a web app: a new tab in the same profile (the login stays) |
| `open <url\|package>` · `open! <url\|package>` | opens a deep link or another package. A link into the app goes on once what it did shows (the app acts on it after the system returns): no `sleep` after it. A link that starts the app cold (`open! <link>`, or the app not running) is a cold start by link with the dev server in place: pitbox saves it where the debug build reads it (pitbox's connect link on Android, `RCT_jsLocation` on iOS) before the link goes, so no `open!` is needed first |
| `goto <route> key=value…` | opens a route from the config (`routes`), parameters URL-encoded: `goto item id=42`; a parameter the template does not name goes in the link's query (`goto item id=42 tab=reviews` → `myapp://item/42?tab=reviews`, after the template's own query), and one of those with an empty value is left out. Goes on once the route shows, as a link does; with the app not running it is a cold start by link with the dev server in place, as `open <link>` is |
| `as <user>` | runs the config's `signIn` flow with `${user}` |
| `device <serial\|avd\|web:app>` | runs the following steps on another device — a web app from the config included, so one flow can act in an admin panel and check the phone |
| `state <name>` | restores a named stand state (the device side + backend dump); on a web app the device side is the browser's cookies and storage, emptied when the state has none — put `device web:<name>` before it |
| `run <flow> key=value…` | runs another flow file with parameters (nesting up to 5 deep) on the run's device; a `device` step in it moves only the rest of that flow, and the flow that ran it goes on on its own device |
| `posture closed|half|open|rear|reset` | folds or unfolds a foldable through the platform's device state service (real devices too); `reset` hands it back to the hinge. The keyguard Android puts up on the outer screen when it folds ("swipe up to continue") is dismissed, so the app stays in front. A foldable iPhone simulator takes `closed|half|open|<degrees> [fast|medium|slow]`, swinging the hinge as Xcode's device window does, and `swap`, which changes the lit screen at once and holds motion for about ten seconds |
| `rotate 0|90|180|270|auto` | locks the screen's rotation; `auto` gives it back to the sensor. On iPhone and iPad simulators it turns the device, and fails when the app stays as it was (a portrait-only app); a foldable iPhone turns as a whole, Xcode's device window too |
| `location <lat>,<lon>` · `location route <lat>,<lon> <lat>,<lon>… [speed=<m/s>]` · `location clear` | a simulated GPS position, or a route travelled at the speed (default 20 m/s) while the next steps run: an emulator gets a point a second, a simulator moves by itself (`simctl location`), a web app's geolocation is granted and set, and an Android phone gets it from the runner made its mock location app (Developer options on; `clear` brings the real location back). A physical iPhone is refused: it takes no location from the host |
| `wear tile show|add|remove <component>` · `wear face <package|component>` · `wear ambient on|off` · `wear home` | a watch: a tile in the carousel (shown, added, removed), the current watch face (a Watch Face Format package; faces with code no longer run on current Wear OS), the ambient state (always-on display enabled), the watch face itself (the home key toggles face and app list) |
| `widget add "<name>" [app="<label>"] [size=<WxH|small|medium|large|extra large>]` · `widget remove "<name>"` · `widget list [app]` | a widget of the app on the home screen, added through the launcher's own picker (by its Add button, or by dragging the preview onto the page's emptiest spot where the picker has none) or SpringBoard's widget gallery, and removed through the launcher's or SpringBoard's own controls, all by elements of their trees and in any system language; the step fails unless the widget is there (or gone) afterwards. Android 10 to 16: Launcher3 and the launchers built on it (AOSP Launcher3, Pixel Launcher); other launchers and the Android desktop shell are refused by name. iOS and iPadOS simulators: SpringBoard labels widgets by app, so `remove` and `list` go by the app's label; stacks are left alone; an iPad turned 270° and the foldable iPhone are refused. A widget with a setup screen leaves it open for the next steps |
| `xr look yaw[,pitch[,roll]]` · `xr move dx,dy,dz` · `xr recenter` | an XR emulator's view: turns the head by degrees (turns add up), moves it by metres, recenters — through the emulator's control channel. Input reaches the app's panel whatever the pose: taps go to the panel, not along the gaze |
| `xr panel minimize|close|menu|info|spatial-audio|tidy|close-app` | an XR headset: the controls of the app's panel — its caption and the caption's menu |
| `xr spin yaw,pitch,roll[,ms]` · `xr drift dx,dy,dz[,ms]` | an XR emulator's head in motion: turning at degrees a second or moving at metres a second for `ms` (default 1000), then still — what the app sees during a turn or a step |
| `xr env day|night` · `xr passthrough 0…1` · `xr options` | an XR emulator's surroundings: the living room by day or by night, how much of it shows through, the current setting |
| `mic <sound> [noise=…] [snr=<dB>] [gain=<dB>] [repeat=<n>] [gap=<s>] [bg]` · `mic stop` | the microphone of an Android emulator or an iOS simulator: a file (WAV, or any audio through ffmpeg), `tone <Hz> <secs> [<dB>]`, `noise white\|pink\|brown <secs> [<dB>]` or `silence <secs>`, parts joined with `+`, noise mixed in at an SNR — played in real time once the app records, and the flow goes on when it has played (`bg`: at once, while it plays). An emulator must run with audio (`boot --audio`); a simulator takes the sound through a loopback driver on the Mac, and there it must start (`bg`) before the recording does ([media.md](media.md#ios-microphone)) |
| `camera image\|video <file>` · `camera scene wall\|table <img>` | an Android emulator booted with `camera=image:…`/`video:…` shows another picture or clip the next time the app opens the camera; `scene` hangs a poster in the virtual room. iOS simulators have no camera |
| `settings key=value…` | changes the device's settings as the `settings` tool does: `settings reduceMotion=true` (the system's reduced motion, which a running app hears of at once), `dark=true`, `fontScale=1.3`, `locale=fr-FR`, `grant=camera`… What it did goes in the run's notes. The device keeps them after the run: a flow sets what it relies on rather than expecting the default. On an iOS simulator a `grant`, `revoke` or `reset` ends the app if it runs: put it before `open` |
| `net offline` · `net fail\|mock\|delay\|freeze <match> [kind=http\|ws] [status=503] [ms=3000] [body=…]` · `net clear` | network rules inside the app on the run's device, and on no other: every request fails and sockets go silent (`offline`), or those whose URL contains `match` (`*`: all); reading a local file (`file:`, `content:`, `blob:`, `data:`) is no request. `net fail * kind=ws` is a connection lost: open sockets close and new ones are refused until `net clear`. A rule outlives `open!`; the run takes its rules off when it ends, passed or failed |
| `push tap ["<title>"] [expect=app\|away\|any]` · `push send title=… [body=…] [data=…]` · `push clear` · `push grant` | opens the latest notification (or the one with the title), sends one, empties the shade, allows them, as the `push` tool does |
| `library add <file>…` | photos, videos or audio into the device's gallery (Android: pushed and scanned into MediaStore; iOS: `simctl addmedia`) |
| `library clear` | empties the device's gallery (Android: all of MediaStore's shared pictures, videos and sound; iOS simulator: the photo library), so a flow that picks from it starts from what it adds and not from what earlier flows left |
| `call incoming [number]` · `call end\|busy\|hold\|accept` | an Android emulator's phone rings, is answered, held or hung up — what a playing or recording app does when a call takes audio focus |
| `audio volume <stream> <n\|max\|mute\|unmute>` · `audio ringer normal\|silent\|vibrate` | an Android device's volumes and ringer mode |
| `capture start [screen\|audio] [fps=<n>] [size=WxH] [touches] [name=…]` · `capture stop [transcribe]` · `capture frames [count=<n>\|every=<s>] [width=<px>]` | records the screen (with the emulator's sound when it runs with audio) or only what the app plays, around the steps between; `frames` takes JPEGs out of the last recording to look at ([media.md](media.md)) |
| `car day|night|auto` · `car drive [m/s]` · `car park` · `car rotary cw|ccw [n]` | a car: the cabin's day-night mode, driving (the system blocks apps not made for it, as in a moving car), parking, the rotary controller |
| `window freeform [x,y,w,h]` · `window resize x,y,w,h` · `window fullscreen` | the app as a desktop-style window, resized, or fullscreen again (switching mode relaunches the app; freeform windows stay enabled in the device's settings) |

### Acting

Every action waits for the UI to settle before the next step. An action whose effect comes late (a screen opened
after a request) does not hold the flow up: the next step that needs what it brings waits a second for its target.

| Step | Does |
|---|---|
| `press <selector>` | taps the centre of the target; on a web page a target only partly in sight (cut by the window's edge or by a list, strip or panel that clips it) is first scrolled into the middle of its scrollers, and the click goes to the middle of what shows of it that nothing covers |
| `longpress <selector> [hold=<ms>]` | holds for 800 ms, or for as long as it says: a recording made with the finger down, also where a finger cannot be held across steps (iOS) |
| `doubletap <selector>` | two taps 90 ms apart, about 260 ms on iOS (a real double tap) |
| `fill <selector> "text"` | taps the field and replaces its text (a selector of its wrapper — a form row holding its label and one field — means that field); on a web page's `<select>`, chooses the option that says the text (any case), or has it as its value, or the one option containing it, and fails naming the options otherwise |
| `type "text"` | appends text to the focused field |
| `key <key>…` | presses keys in order (`back` on iOS, which has no back key: the navigation bar's back button, or a swipe in from the left edge): `back home up down left right center enter del menu search`, keyboard keys (`tab space escape page_up page_down`), media and TV remote keys (`play pause playpause next previous rewind fast_forward volume_up volume_down mute channel_up channel_down guide info captions settings`), watch buttons (`stem_primary stem_1 stem_2`), combinations (`ctrl+c`, `ctrl+shift+tab`, `alt+f4`), or a keycode number |
| `swipe up\|down\|left\|right [in <selector>] [ms]` | swipes across the screen's main list, or with `in` across the list the selector names; the duration (default 300 ms) sets the velocity. The direction is the finger's: `swipe up` moves the content up and shows what is below (the opposite of `scroll`, which names where the content goes) |
| `swipe <direction> on <selector> [ms]` | swipes across that element itself: a list's row that shows its actions |
| `swipe <direction> [in <selector>] until <selector>` | swipes so until the target is in sight, as the MCP tool's `swipe` with `until` does: `swipe up until X` is `scroll down until X` |
| `swipe x1,y1,x2,y2 [ms] [hold=<ms>]` | swipes between two points; `hold` keeps the finger down at the end for that long and takes the screen meanwhile (the run's notes give its path) — a scrubber's preview under the finger |
| `scroll <direction> [in <selector>] until <selector>` | scrolls the content that way (down: what is below, the finger going up) until the target is on screen — its centre clear of bars and edges; on a web page all of it, unless it is larger than what shows it (stops when the content stops moving, at most 25 swipes, with a note when the target is still only partly in sight); with `in`, inside the list the selector names (the nearest scroller around its target: a carousel in a feed) instead of the screen's main one |
| `touch down <selector>` · `touch move <selector>` · `touch up` | a finger held across steps — check what exists only while touching |
| `mouse right <selector>` · `mouse hover <selector>` | a mouse: right click (context menus), pointer over the target (hover states) — tablets, desktops, headsets |
| `mouse wheel up|down [steps] [selector]` | turns the wheel `steps` notches (default 3) over the target or the app's scroller |
| `touchpad forward|back|up|down|tap` | the temple touchpad of AI glasses: swipes move the focus as D-pad keys would, a tap presses the focused control |
| `rotary up|down [steps]` | a watch crown or bezel; the events go to the focused view, so a scroller that never takes focus does not move (the answer says so) |
| `sleep <ms>` · `sleep <n>ms` · `sleep <n>s` | waits; a bare number is milliseconds, and one under 100 is refused (`sleep 2` meant as seconds would not wait: `sleep 2s`); prefer `wait` |

### Checking

| Step | Passes when |
|---|---|
| `wait <selector> [seconds]` | the target appears (default 10 s) |
| `press? <selector> [seconds]` | presses the target if it shows within the seconds (default 3), goes on otherwise: a sheet that comes only sometimes (a permission prompt, a one-time tip). A target that shows is pressed as `press` presses it, with the same waits before the tap and the same notes after it (`no change on screen`). `press?` steps in a row are watched for together: the first whose target shows is pressed, the ones before it are passed (a point, `20,440`, shows no target and is pressed only in its turn, once the steps before it are pressed or out of time), and a target that showed but was gone by the tap (the step before took it away) counts as not shown, and each target left gets its seconds from the last press — targets that never show cost the longest of their waits, not the sum. iOS's "Save Password?" after a sign-in needs no step: pitbox declines it with Not Now and says so in the press's note. Neither does React Native's warnings toast in a debug build: an app on pitbox's dev server never shows "Open debugger to view warnings" (the warnings are in `inspect what=console`), and any other warnings toast that covers the target (a tab bar) is closed first. On HyperOS and MIUI phones the maker's own "the app crashed repeatedly" notice over the app is closed with back, and the note says so |
| `wait gone <selector> [seconds]` | the target disappears. `gone` comes first: after a selector it would be part of it, so `wait id=sheet gone` is refused |
| `wait <n>s` | a plain pause of n seconds (a countdown, a timer the app runs); a bare number is a text selector |
| `expect <selector>` | the target is there now or within 5 s |
| `expect gone <selector>` | the target is gone now or within 5 s |
| `expect focus <selector>` | the target has input focus (TV, keyboard) |
| `expect playing [selector]` | the region (or screen) moves between frames and is not black; tried a few times while a player starts |
| `expect paused [selector]` | nothing moves in the region |
| `expect sound [min=<s>] [max=<s>] [level=<dBFS>] [freq=<Hz>]` | the last `capture` (audio, or a screen recording with sound) has sound: at least or at most so many seconds of it, at least that loud, its strongest frequency within 3 % |
| `expect silence` | the last capture has no sound louder than -50 dBFS |
| `expect said "words"` | the transcript of the last capture (`media.transcribe` in the config) contains the words, case aside |
| `visual <name> [of <selector>] [mask <selector>]…` | the screen matches the stored baseline `<name>`; the first run stores it. Masked targets (a video, a clock) are blanked on both sides; each `mask` takes one selector (`visual home mask id=player mask label="Clock"`), and the CLI's `--mask` form is refused in a flow. With `of`, only that node is compared, as a grid of its own: wherever it is now, the rest of the screen free to change, and a size off by over a tenth fails too |
| `perf [trace]` | always passes; starts measuring frames, the JS thread, React commits and the JS heap; `trace` adds the platform's trace (Android) |
| `expect perf <budget>…` | every budget holds over the window since `perf`, like `janky<5 p90<=20ms js<300 commits<=3 rendering<16 heap<2 allocated<20 renders:Row<=40 mounts:Home<=1` (`renders:` counts every render of a component, `mounts:` only those that mounted an instance: a screen that mounts twice for one opening breaks `mounts:Home<=1`), and with `perf trace` `slice<16` (the longest slice on the app's main thread). Units: `%` (janky), ms (`s` converts), MB (memory, heap growth, allocated). A metric this device or app cannot measure fails the step. On failure the step shows the broken budgets and the whole perf report |
| `tool <name> key=value… [contains "text"] [as <name>]` | the project tool exits with 0 (and its output contains the text); with `as`, its output, trimmed, becomes `${name}` for the steps after it |
| `copy <selector> as <name>` | the target's text (its label when it has none) becomes `${name}` for the steps after it; with a regex selector that has a group (`copy text~=/Order #(\d+)/ as order`), the group. Waits up to 5 s for the target. The value is in the run's notes |
| `screenshot [name] [full]` | always passes; saves a downscaled JPEG, or a full-resolution PNG with `full` (store screenshots). Under `matrix` the file goes into the variant's folder |

## Suites

`pitbox suite [folder]` (the MCP tool: `run suite=<folder>`, `.` for the flows folder) runs every flow of a folder
and its subfolders in one call:

- A flow names its tags in a comment near its top: `# tags: smoke, checkout`. `--tags smoke` runs the flows with
  any of those tags, `--exclude slow` leaves out the ones with any of these.
- Files whose name starts with `_` are sub-flows (`run _sign-in`) and the config's `signIn` flow is not run on its
  own either.
- `--devices a,b` splits the flows over those devices: each takes the next flow as soon as it is free, so a slow
  flow does not hold the others back. Without it the flows run one after another on the current device.
- `--junit report.xml` writes a JUnit report (a test case per flow, its failure with the step and error) for CI. The path stays inside the project; screenshot and recorded flow names stay in their folders too.
- The answer is one line of the flows that passed and a line per failure: `✗ checkout on Pixel_8 · 12.3s — line 7
  (press id=pay): nothing matches "id=pay"`. Run the failed one alone for its screen and its suggested fix.
- A flow that passed is not run again while nothing it ran on changed: its text and the sub-flows it runs, its
  parameters, the project's code (git's HEAD and every changed or new file in the working tree, the flows folder and
  `.pitbox` left out), the app build on the device (Android: its version and install time; a simulator: its bundle),
  the device's model and system, and pitbox's version. A suite run again after a fix runs only what failed or what
  the fix touched; the answer lists the skipped ones apart. `--fresh` runs every flow. Outside a git work tree, on a
  physical iPhone and for web and Mac apps nothing is skipped. The passes are kept in `.pitbox/passed-flows.json`.
- A flow that names the files it exercises, `# covers: src/checkout/**, src/api/cart.ts` (globs from the project's
  root, in the flow or in a sub-flow it runs), is run again only when those change: an edit or commit elsewhere, or a
  rebuild of the app with the same version, keeps its pass. The app on the device is taken to be built from the
  working tree. List what the flow's screens are made of, and the shared code they lean on; a flow without the line
  stands for all the code.

## Recording

```sh
pitbox record start
# … press, fill, swipe, key, goto as usual …
pitbox record stop checkout          # saves flows/checkout.flow
```

Recorded steps use `id=`, then unique `text=`, then `label=`; coordinates only when nothing else identifies the
node. Each press is followed by the check that proves it worked: a control that appeared (`expect id=receipt`),
or, when nothing appeared, one that went away (`expect gone text="Enter a code"`) — ids first, never a text with
digits in it (a count or a time differs next run), never the keyboard. So a replayed press that no longer has its
effect fails at once instead of at a later step. Without recording, an action given a ref, plain words or a point
answers with the step that repeats it and that check (`step: press id=sign-in` / `expect id=home`), so a flow can
be written from the actions that just worked.

## Examples

A player that must play, and a scrubber that shows the time while held:

```
goto item id=1
expect playing id=player
press id=player
touch down 200,2200
touch move 1000,2200
expect id=player-time
touch up
expect gone id=player-time
```

Two devices in one flow — an author publishes, a viewer sees it:

```
device author_phone
as author
goto new-post
fill id=title "Draft"
press id=publish
device tv_1080p
as viewer
wait text=Draft 30
```

Starting from a known state instead of building it:

```
state signed-in-with-order
goto item id=7
expect gone id=paywall
```
