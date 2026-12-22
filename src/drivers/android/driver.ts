// Android driver: phones, foldables, tablets, TV and XR — emulators and hardware, all through adb.
// The agent never calls adb itself; every operation it needs is here.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {processStart, sameStart} from '../../lease/lease.ts';
import {isAlive, launchHidden, run, type RunResult} from '../../util/proc.ts';
import {tailLines} from '../../util/text.ts';
import {AndroidError} from './error.ts';
import {avdHome, avdKind, findAdb, findEmulator, listAvds} from './sdk.ts';
import {car, physicalDisplays, pngFrom, posture, rotate, wear, windowMode} from './formfactor.ts';
import {summarizeAtrace, type TraceSummary} from './atrace.ts';
import {connected, paired, parseMdnsServices, type MdnsService} from './wifi.ts';

/**
 * The folder adb and the emulator start in. The first adb call starts the adb server, which, like the emulator, outlives
 * the call and serves every project on the machine; started in the daemon's folder (the project's), it would hold
 * that folder as its working directory, which on Windows cannot be removed or renamed while it lives.
 */
const ADB_CWD = os.tmpdir();

/** The connect library's adb-only way in (android/src/debug/AndroidManifest.xml): connects without asking. */
export const CONNECT_ALIAS = 'dev.pitbox.connect.PitboxConnectFromAdb';

/**
 * `instance`: which emulator this is (`pid:<n>`, the emulator process) — a serial is reused by the next emulator on
 * that port, a process is not, and a reboot of the guest keeps it. Undefined for hardware (its serial is its own) and
 * while the device is not online.
 */
export type AndroidDevice = {serial: string; state: string; model?: string; avd?: string; kind?: string; emulator: boolean; instance?: string};

/** The emulator process from `adb emu avd discoverypath` (`…/avd/running/pid_4242.ini`). */
export const emulatorInstance = (discoveryPath: string): string | undefined => {
  const pid = /pid_(\d+)\.ini/.exec(discoveryPath)?.[1];
  return pid ? `pid:${pid}` : undefined;
};

export type PerfReport = {reset?: boolean; frames?: number; janky?: number; p50?: number; p90?: number; p99?: number; memoryMb?: number};

export type NetworkProfile = 'full' | 'lte' | 'umts' | 'edge' | 'gsm' | 'offline' | 'online';

export const KEYS: Record<string, number> = {
  home: 3,
  back: 4,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  center: 23,
  select: 23,
  enter: 66,
  del: 67,
  menu: 82,
  search: 84,
  playpause: 85,
  appswitch: 187,
  wakeup: 224,
  // Keyboards (tablets, desktops)
  tab: 61,
  space: 62,
  escape: 111,
  forward_del: 112,
  page_up: 92,
  page_down: 93,
  move_home: 122,
  move_end: 123,
  // Media and TV remotes
  play: 126,
  pause: 127,
  stop: 86,
  next: 87,
  previous: 88,
  rewind: 89,
  fast_forward: 90,
  volume_up: 24,
  volume_down: 25,
  mute: 164,
  channel_up: 166,
  channel_down: 167,
  guide: 172,
  info: 165,
  captions: 175,
  settings: 176,
  // Watch buttons
  stem_primary: 264,
  stem_1: 265,
  stem_2: 266,
};

const lockDir = (avd: string) => path.join(avdDir(avd), 'hardware-qemu.ini.lock');

/** Answers of `emulatorAlive` for a moment: one pass over the devices asks about each process once, not per call. */
const aliveSeen = new Map<number, {at: number; alive: boolean}>();

/** Whether `pid` is a running emulator: a lock's pid can belong to an unrelated process by now (ids are reused). */
const emulatorAlive = (pid: number): boolean => {
  const hit = aliveSeen.get(pid);
  if (hit && Date.now() - hit.at < 1500) return hit.alive;
  const alive = emulatorAliveNow(pid);
  aliveSeen.set(pid, {at: Date.now(), alive});
  return alive;
};

const emulatorAliveNow = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {encoding: 'utf8', windowsHide: true, timeout: 5000})
        : execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {encoding: 'utf8', timeout: 5000});
    return /qemu|emulator/i.test(out);
  } catch {
    return true;
  }
};

