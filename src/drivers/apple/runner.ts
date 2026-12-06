// Host side of the Apple runner: builds the XCUITest bundle once per platform and source hash (a cache under
// ~/Library/Caches/pitbox, shared by every daemon on the Mac: util/cache.ts), runs it with `xcodebuild test-without-building`, and talks to it over one TCP
// connection. A simulator shares the Mac's network, so the runner's port is reached directly on 127.0.0.1; on a
// physical device the runner is signed with the Mac's Apple Development team and its port is reached through usbmuxd.

import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {gcVersions, markInUse, withBuildLock} from '../../util/cache.ts';
import {pitboxHome} from '../../lease/lease.ts';
import {freePort, tcpOpen} from '../../util/net.ts';
import {run} from '../../util/proc.ts';
import type {AppleDriver, SimKind, Simulator} from './driver.ts';
import {AppleError} from './error.ts';
import {deviceError, deviceHint, isPhysical, pickTeam, profileExpiry, readSigningIdentities, teamSuffix} from './physical.ts';
import {runnerSources, sourceHash, xcodeVersion} from './tools.ts';
import {muxConnect} from './usbmux.ts';
import {hid, hidChord, hidTap} from './hid.ts';
import {writeWhole} from '../../util/files.ts';

/** Must match `runnerVersion` in runners/apple/Runner/Commands.swift. */
export const RUNNER_VERSION = 16;

const DESTINATIONS: Record<SimKind, string> = {phone: 'iOS Simulator', foldable: 'iOS Simulator', tablet: 'iOS Simulator', tv: 'tvOS Simulator', xr: 'visionOS Simulator', watch: 'watchOS Simulator'};

type Built = {xctestrun: string; built: boolean; ms: number; team?: string};

/** One build per platform and source hash for the daemon's life: a failed build is not retried on every call. */
const builds = new Map<string, Promise<Built>>();

type ReverseRelay = {back: number; ports: number[]; idle: Set<net.Socket>; opening: number; closed: boolean};

/** Idle connections the Mac keeps open to a physical device's relay: as many app connections can start at once. */
const REVERSE_POOL = 4;

/** A signed build is made again when its provisioning profile has less than this left (a Personal Team's lasts 7 days). */
const PROFILE_MARGIN_MS = 24 * 3600_000;

/**
 * The runner for a physical iPhone or iPad: signed with the team that can sign here (`apple.team`, or the only one
 * with an Apple Development certificate), its ids made the team's own, the device registered with the team. One
 * build per team and device; made again when its profile is about to run out.
 */
export const buildDeviceRunner = async (udid: string, configuredTeam?: string): Promise<Built> => {
  const team = pickTeam(await readSigningIdentities(), configuredTeam);
  const key = `device:${team}:${udid}:${sourceHash(runnerSources())}`;
  const cached = builds.get(key);
  if (cached) {
    const b = await cached.catch(() => undefined);
    if (b && (await runnerExpires(b.xctestrun)) > Date.now() + PROFILE_MARGIN_MS) return b;
    builds.delete(key);
  }
  const b = build('phone', {team, udid});
  builds.set(key, b);
  return b;
};

/** When the signed runner app next to an .xctestrun stops launching (its profile's end); 0 when unknown. */
const runnerExpires = async (xctestrun: string): Promise<number> => {
  const products = path.dirname(xctestrun);
  const dir = fs.readdirSync(products).find(d => /-iphoneos$/.test(d));
  const app = dir ? fs.readdirSync(path.join(products, dir)).find(f => f.endsWith('-Runner.app')) : undefined;
  return (app ? await profileExpiry(path.join(products, dir!, app)) : undefined) ?? 0;
};

/** The runner app's bundle id: the simulators' own, or the team's on a device. */
export const runnerBundleId = (team?: string) => (team ? `dev.pitbox.runner${teamSuffix(team)}.xctrunner` : RUNNER_BUNDLE_ID);

/** Builds (or finds in the cache) the runner for a simulator kind; returns its .xctestrun file. */
export const buildRunner = (kind: SimKind): Promise<Built> => {
  const key = `${kind === 'tablet' || kind === 'foldable' ? 'phone' : kind}:${sourceHash(runnerSources())}`;
  let b = builds.get(key);
  if (!b) {
    b = build(kind);
    builds.set(key, b);
  }
  return b;
};

