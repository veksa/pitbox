// Apple driver: iPhone, iPad, Apple TV, Apple Vision Pro and Apple Watch simulators through simctl, and physical
// iPhones and iPads paired with this Mac through devicectl (physical.ts): one list, one set of operations.
// The agent never calls xcrun itself; every operation it needs is here. Gaps of the simulator tooling are
// reported as unsupported, never emulated silently.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseStartDate} from '../../lease/lease.ts';
import {failureText, run, which, type RunResult} from '../../util/proc.ts';
import {tailLines} from '../../util/text.ts';

import {AppleError} from './error.ts';
import {appQuiet, forgetProbes, probeLibrary, probeSocket, rememberProbe, type AppQuiet, type ProbePlatform} from './probe.ts';
import {deviceError, isPhysical, PhysicalDevices, physicalUdid} from './physical.ts';
import {audioSettings, silenceArgs, simVolume, volumeArgs, volumeSpoken} from './sound.ts';
import {defaultsArgs, writeSimPrefs, type SimPref} from './simPrefs.ts';
import {logShowLevel} from './unifiedLog.ts';
import {keepsOverrides, notDisabled, simSlimList, slimSimulator, storeDir, unslimSimulator, watchLinkOff, type SimSlimOptions} from './slim.ts';

export type SimKind = 'phone' | 'foldable' | 'tablet' | 'tv' | 'xr' | 'watch';

export type Simulator = {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  os: string;
  kind: SimKind;
  available: boolean;
  deviceType?: string;
  /** What keeps a physical device from running tests (`Developer Mode is off`). */
  note?: string;
};

/** One screen of a simulator; a foldable has two, and only one is lit at a time. */
export type Display = {id: number; name: string; active: boolean; primary: boolean; width: number; height: number};

/** `devicectl device info displays -j` → its screens. */
export const parseDisplays = (json: unknown): Display[] => {
  const list = (json as {result?: {displays?: Record<string, unknown>[]}})?.result?.displays ?? [];
  return list.map(d => {
    const size = (d.nativeSize as number[] | undefined) ?? [];
    return {
      id: Number(d.displayId),
      name: String(d.name ?? ''),
      active: d.active === true && d.backlightState !== 'off',
      primary: d.primary === true,
      width: Number(size[0] ?? 0),
      height: Number(size[1] ?? 0),
    };
  });
};

/** `com.apple.CoreSimulator.SimRuntime.iOS-27-1` → `iOS 27.1`. */
export const runtimeName = (id: string): string => {
  // A runtime made for one device carries its model after the version: `iOS-27-2-iPhone19-4`.
  const m = /SimRuntime\.([a-zA-Z]+)-(\d+(?:-\d+)*)(?:-[A-Za-z][\w-]*)?$/.exec(id);
  return m ? `${m[1]} ${m[2]!.replace(/-/g, '.')}` : id;
};

/** The app that shows simulator windows: Simulator.app in Xcode 26 and before, DeviceHub.app from Xcode 27. */
export const simulatorWindowApp = (developerDir: string): string | undefined =>
  [path.join(developerDir, 'Applications', 'Simulator.app'), path.join(path.dirname(developerDir), 'Applications', 'DeviceHub.app')].find(p => fs.existsSync(p));

export const simKind = (runtime: string, deviceType: string): SimKind => {
  if (/tvOS/i.test(runtime)) return 'tv';
  if (/xrOS|visionOS/i.test(runtime)) return 'xr';
  if (/watchOS/i.test(runtime)) return 'watch';
  if (/iPad/i.test(deviceType)) return 'tablet';
  // A phone with a hinge: an outer (cover) screen and an inner one.
  return /Duo|Fold/i.test(deviceType) ? 'foldable' : 'phone';
};

/** Android-style font scale → the nearest iOS Dynamic Type category. */
export const contentSize = (scale: number): string => {
  const steps: [number, string][] = [
    [0.82, 'extra-small'],
    [0.9, 'small'],
    [0.97, 'medium'],
    [1.07, 'large'],
    [1.2, 'extra-large'],
    [1.35, 'extra-extra-large'],
    [1.5, 'extra-extra-extra-large'],
    [1.8, 'accessibility-medium'],
    [2.1, 'accessibility-large'],
    [2.5, 'accessibility-extra-large'],
    [3, 'accessibility-extra-extra-large'],
  ];
  return steps.find(([max]) => scale <= max)?.[1] ?? 'accessibility-extra-extra-extra-large';
};

/** Parses `simctl list devices -j`. */
export const parseSimulators = (json: string): Simulator[] => {
  const data = JSON.parse(json) as {devices: Record<string, {udid: string; name: string; state: string; isAvailable?: boolean; deviceTypeIdentifier?: string}[]>};
  return Object.entries(data.devices).flatMap(([runtime, list]) =>
    list.map(d => ({
      udid: d.udid,
      name: d.name,
      state: d.state,
      runtime,
      os: runtimeName(runtime),
      kind: simKind(runtime, d.deviceTypeIdentifier ?? d.name),
      available: d.isAvailable !== false,
      ...(d.deviceTypeIdentifier ? {deviceType: d.deviceTypeIdentifier} : {}),
    })),
  );
};

/**
 * `ps -ax -o pid=,lstart=,command=` (under `LC_ALL=C`) → the boot each running simulator is in, by udid: its
 * launchd_sim process (`launchd_sim:<pid>@<start, epoch s>`). A simulator runs one launchd_sim from boot to shutdown,
 * with its device folder (`…/Devices/<udid>/…`) on the command line; booted again — by pitbox, by hand, by Xcode — it
 * runs another. The start is the one the system recorded, not now minus the elapsed time: a mark read on a loaded
 * machine (ps slow to answer, the reader slow to look at the clock) is then the same as one read later on an idle one.
 */
export const parseSimulatorBoots = (ps: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    if (!m || !/(^|\/)launchd_sim(\s|$)/.test(m[3]!)) continue;
    const udid = /\/Devices\/([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})\//.exec(m[3]!)?.[1];
    const start = parseStartDate(m[2]!);
    if (udid && start !== undefined) out.set(udid.toUpperCase(), `launchd_sim:${m[1]}@${start}`);
  }
  return out;
};

