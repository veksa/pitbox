# Install

## Requirements

- Node.js 22.18 or newer.
- For Android: the Android SDK (`adb`, the emulator). The Android runner ships prebuilt in the package.
- For Apple simulators: a Mac with Xcode. The XCUITest runner is built from its sources on first use.
- For web apps: `playwright-core` in the project (`yarn add -D playwright-core`) and a browser
  (`npx playwright-core install chromium`).

## The package

```sh
yarn add -D @veksa/pitbox     # or npm i -D @veksa/pitbox, pnpm add -D @veksa/pitbox
```

It carries the CLI (`pitbox`), the MCP server, the runners and the connect libraries for React Native.

## As an MCP server

`.mcp.json` in the project:

```json
{"mcpServers": {"pitbox": {"command": "npx", "args": ["pitbox", "mcp"]}}}
```

The server talks over stdio and starts the project's daemon on first use. After an upgrade of the package, the
first command replaces a daemon of the old version; services keep running, the devices stay up and go to the new
daemon, and the dev server, actors and the LLM mock come back with `up`. Only an older daemon is replaced, and only
an idle one (no call for 5 min): while another session works with it — two agents on one project with different
pitbox versions — or when it is newer, it is kept as it is and the agent hears so once with its next answer;
`pitbox daemon restart` replaces it at once. How an agent should use it:
[agents.md](agents.md).

`["pitbox", "mcp", "--slim"]` lists each tool with one line of what it does and its parameters by name and type
only: about 15 KB of schema in every session instead of 27 KB. The agent reads a tool's full text, with what each
parameter takes, when it needs it: `docs tool=<name>`.

The daemon runs until the stand goes down. `pitbox down` (`stand action=down`) with no services named stops the
services, gives the devices back and then stops the project's daemon too, with every browser it started for the
web apps; the command returns once the daemon is gone, and the next command starts a new one. It stays while
another session's call is still running in it (the answer says so), or with `--keep-daemon` (`keep=true`).
`pitbox daemon stop` (`stand action=stop`) stops it at any time — devices given back, browsers closed — and
`pitbox daemon status` says whether one runs. Only this project's daemon is touched, found by its config, never
another project's. A browser left running by a daemon that died without stopping (killed outright) is closed by the
project's next daemon as it starts: each daemon records the browsers it launches in `.pitbox/browsers.json`.

## A first config

`pitbox init` in the project writes a first `pitbox.config.ts` from what it finds (the app, its id and
scheme, the bundler, an Xcode project, an emulator), lets the Android debug build use plain HTTP when nothing
does yet, and adds `.pitbox/` to `.gitignore`. `--dry-run` only says what it would do. Every field:
[config.md](config.md).

## Connect libraries

Small debug-only libraries that point an app at pitbox's dev server and named hosts from a
`pitbox.<bundle id>://connect` link. Simulators and emulators opened by pitbox need none of them; they matter on
physical devices and in native apps that read named hosts. The Android library also carries the receiver that
`push` delivers through (an Android app needs it for [push notifications](push.md); iOS needs nothing) and the
Wear OS Data Layer stand-in two paired emulators talk through ([wear.md](wear.md)).

The link is public: any web page or app on the phone can open it. So on Android a link from outside (a scanned QR
code) asks before it connects, naming the hosts; pitbox itself opens it through an alias only adb may start, which
connects at once. On iOS no library can ask, so a link saves only hosts on this machine or its network: loopback,
private and VPN (100.64/10) addresses, names without a dot and names under `.local`, `.test`, `.internal`, `.lan`,
`.localhost` or `.home.arpa`.

**React Native** — comes with the npm package. Android is autolinked; everything the library does lives in its
debug variant, and its release variant carries only the empty package class autolinking needs (no components, no
code), so a release build ships none of it. iOS is not autolinked: add the pod to the app's `Podfile`, for the
Debug configuration only:

```ruby
pod 'PitboxConnect', :path => '../node_modules/@veksa/pitbox', :configurations => ['Debug']
```

In the two snippets below `<version>` is the version of `@veksa/pitbox` in the project's `package.json`: the connect
libraries are released from the same tag.

**Swift** (SwiftPM, product `PitboxConnect`):

```swift
.package(url: "https://github.com/veksa/pitbox.git", from: "<version>")
```

```swift
PitboxConnect.url("api")          // http://host:port of a named host, or nil
PitboxConnect.handle(url)         // in the app's URL handler, for the connect link
```

**Android** (through JitPack; the artifact is meant for debug builds):

```kotlin
repositories { maven("https://jitpack.io") }
dependencies { debugImplementation("com.github.veksa:pitbox:<version>") }
```