const build = async (kind: SimKind, device?: {team: string; udid: string}): Promise<Built> => {
  const t0 = Date.now();
  const destination = device ? `iOS-${device.team}-${device.udid}` : DESTINATIONS[kind];
  const src = runnerSources();
  if (!fs.existsSync(path.join(src, 'PitboxRunner.xcodeproj'))) throw new AppleError(`runner sources missing: ${src}`);
  const xcode = await xcodeVersion();
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'pitbox', 'apple-runner');
  const version = `${sourceHash(src)}-${xcode}`;
  const dir = path.join(cache, version, destination.replace(/\s+/g, '-'));
  const find = () => {
    const products = path.join(dir, 'Build', 'Products');
    return fs.existsSync(products) ? fs.readdirSync(products).find(f => f.endsWith('.xctestrun')) : undefined;
  };
  // Marked before anything else: another daemon's GC then leaves this version alone for as long as this one runs.
  markInUse(path.join(cache, version));
  // Builds of older runner sources or another Xcode (hundreds of MB each) go once nobody uses them; another
  // daemon, of another project or pitbox version, may be running its runner from one right now.
  gcVersions(cache, version);
  // Two daemons building into one derived data folder corrupt it: the second waits and finds the build done.
  return withBuildLock(cache, version, async () => {
    const existing = find();
    if (existing) {
      const xctestrun = path.join(dir, 'Build', 'Products', existing);
      if (!device || (await runnerExpires(xctestrun)) > Date.now() + PROFILE_MARGIN_MS) return {xctestrun, built: false, ms: Date.now() - t0, ...(device ? {team: device.team} : {})};
      // Its profile runs out: signed again from scratch, so Xcode fetches a fresh one.
      fs.rmSync(dir, {recursive: true, force: true});
    }
    const built = await buildInto(dir, src, destination, find, t0, device);
    return device ? {...built, team: device.team} : built;
  });
};

/** xcodebuild's settings for a runner signed by a team for one device; ad hoc (`-`) for simulators. */
export const signingArgs = (device?: {team: string; udid: string}): string[] =>
  device
    ? ['-destination', `id=${device.udid}`, '-allowProvisioningUpdates', '-allowProvisioningDeviceRegistration', 'CODE_SIGN_STYLE=Automatic', `DEVELOPMENT_TEAM=${device.team}`, 'CODE_SIGN_IDENTITY=Apple Development', `PITBOX_ID_SUFFIX=${teamSuffix(device.team)}`]
    : ['CODE_SIGN_IDENTITY=-'];

const buildInto = async (dir: string, src: string, destination: string, find: () => string | undefined, t0: number, device?: {team: string; udid: string}): Promise<Built> => {
  fs.mkdirSync(dir, {recursive: true});
  const r = await run(
    'xcodebuild',
    ['build-for-testing', '-project', path.join(src, 'PitboxRunner.xcodeproj'), '-scheme', 'PitboxRunner', ...(device ? [] : ['-destination', `generic/platform=${destination}`]), '-derivedDataPath', dir, '-quiet', ...signingArgs(device)],
    {timeoutMs: 900_000},
  );
  const file = find();
  if (r.code !== 0 || !file) {
    const errors = [...new Set(`${r.stdout}\n${r.stderr}`.split('\n').filter(l => /^\S.*error:/.test(l)).map(l => l.replace(`${src}/`, '')))];
    const why = errors.slice(0, 3).join('\n') || r.stderr.trim().split('\n').slice(-3).join('\n');
    const where = device ? 'the device' : destination;
    throw new AppleError(`runner build failed for ${where}:\n${why}`, /platform.*not installed|Unable to find a destination/i.test(r.stderr) && !device ? `install the ${destination} runtime in Xcode › Settings › Components` : deviceHint(`${r.stdout}\n${r.stderr}`));
  }
  return {xctestrun: path.join(dir, 'Build', 'Products', file), built: true, ms: Date.now() - t0};
};

type Pending = {resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout};

/** What a start without xcodebuild needs from a build: the runner app and the environment xcodebuild would give it. */
export type DirectPlan = {app: string; env: Record<string, string>};

/**
 * The runner app and its test environment from an .xctestrun (as JSON: `plutil -convert json`), with xcodebuild's
 * placeholders filled in: `__TESTROOT__` (the folder of the .xctestrun) and `__PLATFORMS__` (Xcode's platforms).
 * Undefined when the file names no test host.
 */
export const directPlan = (xctestrun: unknown, testRoot: string, developerDir: string): DirectPlan | undefined => {
  const doc = xctestrun as Record<string, {TestHostPath?: string; TestingEnvironmentVariables?: Record<string, string>}>;
  const target = doc.PitboxRunner ?? Object.entries(doc).find(([k]) => !k.startsWith('__'))?.[1];
  if (!target?.TestHostPath) return undefined;
  const fill = (v: string) => v.replaceAll('__TESTROOT__', testRoot).replaceAll('__PLATFORMS__', path.posix.join(developerDir, 'Platforms'));
  const env = Object.fromEntries(Object.entries(target.TestingEnvironmentVariables ?? {}).map(([k, v]) => [k, fill(String(v))]));
  return {app: fill(target.TestHostPath), env};
};

/**
 * Whether the runner can start without xcodebuild, launched by simctl like any app: XCTest then finds the test
 * bundle inside the runner app on its own. An iOS or iPadOS simulator from iOS 17 on; the other platforms keep
 * xcodebuild.
 */
