// pitbox CLI. Every command is a call to the project's daemon (started on demand), printed in the same compact
// form the MCP server returns.

import fs from 'node:fs';
import path from 'node:path';
import {connect} from './daemon/client.ts';
import {formatResult} from './format.ts';
import {twinFromEnv} from './lease/devices.ts';

const HELP = `pitbox — run, drive and debug apps from one tool

setup
  init [--dry-run] [--force]    a first pitbox.config.ts from the project's files; lets Android debug builds use plain HTTP
  serve-devices [--listen host:port]  serve this Mac's simulators to a pitbox on another machine (apple.remote there)

stand                           (also as the MCP tool names it: stand up, stand action=up services=a,b)
  up [service…]                 start the stand (all autostart services, the LLM mock) or the named services
  down [service…] [--keep-daemon] [--force]   stop what pitbox started; the whole stand down also gives the devices back
                                and stops the project's daemon with the browsers it started (--keep-daemon keeps it);
                                --force stops a named service this stand did not start
  restart <service…> [--force]  stop and start again, with the running services that depend on them
  status                        services, actors, mock, devices, forwarded ports
  logs <service|actor> [-n 40] [--grep re]
  llm [log [-n 10]] | llm reply <text> [--match re] [--once] | llm fail [status] [--text t] | llm delay <ms> | llm clear | llm reload   the LLM mock
  trace [id] [-n 20]            what the services and actors logged for an action (its trace id; the last action by default)
  tools                         project tools from the config
  tool <name> [param=value…]    run a project tool
  actors | actor start <type> <name> [--port n] | actor stop <name> | actor call <name> '<json>'

android
  devices [clean [--all]]       online devices with who holds each, idle AVDs and simulators · clean deletes the shut-down simulators and AVDs pitbox created for this project's sessions (--all: also those an older pitbox recorded without a project)
  boot [<avd or simulator name>] [--wipe] [--headless] [--audio] [--camera c] [--stock] [--twin] [--clear-twin]   leased to this session; a device another session holds is not touched: a free one of the same model, or a new instance, is booted instead · --twin: a twin (<name> (pitbox N), <avd>_pitbox_N) even when the device is free, never the device itself (also PITBOX_TWIN=always, devices.twin: 'always') · --clear-twin: a twin pitbox created and takes again (shut down, held by nobody) is cleared first: its apps off with their data and notification answers, the keychain reset (iOS; also devices.clearTwin) · --audio: with sound (default: silent; an emulator's mic needs it, also android.audio, apple.audio) · --camera emulated|virtualscene|none|webcam0|image:<file>|video:<file>: its back camera · --stock: no slimming (what pitbox disabled comes back; default slim: android.slim, apple.slim)
  shutdown [--device d] [--force]   only a device this session holds; --force shuts down another's and names its holder
  device lease [--device d] [--purpose text] · device release [--device d] [--keep]   hold a device for this session · give it back (one pitbox booted shuts down unless --keep)
  install <apk|app> [--replace] --replace uninstalls an app signed with another key first
  build [android|ios] [--no-install] [--replace]   the app's native build (app.build) for its current native inputs: from the cache every checkout and session shares, or built now (one build per fingerprint, one native build at a time on the machine); then installed on the session's device · made in this shell's environment: the config is read in it (a build it chooses from a variable) and its declared env variables take their values from it, never from the daemon's
  open [package|url] [--relaunch] [--fresh]   web: --relaunch keeps cookies and storage, --fresh starts from a clean profile
  stop-app | clear-app | uninstall [--pkg p]
  apps [filter]
  app-logs [-n 50] [--grep re] [--level E] [--all]
  settings fontScale=1.3 dark=true reduceMotion=true animations=false size=1080x2400 density=420 locale=fr-FR grant=<perm> revoke=<perm> reset=<perm>
  settings emulate="iPhone 15"|reset size=390x844 density=3 touch=true mobile=true userAgent=… dark=true reduceMotion=true locale=fr-FR dialogs=accept|dismiss   a web app (login kept)
  downloads [name-regex] [-n 10] [--wait s]   a web app's downloaded files; --wait waits for a new one
  network full|lte|umts|edge|gsm|offline|online
  screenshot [file]
  reverse                       forward every exposed port to every device now
  pair [wait | <ip:port> <code>] [--timeout s]   a phone on Wi-Fi: a QR for Wireless debugging (then pair wait), or its pairing code
  info
  perf [reset] [trace|--trace]  since reset: frames, memory, the JS thread, React commits, the JS heap; trace adds the platform's trace (Android)

ui (through the on-device runner; every action waits for the UI to settle and prints what changed)
  snapshot [--system] [--bounds] [--since <hash>] [--grep w] [--in sel] [--interactive]  the screen as short lines with refs (@e12);
                                since a screen: unchanged or its changes; grep/in/interactive: only those lines
  press|longpress|doubletap <@ref | id=… | text=… | label=… | words | x,y>
  fill <selector> <text> · type <text> · key back|home|up|down|left|right|center|enter|…|<keycode> …
  swipe up|down|left|right|x1,y1,x2,y2 [ms] [--hold ms] · scroll down until <selector>   --hold: the finger stays down at the end, the screen is taken meanwhile
  mouse right|hover <selector> · mouse wheel up|down [steps] [selector]    tablets, desktops, headsets
  rotary up|down [steps]        a watch crown or bezel
  touchpad forward|back|up|down|tap    the temple touchpad of AI glasses (moves focus)
  posture closed|half|open|rear|reset    fold a foldable · rotate 0|90|180|270|auto
  window freeform [x,y,w,h] | fullscreen | resize x,y,w,h    the app as a desktop-style window (relaunches it)
  wear tile add|show|remove <component> | face <package|component> | ambient on|off | home    watches
  widget add <name> [--app <label>] [--size 4x2|small|medium|large|extra large] | widget remove <name> | widget list [app]    home-screen widgets (Android 10+: Launcher3 / Pixel Launcher; iOS simulators: SpringBoard)
  car day|night|auto | drive [m/s] | park | rotary cw|ccw [n]    cars (driving blocks apps not made for it)
  xr look yaw[,pitch[,roll]] | move dx,dy,dz | spin yaw,pitch,roll[,ms] | drift dx,dy,dz[,ms] | recenter | env day|night | passthrough 0…1 | options | panel minimize|close|menu|info|spatial-audio|tidy|close-app    XR headsets
  touch down <target> · touch move <target> · touch up   a finger held between calls (inspect mid-drag)
  wait [gone] <selector> [--timeout s] · wait <n>s (a plain pause) · focus · shot [name] [--scale 0.4] [--marks]
  focusmap [--max 150]           walk the screen with the D-pad: unreachable nodes, focus traps, moves that do not reverse
  visual <name> [--of <selector>] [--update] [--mask <selector>]   compare the screen (or one node) with a baseline
  media [selector] [--count n] [--interval ms]   is it playing? motion and brightness of a region, compared on the device

media (emulators and simulators boot silent, --audio for sound; iOS simulators: screen capture, the photo library, permissions)
  mic <file|tone [hz] [2s] [-12dB]|noise [white|pink|brown] [2s] [-30dB]|silence [2s]> [+ …] [noise=pink|<file> snr=10] [gain=-6dB] [repeat=n gap=1s] [wait=10s] [bg] [force]
                                into an emulator's microphone, or a simulator's through the Mac's loopback input (BlackHole), in real time once an app records (any audio file through ffmpeg) · mic wait · mic stop · mic status
  capture start [screen|audio] [fps=30] [size=720x1280] [touches] [name=…] · capture stop [transcribe] · capture status
                                the screen (with the device's sound on an emulator) or the sound alone, to a file
  capture frames [file] [every=1s|count=6] [width=540] · capture check [file] sound|silence [min=1s max= level=-30 freq=880] | said "words"
  camera status | image <file> | video <file> | scene wall|table <image>   an emulator's camera (boot --camera image:<file> first)
  library add <file…>           photos and videos into the gallery (MediaStore on Android, simctl addmedia on iOS)
  library clear                 empty the gallery: all its photos, videos and sound (Android) or the photo library (iOS simulator)
  call incoming [number] | end | busy | hold | accept | list   a phone call on an emulator (audio focus is lost while it rings)
  audio volume [music|ring|alarm|notification|call|system] <n|max|mute|unmute> | ringer normal|silent|vibrate | status
  settings grant=mic|camera|photos|notifications|location revoke=… reset=…   short names for the permissions behind them

push (no credentials: simctl push on simulators, the app's own FCM service on Android through the connect library)
  push title=… body=… [data='{"k":"v"}'] [badge= sound= category= threadId= collapseId= channel= image= tag= priority=high|normal silent=true]
  push file=payload.json | push apns='{"aps":{…}}' | push fcm='{"notification":{…},"data":{…}}'   raw payloads, converted for the other platform
       [delay=s] [repeat=n] [grant=true] [--app <package|bundle id>]   one-line verdict: posted / banner shown / handled in front
  push tap [title] [--expect app|away|any] · push respond <action|open|dismiss> [title=…] [text=…] · push clear · push grant · push status · push log [-n 10] [--wait ms] · push bind <token>
  push activity start|update|end type=… attributes='{…}' state='{…}' [stale= dismissal= relevance= alert= id= token=] · push activities   iOS Live Activities through the app's debug hook

flows
  run <flow> [param=value…] [--from line] | run --steps "press id=a"   run a flow in the daemon, get one verdict
  matrix <flow> [param=value…] | matrix --steps "…"   run a flow over the config's variants (devices, font scale, dark, locale)
  suite [folder] [--tags a,b] [--exclude c] [--devices d1,d2] [--junit report.xml] [--fresh] [param=value…]   every flow of a folder, split over devices
  goto <route> [param=value…] · as <user>
  record start | record stop [name]
  state save|restore|rm <name> · state list   device snapshot + backend dump, back in seconds

devserver
  dev [status|prewarm|reload|restart|embed]   the bundler behind pitbox's proxy; embed writes the bundle into the app and builds it
  fresh                         does the app run the newest code? (reported from inside the app)
  qr [--lan]                    QR with the link that points the app at this dev server
  app-tree                      the React tree from inside the app (testIDs, labels, text): reaches what accessibility does not
  app-log [-n 30]               the app's recent network requests and socket events
  app-errors [-n 5]             the app's recent JS errors, stacks mapped to source files
  app-console [-n 30] [--level warn|error] [--grep re]   the app's console, warnings with their source line
  js eval <expr…> [--timeout s] evaluate in the app's JS runtime (statements and promises fine)
  js log <file:line> [expr…]    a logpoint: the values each time the line runs, without stopping the app
  js hits [id] [-n 20] · js clear [id]
  net fail|mock|delay|freeze <match> [--kind http|ws] [--status 503] [--body '{…}'] [--ms 3000]
  net offline | net clear | net            with --device: the app on that device alone

support
  doctor [--fix] [--only rule,…]
  docs [name [toc|section|grep|lines] [query] [--context n] [--from a --to b] [--depth n]]
  daemon status|stop|restart
  mcp [--slim]                  MCP server on stdio (--slim: one line per tool)

leases (no daemon: for scripts and skills that drive a device with simctl or adb)
  lease acquire <device> --as "<label>" [--ttl 30m] [--purpose text] [--pid n] [--wait 5m]   take a device or renew; exits 1 naming the holder when someone else has it
  lease release <device> --as "<label>" [--force] · lease list

global: --config <file>  --device <serial|avd>  --json  --help
  a flag the command does not take is refused (did you mean …?); a word that starts with -- goes after a lone --: type -- --verbose`;