/** The pid in an AVD's lock: a file holding it (macOS, Linux) or a folder with a `pid` file (Windows). */
export const lockPid = (avd: string): number | undefined => {
  try {
    const at = lockDir(avd);
    const pid = Number(fs.readFileSync(fs.statSync(at).isDirectory() ? path.join(at, 'pid') : at, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

/** Whether a running emulator holds the AVD (its lock names a live emulator process). A -read-only one takes no lock. */
export const avdLocked = (avd: string): boolean => {
  const pid = lockPid(avd);
  return !!pid && emulatorAlive(pid);
};

/** What a running emulator says about itself in its discovery file (`<temp>/avd/running/pid_<N>.ini`). */
export type RunningEmulator = {
  serial: string;
  avd: string;
  instance: string;
  readOnly: boolean;
  /** The marker pitbox launched it with. */
  launch?: string;
  /** Whether it runs with audio (started without `-no-audio`); undefined when its command line is unknown. */
  audio?: boolean;
  /** The back camera it was started with (`-camera-back`), when pitbox or someone named one. */
  camera?: string;
};

/** The arguments of an emulator's command line as its discovery file writes it (`"/sdk/qemu" "-avd" "Pixel"`). */
export const cmdlineArgs = (cmdline: string): string[] => [...cmdline.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(m => m[1] ?? m[2]!);

/** What a discovery file's command line says about audio. */
export const launchedWith = (cmdline: string): Pick<RunningEmulator, 'audio' | 'camera'> => {
  const args = cmdlineArgs(cmdline);
  if (!args.length) return {};
  const camera = args[args.indexOf('-camera-back') + 1];
  return {audio: !args.includes('-no-audio') && !args.includes('-noaudio'), ...(args.includes('-camera-back') && camera ? {camera} : {})};
};

/** Where emulators put their discovery files: the temp folder the emulator uses on each system. */
export const runningDirs = (): string[] => {
  const dirs = new Set<string>();
  if (process.platform === 'darwin') dirs.add(path.join(os.homedir(), 'Library', 'Caches', 'TemporaryItems', 'avd', 'running'));
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) dirs.add(path.join(process.env.LOCALAPPDATA, 'Temp', 'avd', 'running'));
  if (process.env.XDG_RUNTIME_DIR) dirs.add(path.join(process.env.XDG_RUNTIME_DIR, 'avd', 'running'));
  if (process.platform === 'linux' && process.getuid) dirs.add(path.join('/run/user', String(process.getuid()), 'avd', 'running'));
  if (process.env.ANDROID_TMP) dirs.add(path.join(process.env.ANDROID_TMP, 'avd', 'running'));
  if (process.platform !== 'win32') dirs.add(path.join('/tmp', `android-${process.env.USER ?? os.userInfo().username}`, 'avd', 'running'));
  dirs.add(path.join(os.tmpdir(), 'avd', 'running'));
  return [...dirs];
};

/**
 * Every emulator running now, from the discovery files each writes as it starts — before adb lists it, and in any
 * state adb reports (offline included), with no call to its console. Files of dead processes are skipped.
 */
export const readRunning = (dirs: string[], alive: (pid: number) => boolean = emulatorAlive): RunningEmulator[] => {
  const out: RunningEmulator[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of names) {
      const pid = Number(/^pid_(\d+)\.ini$/.exec(f)?.[1]);
      if (!pid) continue;
      let text: string;
      try {
        text = fs.readFileSync(path.join(dir, f), 'utf8');
      } catch {
        continue;
      }
      const v = (k: string) => new RegExp(`^${k.replace('.', '\\.')}=(.*)$`, 'm').exec(text)?.[1]?.trim();
      const port = v('port.serial');
      const avd = v('avd.name') ?? v('avd.id');
      if (!port || !avd || !alive(pid)) continue;
      const cmdline = v('cmdline') ?? '';
      const launch = /qemu\.pitbox_launch=([\w-]+)/.exec(cmdline)?.[1];
      out.push({serial: `emulator-${port}`, avd, instance: `pid:${pid}`, readOnly: /"-read-only"|\s-read-only(\s|$)/.test(cmdline), ...(launch ? {launch} : {}), ...launchedWith(cmdline)});
    }
  }
  return out;
};

/** A lock left by an emulator that died: the next one would refuse the AVD. */
const clearStaleAvdLock = (avd: string) => {
  try {
    // A lock a few seconds old may be one an emulator is still writing (on Windows the folder comes before its pid).
    if (fs.existsSync(lockDir(avd)) && !avdLocked(avd) && Date.now() - fs.statSync(lockDir(avd)).mtimeMs > 5000) fs.rmSync(lockDir(avd), {recursive: true, force: true});
  } catch {
    // unreadable lock: the emulator decides
  }
};

/**
 * Whether the emulator process of an instance (`pid:N`) runs `-read-only`. The emulator starts a second instance of an
 * AVD only when every instance of it runs `-read-only`; beside a writable one it refuses. Unknown — on Windows, where
 * pitbox does not read another process's command line, or a process that cannot be read: false (a copy is made).
 */
export const readOnlyInstance = (instance?: string): boolean => {
  const pid = /^pid:(\d+)$/.exec(instance ?? '')?.[1];
  if (!pid || process.platform === 'win32') return false;
  try {
    return / -read-only(\s|$)/.test(execFileSync('ps', ['-p', pid, '-o', 'command='], {encoding: 'utf8', timeout: 5000}));
  } catch {
    return false;
  }
};

/** The emulator process holding an AVD's lock (`pid:N`), while one runs it. */
export const lockInstance = (avd: string): string | undefined => {
  const pid = lockPid(avd);
  return pid && emulatorAlive(pid) ? `pid:${pid}` : undefined;
};

/** An AVD's folder: the `path=` of its `<name>.ini`, as the emulator reads it; `<avd home>/<name>.avd` without one. */
export const avdDir = (name: string): string => {
  try {
    const at = /^path=(.+)$/m.exec(fs.readFileSync(path.join(avdHome(), `${name}.ini`), 'utf8'))?.[1]?.trim();
    if (at) return at;
  } catch {
    // no pointer file: the default place
  }
  return path.join(avdHome(), `${name}.avd`);
};

/** Who an AVD folder is: its inode and birth time. A folder made later under the same name is someone else's. */
export const avdStamp = (name: string): string | undefined => {
  try {
    const st = fs.statSync(path.join(avdHome(), `${name}.avd`));
    return `${st.ino}:${Math.round(st.birthtimeMs)}`;
  } catch {
    return undefined;
  }
};

/** Whether an AVD name is in use: its pointer file or its folder (a folder left without a pointer counts too). */
export const avdTaken = (name: string): boolean => fs.existsSync(path.join(avdHome(), `${name}.ini`)) || fs.existsSync(path.join(avdHome(), `${name}.avd`));

/**
 * A new AVD like `like` (`<like>_pitbox_N`): its `config.ini` — device, system image, hardware — and no data, so it
 * boots as a fresh phone of the same model and image. Keys that point into the source AVD's folder (an SD card, a
 * data partition, a snapshot) are left out: the copy never writes into the user's AVD. Fails when the name is taken;
 * on a failure, removes only what it created.
 */
export const createAvdLike = (like: string, name: string) => {
  const home = avdHome();
  const source = avdDir(like);
  const config = fs.readFileSync(path.join(source, 'config.ini'), 'utf8');
  const ini = fs.readFileSync(path.join(home, `${like}.ini`), 'utf8');
  const dir = path.join(home, `${name}.avd`);
  const pointer = path.join(home, `${name}.ini`);
  if (fs.existsSync(pointer)) throw new AndroidError(`AVD ${name} exists already`);
  fs.mkdirSync(dir);
  let wrote = false;
  try {
    fs.writeFileSync(path.join(dir, 'config.ini'), configFor(config, source, name));
    fs.writeFileSync(pointer, pointerFor(ini, home, dir), {flag: 'wx'});
    wrote = true;
  } finally {
    if (!wrote) fs.rmSync(dir, {recursive: true, force: true});
  }
};

/**
 * Whether `value` is an absolute path at or under `folder`: by whole path parts (`Phone.avd2` is not in `Phone.avd`),
 * and without regard to case on Windows.
 */
export const insideFolder = (value: string, folder: string, win = process.platform === 'win32'): boolean => {
  const p = win ? path.win32 : path.posix;
  if (!p.isAbsolute(value)) return false;
  const fold = (x: string) => (win ? p.resolve(x).toLowerCase() : p.resolve(x));
  const root = fold(folder);
  const v = fold(value);
  return v === root || v.startsWith(root.endsWith(p.sep) ? root : root + p.sep);
};

/** An AVD's `config.ini` for a copy named `name`: its names changed, keys that point into the source's folder left out. */
const configFor = (config: string, source: string, name: string): string =>
  config
    .split('\n')
    .filter(l => !insideFolder(l.slice(l.indexOf('=') + 1).trim(), source))
    .map(l => (/^(AvdId|avd\.ini\.displayname)=/.test(l) || (/^avd\.(id|name)=/.test(l) && !l.endsWith('<build>')) ? l.replace(/=.*/, `=${name}`) : l))
    .join('\n');

/** An AVD's pointer file (`<name>.ini`) aimed at the folder `dir`. */
const pointerFor = (ini: string, home: string, dir: string): string =>
  ini
    .split('\n')
    .map(l => (l.startsWith('path=') ? `path=${dir}` : l.startsWith('path.rel=') ? `path.rel=${path.relative(path.dirname(home), dir).split(path.sep).join('/')}` : l))
    .join('\n');

/** A snapshot's `hardware.ini` of the AVD `from` for its copy `name`: its name and the paths into its folder. */
export const renamedHardware = (ini: string, from: string, name: string): string =>
  ini
    .split('\n')
    .map(l => (/^avd\.(id|name)\s*=/.test(l) ? l.replace(/=.*/, `= ${name}`) : l.split(`${path.sep}${from}.avd${path.sep}`).join(`${path.sep}${name}.avd${path.sep}`)))
    .join('\n');

/**
 * A copy of the AVD `from` named `name`, data and snapshots included: copy-on-write where the disk can (APFS), so
 * a template's gigabytes cost nothing until the copy writes. Locks are left behind. Fails when the name is taken; on a
 * failure, removes only what it created.
 */
export const cloneAvd = (from: string, name: string) => {
  const home = avdHome();
  const source = avdDir(from);
  const dir = path.join(home, `${name}.avd`);
  const pointer = path.join(home, `${name}.ini`);
  if (fs.existsSync(pointer) || fs.existsSync(dir)) throw new AndroidError(`AVD ${name} exists already`);
  let wrote = false;
  try {
    fs.cpSync(source, dir, {recursive: true, mode: fs.constants.COPYFILE_FICLONE, filter: f => !/\.lock$/.test(f)});
    fs.writeFileSync(path.join(dir, 'config.ini'), configFor(fs.readFileSync(path.join(source, 'config.ini'), 'utf8'), source, name));
    // A snapshot keeps the hardware it was saved on, the AVD's name and the paths into its folder among it, and
    // loads only on the same: renamed, the copy loads it, and its own disk images.
    const snapshots = path.join(dir, 'snapshots');
    for (const snap of fs.existsSync(snapshots) ? fs.readdirSync(snapshots) : []) {
      const hw = path.join(snapshots, snap, 'hardware.ini');
      if (fs.existsSync(hw)) fs.writeFileSync(hw, renamedHardware(fs.readFileSync(hw, 'utf8'), from, name));
    }
    fs.writeFileSync(pointer, pointerFor(fs.readFileSync(path.join(home, `${from}.ini`), 'utf8'), home, dir), {flag: 'wx'});
    wrote = true;
  } finally {
    if (!wrote) fs.rmSync(dir, {recursive: true, force: true});
  }
};

/**
 * What an AVD is made of, as a short hash of its `config.ini` without its names: a template made from it is stale once
 * this changes (another system image, other hardware).
 */
export const avdConfigKey = (name: string): string | undefined => {
  try {
    const lines = fs
      .readFileSync(path.join(avdDir(name), 'config.ini'), 'utf8')
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !/^(AvdId|avd\.ini\.displayname|avd\.id|avd\.name)=/.test(l))
      .sort();
    return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
};

/** Deletes an AVD pitbox created; refuses while an emulator runs it. */
export const deleteAvd = (name: string) => {
  if (avdLocked(name)) throw new AndroidError(`${name} is running: not deleted`);
  const home = avdHome();
  fs.rmSync(path.join(home, `${name}.avd`), {recursive: true, force: true});
  fs.rmSync(path.join(home, `${name}.ini`), {force: true});
};

/** Kills a process and, on Windows, the processes it started (the emulator launcher's qemu). */
export const killTree = (pid: number) => {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {stdio: 'ignore', windowsHide: true, timeout: 10_000});
    else process.kill(pid);
  } catch {
    // gone already
  }
};

/** A launched emulator on its way up: what `untilListed`, `untilBooted` and `abort` work from. */
export type Launch = {
  avd: string;
  /** The launched process (on Windows the launcher, whose emulator is a child of it). */
  pid?: number;
  t0: number;
  deadline: number;
  timeoutMs: number;
  readOnly: boolean;
  /** Serials and emulator processes of the AVD that ran before this launch: never this launch's. */
  earlier: Set<string>;
  earlierInstances: Set<string>;
  /** A marker passed to the emulator (`-prop qemu.pitbox_launch=<id>`): its discovery file names this launch. */
  id: string;
  /** Start times of the processes this launch knows (pid -> seconds since the epoch): a reused pid is not it. */
  starts: Map<number, number | undefined>;
  /** This launch's emulator, once seen: its serial and its process. */
  serial?: string;
  instance?: string;
};

export type BootOptions = {
  wipe?: boolean;
  headless?: boolean;
  coldBoot?: boolean;
  timeoutMs?: number;
  newInstance?: boolean;
  noSnapshot?: boolean;
  /** Starts the emulator with audio (by default it runs with `-no-audio`): what `mic` feeds needs it. */
  audio?: boolean;
  /** The back camera: `emulated`, `virtualscene`, `webcam0`, `none`, `imagefile:<path>`, `videofile:<path>` (`-camera-back`). */
  camera?: string;
  /** The renderer (`-gpu`): `host` draws on the computer's GPU; without it a headless emulator draws on the CPU. */
  gpu?: string;
  /** Starts from this snapshot of the AVD and saves none (a copy of a warm template). */
  snapshot?: string;
};

/**
 * The renderer of a slim headless boot: the computer's GPU (`host`), which costs the CPU least. On Linux in CI or with
 * no GPU to draw on (no render node in /dev/dri) — GitHub's runners — `host` cannot start the renderer ("Failed to
 * get EGL display") and the emulator never comes up, so it draws on the CPU there (`swiftshader_indirect`).
 */
export const headlessGpu = (platform: NodeJS.Platform = process.platform, ci = !!process.env.CI, renderNodes = (): string[] => fs.readdirSync('/dev/dri')): string => {
  if (platform !== 'linux') return 'host';
  if (ci) return 'swiftshader_indirect';
  try {
    return renderNodes().some(n => n.startsWith('renderD')) ? 'host' : 'swiftshader_indirect';
  } catch {
    return 'swiftshader_indirect';
  }
};

/** The emulator's command line for a boot, before pitbox's launch marker. */
export const bootArgs = (avd: string, opts: BootOptions, readOnly: boolean): string[] => {
  const args = ['-avd', avd, '-no-boot-anim'];
  if (!opts.audio) args.push('-no-audio');
  if (readOnly) args.push('-read-only');
  // A cold boot saves no snapshot either: nothing loads it, and saving writes the guest's RAM (2.5 GB) on every exit.
  // A copy of a warm template loads the template's snapshot and saves none: the next copy loads the same one.
  if (opts.snapshot) args.push('-snapshot', opts.snapshot, '-no-snapshot-save');
  else if (opts.noSnapshot || opts.coldBoot !== false) args.push('-no-snapshot');
  if (opts.wipe) args.push('-wipe-data');
  if (opts.headless) args.push('-no-window');
  if (opts.camera) args.push('-camera-back', opts.camera);
  if (opts.gpu) args.push('-gpu', opts.gpu);
  return args;
};

/**
 * Xiaomi's MIUI and HyperOS (Xiaomi, Redmi, POCO) keep adb from tapping (`INJECT_EVENTS`) and from granting
 * permissions at install (`INSTALL_GRANT_RUNTIME_PERMISSIONS`) until a second switch in Developer options is on.
 */
export const SECURITY_SETTINGS_HINT = 'turn on "USB debugging (Security settings)" in Developer options (Xiaomi, Redmi and POCO phones keep adb from tapping and from granting permissions without it)';

/** The hint for a refusal of the phone's own (a vendor's extra switch), if the text is one. */
export const securityHint = (text: string): string | undefined => (/INJECT_EVENTS|INSTALL_GRANT_RUNTIME_PERMISSIONS/.test(text) ? SECURITY_SETTINGS_HINT : undefined);

/** Why `adb install` failed: its `Failure [...]`, else the exception's message, not the last line of its stack. */
/** A device adb reaches over the network (`adb connect`, wireless debugging), not over USB or an emulator's pipe. */
export const wirelessSerial = (serial: string): boolean => /^[\w.-]+:\d+$/.test(serial) || /\._adb-tls-connect\._tcp/.test(serial);

export const installFailure = (out: string): string => {
  const failure = /Failure \[([^\]]+)\]/.exec(out)?.[1];
  if (failure) return failure;
  const exception = /\b(?:java\.lang\.)?(\w+Exception: .+)/.exec(out)?.[1];
  if (exception) return exception.trim();
  return out.split('\n').map(l => l.trim()).filter(l => l && !/^at /.test(l)).pop() ?? 'no reason given';
};