export const startsDirect = (sim: {kind: SimKind; os: string}): boolean => {
  const version = (name: string) => Number(new RegExp(`^${name} (\\d+)`).exec(sim.os)?.[1] ?? 0);
  if (sim.kind === 'phone' || sim.kind === 'tablet' || sim.kind === 'foldable') return version('iOS') >= 17;
  // Measured on 27: 2.0 s instead of 2.5 on tvOS, 1.1 s instead of 3.4 on watchOS. visionOS's runner launched so
  // never answers (xcodebuild sets up something it needs): it keeps xcodebuild.
  if (sim.kind === 'tv') return version('tvOS') >= 26;
  if (sim.kind === 'watch') return version('watchOS') >= 26;
  return false;
};

/** Builds whose start without xcodebuild failed once: the daemon starts them with xcodebuild from then on. */
const directFailed = new Set<string>();

/** Whether two installs of the runner app hold the same code: its executable and its test bundle's. */
export const sameRunner = (a: string, b: string): boolean => {
  const files = (app: string) => {
    const name = path.basename(app, '.app');
    return [path.join(app, name), path.join(app, 'PlugIns', 'PitboxRunner.xctest', 'PitboxRunner'), path.join(app, 'Info.plist')];
  };
  const [x, y] = [files(a), files(b)];
  try {
    return x.every((f, i) => {
      const [p, q] = [fs.statSync(f), fs.statSync(y[i]!)];
      return p.size === q.size && fs.readFileSync(f).equals(fs.readFileSync(y[i]!));
    });
  } catch {
    return false;
  }
};

let developerDir: Promise<string> | undefined;

/**
 * A runner a stopping daemon left running for the next one on the simulator: its port and the build it runs. Kept
 * in a file per simulator under PITBOX_HOME, so the next daemon, of any project on the Mac, finds it.
 */
export type KeptRunner = {port: number; xctestrun: string; version: number; at: number; token: string};

export const keptRunnerFile = (udid: string) => path.join(pitboxHome(), 'runners', `${udid}.json`);

/** The runner left on the simulator, taken: the record goes whether or not the runner is still there. */
export const takeKeptRunner = (udid: string): KeptRunner | undefined => {
  const file = keptRunnerFile(udid);
  // Taken by a rename: of two daemons starting at once on one simulator, only one gets the record.
  const taken = `${file}.taken-${process.pid}`;
  let text: string;
  try {
    fs.renameSync(file, taken);
    text = fs.readFileSync(taken, 'utf8');
  } catch {
    return undefined;
  } finally {
    fs.rmSync(taken, {force: true});
  }
  try {
    const kept = JSON.parse(text) as KeptRunner;
    return Number.isInteger(kept.port) && typeof kept.xctestrun === 'string' && typeof kept.token === 'string' ? kept : undefined;
  } catch {
    return undefined;
  }
};

/** It holds the runner's token: readable by this user only. */
export const keepRunner = (udid: string, kept: KeptRunner) => {
  writeWhole(keptRunnerFile(udid), JSON.stringify(kept), {mode: 0o600});
};

/**
 * What to tell the agent about a runner from its `info`. On visionOS XCUITest waits for the app's animations to end
 * before and after every event, and an open system menu never stops animating: the runner turns that wait off
 * through XCUITest's own (not public) switch. A runner whose XCUITest lost the switch says so, and every press into
 * a menu would otherwise time out a minute later with nothing to explain it.
 */
export const runnerNotice = (info: {platform?: string; animationWaitOff?: boolean}): string | undefined =>
  info.platform === 'visionos' && info.animationWaitOff === false
    ? "this Xcode's XCUITest no longer lets pitbox skip its wait for animations: a press into a system menu (or anything that keeps animating) waits a minute and can time out — use the menu's effect through the app, or an older Xcode"
    : undefined;

/**
 * The error of a runner started from sources of another version than this host's: the host's build (`dist`) is older
 * or newer than the runner sources beside it, as when the sources moved on and the host was not built again. The two
 * then disagree about what a command does (a host that does not wait for a field's focus with a runner that counts on
 * it types into the wrong field), so the runner is refused rather than driven. Undefined when the versions match, or
 * when the runner did not say (the next call fails on its own then).
 */
export const runnerMismatch = (version: number | undefined): {error: string; hint: string} | undefined =>
  version === undefined || version === RUNNER_VERSION
    ? undefined
    : {
        error: `the UI runner answers as version ${version}, and this pitbox speaks version ${RUNNER_VERSION}: its build is ${version > RUNNER_VERSION ? 'older' : 'newer'} than the runner sources it built the runner from`,
        hint: 'build this pitbox again (`yarn build` in its checkout) or run a released one, then restart the daemon',
      };

/** The runner app's bundle id on the simulator (`PRODUCT_BUNDLE_IDENTIFIER` of the UI test target + `.xctrunner`). */
export const RUNNER_BUNDLE_ID = 'dev.pitbox.runner.xctrunner';

/**
 * Clears what an earlier runner left on the simulator before a new one starts. `xcodebuild test-without-building`
 * installs the runner app again and launches it; while a runner of an earlier xcodebuild still runs there (one
 * stopped a moment ago and still on its way out, one left by a daemon that is gone), the install's termination of
 * the old process takes the new one with it, and xcodebuild reports "Test crashed with signal kill before
 * establishing connection" — a start that fails once and works on the next call.
 */