/** Flags that take a list: given again, they add to it. */
const LIST_FLAGS = new Set(['mask', 'tags', 'exclude', 'devices', 'only']);

/** Flags that take no value: the word after one stays a positional. */
const BOOLEAN_FLAGS = new Set(['wipe', 'headless', 'audio', 'slim', 'stock', 'twin', 'clear-twin', 'no-install', 'replace', 'relaunch', 'fresh', 'all', 'fix', 'json', 'lan', 'system', 'bounds', 'update', 'marks', 'force', 'dry-run', 'keep', 'keep-daemon', 'interactive', 'once', 'trace', 'help']);

/** Flags every command takes. */
const GLOBAL_FLAGS = ['config', 'device', 'json', 'help'];

/**
 * The flags each command reads (besides the global ones); `lines` is `-n`. A flag a command does not read is refused,
 * never dropped: `visual home --maks x` would otherwise compare the region it meant to blank.
 */
const COMMAND_FLAGS: Record<string, string[]> = {
  '': [],
  help: [],
  init: ['dry-run', 'force'],
  'serve-devices': ['listen'],
  mcp: ['slim'],
  daemon: [],
  lease: ['as', 'ttl', 'purpose', 'pid', 'wait', 'force'],
  stand: ['keep', 'keep-daemon', 'force', 'lines', 'grep'],
  up: [],
  down: ['keep-daemon', 'force'],
  restart: ['force'],
  status: [],
  logs: ['lines', 'grep'],
  llm: ['match', 'once', 'text', 'lines'],
  trace: ['lines'],
  tools: [],
  tool: [],
  actors: [],
  actor: ['port'],
  devices: ['all'],
  boot: ['wipe', 'headless', 'audio', 'camera', 'stock', 'slim', 'twin', 'clear-twin'],
  shutdown: ['force', 'pkg'],
  device: ['purpose', 'keep', 'force', 'watch'],
  install: ['replace', 'pkg'],
  build: ['no-install', 'replace', 'pkg'],
  open: ['relaunch', 'fresh', 'pkg'],
  'stop-app': ['pkg'],
  'clear-app': ['pkg'],
  uninstall: ['pkg'],
  apps: [],
  'app-logs': ['lines', 'grep', 'level', 'all', 'pkg'],
  settings: ['pkg'],
  downloads: ['lines', 'wait'],
  network: [],
  screenshot: [],
  reverse: [],
  pair: ['timeout'],
  info: [],
  perf: ['trace', 'pkg'],
  snapshot: ['system', 'bounds', 'since', 'grep', 'in', 'interactive'],
  press: [],
  longpress: [],
  doubletap: [],
  fill: [],
  type: [],
  key: [],
  swipe: ['hold'],
  scroll: [],
  mouse: [],
  rotary: [],
  touchpad: [],
  posture: [],
  rotate: [],
  window: ['pkg'],
  wear: [],
  widget: ['app', 'size'],
  car: [],
  xr: [],
  touch: [],
  wait: ['timeout'],
  focus: [],
  shot: ['scale', 'marks'],
  focusmap: ['max'],
  visual: ['of', 'update', 'mask'],
  media: ['count', 'interval'],
  mic: [],
  capture: [],
  camera: [],
  library: [],
  call: [],
  audio: [],
  push: ['app', 'pkg', 'expect', 'lines', 'wait'],
  run: ['steps', 'from'],
  matrix: ['steps'],
  suite: ['tags', 'exclude', 'devices', 'junit', 'fresh'],
  goto: [],
  as: [],
  record: [],
  state: [],
  dev: [],
  fresh: [],
  qr: ['lan'],
  'app-tree': ['lines'],
  'app-log': ['lines'],
  'app-errors': ['lines'],
  'app-console': ['lines', 'level', 'grep'],
  js: ['timeout', 'lines'],
  net: ['kind', 'status', 'body', 'ms'],
  doctor: ['fix', 'only'],
  docs: ['context', 'from', 'to', 'depth'],
};