/** Compares `iOS 27.1` and `iOS 27.0` numerically, newest first. */
const newerFirst = (a: Simulator, b: Simulator) => {
  const v = (s: Simulator) => (s.os.split(' ')[1] ?? '0').split('.').map(Number);
  const [x, y] = [v(a), v(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
};

/** The simulator a selector names: a udid, or a name (the newest runtime wins when names repeat). */
export const pickSimulator = (sims: Simulator[], selector: string): Simulator | undefined => {
  const byUdid = sims.find(s => s.udid.toLowerCase() === selector.toLowerCase());
  if (byUdid) return byUdid;
  const named = sims.filter(s => s.name === selector || `${s.name} (${s.os})` === selector);
  // A booted one first: that is the one the agent means when two share a name.
  return named.sort((a, b) => Number(b.state === 'Booted') - Number(a.state === 'Booted') || newerFirst(a, b))[0];
};

/** A watch paired with a phone (`simctl list pairs`). A phone may have several watches; one pair is active. */
export type WatchPair = {id: string; watch: {udid: string; name: string; state: string}; phone: {udid: string; name: string; state: string}; active: boolean; connected: boolean};

/** `simctl list pairs -j` → its pairs. */
export const parsePairs = (json: string): WatchPair[] => {
  const pairs = (JSON.parse(json) as {pairs?: Record<string, {watch?: Record<string, string>; phone?: Record<string, string>; state?: string}>}).pairs ?? {};
  return Object.entries(pairs)
    .filter(([, p]) => p.watch?.udid && p.phone?.udid)
    .map(([id, p]) => {
      const state = p.state ?? '';
      const side = (d: Record<string, string>) => ({udid: d.udid!, name: d.name ?? '', state: d.state ?? ''});
      return {id, watch: side(p.watch!), phone: side(p.phone!), active: /\(active\b/.test(state), connected: /\bconnected\)/.test(state) && !/disconnected/.test(state)};
    });
};

export const isAppleBundle = (file: string) => /\.(app|ipa)\/?$/i.test(file);

/** How long `simctl list` may take before it is asked again. */
const LIST_TIMEOUT_MS = 60_000;

/** Why `simctl list` gave no list, and what to do; undefined when it did. */
export const listFailure = (r: {code: number | null; stderr: string; timedOut: boolean}): {message: string; hint: string} | undefined => {
  if (r.code === 0 && !r.timedOut) return undefined;
  if (r.timedOut)
    return {
      message: `simctl list did not answer in ${LIST_TIMEOUT_MS / 1000}s, twice`,
      hint: 'CoreSimulator is busy (a simulator booting, a runtime being installed): try again once it settles',
    };
  return {message: `simctl list failed: ${r.stderr.trim()}`, hint: 'is Xcode installed and its license accepted (`sudo xcodebuild -license accept`)?'};
};

/** How long the simulator list is kept at most while no simulator's state file changes (AppleDriver.simulators). */
const KEPT_MAX_MS = 30_000;

/**
 * The state of a device set as cheaply as it can be read: every simulator's folder with its device.plist's change
 * time. CoreSimulator rewrites the file when the simulator boots, shuts down, is renamed or erased; a simulator
 * created or deleted changes the folder list. Undefined when the set cannot be read (another machine's layout).
 */
export const deviceSetStamp = (dir: string): string | undefined => {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const parts: string[] = [];
  for (const name of names.sort()) {
    try {
      parts.push(`${name}:${fs.statSync(path.join(dir, name, 'device.plist')).mtimeMs}`);
    } catch {
      parts.push(`${name}:-`);
    }
  }
  return parts.join('|');
};

/**
 * Whether a process list (`ps -o command=`) has the app started from the .app at `bundle`: its main executable, not an
 * extension of it (PlugIns/…appex, a widget's process); undefined when the list cannot tell (a system app).
 */
export const appProcess = (ps: string, bundle: string): boolean | undefined => {
  // A system app lives in the runtime every simulator of that version shares: a process of it can be another
  // simulator's. Only launchctl inside the simulator tells.
  if (bundle.includes('/RuntimeRoot/')) return undefined;
  // simctl names /var and /tmp by where they lead (/private/var), a process by the path it was started from.
  const plain = (p: string) => p.replace(/^\/private\/(var|tmp)\//, '/$1/');
  const b = plain(bundle);
  return ps.split('\n').some(l => {
    const line = plain(l);
    return line.startsWith(`${b}/`) && !line.slice(b.length + 1).split(' ')[0]!.includes('/');
  });
};

/**
 * Whether an installed bundle is a copy of `bundle`: the same files, each with the same size and modification time.
 * A simulator install copies the bundle as it is, times included, and a build rewrites what it changes: a file
 * rebuilt has a new time even at the same size.
 */
export const sameBundle = (bundle: string, installed: string): boolean => {
  const list = (root: string) => {
    const out = new Map<string, string>();
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, e.name);
        const rel = path.relative(root, full);
        if (e.isDirectory()) walk(full);
        else if (e.isSymbolicLink()) out.set(rel, `-> ${fs.readlinkSync(full)}`);
        else {
          const st = fs.statSync(full);
          // To the millisecond: a copy keeps times at least that well, whatever made it.
          out.set(rel, `${st.size}:${Math.floor(st.mtimeMs)}`);
        }
      }
    };
    walk(root);
    return out;
  };
  try {
    const a = list(bundle);
    const b = list(installed);
    return a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
  } catch {
    return false;
  }
};

/** Files of an app's container reached one by one (a device's, through devicectl): `rel` from the container's root. */
export type HookFiles = {put(rel: string, text: string): Promise<void>; get(rel: string): Promise<string | undefined>};

/**
 * Which build of the probe a kind of simulator loads (measured on each platform's Settings). None on tvOS: its tree
 * holds the next screen as soon as a push starts, so two trees agree about 0.4 s before the push and the focus
 * animation after it end (a press answered in 1.27 s with the probe, 0.82 s without, the same screen either way).
 * None on watchOS: a push there moves nothing the probe sees, and it called the app still before the next screen was
 * in the tree.
 */
export const PROBE_PLATFORM: Record<SimKind, ProbePlatform | undefined> = {phone: 'ios', tablet: 'ios', foldable: 'ios', tv: undefined, watch: undefined, xr: 'visionos'};

export class AppleDriver {
  readonly xcrun: string;
  /** Physical devices paired with this Mac (devicectl). */
  private readonly physical: PhysicalDevices;
  /** The Apple Development team that signs the runner for physical devices (`apple.team`); found from the keychain when unset. */
  readonly signingTeam?: string;

  constructor(signingTeam?: string) {
    if (process.platform !== 'darwin') throw new AppleError('Apple simulators run on macOS only');
    const xcrun = which('xcrun');
    if (!xcrun) throw new AppleError('xcrun not found', 'install Xcode and run `xcode-select -s /Applications/Xcode.app`');
    this.xcrun = xcrun;
    this.physical = new PhysicalDevices(xcrun);
    this.signingTeam = signingTeam;
  }

  /** The physical devices paired with this Mac that `skip` does not rule out, with the lock state of those connected. */
  async physicalDevices(skip: (udid: string) => boolean = () => false) {
    const devices = (await this.physical.list()).filter(d => !skip(d.udid));
    return Promise.all(devices.map(async d => ({...d, lock: d.state === 'Booted' ? await this.physical.lockState(d.udid).catch(() => undefined) : undefined})));
  }

  /** A physical device's `unlocked`, or what stands between the Mac and its apps. */
  lockState(udid: string): Promise<string> {
    return this.physical.lockState(udid);
  }

  /** Copies a physical device's recent crash reports of the app into `dir`. */
  pullCrashes(udid: string, bundleId: string, dir: string): Promise<number> {
    return this.physical.pullCrashes(udid, bundleId, dir);
  }

  simctl(args: string[], opts: {timeoutMs?: number; encoding?: 'buffer'; input?: string; env?: NodeJS.ProcessEnv} = {}): Promise<RunResult & {buffer?: Buffer}> {
    return run(this.xcrun, ['simctl', ...args], {
      timeoutMs: opts.timeoutMs ?? 30_000,
      ...(opts.encoding ? {encoding: opts.encoding} : {}),
      ...(opts.input !== undefined ? {input: opts.input} : {}),
      ...(opts.env ? {env: {...process.env, ...opts.env}} : {}),
    });
  }