/** Single-quoted for the device's shell. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Where pitbox's connect library keeps its hosts, relative to the app's data directory. */
export const CONNECT_PREFS = 'shared_prefs/pitbox.connect.xml';

/**
 * The connect library's preferences file with `hosts` set in it (other names kept), or `undefined` when it already
 * holds them. Values are host:port pairs; the file is Android's SharedPreferences XML.
 */
export const mergeConnectPrefs = (xml: string, hosts: Record<string, string>): string | undefined => {
  const entries = new Map<string, string>();
  for (const m of xml.matchAll(/<string name="([^"]*)">([^<]*)<\/string>/g)) entries.set(m[1]!, m[2]!);
  const changed = Object.entries(hosts).filter(([k, v]) => entries.get(escapeXml(k)) !== escapeXml(v));
  if (!changed.length) return undefined;
  for (const [k, v] of changed) entries.set(escapeXml(k), escapeXml(v));
  const lines = [...entries].map(([k, v]) => `    <string name="${k}">${v}</string>`);
  return `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n${lines.join('\n')}\n</map>\n`;
};

/** A link no activity on the device takes (`am start` says «unable to resolve Intent»): a build without its handler. */
export const isUnresolvedLink = (error: unknown): boolean => /unable to resolve Intent/i.test(error instanceof Error ? error.message : String(error));

/** Google Play Protect's question about an app from adb ("Scan app for security?"), as the focused window. */
const PLAY_PROTECT = /com\.android\.vending\/\S*(protectdialogs|PlayProtect)/i;

/** The tokens in Firebase's own preferences: a JSON value per sender, or the bare token an older library wrote. */
export const parseFcmTokens = (xml: string): string[] =>
  [...xml.matchAll(/<string name="[^"]*\|T\|[^"]*">([^<]*)<\/string>/g)].map(m => /&quot;token&quot;:&quot;(.+?)&quot;/.exec(m[1]!)?.[1] ?? m[1]!).filter(t => t && !t.startsWith('{'));

export class AndroidDriver {
  private readonly adbPath: string;
  readonly #runningDirs: string[];
  readonly #alive: (pid: number) => boolean;
  readonly #kill: (pid: number) => void;
  readonly #start: (pid: number) => number | undefined;
  readonly #cacheMs: number;
  /** Devices known to have one physical screen: their screenshots need no look at which screen is lit. */
  readonly #oneScreen = new Set<string>();
  readonly #playProtect: {pollMs: number; waitMs: number};

  /** `adbPath`, `runningDirs`, `alive`, `kill`, `start`, `cacheMs` and `playProtect` stand in for the machine's (tests). */
  constructor(adbPath?: string, opts: {runningDirs?: string[]; alive?: (pid: number) => boolean; kill?: (pid: number) => void; start?: (pid: number) => number | undefined; cacheMs?: number; playProtect?: {pollMs: number; waitMs: number}} = {}) {
    this.#cacheMs = opts.cacheMs ?? 1500;
    this.#playProtect = opts.playProtect ?? {pollMs: 3000, waitMs: 30_000};
    this.#runningDirs = opts.runningDirs ?? runningDirs();
    this.#alive = opts.alive ?? emulatorAlive;
    this.#kill = opts.kill ?? killTree;
    this.#start = opts.start ?? processStart;
    const adb = adbPath ?? findAdb();
    if (!adb) throw new AndroidError('adb not found', 'install Android SDK platform-tools or set ANDROID_HOME');
    this.adbPath = adb;
  }

  adb(args: string[], serial?: string, opts: {timeoutMs?: number; encoding?: 'buffer'} = {}): Promise<RunResult & {buffer?: Buffer}> {
    return run(this.adbPath, serial ? ['-s', serial, ...args] : args, {cwd: ADB_CWD, timeoutMs: opts.timeoutMs ?? 30_000, ...(opts.encoding ? {encoding: opts.encoding} : {})});
  }

  /** A long-running adb command on a device (logcat, screenrecord): the child, which the caller ends. */
  spawnAdb(args: string[], serial: string, opts: SpawnOptions = {}): ChildProcess {
    return spawn(this.adbPath, ['-s', serial, ...args], {cwd: ADB_CWD, ...opts});
  }

  /** Which adb this driver runs and its version (`?` when it does not say). */
  async adbBuild(): Promise<{path: string; version: string}> {
    const r = await run(this.adbPath, ['version'], {cwd: ADB_CWD, timeoutMs: 5000});
    return {path: this.adbPath, version: /Version (\S+)/.exec(r.stdout)?.[1] ?? '?'};
  }

  /**
   * Ends every adb process on the machine and starts the server again: a wedged server ignores kill-server. Says how
   * it went.
   */
  async restartServer(): Promise<string> {
    if (process.platform === 'win32') await run('taskkill', ['/F', '/IM', 'adb.exe'], {timeoutMs: 15_000});
    else await run('pkill', ['-9', '-x', 'adb'], {timeoutMs: 15_000});
    await new Promise(r => setTimeout(r, 800));
    const r = await run(this.adbPath, ['start-server'], {cwd: ADB_CWD, timeoutMs: 20_000});
    return r.code === 0 ? 'adb restarted' : `adb start-server exited ${r.code}: ${r.stderr.trim()}`;
  }

  async shell(serial: string, command: string, timeoutMs = 30_000): Promise<string> {
    const r = await this.adb(['shell', command], serial, {timeoutMs});
    // Output cut off by the time limit is never an answer: a half `pm list packages` would miss the app.
    if (r.timedOut) throw new AndroidError(`adb shell gave no full answer in ${Math.round(timeoutMs / 1000)}s: ${command}`);
    if (r.code !== 0 && !r.stdout) throw new AndroidError(`adb shell failed: ${command}\n${r.stderr.trim()}`);
    return r.stdout.replace(/\r/g, '');
  }

  /**
   * AVD name and instance per connection, asked once: asking the emulator console every time is slow and busies adb.
   * Keyed by serial and adb's transport id, and dropped as soon as the device is not online: a new emulator on a
   * reused port is a new connection, and never inherits the answers of the one before it.
   */
  readonly #known = new Map<string, {avd?: string; instance?: string; at: number}>();