/** `device boot|list|clean|shutdown|info …`, the MCP tool's actions, are those commands. */
const DEVICE_ALIASES: Record<string, string[]> = {boot: ['boot'], list: ['devices'], clean: ['devices', 'clean'], shutdown: ['shutdown'], info: ['info']};

type Args = {positional: string[]; flags: Record<string, string | boolean | string[]>};

export const parseArgs = (argv: string[]): Args => {
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  // A list flag given again adds to it (`--mask a --mask b`), each value whole: a selector may hold spaces.
  const set = (k: string, v: string) => {
    const was = flags[k];
    if (!LIST_FLAGS.has(k)) flags[k] = v;
    else flags[k] = [...(Array.isArray(was) ? was : []), v];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      // Everything after `--` is a positional, even a word that starts with `--` (`type -- --verbose`).
      positional.push(...argv.slice(i + 1));
      break;
    } else if (a === '-n') {
      flags.lines = argv[++i] ?? '';
    } else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) set(k, v);
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') && !BOOLEAN_FLAGS.has(k)) set(k, argv[++i]!);
      else flags[k] = true;
    } else {
      positional.push(a);
    }
  }
  return {positional, flags};
};

/** Edit distance with a swap of two neighbours as one edit (`devcie` is one edit from `device`). */
const distance = (a: string, b: string): number => {
  const d = Array.from({length: a.length + 1}, (_, i) => Array.from({length: b.length + 1}, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
};

/** The known flag an unknown one most likely meant: close in spelling, or one starts with the other; none if nothing is. */
const closestFlag = (flag: string, known: string[]): string | undefined => {
  const near = known
    .map(k => ({k, d: k.startsWith(flag) || (k.length >= 3 && flag.startsWith(k)) ? Math.min(1, distance(flag, k)) : distance(flag, k)}))
    .sort((x, y) => x.d - y.d)[0];
  const limit = flag.length <= 3 ? 1 : flag.length <= 6 ? 2 : 3;
  return near && near.d <= limit ? near.k : undefined;
};

const shown = (flag: string) => (flag === 'lines' ? '-n' : `--${flag}`);

/**
 * Refuses a flag the command does not read, naming the command, the flag and the flag it most likely meant; an
 * unknown command is left to the command's own error.
 */
export const checkFlags = ({positional, flags}: Args): void => {
  const [cmd = '', sub = ''] = positional;
  const alias = cmd === 'device' ? DEVICE_ALIASES[sub] : undefined;
  const name = alias ? alias[0]! : cmd;
  const own = COMMAND_FLAGS[name];
  if (!own) return;
  const known = [...own, ...GLOBAL_FLAGS];
  const unknown = Object.keys(flags).filter(f => !known.includes(f));
  if (!unknown.length) return;
  const label = alias ? `device ${sub}` : cmd || '(no command)';
  const lines = unknown.map(f => {
    const meant = closestFlag(f, known);
    return `pitbox ${label}: unknown flag ${shown(f)}${meant ? ` — did you mean ${shown(meant)}?` : ''}`;
  });
  const takes = own.length ? `${label} takes ${own.map(shown).join(', ')}` : `${label} takes no flags of its own`;
  throw new Error(`${lines.join('\n')}\n${takes}; every command: ${GLOBAL_FLAGS.map(shown).join(', ')} (a word that starts with -- goes after a lone --)`);
};

const kv = (items: string[]) => Object.fromEntries(items.map(s => {
  const i = s.indexOf('=');
  if (i < 0) throw new Error(`expected key=value, got "${s}"`);
  return [s.slice(0, i), s.slice(i + 1)];
}));

/** `--twin`, else the caller's PITBOX_TWIN: a boot's `twin` param; nothing when neither says (the config decides). */
const twinParam = (flags: Record<string, unknown>): {twin?: boolean} => {
  const twin = flags.twin ? true : twinFromEnv();
  return twin === undefined ? {} : {twin};
};

/** Maps a command line to a daemon method and its params. */
export const toCall = ({positional, flags}: Args): {method: string; params: Record<string, unknown>} => {
  const [cmd, ...rest] = positional;
  const device = flags.device as string | undefined;
  const pkg = flags.pkg as string | undefined;
  const common = {device, pkg};
  switch (cmd) {
    case 'stand': {
      // The MCP tool's form (`stand up`, `stand action=up services=api,db`), so a skill's call can be pasted.
      const named = rest.filter(r => /^\w+=/.test(r));
      const given: Record<string, string> = kv(named);
      const bare = rest.filter(r => !/^\w+=/.test(r));
      const action = given.action ?? bare.shift();
      const list = (v?: string) => (v ? v.split(',').map(x => x.trim()).filter(Boolean) : []);
      const keep = given.keep === 'true' || !!flags.keep;
      const force = given.force === 'true' || !!flags.force ? {force: true} : {};
      if (action === 'up') return {method: action, params: {services: [...list(given.services), ...bare]}};
      if (action === 'restart') return {method: action, params: {services: [...list(given.services), ...bare], ...force}};
      if (action === 'down') return {method: 'down', params: {services: [...list(given.services), ...bare], ...(keep || flags['keep-daemon'] ? {keepDaemon: true} : {}), ...force}};
      if (action === 'logs') return {method: 'logs', params: {name: given.name ?? bare[0], lines: given.lines ?? flags.lines, grep: given.grep ?? flags.grep}};
      throw new Error('stand up|down|restart|logs|stop [<services…>] (also stand action=up services=a,b)');
    }
    case 'down':
      return {method: cmd, params: {services: rest, ...(flags['keep-daemon'] ? {keepDaemon: true} : {}), ...(flags.force ? {force: true} : {})}};
    case 'restart':
      return {method: cmd, params: {services: rest, ...(flags.force ? {force: true} : {})}};
    case 'up':
      return {method: cmd, params: {services: rest}};
    case 'status':
      return {method: 'status', params: {}};
    case 'logs':
      return {method: 'logs', params: {name: rest[0], lines: flags.lines, grep: flags.grep}};
    case 'tools':
      return {method: 'tools', params: {}};
    case 'tool':
      return {method: 'tool', params: {name: rest[0], params: kv(rest.slice(1)), device}};
    case 'actors':
      return {method: 'actors', params: {}};
    case 'actor': {
      const [sub, a, b] = rest;
      if (sub === 'start') return {method: 'actorStart', params: {type: a, name: b, port: flags.port}};
      if (sub === 'stop') return {method: 'actorStop', params: {name: a}};
      if (sub === 'call') return {method: 'actorCall', params: {name: a, body: b ? JSON.parse(b) : {}}};
      throw new Error('actor start|stop|call');
    }
    case 'devices':
      return rest[0] === 'clean' ? {method: 'cleanDevices', params: {all: flags.all}} : {method: 'devices', params: {}};
    case 'boot':
      return {method: 'boot', params: {avd: rest[0], wipe: flags.wipe, headless: flags.headless, audio: flags.audio, camera: flags.camera, ...(flags.stock ? {slim: false} : flags.slim ? {slim: true} : {}), ...twinParam(flags), ...(flags['clear-twin'] ? {clearTwin: true} : {})}};
    case 'shutdown':
      return {method: 'shutdown', params: {...common, force: flags.force}};
    case 'device': {
      // The MCP tool's actions work here too (`device boot <avd>`, `device list`), so a hint that names one can be pasted.
      const alias = DEVICE_ALIASES[rest[0] ?? ''];
      if (alias) return toCall({positional: [...alias, ...rest.slice(1)], flags});
      if (rest[0] === 'lease') return {method: 'lease', params: {device: device ?? rest[1], purpose: flags.purpose}};
      if (rest[0] === 'release') return {method: 'release', params: {device: device ?? rest[1], keep: flags.keep, force: flags.force}};
      if (rest[0] === 'pair' && rest[1] === 'watch') return {method: 'pair', params: {value: 'watch', device, watch: flags.watch ?? (rest.slice(2).join(' ') || undefined)}};
      if (rest[0] === 'unpair') return {method: 'unpair', params: {value: rest[1] ?? 'watch', device}};
      throw new Error('device boot|list|clean|shutdown|info … | device lease [--device d] [--purpose text] | device release [--device d] [--keep] | device pair watch [<watch name|avd>] [--device phone] | device unpair watch');
    }
    case 'build':
      // The build is made in this shell's environment: the config is read in it and its declared variables take their
      // values from it, not from the daemon's environment.
      return {method: 'build', params: {...common, platform: rest[0], replace: flags.replace, env: {...process.env}, ...(flags['no-install'] ? {install: false} : {})}};
    case 'install':
      // A file named from the shell's folder, which the daemon (in the project's root) would not find.
      return {method: 'install', params: {...common, apk: rest[0] && fs.existsSync(path.resolve(rest[0])) ? path.resolve(rest[0]) : rest[0], replace: flags.replace}};
    case 'open':
      return {method: 'open', params: {...common, target: rest[0], relaunch: flags.relaunch, fresh: flags.fresh}};
    case 'downloads':
      return {method: 'downloads', params: {device, grep: rest[0], lines: flags.lines, timeout: flags.wait === true ? 10 : flags.wait}};
    case 'stop-app':
      return {method: 'stopApp', params: common};
    case 'clear-app':
      return {method: 'clearApp', params: common};
    case 'uninstall':
      return {method: 'uninstall', params: common};
    case 'apps':
      return {method: 'apps', params: {device, filter: rest[0]}};
    case 'app-logs':
      return {method: 'appLogs', params: {...common, lines: flags.lines, grep: flags.grep, level: flags.level, all: flags.all}};
    case 'settings':
      return {method: 'settings', params: {...common, ...kv(rest)}};
    case 'network':
      return {method: 'network', params: {device, profile: rest[0]}};
    case 'screenshot':
      return {method: 'screenshot', params: {device, file: rest[0]}};
    case 'key':
      return {method: 'uiKey', params: {device, keys: rest}};
    case 'snapshot':
      return {method: 'snapshot', params: {device, system: flags.system, bounds: flags.bounds, since: flags.since, grep: flags.grep, in: flags.in, interactive: flags.interactive}};
    case 'press':
    case 'longpress':
    case 'doubletap':
      return {method: 'press', params: {device, target: rest.join(' '), kind: cmd === 'press' ? 'tap' : cmd}};
    case 'fill':
      return {method: 'fill', params: {device, target: rest.slice(0, -1).join(' '), text: rest[rest.length - 1]}};
    case 'type':
      return {method: 'type', params: {device, text: rest.join(' ')}};
    case 'touch':
      return {method: 'touch', params: {device, phase: rest[0], target: rest.slice(1).join(' ') || undefined}};
    case 'swipe':
      return {method: 'swipe', params: {device, direction: rest[0], duration: rest[1], hold: flags.hold}};
    case 'mouse': {
      // mouse right|hover <target> · mouse wheel up|down [steps] [target]
      if (rest[0] === 'wheel') {
        const steps = /^\d+$/.test(rest[2] ?? '') ? Number(rest[2]) : undefined;
        return {method: 'mouse', params: {device, action: 'wheel', direction: rest[1], steps, target: rest.slice(steps === undefined ? 2 : 3).join(' ') || undefined}};
      }
      return {method: 'mouse', params: {device, action: rest[0], target: rest.slice(1).join(' ')}};
    }
    case 'touchpad':
      return {method: 'touchpad', params: {device, gesture: rest[0]}};
    case 'rotary':
      return {method: 'rotary', params: {device, direction: rest[0], steps: rest[1] ? Number(rest[1]) : undefined}};
    case 'posture':
    case 'rotate':
      return {method: cmd, params: {device, value: rest[0]}};
    case 'window':
      return {method: 'window', params: {...common, value: rest.join(' ')}};
    case 'wear':
    case 'xr':
    case 'car':
    case 'mic':
      return {method: cmd, params: {device, value: rest.join(' ')}};
    case 'camera':
    case 'library':
    case 'call':
    case 'audio':
      return {method: cmd, params: {device, value: rest.join(' ')}};
    case 'capture': {
      // capture start [screen|audio] [fps=30] [size=…] [touches] [name=…] · stop [transcribe] · frames [file] [every=…] · check [file] <expect…>
      const [sub = 'status', ...args] = rest;
      const opts = Object.fromEntries(args.filter(x => /^\w+=/.test(x)).map(x => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));
      const plain = args.filter(x => !/^\w+=/.test(x));
      if (sub === 'start') return {method: 'capture', params: {device, action: sub, what: plain.includes('audio') ? 'audio' : 'screen', touches: plain.includes('touches') || undefined, ...opts}};
      if (sub === 'stop') return {method: 'capture', params: {device, action: sub, transcribe: plain.includes('transcribe') || undefined, ...opts}};
      const file = plain[0] && /\.\w{2,4}$/.test(plain[0]) ? path.resolve(plain[0]) : undefined;
      if (sub === 'frames') return {method: 'capture', params: {device, action: sub, file, ...opts}};
      if (sub === 'check') return {method: 'capture', params: {device, action: sub, file, value: args.filter(x => x !== plain[0] || !file).join(' ') || 'sound'}};
      return {method: 'capture', params: {device, action: sub}};
    }
    case 'widget':
      // Each word the shell kept together stays one token: `widget add "World clock"`.
      return {method: 'widget', params: {device, value: rest.map(r => (/\s/.test(r) ? JSON.stringify(r) : r)).join(' '), app: flags.app, size: flags.size}};
    case 'scroll':
      return {method: 'scroll', params: {device, direction: rest[0], until: rest.slice(rest[1] === 'until' ? 2 : 1).join(' ')}};
    case 'wait': {
      // `wait 5s` alone: a plain pause (a bare `5` stays a text selector).
      const pause = rest.length === 1 && /^\d+(\.\d+)?s$/.test(rest[0]!) ? rest[0]!.slice(0, -1) : undefined;
      if (pause) return {method: 'wait', params: {device, seconds: pause}};
      // `wait id=x 30` as in a flow: a trailing number is the timeout, not part of the selector.
      const words = rest[0] === 'gone' ? rest.slice(1) : rest;
      const last = words[words.length - 1];
      const trailing = words.length > 1 && /^\d+(\.\d+)?$/.test(last ?? '') ? last : undefined;
      return {method: 'wait', params: {device, gone: rest[0] === 'gone', target: (trailing ? words.slice(0, -1) : words).join(' '), timeout: flags.timeout ?? trailing}};
    }
    case 'focus':
      return {method: 'focus', params: {device}};
    case 'focusmap':
      return {method: 'focusMap', params: {device, max: flags.max}};
    case 'visual':
      return {method: 'visual', params: {device, name: rest[0], update: flags.update, masks: flags.mask, target: flags.of}};
    case 'media':
      return {method: 'media', params: {device, target: rest.join(' ') || undefined, count: flags.count, interval: flags.interval}};
    case 'shot':
      return {method: 'uiShot', params: {device, name: rest[0], scale: flags.scale, marks: flags.marks}};
    case 'run':
      return {method: 'run', params: {device, flow: rest[0], steps: flags.steps, from: flags.from, params: kv(rest.slice(1))}};
    case 'suite': {
      const list = (v: unknown) => (Array.isArray(v) ? v.flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean) : undefined);
      return {method: 'suite', params: {device, dir: rest[0], tags: list(flags.tags), exclude: list(flags.exclude), devices: list(flags.devices), junit: flags.junit, fresh: flags.fresh, params: kv(rest.slice(1))}};
    }
    case 'matrix':
      return {method: 'matrix', params: {device, flow: rest[0], steps: flags.steps, params: kv(rest.slice(1))}};
    case 'goto':
      return {method: 'goto', params: {device, route: rest[0], params: kv(rest.slice(1))}};
    case 'as': {
      // `as <user>` or, as the MCP tool names it, `as user=<user>`.
      const user = rest.join(' ').replace(/^user=/, '');
      if (!user) throw new Error('as <user>');
      return {method: 'as', params: {device, user}};
    }
    case 'state': {
      const [sub, name] = rest;
      const method = ({save: 'stateSave', restore: 'stateRestore', list: 'stateList', rm: 'stateDelete'} as Record<string, string>)[sub ?? 'list'];
      if (!method) throw new Error('state save|restore|rm <name> | state list');
      return {method, params: {device, name}};
    }
    case 'record': {
      if (rest[0] === 'start') return {method: 'recordStart', params: {device}};
      if (rest[0] === 'stop') return {method: 'recordStop', params: {device, name: rest[1]}};
      throw new Error('record start | record stop [name]');
    }
    case 'reverse':
      return {method: 'reverse', params: {}};
    case 'perf':
      return {method: 'perf', params: {...common, reset: rest[0] === 'reset', trace: rest.includes('trace') || flags.trace}};
    case 'info':
      return {method: 'info', params: {device}};
    case 'doctor':
      return {method: 'doctor', params: {fix: flags.fix, only: flags.only}};
    case 'dev': {
      const sub = rest[0] ?? 'status';
      const method = ({status: 'devStatus', prewarm: 'devPrewarm', reload: 'devReload', restart: 'restart', embed: 'devEmbed'} as Record<string, string>)[sub];
      if (!method) throw new Error('dev status|prewarm|reload|restart|embed');
      return {method, params: method === 'restart' ? {services: ['devserver']} : {}};
    }
    case 'fresh':
      return {method: 'fresh', params: {}};
    case 'qr':
      return {method: 'qr', params: {lan: flags.lan, terminal: true}};
    case 'app-tree':
      return {method: 'appTree', params: {limit: flags.lines}};
    case 'app-errors':
      return {method: 'appErrors', params: {limit: flags.lines, device}};
    case 'llm': {
      const [action = 'log', arg] = rest;
      const common = {action, match: flags.match, once: flags.once, limit: flags.lines};
      if (action === 'reply') return {method: 'llm', params: {...common, text: rest.slice(1).join(' ')}};
      if (action === 'fail') return {method: 'llm', params: {...common, status: arg ? Number(arg) : undefined, text: flags.text}};
      if (action === 'delay') return {method: 'llm', params: {...common, ms: arg ? Number(arg) : undefined}};
      return {method: 'llm', params: common};
    }
    case 'pair':
      return {method: 'pair', params: {value: rest.join(' ') || undefined, terminal: true, timeout: flags.timeout}};
    case 'trace':
      return {method: 'trace', params: {id: rest[0], lines: flags.lines}};
    case 'app-console':
      return {method: 'appConsole', params: {limit: flags.lines, level: flags.level, grep: flags.grep, device}};
    case 'app-log':
      return {method: 'appLog', params: {limit: flags.lines}};
    case 'js': {
      const [sub, ...args] = rest;
      if (sub === 'eval') return {method: 'jsEval', params: {expr: args.join(' '), timeout: flags.timeout, device}};
      if (sub === 'log') return {method: 'jsLog', params: {at: args[0], exprs: args.slice(1), device}};
      if (sub === 'hits' || sub === undefined) return {method: 'jsHits', params: {id: args[0], limit: flags.lines}};
      if (sub === 'clear') return {method: 'jsClear', params: {id: args[0]}};
      throw new Error('js eval <expr> | js log <file:line> [expr…] | js hits [id] | js clear [id]');
    }
    case 'net':
      return {method: 'net', params: {device, action: rest[0] ?? 'list', match: rest[1], kind: flags.kind, status: flags.status, body: flags.body, ms: flags.ms}};
    case 'push': {
      const sub = ['tap', 'respond', 'clear', 'grant', 'status', 'log', 'bind', 'send', 'activity', 'activities'].includes(rest[0] ?? '') ? rest[0]! : 'send';
      const args = sub === 'send' && rest[0] !== 'send' ? rest : rest.slice(1);
      const app = flags.app ?? flags.pkg;
      if (sub === 'tap') return {method: 'push', params: {action: sub, device, app, title: args.join(' ') || undefined, ...(typeof flags.expect === 'string' && {expect: flags.expect})}};
      if (sub === 'bind') return {method: 'push', params: {action: sub, device, token: args[0]}};
      // push respond <action|open|dismiss> [title=…] [id=…] [text=…]
      if (sub === 'respond') return {method: 'push', params: {action: sub, device, app, value: args[0] && !args[0].includes('=') ? args[0] : undefined, ...kv(args[0] && !args[0].includes('=') ? args.slice(1) : args)}};
      if (sub === 'log') return {method: 'push', params: {action: sub, device, limit: flags.lines, wait: flags.wait}};
      // push activity start type=DeliveryAttributes attributes='{…}' state='{…}' · push activity update state='{…}' [id=…]
      if (sub === 'activity') {
        const event = args[0] && !args[0].includes('=') ? args[0] : undefined;
        return {method: 'push', params: {action: sub, device, app, ...(event ? {event} : {}), ...kv(event ? args.slice(1) : args)}};
      }
      if (sub !== 'send') return {method: 'push', params: {action: sub, device, app}};
      const fields = kv(args);
      // A payload file is read by the daemon, which runs in the project's root: make the path absolute here.
      if (fields.file) fields.file = path.resolve(fields.file);
      return {method: 'push', params: {action: 'send', device, app, ...fields}};
    }
    case 'docs': {
      const [name, op, ...q] = rest;
      return {method: 'docs', params: {name, op, query: q.join(' ') || undefined, context: flags.context, from: flags.from, to: flags.to, depth: flags.depth}};
    }
    default:
      throw new Error(`unknown command: ${cmd}\n\n${HELP}`);
  }
};

/** `stand stop` / `stand action=stop`, the MCP tool's form, is `daemon stop`. */
export const standStop = (args: Args): Args =>
  args.positional[0] === 'stand' && ['stop', 'action=stop'].includes(args.positional[1] ?? '') ? {...args, positional: ['daemon', 'stop']} : args;

export const main = async () => {
  const args = standStop(parseArgs(process.argv.slice(2)));
  checkFlags(args);
  const [cmd, sub] = args.positional;
  const config = args.flags.config as string | undefined;
  if (!cmd || cmd === 'help' || args.flags.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (cmd === 'init') {
    const {init} = await import('./init/init.ts');
    const r = init({cwd: process.cwd(), force: !!args.flags.force, dryRun: !!args.flags['dry-run']});
    process.stdout.write(`${r.lines.join('\n')}\n`);
    return;
  }
  if (cmd === 'serve-devices') {
    const {serveDevices} = await import('./remote/deviceHost.ts');
    await serveDevices(String(args.flags.listen ?? sub ?? '127.0.0.1:7700'));
    await new Promise(() => undefined);
    return;
  }
  if (cmd === 'mcp') {
    const {startMcp} = await import('./mcp/server.ts');
    await startMcp({config, slim: args.flags.slim === true});
    return;
  }
  if (cmd === 'lease') {
    const {leaseCommand} = await import('./lease/cli.ts');
    const r = await leaseCommand(args.positional.slice(1), args.flags);
    process.stdout.write(`${r.text}\n`);
    if (r.failed) process.exitCode = 1;
    return;
  }
  if (cmd === 'daemon') {
    const {daemonCommand} = await import('./daemon/stop.ts');
    if (await daemonCommand(sub, {config}, text => process.stdout.write(text))) process.exitCode = 1;
    return;
  }
  const {method, params} = toCall(args);
  const client = await connect({config});
  // Ctrl-C on a sound that plays ends it in the daemon too (on iOS that puts the Mac's input back), not only here.
  if (method === 'mic' && micPlaysHere(String((params as {value?: string}).value ?? ''))) {
    process.once('SIGINT', () => {
      void client
        .call('mic', {device: (params as {device?: string}).device, value: 'stop'})
        .then(r => process.stdout.write(`${formatResult('mic', r)}\n`))
        .catch(() => undefined)
        .finally(() => process.exit(130));
    });
  }
  const result = await client.call(method, params);
  process.stdout.write(`${args.flags.json ? JSON.stringify(result, null, 2) : formatResult(method, result)}\n`);
  if (failed(method, result)) process.exitCode = 1;
  // The whole stand went down and the daemon with it: done once it is gone, so nothing it started outlives the command.
  if ((result as {daemon?: string} | undefined)?.daemon === 'stopping') {
    const {waitDaemonGone} = await import('./daemon/stop.ts');
    const r = await waitDaemonGone(client);
    if (r.lines.length) process.stdout.write(`${r.lines.join('\n')}\n`);
    if (r.failed) process.exitCode = 1;
  }
};

/** Whether a `mic` value plays in the foreground (the command waits for it), so Ctrl-C should stop it. */
export const micPlaysHere = (value: string): boolean => {
  const v = value.trim();
  return !!v && !/^(stop|status)$/.test(v) && !/(^|\s)(bg|bg=true|&)(\s|$)/.test(v);
};

/** A verdict that failed exits non-zero, so a script or a shell `&&` sees it. */
export const failed = (method: string, result: unknown): boolean => {
  const r = result as {ok?: boolean; services?: {status: string}[]; results?: {ok: boolean}[]; code?: number | null; timedOut?: boolean};
  if (method === 'up') return !!r.services?.some(s => s.status === 'failed');
  if (method === 'run' || method === 'as' || method === 'push') return r.ok === false;
  if (method === 'matrix' || method === 'suite') return !!r.results?.some(v => !v.ok);
  if (method === 'tool') return r.timedOut === true || (r.code !== undefined && r.code !== 0);
  return false;
};