export const clearStaleRunner = async (driver: Pick<AppleDriver, 'stop'>, udid: string, child?: ChildProcess, runnerId = RUNNER_BUNDLE_ID): Promise<void> => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>(r => child.once('exit', () => r()));
    child.kill();
    // xcodebuild ends its runner on SIGTERM; one that hangs on to it is killed outright.
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
  }
  await driver.stop(udid, runnerId).catch(() => undefined);
};

/** Keys whose meaning the runner keeps on visionOS: home (the Digital Crown), enter and del into a text field. */
const RUNNER_KEYS = new Set([3, 66, 67]);

/** Simulators pitbox turned off upright: their tree's points are not the digitizer's (the next `rotate 0` undoes it). */
const turned = new Set<string>();

/** iOS's shell, where its alerts are read: a press there names the button, and the runner presses it by name. */
const SHELL = 'com.apple.springboard';

/**
 * Whether a tap goes in through the simulator's digitizer: on an iPhone or iPad (a foldable's screens are not its
 * device type's one), not on a button of the shell's alerts, and only while the app's points are the upright
 * screen's — the device not turned by pitbox and the app's last frame taller than wide.
 */
export const tapsByHardware = (kind: SimKind | undefined, window: unknown, turnedByPitbox: boolean, frame: [number, number] | undefined): boolean =>
  (kind === 'phone' || kind === 'tablet') && window !== SHELL && !turnedByPitbox && !!frame && frame[0] > 0 && frame[0] <= frame[1];

/** Commands the runner answers itself, without attaching to an app. */
const RUNNER_ONLY = new Set(['ping', 'shutdown']);

/**
 * How long a runner call may take. The first call into an app attaches XCUITest to it, which takes seconds — on
 * visionOS, up to a minute — so an app command gets at least that. A ping or a shutdown touches no app and keeps
 * its own limit: a wedged runner must not hold up a stop, a release or a takeover for minutes.
 */
export const callLimit = (cmd: string, timeoutMs: number, answered: boolean): number =>
  RUNNER_ONLY.has(cmd) ? timeoutMs : Math.max(timeoutMs, answered ? 30_000 : 120_000);

/**
 * The simulator's screen as a downscaled JPEG, taken by simctl from outside the runner (which may be busy holding a
 * finger down). On visionOS this is the whole view a person sees, the room with every window in it, not one window.
 */
export const simulatorShot = async (driver: Pick<AppleDriver, 'screenshot'>, udid: string, file: string, maxSide = 1280): Promise<string> => {
  const png = `${file}.png`;
  await driver.screenshot(udid, png);
  const r = await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', '-Z', String(maxSide), png, '--out', file], {timeoutMs: 30_000});
  fs.rmSync(png, {force: true});
  if (r.code !== 0) throw new AppleError(`screenshot conversion failed: ${r.stderr.trim().split('\n').pop()}`);
  return file;
};

export class AppleRunner {
  readonly udid: string;
  /** XCUITest keeps no finger down between calls: a held swipe is held by the runner and the image taken here. */
  readonly holdsSwipes = true;
  /** `idle` compares two trees (Commands.swift): quiet means the screen stood still. */
  readonly settlesByTrees = true;
  /** On iOS `text` waits for the field to take keyboard focus itself (`DeviceUi.fill`). */
  get waitsForFocus() {
    return this.#kind === 'phone' || this.#kind === 'tablet' || this.#kind === 'foldable';
  }
  /**
   * On iOS `text` types into the field holding the keyboard focus, which `focus` reports (`hasKeyboardFocus`): a fill
   * waits for its field to hold it (`DeviceUi.fill`). visionOS reports no keyboard focus; tvOS has no touch.
   */
  get typesIntoFocus() {
    return this.waitsForFocus;
  }
  /** Told once with the next action's answer (`DeviceUi`). */
  readonly notices: string[] = [];
  /** The app the runner reads and drives when it is in front (the system shell otherwise). */
  #bundleId?: string;
  get app() {
    return this.#bundleId;
  }
  readonly #driver: AppleDriver;
  #child?: ChildProcess;
  #kind?: SimKind;
  /** The app's frame in its last tree (width, height): wider than tall when its points are turned. */
  #frame?: [number, number];
  /** A hardware tap failed once: the rest go through XCUITest (said once, in `notices`). */
  #hidFailed = false;
  #socket?: net.Socket;
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  #starting?: Promise<void>;
  /** Whether a command has come back since the runner started. */
  #answered = false;
  /** Whether the running runner was launched by simctl (no xcodebuild to end: the app is terminated instead). */
  #direct = false;
  /** How the last start went, for the agent-facing timing and the tests. */
  lastStart?: {how: 'simctl' | 'xcodebuild' | 'kept'; ms: number; fallback?: string};
  /** The build the running runner came from, for the record a stopping daemon leaves. */
  #xctestrun?: string;
  #port?: number;
  /**
   * The secret every request carries, given to the runner at its start: its port is open to every process on the
   * Mac (a simulator) or to every app on the device's loopback (a physical one), and it drives the whole UI.
   */
  #token = crypto.randomBytes(16).toString('hex');
  /** Whether the device is a physical one: its runner is signed by a team and reached through usbmuxd. */
  #physical = false;
  /** The runner app's bundle id on this device (a team's own on a physical one). */
  #runnerId = RUNNER_BUNDLE_ID;
  /** The Mac's ports on a physical device's loopback: the relayed ones and the idle connections that carry them. */
  #reverse?: ReverseRelay;

