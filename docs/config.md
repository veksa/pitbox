# Config

pitbox reads `pitbox.config.ts` (or `.mts`, `.mjs`, `.js`, `.json`) from the current directory or the nearest
parent. Relative paths in it resolve against the config's directory; runtime state (logs, pids, shots, states,
bytecode) goes to `.pitbox/` next to it.

```ts
import {defineConfig} from '@veksa/pitbox';

export default defineConfig({
  app: {android: 'com.example.app'},
  services: {/* … */},
});
```

`pitbox init` writes a first one from the project's files. `defineConfig` only adds type checking. The config is validated on load; an error names the field
(`services.api.health: probe must start with …`). Edits are picked up by a running daemon without a restart.

## app

| Field | Meaning |
|---|---|
| `android` | Android package; the default for `open`, `stop`, `clear`, logs, perf |
| `apple` | Apple bundle id; the default for the same commands on a simulator, and the app the Apple runner reads |
| `scheme` | the app's URL scheme |
| `watch` | `{apple: 'com.example.app.watchkitapp', android: 'com.example.app'}`: the app the same commands take on an Apple Watch simulator or a Wear OS device (a paired watch: `device=watch`); without it, `apple` / `android`. A Wear OS app paired over the Data Layer has the phone's package, so `android` is for a watch app of its own |
| `build` | native builds, `{android: {command, output, inputs?, env?, envStrict?, files?, keep?, timeout?}, ios: {…}}`: `build` (`pitbox build android`, `app action=build platform=android`) makes the build once per fingerprint of its native inputs and keeps it where every checkout and worktree of the app and every session reuse it, then installs it ([Working in parallel](parallel.md#native-builds)). The build is made in the caller's environment: the config is read in it for the build, so `build` (and `app.android` / `app.apple`, `devserver`, `shell`) may depend on a variable the caller sets (`...(process.env.APP_BUILD === 'debug' ? {build: debugBuilds} : {})`), whatever environment the daemon started with. `command` runs in the project root, `output` is the .apk or .app it leaves, `inputs` are globs (default: the platform's folder, `package.json`, lock files, `app.json` / `app.config.*`, `patches/**` when a dev server serves the JS; every file git sees otherwise); a `!glob` entry excludes paths (`['**', '!docs/**']`), and a list of exclusions only keeps the default inputs. `env` — variables whose values are inputs, names or globs on names (`['APP_PROBE', 'APP_PUBLIC_*']`; unset and empty differ): the build runs with the caller's values of them (the shell of `pitbox build`, the MCP server's environment plus `env={…}` of `app action=build`), not the daemon's — a variable a pattern names that the caller has not set is unset in the build. A `!name` or `!glob` entry, wherever it stands, leaves variables out (`['APP_*', '!APP_DEV_PORT', '!APP_FIXTURE_*']`): not in the fingerprint, not taken from the caller. `{name, default}` declares a plain name with the value the build gets when the caller leaves it unset, so unset and the default are one build (`{name: 'APP_ARCH', default: process.arch === 'arm64' ? 'arm64' : 'x86_64'}` — the config is code, a default computed when it loads is fine). `envStrict: true` runs the build with only the declared variables and a toolchain baseline (`PATH`, `HOME`, `USER`, `SHELL`, `TMPDIR`, `LANG` / `LC_*`, `JAVA_HOME`, `ANDROID_HOME` / `ANDROID_SDK_ROOT`, `DEVELOPER_DIR`, package managers' homes, proxies, the Windows system variables), all from the caller, and adds the toolchain roots' values to the fingerprint; without it the build also inherits the daemon's other variables, unfingerprinted ([Working in parallel](parallel.md#native-builds)). `files` — files or folders git does not list whose content is an input: absolute, `~/…`, relative to the root (an ignored file), or `$NAME…` with `NAME` in `env`; a missing file counts as absent (a fingerprint of its own), a `$NAME` set to a path that does not exist is an error. `keep` — which old builds stay: `count` most recently used per variant (default 5), none unused for `days` (default 30), `mb` for all of the app's builds of the platform (no limit by default). `timeout` in seconds (default 1800) |
| `connect` | link that points the app at the dev server, used by `qr` and by `open` without a target. Placeholders: `{devserver}` (URL-encoded `http://host:port`), `{host}`, `{port}`. Default: pitbox's connect link `pitbox.<android>://connect?devserver={host}:{port}`, handled by the connect library in debug builds. With a dev launcher, its own link: `myapp://expo-development-client/?url={devserver}` |

## unity

A Unity app: `{project, build?: {ios?, android?: {method, output, …}}, cli?, editors?}`. Its elements come from pitbox's
Unity package in the app, `build` runs the Editor's command line, then xcodebuild or Gradle ([Unity apps](unity.md)).

## shell

Shell for every project command (services, tools, actors, state hooks): `bash` (default; Git Bash on Windows
when installed), `sh`, `cmd`, or a path to a shell.

## services

A map of stand services. `pitbox up` starts the autostart ones in dependency order; a service whose probe
already answers is adopted (`external`), not started twice. Services outlive the daemon; only `down` stops them
(and the whole stand down stops the daemon as well).

Only this project's server is adopted. When the probe's port is on this machine (`tcp:<port>`, `http://localhost…`)
and the process listening there runs in a folder outside both the service's `cwd` and the project's repository (the
nearest parent with `.git`), the service fails instead — `port 3000 held by pid 4242 node server.js (cwd
/path/to/other-project) from another project` — and nothing that depends on it starts: adopted, it would point the
stand and its devices at another project's server. `down` leaves that process alone. Not judged: a service with no
`start` (one pitbox only watches, so whatever answers is what it asked for), a probe to another host, a listener
that is a container or VM runtime's port forwarder (Docker Desktop, Colima/Lima, OrbStack, Podman, `ssh`), whose
folder says nothing about whose container answers, and Windows, where pitbox cannot read a process's folder.

```ts
services: {
  db: {start: 'docker compose up -d db', stop: 'docker compose stop db', health: 'docker:db'},
  api: {start: 'yarn start', cwd: 'server', env: {PORT: '3000'}, health: 'http://localhost:3000/health', expose: 3000, dependsOn: ['db']},
  media: {health: 'tcp:8080', expose: 8080, autostart: false},
},
```

| Field | Meaning |
|---|---|
| `start` | command that runs the service. A command that exits with 0 after launching something in the background (`docker compose up -d`) is fine: pitbox keeps waiting for the probe. Omit it for a service pitbox only watches. A `start` that runs `docker compose up` (its `-f`/`-p`/`--profile` options and named services included) makes every service of that stack part of the health, whatever `health` probes: the service is up only when each runs and is healthy. Its `up` must return once the containers run (`-d`, `--detach` or `--wait`): one attached to them stops every container it attached to when it ends, those it found running too, so `up` refuses to run it. `start` itself runs only over a stack none of which runs, or one this stand started whole: when any of its containers runs otherwise, `up` brings up only the down services (`docker compose up -d --wait --no-recreate <services>`, never recreating a running container) — the rest of `start` does not run, and `down` stops only those services; when all of them run and the probe still fails, nothing is started and the service fails, saying so. `down` never stops a container of the stack that ran before `up`: it stops what `up` started (all of it with `stop`, part of it with `docker compose stop <services>`), and says which containers it left running. `down <service>` and `restart <service>` refuse a service this stand did not start (or the containers of its stack that ran before `up`), saying so; `--force` (`force=true`) stops it with its `stop` command all the same. What a stand starts is its session's, as device leases count sessions (the same project folder and `PITBOX_SESSION`, or neither set): another session's `up` neither takes nor starts it again, and its `down` leaves it running while that session lives — its MCP server runs, or, from the command line, it called pitbox in the last 30 min — and stops it once that session is gone; `--force` stops it anyway. A record of a start left by an earlier daemon (a stand that never went down) is dropped at the next `up`: what runs then ran before it |
| `stop` | command for `down`, for services started detached. A service that runs in the foreground needs none: `down` and `restart` send SIGTERM to it and all it started, wait up to 10 s for them to finish, and only then kill what is left (on Windows, which has no such signal, at once) |
| `cwd`, `env` | working directory and extra environment |
| `health` | probe: `http(s)://…` (any answer below 500), `tcp:<port>` / `tcp:<host>:<port>`, `docker:<container>` (running, and healthy when it has a health check), `compose:<project>` (every service of that compose project running and healthy — a stopped, unhealthy or, with the project's compose file in `cwd`, never created one is named; a job that finished with exit 0 is fine: one another service awaits with `service_completed_successfully`, or one with no health check, no `always`/`unless-stopped` restart and no published port), `cmd:<command>` (exit 0) |
| `expose` | host port(s) devices must reach; forwarded to every device |
| `dependsOn` | services that start first (and stop after). When a service fails, `up` skips only the services that depend on it; the rest still start |
| `startTimeout` | seconds to wait for the probe (default 120) |
| `autostart` | started by a bare `up` (default true) |
| `description` | a note for people who read the config; pitbox does not show it |

Logs go to `.pitbox/logs/<name>.log` (`pitbox logs <name> -n 40 --grep error`).

## ports

```ts
ports: {block: 4200, allow: [4300]},
```

The project's own block of 100 local ports, `block … block + 99`, for a machine where several projects' stands run
at once. pitbox does not move anything into it; `doctor` (`port-block`) warns about each port the config binds,
forwards or probes outside it: services' `expose` and local health-probe ports, `devserver.port` and
`devserver.internalPort` (their defaults included), `mocks.llm.port`, `mocks.push.port` and `android.reverse`.

| Field | Meaning |
|---|---|
| `block` | the first port of the block |
| `allow` | ports outside the block the stand may use anyway: another project's stand that this one calls as a client (a probe on it, a port forwarded to devices). React DevTools' 8097 is always allowed |

## devserver

The JavaScript dev server, run behind pitbox's proxy. The proxy sits on the device-facing port; the bundler
runs on an internal one.

```ts
devserver: {adapter: 'metro', root: 'mobile', bytecode: true},
```

| Field | Meaning |
|---|---|
| `adapter` | `metro` (React Native with Metro, Expo included), `rspack` (Re.Pack), `command` (anything else). Default `metro` |
| `root` | the app directory the bundler runs in |
| `start` | start command; `{port}` is the internal port. Default `yarn start --port {port}` |
| `port` | port devices talk to (the proxy). Default 8081. Taken by another process (another project's pitbox, a bundler started by hand), `up` reports the dev server failed and does not start the bundler: devices would reach whoever holds the port. "Taken" means anything answers on it over loopback: on macOS and the BSDs a listener on 127.0.0.1 binds beside another process's on `::` or `0.0.0.0` with no error and takes its loopback connections, so pitbox never trusts the bind alone (the push gateway and the LLM mock check the same way). Projects sharing a machine each need their own, and a pair apart: one stand's `port + 1` is its bundler's |
| `internalPort` | port of the bundler itself. Default `port + 1`, or `port + 2` when `port + 1` is 8097, React DevTools' port, which neither `port` nor `internalPort` may be. A bundler this stand did not start that answers there is adopted only when every process listening on the port runs in `root` or elsewhere in the project's repository (one started by hand; the rule services follow); when any of them runs elsewhere — another stand's bundler or proxy — the dev server fails with that pid and folder, and the proxy is not started: its bundle would reach this stand's devices. On Windows, where pitbox cannot name a port's listener, it is adopted as before |
| `host` | where the proxy listens: `127.0.0.1` (default; devices behind adb), `lan` (phones on the network; the LAN address goes into links and Expo's manifest), or an address |
| `env` | extra environment for the bundler |
| `bytecode` | serve the main bundle as Hermes bytecode compiled on the host with the app's own `hermesc`. While bytecode for new code compiles, devices get source, so they are never slower than with the bundler alone. The bytecode is cached by the bundler's output, which every launch asks for, so an edit anywhere the bundler reads — the app's folder, watch folders, linked workspace packages, `node_modules` — reaches the device. Off by default: the compiler must match the Hermes the app was built with |
| `inApp` | splice the in-app script into the dev bundle: freshness, network log and rules, trace headers, in-flight requests. Default on for `metro` and `rspack` |
| `platforms` | platforms whose main bundle is built before a device asks. Default `android` and every platform a device has asked for since |
| `bundlePath` | main bundle path for prewarming when it cannot be discovered from Expo's manifest or a device's request (`{platform}` placeholder) |
| `startTimeout` | seconds to wait for the bundler (default 180) |
| `embed` | `dev embed`: `output` — where each platform's bundle is written, relative to `root` (`{android, ios}`; for `metro` and `rspack` Android defaults to `android/app/src/main/assets/index.android.bundle`), `build` — the command that builds the app around it, `timeout` — seconds for it (default 900). The bundle comes whole from the running bundler, as bytecode when the app's `hermesc` is there; a debug build runs it when no dev server answers. Keep the file out of git |

With `adapter: 'metro'` the bundler also gets Metro's native recursive file watcher on every platform (no
change on disk) and, for Expo, `EXPO_PACKAGER_PROXY_URL` pointing at the proxy. `devserver` is also a service
named `devserver` in `status`, `up`, `down`, `restart`; do not name a service that.

## android

| Field | Meaning |
|---|---|
| `avd` | default emulator for `boot` |
| `audio` | `true` boots emulators with audio on, as `boot --audio` (`device action=boot audio=true`) does; default off (`-no-audio`). A microphone `mic` feeds needs it. An emulator of the session's that runs without audio is not restarted: the boot is refused, and the emulator is given back and booted again |
| `camera` | the emulators' back camera, as `boot --camera` does: `emulated` (the emulator's default), `virtualscene` (a 3D room), `image:<file>` or `video:<file>` (from the project root; copied to a feed file of pitbox's that `camera image\|video` changes while it runs), `webcam0` (the computer's camera, which asks for camera access), `none`. An emulator of the session's booted with another camera is refused, as for `audio` ([media.md](media.md)) |
| `watch` | the Wear OS emulator `device action=pair value=watch` pairs with an Android phone: an AVD name or a serial; without it, a Wear OS emulator the session holds, else the first Wear OS AVD ([wear.md](wear.md)) |
| `slim` | slim emulators, default `true`: a boot disables the image's background apps an app under test does not reach (YouTube, Maps, Gmail, Photos, the Google app, Android System Intelligence, TalkBack…; Play services, the Play Store, Chrome, WebView, the camera, contacts and the dialer stay) — once per AVD, as disabling persists — and a headless emulator renders on the computer's GPU (`-gpu host`) instead of the CPU. `false` (or `boot --stock`, `device action=boot slim=false`) boots stock and enables again exactly what pitbox disabled. `{keep: ['com.google.android.apps.maps'], disable: ['com.example.other']}` tunes the list. `animations: true` keeps the window, transition and animator animations on, which a slim boot otherwise turns off: an app that reads them as reduced motion (React Native's `isReduceMotionEnabled`, Reanimated, Compose, Flutter) runs without its motion when they are off. A boot puts back the scales an earlier slim boot turned off, and doctor's `device-animations` no longer suggests turning them off. The boot's answer says what was done (`slim: 26 background apps off`); doctor's `emulator-slim` finds an emulator that runs them anyway ([Working in parallel](parallel.md#slim-devices)) |
| `templates` | warm AVD templates, default `true`: a copy of an AVD pitbox makes for a session (the AVD asked for is another session's) is a clone of a template of that AVD — booted once until quiet, a snapshot saved, shut down — and starts from the snapshot in seconds instead of a first boot. The first copy of an AVD is made as before, and its template made in the background when the machine has room. The AVDs themselves always boot cold. `devices clean --all` deletes the templates; `false` neither makes nor clones them ([Working in parallel](parallel.md#android-warm-avd-templates)) |
| `reverse` | extra host ports to forward besides the services' `expose` (React DevTools, for example) |
| `forward` | how exposed ports reach devices: `reverse` (adb reverse), `relay` (pitbox's runner listens on the device and pipes to the emulator host alias 10.0.2.2), `auto` (default: adb reverse, switching an emulator to the relay when its forwards stop carrying data; remembered per AVD) |

## apple

| Field | Meaning |
|---|---|
| `simulator` | default simulator for `boot`: a name (`iPhone 17`; the newest runtime wins when names repeat) or a udid |
| `watch` | the watch `device action=pair value=watch` pairs with the phone: a simulator name (`Apple Watch Series 11 (46mm)`) or a udid; without it, any free watch simulator (newest runtime first) |
| `audio` | `true` boots simulators with sound, as `boot --audio` (`device action=boot audio=true`) does; default off: the simulator's volume is 0, so apps play and nothing comes out of the Mac, short system sounds excepted ([Media](media.md#the-sound-of-a-simulator)). `mic` works either way. A simulator of the session's that runs silent is not restarted: the boot is refused, and the simulator is given back and booted again |
| `remote` | a Mac that serves its simulators to this machine: `http://mac.example.test:7700` |
| `token` | the device host's token; better in `PITBOX_REMOTE_TOKEN` than in the config |
| `slim` | slim simulators, default `true` (iPhone and iPad on iOS 18.5+, booted by pitbox from shut down): launchd daemons an app under test does not need are disabled before the boot — Siri and Apple Intelligence, Spotlight, Mail, Screen Time and Family, the Health app, Home, Fitness, News, Weather, lock screen posters, ads and diagnostics. Kept: SpringBoard and the keyboard, notifications and push, widgets and Live Activities, location, privacy prompts, the photo library, accessibility, universal links, keychain, contacts, calendars and reminders, HealthKit, Wallet, StoreKit, Game Center (the UI runner's launch waits on it), the link to a paired watch (identityservicesd, which WatchConnectivity runs over). `false` (or `boot --stock`) puts back exactly what pitbox changed. `{keep: [...], disable: [...]}` takes launchd labels (`com.apple.newsd`) and the group `widgets` (home screen widgets and Live Activities, on by default; off saves about 0.6 GB). The boot reads the state back from launchd and says it (`slim: 51 background services off`) ([Working in parallel](parallel.md#slim-devices)) |
| `team` | the Apple Development team (`ABCDE12345`) that signs the UI runner for a physical iPhone or iPad; without it, the only team with a development certificate in the keychain. A free Personal Team works ([Physical devices](#physical-iphones-and-ipads)) |
| `templates` | warm templates, default `true`: a simulator pitbox creates for a session (the one asked for is another session's) is a clone of a template of its model and runtime — a simulator booted once until it is quiet, then shut down (`pitbox template · iPhone 17 · iOS 27.2` in Xcode's list) — so it skips the busy first boot. The first one created for a model is created as before, and its template is made in the background when the Mac has room. `devices clean --all` deletes the templates; `false` neither makes nor clones them ([Working in parallel](parallel.md#warm-templates)) |
| `locale` | language and region of the simulators pitbox creates (session copies, warm templates), default `en-US`: `fr-FR`, `zh-Hans-CN`; `system` keeps the Mac's. Set before the first boot, with the keyboard's "Slide to Type" introduction marked as shown. A simulator of yours is left as it is (`settings locale=` changes it) |

Simulators share the Mac's network, so exposed ports need no forwarding. The UI runner (XCUITest) drives iOS,
iPadOS, tvOS, watchOS and visionOS simulators; it is built on first use per platform and cached under `~/Library/Caches/pitbox/apple-runner`; a changed runner source
rebuilds it. On iOS and iPadOS 17+ it is launched with simctl (`PITBOX_RUNNER_XCODEBUILD=1` in the daemon's
environment starts it with xcodebuild, as on the other platforms) and outlives a daemon restart
([Working in parallel](parallel.md#the-ui-runners-start)).

### Physical iPhones and iPads

A device paired with the Mac (on its cable, or on the network with "Connect via network" in Xcode › Devices) is
listed by `devices` as `physical` and driven when named — `--device <udid>` or its name; one plugged in to charge
never takes a simulator's place. Apps, the screen, the UI runner, flows and checks work as on a simulator, through
`devicectl`:

- **Signing.** The UI runner is built for the device and signed with the Mac's Apple Development certificate
  (`apple.team`, or the only team with one): its ids get the team's suffix (`dev.pitbox.runner.t<team>`), the
  device is registered with the team, and it is built again when its profile is about to run out (a Personal
  Team's lasts 7 days). A Personal Team signs at most 3 apps on a device at a time and no push.
- **Once, on the device:** Developer Mode on (Settings › Privacy & Security), the developer trusted and the app
  verified (Settings › General › VPN & Device Management), and the device unlocked while it runs tests (Auto-Lock
  › Never). `doctor` checks each of these, and an error names the one that stopped it.
- **Exposed ports** reach the device's own `localhost` through the runner (as `adb reverse` does on Android): an
  app asks `http://localhost:4100` on a simulator and on a device alike, without the Local Network permission.
- **Crashes** come from the device's own reports, copied from it when the app dies during a step.
- **App logs** (`app-logs`) come from the device's system log, read through its syslog relay from the moment the
  app is opened: what it logged before that is not there.
- **App data.** `clear-app` wipes the app's container; `state save` copies it to the Mac. `state restore` installs
  the app again (from where `pitbox install` last installed it) before copying it back: iOS keeps an app's
  UserDefaults cached by its container and ignores a plist copied over them. Reinstalling resets the app's
  permissions.
- **Locale** (`settings locale=fr`) reaches the apps pitbox launches as `-AppleLanguages`/`-AppleLocale` launch
  arguments (relaunch the app); the device's own language is set only in its Settings.
- **Pushes** reach a device only from APNs. `push` hands the payload to the app's `PitboxNotifications` hook,
  which shows it as a local notification carrying the payload as its `userInfo` (or passes a background push to
  the app delegate). The banner, `push tap` and `push respond` work as on a simulator; a Notification Service
  Extension does not run, and an app with no hook gets nothing. Live Activities go through `PitboxLiveActivity`
  as on a simulator.
- **Perf** (`perf`) reads the app's memory footprint and CPU from a one-second Activity Monitor recording
  (`xctrace`), a few seconds per call; frames are not counted.
- **Screen video** (`capture start`) is a few screenshots a second from the UI runner, made into an MP4 without
  sound: devicectl records none of an iPhone's screen ([media.md](media.md)).
- **Not on a device:** boot, wipe, clone or shut down; screen size and density, animations, permissions granted or
  revoked from the Mac; the photo library (`library add`, `library clear`), the network (`network`), volume (`audio`), mic, camera
  and calls. Each says so with what to do instead. Dark mode, text size and Reduce Motion work (`settings`; Reduce Motion through devicectl's `--reduce-motion`); `push clear` works through the
  app's PitboxNotifications hook, as on a simulator.

### A remote Mac

From Windows or Linux, drive a Mac's simulators over a VPN overlay (Tailscale, WireGuard): on the Mac run

```sh
PITBOX_TOKEN=<a secret> pitbox serve-devices --listen <the Mac's VPN address>:7700
```

and on this machine set `apple.remote` and `PITBOX_REMOTE_TOKEN`. Every tool works as with local simulators:
an `.app` is uploaded for `install`, screenshots come back as files here, flows, baselines and recordings stay
here; only device operations and runner commands cross the network. `open` points the app at this machine's
dev server by the address the Mac sees it at, so the dev server must listen beyond loopback
(`devserver.host: '0.0.0.0'`).

## devices

| Field | Meaning |
|---|---|
| `shutdownOnRelease` | shut down the devices this daemon booted when it gives them back (`device release`, `down`, `pitbox daemon stop`; never on a restart); default `true` |
| `deleteCreated` | delete the simulators (`<name> (pitbox N)`) and AVD copies (`<avd>_pitbox_N`) pitbox created for this session when it gives them back (a copy whose emulator is slow to let go is deleted by a later sweep); `false` keeps them for this project's `devices clean` (another project's clean leaves them); default `true` |
| `twin` | when `boot` makes a twin of the device it is asked for: `busy` (default) only when another session holds it or it runs with no lease; `always` also when it is free, so the project never boots, installs on or changes the device itself (a shared base device with someone else's build on it). For one boot: `pitbox boot <name> --twin`, `device action=boot twin=true`, or `PITBOX_TWIN=always` in the caller's environment (`busy` asks for the default); the call wins over the environment, the environment over the config |
| `clearTwin` | clear a simulator twin `boot` takes again — one pitbox created, shut down and held by nobody (left by another session, a lane that ended, or a project that keeps its twins) — before the session gets it: every app on it is taken off with its data container, app group containers and StoreKit test transactions, its privacy grants are reset, its answer to the notification prompt is forgotten (iOS keeps it in SpringBoard's settings through an uninstall, and `simctl privacy` cannot reset it: it is removed while the twin is still shut down, so the next install asks again), and the keychain is reset (an uninstall keeps a sign-in there). pitbox's own runner stays. A shut-down simulator pitbox did not create is then never taken as a twin (it is not pitbox's to clear): a new twin is made instead. The named device is never cleared, nor a twin this session already holds, nor a new one. A twin that cannot be cleared is shut down and given back and the boot fails. Default `false`; for one boot: `pitbox boot <name> --clear-twin`, `device action=boot clearTwin=true`. Android needs none: each Android twin is a new copy of the AVD with no data, never one taken again |

Every device the daemon drives is leased to it; see [Working in parallel](parallel.md).

## web

Web apps, driven in a browser through Playwright as devices named `web:<name>` (`web` alone when there is one).
Every UI tool and flow step works on them as on a phone: the page becomes the same lines with refs (test ids from
`data-testid`, labels from `aria-label`, hints from `placeholder`), `press` clicks, `fill` types into a field the
way a person's typing reaches React, `swipe` scrolls, `key back` goes back in history, `visual` and `media` read
the page. Uncaught page errors and console errors come back with the action that caused them, as crashes do.

```ts
web: {
  admin: {url: 'http://localhost:3200', viewport: '1440x900'},
  shop: {url: 'https://shop.example.test', browser: 'firefox'},
  mobile: {url: 'http://localhost:5173', device: 'iPhone 15'},   // a phone-sized page with touch
},
routes: {order: '/orders/{id}'},   // a route that starts with / opens in the web app
```

| Field | Meaning |
|---|---|
| `url` | where `open` goes; a path given to `open` or a route that starts with `/` is joined to it |
| `viewport` | window as `WxH` in CSS pixels, default `1440x900` |
| `browser` | `chromium` (default), `firefox`, `webkit` |
| `channel` | a browser the machine has instead of Playwright's own: `chrome`, `msedge` |
| `headed` | show the window (default headless) |
| `scale` | device scale factor, default 1 |
| `device` | a Playwright device preset — `iPhone 15`, `Pixel 7`, `iPad Mini` (case and dashes aside): its viewport, scale, user agent, mobile and touch; the fields here override it |
| `mobile` | a mobile browser: the page's meta viewport is honoured (not in Firefox) |
| `touch` | touch input: `press`, `longpress`, `doubletap`, `swipe` and `touch` reach the page as touch events (Chromium; other browsers keep the mouse) |
| `userAgent` | the user agent string |
| `dialogs` | how `alert()`, `confirm()`, `prompt()` and leave-page dialogs are answered: `dismiss` (default) or `accept`; `settings dialogs=accept` (or `"accept <text>"`, what a `prompt()` returns) changes it at run time, and each answered dialog is told in the action's note |

Playwright is loaded only when a web app is driven, from the project: add `playwright-core` (or `playwright`) to
its dev dependencies — pitbox does not bring one — and its browsers with `npx playwright-core install chromium`. `open!` (`relaunch`) closes the tab and opens the
app in a new one, as a phone app is closed and opened again: cookies, local storage and IndexedDB stay (a login
survives), the page's memory and session storage go. `app action=open fresh=true` (`open --fresh`) starts from a
clean profile, and `app action=clear` clears cookies and storage in place. `settings` changes the emulation at run
time — `emulate="Pixel 7"`, `size=390x844`, `density=3`, `touch`, `mobile`, `userAgent`, `dark`, `locale`,
`emulate=reset` for the config's, `size=reset` / `density=reset` for that field alone — in a new browser context that
takes over the cookies and storage (IndexedDB with Playwright 1.51 or later; the answer says when it is lost) and
reloads the page that was open. Files the page downloads, popups and new tabs included, are saved to
`.pitbox/downloads/<app>/`, never over a file already there (`-2`, `-3`; `app action=downloads`). Touch needs
Chromium: `doctor` warns about a web app that asks for touch (or a device preset) in Firefox or WebKit. With no device named, a call goes to
the only web app when no phone, emulator or simulator is online.

## mac

Native apps on this Mac, driven through the Accessibility API as devices named `mac:<name>` (`mac` alone when there
is one). AppKit, SwiftUI and web views (WKWebView, so Tauri and similar shells) all come as the same lines with
refs: ids from the accessibility identifier (`.accessibilityIdentifier`, `setAccessibilityIdentifier`) or, inside a
web view, the element's `id`; labels from the title or `aria-label`.

```ts
mac: {
  main: {app: 'com.example.app', path: './build/MyApp.app'},
},
```

| Field | Meaning |
|---|---|
| `app` | the app's bundle id |
| `path` | the built `.app` that `open` starts; without it the app is opened by its bundle id |
| `window` | the window to read and drive: a title or part of one, `#2` (the second in the app's list), or `front` (default: the window in front); when an action closes it, the window in front is followed from then on and the action's note says so |

pitbox drives the app with the permissions of the app that started it (a terminal, an editor): Accessibility to
read and drive, Screen Recording for screenshots and visual checks. `doctor` names that app and where to turn each
on. With no device named, a call goes to the only Mac app when there is no web app and no phone, emulator or
simulator is online.

## actors

Extra users of the app: instances of a project command that pitbox starts on a free port.

Ports pitbox picks for itself (an actor's, the Apple runner's) come from `PITBOX_PORTS=lo-hi` in the daemon's
environment when it is set (`PITBOX_PORTS=4200-4299`), for machines that keep local servers to agreed ranges;
otherwise the system gives one out. Either way never 8097 (React DevTools) and never a port something answers on;
a range with none left fails and says so.

```ts
actors: {
  peer: {start: 'node tools/peer.mjs {name} {port}', health: 'http://127.0.0.1:{port}/health'},
},
```

| Field | Meaning |
|---|---|
| `start` | command; `{name}` and `{port}` are filled in |
| `cwd`, `env` | as for services |
| `health` | probe with `{port}`; default `tcp:{port}` |
| `call` | where `actor call` sends its JSON body: `{method, path}`, default `POST /` |
| `description` | a note for people who read the config; pitbox does not show it |

## tools

Project commands with parameters. Each becomes the CLI command `pitbox tool <name> key=value…` and the MCP
tool `tool_<name>`.

```ts
tools: {
  sql: {description: 'SQL in the stand database', run: 'docker exec -i db psql -U app -qAt -c {query}', params: {query: 'SQL statement'}},
  todo: {run: 'node scripts/todo.mjs {area} {platforms}', params: {area: 'which area', platforms: {description: 'ios, android or both'}}},
},
```

| Field | Meaning |
|---|---|
| `run` | command with `{param}` placeholders; values are quoted for the shell where they stand: bare, as one argument; inside the command's own quotes (`'{msg}'`, `"{msg}"`), escaped for those quotes, so a value's quotes or `$(…)` stay text. A value is never an option guard: put `--` before it when the program reads options. `{apple_device}` and `{android_device}` are built in (below) |
| `params` | every placeholder except the built-in ones must be listed (checked on load), and those cannot be declared. `name: 'description'` is a required parameter. `name: {description, default}` is an optional one: left out, `{name}` becomes the default (quoted), or nothing at all — not even an empty argument — when there is no default. `pitbox tools` marks optional ones with `?` |
| `description` | shown to agents |
| `cwd`, `env`, `timeout` | working directory, environment, seconds (default 120) |

A tool that drives a simulator or emulator itself (`simctl`, `adb`, a Gradle install task) names the device of the
session that calls it with a built-in placeholder, never `booted` or a bare `adb`, which act on whichever device the
system picks — with several sessions up, often another session's:

```ts
tools: {
  fresh: {run: 'xcrun simctl uninstall {apple_device} com.example.app && xcrun simctl install {apple_device} {app}', params: {app: '.app path'}},
  wipe: {run: 'adb -s {android_device} shell pm clear com.example.app'},
},
```

| Placeholder | Filled with |
|---|---|
| `{apple_device}` | the udid of the booted simulator on this Mac that this session holds |
| `{android_device}` | the serial of the online emulator or phone that this session holds |

"Holds" is the lease of [parallel.md](parallel.md): a device the session booted or drove through pitbox, or took
with `pitbox lease acquire` in the project. When the session holds no such device, or several on that platform, the
tool does not run and the answer says why (`device action=boot` gives it one); pitbox never falls back to another
device. A device named for the call (`--device`, or the device a flow runs on for its `tool` steps) fills its
platform's placeholder instead, so a session holding several still runs the tool on the one it named. A caller cannot
pass the placeholders as parameters. `doctor` (`tool-device`) warns about a tool that still reaches a device
by `booted`, an `adb` without `-s` or a Gradle install task without `ANDROID_SERIAL`.

## media

| Field | Meaning |
|---|---|
| `transcribe` | a command that prints what a WAV says, `{file}` replaced by its path (16 kHz mono): `capture stop transcribe` and `expect said "…"` use it. pitbox brings no speech recognizer ([media.md](media.md)) |
| `loopback` | the Mac's loopback audio device that carries `mic` sounds into an iOS simulator, default `BlackHole 2ch` ([media.md](media.md#ios-microphone)) |

## mocks

```ts
mocks: {llm: {port: 4010, fixtures: 'fixtures/llm'}},
```

An OpenAI-compatible stand-in (`/v1/chat/completions`, `/v1/models`, streaming or not) started by `up`.
`fixtures` is a JSON file or a directory of them: `[{"match": "regex", "reply": "text"}]`, matched against
the last user message; no match answers `mock reply to: …`.
It listens on 127.0.0.1; a backend in a container reaches the host's address, so set `host: '0.0.0.0'` there.
Requests from a browser (with an `Origin`) are refused.

```ts
mocks: {push: {port: 4980}},   // port default 4980; host default 127.0.0.1
```

The push gateway: a stand-in for APNs and FCM that the project's server sends to in its local environment
(`/3/device/<token>`, `/v1/projects/<id>/messages:send`, `/fcm/send`, `/push`), started by `up` and delivered to
the running simulator or emulator. See [push.md](push.md#the-push-gateway).

## states

```ts
states: {
  // The app's schemas in a Postgres container (or `url: 'postgres://…'` for the machine's own tools).
  postgres: {container: 'db', user: 'app', database: 'app', schemas: ['app'], extensions: ['vector']},
  redis: {container: 'cache'},  // optional: emptied after every restore
  migrate: 'yarn db-migrate',   // optional: run after every backend restore
},
```

The backend side of `state save <name>` / `state restore <name>`. `postgres` dumps only the schemas named (and the
extensions, `-e`) to a file under `.pitbox/states`; on restore the archive is read first (a damaged one fails before
anything is dropped), then those schemas are dropped whole — tables made since the save go too — and made again from
the dump in one transaction that stops at the first error, so a failed restore leaves the database as it was. The
tools run as processes of their own with their input and output piped by pitbox, no shell redirection: the same on
macOS, Linux and Windows. `redis` is emptied (`FLUSHALL`) after the restore: keys built from row ids (locks, limits)
would speak of rows that are gone.

`save` and `restore` are the project's own commands for anything else (other stores, files), run after the built-in
ones, `{name}` and `{file}` filled in; alone, they are the whole backend side (`save: 'docker exec db pg_dump … >
{file}'`). A state saved by such a command can be restored by `postgres` when its file is a custom-format dump.

The device side is an emulator snapshot taken by
pitbox; on an Android phone, which has no snapshots, a tar of the app's data folder (caches left out) read and
written through `run-as`, so a debug build; on an Apple simulator or device, a copy of the app's container. On
restore the backend comes first, then the device side; the app's data comes back with the app stopped. On a web app
(`web:<name>` named, or set with `device` in a flow before `state`) the side is the browser's cookies and storage
(`states/web/<name>/`); a state saved without it empties them on restore, since the backend's ids start over and
storage keyed by them would speak of other rows. The open page reloads in a new context.

A dump holds the schema of the day it was saved, so restoring it takes back every migration added since. `migrate`,
when set, runs right after each backend restore (before the device side) and brings the schema back to the code's
head; a failing one fails the restore.

## matrix

```ts
matrix: {devices: ['Pixel_8', 'Pixel_Fold'], fontScale: [1, 1.3], dark: [false, true], locale: ['en-US', 'fr-FR']},
```

Variants for `pitbox matrix <flow>` (MCP: `run` with `matrix: true`): every combination runs the flow once.
Screenshots go to `.pitbox/shots/<variant>/`, visual baselines are kept per variant, and the settings are put
back afterwards. `locale` is the app's own locale on Android (13+, per-app locales) and the system language on a
simulator, which keeps the last variant's.

## Paths and lookups

| Field | Meaning |
|---|---|
| `flows` | directory of `.flow` files. Default `flows` |
| `visual` | directory of visual baselines. Default `visual` |
| `routes` | deep link templates for `goto`: `{item: 'myapp://item/{id}'}`; parameters the template does not name go in the query |
| `signIn` | flow name for `as <user>`; it gets `${user}` |
| `docs` | named documents for `docs`: `{check: 'CHECK.md', knowledge: 'docs/KNOWLEDGE.md'}` |
| `doctor` | module whose default export is an array of extra doctor rules: `{id, title, check(ctx) → findings}` |