  /** Emulators running now, from their discovery files (see `readRunning`). */
  running(): RunningEmulator[] {
    if (this.#runningSeen && Date.now() - this.#runningSeen.at < this.#cacheMs) return this.#runningSeen.list;
    const list = readRunning(this.#runningDirs, this.#alive);
    this.#runningSeen = {at: Date.now(), list};
    return list;
  }

  #runningSeen?: {at: number; list: RunningEmulator[]};

  async devices(): Promise<AndroidDevice[]> {
    let r = await this.adb(['devices', '-l'], undefined, {timeoutMs: 8000});
    // A busy adb server can hang a call; one retry before reporting no devices.
    if (r.timedOut || r.code !== 0) r = await this.adb(['devices', '-l'], undefined, {timeoutMs: 15_000});
    if (r.timedOut) throw new AndroidError('the adb server is not responding', '`doctor --fix` restarts it (a wedged server makes every device look offline)');
    const lines = r.stdout.replace(/\r/g, '').split('\n').slice(1).filter(l => l.trim());
    const keyOf = (line: string) => {
      const [serial = '', state = ''] = line.trim().split(/\s+/);
      return {serial, state, key: `${serial}#${/transport_id:(\d+)/.exec(line)?.[1] ?? ''}`};
    };
    const live = new Set(lines.map(keyOf).filter(x => x.state === 'device').map(x => x.key));
    for (const k of [...this.#known.keys()]) if (!live.has(k)) this.#known.delete(k);
    // The discovery files name every emulator's AVD and process in any state, offline included, without its console.
    const disc = new Map(this.running().map(e => [e.serial, e]));
    return Promise.all(
      lines.map(async line => {
        const {serial, state, key} = keyOf(line);
        const model = /model:(\S+)/.exec(line)?.[1];
        const emulator = serial.startsWith('emulator-');
        const found = emulator ? disc.get(serial) : undefined;
        if (found) return {serial, state, model, avd: found.avd, kind: avdKind(found.avd), emulator, instance: found.instance};
        let known = this.#known.get(key);
        // Asked again while the instance is unknown (a console that timed out or answered KO), at most every 15 s —
        // the answer, or the lack of one, is kept that long: a slow console is not asked on every call. A lease
        // taken without it would follow the serial to the next emulator.
        if (emulator && state === 'device' && (!known || ((!known.avd || !known.instance) && Date.now() - known.at > 15_000))) {
          const avd = known?.avd ?? ((await this.adb(['emu', 'avd', 'name'], serial, {timeoutMs: 5000}).catch(() => undefined))?.stdout.replace(/\r/g, '').split('\n')[0]?.trim() || undefined);
          const where = await this.adb(['emu', 'avd', 'discoverypath'], serial, {timeoutMs: 5000}).catch(() => undefined);
          known = {avd: avd && !/^KO\b/.test(avd) ? avd : undefined, instance: where ? emulatorInstance(where.stdout) : undefined, at: Date.now()};
          this.#known.set(key, known);
        }
        const {avd, instance} = known ?? {};
        return {serial, state, model, avd, kind: avd ? avdKind(avd) : undefined, emulator, ...(instance ? {instance} : {})};
      }),
    );
  }

  avds() {
    return listAvds().map(name => ({name, kind: avdKind(name)}));
  }

  /** Whether an instance runs -read-only: from its discovery file (every system), else its command line. */
  readOnly(instance?: string): boolean {
    const hit = instance ? this.running().find(e => e.instance === instance) : undefined;
    return hit ? hit.readOnly : readOnlyInstance(instance);
  }

  /** See `lockInstance`. */
  lockedBy(avd: string): string | undefined {
    return lockInstance(avd);
  }

  /** See `avdTaken`. */
  avdTaken(name: string): boolean {
    return avdTaken(name);
  }

  /** See `avdStamp`. */
  avdStamp(name: string): string | undefined {
    return avdStamp(name);
  }

  /** See `createAvdLike`. */
  createLike(like: string, name: string) {
    createAvdLike(like, name);
  }

  /** See `deleteAvd`. */
  deleteAvd(name: string) {
    deleteAvd(name);
  }

  /** See `cloneAvd`. */
  cloneAvd(from: string, name: string) {
    cloneAvd(from, name);
  }

  /** See `avdConfigKey`. */
  avdConfigKey(name: string): string | undefined {
    return avdConfigKey(name);
  }

  /** Saves a snapshot of a running emulator under `name` (the guest's RAM and disk, a few GB). */
  async saveSnapshot(serial: string, name: string): Promise<void> {
    await this.adb(['shell', 'sync'], serial, {timeoutMs: 20_000}).catch(() => undefined);
    const r = await this.adb(['emu', 'avd', 'snapshot', 'save', name], serial, {timeoutMs: 180_000});
    if (!/^OK/m.test(r.stdout)) throw new AndroidError(`snapshot ${name} not saved: ${`${r.stdout} ${r.stderr}`.trim() || 'no answer'}`);
  }

  /** Picks a device: by serial, AVD name or model; the only online device when no selector is given. */
  async resolve(selector?: string): Promise<string> {
    return (await this.pick(selector)).serial;
  }

  /** The device `resolve` picks, as `devices` lists it: one listing for the serial and what is known of it. */
  async pick(selector?: string): Promise<AndroidDevice> {
    let online = (await this.devices()).filter(d => d.state === 'device');
    // adb sometimes answers an empty list while it is busy with concurrent calls; ask once more before failing.
    if (!online.length) {
      await new Promise(r => setTimeout(r, 400));
      online = (await this.devices()).filter(d => d.state === 'device');
    }
    if (selector) {
      const hit = online.find(d => d.serial === selector || d.avd === selector || d.model === selector);
      if (hit) return hit;
      throw new AndroidError(`no online device matches "${selector}"`, online.length ? `online: ${online.map(d => d.avd ?? d.serial).join(', ')}` : 'boot one with `boot`');
    }
    if (online.length === 1) return online[0]!;
    if (!online.length) throw new AndroidError('no online Android device', 'boot an emulator with `boot <avd>` or connect a device');
    throw new AndroidError('several devices online', `pass a device: ${online.map(d => d.avd ?? d.serial).join(', ')}`);
  }

  /**
   * Boots an AVD, or answers the instance already running. `newInstance` starts another instance of an AVD that
   * runs already (another session holds it): `-read-only`, so the two share the AVD's disk images and the new
   * one's changes are dropped when it exits. `noSnapshot`: neither loads nor saves a snapshot (a throwaway AVD).
   */
  async boot(avd: string, opts: BootOptions = {}): Promise<{serial: string; ms: number; already: boolean; readOnly?: boolean}> {
    const before = await this.devices();
    const running = before.find(d => d.avd === avd && d.state === 'device');
    if (running && !opts.newInstance) return {serial: running.serial, ms: 0, already: true};
    const l = await this.launch(avd, opts, before);
    try {
      return await this.untilBooted(l);
    } catch (e) {
      await this.abort(l);
      throw e;
    }
  }

  /** Starts the emulator for an AVD and returns at once; `untilListed` / `untilBooted` wait for it. */
  async launch(avd: string, opts: BootOptions = {}, before?: AndroidDevice[]): Promise<Launch> {
    const t0 = Date.now();
    const seen = before ?? (await this.devices());
    const readOnly = !!opts.newInstance;
    if (!listAvds().includes(avd)) throw new AndroidError(`unknown AVD "${avd}"`, `available: ${listAvds().join(', ') || 'none'}`);
    if (readOnly && opts.wipe) throw new AndroidError(`${avd} runs already: a second instance cannot wipe it`, 'boot another AVD to start clean');
    const emulator = findEmulator();
    if (!emulator) throw new AndroidError('emulator binary not found', 'install the Android Emulator SDK package');
    if (!readOnly) clearStaleAvdLock(avd);
    const args = bootArgs(avd, opts, readOnly);
    // A qemu.* property the emulator accepts without a warning; its discovery file repeats the command line.
    const id = randomUUID();
    args.push('-prop', `qemu.pitbox_launch=${id}`);
    const lockedNow = lockInstance(avd);
    const earlierInstances = new Set([...seen.filter(d => d.avd === avd && d.instance).map(d => d.instance!), ...this.running().filter(e => e.avd === avd).map(e => e.instance), ...(lockedNow ? [lockedNow] : [])]);
    this.#runningSeen = undefined;
    // The emulator does not look in XDG_CONFIG_HOME, where avdmanager may have put the AVD: it is told the folder.
    const pid = await launchHidden(emulator, args, ADB_CWD, {...process.env, ANDROID_AVD_HOME: avdHome()});
    const starts = new Map<number, number | undefined>();
    if (pid) starts.set(pid, this.#start(pid));
    const timeoutMs = opts.timeoutMs ?? 240_000;
    // The instance this boot starts: not one that ran before it.
    return {
      avd,
      pid,
      t0,
      deadline: t0 + timeoutMs,
      timeoutMs,
      readOnly,
      earlier: new Set(seen.filter(d => d.avd === avd).map(d => d.serial)),
      earlierInstances,
      id,
      starts,
    };
  }

  /**
   * This launch's device in a list. Once its serial is known, only that serial while it still shows this launch's
   * AVD and process: a serial an emulator gave up goes to the next one, never to be taken for this launch's. Before
   * that: the emulator whose discovery file carries this launch's marker, or the launched process when adb says
   * so; without either (an emulator that writes no discovery file), a new serial of the AVD — never on Windows,
   * where the launcher's pid is not the emulator's.
   */
  #mine(l: Launch, list: AndroidDevice[]): AndroidDevice | undefined {
    if (l.serial) {
      const d = list.find(x => x.serial === l.serial);
      if (!d || (d.avd && d.avd !== l.avd) || (l.instance && d.instance && d.instance !== l.instance)) return undefined;
      return d;
    }
    const own = this.#ownProcess(l);
    const fresh = list.filter(d => d.avd === l.avd && !l.earlier.has(d.serial) && !(d.instance && l.earlierInstances.has(d.instance)));
    if (own) return fresh.find(d => d.instance === own);
    return fresh.find(d => l.pid && d.instance === `pid:${l.pid}`) ?? (process.platform === 'win32' ? undefined : fresh.find(d => !d.instance));
  }

  /** Whether `pid` is still the emulator process this launch saw: alive, an emulator, and started when it was. */
  #same(l: Launch, pid: number): boolean {
    if (!this.#alive(pid)) return false;
    if (!l.starts.has(pid)) l.starts.set(pid, this.#start(pid));
    return sameStart(l.starts.get(pid), this.#start(pid));
  }

  /**
   * This launch's emulator process: the one whose discovery file carries its marker; else the launched pid's own
   * discovery file; else (no discovery files) the AVD's lock when it names a process that ran before no launch.
   * Only while that process lives and is the same one.
   */
  #ownProcess(l: Launch): string | undefined {
    const pidOf = (instance?: string) => Number(instance?.slice(4)) || undefined;
    if (l.instance) return pidOf(l.instance) && this.#same(l, pidOf(l.instance)!) ? l.instance : undefined;
    const running = this.running();
    const hit = running.find(e => e.launch === l.id) ?? running.find(e => e.avd === l.avd && l.pid && e.instance === `pid:${l.pid}`);
    if (hit) {
      this.#same(l, pidOf(hit.instance)!);
      return hit.instance;
    }
    if (running.some(e => e.avd === l.avd && !l.earlierInstances.has(e.instance))) return undefined;
    const locker = l.readOnly ? undefined : lockInstance(l.avd);
    if (!locker || l.earlierInstances.has(locker) || process.platform === 'win32') return undefined;
    this.#same(l, pidOf(locker)!);
    return locker;
  }

  #exited(l: Launch): AndroidError {
    return new AndroidError(`the emulator for ${l.avd} exited ${Math.round((Date.now() - l.t0) / 1000)}s into its boot`, `start it by hand to see why: emulator -avd ${l.avd}`);
  }

  /** Whether the launch is still alive: its process, or (Windows) the emulator process the launcher started. */
  #launchAlive(l: Launch): boolean {
    const own = this.#ownProcess(l);
    return (!!l.pid && isAlive(l.pid)) || !!own;
  }

  /**
   * Waits until the launched emulator can be seen by another boot — its discovery file is written, it holds the
   * AVD's lock, or adb lists it in any state — at most `capMs`; usually a second or two. Throws when it exits first,
   * and when it is not seen in time (the caller then stops it rather than let it come up unaccounted for).
   */
  async untilListed(l: Launch, capMs = 60_000): Promise<void> {
    const end = Math.min(l.deadline, Date.now() + capMs);
    while (Date.now() < end) {
      const own = this.#ownProcess(l);
      if (own) l.instance = own;
      const dev = this.#mine(l, await this.devices());
      if (dev) {
        l.serial = dev.serial;
        if (dev.instance) l.instance = dev.instance;
      }
      if (l.instance || dev) return;
      if (!this.#launchAlive(l)) throw this.#exited(l);
      await new Promise(r => setTimeout(r, 500));
    }
    throw new AndroidError(`the emulator for ${l.avd} did not show in ${Math.round(capMs / 1000)}s (no discovery file, no AVD lock, not in adb)`, 'start it by hand to see why');
  }

  /** Waits for the launched emulator to finish booting. */
  async untilBooted(l: Launch): Promise<{serial: string; ms: number; already: boolean; readOnly?: boolean}> {
    while (Date.now() < l.deadline) {
      await new Promise(r => setTimeout(r, 2000));
      const mine = this.#mine(l, await this.devices());
      if (mine) {
        l.serial = mine.serial;
        if (mine.instance) l.instance = mine.instance;
      }
      const dev = mine?.state === 'device' ? mine : undefined;
      // An emulator that exits on its way up (a lock, the hypervisor, a broken image) leaves nothing to wait for.
      if (!dev && !this.#launchAlive(l) && !this.#mine(l, await this.devices())) throw this.#exited(l);
      if (!dev) continue;
      const booted = await this.adb(['shell', 'getprop', 'sys.boot_completed'], dev.serial, {timeoutMs: 5000});
      if (booted.stdout.trim() === '1') {
        // An emulator for automation: the screen stays on and the swipe-away lock screen is gone, or it comes back
        // mid-run and every app is behind it.
        await this.shell(dev.serial, 'svc power stayon true; wm dismiss-keyguard').catch(() => '');
        return {serial: dev.serial, ms: Date.now() - l.t0, already: false, ...(l.readOnly ? {readOnly: true} : {})};
      }
    }
    throw new AndroidError(`${l.avd} did not finish booting in ${Math.round(l.timeoutMs / 1000)}s`, 'try `boot --wipe` if it hangs on the boot screen');
  }

  /**
   * Stops a launch that failed or is not wanted, and waits (≤30 s) until it lets go of its AVD. Only this launch's
   * emulator: `emu kill` only while adb still shows its serial with this launch's process; processes by pid only
   * while each is still the emulator this launch saw (alive, an emulator, started when it was) — the launched one,
   * and the emulator it started (on Windows the launcher's child, killed with its tree).
   */
  async abort(l: Launch): Promise<void> {
    const own = this.#ownProcess(l);
    const dev = l.serial ? this.#mine(l, await this.devices().catch(() => [])) : undefined;
    if (dev && own && dev.instance === own) await this.adb(['emu', 'kill'], dev.serial, {timeoutMs: 10_000}).catch(() => undefined);
    const ownPid = Number(own?.slice(4)) || undefined;
    const pids = [...new Set([l.pid, ownPid].filter((p): p is number => !!p))].filter(p => this.#same(l, p));
    for (const pid of pids) this.#kill(pid);
    const end = Date.now() + 30_000;
    while (Date.now() < end && pids.some(p => this.#alive(p))) await new Promise(r => setTimeout(r, 500));
  }

  /** Shuts an emulator down and waits until adb no longer lists it (it takes ~20 s to save and exit). */
  async shutdown(serial: string, timeoutMs = 60_000): Promise<{ms: number; gone: boolean}> {
    const t0 = Date.now();
    const all = await this.devices();
    const avd = all.find(d => d.serial === serial)?.avd;
    // Another instance of the AVD (a -read-only one, or the one a -read-only one runs beside) holds its lock: the lock
    // is then no sign of this instance, and waiting for it would wait for the other session's emulator.
    const sharesAvd = !!avd && all.some(d => d.serial !== serial && d.avd === avd);
    // Killing the emulator drops what the guest has not written out yet: an APK installed just before can be
    // gone after the next boot while the package manager still lists it.
    await this.adb(['shell', 'sync'], serial, {timeoutMs: 20_000}).catch(() => undefined);
    await this.adb(['emu', 'kill'], serial, {timeoutMs: 10_000});
    while (Date.now() - t0 < timeoutMs) {
      // Gone from adb is not gone: the emulator still writes its disk and holds the AVD's lock for a few
      // seconds, and a boot in that window exits without a word.
      if (!(await this.devices()).some(d => d.serial === serial) && !(avd && !sharesAvd && avdLocked(avd))) return {ms: Date.now() - t0, gone: true};
      await new Promise(r => setTimeout(r, 1000));
    }
    return {ms: Date.now() - t0, gone: false};
  }

  async install(serial: string, apk: string, opts: {replace?: boolean; pkg?: string} = {}): Promise<{ms: number; replaced: boolean; same?: true; note?: string}> {
    if (!fs.existsSync(apk)) throw new AndroidError(`no such file: ${apk}`);
    const t0 = Date.now();
    // The very APK already installed: nothing to do. An install takes seconds for a big APK and stops the app.
    if (opts.pkg && (await this.#installedSame(serial, opts.pkg, apk).catch(() => false))) return {ms: Date.now() - t0, replaced: false, same: true};
    let grant = ['-g'];
    let note: string | undefined;
    let r = await this.#installApk(serial, ['install', '-r', '-d', ...grant, apk]);
    // A phone that will not let adb grant permissions at install: the app goes in without them, and asks as it would.
    if (/INSTALL_GRANT_RUNTIME_PERMISSIONS/.test(`${r.stdout}${r.stderr}`)) {
      grant = [];
      note = `permissions not granted at install: the phone refuses it, so the app asks for them\nhint: ${SECURITY_SETTINGS_HINT}`;
      r = await this.#installApk(serial, ['install', '-r', '-d', apk]);
    }
    const out = `${r.stdout}\n${r.stderr}`;
    let replaced = false;
    // Another signature, or a higher version code on a build that is not debuggable: only uninstalling helps.
    if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match|INSTALL_FAILED_VERSION_DOWNGRADE/i.test(out)) {
      const pkg = opts.pkg ?? /package (\S+) signatures/i.exec(out)?.[1] ?? /Package (\S+)/.exec(out)?.[1];
      if (!opts.replace || !pkg) {
        const why = /DOWNGRADE/.test(out) ? 'a newer build is installed' : 'installed app has a different signature';
        throw new AndroidError(why, `pass replace=true to uninstall ${pkg ?? 'it'} first (its data is lost)`);
      }
      await this.adb(['uninstall', pkg], serial, {timeoutMs: 60_000});
      r = await this.#installApk(serial, ['install', '-r', '-d', ...grant, apk]);
      replaced = true;
    }
    if (!/Success/.test(`${r.stdout}${r.stderr}`)) {
      const reason = installFailure(`${r.stdout}\n${r.stderr}`);
      const userRefused = /INSTALL_FAILED_USER_RESTRICTED/.test(reason);
      throw new AndroidError(`install failed: ${reason}`, /INSUFFICIENT_STORAGE/.test(reason) ? 'free space on /data: uninstall something or wipe the emulator' : userRefused ? 'the phone asked whether to install over USB and was not answered: allow it on the phone, or turn on "Install via USB" in Developer options' : securityHint(reason));
    }
    return {ms: Date.now() - t0, replaced, ...(note ? {note} : {})};
  }

  /**
   * `adb install`, watched for Google Play Protect: on a device with Play, an app from adb that Play does not know
   * may bring up "Scan app for security?", and the install waits for that answer without a word — for as long as
   * nobody is at the device. Once the question has been on screen for 30 s (a person at the device answers sooner), the install is
   * reported as waiting on it; it still goes on in the background and finishes as soon as someone answers.
   */
  async #installApk(serial: string, args: string[]) {
    const install = this.adb(args, serial, {timeoutMs: 600_000});
    let done = false;
    const watch = (async () => {
      let since: number | undefined;
      while (!done) {
        await new Promise(r => setTimeout(r, this.#playProtect.pollMs));
        if (done) return;
        const focus = await this.adb(['shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"'], serial, {timeoutMs: 10_000}).catch(() => undefined);
        if (done) return;
        if (!focus || !PLAY_PROTECT.test(focus.stdout)) {
          since = undefined;
          continue;
        }
        since ??= Date.now();
        if (Date.now() - since >= this.#playProtect.waitMs) throw new AndroidError('the install waits on Google Play Protect: the device asks whether to scan the app', 'answer it on the device ("Don\'t scan" or "Scan app"), and the install finishes; to stop the question for good, turn off "Verify apps over USB" in Developer options');
      }
    })();
    try {
      return await Promise.race([install, watch.then(() => install)]);
    } finally {
      done = true;
    }
  }

  /**
   * Whether the user's storage is still locked: after a boot of a device with a screen lock, no ordinary app can
   * start (its activities do not even resolve) until the PIN or pattern is entered.
   */
  async userLocked(serial: string): Promise<boolean> {
    const out = await this.shell(serial, 'dumpsys user | grep -m1 "State:"').catch(() => '');
    return /RUNNING_LOCKED/.test(out);
  }

  /** Folds or unfolds a foldable: closed, half, open, rear, or reset (see formfactor.ts). */
  posture(serial: string, name: string) {
    return posture((s, c, t) => this.shell(s, c, t), serial, name);
  }

  /** Locks the rotation at 0/90/180/270, or `auto`. */
  rotate(serial: string, rotation: string) {
    return rotate((s, c, t) => this.shell(s, c, t), serial, rotation);
  }

  /** Car-only operations: day/night, driving, parking, the rotary controller (see formfactor.ts). */
  car(serial: string, op: string, args: string[]) {
    return car((s, c, t) => this.shell(s, c, t), serial, op, args);
  }

  /** Watch-only operations: tiles, the watch face, ambient, home (see formfactor.ts). */
  wear(serial: string, op: string, args: string[]) {
    return wear((s, c, t) => this.shell(s, c, t), serial, op, args);
  }

  /** The app as a freeform window, fullscreen again, or a freeform window resized. */
  window(serial: string, pkg: string, mode: string, bounds?: string) {
    return windowMode((s, c, t) => this.shell(s, c, t), serial, pkg, () => this.launcherActivity(serial, pkg), mode, bounds);
  }

  async launcherActivity(serial: string, pkg: string): Promise<string> {
    const out = await this.shell(serial, `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg}`);
    let line = out.trim().split('\n').pop()?.trim();
    if (!line || !line.includes('/')) {
      // TV apps declare LEANBACK_LAUNCHER instead.
      const tv = await this.shell(serial, `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER ${pkg}`);
      line = tv.trim().split('\n').pop()?.trim();
    }
    if (!line || !line.includes('/')) {
      if (await this.userLocked(serial)) throw new AndroidError('the device is locked: no app can start until its screen lock is entered', 'unlock it once, or remove the screen lock in Settings → Security on this device');
      throw new AndroidError(`no launcher activity for ${pkg}`, 'is the app installed? `apps` lists packages');
    }
    return line;
  }

  /** Opens an app by package or a deep link URL. Returns the launch time the activity manager reports. */
  async open(serial: string, target: string, opts: {relaunch?: boolean; pkg?: string; extras?: Record<string, string>} = {}): Promise<{totalMs?: number; component?: string}> {
    const isUrl = target.includes('://');
    const pkg = isUrl ? opts.pkg : target;
    // A screen that went dark and its swipe-away lock screen hide whatever is opened; a PIN lock is not touched.
    await this.shell(serial, 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard').catch(() => '');
    if (opts.relaunch && pkg) {
      // A notification shade left open would cover the app that comes up.
      await this.shell(serial, `am force-stop ${pkg}; cmd statusbar collapse`);
      // The stopped app's window plays its exit for a moment and stays in the accessibility tree meanwhile: a wait
      // could find the old screen there and a tap land on it. The relaunch waits for it to go (a theme change
      // makes the exit longer).
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        const n = Number((await this.shell(serial, `dumpsys window windows | grep -c 'u0 ${pkg}/'`).catch(() => '0')).trim());
        if (!n) break;
        await new Promise(r => setTimeout(r, 100));
      }
    }
    let cmd: string;
    let component: string | undefined;
    if (isUrl && pkg && target.toLowerCase().startsWith(`pitbox.${pkg.toLowerCase()}://connect`)) {
      // The connect library asks the person before a public connect link; started by name from adb (its alias
      // needs the shell's DUMP permission) it connects at once. A library from before the alias has no such
      // component: the link goes the public way, which that library takes without asking.
      const link = `-a android.intent.action.VIEW -d '${target.replace(/'/g, `'\\''`)}'`;
      const viaAlias = await this.shell(serial, `am start -W -n ${pkg}/${CONNECT_ALIAS} ${link}`, 60_000);
      if (/does not exist|unable to resolve/i.test(viaAlias)) cmd = `am start -W ${link} ${pkg}`;
      else {
        cmd = '';
        component = `${pkg}/${CONNECT_ALIAS}`;
        if (/Error:/i.test(viaAlias)) throw new AndroidError(`launch failed: ${viaAlias.trim().split('\n').find(l => /Error/i.test(l))}`);
        const total = /TotalTime:\s*(\d+)/.exec(viaAlias)?.[1];
        return {totalMs: total ? Number(total) : undefined, component};
      }
    } else if (isUrl) {
      cmd = `am start -W -a android.intent.action.VIEW -d '${target.replace(/'/g, `'\\''`)}'${pkg ? ` ${pkg}` : ''}`;
    } else {
      component = await this.launcherActivity(serial, target);
      cmd = `am start -W -n ${component}`;
    }
    const extras = intentExtras(opts.extras);
    if (extras) cmd += ` ${extras}`;
    const out = await this.shell(serial, cmd, 60_000);
    if (/Error:|does not exist|unable to resolve/i.test(out)) throw new AndroidError(`launch failed: ${out.trim().split('\n').find(l => /Error|exist|resolve/i.test(l))}`);
    const total = /TotalTime:\s*(\d+)/.exec(out)?.[1];
    return {totalMs: total ? Number(total) : undefined, component};
  }

  async stop(serial: string, pkg: string) {
    await this.shell(serial, `am force-stop ${pkg}`);
  }

  /** Whether the app has a process. */
  async appRunning(serial: string, pkg: string): Promise<boolean> {
    // pidof exits 1 when nothing runs, which the shell reports as a failure.
    return !!(await this.shell(serial, `pidof ${pkg}`).catch(() => '')).trim();
  }

  /**
   * Saves hosts where pitbox's connect library keeps them, as its connect link would, without starting the app:
   * its provider hands the dev server to React Native before the app's code runs. Call it with the app stopped,
   * or the running app's own copy of its preferences wins. Only a debuggable build lets anyone into its data
   * (`run-as`): `undefined` then, `false` when the hosts were there already, `true` once written.
   */
  async saveConnectHosts(serial: string, pkg: string, hosts: Record<string, string>): Promise<boolean | undefined> {
    const runAs = (script: string) => `run-as ${pkg} sh -c ${shq(script)}`;
    let xml: string;
    try {
      // A missing file is an empty one; a build run-as refuses fails with nothing on stdout.
      xml = await this.shell(serial, runAs(`cat ${CONNECT_PREFS} 2>/dev/null; true`));
    } catch {
      return undefined;
    }
    const next = mergeConnectPrefs(xml, hosts);
    if (!next) return false;
    await this.shell(serial, `printf '%s' ${shq(next)} | ${runAs(`mkdir -p shared_prefs && cat > ${CONNECT_PREFS}`)}`);
    return mergeConnectPrefs(await this.shell(serial, runAs(`cat ${CONNECT_PREFS}`)), hosts) === undefined ? true : undefined;
  }

  /**
   * The FCM tokens the app holds, from where Firebase keeps them; none before it registered. Only a debuggable build lets
   * anyone read them (`run-as`): undefined otherwise, and when the app is not installed.
   */
  async fcmTokens(serial: string, pkg: string): Promise<string[] | undefined> {
    const out = await this.shell(serial, `run-as ${pkg} sh -c ${shq('cat shared_prefs/com.google.android.gms.appid.xml 2>/dev/null; echo asked')}`).catch(() => '');
    return out.includes('asked') ? parseFcmTokens(out) : undefined;
  }

  async clear(serial: string, pkg: string) {
    const out = await this.shell(serial, `pm clear ${pkg}`);
    if (!/Success/.test(out)) throw new AndroidError(`pm clear failed: ${out.trim()}`);
  }

  async uninstall(serial: string, pkg: string) {
    const r = await this.adb(['uninstall', pkg], serial, {timeoutMs: 60_000});
    if (!/Success/.test(r.stdout)) throw new AndroidError(`uninstall failed: ${(r.stdout + r.stderr).trim()}`);
  }

  async packages(serial: string, filter?: string): Promise<string[]> {
    const out = await this.shell(serial, 'pm list packages -3');
    return out
      .split('\n')
      .map(l => l.replace(/^package:/, '').trim())
      .filter(p => p && (!filter || p.includes(filter)))
      .sort();
  }

  /** Recent log lines, of one app's process when `pkg` is given and running. */
  async logs(serial: string, opts: {pkg?: string; lines?: number; grep?: string; level?: string} = {}): Promise<string[]> {
    const args = ['logcat', '-d', '-v', 'time'];
    if (opts.pkg) {
      // pidof exits 1 when nothing runs, which the shell reports as a failure.
      const pid = (await this.shell(serial, `pidof ${opts.pkg}`).catch(() => '')).trim().split(/\s+/)[0];
      if (pid) args.push(`--pid=${pid}`);
      else if (!opts.grep) return [`(${opts.pkg} is not running)`];
    }
    args.push('-t', String(Math.max(2000, (opts.lines ?? 50) * 20)));
    if (opts.level) args.push(`*:${opts.level.toUpperCase()}`);
    const r = await this.adb(args, serial, {timeoutMs: 20_000});
    return tailLines(r.stdout.replace(/\r/g, ''), opts.lines ?? 50, opts.grep);
  }

  /** A package manager command whose refusal (an unknown permission, one the app does not declare) is an error. */
  async #pm(serial: string, command: string) {
    const out = await this.shell(serial, `${command} 2>&1`);
    if (/Exception|Unknown permission|not a changeable|has not requested/i.test(out)) throw new AndroidError(`${command}: ${out.trim().split('\n')[0]}`, 'the app must declare the permission in its manifest');
  }

  async settings(
    serial: string,
    s: {fontScale?: number; dark?: boolean; animations?: boolean; reduceMotion?: boolean; size?: string; density?: string; locale?: {pkg: string; locales: string}; grant?: {pkg: string; permission: string | string[]}; revoke?: {pkg: string; permission: string | string[]}; reset?: {pkg: string; permission: string | string[]}},
  ): Promise<string[]> {
    const done: string[] = [];
    if (s.animations !== undefined && s.reduceMotion !== undefined && s.animations === s.reduceMotion) throw new AndroidError(`animations=${s.animations} and reduceMotion=${s.reduceMotion} contradict each other`, 'on Android reduced motion is the animation scales at 0: give one of them');
    if (s.fontScale !== undefined) {
      await this.shell(serial, `settings put system font_scale ${s.fontScale}`);
      done.push(`font_scale ${s.fontScale}`);
    }
    if (s.dark !== undefined) {
      await this.shell(serial, `cmd uimode night ${s.dark ? 'yes' : 'no'}`);
      done.push(`dark ${s.dark ? 'on' : 'off'}`);
    }
    // Reduced motion on Android is the three animation scales at 0, what Accessibility > Remove animations sets: React
    // Native's isReduceMotionEnabled reads the transition scale (and hears of its change at once); Reanimated, Compose
    // and Flutter read the animator scale.
    const animations = s.animations ?? (s.reduceMotion === undefined ? undefined : !s.reduceMotion);
    if (animations !== undefined) {
      const v = animations ? 1 : 0;
      await this.shell(serial, `settings put global window_animation_scale ${v}; settings put global transition_animation_scale ${v}; settings put global animator_duration_scale ${v}`);
      done.push(s.reduceMotion !== undefined ? `reduce motion ${s.reduceMotion ? 'on' : 'off'} (animations ${animations ? 'on' : 'off'})` : `animations ${animations ? 'on' : 'off'}`);
    }
    if (s.size) {
      await this.shell(serial, `wm size ${s.size}`);
      done.push(`size ${s.size}`);
    }
    if (s.density) {
      await this.shell(serial, `wm density ${s.density}`);
      done.push(`density ${s.density}`);
    }
    if (s.locale) {
      await this.shell(serial, `cmd locale set-app-locales ${s.locale.pkg} --locales ${s.locale.locales}`);
      done.push(`app locale ${s.locale.locales}`);
    }
    const perms = (p: string | string[]) => (Array.isArray(p) ? p : [p]);
    // `photos` names the selected photos' permission too (API 34 on): an app that does not declare it reads all or nothing, so it is skipped there.
    const pm = async (command: string, p: string) => {
      try {
        await this.#pm(serial, command);
      } catch (e) {
        if (!(p === 'android.permission.READ_MEDIA_VISUAL_USER_SELECTED' && e instanceof AndroidError && /has not requested|Unknown permission/i.test(e.message))) throw e;
      }
    };
    if (s.grant) {
      for (const p of perms(s.grant.permission)) await pm(`pm grant ${s.grant.pkg} ${p}`, p);
      done.push(`granted ${perms(s.grant.permission).join(', ')}`);
    }
    if (s.revoke) {
      for (const p of perms(s.revoke.permission)) await pm(`pm revoke ${s.revoke.pkg} ${p}`, p);
      done.push(`revoked ${perms(s.revoke.permission).join(', ')}`);
    }
    if (s.reset) {
      // Back to never asked: revoked, and the user-set and user-fixed flags gone, so the app's next request prompts.
      for (const p of perms(s.reset.permission)) {
        await pm(`pm revoke ${s.reset.pkg} ${p}`, p);
        await pm(`pm clear-permission-flags ${s.reset.pkg} ${p} user-set user-fixed`, p);
      }
      done.push(`reset ${perms(s.reset.permission).join(', ')} (the app asks again)`);
    }
    // A font scale change reaches a running app only after any window change (an Android quirk); nudge it.
    if (s.fontScale !== undefined && !s.size && !s.density) {
      const cur = (await this.shell(serial, 'wm density')).match(/(Override|Physical) density: (\d+)/g)?.pop()?.split(': ')[1];
      if (cur) await this.shell(serial, `wm density ${cur}`);
    }
    return done;
  }

  /** Whether the package is installed from this very file: one APK (no splits) with the same SHA-256. */
  async #installedSame(serial: string, pkg: string, apk: string): Promise<boolean> {
    const paths = (await this.shell(serial, `pm path ${pkg}`, 10_000))
      .split('\n')
      .map(l => /^package:(\S+)/.exec(l.trim())?.[1])
      .filter((x): x is string => !!x);
    if (paths.length !== 1 || paths[0]!.includes("'")) return false;
    const there = /^([0-9a-f]{64})\s/.exec(await this.shell(serial, `sha256sum '${paths[0]}'`, 30_000))?.[1];
    if (!there) return false;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(apk)) hash.update(chunk as Buffer);
    return hash.digest('hex') === there;
  }

  /**
   * Closes the device's open connections to these ports of its own loopback (what goes through `adb reverse`). Needs
   * root, which an emulator of a debuggable image gives: false where there is none.
   */
  async dropConnections(serial: string, ports: number[]): Promise<boolean> {
    const filter = ports.map(p => `dport = :${p}`).join(' or ');
    const out = await this.shell(serial, `su 0 ss -tnK '( ${filter} )' && echo dropped`).catch(() => '');
    return /^dropped\s*$/m.test(out);
  }

  async network(serial: string, profile: NetworkProfile): Promise<string> {
    if (profile === 'offline' && wirelessSerial(serial)) {
      throw new AndroidError(`${serial} is connected over Wi-Fi: airplane mode would cut adb itself, and pitbox could not turn it off again`, 'connect the phone over USB for network offline, or use `net` rules on the dev server');
    }
    if (profile === 'offline' || profile === 'online') {
      const on = profile === 'online' ? 'disable' : 'enable';
      await this.shell(serial, `cmd connectivity airplane-mode ${on}`);
      if (profile === 'offline') return 'airplane mode on';
      // The network takes a few seconds to come back after airplane mode: a request sent at once still fails.
      const t0 = Date.now();
      while (Date.now() - t0 < 20_000) {
        const out = await this.shell(serial, 'dumpsys connectivity').catch(() => '');
        if (/Active default network: \d+/.test(out)) return `airplane mode off · connected in ${((Date.now() - t0) / 1000).toFixed(1)}s`;
        await new Promise(r => setTimeout(r, 500));
      }
      return 'airplane mode off · no network after 20s';
    }
    if (!serial.startsWith('emulator-')) throw new AndroidError('network speed profiles work on emulators only', 'use offline/online on hardware');
    const delay = {full: 'none', lte: 'none', umts: 'umts', edge: 'edge', gsm: 'gsm'}[profile];
    await this.adb(['emu', 'network', 'speed', profile], serial);
    await this.adb(['emu', 'network', 'delay', delay], serial);
    return `network ${profile}`;
  }

  async screenshot(serial: string, file: string): Promise<{file: string; bytes: number}> {
    // A foldable has two screens and screencap takes the first one, lit or not: the screen that is on is asked
    // for by its id.
    // A phone's screens do not change while it runs: one with a single screen is not asked again.
    const screens = this.#oneScreen.has(serial) ? [] : physicalDisplays(await this.shell(serial, 'dumpsys display').catch(() => ''));
    if (screens.length === 1) this.#oneScreen.add(serial);
    const lit = screens.find(d => d.on);
    const display = screens.length > 1 && lit ? ['-d', lit.id] : [];
    const r = await this.adb(['exec-out', 'screencap', ...display, '-p'], serial, {timeoutMs: 20_000, encoding: 'buffer'});
    if (!r.buffer?.length) throw new AndroidError(`screencap failed: ${r.stderr.trim()}`);
    const png = pngFrom(r.buffer);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, png);
    return {file, bytes: png.length};
  }

  async key(serial: string, keys: string[]): Promise<void> {
    const codes = keys.map(k => {
      const code = KEYS[k.toLowerCase()] ?? Number(k);
      if (!Number.isInteger(code)) throw new AndroidError(`unknown key: ${k}`, `known: ${Object.keys(KEYS).join(', ')} or a keycode number`);
      return code;
    });
    await this.shell(serial, codes.map(c => `input keyevent ${c}`).join('; '));
  }

  async reverse(serial: string, ports: number[]): Promise<number[]> {
    for (const p of ports) await this.adb(['reverse', `tcp:${p}`, `tcp:${p}`], serial, {timeoutMs: 10_000});
    return this.reverseList(serial);
  }

  /** Forwards a free host port to `remote` on the device (`tcp:<port>`, `localabstract:<name>`); returns the host port. */
  async forward(serial: string, remote: string): Promise<number> {
    const r = await this.adb(['forward', 'tcp:0', remote], serial, {timeoutMs: 10_000});
    const port = Number(r.stdout.trim());
    if (r.code !== 0 || !port) throw new AndroidError(`adb forward to ${remote} failed: ${(r.stderr || r.stdout).trim()}`);
    return port;
  }

  async unforward(serial: string, port: number): Promise<void> {
    await this.adb(['forward', '--remove', `tcp:${port}`], serial, {timeoutMs: 10_000});
  }

  async reverseList(serial: string): Promise<number[]> {
    const r = await this.adb(['reverse', '--list'], serial, {timeoutMs: 10_000});
    return [...r.stdout.matchAll(/tcp:(\d+)\s+tcp:\d+/g)].map(m => Number(m[1])).sort((a, b) => a - b);
  }

  /**
   * Frames the app rendered since the last reset (count, janky share, frame time percentiles) and its memory.
   * `reset` starts a new window — measure an interaction by resetting before it and reading after.
   */
  async perf(serial: string, pkg: string, reset = false): Promise<PerfReport> {
    if (reset) {
      await this.shell(serial, `dumpsys gfxinfo ${pkg} reset`, 20_000);
      return {reset: true};
    }
    const [gfx, mem] = await Promise.all([this.shell(serial, `dumpsys gfxinfo ${pkg}`, 20_000), this.shell(serial, `dumpsys meminfo ${pkg} | grep -E "TOTAL PSS|TOTAL:"`, 20_000)]);
    const num = (re: RegExp) => {
      const m = re.exec(gfx);
      return m ? Number(m[1]) : undefined;
    };
    const pss = /TOTAL PSS:\s*(\d+)/.exec(mem)?.[1] ?? /TOTAL:\s*(\d+)/.exec(mem)?.[1];
    const frames = num(/Total frames rendered:\s*(\d+)/);
    // With no frames the percentiles are the top bucket of an empty histogram (4950 ms), not a measurement.
    const pct = (re: RegExp) => (frames === 0 ? undefined : num(re));
    return {
      frames,
      janky: num(/Janky frames:\s*\d+\s*\(([\d.]+)%\)/),
      p50: pct(/50th percentile:\s*(\d+)ms/),
      p90: pct(/90th percentile:\s*(\d+)ms/),
      p99: pct(/99th percentile:\s*(\d+)ms/),
      memoryMb: pss ? Math.round(Number(pss) / 1024) : undefined,
    };
  }

  /** Phones advertising wireless debugging on this network (adb's own mDNS discovery). */
  async mdnsServices(): Promise<MdnsService[]> {
    const r = await this.adb(['mdns', 'services'], undefined, {timeoutMs: 10_000});
    return parseMdnsServices(r.stdout);
  }

  async pair(host: string, port: number, code: string): Promise<void> {
    const r = await this.adb(['pair', `${host}:${port}`, code], undefined, {timeoutMs: 30_000});
    const out = `${r.stdout}\n${r.stderr}`.trim();
    if (!paired(out)) throw new AndroidError(`pairing with ${host}:${port} failed: ${out.split('\n').pop()}`, 'the code is valid while the phone shows it; pair again');
  }

  /**
   * Connects to a paired phone: adb may have connected on its own (it watches mDNS); otherwise the phone's
   * connect service on the same address is used. Answers the serial adb lists.
   */
  async connectPaired(host: string, timeoutMs = 30_000): Promise<string> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const online = (await this.devices()).find(d => d.state === 'device' && d.serial.includes(host));
      if (online) return online.serial;
      const svc = (await this.mdnsServices()).find(s => s.type === 'connect' && s.host === host);
      if (svc) {
        const r = await this.adb(['connect', `${svc.host}:${svc.port}`], undefined, {timeoutMs: 20_000});
        if (connected(`${r.stdout}\n${r.stderr}`)) return `${svc.host}:${svc.port}`;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new AndroidError(`paired with ${host}, but it does not offer a connection`, 'keep Wireless debugging on, on the same network, and try pair again');
  }

  /**
   * Starts the platform trace for the app (atrace: graphics, views, input, activities, the runtime, windows,
   * resources). CPU scheduling is left out: it multiplies the trace tenfold for little an app developer reads.
   */
  async traceStart(serial: string, pkg: string): Promise<void> {
    const r = await this.adb(['shell', 'atrace', '--async_start', '-b', '16384', '-a', pkg, 'gfx', 'view', 'input', 'am', 'dalvik', 'wm', 'res'], serial, {timeoutMs: 20_000});
    if (r.code !== 0) throw new AndroidError(`atrace did not start: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  }

  /** Stops the trace and sums it up for the app's process. */
  async traceStop(serial: string, pkg: string): Promise<TraceSummary & {pid?: number}> {
    const r = await this.adb(['exec-out', 'atrace', '--async_stop', '-a', pkg], serial, {timeoutMs: 60_000});
    const pid = Number((await this.shell(serial, `pidof ${pkg}`).catch(() => '')).trim().split(/\s+/)[0]);
    if (!pid) return {ms: 0, threads: [], long: [], longMs: 16};
    // Thread names from the process itself: the trace has `<...>` for some of them.
    const list = await this.shell(serial, `for t in /proc/${pid}/task/*; do echo \${t##*/} $(cat $t/comm); done`).catch(() => '');
    const names = new Map(list.split('\n').flatMap(l => {
      const m = /^(\d+) (.+)$/.exec(l.trim());
      return m ? [[Number(m[1]), m[2]!.trim()] as [number, string]] : [];
    }));
    return {...summarizeAtrace(r.stdout, pid, {names}), pid};
  }

  async info(serial: string): Promise<Record<string, string>> {
    const props = await this.shell(serial, 'getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop ro.product.cpu.abi; wm size; wm density; df -k /data | tail -1; echo "transition $(settings get global transition_animation_scale)"');
    const [model = '', release = '', sdk = '', abi = '', ...rest] = props.split('\n');
    const size = rest.find(l => /size:/.test(l))?.split(': ').pop() ?? '';
    const density = rest.filter(l => /density:/.test(l)).pop()?.split(': ').pop() ?? '';
    const df = rest.find(l => /\d+\s+\d+\s+\d+/.test(l))?.trim().split(/\s+/);
    const freeMb = df && df[3] ? String(Math.round(Number(df[3]) / 1024)) : '';
    // What React Native reads as reduced motion: the transition scale at 0 (unset is 1).
    const transition = rest.find(l => l.startsWith('transition '))?.slice('transition '.length).trim();
    const reduceMotion = transition && transition !== 'null' ? (Number(transition.replace(',', '.')) === 0 ? 'on' : 'off') : 'off';
    return {model, android: release, sdk, abi, size, density, freeDataMb: freeMb, reduceMotion};
  }
}

/**
 * Launch arguments as `am start` extras, typed the way an activity reads them: `true`/`false` a boolean, a whole
 * number an int (a long past 32 bits), a decimal a float, anything else a string.
 */
export const intentExtras = (extras?: Record<string, string>): string => {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return Object.entries(extras ?? {})
    .map(([k, v]) => {
      const flag = /^(true|false)$/.test(v) ? '--ez' : /^-?\d+$/.test(v) ? (Math.abs(Number(v)) <= 2147483647 ? '--ei' : '--el') : /^-?\d*\.\d+$/.test(v) ? '--ef' : '--es';
      return `${flag} ${q(k)} ${q(v)}`;
    })
    .join(' ');
};