  /** The Mac's ports this runner relays on the device's loopback (a physical device's; none on a simulator). */
  get reversed(): number[] {
    return this.#reverse && !this.#reverse.closed ? this.#reverse.ports : [];
  }

  /**
   * Makes the Mac's `ports` reachable on a physical device's 127.0.0.1, as `adb reverse` does on Android: the runner
   * listens there and pairs each app connection with one of a few connections the Mac keeps open to it through
   * usbmuxd (Reverse.swift). Answers the ports relayed now. A simulator shares the Mac's network: nothing to do.
   */
  async reverse(ports: number[]): Promise<number[]> {
    if (!ports.length) return this.reversed;
    await this.start();
    if (!this.#physical) return [];
    const r = await this.call<{ports: number[]; back: number; failed?: string[]}>('reverse', {ports, back: this.#reverse?.back ?? (await freePort())});
    if (!this.#reverse || this.#reverse.closed) this.#reverse = {back: r.back, ports: r.ports, idle: new Set(), opening: 0, closed: false};
    this.#reverse.back = r.back;
    this.#reverse.ports = r.ports;
    this.#fillReverse();
    if (r.failed?.length) throw new AppleError(`could not relay every port to the device: ${r.failed.join('; ')}`, 'another app on the device may listen on that port');
    return r.ports;
  }

  /** Keeps a few idle connections open to the runner's back port; each one is used once. */
  #fillReverse() {
    const rv = this.#reverse;
    if (!rv || rv.closed) return;
    while (rv.idle.size + rv.opening < REVERSE_POOL) {
      rv.opening++;
      muxConnect(this.udid, rv.back).then(
        sock => {
          rv.opening--;
          if (rv.closed) return void sock.destroy();
          rv.idle.add(sock);
          this.#awaitPairing(rv, sock);
        },
        () => {
          rv.opening--;
          // The runner is gone or restarting: tried again shortly, while this relay stands.
          if (!rv.closed) setTimeout(() => this.#fillReverse(), 1000).unref();
        },
      );
    }
  }

  /** An idle connection: the runner names the Mac port on its first line, and from then on it is that port's. */
  #awaitPairing(rv: ReverseRelay, sock: net.Socket) {
    let head = Buffer.alloc(0);
    const gone = () => {
      if (!rv.idle.delete(sock)) return;
      if (!rv.closed) setTimeout(() => this.#fillReverse(), 200).unref();
    };
    const onData = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      const k = head.indexOf(10);
      if (k < 0) return;
      sock.off('data', onData);
      sock.off('close', gone);
      sock.pause();
      rv.idle.delete(sock);
      this.#fillReverse();
      const port = Number(head.subarray(0, k).toString());
      const rest = head.subarray(k + 1);
      const out = net.connect(port, '127.0.0.1');
      out.setNoDelay(true);
      out.once('connect', () => {
        if (rest.length) out.write(rest);
        sock.pipe(out);
        out.pipe(sock);
        sock.resume();
      });
      out.on('error', () => sock.destroy());
      sock.on('error', () => out.destroy());
    };
    sock.on('data', onData);
    sock.on('close', gone);
    sock.on('error', () => undefined);
  }

  #closeReverse() {
    const rv = this.#reverse;
    if (!rv) return;
    rv.closed = true;
    for (const s of rv.idle) s.destroy();
    rv.idle.clear();
    this.#reverse = undefined;
  }

  constructor(driver: AppleDriver, udid: string, bundleId?: string) {
    this.#driver = driver;
    this.udid = udid;
    this.#bundleId = bundleId;
  }

  get alive() {
    return !!this.#socket && !this.#socket.destroyed;
  }

  start(): Promise<void> {
    if (this.alive) return Promise.resolve();
    this.#starting ??= this.#start().finally(() => (this.#starting = undefined));
    return this.#starting;
  }

  async #start() {
    const old = this.#child;
    this.#teardown(false);
    this.#answered = false;
    const sim = (await this.#driver.simulators()).find(s => s.udid === this.udid);
    if (this.#stopped) throw new AppleError(`runner for ${this.udid} was stopped while it started`);
    if (!sim || sim.state !== 'Booted') throw new AppleError(sim && isPhysical(sim) ? `device ${this.udid} is not connected` : `simulator ${this.udid} is not booted`, sim && isPhysical(sim) ? 'connect it by cable (or on the same network with "Connect via network" on in Xcode › Devices)' : undefined);
    this.#kind = sim.kind;
    const physical = isPhysical(sim);
    this.#physical = physical;
    if (physical) await this.#checkUnlocked();
    const built = physical ? await buildDeviceRunner(this.udid, this.#driver.signingTeam) : await buildRunner(sim.kind);
    const {xctestrun} = built;
    this.#runnerId = runnerBundleId(built.team);
    // A runner the last daemon left here, of this build and still answering, is taken over instead of started.
    const kept = physical ? undefined : takeKeptRunner(this.udid);
    if (kept && !old && kept.xctestrun === xctestrun && kept.version === RUNNER_VERSION && (await tcpOpen(kept.port, '127.0.0.1', 500))) {
      const t0 = Date.now();
      const own = this.#token;
      this.#token = kept.token;
      await this.#connect(kept.port).catch(() => undefined);
      if (this.alive && (await this.call<{version?: number}>('ping', {}, 3000).catch(() => ({version: undefined}))).version === RUNNER_VERSION) {
        this.#direct = true;
        this.#xctestrun = xctestrun;
        this.#port = kept.port;
        this.lastStart = {how: 'kept', ms: Date.now() - t0};
        return this.#afterStart();
      }
      this.#teardown(false);
      this.#token = own;
    }
    await clearStaleRunner(this.#driver, this.udid, old, this.#runnerId);
    const port = await freePort();
    // xcodebuild boots a shut-down destination: a runner stopped meanwhile (the simulator given back) never starts.
    if (this.#stopped) throw new AppleError(`runner for ${this.udid} was stopped while it started`);
    const t0 = Date.now();
    let fallback: string | undefined;
    // Without xcodebuild the runner answers in under half the time: no xcodebuild start, no install of the
    // runner on every start, no launch held while Xcode's tools attach to it. Any failure falls back to xcodebuild.
    if (!physical && AppleRunner.direct && startsDirect(sim) && !directFailed.has(`${xctestrun}|${sim.runtime}`)) {
      fallback = await this.#startDirect(xctestrun, port).then(
        () => undefined,
        (e: Error) => e.message,
      );
      if (fallback === undefined) {
        this.lastStart = {how: 'simctl', ms: Date.now() - t0};
        return this.#afterStart();
      }
      if (this.#stopped) throw new AppleError(`runner for ${this.udid} was stopped while it started`);
      directFailed.add(`${xctestrun}|${sim.runtime}`);
      this.#teardown();
      await clearStaleRunner(this.#driver, this.udid);
    }
    const child = spawn('xcodebuild', ['test-without-building', '-xctestrun', xctestrun, '-destination', `id=${this.udid}`, '-only-testing:PitboxRunner/RunnerTests/testServe'], {
      env: {...process.env, TEST_RUNNER_PITBOX_PORT: String(port), TEST_RUNNER_PITBOX_TOKEN: this.#token},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.#child = child;
    let output = '';
    const keep = (d: Buffer) => {
      output = (output + d.toString()).slice(-4000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    let exited = false;
    child.on('exit', () => {
      exited = true;
      // An xcodebuild that ends after a newer one took its place leaves the newer connection alone.
      if (this.#child === child) this.#teardown();
    });
    const deadline = Date.now() + 180_000;
    while (!this.alive) {
      if (this.#stopped) {
        this.#teardown();
        throw new AppleError(`runner for ${this.udid} was stopped while it started`);
      }
      if (exited) throw new AppleError(`runner exited before it answered: ${output.trim().split('\n').filter(l => /error|fail/i.test(l)).slice(-3).join(' ') || output.trim().split('\n').slice(-2).join(' ')}`, physical ? deviceHint(output) : undefined);
      if (Date.now() > deadline) {
        this.#teardown();
        throw new AppleError('runner did not start in 180s', output.trim().split('\n').slice(-3).join(' '));
      }
      await this.#connect(port).catch(() => new Promise(r => setTimeout(r, 400)));
    }
    this.lastStart = {how: 'xcodebuild', ms: Date.now() - t0, ...(fallback ? {fallback} : {})};
    return this.#afterStart();
  }

  /** Starts with the runner, without xcodebuild: one start costs the dispatch of xcodebuild's test session. */
  static direct = process.env.PITBOX_RUNNER_XCODEBUILD !== '1';

  /**
   * Launches the runner app with simctl and the environment xcodebuild would give it; installs it first when the
   * simulator has none or another build of it. Throws when it does not answer, so xcodebuild takes over.
   */
  async #startDirect(xctestrun: string, port: number) {
    developerDir ??= run('xcode-select', ['-p'], {timeoutMs: 10_000}).then(r => r.stdout.trim());
    const conv = await run('plutil', ['-convert', 'json', '-o', '-', xctestrun], {timeoutMs: 10_000});
    const plan = conv.code === 0 ? directPlan(JSON.parse(conv.stdout), path.dirname(xctestrun), await developerDir) : undefined;
    if (!plan || !fs.existsSync(plan.app)) throw new AppleError('no runner app in the build');
    const installed = await this.#driver.appBundle(this.udid, RUNNER_BUNDLE_ID);
    if (!installed || !sameRunner(installed, plan.app)) await this.#driver.install(this.udid, plan.app);
    if (this.#stopped) throw new AppleError(`runner for ${this.udid} was stopped while it started`);
    const env: NodeJS.ProcessEnv = {...process.env, SIMCTL_CHILD_PITBOX_PORT: String(port), SIMCTL_CHILD_PITBOX_TOKEN: this.#token};
    for (const [k, v] of Object.entries(plan.env)) env[`SIMCTL_CHILD_${k}`] = v;
    const r = await run(this.#driver.xcrun, ['simctl', 'launch', '--terminate-running-process', this.udid, RUNNER_BUNDLE_ID], {env, timeoutMs: 60_000});
    if (r.code !== 0) throw new AppleError(`simctl launch failed: ${r.stderr.trim().split('\n').pop()}`);
    this.#direct = true;
    this.#xctestrun = xctestrun;
    this.#port = port;
    // The app is a process of the Mac: one that dies at launch (a missing framework) is seen gone at once.
    const pid = Number(/:\s*(\d+)/.exec(r.stdout)?.[1]);
    const gone = () => {
      if (!pid) return false;
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ESRCH';
      }
    };
    const deadline = Date.now() + AppleRunner.directTimeoutMs;
    while (!this.alive) {
      if (this.#stopped) throw new AppleError(`runner for ${this.udid} was stopped while it started`);
      if (gone()) throw new AppleError('the runner app exited before it answered');
      if (Date.now() > deadline) throw new AppleError(`the runner app did not answer in ${AppleRunner.directTimeoutMs / 1000}s`);
      await this.#connect(port).catch(() => new Promise(res => setTimeout(res, 100)));
    }
  }

  /** How long a runner launched by simctl gets to answer before xcodebuild starts it instead. */
  static directTimeoutMs = 30_000;

  /** A locked device lets nothing be launched or driven: said up front, not after xcodebuild's minutes of retries. */
  /** Points the runner at the app it reads and drives from the next command on (a remote host serves any app). */
  driveApp(bundleId?: string) {
    this.#bundleId = bundleId;
  }

  async #checkUnlocked() {
    const lock = await this.#driver.lockState(this.udid).catch(() => 'unlocked');
    if (lock !== 'unlocked') throw new AppleError(`device ${this.udid} is ${lock}`, 'unlock it and keep it awake while testing: Settings › Display & Brightness › Auto-Lock › Never');
  }

  async #afterStart() {
    const mismatch = runnerMismatch((await this.call<{version?: number}>('ping', {}, 10_000).catch(() => ({}) as {version?: number})).version);
    if (mismatch) {
      this.#teardown();
      throw new AppleError(mismatch.error, mismatch.hint);
    }
    const notice = runnerNotice(await this.call<{platform?: string; animationWaitOff?: boolean}>('info', {}, 30_000).catch(() => ({})));
    if (notice) this.notices.push(notice);
    if (this.#bundleId) await this.call('activate', {}, 30_000).catch(() => undefined);
  }

  /** Connects to the runner's port: the Mac's own for a simulator, the device's loopback through usbmuxd otherwise. */
  async #connect(port: number) {
    const s = this.#physical
      ? await muxConnect(this.udid, port)
      : await new Promise<net.Socket>((resolve, reject) => {
          const c = net.connect(port, '127.0.0.1');
          c.once('connect', () => resolve(c));
          c.once('error', e => {
            c.destroy();
            reject(e);
          });
        });
    s.setNoDelay(true);
    this.#socket = s;
    // Only the current connection's end fails the calls: an old one closing late must not fail the new one's.
    s.on('close', () => this.#socket === s && this.#fail(new AppleError('runner connection closed')));
    s.on('error', e => this.#socket === s && this.#fail(e));
    s.on('data', this.#lines());
  }

  /**
   * A reader of one connection's lines. Each connection keeps its own partial line: a reconnect's first answer is
   * never glued to the end of a line the old connection cut off, and a late chunk of an old one is never parsed.
   */
  #lines(): (d: Buffer) => void {
    let buffer = '';
    return d => {
      buffer += d.toString('utf8');
      let k: number;
      while ((k = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, k);
        buffer = buffer.slice(k + 1);
        this.#onLine(line);
      }
    };
  }

  #onLine(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const p = this.#pending.get(Number(msg.id));
    if (!p) return;
    this.#pending.delete(Number(msg.id));
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg);
    else p.reject(new AppleError(`runner: ${msg.error}`));
  }

  #fail(e: Error) {
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.#pending.clear();
    this.#socket = undefined;
  }

  /** Drops the connection and, unless the caller waits for it itself (`clearStaleRunner`), ends xcodebuild. */
  #teardown(kill = true) {
    // The relay lives in the runner: a new runner has none until it is asked again.
    this.#closeReverse();
    // Calls still waiting on this connection get no answer from it: they end now, not on their timeout.
    const socket = this.#socket;
    if (socket) this.#fail(new AppleError('runner connection closed'));
    socket?.destroy();
    this.#socket = undefined;
    if (kill && this.#child && this.#child.exitCode === null) this.#child.kill();
    this.#child = undefined;
    // A runner launched by simctl has no xcodebuild to take it along: the app itself is ended.
    if (kill && this.#direct) void this.#driver.stop(this.udid, this.#runnerId).catch(() => undefined);
    this.#direct = false;
  }

  async #simKind(): Promise<SimKind | undefined> {
    this.#kind ??= (await this.#driver.simulators()).find(s => s.udid === this.udid)?.kind;
    return this.#kind;
  }

  async call<T extends Record<string, unknown> = Record<string, unknown>>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    // A key on a headset goes in as the simulator's hardware keyboard, which the GameController framework (where a
    // visionOS app reads keys for its 3D content) and UIKit both see; XCUITest's typeKey reaches UIKit only.
    if (cmd === 'key' && !RUNNER_KEYS.has(Number(args.code)) && (await this.#simKind()) === 'xr') {
      const chord = hidChord(Number(args.code), Number(args.meta ?? 0));
      if (chord) {
        await hid(this.udid, ['key', chord]);
        return {} as T;
      }
    }
    if (cmd === 'tap' && (await this.#hardwareTap(args))) return {} as T;
    if (cmd === 'rotate') {
      const done = await this.#send<T>(cmd, args, timeoutMs);
      if (['0', 'auto'].includes(String(args.value))) turned.delete(this.udid);
      else turned.add(this.udid);
      return done;
    }
    if (cmd === 'tree') {
      const tree = await this.#send<T>(cmd, args, timeoutMs);
      const f = (tree as {frame?: unknown}).frame;
      this.#frame = Array.isArray(f) && f.length === 2 ? [Number(f[0]), Number(f[1])] : undefined;
      return tree;
    }
    if (cmd === 'swipe' && Number(args.hold) > 0 && typeof args.shot === 'string') {
      const {shot, ...rest} = args;
      await this.start();
      // The runner first finds what is under the start (a snapshot, up to half a second on visionOS), presses, drags
      // at the swipe's velocity and holds: the image is taken about halfway through the hold.
      const at = 500 + Number(args.duration ?? 300) + Number(args.hold) / 2;
      const image = new Promise<string | undefined>(r => setTimeout(r, at)).then(() => simulatorShot(this.#driver, this.udid, shot).catch(() => undefined));
      const [done, file] = await Promise.all([this.call<T>(cmd, rest, Math.max(timeoutMs, at + Number(args.hold) + 15_000)), image]);
      return (file ? {...done, shot: file} : done) as T;
    }
    return this.#send<T>(cmd, args, timeoutMs);
  }

  /**
   * A tap on an iPhone or iPad simulator goes in through its digitizer, as a finger's (25 ms against XCUITest's
   * 200 ms of synthesis): when the app's last tree was upright, so its points are the screen's. A turned app, a
   * button of the shell's alerts (pressed by name), a physical device or a helper that fails tap through the runner.
   */
  async #hardwareTap(args: Record<string, unknown>): Promise<boolean> {
    if (this.#hidFailed || this.#physical || !tapsByHardware(await this.#simKind(), args.window, turned.has(this.udid), this.#frame)) return false;
    const why = await hidTap(this.udid, Number(args.x), Number(args.y));
    if (!why) return true;
    this.notices.push(`a hardware tap did not go (${why}): taps go through XCUITest from now on`);
    this.#hidFailed = true;
    return false;
  }

  async #send<T extends Record<string, unknown>>(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    await this.start();
    const id = this.#nextId++;
    const socket = this.#socket;
    if (!socket) throw new AppleError('runner not connected');
    const limit = callLimit(cmd, timeoutMs, this.#answered);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new AppleError(`runner: ${cmd} timed out after ${limit} ms`));
      }, limit);
      this.#pending.set(id, {
        resolve: v => {
          this.#answered = true;
          resolve(v as T);
        },
        reject,
        timer,
      });
      socket.write(`${JSON.stringify({id, cmd, app: this.#bundleId, ...args, token: this.#token})}\n`);
    });
  }

  /** Given back: a start still under way (one begun at boot) ends instead of booting the simulator again. */
  #stopped = false;

  async stop() {
    this.#stopped = true;
    if (this.alive) await this.call('shutdown', {}, 3000).catch(() => undefined);
    this.#teardown();
  }

  /**
   * Leaves a runner launched by simctl running for the next daemon on the simulator (a restart, a version swap)
   * and lets go of it; one started by xcodebuild ends with this daemon as before.
   */
  async detach() {
    if (!this.alive || !this.#direct || !this.#xctestrun || !this.#port || this.#pending.size) return this.stop();
    this.#stopped = true;
    keepRunner(this.udid, {port: this.#port, xctestrun: this.#xctestrun, version: RUNNER_VERSION, at: Date.now(), token: this.#token});
    this.#direct = false;
    this.#teardown(false);
  }
}