  async #ok(args: string[], what: string, timeoutMs = 30_000): Promise<string> {
    const r = await this.simctl(args, {timeoutMs});
    if (r.code !== 0) throw new AppleError(`${what} failed: ${failureText(r)}`);
    return r.stdout;
  }

  /**
   * The list `simctl list` gives, kept: it costs ~100 ms, and one command resolves its device two or three times
   * (the target, its UI session, the web check). For a moment it is used as it is; after that only while no
   * simulator's state file changed (`deviceSetStamp`: CoreSimulator rewrites a simulator's device.plist on every boot
   * and shutdown, from any process), and never longer than KEPT_MAX_MS. Booting and shutting down here drop it.
   */
  private kept?: {at: number; stamp?: string; sims: Promise<Simulator[]>};

  /** Where CoreSimulator keeps the default device set; a test points it elsewhere. */
  deviceSet = path.join(os.homedir(), 'Library', 'Developer', 'CoreSimulator', 'Devices');

  /** How long a simulator that has just booted may take to go silent: a loaded Mac starts SpringBoard slowly. */
  silenceMs = 20_000;

  /** The simulators and, after them, the physical devices paired with this Mac (runtime `device`). */
  async simulators(): Promise<Simulator[]> {
    const [sims, devices] = await Promise.all([this.simulatorsOnly(), this.physical?.list() ?? []]);
    return devices.length ? [...sims, ...devices] : sims;
  }

  /** The simulators alone. */
  async simulatorsOnly(): Promise<Simulator[]> {
    const kept = this.kept;
    if (kept && (Date.now() - kept.at < 1500 || (Date.now() - kept.at < KEPT_MAX_MS && kept.stamp !== undefined && kept.stamp === deviceSetStamp(this.deviceSet)))) return kept.sims;
    // Read before the list: a change while simctl answers makes the next call read it again.
    const stamp = deviceSetStamp(this.deviceSet);
    const sims = (async () => {
      // Right after a boot or a runtime's install CoreSimulator can take tens of seconds to list its devices (a CI
      // machine most of all): waited for, and asked once more when it ran out of time.
      let r = await this.simctl(['list', 'devices', '-j'], {timeoutMs: LIST_TIMEOUT_MS});
      if (r.timedOut) r = await this.simctl(['list', 'devices', '-j'], {timeoutMs: LIST_TIMEOUT_MS});
      const failed = listFailure(r);
      if (failed) throw new AppleError(failed.message, failed.hint);
      return parseSimulators(r.stdout).filter(s => s.available);
    })();
    const entry = {at: Date.now(), stamp, sims};
    this.kept = entry;
    sims.catch(() => {
      if (this.kept === entry) this.kept = undefined;
    });
    return sims;
  }

  /**
   * The boot each running simulator is in (parseSimulatorBoots), by udid; empty when the process list cannot be read.
   * What a lease records when pitbox boots a simulator, and what a shutdown for that lease checks it still runs.
   */
  async bootMarks(): Promise<Map<string, string>> {
    if (process.platform !== 'darwin') return new Map();
    const r = await run('ps', ['-ax', '-o', 'pid=,lstart=,command='], {timeoutMs: 10_000, env: {...process.env, LC_ALL: 'C'}});
    return r.code === 0 ? parseSimulatorBoots(r.stdout) : new Map();
  }

  /** Forgets the kept list: the set of booted simulators is about to change. */
  forgetList() {
    this.kept = undefined;
    this.physical?.forget();
  }

  async booted(): Promise<Simulator[]> {
    return (await this.simulators()).filter(s => s.state === 'Booted');
  }

  /** Picks a booted simulator: by udid or name; the only booted one when no selector is given. */
  async resolve(selector?: string): Promise<string> {
    const booted = await this.booted();
    if (selector) {
      const hit = pickSimulator(booted, selector);
      if (hit) return hit.udid;
      throw new AppleError(`no booted simulator matches "${selector}"`, booted.length ? `booted: ${booted.map(s => s.name).join(', ')}` : 'boot one with `boot <name>`');
    }
    // A physical device is used only when named.
    const sims = booted.filter(s => !isPhysical(s));
    if (sims.length === 1) return sims[0]!.udid;
    if (!sims.length) throw new AppleError('no booted simulator', booted.length ? `connected devices are used when named: ${booted.map(s => s.name).join(', ')}` : 'boot one with `boot <name>`');
    throw new AppleError('several simulators booted', `pass a device: ${sims.map(s => s.udid).join(', ')}`);
  }

  /**
   * Boots a simulator. `slim` (iPhone and iPad on iOS 18.5+, booted from shut down): `true` or the list's options
   * slim it, `false` puts back what pitbox disabled; the answer's `slim` says what was done. It is silent unless
   * `audio` is asked for; the answer's `sound` says when it could not be made so.
   */
  async boot(selector: string, opts: {headless?: boolean; audio?: boolean; wipe?: boolean; timeoutMs?: number; slim?: boolean | SimSlimOptions; prefs?: SimPref[]} = {}): Promise<{udid: string; name: string; ms: number; already: boolean; note?: string; slim?: string; sound?: string}> {
    this.forgetList();
    const t0 = Date.now();
    const sims = await this.simulators();
    const sim = pickSimulator(sims, selector);
    if (!sim) throw new AppleError(`unknown simulator "${selector}"`, `available: ${[...new Set(sims.map(s => s.name))].join(', ') || 'none — create one in Xcode › Devices'}`);
    // A physical device is on or not: nothing boots it, wipes it or slims it.
    if (isPhysical(sim)) {
      if (opts.wipe) throw new AppleError(`${sim.name} is a physical device: pitbox does not erase it`, 'erase it yourself in Settings › General › Transfer or Reset, or use a simulator');
      if (sim.state !== 'Booted') throw new AppleError(`${sim.name} is not connected`, 'plug it in (or bring it onto the same network) and unlock it');
      return {udid: sim.udid, name: sim.name, ms: 0, already: true};
    }
    if (sim.state === 'Booted' && !opts.wipe) {
      const note = opts.headless ? undefined : await this.#showWindow(sim.udid);
      return {udid: sim.udid, name: sim.name, ms: 0, already: true, ...(note ? {note} : {})};
    }
    // Booting: no app of it runs, so no probe of an earlier boot listens (one shut down outside pitbox left its sockets).
    forgetProbes(sim.udid);
    if (opts.wipe) {
      if (sim.state === 'Booted') await this.simctl(['shutdown', sim.udid], {timeoutMs: 60_000});
      await this.#ok(['erase', sim.udid], 'erase', 120_000);
    }
    // Overrides are read when the simulator starts: written now, while it is shut down, they cost no extra boot.
    const slimmable = opts.slim !== undefined && ['phone', 'tablet', 'foldable'].includes(sim.kind) && keepsOverrides(sim.runtime);
    let slim: string | undefined;
    let labels: string[] = [];
    if (slimmable && opts.slim === false) {
      const back = unslimSimulator(sim.udid);
      if (back) slim = `stock: ${back} background services on again`;
    } else if (slimmable) {
      const o = opts.slim === true ? {} : (opts.slim as SimSlimOptions);
      const s = slimSimulator(sim.udid, o);
      if (s.error) slim = `failed: ${s.error}`;
      else labels = simSlimList(o);
    }
    // Preferences go into the data folder while it is shut down, so the first screen is already in that language.
    if (opts.prefs?.length) await writeSimPrefs(path.join(this.deviceSet, sim.udid, 'data'), opts.prefs).catch(() => undefined);
    // What an earlier boot wrote down would read as this one's volume.
    fs.rmSync(audioSettings(path.join(this.deviceSet, sim.udid, 'data')), {force: true});
    const r = await this.simctl(['boot', sim.udid], {timeoutMs: 120_000});
    if (r.code !== 0 && !/current state: Booted/i.test(r.stderr)) throw new AppleError(`boot failed: ${r.stderr.trim().split('\n').pop()}`);
    const timeoutMs = opts.timeoutMs ?? 240_000;
    const status = await this.simctl(['bootstatus', sim.udid, '-b'], {timeoutMs});
    if (status.timedOut) throw new AppleError(`${sim.name} did not finish booting in ${Math.round(timeoutMs / 1000)}s`, 'try `boot --wipe`');
    this.forgetList();
    // A first boot can set the language from the Mac over what was written: read back, and written again through the
    // simulator's own cfprefsd when it did (an app launched from now on reads it).
    const lang = opts.prefs?.find(p => p.key === 'AppleLanguages')?.value;
    if (opts.prefs?.length) {
      const read = await this.simctl(['spawn', sim.udid, 'defaults', 'read', '-g', 'AppleLanguages'], {timeoutMs: 15_000});
      const first = /"?([\w-]+)"?/.exec(read.stdout.replace(/[()\s,]+/g, ' ').trim())?.[1];
      if (!Array.isArray(lang) || first !== lang[0]) for (const p of opts.prefs) await this.simctl(['spawn', sim.udid, ...defaultsArgs(p)], {timeoutMs: 15_000});
    }
    if (labels.length) {
      // Read back from launchd: a runtime that ignored the overrides is said, not taken for slim.
      const printed = await this.simctl(['spawn', sim.udid, 'launchctl', 'print-disabled', 'system'], {timeoutMs: 30_000});
      const missed = notDisabled(printed.stdout, labels);
      slim = missed.length === labels.length ? `failed: launchd ignored the overrides (${sim.os})` : `${labels.length - missed.length} background services off${missed.length ? `; still on: ${missed.slice(0, 3).join(', ')}${missed.length > 3 ? ', …' : ''}` : ''}`;
    }
    const loud = !opts.audio && !(await this.#silence(sim));
    const note = opts.headless ? undefined : await this.#showWindow(sim.udid);
    return {udid: sim.udid, name: sim.name, ms: Date.now() - t0, already: false, ...(note ? {note} : {}), ...(slim ? {slim} : {}), ...(loud ? {sound: `on: ${sim.os} did not take volume 0, so its apps play through the Mac`} : {})};
  }

  /**
   * Turns a simulator that has just booted silent; false when it did not take it. On an iPhone or iPad SpringBoard says
   * its own volume a second or two after `bootstatus` is done, over whatever was set before: told only once it has. A
   * TV, a watch and a headset say none.
   */
  async #silence({udid, kind}: Simulator): Promise<boolean> {
    const end = Date.now() + this.silenceMs;
    let spoken = !['phone', 'tablet', 'foldable'].includes(kind);
    while (Date.now() < end) {
      spoken ||= volumeSpoken((await this.simctl(volumeArgs(udid), {timeoutMs: 15_000})).stdout);
      if (spoken) {
        await this.simctl(silenceArgs(udid), {timeoutMs: 15_000});
        if (await this.silent(udid)) return true;
      }
      await new Promise(r => setTimeout(r, 300));
    }
    return false;
  }

  /** Whether a booted simulator plays nothing (volume 0). */
  async silent(udid: string): Promise<boolean> {
    return (await simVolume(path.join(this.deviceSet, udid, 'data'))) === 0;
  }

  /** Brings up Simulator.app on the device; the simulator itself runs without it. */
  #windowApp?: Promise<string | undefined>;

  /** Shows the simulator's window; a note when there is nothing to show it with. */
  async #showWindow(udid: string): Promise<string | undefined> {
    this.#windowApp ??= run('xcode-select', ['-p'], {timeoutMs: 10_000}).then(r => simulatorWindowApp(r.stdout.trim()));
    const app = await this.#windowApp;
    if (!app) return 'no Simulator or DeviceHub app in this Xcode: the simulator runs without a window';
    const r = await run('open', ['-g', '-a', app, '--args', '-CurrentDeviceUDID', udid], {timeoutMs: 10_000});
    return r.code === 0 ? undefined : `could not open ${path.basename(app)}: ${r.stderr.trim().split('\n').pop()}`;
  }

  /**
   * A new simulator of the same model and runtime as `like`, for a session that needs its own while another holds
   * that one. Named `<name> (pitbox N)` so it is recognisable and found again by the next session.
   */
  async createLike(like: Simulator, name: string): Promise<Simulator> {
    if (isPhysical(like)) throw new AppleError(`${like.name} is a physical device: it cannot be copied`, 'wait for the session that holds it, or use a simulator');
    if (!like.deviceType) throw new AppleError(`cannot tell the model of ${like.name}`, 'create a simulator in Xcode › Devices and boot it by name');
    this.forgetList();
    const udid = (await this.#ok(['create', name, like.deviceType, like.runtime], 'create', 120_000)).trim();
    this.forgetList();
    const sim = (await this.simulators()).find(s => s.udid === udid);
    if (!sim) throw new AppleError(`simctl created ${udid} but does not list it`);
    return sim;
  }

  /** A copy of a shut-down simulator (`simctl clone`: copy-on-write on APFS, so a second or two), under `name`. */
  async cloneFrom(source: string, name: string): Promise<Simulator> {
    if (physicalUdid(source)) throw new AppleError('a physical device cannot be copied', 'use a simulator');
    this.forgetList();
    const udid = (await this.#ok(['clone', source, name], 'clone', 120_000)).trim();
    this.forgetList();
    const sim = (await this.simulators()).find(s => s.udid === udid);
    if (!sim) throw new AppleError(`simctl cloned ${udid} but does not list it`);
    return sim;
  }

  /** The watch pairs on this Mac, whoever made them. */
  async pairs(): Promise<WatchPair[]> {
    return parsePairs(await this.#ok(['list', 'pairs', '-j'], 'list pairs'));
  }

  /** Pairs a watch with a phone; answers the new pair's id. A pair made on a phone with no pair is active at once. */
  async pair(watch: string, phone: string): Promise<string> {
    const id = (await this.#ok(['pair', watch, phone], 'pair')).trim();
    if (!/^[0-9A-F-]{36}$/i.test(id)) throw new AppleError(`simctl pair answered no pair id: ${id.slice(0, 120)}`);
    return id;
  }

  /** Makes the pair its phone's active one (the phone's other watches stay paired, inactive). */
  async activatePair(id: string, timeoutMs = 45_000): Promise<void> {
    const r = await this.simctl(['pair_activate', id], {timeoutMs});
    if (r.timedOut) throw new AppleError(`simctl pair_activate did not answer in ${Math.round(timeoutMs / 1000)}s`, 'CoreSimulator could not switch the phone to this watch: boot a fresh phone for the pair (`device boot`) and pair again');
    if (r.code !== 0) throw new AppleError(`pair_activate failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  }

  /** The watch link's daemons a booted phone has off (see `SIM_WATCH_LINK`); empty when it cannot tell. */
  async watchLinkOff(udid: string): Promise<string[]> {
    const printed = await this.simctl(['spawn', udid, 'launchctl', 'print-disabled', 'system'], {timeoutMs: 30_000});
    return printed.code === 0 ? watchLinkOff(printed.stdout) : [];
  }

  /** Removes a pair; a pair already gone is no error. */
  async unpair(id: string): Promise<void> {
    const r = await this.simctl(['unpair', id]);
    if (r.code !== 0 && !/Invalid device pair/i.test(r.stderr)) throw new AppleError(`unpair failed: ${failureText(r)}`);
  }

  /** Deletes a simulator (one pitbox created for a session); it must be shut down. */
  /** Deletes a simulator and its Mac-side launchd folder (logs, overrides, what slim wrote), which simctl leaves. */
  async delete(udid: string) {
    if (physicalUdid(udid)) return;
    this.forgetList();
    await this.#ok(['delete', udid], 'delete', 60_000);
    this.forgetList();
    if (/^[0-9A-F-]{36}$/i.test(udid)) fs.rmSync(storeDir(udid), {recursive: true, force: true});
  }

  async shutdown(udid: string): Promise<{ms: number; gone: boolean}> {
    // A physical device stays on: giving it back only ends what pitbox runs on it.
    if (physicalUdid(udid)) {
      this.physical.closeLog(udid);
      return {ms: 0, gone: false};
    }
    this.forgetList();
    const t0 = Date.now();
    const r = await this.simctl(['shutdown', udid], {timeoutMs: 60_000});
    if (r.code !== 0 && !/current state: Shutdown/i.test(r.stderr)) throw new AppleError(`shutdown failed: ${failureText(r)}`);
    this.forgetList();
    forgetProbes(udid);
    return {ms: Date.now() - t0, gone: true};
  }

  async install(udid: string, bundle: string): Promise<{ms: number; replaced: boolean; same?: true; bundleId?: string}> {
    if (physicalUdid(udid)) return this.physical.install(udid, bundle);
    if (!fs.existsSync(bundle)) throw new AppleError(`no such file: ${bundle}`);
    if (/\.ipa$/i.test(bundle)) throw new AppleError('an .ipa is a device build', 'simulators take the .app from a simulator build (Products/Debug-iphonesimulator/MyApp.app)');
    const t0 = Date.now();
    // The very build already installed: nothing to do. An install copies the whole bundle and stops the app.
    const bundleId = await bundleIdOf(bundle);
    const installed = bundleId ? (await this.simctl(['get_app_container', udid, bundleId, 'app'], {timeoutMs: 20_000})).stdout.trim() : '';
    if (installed && sameBundle(bundle, installed)) return {ms: Date.now() - t0, replaced: false, same: true, bundleId};
    for (let attempt = 1; ; attempt++) {
      const r = await this.simctl(['install', udid, bundle], {timeoutMs: 600_000});
      if (r.code === 0) break;
      // A simctl that dies without a word or loses CoreSimulator midway (the Mac sleeping under it, the service
      // restarting) has usually left nothing broken: the same install run again goes through.
      if (attempt === 1 && transientInstallFailure(r)) continue;
      throw new AppleError(`install failed: ${failureText(r)}`, installHint(r, udid, bundle));
    }
    return {ms: Date.now() - t0, replaced: false, bundleId};
  }

  /** Opens an app by bundle id or a deep link URL. `totalMs` is the time until the app process runs. */
  async open(udid: string, target: string, opts: {relaunch?: boolean; bundleId?: string; args?: string[]} = {}): Promise<{totalMs?: number; pid?: number}> {
    if (physicalUdid(udid)) return this.physical.open(udid, target, opts);
    const t0 = Date.now();
    if (target.includes('://')) {
      if (opts.relaunch && opts.bundleId) await this.stop(udid, opts.bundleId);
      await this.#ok(['openurl', udid, target], 'openurl', 60_000);
      return {totalMs: Date.now() - t0};
    }
    const args = ['launch', ...(opts.relaunch ? ['--terminate-running-process'] : []), udid, target, ...(opts.args ?? [])];
    const probe = await this.#probeFor(udid, target);
    const r = await this.simctl(args, {timeoutMs: 60_000, ...(probe ? {env: probe.env} : {})});
    if (probe && r.code === 0) rememberProbe(udid, probe.socket);
    if (r.code !== 0) {
      throw new AppleError(`launch failed: ${failureText(r, 1)}`, /not installed|FBSOpenApplicationErrorDomain.*4/i.test(r.stderr) ? 'is the app installed? `apps` lists bundle ids' : undefined);
    }
    const pid = /:\s*(\d+)/.exec(r.stdout)?.[1];
    return {totalMs: Date.now() - t0, pid: pid ? Number(pid) : undefined};
  }

  /**
   * The probe for an app launched on a simulator: the library built for its platform and where it listens, handed to
   * the app through simctl's SIMCTL_CHILD_ variables. None on a physical device, or when the library cannot be built
   * (then the app settles by its trees, as before).
   */
  async #probeFor(udid: string, bundle: string): Promise<{socket: string; env: NodeJS.ProcessEnv} | undefined> {
    const sim = (await this.simulators()).find(s => s.udid === udid);
    const platform = sim && !isPhysical(sim) ? PROBE_PLATFORM[sim.kind] : undefined;
    if (!platform) return undefined;
    const lib = await probeLibrary(platform).catch(() => undefined);
    if (!lib) return undefined;
    const socket = probeSocket(udid, bundle);
    fs.mkdirSync(path.dirname(socket), {recursive: true});
    const inherited = process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES;
    return {socket, env: {SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: inherited ? `${inherited}:${lib}` : lib, SIMCTL_CHILD_PITBOX_PROBE: socket}};
  }

  /** Waits for the app pitbox launched last on a simulator to stand still; undefined when its probe cannot tell. */
  appQuiet(udid: string, quietMs: number, timeoutMs: number): Promise<AppQuiet | undefined> {
    return appQuiet(udid, quietMs, timeoutMs);
  }

  async stop(udid: string, bundleId: string) {
    if (physicalUdid(udid)) return this.physical.stop(udid, bundleId);
    const r = await this.simctl(['terminate', udid, bundleId]);
    // Terminating an app that does not run is fine.
    if (r.code !== 0 && !/found nothing to terminate|not running/i.test(r.stderr)) throw new AppleError(`terminate failed: ${failureText(r)}`);
  }

  /** Wipes the app's data container (Documents, Library, tmp) — simctl has no `pm clear`; on a device, through devicectl. */
  async clear(udid: string, bundleId: string) {
    if (physicalUdid(udid)) return this.physical.clear(udid, bundleId);
    await this.stop(udid, bundleId);
    const dir = (await this.#ok(['get_app_container', udid, bundleId, 'data'], 'get_app_container')).trim();
    if (!dir || !fs.existsSync(dir) || !dir.includes('/Containers/Data/Application/')) throw new AppleError(`no data container for ${bundleId}`);
    for (const entry of fs.readdirSync(dir)) {
      // The container's own metadata stays; everything the app wrote goes.
      if (entry.startsWith('.com.apple.mobile_container_manager')) continue;
      fs.rmSync(path.join(dir, entry), {recursive: true, force: true});
    }
    for (const sub of ['Documents', 'Library', 'tmp']) fs.mkdirSync(path.join(dir, sub), {recursive: true});
  }

  /**
   * Where a named copy of an app's data lives on this Mac: next to pitbox's other caches, per simulator or device.
   * Each part is one plain path segment: they come from a remote driver's request too (`serve-devices`), and a part
   * like `..` would point the save's delete and the restore's copy at any folder of the Mac.
   */
  #appStateDir(udid: string, bundleId: string, name: string) {
    for (const [what, v] of [['device id', udid], ['bundle id', bundleId], ['state name', name]] as const) {
      if (!/^[\w.-]{1,128}$/.test(v) || /^\.+$/.test(v)) throw new AppleError(`${what} must be letters, digits, . _ - (got "${v}")`);
    }
    return path.join(os.homedir(), 'Library', 'Caches', 'pitbox', 'app-states', udid, bundleId, name);
  }

  async #container(udid: string, bundleId: string) {
    const dir = (await this.#ok(['get_app_container', udid, bundleId, 'data'], 'get_app_container')).trim();
    if (!dir || !fs.existsSync(dir) || !dir.includes('/Containers/Data/Application/')) throw new AppleError(`no data container for ${bundleId}`);
    return dir;
  }

  /**
   * A simulator's or device's side of a named state: a copy of the app's data container (simctl has no snapshot
   * of a whole simulator). The app is stopped first, so nothing is half written; whether it was running is returned, so the
   * caller can launch it again.
   */
  async appStateSave(udid: string, bundleId: string, name: string): Promise<{wasRunning: boolean}> {
    const dest = this.#appStateDir(udid, bundleId, name);
    const wasRunning = (await this.pid(udid, bundleId).catch(() => undefined)) !== undefined;
    await this.stop(udid, bundleId);
    if (physicalUdid(udid)) {
      await this.physical.containerOut(udid, bundleId, dest);
      return {wasRunning};
    }
    const dir = await this.#container(udid, bundleId);
    fs.rmSync(dest, {recursive: true, force: true});
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.cpSync(dir, dest, {recursive: true});
    return {wasRunning};
  }

  /** Brings the app's data back as it was saved, with the app stopped; the next launch starts from it. */
  async appStateRestore(udid: string, bundleId: string, name: string) {
    const src = this.#appStateDir(udid, bundleId, name);
    if (!fs.existsSync(src)) throw new AppleError(`no saved app data "${name}" for ${bundleId} on this ${physicalUdid(udid) ? 'device' : 'simulator'}`);
    await this.stop(udid, bundleId);
    if (physicalUdid(udid)) {
      await this.physical.reinstall(udid, bundleId);
      return this.physical.containerIn(udid, bundleId, src);
    }
    const dir = await this.#container(udid, bundleId);
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith('.com.apple.mobile_container_manager')) continue;
      fs.rmSync(path.join(dir, entry), {recursive: true, force: true});
    }
    for (const entry of fs.readdirSync(src)) {
      if (entry.startsWith('.com.apple.mobile_container_manager')) continue;
      fs.cpSync(path.join(src, entry), path.join(dir, entry), {recursive: true});
    }
  }

  async appStateDelete(udid: string, bundleId: string, name: string) {
    fs.rmSync(this.#appStateDir(udid, bundleId, name), {recursive: true, force: true});
  }

  /**
   * Writes string values into the app's own preferences (its `UserDefaults`), through the simulator's cfprefsd so
   * the app sees them on its next launch. Writing to the plist file directly would be lost to cfprefsd's cache.
   */
  async setDefaults(udid: string, bundleId: string, values: Record<string, string>) {
    if (physicalUdid(udid)) throw new AppleError('an app\'s preferences on a device are not written from the Mac', 'pass them at launch: open with args -<key> <value> (UserDefaults reads launch arguments)');
    const dir = (await this.#ok(['get_app_container', udid, bundleId, 'data'], 'get_app_container')).trim();
    const domain = path.join(dir, 'Library', 'Preferences', bundleId);
    for (const [k, v] of Object.entries(values)) await this.#ok(['spawn', udid, 'defaults', 'write', domain, k, '-string', v], `defaults write ${k}`);
  }

  /**
   * Removes the app; `wasInstalled` says whether there was one — simctl answers an uninstall of an app that is not
   * there with silence and exit 0, the same as a done one. An app still there afterwards is an error.
   */
  async uninstall(udid: string, bundleId: string): Promise<{wasInstalled?: boolean}> {
    if (physicalUdid(udid)) {
      await this.physical.uninstall(udid, bundleId);
      return {};
    }
    const wasInstalled = (await this.appBundle(udid, bundleId)) !== undefined;
    const r = await this.simctl(['uninstall', udid, bundleId], {timeoutMs: 60_000});
    if (r.code !== 0) throw new AppleError(`uninstall failed: ${failureText(r)}`);
    if (wasInstalled && (await this.appBundle(udid, bundleId))) throw new AppleError(`uninstall failed: ${bundleId} is still installed on ${udid}`);
    return {wasInstalled};
  }

  /**
   * A booted simulator brought back to no app's state, for a twin taken again: every app installed on it taken off
   * with what an uninstall drops (its data container, its app group containers, its StoreKit test transactions), its
   * privacy grants reset first (an uninstall keeps them), then the keychain reset (an uninstall keeps that too, and an
   * app installed again finds its sign-in there). pitbox's own runner (`dev.pitbox.*`) stays. Answers the apps taken off.
   */
  async clearApps(udid: string): Promise<{apps: string[]}> {
    if (physicalUdid(udid)) throw new AppleError('a physical device is never cleared', 'clear a simulator twin instead');
    const step = async (args: string[], what: string) => {
      const r = await this.simctl(args, {timeoutMs: 60_000});
      if (r.code !== 0) throw new AppleError(`${what} failed: ${failureText(r)}`);
    };
    const apps = (await this.packages(udid)).filter(id => !id.startsWith('dev.pitbox.'));
    for (const id of apps) {
      await step(['privacy', udid, 'reset', 'all', id], `privacy reset of ${id}`);
      await this.uninstall(udid, id);
    }
    await step(['keychain', udid, 'reset'], 'keychain reset');
    return {apps};
  }

  /**
   * A shut-down simulator's answers to the notification prompt forgotten, for every app but Apple's and pitbox's
   * runner: the next install of an app asks again. iOS keeps them in SpringBoard's BulletinBoard settings, not with
   * the app: an uninstall keeps them and `simctl privacy` has no notifications service. Only while the simulator is
   * shut down: a running one holds the file and writes it back. Answers the apps whose answer was forgotten.
   */
  async forgetNotificationAnswers(udid: string): Promise<string[]> {
    if (physicalUdid(udid)) throw new AppleError('a physical device is never cleared', 'clear a simulator twin instead');
    const sim = (await this.simulators()).find(s => s.udid === udid);
    if (!sim) throw new AppleError(`unknown simulator ${udid}`);
    if (sim.state !== 'Shutdown') throw new AppleError(`${sim.name} is ${sim.state.toLowerCase()}: its notification answers are forgotten only while it is shut down`);
    const file = path.join(this.deviceSet, udid, 'data', 'Library', 'BulletinBoard', 'VersionedSectionInfo.plist');
    if (!fs.existsSync(file)) return [];
    const plutil = async (args: string[], what: string) => {
      const r = await run('plutil', args, {timeoutMs: 10_000});
      if (r.code !== 0) throw new AppleError(`${what} failed: ${failureText(r)}`);
      return r.stdout;
    };
    // Each app's settings are an archived blob (<data>) under its bundle id, the only keys followed by one.
    const xml = await plutil(['-convert', 'xml1', '-o', '-', file], 'reading the notification settings');
    const apps = [...xml.matchAll(/<key>([\w.-]+)<\/key>\s*<data>/g)].map(m => m[1]!).filter(id => !id.startsWith('com.apple.') && !id.startsWith('dev.pitbox.'));
    for (const id of apps) await plutil(['-remove', `sectionInfo.${id.replaceAll('.', '\\.')}`, file], `forgetting the notification answer of ${id}`);
    return apps;
  }

  /** The app's data container on this Mac (its Documents, Library, tmp); throws when the app is not installed. */
  dataContainer(udid: string, bundleId: string): Promise<string> {
    if (physicalUdid(udid)) throw new AppleError('an app\'s data container on a device is not on this Mac', 'use a simulator to read the app\'s files');
    return this.#container(udid, bundleId);
  }

  /** The installed .app on this Mac; undefined when the app is not installed. */
  async appBundle(udid: string, bundleId: string): Promise<string | undefined> {
    if (physicalUdid(udid)) return undefined;
    const r = await this.simctl(['get_app_container', udid, bundleId, 'app']);
    const dir = r.stdout.trim();
    return r.code === 0 && dir && fs.existsSync(dir) ? dir : undefined;
  }

  /** Where each simulator app was installed last, by `udid bundleId`: a reinstall moves it. */
  readonly #bundles = new Map<string, string>();

  /**
   * Whether the app runs on the simulator, from the Mac's process list: a simulator's apps are processes of the
   * Mac, started from the installed .app. About 25 ms, against a quarter of a second for asking launchctl inside the
   * simulator. Undefined when the app is not installed or the process list cannot be read.
   */
  async appRunning(udid: string, bundleId: string): Promise<boolean | undefined> {
    if (physicalUdid(udid)) return this.physical.appRunning(udid, bundleId);
    const key = `${udid} ${bundleId}`;
    let dir = this.#bundles.get(key);
    if (!dir || !fs.existsSync(dir)) {
      dir = await this.appBundle(udid, bundleId);
      if (!dir) return undefined;
      this.#bundles.set(key, dir);
    }
    const r = await run('ps', ['-ax', '-o', 'command='], {timeoutMs: 10_000, env: {...process.env, LC_ALL: 'C'}});
    if (r.code !== 0) return undefined;
    return appProcess(r.stdout, dir);
  }

  /** Posts a Darwin notification inside the simulator (`notifyutil -p`): what an app's observer of that name hears. */
  /** A device's app container file by file (a debug hook's folder); undefined for a simulator, whose is on this disk. */
  hookFiles(udid: string, bundleId: string): HookFiles | undefined {
    if (!physicalUdid(udid)) return undefined;
    return {put: (rel, text) => this.physical.putFile(udid, bundleId, rel, text), get: rel => this.physical.getFile(udid, bundleId, rel)};
  }

  async notify(udid: string, name: string): Promise<void> {
    if (physicalUdid(udid)) return this.physical.notify(udid, name);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new AppleError(`not a notification name: ${JSON.stringify(name)}`);
    await this.#ok(['spawn', udid, 'notifyutil', '-p', name], 'notifyutil');
  }

  /**
   * Delivers an APNs payload to an app on a simulator, as Apple's push service would (`simctl push`): the app
   * must have asked for notification permission; the payload names its app in `Simulator Target Bundle`.
   */
  async push(udid: string, bundleId: string, payload: Record<string, unknown>): Promise<void> {
    if (physicalUdid(udid)) throw new AppleError('a device takes pushes from APNs, not from the Mac', 'send through APNs (sandbox) with the app\'s device token, or test the push on a simulator');
    const r = await this.simctl(['push', udid, bundleId, '-'], {input: JSON.stringify(payload), timeoutMs: 30_000});
    if (r.code !== 0) throw new AppleError(`push failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
  }

  async #apps(udid: string): Promise<Record<string, {ApplicationType?: string; CFBundleExecutable?: string; CFBundleDisplayName?: string; CFBundleShortVersionString?: string}>> {
    const list = await this.#ok(['listapps', udid], 'listapps');
    // simctl prints an old-style plist; plutil turns it into JSON.
    const r = await run('plutil', ['-convert', 'json', '-o', '-', '-'], {input: list, timeoutMs: 10_000});
    if (r.code !== 0) throw new AppleError(`could not read the app list: ${failureText(r)}`);
    return JSON.parse(r.stdout);
  }

  /** Installed user apps (system apps left out). */
  async packages(udid: string, filter?: string): Promise<string[]> {
    if (physicalUdid(udid)) return this.physical.packages(udid, filter);
    const apps = await this.#apps(udid);
    return Object.entries(apps)
      .filter(([id, a]) => a.ApplicationType === 'User' && (!filter || id.includes(filter)))
      .map(([id]) => id)
      .sort();
  }

  /** Recent unified-log lines, of one app's process when `bundleId` is given. */
  async logs(udid: string, opts: {bundleId?: string; lines?: number; grep?: string; level?: string; since?: string} = {}): Promise<string[]> {
    if (physicalUdid(udid)) return this.physical.logs(udid, opts);
    const args = ['spawn', udid, 'log', 'show', '--style', 'compact', '--last', opts.since ?? '5m'];
    const preds: string[] = [];
    if (opts.bundleId) {
      const exe = (await this.#apps(udid))[opts.bundleId]?.CFBundleExecutable;
      if (!exe) return [`(${opts.bundleId} is not installed)`];
      preds.push(`process == "${exe.replace(/"/g, '\\"')}"`);
    }
    const level = logShowLevel(opts.level);
    if (level.predicate) preds.push(level.predicate);
    args.push(...level.flags);
    if (preds.length) args.push('--predicate', preds.join(' AND '));
    const r = await this.simctl(args, {timeoutMs: 30_000});
    // The first line is the column header.
    const body = r.stdout.split('\n').filter(l => !/^Timestamp\s+Ty/.test(l)).join('\n');
    return tailLines(body, opts.lines ?? 50, opts.grep);
  }

  async settings(
    udid: string,
    s: {fontScale?: number; dark?: boolean; animations?: boolean; reduceMotion?: boolean; size?: string; density?: string; locale?: string; grant?: {bundleId: string; service: string}; revoke?: {bundleId: string; service: string}; reset?: {bundleId: string; service: string}},
  ): Promise<string[]> {
    if (physicalUdid(udid)) return this.physical.settings(udid, s, contentSize);
    const done: string[] = [];
    if (s.size || s.density) throw new AppleError('a simulator has a fixed screen size', 'boot another device type instead');
    if (s.animations !== undefined) throw new AppleError('simctl cannot switch animations off', 'leave animations on; the runner waits for them. For an app that reads reduced motion: reduceMotion=true');
    if (s.reduceMotion !== undefined) {
      // Settings > Accessibility > Motion. A running app hears of it at once: the write reaches the accessibility
      // cache, and UIKit posts its reduce motion change (React Native's reduceMotionChanged); a launch reads it.
      await this.#ok(['spawn', udid, 'defaults', 'write', 'com.apple.Accessibility', 'ReduceMotionEnabled', '-bool', s.reduceMotion ? 'true' : 'false'], 'reduce motion');
      done.push(`reduce motion ${s.reduceMotion ? 'on' : 'off'}`);
    }
    if (s.fontScale !== undefined) {
      const category = contentSize(s.fontScale);
      await this.#ok(['ui', udid, 'content_size', category], 'content_size');
      done.push(`content size ${category}`);
    }
    if (s.dark !== undefined) {
      await this.#ok(['ui', udid, 'appearance', s.dark ? 'dark' : 'light'], 'appearance');
      done.push(`dark ${s.dark ? 'on' : 'off'}`);
    }
    if (s.locale !== undefined) {
      // Device-wide: the app reads it on its next launch.
      const locales = s.locale.split(',').map(l => l.trim()).filter(l => l && l !== '""');
      if (locales.length) {
        await this.#ok(['spawn', udid, 'defaults', 'write', '-g', 'AppleLanguages', '-array', ...locales], 'set languages');
        await this.#ok(['spawn', udid, 'defaults', 'write', '-g', 'AppleLocale', '-string', locales[0]!.replace('-', '_')], 'set locale');
        done.push(`locale ${locales.join(',')} (relaunch the app)`);
      } else {
        await this.simctl(['spawn', udid, 'defaults', 'delete', '-g', 'AppleLanguages']);
        await this.simctl(['spawn', udid, 'defaults', 'delete', '-g', 'AppleLocale']);
        done.push('locale reset (relaunch the app)');
      }
    }
    for (const [action, p] of [['grant', s.grant], ['revoke', s.revoke], ['reset', s.reset]] as const) {
      if (!p) continue;
      await this.#ok(['privacy', udid, action, p.service, p.bundleId], `privacy ${action}`);
      // The simulator ends an app whose privacy changes, as iOS does: one that was running is gone without a word.
      done.push(`${action === 'grant' ? 'granted' : action === 'revoke' ? 'revoked' : 'reset (the app asks again)'} ${p.service} (iOS ends the app if it runs: change it before open, or open again)`);
    }
    return done;
  }

  async screenshot(udid: string, file: string): Promise<{file: string; bytes: number}> {
    if (physicalUdid(udid)) return this.physical.screenshot(udid, file);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    let r = await this.simctl(['io', udid, 'screenshot', '--type=png', file], {timeoutMs: 20_000});
    // A foldable has two screens and simctl will not pick one: the lit one is what the user sees.
    if (r.code !== 0 && /Cannot choose between \d+ displays/.test(r.stderr)) {
      const lit = (await this.displays(udid)).find(d => d.active);
      if (lit) r = await this.simctl(['io', udid, 'screenshot', '--type=png', `--display=${lit.id}`, file], {timeoutMs: 20_000});
    }
    if (r.code !== 0 || !fs.existsSync(file)) throw new AppleError(`screenshot failed: ${r.stderr.trim().split('\n').pop()}`);
    return {file, bytes: fs.statSync(file).size};
  }

  /** The simulator's screens as CoreDevice reports them: which one is lit, and its size in pixels. */
  async displays(udid: string): Promise<Display[]> {
    const r = await run('xcrun', ['devicectl', 'device', 'info', 'displays', '--device', udid, '-q', '-j', '-'], {timeoutMs: 20_000});
    if (r.code !== 0) return [];
    try {
      return parseDisplays(JSON.parse(r.stdout));
    } catch {
      return [];
    }
  }

  /**
   * Folds a foldable the way Xcode's device window does: the hinge swings to a pose (closed 0°, half 130°, open
   * 180°, or any angle) and the system moves the app between the screens; `swap` changes the lit screen at once
   * without moving the hinge. A speed may follow: `open slow`. The lit screen is read before, and after until it
   * has changed.
   */
  async fold(udid: string, value: string): Promise<{udid: string; posture: string; states: string[]; angle?: number; screen?: string; ms: number}> {
    const t0 = Date.now();
    const states = ['closed', 'half', 'open', 'swap', '<degrees>'];
    const [posture = '', speed = 'fast'] = value.trim().split(/\s+/);
    const sim = (await this.simulators()).find(s => s.udid === udid);
    if (sim?.kind !== 'foldable') throw new AppleError(`${sim?.name ?? udid} has no hinge`, 'posture is for foldables');
    const angle = posture in POSES ? POSES[posture] : /^\d+(\.\d+)?$/.test(posture) ? Number(posture) : undefined;
    if (posture !== 'swap' && (angle === undefined || angle > 180)) throw new AppleError(`an Apple foldable takes ${states.join(', ')} (0-180)`, 'posture closed|half|open|<degrees> [fast|medium|slow] · posture swap');
    const seconds = SPEEDS[speed];
    if (seconds === undefined) throw new AppleError(`unknown hinge speed "${speed}"`, 'fast, medium or slow');
    const folded = async () => {
      const state = foldState(await this.displays(udid));
      if (!state) throw new AppleError('cannot tell which screen is lit', 'devicectl device info displays answers nothing for this simulator');
      return state.startsWith('folded');
    };
    // A simulator that has only just booted names no lit screen for its first seconds.
    for (const deadline = Date.now() + LIT_SCREEN_MS; !foldState(await this.displays(udid)) && Date.now() < deadline; ) await new Promise(res => setTimeout(res, 300));
    const was = await folded();
    // Only the ends of the swing say which screen must be lit; in between it is the system's choice.
    const want = posture === 'swap' ? !was : angle === 0 ? true : angle! >= POSES.half! ? false : undefined;
    const {foldTool} = await import('./fold.ts');
    // The helper swings from where it last left the hinge; the lit screen is the guess for its first swing.
    const args = posture === 'swap' ? ['swap', '0.5'] : ['hinge', String(angle), was ? '0' : '180', String(seconds)];
    const r = await this.simctl(['spawn', udid, await foldTool(), ...args], {timeoutMs: 60_000});
    if (r.code !== 0) throw new AppleError(`fold failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
    const reached = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (want !== undefined && (await folded()) !== want) {
        if (Date.now() > deadline) return false;
        await new Promise(res => setTimeout(res, 300));
      }
      return true;
    };
    let changed = await reached(posture === 'swap' ? 8000 : 5000);
    if (!changed && posture !== 'swap') {
      // SpringBoard can cancel the change of screens twice within a moment as the swing begins, and then makes none
      // however the hinge moves: the hinge is where it was sent and the other screen is lit. Changed over directly,
      // the screens agree with the hinge again.
      const s = await this.simctl(['spawn', udid, await foldTool(), 'swap', '0.5'], {timeoutMs: 60_000});
      changed = s.code === 0 && (await reached(8000));
    }
    if (!changed) throw new AppleError(`the hinge moved but the simulator stayed ${want ? 'open' : 'folded'}`, posture === 'swap' ? 'its reason is in the simulator log: SBDisplayToolService' : 'the simulator log says whether the angle came (locationd) and why the screens did not change (SpringBoard, category DisplayContentMode)');
    const screen = foldState(await this.displays(udid));
    return {udid, posture, states, ...(angle !== undefined ? {angle} : {}), ...(screen ? {screen} : {}), ms: Date.now() - t0};
  }

  /**
   * Turns a foldable through its motion input, as Xcode's orientation picker does: the device window draws the
   * turned phone and the system sees the new orientation. Rotation in degrees, as on Android.
   */
  async turn(udid: string, rotation: string): Promise<void> {
    if (physicalUdid(udid)) throw new AppleError('a device is turned by the runner, not its motion input', 'use rotate 0|90|180|270');
    const orientation = TURNS[rotation === 'auto' ? '0' : rotation];
    if (!orientation) throw new AppleError('rotate 0, 90, 180, 270 or auto');
    const {foldTool} = await import('./fold.ts');
    const r = await this.simctl(['spawn', udid, await foldTool(), 'orient', orientation], {timeoutMs: 30_000});
    if (r.code !== 0) throw new AppleError(`turn failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  }

  /** The pid of a running app, from the simulator's launchd. */
  async pid(udid: string, bundleId: string): Promise<number | undefined> {
    if (physicalUdid(udid)) return this.physical.pid(udid, bundleId);
    const r = await this.simctl(['spawn', udid, 'launchctl', 'list'], {timeoutMs: 10_000});
    const line = r.stdout.split('\n').find(l => l.includes(`UIKitApplication:${bundleId}[`));
    const pid = Number(line?.split('\t')[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  /**
   * Memory of the running app. A simulator app is a process of the Mac, so `ps` reads it directly. There is no
   * frame counter like Android's gfxinfo: frames stay unknown rather than estimated.
   */
  async perf(udid: string, bundleId: string, reset = false): Promise<{reset?: boolean; memoryMb?: number; note?: string}> {
    if (physicalUdid(udid)) {
      if (reset) return {reset: true, note: 'nothing to reset on a device: memory and CPU are read live, frames are not counted'};
      const pid = await this.physical.pid(udid, bundleId);
      if (!pid) throw new AppleError(`${bundleId} is not running`, 'open it first');
      const s = await this.physical.processStats(udid, pid);
      const cpu = s.cpu !== undefined ? ` · CPU ${s.cpu.toFixed(1)}%` : '';
      return {memoryMb: s.footprint !== undefined ? Math.round(s.footprint / 1048576) : undefined, note: `footprint${cpu} · frames are not counted on a device`};
    }
    if (reset) return {reset: true, note: 'nothing to reset on a simulator: memory is read live, frames are not counted'};
    const pid = await this.pid(udid, bundleId);
    if (!pid) throw new AppleError(`${bundleId} is not running`, 'open it first');
    const r = await run('ps', ['-o', 'rss=', '-p', String(pid)], {timeoutMs: 5000});
    const kb = Number(r.stdout.trim());
    return {memoryMb: Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : undefined, note: 'resident memory; frame stats are not available on simulators'};
  }

  async info(udid: string): Promise<Record<string, string>> {
    if (physicalUdid(udid)) return this.physical.info(udid);
    const sim = (await this.simulators()).find(s => s.udid === udid);
    if (!sim) throw new AppleError(`unknown simulator ${udid}`);
    const [appearance, size, motion] = await Promise.all([
      this.simctl(['ui', udid, 'appearance']),
      this.simctl(['ui', udid, 'content_size']),
      this.simctl(['spawn', udid, 'defaults', 'read', 'com.apple.Accessibility', 'ReduceMotionEnabled']),
    ]);
    const out: Record<string, string> = {model: sim.name, os: sim.os, kind: sim.kind, state: sim.state, appearance: appearance.stdout.trim(), contentSize: size.stdout.trim()};
    // Only where it was ever set: a simulator that never had it reads nothing (off).
    if (motion.code === 0 && /^[01]$/.test(motion.stdout.trim())) out.reduceMotion = motion.stdout.trim() === '1' ? 'on' : 'off';
    if (sim.kind === 'foldable' && sim.state === 'Booted') {
      const fold = foldState(await this.displays(udid));
      if (fold) out.fold = fold;
    }
    return out;
  }
}

/** Hinge angles of the poses in Xcode's device window, and how long a swing takes. */
const POSES: Record<string, number> = {closed: 0, half: 130, open: 180};
const SPEEDS: Record<string, number> = {fast: 0.8, medium: 1.5, slow: 3};
/** How long a booting foldable may take to say which screen is lit. */
const LIT_SCREEN_MS = 15_000;
/** Android rotations as the orientations the motion service takes. */
const TURNS: Record<string, string> = {'0': 'portrait', '90': 'landscape-left', '180': 'pud', '270': 'landscape-right'};

/** Which screen of a foldable is lit: the smaller one is the cover (folded), the larger the inner (open). */
export const foldState = (displays: Display[]): string | undefined => {
  const lit = displays.find(d => d.active);
  const other = displays.find(d => d !== lit && d.width * d.height > 0);
  if (!lit || !other) return undefined;
  const folded = lit.width * lit.height < other.width * other.height;
  return `${folded ? 'folded: cover screen' : 'open: inner screen'} ${lit.width}x${lit.height}`;
};

/** CFBundleIdentifier of a built .app, read from its Info.plist (binary or XML). */
/**
 * A failed `simctl install` worth one more try: no output at all and not the timeout (killed under it, a crash), or
 * CoreSimulator's connection dropping on the way. A real refusal (a bad bundle, no space, a wrong platform) says so
 * and fails the same way twice.
 */
export const transientInstallFailure = (r: Pick<RunResult, 'stdout' | 'stderr' | 'timedOut'>): boolean =>
  !r.timedOut && (!`${r.stderr}${r.stdout}`.trim() || /connection (was )?(invalid|interrupted)|CoreSimulatorService|NSMachErrorDomain|Mach error|XPC/i.test(r.stderr));

/** What to do about a failed simulator install, from what simctl said. */
export const installHint = (r: Pick<RunResult, 'stdout' | 'stderr' | 'timedOut'>, udid: string, bundle: string): string | undefined => {
  const said = `${r.stderr}\n${r.stdout}`;
  if (r.timedOut) return 'CoreSimulator did not finish the install in 10 minutes: is the simulator still booting or the Mac overloaded (`uptime`)?';
  if (!said.trim()) return `simctl ended without saying why (twice): run \`xcrun simctl install ${udid} '${bundle}'\` for CoreSimulator's own error`;
  if (/No space left|ENOSPC|insufficient/i.test(said)) return 'the disk is full: free space on the Mac';
  if (/Invalid device|Unable to lookup|state: Shutdown/i.test(said)) return 'the simulator is not booted: `device action=boot`';
  if (/MinimumOSVersion|requires a newer version|incompatible/i.test(said)) return 'the build targets a newer iOS than this simulator runs';
  if (/Missing bundle ID|Info\.plist|not a valid/i.test(said)) return 'the .app is incomplete: take Products/Debug-iphonesimulator/MyApp.app from a finished simulator build';
  return undefined;
};

export const bundleIdOf = async (app: string): Promise<string | undefined> => {
  const plist = path.join(app, 'Info.plist');
  if (!fs.existsSync(plist)) return undefined;
  const r = await run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist], {timeoutMs: 10_000});
  return r.code === 0 ? r.stdout.trim() || undefined : undefined;
};
