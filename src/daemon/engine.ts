// The engine the daemon serves: config, stand, Android driver, doctor and docs behind one method table.
// The CLI and the MCP server call these methods over the daemon's RPC.

import {flowTags, junitReport, pickFlows, runShards, type SuiteFlow} from '../flows/suite.ts';
import {codeFingerprint, flowCovers, flowsRun, passKey, PassedFlows} from '../flows/passed.ts';
import {parseLocation, routeSummary, RouteMover, type LatLon} from '../drivers/location.ts';
import {simPrefs} from '../drivers/apple/simPrefs.ts';
import {WebRunner, type WebDialogs} from '../drivers/web/runner.ts';
import {AsyncLocalStorage} from 'node:async_hooks';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';
import {loadConfig, loadConfigIn, resolveFrom, type LoadedConfig} from '../config/load.ts';
import {APP_ID, DEVICE_PLACEHOLDERS, exposedPorts, type DevicePlaceholder, type ServiceConfig} from '../config/schema.ts';
import {DEVSERVER, DevServer} from '../devserver/devserver.ts';
import {appBootedAt, HOT_REGISTER_MS, HOT_ROUND_MS, hotSettleWait} from '../devserver/proxy.ts';
import {AndroidDriver, headlessGpu, isUnresolvedLink, type AndroidDevice, type Launch, type NetworkProfile} from '../drivers/android/driver.ts';
import {XR_PANEL, xrView} from '../drivers/android/formfactor.ts';
import {cameraArg, sameCamera} from '../drivers/android/camera.ts';
import {describeSlim, slim, unslim, tune, untune} from '../drivers/android/slim.ts';
import {MediaCenter, androidPermissions, appleService} from '../media/center.ts';
import {pairByQr, pairingCode, parseCodePairing} from '../drivers/android/wifi.ts';
import {AppleDriver, isAppleBundle, pickSimulator, type Simulator} from '../drivers/apple/driver.ts';
import {AppleRunner} from '../drivers/apple/runner.ts';
import {AppleCrashWatcher} from '../drivers/apple/crashes.ts';
import {isPhysical, physicalUdid as isPhysicalUdid, readSigningIdentities} from '../drivers/apple/physical.ts';
import {MacRunner, macDevice} from '../drivers/mac/runner.ts';
import {RemoteApple, RemoteAppleCrashes, RemoteAppleRunner, type AppleDevices} from '../remote/appleRemote.ts';
import {lineRange, grep, readDoc, section, toc} from '../docs/docs.ts';
import {unityBuild} from '../unity/build.ts';
import {androidRoute, type LogLine, UnityElements} from '../unity/elements.ts';
import {loadProjectRules, runDoctor} from '../doctor/run.ts';
import {ActorManager} from '../stand/actors.ts';
import {LlmMock} from '../stand/llmMock.ts';
import {PushCenter, type TapExpect} from '../push/push.ts';
import {PushGateway} from '../push/gateway.ts';
import {fromPayloadFile} from '../push/payload.ts';
import {projectRoot, ServiceManager, type ServiceState, type StandCaller} from '../stand/services.ts';
import {describeTool, runTool, toolDevicePlaceholders} from '../stand/tools.ts';
import {androidAppData, browserStorage, type DeviceSnapshot, emulatorSnapshot, StateStore} from '../stand/states.ts';
import {runFlow, type FlowHost} from '../flows/run.ts';
import type {PerfData} from '../flows/budget.ts';
import {formatResult} from '../format.ts';
import {fillRoute, isAppLink} from '../flows/flow.ts';
import {DeviceUi, type UiHooks} from '../ui/device.ts';
import {parseWidget, widget} from '../ui/widget.ts';
import {diffSnapshots, filterSnapshot} from '../ui/snapshot.ts';
import {AndroidRunner, RUNNER_PACKAGE as ANDROID_RUNNER_PACKAGE} from '../drivers/android/runner.ts';
import {CrashWatcher} from '../drivers/android/events.ts';
import {lanAddress} from '../util/lan.ts';
import {httpAlive, portAnswers, portListeners, withinFolder} from '../util/net.ts';
import {run, isAlive} from '../util/proc.ts';
import {DeviceLeases, type Candidate, type Held} from '../lease/devices.ts';
import {bootWarning} from '../lease/resources.ts';
import {forgetTemplate, isTemplate, listTemplates, readSimCpu, recordTemplate, templateName, templateOf, waitQuiet} from '../drivers/apple/templates.ts';
import {avdTemplateName, avdTemplateOf, bootMode, forgetAvdTemplate, listAvdTemplates, readAvdCpu, recordAvdTemplate, WARM_SNAPSHOT} from '../drivers/android/templates.ts';
import {acquire as acquireLease, DAEMON_TTL_MS, describeHolder, listLeases, machineLock, pitboxHome, processStart, refusal, release as releaseLease, staleReason, withLock, type Lease} from '../lease/lease.ts';
import {describeReaped, reapLeases, stillBootedByPitbox, type Running} from '../lease/reap.ts';
import {createdEntry, forgetCreated, isCreated, listCreated, recordCreated, updateCreated, type Created} from '../lease/created.ts';
import {WearRelay} from '../drivers/android/wearRelay.ts';
import {Activity} from './activity.ts';
import {VERSION} from './info.ts';
import {buildInputs, ensureBuild, type NativePlatform} from '../native/builds.ts';
import {inside, writeWhole} from '../util/files.ts';

type Params = Record<string, unknown>;

/** A status part that does not answer in time is left out (`fallback`), so `status` answers while a device hangs. */
const inTime = async <T>(work: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.catch(() => fallback), new Promise<T>(r => (timer = setTimeout(() => r(fallback), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/** How long `status` waits for each of its parts (services' probes, adb, simctl). Settable for tests. */
export const statusTiming = {partMs: 15_000};

/** The stand's in-process mocks that were up, so a daemon that follows a dead or stopped one brings them back. */
const MOCKS_FILE = 'mocks.json';

const str = (p: Params, k: string): string | undefined => (p[k] === undefined || p[k] === null ? undefined : String(p[k]));
/** A parameter that may be empty, but must be there. */
const given = (p: Params, k: string): string => {
  const v = str(p, k);
  if (v === undefined) throw new Error(`missing parameter: ${k}`);
  return v;
};
const req = (p: Params, k: string): string => {
  const v = str(p, k);
  if (!v) throw new Error(`missing parameter: ${k}`);
  return v;
};
// A value that is not a number is refused by name: read as NaN it went on as a timeout or a duration and failed far
// from its cause (`swipe down id=list` took `id=list` as the duration: "timed out after NaN ms").
export const num = (p: Params, k: string): number | undefined => {
  if (p[k] === undefined) return undefined;
  const v = Number(p[k]);
  if (Number.isNaN(v)) throw new Error(`parameter ${k} must be a number, got ${JSON.stringify(p[k])}`);
  return v;
};
/** How a twin of a free device is asked for: said in a boot's answer, so the agent knows why it got a copy. */
const TWIN_HOW = 'twin, devices.twin: always or PITBOX_TWIN';
// A value that is neither true nor false is refused by name, as a number is: read as false, `reduceMotion=on` or
// `dark=yes` turned the setting off and said so as if asked.
export const bool = (p: Params, k: string): boolean | undefined => {
  const v = p[k];
  if (v === undefined) return undefined;
  if (v === true || v === 'true' || v === '1' || v === 1) return true;
  if (v === false || v === 'false' || v === '0' || v === 0) return false;
  throw new Error(`parameter ${k} must be true or false, got ${JSON.stringify(v)}`);
};
/** Where `call` puts the caller's session among a method's params: no client sends a param of this name. */
const CALLER = '\u0000caller';
const callerOf = (p: Params): StandCaller | undefined => p[CALLER] as StandCaller | undefined;
const STAND_METHODS = new Set(['up', 'down', 'restart']);

const list = (p: Params, k: string): string[] => {
  const v = p[k];
  if (v === undefined) return [];
  return Array.isArray(v) ? v.map(String) : String(v).split(/[\s,]+/).filter(Boolean);
};

/** Machine-wide pitbox state, shared by every project: under PITBOX_HOME as the leases are, so tests keep off the real one. */
const machineRelayFile = () => path.join(pitboxHome(), 'relay-avds.json');

/**
 * Logpoint expressions: a list, one expression, or a list sent as JSON text (`'["a","b"]'`) — the last would
 * otherwise log an array of two strings, never the values.
 */
export const jsExprs = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== 'string') return [];
  if (/^\s*\[/.test(v)) {
    try {
      const list = JSON.parse(v) as unknown;
      if (Array.isArray(list) && list.every(x => typeof x === 'string')) return list;
    } catch {
      // an array expression of the app's own, not JSON
    }
  }
  return [v];
};

/** The longest plain pause `wait seconds=…` takes: longer belongs to a flow or a polling loop of the caller. */
const MAX_PAUSE_S = 600;

/** How long after a launch the first pointer action waits for window animations: an opening one is over by then. */
const LAUNCH_SETTLE_MS = 3000;

/** What an Apple simulator cannot do of the Android-only form factor commands, and why. */
const APPLE_HAS_NO = {
  posture: 'posture is for Android foldables here: a foldable iPhone folds through its own path',
  rotate: 'rotate is for Android here',
  xr: 'xr is for Android XR emulators: a visionOS simulator takes no head pose, surroundings or panel controls from tools — its view moves only in the Simulator window',
  car: 'car is for Android Automotive: simctl has no CarPlay device to drive',
  wear: 'wear is for Wear OS: on an Apple Watch use rotary for the crown',
  window: 'window is for Android: Apple simulators have no desktop windows',
} as const;

/**
 * Whether an installed simulator app carries the aps-environment entitlement. A simulator build keeps its
 * entitlements as a plist in the executable (the `__entitlements` section), not in a signature codesign reads.
 */
export const hasApsEnvironment = async (app: string): Promise<boolean | undefined> => {
  const r = await run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(app, 'Info.plist')], {timeoutMs: 10_000});
  const exe = r.code === 0 ? r.stdout.trim() : '';
  if (!exe || exe.includes('/')) return undefined;
  try {
    return fs.readFileSync(path.join(app, exe)).includes('aps-environment');
  } catch {
    return undefined;
  }
};

/**
 * Whether a link into an iOS app saves the dev server in the app's preferences before it goes: when the link starts
 * the app (a relaunch, or the app not running), as `open!` points it. Only where it cannot be told whether the app
 * runs (a remote Mac) does a save made earlier for the same app data count, and an install or a clear outside pitbox
 * (a project tool) then goes unseen.
 */
export const pointsBeforeLink = (o: {relaunch: boolean; running: boolean | undefined; pointedBefore: boolean}): boolean =>
  o.relaunch || o.running === false || (o.running === undefined && !o.pointedBefore);

/**
 * How `open` starts an iOS app by its bundle id: an app already running comes to the front as it is (`front`: its
 * process, screen and state stay); `relaunch` or an app not running starts it, pointed at the dev server first when
 * there is one (`pointed`), else as it is (`start`). Whether it runs unknown (a remote Mac) counts as not running.
 */
export const appleOpenMode = (o: {relaunch: boolean; running: boolean | undefined; byBundleId: boolean; dev: boolean}): 'front' | 'pointed' | 'start' =>
  o.byBundleId && !o.relaunch && o.running ? 'front' : o.byBundleId && o.dev ? 'pointed' : 'start';

/** Who listens on the bundler's port (util/net.ts `portListeners`); tests stand in for it. */
export const bundlerProbe = {listeners: portListeners};

/** Who holds a warm template while it is made: this daemon's process, under no session. */
const TEMPLATE_HOLDER = () => ({owner: `template:${process.pid}`, label: 'pitbox · warm template', pid: process.pid, pidStart: processStart(process.pid)});



/** The parameters that name an app by its package or bundle id in a call (`app` is a widget's label in some). */
const APP_PARAMS = ['pkg', 'bundle', 'package'] as const;

/**
 * Refuses a call whose app id is not one: package names and bundle ids are letters, digits, `_`, `-` and dots, and
 * the drivers put them into device shell command lines (`am force-stop <pkg>`), where `;` or `$(…)` would run.
 */
export const checkAppIds = (p: Params) => {
  for (const k of APP_PARAMS) {
    const v = p[k];
    if (typeof v === 'string' && !APP_ID.test(v)) throw new Error(`${k}: not a package name or bundle id: ${JSON.stringify(v)}`);
  }
};
/** What the cached UIs of an engine were built from, compared after a config edit. */
type UiKeys = {app: string; web: Record<string, string>; mac: Record<string, string>};
/** The most lines one `docs` answer brings. */
const DOC_MAX_LINES = 200;

export class Engine {
  #loaded: LoadedConfig;
  #mtime: number;
  readonly services: ServiceManager;
  readonly actors: ActorManager;
  #mock?: LlmMock;
  #gateway?: PushGateway;
  #pushError?: string;
  /** Devices moved along a route one point a tick (emulators, browsers); simulators move by themselves. */
  readonly #routes = new RouteMover();
  readonly #media = new MediaCenter({
    target: device => this.#target(device),
    root: () => this.#loaded.root,
    stateDir: () => this.#loaded.stateDir,
    transcribe: () => this.config.media?.transcribe,
    loopback: () => this.config.media?.loopback,
    still: async (device, file) => void (await (await this.ui(device)).screenshot(file, 0.5, 70)),
  });
  readonly #pushes = new PushCenter({
    // A push from the gateway (an HTTP request) goes only to a device this session holds: it never takes one.
    target: async (device, opts) => {
      if (!opts?.fromGateway) return this.#target(device);
      const t = await this.#target(device, {observe: true});
      if ((t.platform === 'android' || this.#isLocalApple(t.s)) && !this.#leases.holds(t.platform, t.id, await this.#instance(t.platform, t.id))) {
        const h = this.#leases.holderOf(t.platform, t.id, await this.#instance(t.platform, t.id));
        throw new Error(h ? refusal(h.lease) : `${t.id} is not this session's: the gateway delivers only to a device the session holds`);
      }
      return t;
    },
    // The gateway delivers only to this session's devices: never to another session's, never to one nobody leased.
    online: async () => ({
      android: this.android ? (await this.android.devices().catch(() => [])).filter(d => d.state === 'device' && this.#leases.holds('android', d.serial, d.instance)).map(d => d.serial) : [],
      // A watch taken for a pair after its phone: an APNs push goes to the phone unless bound to the watch.
      apple: this.apple
        ? (await this.apple.booted().catch(() => []))
            .filter(x => !this.#isLocalApple(this.apple) || this.#leases.holds('apple', x.udid))
            .sort((x, y) => Number(x.kind === 'watch') - Number(y.kind === 'watch'))
            .map(x => x.udid)
        : [],
    }),
    androidApp: device => this.#androidApp(device),
    fcmTokens: async device => {
      const pkg = this.#androidApp(device);
      return pkg && this.android ? this.android.fcmTokens(device, pkg) : undefined;
    },
    appleApp: device => this.#appleApp(device),
    ui: device => this.ui(device),
    liveUi: device => this.#uis.get(device),
    tokenFile: () => path.join(this.#loaded.stateDir, 'push-tokens.json'),
    liveActivity: () => {
      const s = this.apple;
      if (!this.#isLocalApple(s)) return undefined;
      return {
        container: (udid, bundleId) => s.dataContainer(udid, bundleId),
        notify: (udid, name) => s.notify(udid, name),
        launch: async (udid, bundleId) => void (await s.open(udid, bundleId)),
        files: (udid, bundleId) => s.hookFiles(udid, bundleId),
        apsEnvironment: async (udid, bundleId) => {
          const app = await s.appBundle(udid, bundleId);
          return app ? hasApsEnvironment(app) : undefined;
        },
      };
    },
  });
  #android?: AndroidDriver | null;
  #apple?: AppleDevices | null;
  #appleKey = '';
  /** Serials whose port forwards were applied since they came online. */
  readonly #forwarded = new Set<string>();
  #watchTimer?: NodeJS.Timeout;
  #lastForwardCheck = 0;
  #dev?: DevServer;
  /** When pitbox last launched an app on each device, until the first pointer action after it. */
  readonly #launchedAt = new Map<string, number>();
  /**
   * Simulator apps whose saved dev server pitbox wrote (`udid|bundle id|host`), so a link need not write it again.
   * Forgotten whenever an app's data may have changed under it: install, clear, uninstall, a state restored.
   */
  readonly #pointedApple = new Set<string>();
  readonly #uis = new Map<string, DeviceUi>();
  /** What the Unity app on a device tells of its screen and its log, by the device (`unity` in the config). */
  readonly #unity = new Map<string, UnityElements>();
  /** A QR pairing in progress: the phone is found, paired and connected in the background. */
  #pairing?: {name: string; file: string; startedAt: number; result?: {serial?: string; error?: string}; done: Promise<void>};
  /** The trace id stamped on the requests of the last action (W3C `traceparent`). */
  #lastTrace?: {id: string; at: number};
  /** The connected app (its id at the dev server) whose React commits a device's perf window records. */
  readonly #measured = new Map<string, number | undefined>();
  /** Devices with a platform trace running for the current perf window. */
  readonly #tracing = new Set<string>();
  /** The devices this daemon holds (lease/devices.ts): it drives no other session's device. */
  readonly #leases: DeviceLeases;

  #states(): StateStore {
    return new StateStore({root: this.#loaded.root, stateDir: this.#loaded.stateDir, shell: this.config.shell}, this.config.states);
  }

  /** An emulator to snapshot, or none when only the backend is saved. */
  /** The device side of a named state: an emulator snapshot, or a copy of the app's data on a simulator. */
  async #stateDevice(device?: string): Promise<{snap?: DeviceSnapshot; serial?: string}> {
    const a = this.android;
    const online = a ? (await a.devices().catch(() => [])).filter(d => d.state === 'device') : [];
    const sims = this.apple ? await this.apple.booted().catch(() => []) : [];
    // A web app named: its side is the browser's cookies and storage.
    const web = device ? await this.#webTarget(device) : undefined;
    if (web) return {snap: browserStorage(this.#webRunner(web), `web:${web}`, path.join(this.#loaded.stateDir, 'states', 'web', web))};
    // With no device named, the device of this session, or none at all (the state is the backend's alone).
    if (!device && !this.#leases.held().length) return {};
    const t = online.length || sims.length || device ? await this.#target(device) : undefined;
    const sim = t?.platform === 'apple' ? sims.find(x => x.udid === t.id) : undefined;
    if (sim) {
      const s = this.apple!;
      const bundleId = this.config.app?.apple;
      if (!bundleId) throw new Error('a simulator state copies the app\'s data: set app.apple in the config');
      // The copy stops the app; a running one is launched again after it, as an emulator snapshot leaves it,
      // or the next call finds no app at all.
      const save = async (n: string) => {
        if ((await s.appStateSave(sim.udid, bundleId, n)).wasRunning) await this.methods.open({device: sim.udid});
      };
      return {snap: {id: sim.udid, label: sim.name, kind: 'app-data', save, load: n => (this.#pointedApple.clear(), s.appStateRestore(sim.udid, bundleId, n)), remove: n => s.appStateDelete(sim.udid, bundleId, n)}};
    }
    if (!a || t?.platform !== 'android') return {};
    const serial = t.id;
    const listed = online.find(d => d.serial === serial);
    if (!serial.startsWith('emulator-') && !listed?.emulator) {
      const pkg = this.config.app?.android;
      if (!pkg) throw new Error('a phone has no snapshots: its side of a state is a copy of the app\'s data; set app.android in the config');
      const dir = path.join(this.#loaded.stateDir, 'states', 'app-data', serial.replace(/[^\w.-]/g, '_'));
      return {serial, snap: androidAppData(a, serial, pkg, dir, listed?.model ?? serial, () => this.methods.open({device: serial}))};
    }
    return {serial, snap: emulatorSnapshot(a, serial, listed?.avd)};
  }

  /** After a snapshot load the device's runner and forwards belong to a past moment: start them again. */
  async #afterRestore(serial: string) {
    const ui = this.#uis.get(serial);
    this.#uis.delete(serial);
    await ui?.stop().catch(() => undefined);
    this.#forwarded.delete(serial);
    await this.ensureForwards(true).catch(() => undefined);
  }
  #devKey = '';
  /** What the clients are doing; the server counts the calls, `doctor` reads their versions. */
  readonly activity = new Activity(VERSION);
  /** The daemon's log (its stderr, `.pitbox/daemon.log`); silent in an engine of a test or a script. */
  #log: (line: string) => void = () => undefined;

  /** Where the engine says what runs and mocks do: the daemon points it at its log. */
  logTo(write: (line: string) => void) {
    this.#log = write;
  }

  private constructor(loaded: LoadedConfig) {
    this.#loaded = loaded;
    this.#mtime = fs.statSync(loaded.file).mtimeMs;
    this.#leases = new DeviceLeases(loaded.root, {keepBooted: () => this.config.devices?.shutdownOnRelease === false});
    // A daemon restarted after an upgrade keeps the devices the previous one held.
    this.#leases.adopt();
    const ctx = {root: loaded.root, stateDir: loaded.stateDir, shell: loaded.config.shell};
    this.#syncDev();
    this.services = new ServiceManager(ctx, this.#allServices());
    this.actors = new ActorManager(ctx, loaded.config.actors ?? {});
  }

  /** `drivers` stands in for the device drivers (tests). */
  static async create(configFile?: string, cwd?: string, drivers?: {android?: AndroidDriver | null; apple?: AppleDevices | null}) {
    const e = new Engine(await loadConfig({file: configFile, cwd}));
    if (drivers && 'android' in drivers) e.#android = drivers.android;
    if (drivers && 'apple' in drivers) e.#apple = drivers.apple;
    return e;
  }

  get loaded() {
    return this.#loaded;
  }

  get config() {
    return this.#loaded.config;
  }

  /** Picks up config edits without restarting the daemon. */
  async refresh() {
    const m = fs.statSync(this.#loaded.file).mtimeMs;
    if (m === this.#mtime) return false;
    const before = this.#uiKeys();
    this.#loaded = await loadConfig({file: this.#loaded.file});
    this.#mtime = m;
    await this.#dropStaleUis(before);
    await this.#syncDev();
    this.services.setServices(this.#allServices());
    this.actors.setActors(this.config.actors ?? {});
    return true;
  }

  /**
   * The UI of a device this session holds and has driven already: the device it names by its id, or the only one
   * the session holds when it names none. Taken without listing the devices (`adb devices`, simctl) and writing the
   * lease on every call — the beat keeps the lease fresh. Anything else (a name, a web or Mac target, a watch pair,
   * a device not driven yet) goes the full way.
   */
  #heldUi(device?: string): DeviceUi | undefined {
    const held = this.#leases.held();
    const id = device ?? (held.length === 1 ? held[0]!.id : undefined);
    const h = id === undefined ? undefined : held.find(x => x.id === id);
    if (!h || !this.#uis.has(h.id) || !this.#leases.holds(h.platform, h.id, h.instance)) return undefined;
    return this.#uis.get(h.id);
  }

  /** What the cached UIs were built from: the app ids for devices, each web target's and Mac app's own config. */
  #uiKeys(): UiKeys {
    const each = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, JSON.stringify(v)]));
    return {app: JSON.stringify(this.config.app ?? null), web: each(this.config.web), mac: each(this.config.mac)};
  }

  /**
   * After a config edit, the UIs built from what changed are stopped and dropped: the next call builds them from
   * the new config. A runner and a crash watcher keep the bundle id they were made with, so an edited `app.apple`
   * would otherwise go on driving the old app until the daemon restarts.
   */
  async #dropStaleUis(before: UiKeys) {
    const now = this.#uiKeys();
    const stale = (id: string) => {
      if (id.startsWith('web:')) return before.web[id.slice(4)] !== now.web[id.slice(4)];
      if (id.startsWith('mac:')) return before.mac[id.slice(4)] !== now.mac[id.slice(4)];
      return before.app !== now.app;
    };
    for (const [id, ui] of [...this.#uis]) {
      if (!stale(id)) continue;
      this.#uis.delete(id);
      await ui.stop().catch(() => undefined);
    }
    // A runner can live without a UI (a web target's saved storage): it goes too, or the next UI would reuse it.
    const runners: [string, Map<string, {stop: () => Promise<unknown>}>][] = [['web', this.#webRunners], ['mac', this.#macRunners]];
    for (const [kind, map] of runners) {
      for (const [name, r] of [...map]) {
        if (!stale(`${kind}:${name}`)) continue;
        map.delete(name);
        await r.stop().catch(() => undefined);
      }
    }
  }

  get dev(): DevServer | undefined {
    return this.#dev;
  }

  /** Creates (or recreates, when its config changed) the dev server from the config. */
  async #syncDev() {
    const cfg = this.config.devserver;
    const key = JSON.stringify(cfg ?? null);
    if (key === this.#devKey) return;
    this.#devKey = key;
    const old = this.#dev;
    this.#dev = cfg ? new DevServer(cfg, this.#loaded.root, this.#loaded.stateDir) : undefined;
    await old?.stop();
  }

  #allServices(): Record<string, ServiceConfig> {
    const services = {...(this.config.services ?? {})};
    if (this.#dev) services[DEVSERVER] = this.#dev.service();
    return services;
  }

  /** The dev server's port taken before its bundler starts: the failed state to report when it cannot be. */
  async #claimDevPort(): Promise<ServiceState | undefined> {
    const dev = this.#dev;
    if (!dev) return undefined;
    const foreign = await this.#foreignBundler();
    if (foreign) return {name: DEVSERVER, status: 'failed', detail: `${foreign} (the bundler was not started)`, expose: [dev.port]};
    const reason = await dev.claim();
    return reason ? {name: DEVSERVER, status: 'failed', detail: reason, expose: [dev.port]} : undefined;
  }

  /** The services to bring up without the dev server: the named ones, or every autostart one. */
  #withoutDev(names: string[]): string[] {
    const all = this.#allServices();
    const requested = names.length ? names : Object.keys(all).filter(n => all[n]!.autostart !== false);
    return requested.filter(n => n !== DEVSERVER);
  }

  /**
   * Why the bundler's port is not this stand's to use: something this daemon did not start answers there, from
   * outside the dev server's folder and this project's repository (the rule services follow) — another stand's
   * bundler or proxy. Adopted as this stand's, its bundle would reach this stand's devices. A bundler started by hand
   * in the project is still adopted. Every listener counts (a server bound on `::` and 127.0.0.1 by two processes):
   * adopted only when each is this project's, foreign when any is not.
   */
  async #foreignBundler(): Promise<string | undefined> {
    const dev = this.#dev;
    if (!dev) return undefined;
    const st = (await this.services.status()).find(s => s.name === DEVSERVER);
    if (st?.status === 'up' || st?.status === 'starting') return undefined;
    if (!(await portAnswers(dev.internalPort))) return undefined;
    const owners = await bundlerProbe.listeners(dev.internalPort);
    // Where the system cannot name the listener (Windows has no lsof), it is adopted as before: refusing every
    // bundler started by hand would be the worse mistake.
    if (!owners.length) return undefined;
    const repo = projectRoot(this.#loaded.root);
    const owner = owners.find(o => !(o.cwd && (withinFolder(o.cwd, dev.root) || withinFolder(o.cwd, repo))));
    if (!owner) return undefined;
    const who = `pid ${owner.pid}${owner.cwd ? ` in ${owner.cwd}` : ''}`;
    return `port ${dev.internalPort}, the bundler's, is taken by ${who}: another stand's bundler or proxy, whose bundle would reach this stand's devices\nhint: give this stand ports of its own (devserver.port, devserver.internalPort)`;
  }

  /** Brings the proxy up once the bundler answers, then prewarms. */
  async #devUp(prewarm: boolean) {
    const dev = this.#dev;
    if (!dev) return undefined;
    const st = (await this.services.status()).find(s => s.name === DEVSERVER);
    if (st?.status !== 'up' && st?.status !== 'external') return undefined;
    if (st.status === 'external' && !dev.proxy.listening) {
      const foreign = await this.#foreignBundler();
      if (foreign) throw new Error(foreign);
    }
    if (!dev.proxy.listening) await dev.start();
    return prewarm ? dev.prewarm() : undefined;
  }

  /** The UI session of a device (one runner per device, kept between calls). */
  async ui(device?: string): Promise<DeviceUi> {
    const cached = this.#heldUi(device);
    if (cached) return cached;
    const mac = await this.#macTarget(device);
    const web = mac ? undefined : await this.#webTarget(device);
    const t = web || mac ? undefined : await this.#target(device);
    const id = mac ? `mac:${mac}` : web ? `web:${web}` : t!.id;
    let ui = this.#uis.get(id);
    if (ui) return ui;
    const unity = t && this.#unityElements(t);
    const hooks: UiHooks = {
      beforeAction: () => {
        const proxy = this.#dev?.proxy;
        if (!proxy || !proxy.appsSeen) return undefined;
        const id = crypto.randomBytes(16).toString('hex');
        proxy.setTrace(id);
        this.#lastTrace = {id, at: Date.now()};
        return id;
      },
      jsErrors: unity ? since => unity.errors(since) : since => this.#jsErrors(since, t ? [t.id] : []),
      ...(unity
        ? {
            // Not the simulator's probe: it watches UIKit, and the main thread of a game is busy on every frame.
            appQuiet: (quietMs: number, timeoutMs: number) => unity.quiet(quietMs, timeoutMs),
            around: (cmd, args, next, call) => unity.around(cmd, args, next, call),
            close: () => unity.close(),
          }
        : t?.platform === 'apple' && this.#isLocalApple(t.s) ? {appQuiet: (quietMs: number, timeoutMs: number) => (t.s as AppleDriver).appQuiet(t.id, quietMs, timeoutMs)} : {}),
      networkIdle: async timeoutMs => {
        const proxy = this.#dev?.proxy;
        if (!proxy || !proxy.apps().length) return false;
        const deadline = Date.now() + timeoutMs;
        let waited = false;
        while (Date.now() < deadline) {
          const answers = await proxy.query<{inflight: number}>('idle', {}, 800);
          if (answers.every(a => a.data.inflight <= 0)) return waited;
          waited = true;
          await new Promise(r => setTimeout(r, 150));
        }
        return waited;
      },
      // An app launched a moment ago may still be in its window's opening animation: a desktop's freeform window
      // slides in for about a second, taking input where it is on the way while its nodes already say where it ends
      // up. Waited out once, on the first pointer action after a launch; later ones (a playing video never stops
      // animating) do not wait.
      beforePointer: async () => {
        // An app on the dev server: a round of hot updates just ended (or one may follow its registration) puts
        // React Native's "Refreshing…" view over it for a moment, and a touch then reaches no control.
        const proxy = this.#dev?.proxy;
        if (proxy && (t?.platform === 'apple' || t?.platform === 'android')) {
          const platform = t.platform === 'apple' ? 'ios' : 'android';
          const end = Date.now() + HOT_REGISTER_MS + HOT_ROUND_MS;
          for (let wait = hotSettleWait(proxy.hotClients(), Date.now(), platform); wait > 0 && Date.now() < end; wait = hotSettleWait(proxy.hotClients(), Date.now(), platform)) {
            await new Promise(r => setTimeout(r, Math.min(wait, end - Date.now())));
          }
        }
        // A web page just loaded is still booting its app: a tap before its handlers are attached goes nowhere.
        if (web) await ui!.command('settle', {}, 15_000).catch(() => undefined);
        const at = this.#launchedAt.get(id);
        if (at === undefined) return;
        this.#launchedAt.delete(id);
        if (t?.platform === 'android' && Date.now() - at < LAUNCH_SETTLE_MS) await ui!.command('settle', {}, 8000).catch(() => undefined);
      },
    };
    ui = mac
      ? new DeviceUi(this.#macRunner(mac), hooks, this.#macCrashes(mac))
      : web
      ? new DeviceUi(this.#webRunner(web), hooks, this.#webCrashes(web))
      : t!.platform === 'apple'
        ? t!.s instanceof RemoteApple
          ? new DeviceUi(new RemoteAppleRunner(t!.s, t!.id, this.#appleApp(t!.id)), hooks, new RemoteAppleCrashes(t!.s, t!.id, this.#appleApp(t!.id)))
          : new DeviceUi(new AppleRunner(t!.s as AppleDriver, t!.id, this.#appleApp(t!.id)), hooks, new AppleCrashWatcher(t!.s as AppleDriver, t!.id, this.#appleApp(t!.id)))
        : new DeviceUi(new AndroidRunner(t!.a, t!.id), hooks, new CrashWatcher(t!.a, t!.id, this.#androidApp(t!.id)));
    this.#uis.set(id, ui);
    return ui;
  }

  #visualDir() {
    return path.resolve(this.#loaded.root, this.config.visual ?? 'visual');
  }

  #flowsDir() {
    return path.resolve(this.#loaded.root, this.config.flows ?? 'flows');
  }

  /**
   * The device a suite runs a flow on and the app build on it: `exact`, the model and system with the app's version
   * and install time (Android) or its bundle's place and time (a simulator, where a reinstall moves it); `app`, the
   * same without the install (for a flow that names the files it covers). Undefined when either cannot be read (a
   * web or Mac app, a physical iPhone): a pass there is not kept.
   */
  async #appBuild(device?: string): Promise<{exact: string; app: string} | undefined> {
    try {
      const t = await this.#target(device);
      if (t.platform === 'android') {
        const pkg = this.config.app?.android;
        if (!pkg) return undefined;
        const out = await t.a.shell(t.id, `getprop ro.product.model; getprop ro.build.fingerprint; dumpsys package ${pkg} | grep -E "versionCode=|lastUpdateTime="`, 15_000);
        if (!/lastUpdateTime=/.test(out)) return undefined;
        const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
        return {exact: lines.join(' '), app: lines.filter(l => !/lastUpdateTime=/.test(l)).join(' ')};
      }
      const bundle = this.config.app?.apple;
      if (!bundle || !this.#isLocalApple(t.s)) return undefined;
      const sim = (await t.s.simulators()).find(x => x.udid === t.id);
      if (!sim || isPhysical(sim)) return undefined;
      const app = (await t.s.simctl(['get_app_container', t.id, bundle, 'app'], {timeoutMs: 20_000})).stdout.trim();
      const info = app ? fs.statSync(path.join(app, 'Info.plist'), {throwIfNoEntry: false}) : undefined;
      const model = `${sim.deviceType ?? sim.name.replace(/ \(pitbox \d+\)$/, '')} ${sim.runtime}`;
      return info ? {exact: `${model} ${app} ${info.mtimeMs} ${info.size}`, app: `${model} ${bundle}`} : undefined;
    } catch {
      return undefined;
    }
  }

  #flowFile(name: string): string {
    const candidates = [name, `${name}.flow`].flatMap(n => [path.resolve(this.#flowsDir(), n), path.resolve(this.#loaded.root, n)]);
    const file = candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
    if (!file) throw new Error(`no flow "${name}" in ${this.#flowsDir()}`);
    return file;
  }

  #loadFlow(name: string): string {
    return fs.readFileSync(this.#flowFile(name), 'utf8');
  }

  /** A flow's file as a validation error names it: relative to the project. */
  #flowName(name: string | undefined): string | undefined {
    return name === undefined ? undefined : path.relative(this.#loaded.root, this.#flowFile(name));
  }

  /** The Unity app of the config on this device; undefined without `unity`, or where its port cannot be reached. */
  #unityElements(t: {platform: 'apple'; s: AppleDevices; id: string} | {platform: 'android'; a: AndroidDriver; id: string}): UnityElements | undefined {
    const app = !this.config.unity ? undefined : t.platform === 'apple' ? this.#appleApp(t.id) : this.#androidApp(t.id);
    if (!app || (t.platform === 'apple' && !(this.#isLocalApple(t.s) && !isPhysicalUdid(t.id)))) return undefined;
    const elements = new UnityElements(app, t.platform === 'apple' ? {udid: t.id, reach: async port => port, leave: async () => undefined, appKeys: true} : androidRoute(t.a, t.id));
    this.#unity.set(t.id, elements);
    return elements;
  }

  /** The Unity app's log on the device a call means; undefined when the config has no Unity app. */
  async #unityLog(device?: string): Promise<{app: string; platform: string; lines: LogLine[]} | undefined> {
    if (!this.config.unity) return undefined;
    const t = await this.#target(device, {observe: true});
    await this.ui(t.id);
    const elements = this.#unity.get(t.id);
    if (!elements) throw new Error('the log of a Unity app is read on simulators, emulators and Android devices');
    const lines = await elements.log().catch((e: Error) => {
      throw new Error(`the Unity app does not answer (${e.message})\nhint: is it running, in a build with pitbox's Unity package? docs/unity.md`);
    });
    return {app: elements.app, platform: t.platform === 'apple' ? 'ios' : 'android', lines};
  }

  /** JS errors from the apps on the dev server, as crash events: those of the apps on `devices` when given. */
  async #jsErrors(since: number, devices: string[] = []) {
    const proxy = this.#dev?.proxy;
    if (!proxy) return [];
    return (await this.#errorsOn(await proxy.errorsSince(since), devices)).map(e => ({
      at: e.at,
      kind: 'js-error' as const,
      summary: `${e.message}${e.fatal ? ' (fatal)' : ''}`,
      lines: [...e.frames, ...(e.code ? [`> ${e.code}`] : [])],
    }));
  }

  /**
   * The device a run's steps go to, resolved once: a phone, an emulator or a simulator by its serial or udid, a web or
   * Mac app by its `web:` / `mac:` name. Named, it is that device (taken for the session on the way); not named, the
   * one a call without a device means — the session's only device, or the "several devices" error of a top-level call.
   */
  async #pinDevice(device?: string): Promise<string> {
    const mac = await this.#macTarget(device);
    if (mac) return `mac:${mac}`;
    const web = await this.#webTarget(device);
    if (web) return `web:${web}`;
    return (await this.#target(device)).id;
  }

  /**
   * A flow's steps against this engine. The device is resolved once, at the first step that needs one, and every step
   * after it gets that device by its id: no step resolves a device of its own, so a session holding several never
   * meets the "which one?" error halfway through a run, and a name that later matches two devices changes nothing.
   * `device X` in the flow resolves the next one the same way.
   *
   * A flow the run starts from inside itself (`run <flow>`, a `_` sub-flow, `as <user>`) gets a host of its own from
   * `nested()`, whose device is its parent's: the one the parent resolved, or resolves at the sub-flow's first step
   * that needs one. A `device X` in the sub-flow moves the rest of the sub-flow only; its parent goes on where it was.
   */
  #flowHost(device?: string, variant?: string, parent?: {at: () => Promise<string>; any: () => boolean}, used = new Set<string>(), offline = new Set<string>()): FlowHost {
    let pinned: Promise<string> | undefined;
    const at = (): Promise<string> => {
      if (!pinned && parent) return parent.at();
      pinned ??= this.#pinDevice(device).then(id => (used.add(id), id)).catch(e => {
        // Not kept when it fails: the step that asked reports why, and the next one asks again.
        pinned = undefined;
        // A run that names no device meets it at its first step that needs one, wherever that step is (in a sub-flow
        // too): it says that the run, not the step, is what lacks the device.
        if (device === undefined && /you hold several devices/.test((e as Error).message)) throw new Error(`${(e as Error).message}\nthis run names no device: \`pitbox run <flow> --device <id>\`, or device=<id> to the run tool`);
        throw e;
      });
      return pinned;
    };
    // Whether the run has a device without asking for one: named, resolved, or its parent's.
    const any = (): boolean => device !== undefined || !!pinned || !!parent?.any();
    // For steps that also run with no device at all (a tool, a backend-only state): the run's device once it has one.
    const ifAny = async (): Promise<string | undefined> => (any() ? at() : undefined);
    return {
      nested: () => this.#flowHost(undefined, variant, {at, any}, used, offline),
      jsErrors: since => this.#jsErrors(since, [...used].filter(d => !/^(web|mac):/.test(d))),
      stalls: since => [...used].flatMap(d => this.#unity.get(d)?.stalls(since) ?? []),
      log: line => this.#log(line),
      perf: async (reset, trace) => {
        const data = await this.methods.perf({device: await at(), reset, trace});
        return {data: data as PerfData, text: formatResult('perf', data)};
      },
      reshape: async (op, value) => this.methods[op]({device: await at(), value}),
      settings: async params => {
        // The settings tool sends network=… to the network method (mcp/server.ts); a flow's settings step does the same.
        const {network, ...rest} = params;
        const applied: string[] = [];
        if (network !== undefined) {
          const r = (await this.methods.network({device: await at(), profile: network})) as {applied: string | string[]};
          applied.push(...(Array.isArray(r.applied) ? r.applied : [r.applied]));
        }
        if (Object.keys(rest).length) applied.push(...((await this.methods.settings({device: await at(), ...rest})) as {applied: string[]}).applied);
        return applied;
      },
      capture: async (action, params) => this.methods.capture({device: await at(), action, ...params}) as Promise<Record<string, unknown>>,
      net: async params => {
        const d = await at();
        if (/^(web|mac):/.test(d)) throw new Error('net rules work in an app on the dev server, not in a web or Mac app');
        await this.methods.net({...params, device: d});
        offline.add(d);
      },
      push: async params => this.methods.push({device: await at(), ...params}) as Promise<Record<string, unknown>>,
      // The outermost run takes its network rules off, however it ended: the next flow starts with a network.
      ...(parent ? {} : {done: async () => {
        for (const d of offline) await this.methods.net({action: 'clear', device: d});
      }}),
      setDevice: async name => {
        const id = await this.#pinDevice(name);
        device = id;
        used.add(id);
        pinned = Promise.resolve(id);
      },
      ui: async () => this.ui(await at()),
      deviceId: at,
      platform: async () => {
        const d = await at();
        if (/^mac:/.test(d)) return 'mac';
        if (/^web:/.test(d)) return 'web';
        return (await this.#target(d)).platform === 'apple' ? 'ios' : 'android';
      },
      open: async (target, relaunch, args) => {
        const d = await at();
        const open = async () => (await this.methods.open({device: d, target, relaunch, ...(args ? {args} : {})})) as {totalMs?: number; jsMs?: number};
        // A link into the app (not a start or a restart): the next step sees what the link did.
        const r = target?.includes('://') && !relaunch && !args ? await (await this.ui(d)).afterLink(open) : await open();
        (await this.ui(d)).record(`open${relaunch ? '!' : ''}${target ? ` ${JSON.stringify(target)}` : ''}${Object.entries(args ?? {}).map(([k, v]) => ` ${k}=${JSON.stringify(v)}`).join('')}`);
        return {activityMs: r.totalMs, jsMs: r.jsMs};
      },
      goto: async (route, params) => {
        await this.#goto(await at(), route, params);
      },
      signIn: async user => runFlow(this.#flowHost(undefined, variant, {at, any}, used, offline), this.#loadFlow(this.#needSignIn()), {user}),
      // A tool's {apple_device} / {android_device} is the run's device on its platform.
      tool: async (name, params) => this.methods.tool({name, params, device: await ifAny()}) as Promise<{code: number | null; output: string}>,
      loadFlow: name => this.#loadFlow(name),
      shotFile: name => this.#shotFile(name),
      visual: async (name, masks, target) => (await this.ui(await at())).visual(variant ? `${name}@${variant}` : name, this.#visualDir(), {masks, target}),
      state: async name => {
        // With no device named and none held, a state is the backend's alone: no device is asked for.
        await this.methods.stateRestore({name, device: this.#leases.held().length ? await at() : await ifAny()});
      },
      screenshot: async (name, full) => {
        const d = await at();
        const base = variant ? path.join(variant, name ?? new Date().toISOString().replace(/[:.]/g, '-')) : name;
        if (full) {
          const file = path.join(this.#loaded.stateDir, 'shots', `${base ?? 'screen'}.png`);
          return ((await this.methods.screenshot({device: d, file})) as {file: string}).file;
        }
        return (await (await this.ui(d)).screenshot(this.#shotFile(base))).file;
      },
    };
  }

  #needSignIn(): string {
    if (!this.config.signIn) throw new Error('no signIn flow in the config');
    return this.config.signIn;
  }

  #shotFile(name?: string) {
    return inside(path.join(this.#loaded.stateDir, 'shots'), `${name ?? new Date().toISOString().replace(/[:.]/g, '-')}.jpg`, 'a screenshot name');
  }

  async #goto(device: string | undefined, route: string, params: Record<string, string>) {
    const template = this.config.routes?.[route];
    if (!template) throw new Error(`unknown route: ${route} (known: ${Object.keys(this.config.routes ?? {}).join(', ') || 'none'})`);
    const url = fillRoute(route, template, params);
    await (await this.ui(device)).afterLink(() => this.methods.open({device, target: url}));
    (await this.ui(device)).record(`goto ${route}${Object.entries(params).map(([k, v]) => ` ${k}=${JSON.stringify(v)}`).join('')}`);
    return url;
  }

  /** The link that points the app at the dev server (see `app.connect`). */
  connectUrl(host?: string): string | undefined {
    const dev = this.#dev;
    if (!dev) return undefined;
    const h = host ?? 'localhost';
    const devserver = `http://${h}:${dev.port}`;
    const template = this.config.app?.connect ?? (this.config.app?.android ? `pitbox.${this.config.app.android}://connect?devserver={host}:{port}` : undefined);
    if (!template) return undefined;
    return template.replace(/\{devserver\}/g, encodeURIComponent(devserver)).replace(/\{host\}/g, h).replace(/\{port\}/g, String(dev.port));
  }

  get android(): AndroidDriver | undefined {
    if (this.#android === undefined) {
      try {
        this.#android = new AndroidDriver();
      } catch {
        this.#android = null;
      }
    }
    return this.#android ?? undefined;
  }

  /**
   * A device as the JS debugger names its app: the model an Android app reports, the simulator's name. A serial
   * or udid is not in a debugger page's name, so with apps on two devices it would match neither.
   */
  async #jsDevice(device?: string): Promise<string | undefined> {
    if (!device) return undefined;
    const android = await this.android?.devices().catch(() => []);
    const a = android?.find(d => d.serial === device || d.avd === device || d.model === device);
    if (a) return a.model ?? device;
    const sims = await this.apple?.simulators().catch(() => []);
    return sims?.find(s => s.udid === device || s.name === device)?.name ?? device;
  }

  /**
   * The app connected to the dev server from `device` (a serial or udid), by its id there. The only one of the
   * platform is it; among several it is the one whose start time the device's own runtime gives. Undefined when they
   * cannot be told apart.
   */
  async #appOn(device: string, platform: string): Promise<number | undefined> {
    const apps = this.#dev?.proxy.apps().filter(a => a.hello?.platform === platform) ?? [];
    if (apps.length < 2) return apps[0]?.id;
    // Metro lists two emulators of one model as one page, so their names say nothing; the moment they booted does.
    if (platform === 'android' && this.android) {
      const out = await this.android.shell(device, 'echo $(cat /proc/uptime) $(date +%s%3N)', 5000).catch(() => '');
      const [up, , now] = out.trim().split(/\s+/).map(Number);
      const app = up && now ? appBootedAt(apps, now - up * 1000) : undefined;
      if (app) return app.id;
      const online = await this.android.devices().catch(() => []);
      const model = online.find(d => d.serial === device)?.model;
      if (online.filter(d => d.state === 'device' && d.model === model).length > 1) return undefined;
    }
    const name = await this.#jsDevice(device);
    const started = name ? await this.#dev!.js.startedOn(name).catch(() => undefined) : undefined;
    return started === undefined ? undefined : apps.find(a => a.hello?.startedAt === started)?.id;
  }

  /**
   * The errors without those of apps known to run on other devices. One from an app that is gone, or on a device that
   * cannot be told from another, stays: an error shown twice is better than one lost.
   */
  async #errorsOn<E extends {app: number}>(errors: E[], devices: string[]): Promise<E[]> {
    const apps = this.#dev?.proxy.apps() ?? [];
    if (!errors.length || !devices.length || apps.length < 2) return errors;
    const own = new Set<number>();
    for (const d of devices) {
      const t = await this.#target(d, {observe: true}).catch(() => undefined);
      if (!t) return errors;
      const id = await this.#appOn(t.id, t.platform === 'apple' ? 'ios' : 'android');
      if (id === undefined) return errors;
      own.add(id);
    }
    return errors.filter(x => own.has(x.app) || !apps.some(a => a.id === x.app));
  }

  /** The local simulators, or a remote Mac's when `apple.remote` names one. */
  get apple(): AppleDevices | undefined {
    const remote = this.config.apple?.remote;
    const key = remote ?? '';
    if (key !== this.#appleKey) {
      this.#appleKey = key;
      this.#apple = undefined;
    }
    if (this.#apple === undefined) {
      if (remote) {
        const token = process.env.PITBOX_REMOTE_TOKEN ?? this.config.apple?.token;
        this.#apple = token ? new RemoteApple(remote, token) : null;
      } else {
        try {
          this.#apple = new AppleDriver(this.config.apple?.team);
        } catch {
          this.#apple = null;
        }
      }
    }
    return this.#apple ?? undefined;
  }

  #needApple(): AppleDevices {
    const s = this.apple;
    if (!s) throw new Error(this.config.apple?.remote ? 'apple.remote is set but no token\nhint: set PITBOX_REMOTE_TOKEN to the token `pitbox serve-devices` printed on the Mac' : 'Apple simulators need macOS with Xcode\nhint: on another OS, run `pitbox serve-devices` on a Mac and set apple.remote');
    return s;
  }


  /**
   * The device a selector names, on either platform: a booted simulator by udid or name, else an Android device.
   * Without a selector, the only online device; Android alone keeps its old behaviour when no simulator runs.
   */
  /** A change to the screen's shape on an Android device; the device's UI session measures the screen again. */
  async #reshape<T extends Record<string, unknown>>(device: string | undefined, what: keyof typeof APPLE_HAS_NO, op: (a: AndroidDriver, serial: string) => Promise<T>) {
    const t = await this.#target(device);
    if (t.platform === 'apple') throw new Error(APPLE_HAS_NO[what]);
    const r = await op(t.a, t.id);
    this.#uis.get(t.id)?.screenChanged();
    return {serial: t.id, ...r};
  }

  readonly #webRunners = new Map<string, WebRunner>();

  /**
   * The web app a call is for: `web:<name>` (or `web` with one app), or with no device named, the only web app when
   * no phone, emulator or simulator is online. Undefined for native devices.
   */
  async #webTarget(device?: string): Promise<string | undefined> {
    const apps = Object.keys(this.config.web ?? {});
    if (device) {
      const m = /^web(?::(.+))?$/.exec(device);
      if (!m) return undefined;
      if (!apps.length) throw new Error('no web apps in the config — add web: {<name>: {url: …}}');
      const name = m[1] ?? (apps.length === 1 ? apps[0] : undefined);
      if (!name || !apps.includes(name)) throw new Error(`no web app "${m[1] ?? ''}" (known: ${apps.map(a => `web:${a}`).join(', ')})`);
      return name;
    }
    if (!apps.length) return undefined;
    const androids = this.android ? (await this.android.devices().catch(() => [])).filter(d => d.state === 'device').length : 0;
    const sims = this.apple ? (await this.apple.booted().catch(() => [])).length : 0;
    if (androids + sims) return undefined;
    if (apps.length === 1) return apps[0];
    throw new Error(`several web apps and no device online\nhint: pass a device: ${apps.map(a => `web:${a}`).join(', ')}`);
  }

  #webRunner(name: string): WebRunner {
    let r = this.#webRunners.get(name);
    if (!r) {
      r = new WebRunner(name, this.config.web![name]!, this.#loaded.root, this.#loaded.stateDir);
      this.#webRunners.set(name, r);
    }
    return r;
  }

  /** Uncaught page errors and console errors as the actions' crash reports. */
  #webCrashes(name: string) {
    const r = this.#webRunner(name);
    return {start: () => undefined, stop: () => undefined, since: (t: number) => r.events.filter(e => e.at >= t)};
  }

  readonly #macRunners = new Map<string, MacRunner>();

  /**
   * The Mac app a call is for: `mac:<name>` (or `mac` with one app), or with no device named, the only Mac app when
   * the config has no web app and no phone, emulator or simulator is online. Undefined for other devices.
   */
  async #macTarget(device?: string): Promise<string | undefined> {
    const apps = Object.keys(this.config.mac ?? {});
    if (device) return macDevice(device, apps);
    if (apps.length !== 1 || Object.keys(this.config.web ?? {}).length) return undefined;
    const androids = this.android ? (await this.android.devices().catch(() => [])).filter(d => d.state === 'device').length : 0;
    const sims = this.apple ? (await this.apple.booted().catch(() => [])).length : 0;
    return androids + sims ? undefined : apps[0];
  }

  #macRunner(name: string): MacRunner {
    let r = this.#macRunners.get(name);
    if (!r) {
      r = new MacRunner(name, this.config.mac![name]!, this.#loaded.root);
      this.#macRunners.set(name, r);
    }
    return r;
  }

  /** The Mac's crash reports of the app, as for a simulator app. */
  #macCrashes(name: string) {
    const r = this.#macRunner(name);
    const probe = {running: async () => (await r.call<{pid?: number}>('pid').catch(() => ({pid: undefined}))).pid !== undefined, slow: async () => false};
    return new AppleCrashWatcher(probe, '', r.cfg.app);
  }

  /** Simulators on this Mac: leased here. A remote Mac's are leased there. */
  #isLocalApple(s: AppleDevices | undefined): s is AppleDriver {
    return !!s && !(s instanceof RemoteApple);
  }

  /** The current boot of an Android device (its boot id), to tell it from an earlier device with its serial. */
  async #instance(platform: 'android' | 'apple', id: string): Promise<string | undefined> {
    if (platform !== 'android') return undefined;
    return (await this.android?.devices().catch(() => []))?.find(d => d.serial === id)?.instance;
  }

  /**
   * The device a call is for, on either platform: a booted simulator by udid or name, else an Android device. It is
   * leased to this daemon on the way (lease/devices.ts): a device another session holds is refused with its
   * holder's name. With no selector, only a device this session holds is chosen — never another session's, never a
   * running one nobody leased. `observe` reads without taking (logs, the app list, a screenshot); `platform`
   * narrows the choice.
   */
  async #target(device?: string, opts: {observe?: boolean; platform?: 'android' | 'apple'; retried?: boolean} = {}): Promise<{platform: 'android'; id: string; a: AndroidDriver} | {platform: 'apple'; id: string; s: AppleDevices}> {
    if (device && /^web(:|$)/.test(device)) throw new Error(`${device} is a web app: this needs a phone, an emulator or a simulator`);
    if (device && /^mac(:|$)/.test(device)) throw new Error(`${device} is a Mac app: this needs a phone, an emulator or a simulator`);
    if (device === 'watch') device = this.#sessionWatch(opts.platform);
    const s = opts.platform === 'android' ? undefined : this.apple;
    const a = opts.platform === 'apple' ? undefined : this.android;
    const local = this.#isLocalApple(s);
    const booted = s ? await s.booted().catch(() => []) : [];
    for (const b of booted) this.#simKinds.set(b.udid, b.kind);
    const take = <T extends {platform: 'android' | 'apple'; id: string}>(t: T, name?: string, instance?: string): T => {
      if (!opts.observe && (t.platform === 'android' || local)) this.#leases.claim(t.platform, t.id, {name, instance});
      return t;
    };
    if (device) {
      const hit = pickSimulator(booted, device);
      if (hit && s) return take({platform: 'apple' as const, id: hit.udid, s}, hit.name);
      if (s && !a) return take({platform: 'apple' as const, id: await s.resolve(device), s});
      const android = a ?? this.#needAndroid();
      const d = await android.pick(device);
      if (d.kind === 'wear') this.#wearSerials.add(d.serial);
      return take({platform: 'android' as const, id: d.serial, a: android}, d.avd, d.instance);
    }
    const online = a ? (await a.devices().catch(() => [])).filter(d => d.state === 'device') : [];
    for (const d of online) if (d.kind === 'wear') this.#wearSerials.add(d.serial);
    if (s && !local) {
      // A remote Mac's simulators as before; Android devices here are still leased.
      if (booted.length && !online.length) return {platform: 'apple', id: await s.resolve(), s};
      if (booted.length) throw new Error(`several devices online\nhint: pass a device: ${[...online.map(d => d.avd ?? d.serial), ...booted.map(b => b.name)].join(', ')}`);
    }
    // A physical iPhone or iPad is driven only when named: one plugged in to charge never takes a simulator's place.
    const candidates: Candidate[] = [...(local ? booted.filter(b => !isPhysical(b)).map(b => ({platform: 'apple' as const, id: b.udid, name: b.name})) : []), ...online.map(d => ({platform: 'android' as const, id: d.serial, name: d.avd ?? d.model, instance: d.instance}))];
    if (!candidates.length) {
      // Nothing online: the drivers' own errors say so. adb can answer empty while busy; its resolve asks again,
      // and a device it then finds goes through the same choice.
      if (s && !a) await s.resolve();
      else await (a ?? this.#needAndroid()).resolve();
      if (opts.retried) throw new Error('no device online');
      return this.#target(device, {...opts, retried: true});
    }
    const c = this.#leases.choose(candidates, {observe: opts.observe});
    return c.platform === 'apple' ? {platform: 'apple', id: c.id, s: s!} : {platform: 'android', id: c.id, a: a!};
  }

  /**
   * The device a tool's `{apple_device}` / `{android_device}` names: the one this session holds on that platform and
   * that is up now. Never `booted`, never the only device online, never another session's or one nobody leased: with
   * none, or several, the tool does not run.
   */
  async #sessionDevice(platform: 'apple' | 'android', tool: string): Promise<string> {
    const placeholder = `{${platform}_device}`;
    const what = platform === 'apple' ? 'booted simulator' : 'online Android device';
    let mine: {id: string; name?: string}[];
    if (platform === 'apple') {
      if (!this.apple) throw new Error(`tool ${tool} runs on ${placeholder}: there are no Apple simulators here`);
      if (!this.#isLocalApple(this.apple)) throw new Error(`tool ${tool} runs on ${placeholder}: the simulators are on a remote Mac, and the tool runs on this one`);
      // A watch taken for a pair is the phone's companion: {apple_device} is the phone.
      mine = (await this.apple.booted()).filter(x => this.#leases.holds('apple', x.udid) && !this.#leases.holderOf('apple', x.udid)?.lease.pairedWith).map(x => ({id: x.udid, name: x.name}));
    } else {
      const a = this.android ?? this.#needAndroid();
      mine = (await a.devices()).filter(d => d.state === 'device' && this.#leases.holds('android', d.serial, d.instance)).map(d => ({id: d.serial, name: d.avd ?? d.model}));
    }
    if (mine.length === 1) return mine[0]!.id;
    if (!mine.length) {
      throw new Error(`tool ${tool} runs on ${placeholder}, and this session holds no ${what}\nhint: \`device action=boot\` gives this session one of its own; the tool never falls back to another device`);
    }
    const list = mine.map(m => `${m.name ?? m.id} (${m.id})`).join(', ');
    throw new Error(`tool ${tool} runs on ${placeholder}, and this session holds several: ${list}\nhint: \`device action=release device=<id>\` gives back the ones the tool is not for`);
  }

  /** The phone, emulator or simulator a tool call names, taken for the session; none for a web or Mac app. */
  async #toolDevice(device?: string): Promise<{platform: 'apple' | 'android'; id: string} | undefined> {
    if (!device || /^(web|mac)(:|$)/.test(device)) return undefined;
    const t = await this.#target(device);
    // A remote Mac's simulator is not this machine's to name to a tool: the session's rule says why.
    if (t.platform === 'apple' && !this.#isLocalApple(t.s)) return undefined;
    return {platform: t.platform, id: t.id};
  }

  /** `yours`, `held by "…"` or `running, unleased` for device lists; nothing for an idle simulator nobody holds. */
  #holderTag(platform: 'android' | 'apple', id: string, instance?: string, running = true): {holder?: string} {
    const tag = this.#leases.tag(platform, id, instance, running);
    return tag ? {holder: tag} : {};
  }

  /** Shuts down a device this daemon gives back, with its UI session; a simulator pitbox created goes too. */
  async #shutdownHeld(h: Held) {
    await this.#uis.get(h.id)?.stop().catch(() => undefined);
    this.#uis.delete(h.id);
    this.#forwarded.delete(h.id);
    if (h.platform === 'apple') {
      const s = this.apple;
      const r = await s?.shutdown(h.id);
      if (h.created && this.config.devices?.deleteCreated !== false && this.#isLocalApple(s)) await this.#deleteCreated(s, h.id);
      return r;
    }
    const a = this.android;
    const r = await a?.shutdown(h.id);
    if (!a || !h.created || !h.name || this.config.devices?.deleteCreated === false) return r;
    const kept = await this.#deleteCreatedAvd(a, h.name);
    return kept ? {...r, note: kept} : r;
  }

  /**
   * Deletes an AVD pitbox created for a session: only one on its list whose folder is still the one it made, under
   * the lock its boots take. Waits (≤30 s) for its emulator to let go of it; answers why it stays when it does — a
   * later beat of any daemon, or `devices clean`, deletes it then.
   */
  async #deleteCreatedAvd(a: AndroidDriver, name: string): Promise<string | undefined> {
    const end = Date.now() + Engine.AVD_LET_GO_MS;
    while (Date.now() < end && a.lockedBy(name)) await new Promise(r => setTimeout(r, 500));
    return machineLock('android-boot', async () => this.#deleteAvdNow(a, name).note).catch((e: Error) => `${name} not deleted: ${e.message.split('\n')[0]}`);
  }

  /** The deletion itself, with the boot lock held: deleted, or why it stays (nothing when it is not pitbox's). */
  #deleteAvdNow(a: AndroidDriver, name: string): {deleted?: true; note?: string} {
    const id = `android:${name}`;
    const c = createdEntry(id);
    if (!c) return {};
    // Gone already, or someone made an AVD of this name after pitbox's copy went: not pitbox's to delete.
    if (!a.avdTaken(name) || (c.stamp && a.avdStamp(name) !== c.stamp)) {
      forgetCreated(id);
      return {};
    }
    if (a.lockedBy(name)) return {note: `${name} not deleted yet: its emulator still runs; a later beat or \`devices clean\` deletes it`};
    a.deleteAvd(name);
    forgetCreated(id);
    return {deleted: true};
  }

  /** What the created-devices list records about who made a device: this project, and whether it keeps it. */
  #createdBy(): {owner: string; keep?: true} {
    return {owner: this.#loaded.root, ...(this.config.devices?.deleteCreated === false ? {keep: true as const} : {})};
  }

  /**
   * Whether `devices clean` may delete a created device: this project's own, and one an older pitbox recorded without
   * a project only when asked (`all`). Another project's never — a shut-down twin it keeps is its next boot.
   */
  #mayClean(c: Created, all?: boolean): boolean {
    return c.owner === undefined ? !!all : c.owner === this.#loaded.root;
  }

  /** Copies no daemon deletes any more (a drop, a forced shutdown, a crash): deleted once nothing runs or holds them. */
  async #reapCopies(a: AndroidDriver, opts: {clean?: {all?: boolean}} = {}): Promise<string[]> {
    // A sweep takes the copies their sessions would have deleted; `devices clean` also this project's kept ones.
    const left = listCreated().filter(c => c.udid.startsWith('android:') && (!c.keep || (opts.clean && this.#mayClean(c, opts.clean.all))));
    if (!left.length) return [];
    return machineLock('android-boot', async () => {
      const deleted: string[] = [];
      const running = new Set((await a.devices().catch(() => [])).map(d => d.avd));
      const held = new Set(listLeases().filter(l => l.platform === 'android' && !staleReason(l, Date.now())).map(l => l.name));
      for (const c of left) {
        // A copy being made or booting right now is protected by the boot lock held here; the age is a second guard.
        if (Date.now() - c.at < Engine.COPY_GRACE_MS || running.has(c.name) || held.has(c.name) || a.lockedBy(c.name)) continue;
        if (this.#deleteAvdNow(a, c.name).deleted) deleted.push(c.name);
      }
      return deleted;
    });
  }

  /** Whether a created simulator's warm template is made in the background. Settable for tests. */
  static WARM_TEMPLATES = true;
  /** Waits until a template being made is quiet. Settable for tests. */
  static templateQuiet: (udid: string) => Promise<unknown> = udid => waitQuiet(() => readSimCpu(udid));
  /** Whether the Mac has room for a template's background boot: no boot warning, and it would not be a fourth device. */
  static templateRoom: (running: number) => boolean = running => running < 3 && !bootWarning('apple', running);

  /** How old a copy must be before a sweep may take it for a leftover. Settable for tests. */
  static COPY_GRACE_MS = 15 * 60_000;
  /** How long a release waits for a copy's emulator to let go of it before leaving the deletion to a sweep. */
  static AVD_LET_GO_MS = 30_000;
  /** How long a boot waits for this session's own emulator to come back online before answering about it. */
  static OWN_OFFLINE_WAIT_MS = 60_000;

  /** Deletes a simulator pitbox created — only one on its list of created ones, under the lock that creates them. */
  async #deleteCreated(s: AppleDriver, udid: string) {
    await machineLock('apple-create', async () => {
      if (!isCreated(udid)) return;
      await s.delete(udid);
      forgetCreated(udid);
    }).catch(() => undefined);
  }

  /** Gives every device back; those this daemon booted shut down unless the config keeps them. */
  async #releaseAll() {
    // The project's devices, also those another daemon of it left (one stopped as unreachable, one that crashed).
    this.#leases.adopt();
    // The pairs pitbox made with them go first; the watches go back below with everything else.
    for (const h of this.#leases.held()) await this.#dropPairsOf(h.id, {pairsOnly: true}).catch(() => undefined);
    const shutdown = this.config.devices?.shutdownOnRelease === false ? undefined : (h: Held) => this.#shutdownHeld(h);
    // Shut down only a device that still runs the boot pitbox made (an adopted lease's serial may be another
    // emulator's by now, its udid a simulator booted again by hand): judged on the devices running now.
    // Only the platforms of a device pitbox booted: a session with none (a web or mocks only stand) waits on no list.
    const booted = new Set(this.#leases.held().filter(h => h.booted).map(h => h.platform));
    const skip = new Set((['apple', 'android'] as const).filter(p => !booted.has(p)));
    const {online, unread} = shutdown && booted.size ? await this.#listRunning(skip) : {online: [], unread: new Set<string>()};
    const still = (l: Lease) => !unread.has(l.platform) && stillBootedByPitbox(l, online.find(d => d.platform === l.platform && d.id === l.device));
    const r = await this.#leases.releaseAll(shutdown, still);
    // A device left running (a physical one always is) keeps its runner's xcodebuild unless the session ends it.
    for (const h of r.released) {
      await this.#uis.get(h.id)?.stop().catch(() => undefined);
      this.#uis.delete(h.id);
      this.#forwarded.delete(h.id);
    }
    const failed = r.failed.map(f => `${f.held.name ?? f.held.id}: ${f.error} (still leased; the next release or the reaper tries again)`);
    return {released: r.released.map(h => h.name ?? h.id), shutDown: r.shutDown.map(h => h.name ?? h.id), ...(r.kept.length ? {keptRunning: r.kept.map(h => h.name ?? h.id)} : {}), ...(failed.length ? {notShutDown: failed} : {})};
  }

  async #shutdownNow(t: {platform: 'android'; id: string; a: AndroidDriver} | {platform: 'apple'; id: string; s: AppleDevices}) {
    await this.#uis.get(t.id)?.stop().catch(() => undefined);
    this.#uis.delete(t.id);
    if (t.platform === 'apple') return {udid: t.id, ...(await t.s.shutdown(t.id))};
    return {serial: t.id, ...(await t.a.shutdown(t.id))};
  }

  /** How many emulators and simulators run on this machine, whoever's they are. */
  async #runningDevices(): Promise<number> {
    const sims = this.#isLocalApple(this.apple) ? (await this.apple.booted().catch(() => [])).length : 0;
    const emus = this.android ? (await this.android.devices().catch(() => [])).filter(d => d.emulator).length : 0;
    return sims + emus;
  }

  /** Devices on their way up for this session: not online yet, and not to be dropped by the heartbeat. */
  readonly #booting = new Set<string>();

  /** Aborted when the daemon stops: every boot under way is cancelled (#bootSignal). */
  readonly #stopBoots = new AbortController();
  /** The signal of the client call running now: aborted when the client goes away before its answer (server.ts). */
  readonly #callSignal = new AsyncLocalStorage<AbortSignal | undefined>();
  /** Boots under way, with the undoing of a cancelled one: a stop waits for them before it gives devices back. */
  readonly #bootsUnderWay = new Set<Promise<unknown>>();

  /** What cancels a boot: the daemon stopping, and the client that asked for it going away. */
  #bootSignal(): AbortSignal {
    const call = this.#callSignal.getStore();
    return call ? AbortSignal.any([this.#stopBoots.signal, call]) : this.#stopBoots.signal;
  }

  /** Counts a boot as under way until it settles, its clean-up included. */
  #track<T>(boot: Promise<T>): Promise<T> {
    this.#bootsUnderWay.add(boot);
    void boot.catch(() => undefined).finally(() => this.#bootsUnderWay.delete(boot));
    return boot;
  }

  /**
   * The wait for a boot, given up as soon as `signal` is aborted: the boot is then cancelled, and the caller undoes
   * what it started (the emulator killed, the simulator shut down, its lease and its copy given back).
   */
  static untilCancelled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    void work.catch(() => undefined);
    const cancelled = () => new Error(`boot cancelled: ${String((signal.reason as Error)?.message ?? signal.reason ?? 'cancelled')}`);
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(cancelled());
      signal.addEventListener('abort', onAbort, {once: true});
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  /**
   * Boots a simulator for this session: the named one when it is shut down and nobody holds it, or already this
   * session's. When another session holds it, or it runs with no lease (another tool or an older pitbox may drive
   * it): a shut-down simulator of the same model and runtime that nobody holds, or a new one (`<name> (pitbox N)`,
   * deleted again when the session gives it back). Asked for a twin (`twin`: `boot --twin`, `devices.twin: always`), the
   * named simulator itself is never taken, free or this session's: a twin of it is, as when another session holds it.
   * Asked to clear a twin (`clearTwin`: `boot --clear-twin`, `devices.clearTwin`), a twin pitbox created and takes
   * again — shut down, held by nobody, so another session's or an earlier run's — is cleared (every app off with
   * its data and grants, its answer to the notification prompt forgotten, the keychain reset), and a shut-down
   * simulator pitbox did not create is not taken as a twin: it cannot be cleared, so a new one is made instead. The
   * named simulator itself is never cleared.
   */
  async #bootSimulator(s: AppleDriver, name: string, opts: {wipe?: boolean; headless?: boolean; audio?: boolean; slim?: boolean; twin?: boolean; clearTwin?: boolean}) {
    const sims = await s.simulators();
    const want = pickSimulator(sims, name);
    if (!want) return {...(await s.boot(name, opts)), platform: 'apple'};
    // A physical device has no twin to fall back on and nothing to boot: leased as it is, or not at all.
    if (isPhysical(want)) {
      const h = this.#leases.holderOf('apple', want.udid);
      if (h && !h.mine) throw new Error(`${want.name} is held by ${describeHolder(h.lease)}`);
      const r = await s.boot(want.udid, opts);
      this.#leases.claim('apple', want.udid, {name: want.name});
      return {...r, platform: 'apple'};
    }
    const owned = (x: Simulator) => !!this.#leases.holderOf('apple', x.udid)?.mine;
    // Shut down, not on its way up or down: a simulator booting or shutting down is someone's.
    const idle = (x: Simulator) => x.state === 'Shutdown' && !this.#leases.holderOf('apple', x.udid);
    let why: string | undefined;
    const order: Simulator[] = [];
    if (!opts.twin && (owned(want) || idle(want))) order.push(want);
    else {
      const h = this.#leases.holderOf('apple', want.udid);
      why = opts.twin ? `a twin of ${want.name} asked for (${TWIN_HOW})` : h ? `${want.name} is held by ${describeHolder(h.lease)}` : `${want.name} runs without a lease (another tool or an older pitbox may drive it): left alone`;
      const twins = sims.filter(x => x.udid !== want.udid && x.deviceType === want.deviceType && x.runtime === want.runtime && !isTemplate(x.udid));
      order.push(...twins.filter(owned), ...twins.filter(x => idle(x) && (!opts.clearTwin || isCreated(x.udid))));
    }
    let pick: Simulator | undefined;
    // A twin pitbox made, taken again from nobody: what an earlier run left on it is cleared when asked.
    let again = false;
    for (const x of order) {
      const fromNobody = x.udid !== want.udid && !owned(x) && isCreated(x.udid);
      try {
        this.#leases.claim('apple', x.udid, {name: x.name, booted: x.state !== 'Booted'});
        pick = x;
        again = fromNobody;
        break;
      } catch {
        // taken a moment ago by another session: the next one
      }
    }
    let created = false;
    let cloned = false;
    if (!pick) {
      // Named and leased under one machine-wide lock: two sessions never pick the same N.
      pick = await machineLock('apple-create', async () => {
        const taken = new Set((await s.simulators()).map(x => x.name));
        let n = 2;
        while (taken.has(`${want.name} (pitbox ${n})`)) n++;
        const made = await this.#cloneOrCreate(s, want, `${want.name} (pitbox ${n})`);
        recordCreated(made.sim.udid, made.sim.name, this.#createdBy());
        this.#leases.claim('apple', made.sim.udid, {name: made.sim.name, booted: true, created: true});
        cloned = made.cloned;
        return made.sim;
      });
      created = true;
      // The next session that needs one of this model gets a clone of a warm template: made now, in the background.
      if (!cloned) void this.#makeTemplate(s, want).catch(() => undefined);
    }
    const starting = pick.state !== 'Booted';
    // As an emulator of this session's: one that runs silent is not passed off as one with sound.
    if (opts.audio && !starting && !opts.wipe && (await s.silent(pick.udid)))
      throw new Error(`${pick.name} (${pick.udid}) runs without audio: boot audio=true does not restart it\nhint: give it back (device action=release) and boot again with audio=true`);
    const warning = starting ? bootWarning('apple', await this.#runningDevices()) : undefined;
    const signal = this.#bootSignal();
    let booting: ReturnType<AppleDriver['boot']> | undefined;
    this.#booting.add(pick.udid);
    try {
      const cfg = this.config.apple?.slim;
      const slim = (opts.slim ?? cfg !== false) ? (typeof cfg === 'object' ? cfg : true) : false;
      // The answers to the notification prompt are forgotten before the boot: SpringBoard holds them once it runs.
      const forgot = again && opts.clearTwin ? await this.#forgetNotificationAnswers(s, pick) : undefined;
      // A simulator pitbox made starts in the project's language, not the Mac's; one of the user's is left alone.
      booting = s.boot(pick.udid, {...opts, slim, ...(created ? {prefs: simPrefs(this.config.apple?.locale)} : {})});
      const r = await Engine.untilCancelled(booting, signal);
      // The boot pitbox made, on the lease: only while the simulator still runs it may a release or the reaper shut
      // it down (not one booted again later by hand or by Xcode on the same udid).
      if (!r.already && this.#leases.holderOf('apple', pick.udid)?.lease.booted) await this.#markAppleBoot(pick.udid);
      const cleared = again && opts.clearTwin ? await this.#clearTwin(s, pick, forgot ?? []) : undefined;
      // The UI runner takes 15–20 s to start (xcodebuild test-without-building): started now, it is up by the time
      // the agent has installed and opened its app, instead of holding up the first action. A failure here is
      // said by that action, which starts it again. Only on this Mac's own simulators: a stand-in driver (a test's)
      // would start a real xcodebuild against a simulator that does not exist.
      if (!r.already && s instanceof AppleDriver) void this.ui(pick.udid).then(u => u.warmUp()).catch(() => undefined);
      return {
        ...r,
        platform: 'apple',
        ...(why ? {instead: `${why}; ${created ? (cloned ? 'cloned a warm template as' : 'created') : 'took'} ${pick.name} instead`} : {}),
        ...(cleared ? {cleared} : {}),
        ...(warning ? {warning} : {}),
      };
    } catch (e) {
      // A boot cancelled (the daemon stopping, the client gone) is shut down: once given back it would be nobody's.
      // Shut down at once, which ends simctl's wait, and again once its boot settled, in case it came up after.
      if (starting && booting && signal.aborted) {
        await s.shutdown(pick.udid).catch(() => undefined);
        await Promise.race([booting.catch(() => undefined), new Promise(r => setTimeout(r, 20_000))]);
        await s.shutdown(pick.udid).catch(() => undefined);
      }
      if (starting) {
        this.#leases.release('apple', pick.udid);
        if (created) await this.#deleteCreated(s, pick.udid);
      }
      throw e;
    } finally {
      this.#booting.delete(pick.udid);
    }
  }

  /**
   * Clears a twin this boot took again (`clearTwin`): its apps and keychain (AppleDriver.clearApps). One that cannot be
   * cleared is shut down and given back, and the boot fails: a caller that asked for a clean twin never gets one
   * holding an earlier run's sign-in.
   */
  async #clearTwin(s: AppleDriver, pick: Simulator, forgot: string[]): Promise<string> {
    try {
      const {apps} = await s.clearApps(pick.udid);
      return `${apps.length ? `${apps.join(', ')} taken off with their data and privacy grants` : 'no app on it'}; keychain reset${forgot.length ? `; notification answers forgotten: ${forgot.join(', ')}` : ''}`;
    } catch (e) {
      await s.shutdown(pick.udid).catch(() => undefined);
      throw new Error(`${pick.name} could not be cleared: ${(e as Error).message.split('\n')[0]} — shut down and given back; boot again`);
    }
  }

  /**
   * Before a twin taken again boots (`clearTwin`): every app's answer to the notification prompt forgotten, which an
   * uninstall keeps (AppleDriver.forgetNotificationAnswers). A twin whose answers cannot be forgotten is given back
   * unbooted, and the boot fails, as one that cannot be cleared.
   */
  async #forgetNotificationAnswers(s: AppleDriver, pick: Simulator): Promise<string[]> {
    try {
      return await s.forgetNotificationAnswers(pick.udid);
    } catch (e) {
      throw new Error(`${pick.name} could not be cleared: ${(e as Error).message.split('\n')[0]} — given back; boot again`);
    }
  }

  /**
   * A new simulator like `want`: a clone of the warm template of its model and runtime when one is ready, shut down
   * and held by nobody; created empty otherwise. Runs under the lock that creates simulators.
   */
  async #cloneOrCreate(s: AppleDriver, want: Simulator, name: string): Promise<{sim: Simulator; cloned: boolean}> {
    const t = this.config.apple?.templates !== false && want.deviceType ? templateOf(want.deviceType, want.runtime) : undefined;
    if (t?.ready) {
      const src = (await s.simulators()).find(x => x.udid === t.udid);
      if (!src) forgetTemplate(t.udid);
      else if (src.state === 'Shutdown' && !this.#leases.holderOf('apple', src.udid)) {
        try {
          return {sim: await s.cloneFrom(src.udid, name), cloned: true};
        } catch {
          // A clone that fails is no reason to fail the boot: an empty simulator as before.
        }
      }
    }
    return {sim: await s.createLike(want, name), cloned: false};
  }

  /**
   * Makes the warm template of `like`'s model and runtime: a new simulator, booted slim and headless, left until it
   * is quiet, shut down. Only when the Mac has room — no boot warning and under three devices running, so a
   * background boot never makes a fourth — and once per model and runtime on the Mac. Held under a lease meanwhile,
   * so no session takes it; a leftover of a daemon that died making one is deleted by the next attempt.
   */
  async #makeTemplate(s: AppleDriver, like: Simulator): Promise<void> {
    if (!Engine.WARM_TEMPLATES || this.config.apple?.templates === false || !like.deviceType || !this.#isLocalApple(s)) return;
    const deviceType = like.deviceType;
    const old = templateOf(deviceType, like.runtime);
    if (old?.ready || (old?.pid && isAlive(old.pid))) return;
    if (!Engine.templateRoom(await this.#runningDevices())) return;
    const sim = await machineLock('apple-create', async () => {
      const again = templateOf(deviceType, like.runtime);
      if (again?.ready || (again?.pid && isAlive(again.pid))) return undefined;
      if (again) {
        await s.delete(again.udid).catch(() => undefined);
        forgetTemplate(again.udid);
      }
      const made = await s.createLike(like, templateName(deviceType, like.os));
      recordTemplate({udid: made.udid, name: made.name, deviceType, runtime: like.runtime, at: Date.now(), pid: process.pid});
      // Held apart from the session (whose devices the agent picks from): nobody takes it while it is made.
      acquireLease('apple', made.udid, TEMPLATE_HOLDER(), {name: made.name, ttlMs: DAEMON_TTL_MS});
      return made;
    });
    if (!sim) return;
    try {
      const cfg = this.config.apple?.slim;
      // A template is the Mac's, for every project: English and no keyboard introduction; a clone gets its project's
      // language when it boots.
      await s.boot(sim.udid, {headless: true, slim: cfg === false ? false : typeof cfg === 'object' ? cfg : true, prefs: simPrefs()});
      await Engine.templateQuiet(sim.udid);
      await s.shutdown(sim.udid);
      recordTemplate({udid: sim.udid, name: sim.name, deviceType, runtime: like.runtime, at: Date.now(), ready: true});
    } catch {
      await s.shutdown(sim.udid).catch(() => undefined);
      await machineLock('apple-create', async () => {
        await s.delete(sim.udid).catch(() => undefined);
        forgetTemplate(sim.udid);
      }).catch(() => undefined);
    } finally {
      releaseLease('apple', sim.udid, l => l.owner === TEMPLATE_HOLDER().owner);
    }
  }

  /** The kind of each simulator a call resolved (a watch takes `app.watch.apple`). */
  readonly #simKinds = new Map<string, string>();

  /** The app a call means on a simulator: the watch app on a watch (`app.watch.apple`), else `app.apple`. */
  #appleApp(udid?: string): string | undefined {
    if (udid && this.#simKinds.get(udid) === 'watch') return this.config.app?.watch?.apple ?? this.config.app?.apple;
    return this.config.app?.apple;
  }

  /** The app a call means on an Android device: the watch app on a Wear OS one (`app.watch.android`), else `app.android`. */
  #androidApp(serial?: string): string | undefined {
    if (serial && this.#wearSerials.has(serial)) return this.config.app?.watch?.android ?? this.config.app?.android;
    return this.config.app?.android;
  }

  /** Wear OS devices calls resolved (a watch takes `app.watch.android`), learnt from adb's device list. */
  readonly #wearSerials = new Set<string>();

  /** The Data Layer stand-in between a phone and a watch emulator (drivers/android/wearRelay.ts), made on first pair. */
  #wear?: WearRelay;

  #wearRelay(): WearRelay {
    this.#wear ??= new WearRelay((serial, command, timeoutMs) => this.#needAndroid().shell(serial, command, timeoutMs), {store: path.join(this.#loaded.stateDir, 'wear-pairs.json')});
    return this.#wear;
  }

  /** The watch this session paired (`device action=pair value=watch`): what the device selector `watch` names. */
  #sessionWatch(platform?: 'android' | 'apple'): string {
    const watches = this.#leases.held().filter(h => (!platform || h.platform === platform) && h.pairedWith);
    if (watches.length === 1) return watches[0]!.id;
    if (!watches.length) throw new Error('this session has no paired watch\nhint: device action=pair value=watch pairs one with the phone');
    throw new Error(`this session paired several watches: ${watches.map(w => `${w.name ?? w.id} (${w.id})`).join(', ')}\nhint: pass the watch by udid`);
  }

  /** How long a new pair may take to connect once both simulators run. */
  static PAIR_CONNECT_MS = 30_000;

  /**
   * Pairs an Apple Watch simulator with this session's phone, both leased to the session. Again with the same phone it
   * answers the pair it has. The watch: the named one (`watch=`, else `apple.watch`) when it is shut down, nobody holds
   * it and it is paired to no other phone, or a free twin, or a new one (`<name> (pitbox N)`, deleted with the
   * lease). A watch paired to another phone is never taken: that pair is someone's, whatever state it is in.
   */
  async #pairWatch(p: Params) {
    const s = this.apple;
    if (!this.#isLocalApple(s)) throw new Error(s ? "a remote Mac's simulators are not paired from here" : 'watch pairing needs Apple simulators (a Mac with Xcode)');
    const t = await this.#target(str(p, 'device'), {platform: 'apple'});
    const sims = await s.simulators();
    const phone = sims.find(x => x.udid === t.id);
    if (!phone || (phone.kind !== 'phone' && phone.kind !== 'foldable')) throw new Error(`${phone?.name ?? t.id} is not an iPhone: a watch pairs with an iPhone simulator\nhint: device=<iPhone udid>`);
    let pairs = await s.pairs();
    const held = (udid: string) => !!this.#leases.holderOf('apple', udid)?.mine;
    const wait = async (id: string) => {
      for (const end = Date.now() + Engine.PAIR_CONNECT_MS; ; ) {
        const pr = (await s.pairs().catch(() => [])).find(x => x.id === id);
        if (pr?.connected || Date.now() >= end) return pr;
        await new Promise(r => setTimeout(r, 1000));
      }
    };
    const answer = async (pairId: string, watch: {udid: string; name: string}, extra: Record<string, unknown> = {}) => {
      this.#simKinds.set(watch.udid, 'watch');
      const pr = await wait(pairId);
      // A phone booted slim by an older pitbox runs without the daemon WatchConnectivity rides on: the pair connects,
      // but the apps never hear each other, and nothing else says so.
      const linkOff = await s.watchLinkOff(phone.udid).catch(() => []);
      return {
        watch: watch.name,
        udid: watch.udid,
        phone: phone.name,
        pair: pairId,
        state: pr ? `${pr.active ? 'active' : 'inactive'}, ${pr.connected ? 'connected' : 'disconnected'}` : 'unknown',
        ...extra,
        ...(pr?.connected ? {} : {note: `not connected after ${Engine.PAIR_CONNECT_MS / 1000}s: the watch may still be starting; device action=list shows both`}),
        ...(linkOff.length ? {warning: `${phone.name} runs with ${linkOff.join(', ')} off, which WatchConnectivity needs: its apps and the watch's will not reach each other — shut the phone down and boot it again (device action=shutdown, then boot)`} : {}),
      };
    };

    // Again: the pair this session has with this phone.
    const mine = pairs.find(x => x.phone.udid === phone.udid && held(x.watch.udid) && this.#leases.holderOf('apple', x.watch.udid)?.lease.pairedWith === phone.udid);
    if (mine) {
      if (!mine.active) await s.activatePair(mine.id);
      if (mine.watch.state !== 'Booted') await this.#bootWatch(s, mine.watch.udid);
      return answer(mine.id, mine.watch, {already: true});
    }

    const pairedTo = new Map(pairs.map(x => [x.watch.udid, x.phone.udid]));
    const watches = sims.filter(x => x.kind === 'watch');
    const named = str(p, 'watch') ?? this.config.apple?.watch;
    const want = named ? pickSimulator(watches, named) : undefined;
    if (named && !want) throw new Error(`no watch simulator "${named}"\nhint: watch simulators here: ${[...new Set(watches.map(w => w.name))].join(', ') || 'none — create one in Xcode › Devices'}`);
    // Free: shut down, held by nobody, and paired to no phone but this one.
    const free = (x: Simulator) => x.state === 'Shutdown' && !this.#leases.holderOf('apple', x.udid) && (!pairedTo.has(x.udid) || pairedTo.get(x.udid) === phone.udid);
    const newest = [...watches].sort((a, b) => b.os.localeCompare(a.os, undefined, {numeric: true}));
    const order = want ? [want, ...watches.filter(x => x.udid !== want.udid && x.deviceType === want.deviceType && x.runtime === want.runtime)].filter(free) : newest.filter(free);
    let watch: Simulator | undefined;
    for (const x of order) {
      try {
        this.#leases.claim('apple', x.udid, {name: x.name, booted: true, pairedWith: phone.udid});
        watch = x;
        break;
      } catch {
        // taken a moment ago by another session: the next one
      }
    }
    let created = false;
    if (!watch) {
      const like = want ?? newest[0];
      if (!like) throw new Error('no watch simulator on this Mac to pair\nhint: add a watchOS runtime and a watch simulator in Xcode › Devices');
      watch = await machineLock('apple-create', async () => {
        const taken = new Set((await s.simulators()).map(x => x.name));
        let n = 2;
        while (taken.has(`${like.name} (pitbox ${n})`)) n++;
        const sim = await s.createLike(like, `${like.name} (pitbox ${n})`);
        recordCreated(sim.udid, sim.name, this.#createdBy());
        this.#leases.claim('apple', sim.udid, {name: sim.name, booted: true, created: true, pairedWith: phone.udid});
        return sim;
      });
      created = true;
    }
    const w = watch;
    let pairId = pairs.find(x => x.watch.udid === w.udid && x.phone.udid === phone.udid)?.id;
    let madePair = false;
    this.#booting.add(w.udid);
    try {
      if (!pairId) {
        pairId = await s.pair(w.udid, phone.udid);
        recordCreated(`pair:${pairId}`, `${w.name} ↔ ${phone.name}`, {phone: phone.udid, watch: w.udid, owner: this.#loaded.root});
        madePair = true;
      }
      pairs = await s.pairs();
      if (!pairs.find(x => x.id === pairId)?.active) await s.activatePair(pairId);
      await this.#bootWatch(s, w.udid);
    } catch (e) {
      if (madePair && pairId) {
        await s.unpair(pairId).catch(() => undefined);
        forgetCreated(`pair:${pairId}`);
      }
      if ((await s.simulators().catch(() => sims)).find(x => x.udid === w.udid)?.state === 'Booted') await s.shutdown(w.udid).catch(() => undefined);
      this.#leases.release('apple', w.udid);
      if (created) await this.#deleteCreated(s, w.udid);
      throw e;
    } finally {
      this.#booting.delete(w.udid);
    }
    return answer(pairId, w, created ? {created: true} : {});
  }

  /**
   * The Android phone a watch pair is for: the device named (when it is an Android one), else the one Android phone
   * this session holds when it holds no iPhone simulator. Undefined means an Apple pair.
   */
  async #androidPhone(p: Params): Promise<{serial: string; a: AndroidDriver} | undefined> {
    const a = this.android;
    if (!a) return undefined;
    const device = str(p, 'device');
    if (device) {
      const t = await this.#target(device);
      return t.platform === 'android' ? {serial: t.id, a: t.a} : undefined;
    }
    const held = this.#leases.held();
    if (held.some(h => h.platform === 'apple' && !h.pairedWith)) return undefined;
    const online = (await a.devices().catch(() => [])).filter(d => d.state === 'device' && d.kind !== 'wear' && held.some(h => h.platform === 'android' && h.id === d.serial && !h.pairedWith));
    return online.length === 1 ? {serial: online[0]!.serial, a} : undefined;
  }

  /**
   * Pairs a Wear OS emulator with this session's Android phone emulator through the Data Layer stand-in
   * (drivers/android/wearRelay.ts): both leased to the session, the same app on both. The watch: the one named
   * (`watch=`, else `android.watch`) — booted for the session when it is an AVD that does not run for it —, else a
   * Wear OS emulator this session holds, else the first Wear OS AVD. Again with the same phone it answers the pair
   * it has, with the last messages relayed.
   */
  async #pairAndroidWatch(p: Params) {
    await this.#restoreWear();
    const {serial: phone, a} = (await this.#androidPhone(p))!;
    const devices = await a.devices();
    const me = devices.find(d => d.serial === phone);
    if (me?.kind === 'wear') throw new Error(`${me.avd ?? phone} is a Wear OS device: a watch pairs with a phone\nhint: device=<phone serial>`);
    if (!me?.emulator) throw new Error(`${me?.avd ?? me?.model ?? phone} is not an emulator: the Wear OS relay pairs two emulators (a real phone and watch pair through the Play Store companion app)`);
    const relay = this.#wearRelay();
    const brief = (pair: NonNullable<ReturnType<WearRelay['pairOf']>>) => ({watch: pair.watch.name, serial: pair.watch.serial, phone: pair.phone.name, pair: pair.id, app: pair.pkg, nodes: {phone: pair.phone.node, watch: pair.watch.node}});
    const had = relay.pairOf(phone);
    if (had && had.phone.serial === phone && devices.some(d => d.serial === had.watch.serial && d.state === 'device')) {
      return {...brief(had), already: true, messages: had.messages, ...(had.log.length ? {last: had.log.slice(-3)} : {})};
    }
    const mineOnline = (d: AndroidDevice) => d.state === 'device' && this.#leases.holds('android', d.serial, d.instance);
    const named = str(p, 'watch') ?? this.config.android?.watch;
    let bootedHere = false;
    let watch = named ? devices.find(d => mineOnline(d) && (d.serial === named || d.avd === named)) : devices.find(d => mineOnline(d) && d.kind === 'wear' && d.serial !== phone);
    if (!watch) {
      const avd = named ?? a.avds().find(x => x.kind === 'wear')?.name;
      if (!avd) throw new Error('no Wear OS emulator to pair\nhint: create a Wear OS AVD (system-images;android-36;android-wear-signed), or set android.watch');
      if (!a.avds().some(x => x.name === avd)) throw new Error(`no AVD or emulator of this session "${avd}"\nhint: Wear OS AVDs here: ${a.avds().filter(x => x.kind === 'wear').map(x => x.name).join(', ') || 'none'}`);
      const r = (await this.#bootEmulator(a, avd, {headless: true})) as {serial?: string; already?: boolean};
      bootedHere = !r.already;
      watch = (await a.devices()).find(d => d.serial === r.serial);
      if (!watch) throw new Error(`${avd} did not come up to pair`);
    }
    if (watch.serial === phone) throw new Error('the phone and the watch are the same device');
    if (watch.kind !== 'wear') throw new Error(`${watch.avd ?? watch.serial} is not a Wear OS device`);
    this.#wearSerials.add(watch.serial);
    const pkg = str(p, 'pkg') ?? this.config.app?.android;
    const watchPkg = str(p, 'pkg') ?? this.#androidApp(watch.serial);
    if (!pkg || !watchPkg) throw new Error('no package: pass pkg or set app.android in the config');
    if (pkg !== watchPkg) throw new Error(`the phone app ${pkg} and the watch app ${watchPkg} differ: the Data Layer joins an app only with its own package on the other device`);
    let made: Awaited<ReturnType<WearRelay['pair']>>;
    try {
      made = await relay.pair(pkg, {serial: phone, name: me.avd ?? phone}, {serial: watch.serial, name: watch.avd ?? watch.serial});
    } catch (e) {
      // A watch booted for a pair that did not happen goes back down.
      if (bootedHere) await this.methods.release({device: watch.serial}).catch(() => undefined);
      throw e;
    }
    // The lease names the phone only once the pair exists.
    this.#leases.claim('android', watch.serial, {name: watch.avd, instance: watch.instance, pairedWith: phone});
    const {pair, warnings} = made;
    return {...brief(pair), relay: 'stand-in: messages go through pitbox, not Play services', ...(warnings.length ? {warnings} : {})};
  }

  /** Boots a watch for its pair and marks the boot on its lease (only that boot is shut down with the lease). */
  async #bootWatch(s: AppleDriver, udid: string) {
    const r = await s.boot(udid, {headless: true, audio: this.config.apple?.audio});
    if (!r.already) await this.#markAppleBoot(udid);
  }

  /**
   * Puts the boot pitbox just made on the simulator's lease. Its launchd_sim can show in the process list a moment
   * after `simctl` reports the boot: read again for a few seconds, or the lease would carry no mark and its release
   * would leave the simulator running as one pitbox did not boot.
   */
  async #markAppleBoot(udid: string) {
    for (let i = 0; i < 20; i++) {
      const marks = await this.#bootMarks();
      if (!marks) return;
      const mark = marks.get(udid);
      if (mark) return this.#leases.markBoot('apple', udid, mark);
      await new Promise(r => setTimeout(r, 250));
    }
  }

  /**
   * Undoes what a pair made for this simulator, before it is given back: the pairs pitbox made with it (only while a
   * pair still joins the very phone and watch it was made for), and, for a phone, the watch taken for it. A pair
   * pitbox did not make stays.
   */
  async #dropPairsOf(udid: string, opts: {pairsOnly?: boolean} = {}): Promise<string[]> {
    const wear = this.#wear?.pairOf(udid);
    if (wear) return this.#dropWearPair(wear.id, udid, opts);
    const s = this.apple;
    if (!this.#isLocalApple(s)) return [];
    const done: string[] = [];
    // Only pairs pitbox recorded making are looked up: a release with none costs no `simctl list pairs`.
    const made = listCreated().some(c => c.udid.startsWith('pair:') && (c.phone === udid || c.watch === udid));
    const pairs = made ? await s.pairs().catch(() => []) : [];
    for (const pr of pairs.filter(x => x.phone.udid === udid || x.watch.udid === udid)) {
      const c = createdEntry(`pair:${pr.id}`);
      if (!c || c.phone !== pr.phone.udid || c.watch !== pr.watch.udid) continue;
      await s.unpair(pr.id).catch(() => undefined);
      forgetCreated(`pair:${pr.id}`);
      done.push(`unpaired ${pr.watch.name}`);
    }
    for (const h of opts.pairsOnly ? [] : this.#leases.held().filter(x => x.platform === 'apple' && x.pairedWith === udid)) {
      const r = (await this.methods.release({device: h.id}).catch(() => undefined)) as {released?: string} | undefined;
      if (r?.released) done.push(`released ${r.released}`);
    }
    return done;
  }

  /**
   * `unpair value=watch` for a Wear OS relay pair: the device named (the phone or the watch) when it is in one, else
   * the session's paired Wear OS watch when it paired no Apple Watch. Undefined leaves it to the Apple pair.
   */
  async #androidUnpair(p: Params): Promise<Record<string, unknown> | undefined> {
    await this.#restoreWear();
    const named = str(p, 'device');
    let serial: string | undefined;
    if (named && named !== 'watch') {
      const t = await this.#target(named, {observe: true});
      if (t.platform !== 'android') return undefined;
      serial = t.id;
    } else {
      const held = this.#leases.held();
      if (!held.some(h => h.platform === 'android' && h.pairedWith) || held.some(h => h.platform === 'apple' && h.pairedWith)) return undefined;
      serial = this.#sessionWatch('android');
    }
    const pair = this.#wear?.pairOf(serial);
    if (!pair) {
      // A pairing only the apps still know (its daemon died): they forget it, and the watch paired for it goes back.
      const watchLease = this.#leases.held().find(h => h.platform === 'android' && h.pairedWith && (h.id === serial || h.pairedWith === serial));
      const pkg = this.config.app?.android;
      if (!pkg) throw new Error('no package: set app.android in the config');
      const sides = watchLease ? [watchLease.pairedWith!, watchLease.id] : [serial];
      const forgot: string[] = [];
      for (const s2 of sides) for (const app of new Set([pkg, this.#androidApp(s2)!])) if (await this.#wearRelay().forget(s2, app).catch(() => false)) forgot.push(s2);
      if (!forgot.length && !watchLease) throw new Error(`${serial} is in no watch pair of this session: unpair gives back only those\nhint: device action=pair value=watch`);
      const released = watchLease ? ((await this.methods.release({device: watchLease.id})) as {released?: string}).released : undefined;
      return {unpaired: watchLease?.name ?? serial, done: [`forgot a pairing pitbox no longer relayed on ${forgot.join(', ') || 'no device'}`], ...(released ? {released} : {})};
    }
    const done = await this.#dropWearPair(pair.id, serial, {pairsOnly: true});
    const released = this.#leases.held().some(h => h.platform === 'android' && h.id === pair.watch.serial) ? ((await this.methods.release({device: pair.watch.serial})) as {released?: string}).released : undefined;
    return {unpaired: pair.watch.name, done, ...(released ? {released} : {})};
  }

  /** Undoes a Wear OS relay pair: both apps forget it; given back by its phone, the watch paired for it goes too. */
  async #dropWearPair(id: string, serial: string, opts: {pairsOnly?: boolean} = {}): Promise<string[]> {
    const pair = await this.#wear?.unpair(id);
    if (!pair) return [];
    const done = [`unpaired ${pair.watch.name}`];
    if (!opts.pairsOnly && serial === pair.phone.serial && this.#leases.held().some(h => h.platform === 'android' && h.id === pair.watch.serial && h.pairedWith === serial)) {
      const r = (await this.methods.release({device: pair.watch.serial}).catch(() => undefined)) as {released?: string} | undefined;
      if (r?.released) done.push(`released ${r.released}`);
    }
    return done;
  }

  /**
   * Pairs pitbox made that nobody gives back any more (a session that died, a forced shutdown): unpaired once neither
   * of its simulators has a live lease. A pair whose simulators are no longer the two it was made for is only
   * forgotten.
   */
  async #sweepPairs(): Promise<number> {
    const s = this.apple;
    const left = listCreated().filter(c => c.udid.startsWith('pair:'));
    if (!left.length || !this.#isLocalApple(s)) return 0;
    const pairs = await s.pairs().catch(() => undefined);
    if (!pairs) return 0;
    const live = (udid?: string) => {
      const l = udid ? listLeases().find(x => x.platform === 'apple' && x.device === udid) : undefined;
      return !!l && !staleReason(l, Date.now());
    };
    let n = 0;
    for (const c of left) {
      const pr = pairs.find(x => `pair:${x.id}` === c.udid);
      if (!pr || pr.phone.udid !== c.phone || pr.watch.udid !== c.watch) {
        forgetCreated(c.udid);
        continue;
      }
      if (live(c.phone) || live(c.watch)) continue;
      await s.unpair(pr.id).catch(() => undefined);
      forgetCreated(c.udid);
      n++;
    }
    return n;
  }

  /**
   * Boots an emulator for this session: the instance of the AVD it holds, or a new one. When an instance of the AVD
   * runs for another session or with no lease, the new one starts beside it `-read-only`. Asked for a twin (`twin`),
   * the AVD itself is never booted or answered, free or this session's: a copy of it is (`<avd>_pitbox_N`).
   */
  async #bootEmulator(a: AndroidDriver, avd: string, opts: {twin?: boolean; wipe?: boolean; headless?: boolean; coldBoot?: boolean; audio?: boolean; camera?: string; slim?: boolean; gpu?: string}) {
    // This session's own: an instance of the AVD, or a copy pitbox made of it for this session (`boot` runs at the
    // start of every pass: it must not make a copy each time).
    // Found by this session's leases, in any state: a copy offline for a moment is still this session's.
    const copyOf = (name?: string) => (name ? createdEntry(`android:${name}`)?.like : undefined);
    const ownLease = this.#leases.held().find(h => h.platform === 'android' && ((!opts.twin && h.name === avd) || copyOf(h.name) === avd));
    // The leased emulator itself — its serial with its process (or, while the process is unknown, its AVD): never
    // another emulator that took the serial since. In adb in any state, or only in the emulators' discovery files
    // (adb restarting lists nothing for a moment).
    const findOwn = async (): Promise<AndroidDevice | undefined> => {
      if (!ownLease) return undefined;
      const fits = (x: {serial: string; instance?: string; avd?: string}) =>
        x.serial === ownLease.id && (ownLease.instance && x.instance ? x.instance === ownLease.instance : !x.avd || !ownLease.name || x.avd === ownLease.name);
      const listed = (await a.devices().catch(() => [])).find(fits);
      if (listed) return listed;
      const seen = a.running().find(fits);
      return seen ? {serial: seen.serial, state: 'not listed by adb', avd: seen.avd, emulator: true, instance: seen.instance} : undefined;
    };
    let own = await findOwn();
    // Offline under load, or adb reconnecting: waited for a while, never replaced by another copy. Gone for good: a
    // new boot.
    const end = Date.now() + Engine.OWN_OFFLINE_WAIT_MS;
    while (own && own.state !== 'device' && Date.now() < end) {
      await new Promise(r => setTimeout(r, 1000));
      own = await findOwn();
    }
    if (own) return this.#answerOwn(a, own, ownLease!.name, opts.audio, opts.camera);
    const signal = this.#bootSignal();
    const warning = bootWarning('android', await this.#runningDevices());
    let launch: Launch | undefined;
    let twin: string | undefined;
    let cloned = false;
    let warm = false;
    let why: string | undefined;
    let mineAlready: AndroidDevice | undefined;
    try {
      // From the decision until the new emulator shows (in adb, or on the AVD's lock), one boot at a time on the
      // machine: two sessions booting one AVD at once would both find it free, and each take the other's emulator.
      await machineLock('android-boot', async () => {
        // Cancelled while it waited for the lock: nothing launched.
        if (signal.aborted) await Engine.untilCancelled(Promise.resolve(), signal);
        const all = await a.devices();
        // Any state: an instance still starting (seen by its discovery file before adb lists it), or offline.
        const listed = all.filter(d => d.emulator && d.avd === avd);
        const starting = a
          .running()
          .filter(e => e.avd === avd && !listed.some(d => d.serial === e.serial))
          .map(e => ({serial: e.serial, state: 'starting', avd: e.avd, emulator: true, instance: e.instance}) as AndroidDevice);
        const running = [...listed, ...starting];
        // This session's own after all (seen only now, or only in a discovery file): answered, never copied.
        mineAlready = opts.twin ? undefined : running.find(d => this.#leases.holderOf('android', d.serial, d.instance)?.mine);
        if (mineAlready) return;
        const first = running[0];
        const h = first ? this.#leases.holderOf('android', first.serial, first.instance) : undefined;
        const locker = a.lockedBy(avd);
        const newInstance = running.length > 0 || !!locker || !!opts.twin;
        why = opts.twin ? `a twin of ${avd} asked for (${TWIN_HOW})` : h ? `${avd} runs for ${describeHolder(h.lease)}` : first ? `${avd} runs without a lease (still starting for another session, or another tool or an older pitbox drives it): left alone` : newInstance ? `${avd} is starting for another session` : undefined;
        // The emulator runs a second instance of an AVD only when every instance runs -read-only. Beside a writable
        // one (a normal boot, or one still starting) the session gets an AVD of its own: a copy of this one's config
        // with no data, deleted again when the session gives it back.
        const shareable = !opts.twin && running.length > 0 && running.every(d => a.readOnly(d.instance)) && (!locker || a.readOnly(locker));
        const made = newInstance && !shareable ? this.#createAvd(a, avd, bootMode(opts)) : undefined;
        twin = made?.name;
        cloned = !!made?.cloned;
        warm = !!made?.snapshot;
        // A copy of a warm template booted the way the template was starts from its snapshot. Any other copy boots
        // from empty data (a first boot, dexopt): more time. Neither saves a snapshot, so shutting it down is quick
        // and deleting it never waits on a snapshot being written.
        const copy = made ? (made.snapshot ? {snapshot: made.snapshot, timeoutMs: 600_000} : {noSnapshot: true, timeoutMs: 600_000}) : {};
        launch = await a.launch(twin ?? avd, {...opts, newInstance: newInstance && !twin, ...copy}, all);
        await Engine.untilCancelled(a.untilListed(launch), signal);
        // Held for seconds per boot (until the new emulator writes its discovery file): a queue of boots waits its
        // turn instead of being refused.
      }, 15 * 60_000);
      if (mineAlready) return this.#answerOwn(a, mineAlready, avd, opts.audio, opts.camera);
    } catch (e) {
      if (launch) await a.abort(launch);
      if (twin) await this.#deleteCreatedAvd(a, twin);
      throw e;
    }
    const name = twin ?? avd;
    const l = launch!;
    let r: Awaited<ReturnType<AndroidDriver['untilBooted']>>;
    try {
      r = await Engine.untilCancelled(a.untilBooted(l), signal);
    } catch (e) {
      // Not left running behind the session's back, nor its copy left on disk: also a boot cancelled (the daemon
      // stopping, the client gone), whose emulator has no lease yet and would be nobody's.
      await a.abort(l);
      if (twin) await this.#deleteCreatedAvd(a, twin);
      throw e;
    }
    const instance = (await a.devices().catch(() => [])).find(d => d.serial === r.serial)?.instance;
    try {
      const known = instance ?? l.instance;
      this.#leases.claim('android', r.serial, {name, booted: true, instance: known, ...(known ? {boot: known} : {}), ...(twin ? {created: true} : {})});
    } catch (e) {
      // Not leasable (held under its serial a moment ago): the emulator this launch started — known by its process —
      // is not left running behind the session's back.
      await a.abort(l);
      if (twin) await this.#deleteCreatedAvd(a, twin);
      throw new Error(`${(e as Error).message.split('\n')[0]} — the emulator this boot started was shut down again; boot again`);
    }
    // A copy that was to resume from the template's snapshot and booted cold instead (a guest up longer than the
    // boot took resumed): said, and the template made again, so the next copy loads one.
    const cold = warm && !(await this.#resumed(a, r.serial, r.ms));
    if (cold) forgetAvdTemplate(avdTemplateName(avd));
    const slimmed = await this.#slimEmulator(a, r.serial, opts.slim);
    const forwards = await this.ensureForwards(true).catch(() => []);
    // The next session that needs a copy of this AVD gets a clone of a warm template: made now, in the background.
    if (twin && (!cloned || cold)) void this.#makeAvdTemplate(a, avd, opts).catch(() => undefined);
    return {
      ...r,
      avd: name,
      forwards,
      ...(slimmed ? {slim: slimmed} : {}),
      ...(why ? {instead: twin ? `${why}; ${cloned ? 'cloned a warm template as' : 'created'} ${twin} instead` : `${why}; started another instance`} : {}),
      ...(r.readOnly ? {note: 'a second instance of the AVD (-read-only): what changes on it is gone when it shuts down'} : {}),
      ...(cold ? {note: `the warm template's snapshot did not load (another emulator version?): ${name} booted cold; the template is made again`} : {}),
      ...(warning ? {warning} : {}),
    };
  }

  #xcode?: Promise<string>;
  /** The Xcode a build would use, as `xcodebuild -version` says: a new Xcode is a new build. */
  #xcodeVersion(): Promise<string> {
    this.#xcode ??= run('xcodebuild', ['-version'], {timeoutMs: 30_000}).then(r => r.stdout.trim()).catch(() => '');
    return this.#xcode;
  }

  /**
   * Slims an emulator this session just booted (`android.slim`, default on; `slim` of the boot wins), or makes a
   * stock one of it: what pitbox disabled comes back. The boot's answer says what was done; a failure is said too,
   * never thrown — the emulator is up and usable either way.
   */
  async #slimEmulator(a: AndroidDriver, serial: string, want?: boolean): Promise<string | undefined> {
    const cfg = this.config.android?.slim;
    const sh = (c: string, t?: number) => a.shell(serial, c, t);
    try {
      if (!(want ?? cfg !== false)) {
        const back = await unslim(sh);
        const settings = await untune(sh);
        const parts = [...(back.length ? [`${back.length} background apps on again`] : []), ...(settings ? [`${settings} settings put back`] : [])];
        return parts.length ? `stock: ${parts.join(', ')}` : undefined;
      }
      const apps = describeSlim(await slim(sh, typeof cfg === 'object' ? cfg : {}));
      const t = await tune(sh, {animations: typeof cfg === 'object' && cfg.animations === true});
      return [apps, ...(t.off.length ? [`${t.off.join(', ')} off`] : []), ...(t.on.length ? [`${t.on.join(', ')} on again (kept)`] : []), ...(t.failed.length ? [`not turned off: ${t.failed.join(', ')}`] : [])].join('; ');
    } catch (e) {
      return `failed: ${(e as Error).message.split('\n')[0]}`;
    }
  }

  /**
   * A boot's answer about an emulator this session holds already. Asked for audio, one that runs without it is not
   * taken for it: the boot is refused and says how to start it again with audio.
   */
  async #answerOwn(a: AndroidDriver, own: AndroidDevice, name?: string, audio?: boolean, camera?: string) {
    const running = a.running().find(e => e.serial === own.serial && (!own.instance || e.instance === own.instance));
    if (audio && running?.audio === false)
      throw new Error(`${own.serial} (${own.avd ?? name ?? 'this session\'s emulator'}) runs without audio: boot audio=true does not restart it\nhint: give it back (device action=release) and boot again with audio=true`);
    if (camera && running && !sameCamera(running.camera, camera))
      throw new Error(`${own.serial} (${own.avd ?? name ?? 'this session\'s emulator'}) runs with camera ${running.camera ?? 'from its AVD'}: boot camera=… does not restart it\nhint: give it back (device action=release) and boot again with the camera; an image or a video changes without a restart: camera image|video <file>`);
    this.#leases.claim('android', own.serial, {name: own.avd ?? name, instance: own.instance});
    const forwards = await this.ensureForwards(true).catch(() => []);
    return {serial: own.serial, ms: 0, already: true, avd: own.avd ?? name, forwards, ...(own.state !== 'device' ? {note: `${own.serial} is ${own.state}: still this session's, not replaced`} : {})};
  }

  /**
   * A new AVD like `avd` (`<avd>_pitbox_N`, the lowest N from 2 with neither a pointer nor a folder), recorded as
   * pitbox's own before it exists (a sweep forgets a record without an AVD), stamped once made. Runs under the boot lock.
   */
  #createAvd(a: AndroidDriver, avd: string, mode: string): {name: string; cloned: boolean; snapshot?: string} {
    let n = 2;
    while (a.avdTaken(`${avd}_pitbox_${n}`)) n++;
    const name = `${avd}_pitbox_${n}`;
    const id = `android:${name}`;
    recordCreated(id, name, {like: avd, ...this.#createdBy()});
    let made: {name: string; cloned: boolean; snapshot?: string};
    try {
      made = this.#cloneAvdTemplate(a, avd, name, mode) ?? (a.createLike(avd, name), {name, cloned: false});
    } catch (e) {
      forgetCreated(id);
      throw e;
    }
    updateCreated(id, {stamp: a.avdStamp(name)});
    return made;
  }

  /**
   * A clone of `avd`'s warm template as `name`, when one is ready, made from the AVD as it is now and not running;
   * undefined otherwise. Its snapshot is loaded only by a boot like the template's. Runs under the boot lock.
   */
  #cloneAvdTemplate(a: AndroidDriver, avd: string, name: string, mode: string): {name: string; cloned: true; snapshot?: string} | undefined {
    if (!Engine.WARM_TEMPLATES || this.config.android?.templates === false) return undefined;
    const t = avdTemplateOf(avd);
    if (!t?.ready || !a.avdTaken(t.name)) return undefined;
    if (t.config !== a.avdConfigKey(avd) || a.lockedBy(t.name)) return undefined;
    try {
      a.cloneAvd(t.name, name);
    } catch {
      // A clone that fails is no reason to fail the boot: an empty copy as before.
      return undefined;
    }
    return {name, cloned: true, ...(t.mode === mode ? {snapshot: WARM_SNAPSHOT} : {})};
  }

  /** Whether an emulator resumed from a snapshot: its guest has been up longer than its boot took. */
  async #resumed(a: AndroidDriver, serial: string, bootMs: number): Promise<boolean> {
    // Unread (no answer, not a number): taken as resumed, never a false alarm.
    const m = /^\s*(\d+(?:\.\d+)?)\s/.exec(await a.shell(serial, 'cat /proc/uptime', 10_000).catch(() => ''));
    return !m || Number(m[1]) * 1000 > bootMs + 5000;
  }

  /** Waits until a template's emulator is quiet. Settable for tests. */
  static avdTemplateQuiet: (avd: string) => Promise<unknown> = avd => waitQuiet(() => readAvdCpu(avd), {cores: 0.5});
  /** Whether the machine has room for a template's background boot: no boot warning, and it would not be a fourth emulator. */
  static avdTemplateRoom: (running: number) => boolean = running => running < 3 && !bootWarning('android', running);

  /**
   * Makes `avd`'s warm template: a new AVD like it, booted slim the way `opts` boots, left until it is quiet, a
   * snapshot saved, shut down. Only when the machine has room, and once per AVD (again when the AVD changed). Held
   * under a lease meanwhile, so no session takes it; a leftover of a daemon that died making one is deleted by the
   * next attempt.
   */
  async #makeAvdTemplate(a: AndroidDriver, avd: string, opts: {headless?: boolean; gpu?: string; audio?: boolean; camera?: string; slim?: boolean}): Promise<void> {
    if (!Engine.WARM_TEMPLATES || this.config.android?.templates === false) return;
    // Made in the background, so each reason it is not made goes to the daemon log: never skipped unseen.
    const skip = (why: string) => this.#log(`avd template of ${avd}: not made, ${why}`);
    const config = a.avdConfigKey(avd);
    if (!config) return skip('its config.ini is unreadable');
    const current = (t?: ReturnType<typeof avdTemplateOf>) => !!t && ((t.ready && t.config === config) || (!t.ready && !!t.pid && isAlive(t.pid)));
    if (current(avdTemplateOf(avd))) return;
    const emulators = (await a.devices().catch(() => [])).filter(d => d.emulator).length;
    if (!Engine.avdTemplateRoom(emulators)) return skip(`no room (${emulators} emulators running, or the machine is loaded); the next copy tries again`);
    const name = avdTemplateName(avd);
    const mode = bootMode(opts);
    const ok = await machineLock('android-boot', async () => {
      const again = avdTemplateOf(avd);
      if (current(again)) return false;
      if (a.lockedBy(name)) {
        skip(`${name} is held by an emulator`);
        return false;
      }
      if (a.avdTaken(name)) a.deleteAvd(name);
      a.createLike(avd, name);
      recordAvdTemplate({name, like: avd, config, at: Date.now(), pid: process.pid});
      return true;
    });
    if (!ok) return;
    let serial: string | undefined;
    let l: Launch | undefined;
    try {
      // A daemon that stops cancels the template's boot too: its emulator is killed below (catch), and the stop
      // waits for that.
      const signal = this.#stopBoots.signal;
      if (signal.aborted) throw new Error('the daemon is stopping');
      const launched = await a.launch(name, {headless: opts.headless, gpu: opts.gpu, audio: opts.audio, camera: opts.camera, noSnapshot: true, timeoutMs: 600_000});
      l = launched;
      serial = (
        await this.#track(
          Engine.untilCancelled(a.untilBooted(launched), signal).catch(async e => {
            await a.abort(launched).catch(() => undefined);
            throw e;
          }),
        )
      ).serial;
      // Held apart from every session (whose devices the agent picks from): nobody takes it while it is made.
      acquireLease('android', serial, TEMPLATE_HOLDER(), {name, ttlMs: DAEMON_TTL_MS});
      await this.#slimEmulator(a, serial, opts.slim);
      await Engine.avdTemplateQuiet(name);
      await a.saveSnapshot(serial, WARM_SNAPSHOT);
      await a.shutdown(serial);
      recordAvdTemplate({name, like: avd, config, at: Date.now(), ready: true, mode});
    } catch {
      if (serial) await a.shutdown(serial).catch(() => undefined);
      else if (l) await a.abort(l).catch(() => undefined);
      await machineLock('android-boot', async () => {
        if (!a.lockedBy(name)) a.deleteAvd(name);
        forgetAvdTemplate(name);
      }).catch(() => undefined);
    } finally {
      if (serial) releaseLease('android', serial, l => l.owner === TEMPLATE_HOLDER().owner);
    }
  }

  #bundleId(p: Params, udid?: string): string {
    const id = str(p, 'pkg') ?? this.#appleApp(udid);
    if (!id) throw new Error('no bundle id: pass pkg or set app.apple in the config');
    return id;
  }

  #needAndroid(): AndroidDriver {
    const a = this.android;
    if (!a) throw new Error('adb not found — install Android SDK platform-tools or set ANDROID_HOME');
    return a;
  }

  #pkg(p: Params, serial?: string): string {
    const pkg = str(p, 'pkg') ?? this.#androidApp(serial);
    if (!pkg) throw new Error('no package: pass pkg or set app.android in the config');
    return pkg;
  }

  /** The forwarding under way, which the next one waits for. */
  #forwarding: Promise<unknown> = Promise.resolve();

  /**
   * Re-applies port forwards to devices that came online or lost them. Runs every few seconds, and on `up`, a
   * relay switch and a device taken: one at a time, as each reads and changes the same sets and the same device's
   * forwards (two at once would remove a forward the other just made).
   */
  ensureForwards(force = false): Promise<{serial: string; ports: number[]}[]> {
    const run = this.#forwarding.then(
      () => this.#ensureForwards(force),
      () => this.#ensureForwards(force),
    );
    this.#forwarding = run.catch(() => undefined);
    return run;
  }

  async #ensureForwards(force: boolean): Promise<{serial: string; ports: number[]}[]> {
    const android = this.android;
    const ports = exposedPorts(this.config);
    if (!ports.length) return [];
    const physical = await this.#ensureDeviceForwards(ports);
    if (!android) return physical;
    return [...physical, ...(await this.#ensureAndroidForwards(android, ports, force))];
  }

  /**
   * A physical iPhone or iPad this session holds does not share the Mac's network: the runner relays the exposed
   * ports on its loopback (`AppleRunner.reverse`). A runner that restarted has none, so they are asked for again.
   */
  async #ensureDeviceForwards(ports: number[]): Promise<{serial: string; ports: number[]; via?: string}[]> {
    const s = this.apple;
    if (!s || !this.#isLocalApple(s)) return [];
    // A session that holds no Apple device has none to relay to: no simctl or devicectl list, which can take minutes
    // on a Mac whose simulator service is cold, holds up the forwards (and `up`, queued behind them).
    if (!this.#leases.held().some(h => h.platform === 'apple')) return [];
    const devices = (await s.booted().catch(() => [])).filter(d => isPhysical(d) && this.#leases.holds('apple', d.udid));
    const applied: {serial: string; ports: number[]; via?: string}[] = [];
    for (const d of devices) {
      const missing = await (await this.ui(d.udid)).relayMacPorts(ports);
      if (!missing.length) continue;
      applied.push({serial: d.udid, ports: missing, via: 'runner'});
    }
    return applied;
  }

  async #ensureAndroidForwards(android: AndroidDriver, ports: number[], force: boolean): Promise<{serial: string; ports: number[]}[]> {
    const all = (await android.devices()).filter(d => d.state === 'device');
    for (const s of [...this.#forwarded]) if (!all.some(d => d.serial === s)) this.#forwarded.delete(s);
    // Only the devices this session holds: another session's emulator has its own stand and its own forwards.
    // A device taken offline (`network offline`) keeps no forwards: they would carry the stand past airplane mode.
    const online = all.filter(d => this.#leases.holds('android', d.serial, d.instance) && !this.#offline.has(d.serial));
    const verify = force || Date.now() - this.#lastForwardCheck > 30_000;
    if (verify) this.#lastForwardCheck = Date.now();
    // Each device on its own: a slow one does not hold up the others, and one that fails says so once all are done.
    const done = await Promise.allSettled(online.filter(d => verify || !this.#forwarded.has(d.serial)).map(d => this.#forwardDevice(android, d, ports, verify)));
    const failed = done.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    return done.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
  }

  /** One device's forwards: adb reverse or the runner's relay, whichever carries; tried again on the other way. */
  async #forwardDevice(android: AndroidDriver, d: AndroidDevice, ports: number[], verify: boolean): Promise<{serial: string; ports: number[]; via?: string}[]> {
    const applied: {serial: string; ports: number[]; via?: string}[] = [];
    const mode = this.config.android?.forward ?? 'auto';
    // A device seen for the first time is checked at once: a flow may need the stand seconds after a boot.
    const fresh = !this.#forwarded.has(d.serial);
    if (d.avd && this.#relayAvds().has(d.avd) && !this.#noRelay.has(d.serial)) this.#relayed.add(d.serial);
    if (this.#relayed.has(d.serial) || (mode === 'relay' && d.emulator)) {
      // The relay lives in the runner; a restarted runner has none, so re-apply when they are gone.
      const ui = await this.ui(d.serial);
      const r = await ui.command<{relayed: number[]}>('relays');
      const missing = ports.filter(p => !r.relayed.includes(p));
      if (missing.length) {
        // Only this stand's ports: a forward someone else made on the device is not ours to remove.
        for (const p of missing) await android.adb(['reverse', '--remove', `tcp:${p}`], d.serial).catch(() => undefined);
        await ui.command('relay', {ports: missing, target: '10.0.2.2'});
        applied.push({serial: d.serial, ports: missing, via: 'relay'});
      }
      this.#relayed.add(d.serial);
      this.#forwarded.add(d.serial);
      // The relay needs the emulator's network (the host alias); an image without one (some glasses) has only
      // loopback. Then adb reverse is the only way, and the device goes back to it for good.
      if (mode === 'auto' && (verify || fresh) && !(await this.#carriesSettled(d.serial, ports))) {
        await ui.command('unrelay');
        this.#relayed.delete(d.serial);
        this.#noRelay.add(d.serial);
        if (d.avd) this.#forgetRelay(d.avd);
        this.#forwarded.delete(d.serial);
        applied.push(...(await this.#forwardDevice(android, d, ports, true)));
      }
      return applied;
    }
    const have = await android.reverseList(d.serial);
    const missing = ports.filter(p => !have.includes(p));
    if (missing.length) {
      const now = await android.reverse(d.serial, missing);
      const failed = missing.filter(p => !now.includes(p));
      if (failed.length && d.emulator) {
        // A runner relay left by an earlier daemon outlives it and holds the ports on the device, so `adb
        // reverse` cannot bind them ("Address already in use"). Adopt the relay instead of reporting forwards
        // that do not exist.
        const ui = await this.ui(d.serial);
        const r = await ui.command<{relayed: number[]}>('relays');
        if (failed.every(p => r.relayed.includes(p))) {
          this.#relayed.add(d.serial);
          applied.push(...(await this.#forwardDevice(android, d, ports, true)));
          return applied;
        }
      }
      if (failed.length) throw new Error(`adb reverse could not forward ${failed.join(', ')} to ${d.serial} — a device process may hold the port`);
      applied.push({serial: d.serial, ports: missing});
    }
    this.#forwarded.add(d.serial);
    // `adb reverse` can list its forwards and carry nothing; on an emulator, try the relay then. It is
    // remembered for the AVD only once the relay is seen carrying data.
    if (mode === 'auto' && d.emulator && !this.#noRelay.has(d.serial) && (verify || fresh) && !(await this.#carriesSettled(d.serial, ports))) {
      this.#relayed.add(d.serial);
      this.#forwarded.delete(d.serial);
      applied.push(...(await this.#forwardDevice(android, d, ports, true)));
      if (this.#relayed.has(d.serial) && d.avd) this.#rememberRelay(d.avd);
    }
    return applied;
  }

  /** Phones and emulators on airplane mode through `network offline`: their stand forwards stay removed until online. */
  readonly #offline = new Set<string>();
  /** Serials whose forwards go through the runner's relay instead of `adb reverse`. */
  readonly #relayed = new Set<string>();
  /** Serials where the relay carried nothing either (no emulator network): adb reverse only. */
  readonly #noRelay = new Set<string>();

  /** Whether forwards carry data, asked twice a moment apart: right after a boot or a new forward the first answer can be a false no. */
  async #carriesSettled(serial: string, ports: number[]): Promise<boolean> {
    if (await this.#forwardCarries(serial, ports)) return true;
    await new Promise(r => setTimeout(r, 1500));
    return this.#forwardCarries(serial, ports);
  }

  /**
   * AVDs whose adb reverse was found broken — remembered so the next daemon relays them from the start. A fact
   * about the emulator on this machine, not about a project, so every project shares it.
   */
  #relayAvds(): Set<string> {
    const read = (file: string) => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as string[];
      } catch {
        return [];
      }
    };
    return new Set([...read(machineRelayFile()), ...read(path.join(this.#loaded.stateDir, 'relay-avds.json'))]);
  }

  // The list is machine-wide: read, changed and written under its lock, so two daemons never drop each other's entries.
  #forgetRelay(avd: string) {
    fs.mkdirSync(path.dirname(machineRelayFile()), {recursive: true});
    withLock(machineRelayFile(), () => {
      const set = this.#relayAvds();
      if (!set.delete(avd)) return;
      writeWhole(machineRelayFile(), JSON.stringify([...set]));
      // The project's own older list would bring it back.
      const local = path.join(this.#loaded.stateDir, 'relay-avds.json');
      try {
        const list = (JSON.parse(fs.readFileSync(local, 'utf8')) as string[]).filter(x => x !== avd);
        writeWhole(local, JSON.stringify(list));
      } catch {
        // no project list
      }
    });
  }

  #rememberRelay(avd: string) {
    fs.mkdirSync(path.dirname(machineRelayFile()), {recursive: true});
    withLock(machineRelayFile(), () => {
      const set = this.#relayAvds();
      set.add(avd);
      writeWhole(machineRelayFile(), JSON.stringify([...set]));
    });
  }

  /**
   * Whether data really flows from the device to the host on a forwarded port: an HTTP request sent from the
   * device to a port where the host answers HTTP must get bytes back. True when no port can be checked.
   */
  async #forwardCarries(serial: string, ports: number[]): Promise<boolean> {
    const android = this.android;
    if (!android) return true;
    const carries = async (port: number) => {
      const host = await httpAlive(`http://127.0.0.1:${port}/`, 1500);
      if (host.status === undefined) return true;
      // `Connection: close`: a server that keeps the connection open would hold nc for its whole timeout, seconds on
      // each port, with every app start waiting behind it. nc's input stays open a moment after the request: a phone's adb reverse over USB drops the whole connection
      // once the device side half-closes it, and a server slower than that never gets its answer through.
      const out = await android
        .shell(serial, `(printf 'GET / HTTP/1.0\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n'; sleep 1) | toybox nc -w 4 127.0.0.1 ${port} | head -c 12`, 15_000)
        .catch(() => '');
      return !!out.trim().length;
    };
    // Every HTTP port: one working forward must not hide a dead one.
    return (await Promise.all(ports.map(carries))).every(Boolean);
  }

  /** Whether another session holds the device: its forwards, settings and dialogs are that session's. */
  #othersHold(platform: 'android' | 'apple', id: string, instance?: string): boolean {
    const h = this.#leases.holderOf(platform, id, instance);
    return !!h && !h.mine;
  }

  /** Forwarding state per device this session may touch, for doctor and status. */
  async forwardHealth(): Promise<{serial: string; via: 'reverse' | 'relay'; carries: boolean}[]> {
    const android = this.android;
    if (!android) return [];
    const ports = exposedPorts(this.config);
    const out: {serial: string; via: 'reverse' | 'relay'; carries: boolean}[] = [];
    for (const d of (await android.devices()).filter(x => x.state === 'device' && !this.#othersHold('android', x.serial, x.instance) && !this.#offline.has(x.serial))) {
      out.push({serial: d.serial, via: this.#relayed.has(d.serial) ? 'relay' : 'reverse', carries: await this.#forwardCarries(d.serial, ports)});
    }
    return out;
  }

  /** Moves a device's forwards onto the runner's relay (emulators only). */
  async useRelay(serial: string): Promise<string> {
    this.#relayed.add(serial);
    const avd = (await this.android?.devices())?.find(d => d.serial === serial)?.avd;
    if (avd) this.#rememberRelay(avd);
    this.#forwarded.delete(serial);
    const r = await this.ensureForwards(true);
    return `forwards for ${serial} now go through the runner relay (${r.flatMap(a => a.ports).join(', ') || 'already in place'})`;
  }

  /**
   * Renews the device leases; a device that went away (shut down elsewhere, its serial now another emulator's) or
   * whose lease was taken away is dropped with its UI session and forwards. On a timer of its own, so a config that
   * fails to load or an adb that hangs does not stop it.
   */
  async #beat() {
    // Present is anything not shut down: a simulator booting, an emulator offline for a moment, a phone unauthorized.
    // Each platform's list on its own: a failing simctl does not keep the emulators from being judged.
    const online: Candidate[] = [];
    const unread = new Set<'apple' | 'android'>();
    try {
      const sims = this.#isLocalApple(this.apple) ? (await this.apple.simulators()).filter(x => x.state !== 'Shutdown') : [];
      online.push(...sims.map(x => ({platform: 'apple' as const, id: x.udid})));
    } catch {
      unread.add('apple');
    }
    try {
      const emus = this.android ? await this.android.devices() : [];
      online.push(...emus.map(d => ({platform: 'android' as const, id: d.serial, name: d.avd, instance: d.instance, offline: d.state === 'offline'})));
    } catch {
      unread.add('android');
    }
    const lost = this.#leases.beat(unread.size === 2 ? undefined : online, this.#booting, Date.now(), unread);
    await this.#reap(online, unread).catch(() => undefined);
    // Copies of AVDs nobody deletes any more: swept now and then, by whichever daemon beats.
    if (this.android && Date.now() - this.#lastReap > 5 * 60_000) {
      this.#lastReap = Date.now();
      await this.#reapCopies(this.android).catch(() => undefined);
    }
    // Watch pairs nobody gives back any more: likewise.
    await this.#restoreWear();
    if (Date.now() - this.#lastPairSweep > 5 * 60_000) {
      this.#lastPairSweep = Date.now();
      await this.#sweepPairs().catch(() => undefined);
    }
    for (const h of lost) {
      void this.#uis.get(h.id)?.stop().catch(() => undefined);
      this.#uis.delete(h.id);
      this.#forwarded.delete(h.id);
    }
  }

  /**
   * Ends the leases nobody released (lease/reap.ts): shuts down the devices pitbox booted for a holder that died or ran
   * out, once their grace is over, and clears the other stale leases — machine-wide, whichever project took them.
   */
  async #reap(online?: Running[], unread: Set<'apple' | 'android'> = new Set()) {
    const skip = new Set(unread);
    if (!this.#isLocalApple(this.apple)) skip.add('apple');
    if (!this.android) skip.add('android');
    if (!online) {
      const listed = await this.#listRunning(skip);
      online = listed.online;
      for (const p of listed.unread) skip.add(p);
    } else if (!skip.has('apple') && online.some(r => r.platform === 'apple' && !r.boot)) {
      // The beat's list names no simulator boots: read once here, as a shutdown is judged by them.
      const marks = await this.#bootMarks();
      if (marks) online = online.map(r => (r.platform === 'apple' ? {...r, boot: marks.get(r.id)} : r));
      else skip.add('apple');
    }
    const r = await reapLeases({
      running: online,
      unread: skip,
      shutdown: async (platform, id) => {
        await this.#uis.get(id)?.stop().catch(() => undefined);
        this.#uis.delete(id);
        this.#forwarded.delete(id);
        return platform === 'apple' ? (this.apple as AppleDriver).shutdown(id) : this.android!.shutdown(id);
      },
    });
    for (const line of describeReaped(r)) process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  }

  /** The boot each running local simulator is in (AppleDriver.bootMarks); undefined when it cannot be read. */
  async #bootMarks(): Promise<Map<string, string> | undefined> {
    const s = this.apple as (AppleDevices & {bootMarks?: () => Promise<Map<string, string>>}) | undefined;
    if (!s?.bootMarks || !this.#isLocalApple(s)) return undefined;
    return s.bootMarks().catch(() => undefined);
  }

  /**
   * Every running device of this machine with what tells its boot apart (an emulator's process, a simulator's
   * launchd_sim), for judging whether a lease may lead to a shutdown. A platform whose list cannot be read is unread.
   */
  async #listRunning(skip: Set<'apple' | 'android'> = new Set()): Promise<{online: Running[]; unread: Set<'apple' | 'android'>}> {
    const online: Running[] = [];
    const unread = new Set(skip);
    if (!this.#isLocalApple(this.apple)) unread.add('apple');
    if (!this.android) unread.add('android');
    try {
      if (!unread.has('apple')) {
        const sims = (await this.apple!.simulators()).filter(x => x.state !== 'Shutdown');
        const marks = await this.#bootMarks();
        online.push(...sims.map(x => ({platform: 'apple' as const, id: x.udid, name: x.name, ...(marks?.get(x.udid) ? {boot: marks.get(x.udid)} : {})})));
      }
    } catch {
      unread.add('apple');
    }
    try {
      if (!unread.has('android')) online.push(...(await this.android!.devices()).map(d => ({platform: 'android' as const, id: d.serial, name: d.avd, instance: d.instance})));
    } catch {
      unread.add('android');
    }
    return {online, unread};
  }

  #beatTimer?: NodeJS.Timeout;
  /** The last sweep of leftover AVD copies; 0: the first beat sweeps. */
  #lastReap = 0;
  #lastPairSweep = 0;
  #wearRestored?: Promise<void>;

  /**
   * Wear OS pairs a daemon that died left behind (its store): taken up while both devices are still this session's,
   * else undone. Once per daemon — at its start, and before any pair or unpair, whichever comes first.
   */
  #restoreWear(): Promise<void> {
    this.#wearRestored ??= (async () => {
      const a = this.android;
      if (!a || !fs.existsSync(path.join(this.#loaded.stateDir, 'wear-pairs.json'))) return;
      const online = new Set((await a.devices().catch(() => [])).filter(d => d.state === 'device').map(d => d.serial));
      const mine = (serial: string) => online.has(serial) && !!this.#leases.holderOf('android', serial)?.mine;
      await this.#wearRelay().restore(p => mine(p.phone) && mine(p.watch)).catch(() => undefined);
    })();
    return this.#wearRestored;
  }

  /** The last reason the watch tick failed, so the log has it once and not every tick. */
  #tickError?: string;

  startWatching() {
    void this.#restoreMocks();
    // A daemon that died while an iOS simulator's sound played left the Mac's input on the loopback: put it back.
    void this.#media.recoverInput().catch(() => undefined);
    const tick = async () => {
      try {
        await this.refresh();
        await this.ensureForwards();
        if (this.#dev && !this.#dev.proxy.listening) await this.#devUp(true);
        this.#tickError = undefined;
      } catch (e) {
        // Retried on the next tick (most are adb hiccups); written to the log once per new reason, not every 5 s.
        const why = (e as Error).message.split('\n')[0] ?? String(e);
        if (why !== this.#tickError) this.#log(`watch: ${why} (retrying every 5 s)`);
        this.#tickError = why;
      }
      this.#watchTimer = setTimeout(tick, 5000);
      this.#watchTimer.unref();
    };
    void tick();
    const beat = async () => {
      await this.#beat().catch(() => undefined);
      this.#beatTimer = setTimeout(beat, 30_000);
      this.#beatTimer.unref();
    };
    this.#beatTimer = setTimeout(beat, 30_000);
    this.#beatTimer.unref();
    // A daemon that starts sweeps at once: the one that took a lease may be the one that died.
    setTimeout(() => void this.#reap().catch(() => undefined), 5000).unref();
    // And takes up or undoes the Wear OS pairs a daemon that died left (its apps would point at a dead port).
    setTimeout(() => void this.#restoreWear(), 1000).unref();
  }

  /**
   * Daemon shutdown. Services keep running on purpose — keeping them warm is the point — and the next daemon
   * adopts them from the pid file; only `down` stops them. Actors, the mock and the browsers of the web apps belong to
   * the daemon and go. Device
   * leases stay with the project, and the devices keep running: the next daemon adopts them, and an agent mid-run
   * on a simulator does not lose it to a restart, a signal or a version swap. Only `release` (an explicit
   * `pitbox daemon stop`) gives them back, shutting down those this daemon booted.
   */
  /** The Mac's input put back if an iOS simulator's sound still holds it: the last thing a daemon does as it exits. */
  restoreMicInputSync() {
    this.#media.restoreInputSync();
  }

  async stopAll(opts: {release?: boolean} = {}) {
    // A boot under way has no lease yet that the next daemon could adopt: it is cancelled, its emulator or simulator
    // stopped and given back, before anything else goes. A boot that finished is a device like any other below.
    this.#stopBoots.abort(new Error('the daemon is stopping'));
    await Promise.allSettled([...this.#bootsUnderWay]);
    if (this.#watchTimer) clearTimeout(this.#watchTimer);
    if (this.#beatTimer) clearTimeout(this.#beatTimer);
    this.actors.stopAll();
    await this.#mock?.stop();
    this.#pushes.cancelScheduled();
    await this.#media.stopAll();
    await this.#gateway?.stop();
    // The apps forget their watch pairing: nothing would relay their messages any more.
    await this.#wear?.close().catch(() => undefined);
    await this.#dev?.stop();
    // A stop that keeps the devices leaves an iOS runner running for the next daemon: it takes it over in a moment
    // instead of a start of seconds. One that gives them back ends it.
    for (const ui of this.#uis.values()) await (opts.release ? ui.stop() : ui.detach()).catch(() => undefined);
    // A web app's browser starts on first use by any call (js eval, goto, downloads), not only through a device UI:
    // every one closes here, or it would outlive the daemon.
    for (const r of this.#webRunners.values()) await r.stop().catch(() => undefined);
    for (const r of this.#macRunners.values()) await r.stop().catch(() => undefined);
    if (opts.release) await this.#releaseAll().catch(() => undefined);
  }

  async #startMock() {
    const m = this.config.mocks?.llm;
    if (!m) return undefined;
    if (!this.#mock || this.#mock.port !== m.port || this.#mock.host !== (m.host ?? '127.0.0.1')) {
      await this.#mock?.stop();
      this.#mock = new LlmMock(m.port, m.fixtures ? resolveFrom(this.#loaded.root, m.fixtures) : undefined, m.host);
    }
    if (!this.#mock.running) await this.#mock.start();
    return {port: m.port, running: this.#mock.running};
  }

  /**
   * Notes that the stand's mocks are up (a whole `up`) or down (a whole `down`). The mocks live in the daemon and go
   * with it; the services it started outlive it and the next daemon adopts them — the mocks are brought back the same
   * way, from this note (#restoreMocks), so a daemon restarted, killed or replaced leaves no stand with its push or
   * LLM mock missing until the next `up`.
   */
  #rememberMocks(up: boolean) {
    const file = path.join(this.#loaded.stateDir, MOCKS_FILE);
    try {
      if (up) fs.writeFileSync(file, JSON.stringify({at: Date.now()}));
      else fs.rmSync(file, {force: true});
    } catch {
      // a state folder that cannot be written: the mocks come back with the next up instead
    }
  }

  /** At the start of a daemon: the mocks the stand had up before it, started again. */
  async #restoreMocks() {
    if (!fs.existsSync(path.join(this.#loaded.stateDir, MOCKS_FILE))) return;
    const llm = await this.#startMock().catch((e: Error) => ({error: e.message}));
    const push = await this.#startPushGateway().catch((e: Error) => ({error: e.message}));
    const said = [llm && `llm mock ${'error' in llm ? `failed: ${llm.error}` : `:${llm.port}`}`, push && `push gateway ${'error' in push && push.error ? `failed: ${push.error}` : `:${(push as {port?: number}).port}`}`].filter(Boolean);
    if (said.length) this.#log(`brought back the stand's mocks: ${said.join(', ')}`);
  }

  /** The stand's push gateway (`mocks.push`): APNs and FCM requests from the project's server, onto the devices. */
  async #startPushGateway() {
    const m = this.config.mocks?.push;
    if (!m) return undefined;
    const port = m.port ?? 4980;
    const host = m.host ?? '127.0.0.1';
    if (!this.#gateway || this.#gateway.port !== port || this.#gateway.host !== host) {
      await this.#gateway?.stop();
      this.#gateway = new PushGateway(this.#pushes, port, () => ({android: this.config.app?.android, apple: this.config.app?.apple}), host);
    }
    // A port someone else holds must not fail the whole stand: the rest comes up, the gateway says why it did not.
    if (!this.#gateway.running) await this.#gateway.start().catch((e: NodeJS.ErrnoException) => (this.#pushError = e.code === 'EADDRINUSE' ? `port ${port} is in use` : e.message));
    if (this.#gateway.running) this.#pushError = undefined;
    return {port, running: this.#gateway.running, error: this.#pushError};
  }

  /** RPC entry point. */
  /** A call of a client; `caller` is the session it comes from (the client's header), for the stand's records. */
  /** `signal`: aborted when the client goes away before its answer; a boot under way for the call is then cancelled. */
  async call(method: string, p: Params = {}, caller?: StandCaller, signal?: AbortSignal): Promise<unknown> {
    await this.refresh();
    const fn = (this.methods as Record<string, (p: Params) => Promise<unknown>>)[method];
    if (!fn) throw new Error(`unknown method: ${method}`);
    checkAppIds(p);
    this.services.seen(caller);
    return this.#callSignal.run(signal, () => fn(caller && STAND_METHODS.has(method) ? {...p, [CALLER]: caller} : p));
  }

  readonly methods = {
    ping: async () => ({pid: process.pid, root: this.#loaded.root, config: this.#loaded.file}),

    status: async () => {
      const ms = statusTiming.partMs;
      const [services, devices, simulators] = await Promise.all([
        inTime(this.services.status(), ms, []),
        this.android ? inTime(this.android.devices(), ms, []) : Promise.resolve([]),
        this.apple ? inTime(this.apple.booted(), ms, []) : Promise.resolve([]),
      ]);
      return {
        services,
        actors: this.actors.list(),
        mock: this.config.mocks?.llm ? {port: this.config.mocks.llm.port, running: this.#mock?.running ?? false, requests: this.#mock?.requests ?? 0} : undefined,
        push: this.config.mocks?.push ? {port: this.config.mocks.push.port ?? 4980, running: this.#gateway?.running ?? false, requests: this.#gateway?.requests ?? 0, error: this.#pushError} : undefined,
        devices: devices.map(d => ({...d, ...this.#holderTag('android', d.serial, d.instance, d.state === 'device')})),
        simulators: simulators.length ? simulators.map(x => ({udid: x.udid, name: x.name, os: x.os, ...(this.#isLocalApple(this.apple) ? this.#holderTag('apple', x.udid) : {})})) : undefined,
        exposed: exposedPorts(this.config),
        dev: this.#dev?.status(),
      };
    },

    up: async (p: Params) => {
      const names = list(p, 'services');
      const mock = names.length ? undefined : await this.#startMock();
      const push = names.length ? undefined : await this.#startPushGateway();
      if (!names.length) this.#rememberMocks(true);
      const blocked = !names.length || names.includes(DEVSERVER) ? await this.#claimDevPort() : undefined;
      // An empty list means every autostart service to `services.up`, the dev server included: none is asked for.
      const rest = blocked ? this.#withoutDev(names) : names;
      const services = blocked && !rest.length ? [] : await this.services.up(rest, {caller: callerOf(p)});
      if (blocked) services.push(blocked);
      const prewarm = !blocked && (!names.length || names.includes(DEVSERVER)) ? await this.#devUp(true) : undefined;
      // A stand the device cannot reach is up only on the Mac: said, not shown as no forwards at all.
      let forwardsError: string | undefined;
      const forwards = await this.ensureForwards(true).catch((e: Error) => ((forwardsError = e.message), []));
      return {services, mock, push, forwards, ...(forwardsError ? {forwardsError} : {}), prewarm};
    },

    down: async (p: Params) => {
      const names = list(p, 'services');
      if (!names.length) {
        this.#rememberMocks(false);
        this.actors.stopAll();
        await this.#mock?.stop();
        this.#pushes.cancelScheduled();
        await this.#gateway?.stop();
      }
      const services = await this.services.down(names, {force: bool(p, 'force'), caller: callerOf(p)});
      if (this.#dev && services.some(s => s.name === DEVSERVER && s.status === 'stopped')) await this.#dev.stop();
      // The whole stand down: the devices go back too (those pitbox booted shut down).
      const devices = names.length ? undefined : await this.#releaseAll();
      return {services, ...(devices?.released.length ? {devices} : {})};
    },

    restart: async (p: Params) => {
      const names = list(p, 'services');
      if (names.includes(DEVSERVER)) await this.#dev?.stop();
      const blocked = names.includes(DEVSERVER) ? await this.#claimDevPort() : undefined;
      const rest = blocked ? this.#withoutDev(names) : names;
      const services = blocked && !rest.length ? [] : await this.services.restart(rest, {force: bool(p, 'force'), caller: callerOf(p)});
      if (blocked) services.push(blocked);
      const prewarm = !blocked && names.includes(DEVSERVER) ? await this.#devUp(true) : undefined;
      return {services, prewarm};
    },

    devStatus: async () => {
      if (!this.#dev) throw new Error('no devserver in the config');
      const st = (await this.services.status()).find(s => s.name === DEVSERVER);
      return {service: st, ...this.#dev.status()};
    },

    devPrewarm: async () => {
      if (!this.#dev) throw new Error('no devserver in the config');
      return {prewarm: (await this.#devUp(true)) ?? []};
    },

    qr: async (p: Params) => {
      const dev = this.#dev;
      if (!dev) throw new Error('no devserver in the config');
      const host = bool(p, 'lan') ? (lanAddress() ?? 'localhost') : dev.publicHost();
      const url = this.connectUrl(host);
      if (!url) throw new Error('no connect link: set app.connect or app.android in the config');
      const file = path.join(this.#loaded.stateDir, 'qr.png');
      fs.mkdirSync(path.dirname(file), {recursive: true});
      await QRCode.toFile(file, url, {margin: 2, width: 360});
      const terminal = bool(p, 'terminal') ? await QRCode.toString(url, {type: 'terminal', small: true}) : undefined;
      const reachable = host === 'localhost' ? 'devices behind adb only — use lan=true (and devserver.host: lan) for a phone on Wi-Fi' : `devices that reach ${host}:${dev.port}`;
      return {url, file, terminal, reachable};
    },

    fresh: async () => {
      if (!this.#dev) throw new Error('no devserver in the config');
      await this.#dev.settled();
      return this.#dev.freshness();
    },

    appLog: async (p: Params) => {
      if (!this.#dev) throw new Error('no devserver in the config');
      const limit = num(p, 'limit') ?? 30;
      const device = str(p, 'device');
      // A named device: its own app's log, read from its runtime, never another device's (a watch next to the
      // phone that runs the dev build).
      if (device) {
        const name = (await this.#jsDevice(device))!;
        const r = await this.#dev.js.readOn<{log: Record<string, unknown>[]} | null>(name, `globalThis.__pitbox ? {log: globalThis.__pitbox.log.slice(-${Math.max(1, Math.floor(limit))})} : null`);
        if (!r.value) throw new Error(`the app on ${device} (${r.app}) runs without pitbox's in-app script: it was not loaded through the dev server proxy`);
        return {apps: [{app: r.app, entries: r.value.log}]};
      }
      const answers = await this.#dev.proxy.query<Record<string, unknown>[]>('log', {limit});
      return {apps: answers.map(a => ({app: a.app.id, platform: a.app.hello?.platform, entries: a.data}))};
    },

    appConsole: async (p: Params) => {
      const rank: Record<string, number> = {debug: 0, log: 1, info: 1, warn: 2, error: 3};
      const min = rank[str(p, 'level') ?? 'debug'] ?? 0;
      const grep = str(p, 'grep') ? new RegExp(str(p, 'grep')!, 'i') : undefined;
      const limit = num(p, 'limit') ?? 30;
      // A web app's console is the page's own, kept by its browser from the first load: no dev server in between.
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        const all = this.#webRunner(web).console;
        const matching = all.filter(e => rank[e.l]! >= min && (!grep || grep.test(e.m)));
        return {apps: [{app: `web:${web}`, platform: 'web', total: all.length, matching: matching.length, entries: matching.slice(-limit)}]};
      }
      const player = await this.#unityLog(str(p, 'device'));
      if (player) {
        const all = player.lines.map(({n, l, at, m, stack}) => ({n, l: l === 'exception' ? 'error' : l, at, m, from: stack.split('\n')[0] || undefined}));
        const matching = all.filter(e => (rank[e.l] ?? 1) >= min && (!grep || grep.test(e.m)));
        return {apps: [{app: player.app, platform: player.platform, total: all.length, matching: matching.length, entries: matching.slice(-limit)}]};
      }
      if (!this.#dev) throw new Error('no devserver in the config');
      const proxy = this.#dev.proxy;
      type Entry = {n: number; l: string; at: number; m: string; stack?: string};
      // A named device: its own app's console, when it can be told from the same app on another device.
      const device = str(p, 'device');
      const t = device ? await this.#target(device, {observe: true}) : undefined;
      const answers = await proxy.query<Entry[]>('console', {}, 3000, t ? await this.#appOn(t.id, t.platform === 'apple' ? 'ios' : 'android') : undefined);
      const apps = await Promise.all(
        answers.map(async a => {
          const all = Array.isArray(a.data) ? a.data : [];
          const matching = all.filter(e => (rank[e.l] ?? 1) >= min && (!grep || grep.test(e.m)));
          const shown = matching.slice(-limit);
          const entries = await Promise.all(shown.map(async ({stack, ...e}) => ({...e, from: stack ? (await proxy.callSite(a.app, stack))[0] : undefined})));
          return {app: a.app.id, platform: a.app.hello?.platform, total: all.length, matching: matching.length, entries};
        }),
      );
      return {apps};
    },

    appErrors: async (p: Params) => {
      const since = Date.now() - (num(p, 'minutes') ?? 30) * 60_000;
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        // The page's uncaught errors, rejected promises and console errors, with the stack the browser gave.
        const errors = this.#webRunner(web).events.filter(e => e.at >= since).map(e => ({at: e.at, app: `web:${web}`, platform: 'web', message: e.summary, fatal: false, frames: e.lines, symbolicated: true}));
        return {errors: errors.slice(-(num(p, 'limit') ?? 5))};
      }
      const player = await this.#unityLog(str(p, 'device'));
      if (player) {
        const errors = player.lines.filter(l => l.l === 'exception' && l.at >= since).map(l => ({at: l.at, app: player.app, platform: player.platform, message: l.m, fatal: false, frames: l.stack.split('\n').filter(Boolean), symbolicated: true}));
        return {errors: errors.slice(-(num(p, 'limit') ?? 5))};
      }
      if (!this.#dev) throw new Error('no devserver in the config');
      const device = str(p, 'device');
      const errors = await this.#errorsOn(await this.#dev.proxy.errorsSince(since), device ? [device] : []);
      return {errors: errors.slice(-(num(p, 'limit') ?? 5))};
    },

    appTree: async (p: Params) => {
      if (!this.#dev) throw new Error('no devserver in the config');
      type TreeNode = {s: number; d: number; c: string; id?: string; l?: string; t?: string; hidden?: boolean};
      const answers = await this.#dev.proxy.query<{error?: string; surfaces?: number; nodes?: TreeNode[]; truncated?: boolean}>('tree', {limit: num(p, 'limit') ?? 600}, 5000);
      return {apps: answers.map(a => ({app: a.app.id, platform: a.app.hello?.platform, ...a.data}))};
    },

    net: async (p: Params) => {
      if (!this.#dev) throw new Error('no devserver in the config');
      const proxy = this.#dev.proxy;
      const action = str(p, 'action') ?? 'list';
      // With a device the rules are its app's alone; other devices on the same dev server go on undisturbed.
      const named = str(p, 'device');
      const t = named ? await this.#target(named) : undefined;
      const scope = t ? {device: t.id, platform: t.platform === 'apple' ? 'ios' : 'android'} : {};
      const others = t ? proxy.rules.filter(r => r.device !== t.id) : [];
      let waiting: string[] = [];
      const appOf = (device: string, platform: string) => this.#appOn(device, platform);
      if (action === 'clear') waiting = await proxy.setRules(others, appOf);
      else if (action === 'offline') {
        const id = t ? `-${crypto.randomBytes(2).toString('hex')}` : '';
        waiting = await proxy.setRules([
          ...others,
          {id: `offline-http${id}`, kind: 'http', match: '*', action: 'fail', ...scope},
          {id: `offline-ws${id}`, kind: 'ws', match: '*', action: 'freeze', ...scope},
        ], appOf);
      } else if (action !== 'list') {
        if (!['fail', 'mock', 'delay', 'freeze'].includes(action)) throw new Error('net action: fail | mock | delay | freeze | offline | clear | list');
        let body: unknown = p.body;
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body);
          } catch {
            // plain text body
          }
        }
        const rule = {
          id: `r${proxy.rules.length + 1}-${crypto.randomBytes(2).toString('hex')}`,
          kind: (str(p, 'kind') as 'http' | 'ws' | undefined) ?? (action === 'freeze' ? 'ws' : 'http'),
          match: str(p, 'match') ?? '*',
          action: action as 'fail' | 'mock' | 'delay' | 'freeze',
          status: num(p, 'status'),
          body,
          ms: num(p, 'ms'),
          ...scope,
        };
        waiting = await proxy.setRules([...proxy.rules, rule], appOf);
      }
      return {rules: proxy.rules, apps: proxy.apps().length, ...(waiting.length ? {waiting} : {})};
    },

    jsEval: async (p: Params) => {
      // A web app: the expression runs in its page, not in a phone's runtime.
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        const t0 = Date.now();
        const r = await this.#webRunner(web).evaluate(req(p, 'expr'), (num(p, 'timeout') ?? 10) * 1000);
        return {...r, app: `web:${web}`, apps: 1, picked: true, ms: Date.now() - t0};
      }
      if (!this.#dev) throw new Error('no devserver in the config');
      return this.#dev.js.evaluate(req(p, 'expr'), await this.#jsDevice(str(p, 'device')), (num(p, 'timeout') ?? 10) * 1000);
    },

    jsLog: async (p: Params) => {
      if (!this.#dev) throw new Error('no devserver in the config');
      const exprs = jsExprs(p.exprs);
      return this.#dev.js.log(req(p, 'at'), exprs, await this.#jsDevice(str(p, 'device')));
    },

    jsHits: async (p: Params) => {
      if (!this.#dev) throw new Error('no devserver in the config');
      return this.#dev.js.hits(str(p, 'id'), num(p, 'limit') ?? 20);
    },

    jsClear: async (p: Params) => {
      if (!this.#dev) throw new Error('no devserver in the config');
      return this.#dev.js.clear(str(p, 'id'));
    },

    // A build with the bundle inside: written from the running bundler into the app's sources, then built.
    devEmbed: async () => {
      if (!this.#dev) throw new Error('no devserver in the config');
      if (!this.#dev.proxy.listening) throw new Error('the dev server is not running: the bundle comes from it (stand up)');
      const r = await this.#dev.embed();
      // The bundle sits in the app's sources: say so when git would pick it up.
      const tracked = await Promise.all(
        r.bundles.filter(b => b.file).map(async b => ((await run('git', ['check-ignore', '-q', b.file!], {cwd: path.dirname(b.file!), timeoutMs: 10_000})).code === 1 ? b.file! : undefined)),
      );
      return {...r, notIgnored: tracked.filter(Boolean)};
    },

    devReload: async () => {
      if (!this.#dev) throw new Error('no devserver in the config');
      await this.#dev.reload();
      return {reloaded: true};
    },

    // Push notifications: send (simple fields, a payload file, raw APNs or FCM), tap, clear, grant, status, log,
    // bind (a device token to a device, for the stand's gateway).
    push: async (p: Params) => {
      const action = str(p, 'action') ?? 'send';
      const device = str(p, 'device');
      const app = str(p, 'app') ?? str(p, 'pkg') ?? str(p, 'bundle') ?? str(p, 'package');
      if (app !== undefined && !APP_ID.test(app)) throw new Error(`app: not a package name or bundle id: ${JSON.stringify(app)}`);
      switch (action) {
        case 'send': {
          const file = str(p, 'file');
          const fromFile = file ? fromPayloadFile(JSON.parse(fs.readFileSync(path.resolve(this.#loaded.root, file), 'utf8'))) : {};
          const {action: _a, file: _f, pkg: _p, bundle: _b, package: _k, ...rest} = p;
          return {action, ...(await this.#pushes.send({...fromFile, ...rest, device, app} as Parameters<PushCenter['send']>[0]))};
        }
        case 'tap':
          return {action, ...(await this.#pushes.tap({device, app, title: str(p, 'title'), expect: str(p, 'expect') as TapExpect | undefined}))};
        case 'clear':
          return {action, ...(await this.#pushes.clear({device, app}))};
        case 'grant':
          return {action, ...(await this.#pushes.grant({device, app}))};
        case 'status':
          return {action, ...(await this.#pushes.status({device, app}))};
        case 'log': {
          // wait (ms) waits for a push recorded after this call (a scheduled one, or a gateway delivery) instead of
          // answering with the log as it is now.
          const waitMs = num(p, 'wait') ?? 0;
          const gateway = this.#gateway?.running ? this.#gateway.port : undefined;
          if (!(waitMs > 0)) return {action, log: this.#pushes.log.slice(-(num(p, 'limit') ?? 10)), gateway};
          const since = Date.now();
          const r = await this.#pushes.waitLog({since, waitMs, device: device ? (await this.#target(device)).id : undefined});
          return {action, log: r.log.slice(-(num(p, 'limit') ?? 10)), gateway, waited: {ms: r.waitedMs, arrived: r.arrived, since}};
        }
        case 'activity':
          return {
            action,
            ...(await this.#pushes.activity({device, app, event: str(p, 'event'), type: str(p, 'type'), attributes: p.attributes, state: p.state, stale: p.stale, dismissal: p.dismissal, relevance: p.relevance, alert: p.alert, id: str(p, 'id'), token: str(p, 'token'), timestamp: p.timestamp})),
          };
        case 'activities':
          return {action, ...(await this.#pushes.activities({device, app}))};
        case 'respond':
          return {action, ...(await this.#pushes.respond({device, app, action: str(p, 'value'), title: str(p, 'title'), id: str(p, 'id'), text: str(p, 'text')}))};
        case 'bind': {
          const token = req(p, 'token');
          const t = await this.#target(device);
          this.#pushes.bind(token, t.id);
          return {action, token, device: t.id};
        }
        default:
          throw new Error('push action: send | tap | respond | clear | grant | status | log | bind | activity | activities');
      }
    },

    // The LLM mock while it runs: its request log, and rules that force a reply, an error or a delay.
    llm: async (p: Params) => {
      if (!this.config.mocks?.llm) throw new Error('no LLM mock in the config (mocks.llm)');
      const m = this.#mock;
      if (!m?.running) throw new Error('the LLM mock is not running: stand up starts it');
      const action = str(p, 'action') ?? 'log';
      const once = bool(p, 'once');
      const match = str(p, 'match');
      if (action === 'reply') m.addRule({action: 'reply', match, text: req(p, 'text'), once});
      else if (action === 'fail') m.addRule({action: 'fail', match, status: num(p, 'status') ?? 500, text: str(p, 'text'), once});
      else if (action === 'delay') m.addRule({action: 'delay', match, ms: num(p, 'ms') ?? 5000, once});
      else if (action === 'clear') m.clearRules();
      else if (action === 'reload') m.reload();
      else if (action !== 'log') throw new Error('llm action: log | reply | fail | delay | clear | reload');
      return {action, port: m.port, requests: m.requests, fixtures: m.fixtures, rules: m.rules, log: action === 'log' ? m.log.slice(-(num(p, 'limit') ?? 10)) : undefined};
    },

    // What the backend logged for one agent action: its trace id, searched in every stand service's and actor's log.
    trace: async (p: Params) => {
      const given = str(p, 'id');
      const id = given && given !== 'last' ? given.toLowerCase() : this.#lastTrace?.id;
      if (!id) throw new Error('no action has carried a trace yet: actions stamp one on app requests when the app runs through the dev server');
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(`a trace id is 32 hex characters, not "${id}"`);
      const limit = num(p, 'lines') ?? 20;
      const sources = [
        ...this.services.names().map(name => ({name, lines: this.services.logTail(name, limit, id)})),
        ...this.actors.list().map(a => ({name: a.name, lines: this.actors.logTail(a.name, limit, id)})),
      ];
      return {id, at: this.#lastTrace?.id === id ? this.#lastTrace.at : undefined, searched: sources.length, found: sources.filter(s => s.lines.length)};
    },

    logs: async (p: Params) => {
      const name = req(p, 'name');
      const lines = num(p, 'lines') ?? 40;
      const g = str(p, 'grep');
      if (this.actors.list().some(a => a.name === name) && !this.services.names().includes(name)) return {lines: this.actors.logTail(name, lines, g)};
      return {lines: this.services.logTail(name, lines, g), file: this.services.logFile(name)};
    },

    tools: async () => Object.entries(this.config.tools ?? {}).map(([n, t]) => describeTool(n, t)),

    tool: async (p: Params) => {
      const name = req(p, 'name');
      const tool = this.config.tools?.[name];
      if (!tool) throw new Error(`unknown tool: ${name} (known: ${Object.keys(this.config.tools ?? {}).join(', ') || 'none'})`);
      const params = Object.fromEntries(Object.entries((p.params as Params) ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      const devices: Partial<Record<DevicePlaceholder, string>> = {};
      // A device named (a flow's run device, `--device`) fills its platform's placeholder; the other is the session's.
      const named = toolDevicePlaceholders(tool).length ? await this.#toolDevice(str(p, 'device')) : undefined;
      for (const d of toolDevicePlaceholders(tool)) devices[d] = named?.platform === DEVICE_PLACEHOLDERS[d] ? named.id : await this.#sessionDevice(DEVICE_PLACEHOLDERS[d], name);
      return runTool({root: this.#loaded.root, stateDir: this.#loaded.stateDir, shell: this.config.shell}, name, tool, params, num(p, 'maxChars') ?? 6000, devices);
    },

    actorTypes: async () => this.actors.types(),
    actors: async () => this.actors.list(),
    actorStart: async (p: Params) => this.actors.start(req(p, 'type'), req(p, 'name'), num(p, 'port')),
    actorStop: async (p: Params) => this.actors.stop(req(p, 'name')),
    actorCall: async (p: Params) => this.actors.call(req(p, 'name'), p.body),

    // Wireless debugging: a QR the phone scans (then `wait`), or the ip:port and code its screen shows.
    pair: async (p: Params) => {
      const value = str(p, 'value')?.trim();
      if (value === 'watch') return (await this.#androidPhone(p)) ? this.#pairAndroidWatch(p) : this.#pairWatch(p);
      const a = this.#needAndroid();
      if (value && value !== 'wait') {
        const {host, port, code} = parseCodePairing(value);
        await a.pair(host, port, code);
        const serial = await a.connectPaired(host);
        await this.ensureForwards(true).catch(() => undefined);
        return {serial};
      }
      if (value === 'wait') {
        const pairing = this.#pairing;
        if (!pairing) throw new Error('no pairing in progress: device action=pair shows a QR first');
        const timeoutMs = (num(p, 'timeout') ?? 120) * 1000;
        await Promise.race([pairing.done, new Promise(r => setTimeout(r, timeoutMs))]);
        if (!pairing.result) return {waiting: true, name: pairing.name, file: pairing.file};
        if (pairing.result.error) throw new Error(pairing.result.error);
        return {serial: pairing.result.serial};
      }
      const code = pairingCode();
      const file = path.join(this.#loaded.stateDir, 'pair-qr.png');
      fs.mkdirSync(path.dirname(file), {recursive: true});
      await QRCode.toFile(file, code.qr, {margin: 2, width: 360});
      const terminal = bool(p, 'terminal') ? await QRCode.toString(code.qr, {type: 'terminal', small: true}) : undefined;
      const pairing: {name: string; file: string; startedAt: number; result?: {serial?: string; error?: string}; done: Promise<void>} = {name: code.name, file, startedAt: Date.now(), done: Promise.resolve()};
      // Current before the wait starts: the wait ends when another pairing replaces it.
      this.#pairing = pairing;
      pairing.done = pairByQr(a, code, {stop: () => this.#pairing !== pairing}).then(async r => {
        pairing.result = r;
        if (r.serial) await this.ensureForwards(true).catch(() => undefined);
      });
      return {file, terminal, name: code.name};
    },

    devices: async () => {
      const a = this.android;
      const s = this.apple;
      if (!a && !s && !this.config.web && !this.config.mac) this.#needAndroid();
      // A simulator list that cannot be read (a remote Mac that refuses the token, Xcode gone) says why instead of
      // looking like a Mac without simulators.
      let simError: string | undefined;
      const sims = s ? await s.simulators().catch(e => ((simError = (e as Error).message.split('\n')[0]), [])) : [];
      return {
        devices: a ? (await a.devices()).map(d => ({...d, ...this.#holderTag('android', d.serial, d.instance, d.state === 'device')})) : [],
        avds: a ? a.avds() : [],
        ...(this.config.web ? {web: Object.entries(this.config.web).map(([name, w]) => ({name: `web:${name}`, url: w.url}))} : {}),
        ...(this.config.mac ? {mac: Object.entries(this.config.mac).map(([name, m]) => ({name: `mac:${name}`, app: m.app}))} : {}),
        ...(s ? {simulators: sims.map(x => ({udid: x.udid, name: x.name, os: x.os, kind: x.kind, state: x.state, ...(isPhysical(x) ? {physical: true} : {}), ...(this.#isLocalApple(s) ? this.#holderTag('apple', x.udid, undefined, x.state === 'Booted') : {})}))} : {}),
        ...(simError ? {simulatorsError: simError} : {}),
      };
    },

    boot: async (p: Params) => {
      const name = str(p, 'avd') ?? this.config.android?.avd ?? this.config.apple?.simulator;
      if (!name) throw new Error('no device: pass an AVD or simulator name, or set android.avd / apple.simulator in the config');
      // A twin even of a free device: asked for this boot (`--twin`, `twin=true`, the caller's PITBOX_TWIN), else the config's.
      const twin = bool(p, 'twin') ?? this.config.devices?.twin === 'always';
      const a = this.android;
      const s = this.apple;
      // Without an Android SDK an unknown name is a simulator's, so the answer lists the simulators there are.
      if (s && !(a?.avds().some(x => x.name === name)) && (!a || pickSimulator(await s.simulators(), name))) {
        // A twin taken again cleared first: asked for this boot (`--clear-twin`, `clearTwin=true`), else the config's.
        const clearTwin = bool(p, 'clearTwin') ?? this.config.devices?.clearTwin === true;
        const audio = bool(p, 'audio') ?? this.config.apple?.audio;
        if (this.#isLocalApple(s)) return this.#track(this.#bootSimulator(s, name, {wipe: bool(p, 'wipe'), headless: bool(p, 'headless'), audio, slim: bool(p, 'slim'), twin, clearTwin}));
        const r = await s.boot(name, {wipe: bool(p, 'wipe'), headless: bool(p, 'headless'), audio});
        return {...r, platform: 'apple'};
      }
      const camera = str(p, 'camera') ?? this.config.android?.camera;
      return this.#track(this.#bootEmulator(this.#needAndroid(), name, {
        twin,
        wipe: bool(p, 'wipe'),
        headless: bool(p, 'headless'),
        coldBoot: bool(p, 'coldBoot'),
        audio: bool(p, 'audio') ?? this.config.android?.audio,
        slim: bool(p, 'slim'),
        ...((bool(p, 'slim') ?? this.config.android?.slim !== false) && bool(p, 'headless') ? {gpu: headlessGpu()} : {}),
        ...(camera ? {camera: cameraArg(camera, {root: this.#loaded.root, stateDir: this.#loaded.stateDir, avd: name})} : {}),
      }));
    },

    // Only a device this session holds: another session's device, or one nobody leased, stays up unless forced —
    // and a forced shutdown names its device: it never falls on whatever device happens to be online.
    shutdown: async (p: Params) => {
      const device = str(p, 'device');
      const force = bool(p, 'force');
      if (force && !device) throw new Error('force needs a named device: pitbox does not force its way onto a device it picked itself\nhint: device=<udid|serial|name> force=true');
      const t = await this.#target(device, {observe: true});
      const local = t.platform === 'android' || this.#isLocalApple(t.s);
      const instance = await this.#instance(t.platform, t.id);
      const h = local ? this.#leases.holderOf(t.platform, t.id, instance) : undefined;
      // A device pitbox booted for a session whose lease ended (its holder gone) is nobody's: whoever finds it shuts it
      // down as its own, as the reaper would later — while it still runs the boot pitbox made, never one made since.
      const ended = local && !h ? this.#leases.ended(t.platform, t.id, instance) : undefined;
      const boot = ended?.lease.booted && t.platform === 'apple' ? (await this.#bootMarks())?.get(t.id) : undefined;
      const orphan = ended?.lease.booted && stillBootedByPitbox(ended.lease, {platform: t.platform, id: t.id, instance, boot}) ? ended : undefined;
      let note: string | undefined;
      if (orphan) note = `pitbox booted it for ${describeHolder(orphan.lease)}, whose lease ended (${orphan.why})`;
      else if (local && !h?.mine) {
        if (!force) {
          if (h) throw new Error(refusal(h.lease));
          throw new Error(`${t.id} is not this session's: pitbox neither booted nor leased it here, so it stays up\nhint: \`device lease\` with the device named takes it when nobody else drives it, or force=true shuts it down anyway`);
        }
        note = h ? `it was held by ${describeHolder(h.lease)}` : 'nobody held it';
      }
      if (h?.mine) await this.#dropPairsOf(t.id);
      if (h?.mine && h.lease.booted) {
        // This session's own: given back the way a release gives it (a simulator pitbox created goes too).
        this.#leases.release(t.platform, t.id, {force: true, instance});
        const done = await this.#shutdownHeld({platform: t.platform, id: t.id, name: h.lease.name, instance, booted: true, created: !!h.lease.created});
        return {...(t.platform === 'apple' ? {udid: t.id} : {serial: t.id}), ...done};
      }
      if (local) this.#leases.release(t.platform, t.id, {force: true, instance});
      this.#forwarded.delete(t.id);
      const done = await this.#shutdownNow(t);
      return note ? {...done, note} : done;
    },

    // Holds a device for this session (taken on first use anyway); `purpose` tells other sessions what for. A
    // running device nobody leased is taken only when named.
    lease: async (p: Params) => {
      const t = await this.#target(str(p, 'device'));
      if (!(t.platform === 'android' || this.#isLocalApple(t.s))) throw new Error("a remote Mac's simulators are not leased here");
      const l = this.#leases.claim(t.platform, t.id, {purpose: str(p, 'purpose'), instance: await this.#instance(t.platform, t.id)});
      return {leased: l.name ?? t.id, id: t.id, label: l.label, booted: !!l.booted};
    },

    // Gives a device back; one pitbox booted for this session shuts down unless `keep` (one it created is deleted).
    release: async (p: Params) => {
      const device = str(p, 'device');
      const force = bool(p, 'force');
      if (force && !device) throw new Error('force needs a named device\nhint: device=<udid|serial|name> force=true');
      const t = await this.#target(device, {observe: true});
      const instance = await this.#instance(t.platform, t.id);
      const h = this.#leases.holderOf(t.platform, t.id, instance);
      if (!h) return {released: t.id, note: 'nobody held it'};
      if (!h.mine && !force) throw new Error(`${refusal(h.lease)}\nhint: force=true with the device named releases it anyway`);
      // A pair pitbox made with it goes first; a phone takes the watch paired for it along.
      const paired = h.mine ? await this.#dropPairsOf(t.id) : [];
      let down = h.mine && h.lease.booted && !bool(p, 'keep') && this.config.devices?.shutdownOnRelease !== false;
      // Only the boot pitbox made goes down: not a simulator booted again since by hand, nor a lease with no boot mark.
      const boot = down && t.platform === 'apple' ? (await this.#bootMarks())?.get(t.id) : undefined;
      const stays = down && !stillBootedByPitbox(h.lease, {platform: t.platform, id: t.id, instance, boot});
      if (stays) down = false;
      this.#leases.release(t.platform, t.id, {force: true, instance});
      this.#forwarded.delete(t.id);
      const also = paired.length ? {paired} : {};
      if (down) return {released: h.lease.name ?? t.id, ...also, ...(await this.#shutdownHeld({platform: t.platform, id: t.id, name: h.lease.name, instance, booted: true, created: !!h.lease.created}))};
      await this.#uis.get(t.id)?.stop().catch(() => undefined);
      this.#uis.delete(t.id);
      if (stays) return {released: h.lease.name ?? t.id, ...also, note: 'left running: it no longer runs the boot pitbox made for this session (booted again since, or leased by a pitbox older than 0.3.2)'};
      return {released: h.lease.name ?? t.id, ...also, ...(h.mine ? {} : {note: `it was held by ${describeHolder(h.lease)}`})};
    },

    // Gives back the watch this session paired: the pair pitbox made goes, the watch is released (shut down when
    // pitbox booted it, deleted when pitbox created it). A pair pitbox did not make stays.
    unpair: async (p: Params) => {
      const value = str(p, 'value')?.trim();
      if (value && value !== 'watch') throw new Error('unpair value=watch (a phone on Wi-Fi is forgotten in its Developer options)');
      const wear = await this.#androidUnpair(p);
      if (wear) return wear;
      let watch = str(p, 'device') ? (await this.#target(str(p, 'device'), {observe: true, platform: 'apple'})).id : this.#sessionWatch();
      // Only a watch this session paired goes back; a phone named means its watch, and the phone stays.
      const mine = this.#leases.held().filter(h => h.platform === 'apple');
      const forPhone = mine.filter(h => h.pairedWith === watch);
      if (forPhone.length > 1) throw new Error(`this session paired several watches with that phone: ${forPhone.map(w => w.id).join(', ')}\nhint: pass the watch by udid`);
      if (forPhone.length) watch = forPhone[0]!.id;
      else if (!mine.some(h => h.id === watch && h.pairedWith)) throw new Error(`${watch} is not a watch this session paired: unpair gives back only those\nhint: device action=unpair value=watch`);
      const done = await this.#dropPairsOf(watch);
      const h = this.#leases.holderOf('apple', watch);
      const released = h?.mine ? ((await this.methods.release({device: watch})) as {released?: string}).released : undefined;
      return {unpaired: watch, ...(done.length ? {done: done.filter(d => !d.startsWith('released'))} : {}), ...(released ? {released} : {})};
    },

    // Deletes the simulators this project's sessions created (`<name> (pitbox N)`) that are shut down and held by
    // nobody. Another project's are never touched; `all` adds those an older pitbox recorded without a project.
    cleanDevices: async (p: Params) => {
      const all = bool(p, 'all');
      const deleted: string[] = [];
      let others = 0;
      const s = this.apple;
      // Under the lock that creates them: a device created a moment ago and not leased yet is not taken for a
      // leftover. Only what pitbox recorded when it created it.
      if (this.#isLocalApple(s)) {
        await machineLock('apple-create', async () => {
          const sims = await s.simulators();
          for (const c of listCreated().filter(c => !c.udid.startsWith('android:') && !c.udid.startsWith('pair:'))) {
            const x = sims.find(y => y.udid === c.udid);
            if (!x) {
              forgetCreated(c.udid);
              continue;
            }
            if (!this.#mayClean(c, all)) {
              others++;
              continue;
            }
            if (x.state !== 'Shutdown' || this.#leases.holderOf('apple', x.udid)) continue;
            await s.delete(x.udid);
            forgetCreated(x.udid);
            deleted.push(x.name);
          }
          // Warm templates are the Mac's, kept for every project: only `all` deletes them (the next one is made again).
          if (all)
            for (const t of listTemplates()) {
              const x = sims.find(y => y.udid === t.udid);
              if (x && (x.state !== 'Shutdown' || this.#leases.holderOf('apple', x.udid) || (!t.ready && t.pid && isAlive(t.pid)))) continue;
              if (x) {
                await s.delete(x.udid);
                deleted.push(x.name);
              }
              forgetTemplate(t.udid);
            }
        });
      }
      // AVD copies: also those made for sessions that keep what they create; never one younger than the grace, one an
      // emulator runs, one a live lease names, or a folder that is no longer the one pitbox made.
      if (this.android) deleted.push(...(await this.#reapCopies(this.android, {clean: {all}})));
      // AVD templates likewise: the machine's, only `all` deletes them (the next one is made again).
      const android = this.android;
      if (all && android)
        await machineLock('android-boot', async () => {
          for (const t of listAvdTemplates()) {
            if (android.lockedBy(t.name) || (!t.ready && t.pid && isAlive(t.pid))) continue;
            if (android.avdTaken(t.name)) {
              android.deleteAvd(t.name);
              deleted.push(t.name);
            }
            forgetAvdTemplate(t.name);
          }
        });
      const unpaired = await this.#sweepPairs().catch(() => 0);
      return {deleted, ...(unpaired ? {unpaired} : {}), ...(others ? {others} : {})};
    },


    // A native build for the current native inputs: from the cache (any checkout, any session), or built now, one
    // build per fingerprint on the machine; then installed on the session's device unless install=false.
    build: async (p: Params) => {
      // The caller's environment (the CLI's or the MCP server's) is what the build is made in: the config, which is code
      // reading the environment when it loads (which build, which variant), is read in it, and it gives the declared
      // variables their values. The daemon's own environment is that of whichever session started it.
      const callerEnv = p.env && typeof p.env === 'object' ? (p.env as Record<string, string>) : undefined;
      const config = callerEnv ? (await loadConfigIn(this.#loaded.file, callerEnv)).config : this.config;
      const platform = (str(p, 'platform') ?? (config.app?.build?.android || config.unity?.build?.android ? 'android' : 'ios')) as NativePlatform;
      if (platform !== 'android' && platform !== 'ios') throw new Error('build platform=android|ios');
      const spec = config.app?.build?.[platform] ?? unityBuild(config, this.#loaded.root, platform);
      if (!spec) throw new Error(`no ${platform} build: set app.build.${platform} = {command, output} in the config${callerEnv ? " (read in the caller's environment)" : ''}`);
      const root = this.#loaded.root;
      const app = (platform === 'android' ? config.app?.android : config.app?.apple) ?? path.basename(root);
      const toolchain = platform === 'ios' ? await this.#xcodeVersion() : '';
      const r = await ensureBuild({root, app, platform, spec, inputs: buildInputs(spec, platform, !!config.devserver), toolchain, log: line => this.#log(line), ...(callerEnv ? {callerEnv} : {}), ...(config.shell ? {shell: config.shell} : {})});
      if (bool(p, 'install') === false) return r;
      // The package the caller's config names (a variant's own id) is the one an install replaces.
      const pkg = callerEnv && platform === 'android' ? config.app?.android : undefined;
      const installed = (await this.methods.install({apk: r.artifact, device: str(p, 'device'), replace: bool(p, 'replace'), ...(pkg ? {pkg} : {})})) as {ms: number; serial?: string; udid?: string};
      return {...r, installed: {on: installed.serial ?? installed.udid, ms: installed.ms}};
    },

    install: async (p: Params) => {
      const file = path.resolve(this.#loaded.root, req(p, 'apk'));
      if (isAppleBundle(file)) {
        this.#needApple();
        const t = await this.#target(str(p, 'device'), {platform: 'apple'});
        if (t.platform !== 'apple') throw new Error('an .app installs on a simulator');
        this.#pointedApple.clear();
        return {udid: t.id, ...(await t.s.install(t.id, file))};
      }
      this.#needAndroid();
      const t = await this.#target(str(p, 'device'), {platform: 'android'});
      if (t.platform !== 'android') throw new Error('an .apk installs on an Android device');
      const installed = await t.a.install(t.id, file, {replace: bool(p, 'replace'), pkg: str(p, 'pkg') ?? this.#androidApp(t.id)});
      // An uninstall before it forgot the watch pairing: the app gets it back.
      const repaired = await this.#wear?.repair(t.id).catch(() => false);
      return {serial: t.id, ...installed, ...(repaired ? {paired: 'the watch pairing again'} : {})};
    },

    open: async (p: Params) => {
      // Launch arguments (`key=value`): a cold start carries them, so the app starts again to take them.
      const launch = Object.keys((p.args as Record<string, string> | undefined) ?? {}).length ? (p.args as Record<string, string>) : undefined;
      if (launch) p = {...p, relaunch: true};
      const mac = await this.#macTarget(str(p, 'device'));
      if (launch && (mac || (await this.#webTarget(str(p, 'device'))))) throw new Error('launch arguments are for apps on phones, tablets, TVs and watches\nhint: a web app takes them in its URL: open target=<url>?key=value');
      if (mac) {
        const r = await this.#macRunner(mac).open(str(p, 'target'), bool(p, 'relaunch'));
        this.#uis.get(`mac:${mac}`)?.screenChanged();
        return {serial: `mac:${mac}`, ...r};
      }
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        const t0 = Date.now();
        const r = await this.#webRunner(web).goto(str(p, 'target'), bool(p, 'fresh') ? 'fresh' : bool(p, 'relaunch') ? 'relaunch' : undefined);
        this.#uis.get(`web:${web}`)?.screenChanged();
        return {serial: `web:${web}`, target: r.url, totalMs: Date.now() - t0};
      }
      if (bool(p, 'fresh')) throw new Error('fresh is for web apps (a clean browser profile)\nhint: on a phone, app action=clear, then open');
      const t = await this.#target(str(p, 'device'));
      // A daemon that just started brings the proxy and the forwards up on its first tick, seconds later; an app
      // launched before that asks a port nobody serves and a dev launcher shows "Connection reset".
      if (this.#dev && !this.#dev.proxy.listening) await this.#devUp(false).catch(() => undefined);
      // A physical iPhone needs its forwards (the runner's relay) up before the app asks for the stand, too.
      if (t.platform !== 'apple' || isPhysicalUdid(t.id)) await this.ensureForwards().catch(() => undefined);
      if (t.platform === 'apple') {
        const bundleId = str(p, 'pkg') ?? this.#appleApp(t.id);
        const target = str(p, 'target') ?? (this.config.app?.connect ? this.connectUrl() : undefined) ?? this.#bundleId(p, t.id);
        let relaunch = bool(p, 'relaunch');
        let args: string[] | undefined;
        // Point the app at this dev server without a link: React Native reads its bundler from the
        // `RCT_jsLocation` default and the connect library reads `pitbox.<name>`. Saved in the app's preferences
        // (a launch from the home screen keeps it) and passed as launch arguments (they win over a cached value).
        // A simulator shares the Mac's network, so localhost is the Mac.
        const pointer = async () => {
          // A remote Mac reaches this machine at the address it sees; a local simulator at localhost.
          const here = t.s instanceof RemoteApple ? await t.s.localAddress() : 'localhost';
          const host = `${here ?? 'localhost'}:${this.#dev!.port}`;
          return {key: `${t.id}|${bundleId}|${host}`, values: {RCT_jsLocation: host, 'pitbox.devserver': host}};
        };
        let pointed = false;
        let fronted = false;
        // An app already running is brought to the front as it is, the way a person switching to it would find
        // it: its screen, its state and its process stay. Only `relaunch` starts it again.
        const byBundleId = !!bundleId && target === bundleId;
        const running = !relaunch && byBundleId && t.s instanceof AppleDriver ? await t.s.appRunning(t.id, bundleId!).catch(() => undefined) : undefined;
        const mode = appleOpenMode({relaunch: !!relaunch, running, byBundleId, dev: !!this.#dev});
        if (mode === 'front' && this.#dev && bundleId) {
          // Saved for its next start; the running app keeps the dev server it started with.
          const {key, values} = await pointer();
          if (!this.#pointedApple.has(key) && (await t.s.setDefaults(t.id, bundleId, values).then(() => true, () => false))) this.#pointedApple.add(key);
          fronted = true;
        } else if (mode === 'pointed' && bundleId) {
          const {key, values} = await pointer();
          await t.s.stop(t.id, bundleId);
          await t.s.setDefaults(t.id, bundleId, values).catch(() => undefined);
          this.#pointedApple.add(key);
          args = Object.entries(values).flatMap(([k, v]) => [`-${k}`, v]);
          relaunch = true;
        } else if (mode === 'front') fronted = true;
        else if (this.#dev && bundleId && isAppLink(target, this.config.app, this.config.routes)) {
          // A link that starts the app cold carries no launch arguments, and a build whose data is new (installed,
          // cleared, also by a tool outside pitbox) has no saved dev server: it would ask the bundler address it was
          // built with. The defaults are saved before every link that starts the app; a running app keeps the dev
          // server it started with.
          const {key, values} = await pointer();
          const running = t.s instanceof AppleDriver ? await t.s.appRunning(t.id, bundleId).catch(() => undefined) : undefined;
          if (pointsBeforeLink({relaunch: !!relaunch, running, pointedBefore: this.#pointedApple.has(key)})) {
            if (relaunch) await t.s.stop(t.id, bundleId);
            pointed = await t.s.setDefaults(t.id, bundleId, values).then(() => true, () => false);
            if (pointed) this.#pointedApple.add(key);
          }
        }
        // Launch arguments as UserDefaults reads them (`-key value`), after the dev server's.
        if (launch) args = [...(args ?? []), ...Object.entries(launch).flatMap(([k, v]) => [`-${k}`, v])];
        const r = await t.s.open(t.id, target, {relaunch, bundleId, args});
        // A runner already attached reads the shell until the launched app comes to the front. XCUITest's first
        // query of a relaunched app looks for its old process and tries again only a second later (about 2.3 s to
        // the first tree); activating the app right after its launch finds the new process at once.
        const ui = this.#uis.get(t.id);
        if (ui && !target.includes('://')) {
          if (bundleId && target === bundleId) await ui.command('activate', {}, 10_000).catch(() => undefined);
          await ui.command('foreground', {}, 10_000).catch(() => undefined);
        }
        // A link waits behind the shell's "Open in …?" question until someone answers it.
        let confirmed = false;
        if (target.includes('://')) {
          // The simulator just resolved, not the selector again.
          const u = await this.ui(t.id);
          // A link of this app (its scheme, its connect link) into the app already in front comes with no question:
          // the runner stops waiting once it sees the app there. A link of another app is waited for in full.
          const scheme = target.slice(0, target.indexOf('://')).toLowerCase();
          const own = !!bundleId && (scheme === this.config.app?.scheme?.toLowerCase() || scheme === `pitbox.${bundleId}`.toLowerCase());
          confirmed = !!(await u.command<{confirmed?: boolean}>('confirmOpen', {app: own ? bundleId : ''}, 10_000).catch(() => ({confirmed: false}))).confirmed;
        }
        const lanHost = this.config.devserver?.host;
        const unreachable = t.s instanceof RemoteApple && this.#dev && (!lanHost || lanHost === '127.0.0.1' || lanHost === 'localhost');
        return {udid: t.id, target, ...r, ...(fronted ? {fronted: true} : {}), ...(pointed ? {pointed: 'dev server saved before the link'} : {}), ...(confirmed ? {confirmed: 'the open-in-app question'} : {}), ...(unreachable ? {note: "the dev server listens on loopback only, out of the Mac's reach: set devserver.host: '0.0.0.0' (or this machine's VPN address)"} : {})};
      }
      const {a, id: serial} = t;
      // Without a target, open the app through its connect link when there is one: it then always talks to this
      // dev server, whatever a launcher remembered.
      const connect = str(p, 'target') === undefined ? this.connectUrl() : undefined;
      let target = str(p, 'target') ?? connect ?? this.#pkg(p, serial);
      const pkg = str(p, 'pkg') ?? this.#androidApp(serial);
      // A link that starts the app cold skips the connect link, and a build whose data is new (installed, cleared)
      // has no saved dev server: it would ask the bundler address it was built with. pitbox writes what the connect
      // link would have saved before the link goes (a debug build only; with its own connect link a dev launcher
      // keeps its own state, so then nothing is written).
      let pointed = false;
      if (this.#dev && pkg && !this.config.app?.connect && isAppLink(target, this.config.app, this.config.routes)) {
        const cold = bool(p, 'relaunch') || !(await a.appRunning(serial, pkg));
        if (cold) {
          if (bool(p, 'relaunch')) await a.stop(serial, pkg);
          pointed = !!(await a.saveConnectHosts(serial, pkg, {devserver: `localhost:${this.#dev.port}`}).catch(() => undefined));
        }
      }
      const t0 = Date.now();
      let opened: Awaited<ReturnType<typeof a.open>> & {fallback?: string};
      try {
        opened = await a.open(serial, target, {relaunch: bool(p, 'relaunch'), pkg, ...(launch ? {extras: launch} : {})});
      } catch (error) {
        // A build without the connect library (a release build) has nothing that takes the connect link: it is not
        // pointed at a dev server anyway, so it is launched from its launcher activity instead of failing.
        if (!connect || !isUnresolvedLink(error)) throw error;
        target = this.#pkg(p, serial);
        opened = {...(await a.open(serial, target, {relaunch: bool(p, 'relaunch'), pkg, ...(launch ? {extras: launch} : {})})), fallback: 'no connect library in this build: launched'};
      }
      this.#launchedAt.set(serial, Date.now());
      // A cold start of a dev build goes on after the activity: the bundle loads and starts running.
      const proxy = this.#dev?.proxy;
      const note = pointed ? {pointed: 'dev server saved before the link'} : {};
      if (!bool(p, 'relaunch') || !proxy) return {serial, target, ...opened, ...note};
      const js = await proxy.startAfter(t0);
      return {
        serial,
        target,
        ...opened,
        ...note,
        ...(js.runningAt ? {jsMs: js.runningAt - t0} : {}),
        ...(js.bundle ? {bundle: {kind: js.bundle.kind, kb: Math.round(js.bundle.bytes / 1024), ms: js.bundle.ms, note: js.bundle.note}} : {}),
      };
    },

    stopApp: async (p: Params) => {
      const mac = await this.#macTarget(str(p, 'device'));
      if (mac) return {serial: `mac:${mac}`, ...(await this.#macRunner(mac).stopApp())};
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        await this.#webRunner(web).goto('about:blank');
        return {serial: `web:${web}`};
      }
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        await t.s.stop(t.id, this.#bundleId(p, t.id));
        return {udid: t.id};
      }
      await t.a.stop(t.id, this.#pkg(p, t.id));
      return {serial: t.id};
    },

    downloads: async (p: Params) => {
      const web = await this.#webTarget(str(p, 'device'));
      if (!web) throw new Error('downloads are read from web apps (device web:<name>)\nhint: on a phone the app saves files where it chooses: app logs, or a project tool');
      const wait = num(p, 'timeout');
      const r = await this.#webRunner(web).downloads({grep: str(p, 'grep'), limit: num(p, 'lines'), waitMs: wait === undefined ? undefined : wait * 1000});
      return {serial: `web:${web}`, root: this.#loaded.root, ...r};
    },

    clearApp: async (p: Params) => {
      if (await this.#macTarget(str(p, 'device'))) throw new Error("a Mac app keeps its data where it chooses\nhint: remove it with a project tool (tools: in the config), or give the app a launch argument that starts it clean");
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        await this.#webRunner(web).clear();
        return {serial: `web:${web}`};
      }
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        this.#pointedApple.clear();
        await t.s.clear(t.id, this.#bundleId(p, t.id));
        return {udid: t.id};
      }
      await t.a.clear(t.id, this.#pkg(p, t.id));
      // Clearing the app's data forgot the watch pairing with it.
      const repaired = await this.#wear?.repair(t.id).catch(() => false);
      return {serial: t.id, ...(repaired ? {paired: 'the watch pairing again'} : {})};
    },

    uninstall: async (p: Params) => {
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        this.#pointedApple.clear();
        const bundleId = this.#bundleId(p, t.id);
        const {wasInstalled} = await t.s.uninstall(t.id, bundleId);
        return {udid: t.id, uninstalled: bundleId, ...(wasInstalled === false ? {absent: true} : {})};
      }
      const pkg = this.#pkg(p, t.id);
      await t.a.uninstall(t.id, pkg);
      return {serial: t.id, uninstalled: pkg};
    },

    apps: async (p: Params) => {
      const t = await this.#target(str(p, 'device'), {observe: true});
      return {packages: t.platform === 'apple' ? await t.s.packages(t.id, str(p, 'filter')) : await t.a.packages(t.id, str(p, 'filter'))};
    },

    appLogs: async (p: Params) => {
      const mac = await this.#macTarget(str(p, 'device'));
      if (mac) return {lines: await this.#macRunner(mac).logs({lines: num(p, 'lines') ?? 50, grep: str(p, 'grep'), level: str(p, 'level')})};
      const t = await this.#target(str(p, 'device'), {observe: true});
      const all = bool(p, 'all');
      const opts = {lines: num(p, 'lines') ?? 50, grep: str(p, 'grep'), level: str(p, 'level')};
      if (t.platform === 'apple') return {lines: await t.s.logs(t.id, {...opts, bundleId: all ? undefined : (str(p, 'pkg') ?? this.#appleApp(t.id))})};
      return {lines: await t.a.logs(t.id, {...opts, pkg: all ? undefined : (str(p, 'pkg') ?? this.#androidApp(t.id))})};
    },

    settings: async (p: Params) => {
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        const unsupported = ['fontScale', 'animations', 'grant', 'revoke', 'reset'].filter(k => p[k] !== undefined);
        if (unsupported.length) throw new Error(`${unsupported.join(', ')}: not for a web app\nhint: a web app takes emulate=<preset>|reset, size=WxH|reset, density=<scale>, touch, mobile, userAgent, dark, reduceMotion, locale, dialogs=accept|dismiss`);
        const size = str(p, 'size');
        const emulate = str(p, 'emulate');
        const density = str(p, 'density');
        const dialogs = str(p, 'dialogs');
        const runner = this.#webRunner(web);
        if (dialogs !== undefined) runner.dialogs = dialogs as WebDialogs;
        const emulating = ['size', 'emulate', 'density', 'touch', 'mobile', 'userAgent', 'dark', 'reduceMotion', 'locale'].some(k => p[k] !== undefined);
        if (!emulating && dialogs !== undefined) return {serial: `web:${web}`, applied: [`dialogs ${runner.dialogs}`]};
        const applied = await runner.emulate({
          reset: emulate === 'reset',
          unset: [...(size === 'reset' ? (['viewport'] as const) : []), ...(density === 'reset' ? (['scale'] as const) : [])],
          device: emulate && emulate !== 'reset' ? emulate : undefined,
          viewport: size && size !== 'reset' ? size : undefined,
          scale: density && density !== 'reset' ? Number(density) : undefined,
          touch: bool(p, 'touch'),
          mobile: bool(p, 'mobile'),
          userAgent: str(p, 'userAgent'),
          dark: bool(p, 'dark'),
          reduceMotion: bool(p, 'reduceMotion'),
          locale: str(p, 'locale'),
        });
        this.#uis.get(`web:${web}`)?.screenChanged();
        return {serial: `web:${web}`, applied: dialogs !== undefined ? [...applied, `dialogs ${runner.dialogs}`] : applied};
      }
      if (str(p, 'emulate') !== undefined) throw new Error('emulate is for web apps (device web:<name>): a phone is what it is');
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        const bundleId = str(p, 'pkg') ?? this.#appleApp(t.id);
        const grant = str(p, 'grant') ? appleService(req(p, 'grant')) : undefined;
        const revoke = str(p, 'revoke') ? appleService(req(p, 'revoke')) : undefined;
        const reset = str(p, 'reset') ? appleService(req(p, 'reset')) : undefined;
        return {
          udid: t.id,
          applied: await t.s.settings(t.id, {
            fontScale: num(p, 'fontScale'),
            dark: bool(p, 'dark'),
            animations: bool(p, 'animations'),
            reduceMotion: bool(p, 'reduceMotion'),
            size: str(p, 'size'),
            density: str(p, 'density'),
            locale: str(p, 'locale'),
            grant: grant && bundleId ? {bundleId, service: grant} : undefined,
            revoke: revoke && bundleId ? {bundleId, service: revoke} : undefined,
            reset: reset && bundleId ? {bundleId, service: reset} : undefined,
          }),
        };
      }
      const {a, id: serial} = t;
      const pkg = str(p, 'pkg') ?? this.#androidApp(serial);
      // A short name (mic, camera, photos, notifications, location) stands for the permissions behind it on this API level.
      const named = ['grant', 'revoke', 'reset'].map(k => str(p, k)).find(Boolean);
      const sdk = named ? Number((await a.shell(serial, 'getprop ro.build.version.sdk').catch(() => '34')).trim()) || 34 : 34;
      const perm = (k: string) => (str(p, k) && pkg ? {pkg, permission: androidPermissions(req(p, k), sdk)} : undefined);
      const applied = await a.settings(serial, {
        fontScale: num(p, 'fontScale'),
        dark: bool(p, 'dark'),
        animations: bool(p, 'animations'),
        reduceMotion: bool(p, 'reduceMotion'),
        size: str(p, 'size'),
        density: str(p, 'density'),
        locale: str(p, 'locale') && pkg ? {pkg, locales: req(p, 'locale')} : undefined,
        grant: perm('grant'),
        revoke: perm('revoke'),
        reset: perm('reset'),
      });
      // Another size or density: the next action measures the screen again, not the one before the change.
      if (p.size !== undefined || p.density !== undefined) this.#uis.get(serial)?.screenChanged();
      return {serial, applied};
    },

    network: async (p: Params) => {
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple' && isPhysicalUdid(t.id)) throw new Error('an iPhone\'s or iPad\'s own network is switched on the device (Airplane Mode, Control Center): nothing on the Mac switches it\nhint: use `net` rules on the dev server, or the Network Link Conditioner in the device\'s Developer settings');
      if (t.platform === 'apple') throw new Error('a simulator shares the Mac\'s network\nhint: use `net` rules on the dev server, or the Network Link Conditioner on the Mac');
      const profile = req(p, 'profile') as NetworkProfile;
      const applied = await t.a.network(t.id, profile);
      const android = this.android;
      if (!android || (profile !== 'offline' && profile !== 'online')) return {serial: t.id, applied};
      // A phone or an emulator reaches the stand through adb reverse, which airplane mode does not cut: the forwards
      // go too, and stay gone until online.
      const ports = exposedPorts(this.config);
      if (profile === 'offline') {
        this.#offline.add(t.id);
        this.#forwarded.delete(t.id);
        const had = await android.reverseList(t.id).catch(() => [] as number[]);
        const mine = ports.filter(x => had.includes(x));
        for (const x of mine) await android.adb(['reverse', '--remove', `tcp:${x}`], t.id).catch(() => undefined);
        // A forward taken away takes no new connection, and leaves the open ones (a WebSocket) as they are.
        const cut = !mine.length || (await android.dropConnections(t.id, mine));
        return {serial: t.id, applied: mine.length ? `${applied} · stand forwards ${mine.join(', ')} removed (adb carries them past airplane mode)${cut ? '' : '; connections already open through them stay (no root on this device): restart the app, or use `net` rules'}` : applied};
      }
      this.#offline.delete(t.id);
      const back = (await this.ensureForwards(true).catch(() => [])).filter(a => a.serial === t.id).flatMap(a => a.ports);
      return {serial: t.id, applied: back.length ? `${applied} · stand forwards ${back.join(', ')} back` : applied};
    },

    screenshot: async (p: Params) => {
      const file = str(p, 'file') ? path.resolve(this.#loaded.root, req(p, 'file')) : path.join(this.#loaded.stateDir, 'shots', `${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
      const mac = await this.#macTarget(str(p, 'device'));
      const web = mac ? undefined : await this.#webTarget(str(p, 'device'));
      if (mac) {
        const r = await this.#macRunner(mac).call<{png: string}>('png', {}, 20_000);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, Buffer.from(r.png, 'base64'));
        return {serial: `mac:${mac}`, file, bytes: fs.statSync(file).size};
      }
      if (web) {
        const r = await this.#webRunner(web).call<{png: string}>('png', {full: bool(p, 'full')});
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, Buffer.from(r.png, 'base64'));
        return {serial: `web:${web}`, file};
      }
      // A picture of the screen changes nothing: allowed on a device another session holds.
      const t = await this.#target(str(p, 'device'), {observe: true});
      if (t.platform === 'apple') return {udid: t.id, ...(await t.s.screenshot(t.id, file))};
      return {serial: t.id, ...(await t.a.screenshot(t.id, file))};
    },

    key: async (p: Params) => {
      const device = str(p, 'device');
      if ((await this.#macTarget(device)) || (await this.#webTarget(device))) return (await this.ui(device)).key(list(p, 'keys'));
      const t = await this.#target(device);
      if (t.platform === 'apple') return {udid: t.id, ...(await (await this.ui(device)).key(list(p, 'keys')))};
      const keys = list(p, 'keys');
      await t.a.key(t.id, keys);
      return {serial: t.id, keys};
    },

    snapshot: async (p: Params) => {
      const ui = await this.ui(str(p, 'device'));
      const snap = await ui.snapshot({system: bool(p, 'system'), bounds: bool(p, 'bounds')});
      const note = ui.notInFront(snap);
      const hash = ui.remember(snap);
      const extra = note ? {note} : {};
      // Since a screen the caller saw: nothing when it is the same, its changes when they are few, else all of it.
      const since = str(p, 'since');
      if (since === hash) return {unchanged: true, hash, ...extra};
      const before = since ? ui.shownAs(since) : undefined;
      const diff = before ? diffSnapshots(before, snap) : undefined;
      if (diff && !diff.full) return {diff: diff.lines, since, hash, ...extra};
      const filter = {grep: str(p, 'grep'), in: str(p, 'in'), interactive: bool(p, 'interactive')};
      const lines = filterSnapshot(snap, filter);
      const of = lines === snap.lines ? {} : {of: snap.lines.length};
      return {lines, hash, ...of, ...extra};
    },

    press: async (p: Params) => (await this.ui(str(p, 'device'))).press(req(p, 'target'), (str(p, 'kind') as 'tap' | 'longpress' | 'doubletap' | undefined) ?? 'tap'),
    // An empty text empties the field.
    fill: async (p: Params) => (await this.ui(str(p, 'device'))).fill(req(p, 'target'), given(p, 'text')),
    type: async (p: Params) => (await this.ui(str(p, 'device'))).type(req(p, 'text')),
    uiKey: async (p: Params) => (await this.ui(str(p, 'device'))).key(list(p, 'keys')),
    mouse: async (p: Params) =>
      (await this.ui(str(p, 'device'))).mouse(req(p, 'action') as 'right' | 'hover' | 'wheel', str(p, 'target'), {direction: str(p, 'direction') as 'up' | 'down' | undefined, steps: num(p, 'steps')}),
    touchpad: async (p: Params) => (await this.ui(str(p, 'device'))).touchpad(req(p, 'gesture') as 'forward' | 'back' | 'up' | 'down' | 'tap'),
    rotary: async (p: Params) => (await this.ui(str(p, 'device'))).rotary((str(p, 'direction') as 'up' | 'down' | undefined) ?? 'down', num(p, 'steps') ?? 3),
    posture: async (p: Params) => {
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        const r = await t.s.fold(t.id, req(p, 'value'));
        this.#uis.get(t.id)?.screenChanged();
        return r;
      }
      return this.#reshape(str(p, 'device'), 'posture', (a, serial) => a.posture(serial, req(p, 'value')));
    },
    rotate: async (p: Params) => {
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        // A foldable turns through its motion input, as Xcode's device window does: the runner's orientation
        // would fight it, and the inner screen is wide even upright.
        const sim = (await t.s.simulators()).find(s => s.udid === t.id);
        if (sim?.kind === 'foldable') {
          await t.s.turn(t.id, req(p, 'value'));
          this.#uis.get(t.id)?.screenChanged();
          return {udid: t.id, rotation: req(p, 'value')};
        }
        // The runner turns the device: simctl has no orientation.
        const ui = await this.ui(str(p, 'device'));
        const r = await ui.command<{rotation: string}>('rotate', {value: req(p, 'value')}, 15_000);
        ui.screenChanged();
        return {udid: t.id, rotation: r.rotation};
      }
      return this.#reshape(str(p, 'device'), 'rotate', (a, serial) => a.rotate(serial, req(p, 'value')));
    },
    xr: async (p: Params) => {
      const [op, ...rest] = req(p, 'value').split(/\s+/);
      if (op === 'panel') {
        const t = await this.#target(str(p, 'device'));
        if (t.platform === 'apple') throw new Error(APPLE_HAS_NO.xr);
        const what = rest[0] ?? '';
        const control = XR_PANEL[what];
        if (!control) throw new Error(`xr panel ${Object.keys(XR_PANEL).join('|')}`);
        const ui = await this.ui(str(p, 'device'));
        const noCaption = 'no app panel caption on screen\nhint: xr panel works on an XR headset with an app open';
        let clicked = control.menu ? await ui.clickSystem(control.id) : undefined;
        if (control.menu && !clicked) {
          // A menu item: open the caption's menu first.
          if (!(await ui.clickSystem(XR_PANEL.menu!.id))) throw new Error(noCaption);
          clicked = await ui.clickSystem(control.id);
          if (!clicked) throw new Error(`the panel menu has no ${what} item`);
        } else if (!control.menu && !(clicked = await ui.clickSystem(control.id))) throw new Error(noCaption);
        // A toggle says which way it went.
        const turned = clicked?.startsWith('disable_') ? 'off' : clicked?.startsWith('enable_') ? 'on' : undefined;
        return {serial: t.id, op: `panel ${what}`, ...(turned ? {value: turned} : {})};
      }
      return this.#reshape(str(p, 'device'), 'xr', async (_a, serial) => xrView(serial, op!, rest.join(',')));
    },
    // Sound into an emulator's microphone (a file, a tone, noise, silence; noise mixed in at an SNR), played once an
    // app records: it answers when it has played, or at once with `bg` (mic stop ends it).
    mic: async (p: Params) => this.#media.mic(str(p, 'device'), req(p, 'value')),
    // What the device shows and plays, to a file, and checks on its sound.
    capture: async (p: Params) => {
      const {action, device, ...rest} = p;
      return this.#media.capture(str({device}, 'device'), String(action ?? 'status'), rest as Record<string, string | number | boolean | undefined>);
    },
    camera: async (p: Params) => this.#media.camera(str(p, 'device'), str(p, 'value') ?? 'status'),
    library: async (p: Params) => this.#media.library(str(p, 'device'), req(p, 'value')),
    location: async (p: Params) => {
      const want = parseLocation(req(p, 'value'));
      const said = want.kind === 'clear' ? 'cleared' : want.kind === 'set' ? `at ${want.at.lat},${want.at.lon}` : `moving: ${routeSummary(want.points, want.speed)}`;
      const web = await this.#webTarget(str(p, 'device'));
      if (web) {
        const runner = this.#webRunner(web);
        const key = `web:${web}`;
        this.#routes.stop(key);
        if (want.kind === 'route') this.#routes.start(key, want.points, want.speed, at => runner.geolocation(at));
        else await runner.geolocation(want.kind === 'set' ? want.at : undefined);
        return {serial: key, location: said};
      }
      if (await this.#macTarget(str(p, 'device'))) throw new Error('a Mac app reads the Mac\'s own location: pitbox does not simulate it');
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        if (isPhysicalUdid(t.id)) throw new Error('a physical iPhone takes no simulated location from the Mac\nhint: Xcode\'s Debug > Simulate Location, while a debug session runs');
        if (!(t.s instanceof AppleDriver)) throw new Error('a simulated location through a remote Mac is not supported yet');
        const s = t.s;
        if (want.kind === 'clear') await s.simctl(['location', t.id, 'clear']);
        else if (want.kind === 'set') await s.simctl(['location', t.id, 'set', `${want.at.lat},${want.at.lon}`]);
        else await s.simctl(['location', t.id, 'start', `--speed=${want.speed}`, ...want.points.map(x => `${x.lat},${x.lon}`)]);
        return {udid: t.id, location: said};
      }
      if (!t.id.startsWith('emulator-')) {
        // A phone takes a simulated location only from its mock location app: the runner is made that app, and sets
        // it through test providers.
        const ui = await this.ui(t.id);
        const r = await t.a.adb(['shell', 'appops', 'set', ANDROID_RUNNER_PACKAGE, 'android:mock_location', 'allow'], t.id, {timeoutMs: 10_000});
        if (r.code !== 0) throw new Error(`the phone does not let the runner simulate its location: ${(r.stderr || r.stdout).trim()}\nhint: turn Developer options on`);
        const put = async (at?: LatLon) => void (await ui.command('location', at ? {lat: at.lat, lon: at.lon} : {}, 10_000));
        this.#routes.stop(t.id);
        if (want.kind === 'route') this.#routes.start(t.id, want.points, want.speed, put);
        else await put(want.kind === 'set' ? want.at : undefined);
        return {serial: t.id, location: want.kind === 'clear' ? 'cleared: the real location answers again' : said};
      }
      const a = t.a;
      const fix = (at: LatLon) => a.adb(['emu', 'geo', 'fix', String(at.lon), String(at.lat)], t.id, {timeoutMs: 5000});
      this.#routes.stop(t.id);
      if (want.kind === 'route') this.#routes.start(t.id, want.points, want.speed, fix);
      // An emulator has no "no location": cleared, it stays where it was last put.
      else if (want.kind === 'set') await fix(want.at);
      return {serial: t.id, location: want.kind === 'clear' ? 'route stopped; the emulator stays at its last point' : said};
    },
    call: async (p: Params) => this.#media.call(str(p, 'device'), str(p, 'value') ?? 'list'),
    audio: async (p: Params) => this.#media.audio(str(p, 'device'), str(p, 'value') ?? 'status'),
    car: async (p: Params) => {
      const [op, ...args] = req(p, 'value').split(' ').filter(Boolean);
      return this.#reshape(str(p, 'device'), 'car', (a, serial) => a.car(serial, op!, args));
    },
    wear: async (p: Params) => {
      const [op, ...args] = req(p, 'value').split(/\s+/);
      return this.#reshape(str(p, 'device'), 'wear', (a, serial) => a.wear(serial, op!, args));
    },
    widget: async (p: Params) => {
      const w = parseWidget(req(p, 'value'), {app: str(p, 'app'), size: str(p, 'size')});
      const t = await this.#target(str(p, 'device'));
      if (t.platform === 'apple') {
        const kind = (await t.s.simulators()).find(s => s.udid === t.id)?.kind;
        if (kind !== 'phone' && kind !== 'tablet' && kind !== 'foldable') throw new Error(`widget is for phones and tablets: ${kind ?? 'this device'} has no home screen widgets pitbox drives`);
      }
      return {serial: t.id, ...(await widget(await this.ui(str(p, 'device')), t.platform === 'apple' ? 'ios' : 'android', w))};
    },
    window: async (p: Params) => {
      const mac = await this.#macTarget(str(p, 'device'));
      if (mac) {
        // A Mac app's window: the one snapshots and input are about from now on (`front` follows the one in front).
        const r = this.#macRunner(mac);
        const value = str(p, 'value')?.trim();
        if (value) {
          const was = r.window;
          r.window = value === 'front' ? undefined : value;
          const info = await r.call<{window: string; width: number; height: number}>('info').catch(e => {
            r.window = was;
            throw e;
          });
          this.#uis.get(`mac:${mac}`)?.screenChanged();
          return {serial: `mac:${mac}`, window: r.window ? info.window : `front: ${info.window}`, size: `${info.width}x${info.height}`};
        }
        return {serial: `mac:${mac}`, selected: r.window ?? 'front', windows: await r.windows()};
      }
      const [mode, ...rest] = req(p, 'value').split(/\s+/);
      return this.#reshape(str(p, 'device'), 'window', (a, serial) => a.window(serial, this.#pkg(p), mode!, rest.join(',') || str(p, 'bounds')));
    },
    touch: async (p: Params) => (await this.ui(str(p, 'device'))).touch(req(p, 'phase') as 'down' | 'move' | 'up', str(p, 'target')),
    swipe: async (p: Params) => {
      const hold = num(p, 'hold');
      const within = str(p, 'target');
      // The direction is the finger's with `until` too: `swipe up until X` scrolls down to X, as a flow's step does.
      const until = str(p, 'until');
      if (until) {
        if (hold) throw new Error('swipe: hold does not go with until');
        return (await this.ui(str(p, 'device'))).swipeUntil(req(p, 'direction'), until, num(p, 'max') ?? 25, within);
      }
      return (await this.ui(str(p, 'device'))).swipe(req(p, 'direction'), num(p, 'duration') ?? 300, {
        ...(hold ? {hold, shot: this.#shotFile(str(p, 'name') ?? `held-${new Date().toISOString().replace(/[:.]/g, '-')}`)} : {}),
        ...(within ? {within} : {}),
      });
    },
    scroll: async (p: Params) => (await this.ui(str(p, 'device'))).scrollUntil(str(p, 'direction') ?? 'down', req(p, 'until'), num(p, 'max') ?? 25, str(p, 'target')),

    wait: async (p: Params) => {
      // No target: a plain pause of `seconds` (a countdown, a timer in the app), no device needed.
      const target = str(p, 'target')?.trim();
      if (!target) {
        const seconds = num(p, 'seconds') ?? num(p, 'timeout');
        if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) throw new Error('wait: a target (wait for it to show, gone=true for it to go) or seconds=<n> for a plain pause');
        if (seconds > MAX_PAUSE_S) throw new Error(`wait: a plain pause is at most ${MAX_PAUSE_S} s`);
        const start = Date.now();
        await new Promise(r => setTimeout(r, seconds * 1000));
        return {ms: Date.now() - start, paused: true};
      }
      const gone = bool(p, 'gone');
      const r = await (await this.ui(str(p, 'device'))).wait(target, {gone, timeoutMs: (num(p, 'timeout') ?? num(p, 'seconds') ?? 10) * 1000});
      return {ms: r.ms, gone};
    },

    focus: async (p: Params) => (await this.ui(str(p, 'device'))).focus(),

    focusMap: async (p: Params) => (await this.ui(str(p, 'device'))).focusMap(num(p, 'max') ?? 150),

    visual: async (p: Params) => (await this.ui(str(p, 'device'))).visual(req(p, 'name'), this.#visualDir(), {update: bool(p, 'update'), masks: list(p, 'masks'), target: str(p, 'target')}),

    media: async (p: Params) => (await this.ui(str(p, 'device'))).media(str(p, 'target'), {count: num(p, 'count'), intervalMs: num(p, 'interval')}),

    uiShot: async (p: Params) => (await this.ui(str(p, 'device'))).screenshot(this.#shotFile(str(p, 'name')), num(p, 'scale'), undefined, {marks: bool(p, 'marks')}),

    run: async (p: Params) => {
      const device = str(p, 'device');
      const source = str(p, 'steps') ?? this.#loadFlow(req(p, 'flow'));
      const params = Object.fromEntries(Object.entries((p.params as Params) ?? {}).map(([k, v]) => [k, String(v)]));
      return runFlow(this.#flowHost(device), source, params, 0, num(p, 'from') ?? 0, str(p, 'steps') === undefined ? this.#flowName(req(p, 'flow')) : undefined);
    },

    matrix: async (p: Params) => {
      const m = this.config.matrix ?? {};
      const source = str(p, 'steps') ?? this.#loadFlow(req(p, 'flow'));
      const params = Object.fromEntries(Object.entries((p.params as Params) ?? {}).map(([k, v]) => [k, String(v)]));
      const dims: [string, unknown[]][] = (
        [
          ['device', m.devices],
          ['fontScale', m.fontScale],
          ['dark', m.dark],
          ['locale', m.locale],
        ] as [string, unknown[] | undefined][]
      ).filter((d): d is [string, unknown[]] => !!d[1]?.length);
      let combos: Record<string, unknown>[] = [{}];
      for (const [k, values] of dims) combos = combos.flatMap(c => values.map(v => ({...c, [k]: v})));
      const pkg = this.config.app?.android;
      const results: {variant: string; ok: boolean; ms: number; failed?: string}[] = [];
      // Each variant's settings through the device's own driver: an emulator or a simulator.
      const apply = async (device: string | undefined, v: {fontScale?: number; dark?: boolean; locale?: string}, reset = false) => {
        const t = await this.#target(device);
        if (t.platform === 'apple') {
          // A simulator's language has no "app default" to go back to: the matrix leaves the last one set.
          await t.s.settings(t.id, {fontScale: v.fontScale, dark: v.dark, locale: reset ? undefined : v.locale});
          return t.id;
        }
        await t.a.settings(t.id, {fontScale: v.fontScale, dark: v.dark, locale: v.locale !== undefined && pkg ? {pkg, locales: v.locale} : undefined});
        return t.id;
      };
      for (const combo of combos) {
        const variant = Object.entries(combo).map(([k, v]) => (k === 'device' ? String(v) : `${k}-${v}`)).join('_') || 'default';
        // The config's devices, else the one asked for, else the only one online.
        const device = (combo.device as string | undefined) ?? str(p, 'device');
        const id = await apply(device, {fontScale: combo.fontScale as number | undefined, dark: combo.dark as boolean | undefined, locale: combo.locale as string | undefined});
        const r = await runFlow(this.#flowHost(device ?? id, variant), source, params, 0, 0, str(p, 'steps') === undefined ? this.#flowName(req(p, 'flow')) : undefined);
        results.push({variant, ok: r.ok, ms: r.ms, failed: r.failed ? `line ${r.failed.line}: ${r.failed.error.split('\n')[0]}` : undefined});
      }
      // Back to defaults on every device the matrix touched.
      for (const d of new Set(combos.map(c => (c.device as string | undefined) ?? str(p, 'device')))) {
        await apply(d, {fontScale: m.fontScale ? 1 : undefined, dark: m.dark ? false : undefined, locale: m.locale ? '""' : undefined}, true).catch(() => undefined);
      }
      return {results, shots: path.join(this.#loaded.stateDir, 'shots')};
    },

    suite: async (p: Params) => {
      // Every flow of a folder (the flows folder by default), picked by tags, split over the devices given.
      const dir = path.resolve(this.#flowsDir(), str(p, 'dir') ?? '.');
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`no folder of flows at ${dir}`);
      const list = (p.tags as string[] | undefined) ?? [];
      const signIn = this.config.signIn?.replace(/\.flow$/, '');
      const flows: SuiteFlow[] = (fs.readdirSync(dir, {recursive: true}) as string[])
        .filter(f => f.endsWith('.flow'))
        .map(f => {
          const name = f.split(path.sep).join('/').replace(/\.flow$/, '');
          const source = fs.readFileSync(path.join(dir, f), 'utf8');
          return {name, source, tags: flowTags(source)};
        })
        .filter(f => f.name !== signIn);
      const picked = pickFlows(flows, list, (p.exclude as string[] | undefined) ?? []);
      if (!picked.length) throw new Error(`no flows to run in ${dir}${list.length ? ` with tags ${list.join(', ')}` : ''}`);
      const params = Object.fromEntries(Object.entries((p.params as Params) ?? {}).map(([k, v]) => [k, String(v)]));
      const devices = (p.devices as string[] | undefined) ?? (str(p, 'device') ? [str(p, 'device')!] : []);
      const t0 = Date.now();
      // A flow that passed over this same code, app build and device model is not run again (fresh=true runs all).
      const passed = new PassedFlows(this.#loaded.stateDir);
      const leave = [path.relative(this.#loaded.root, this.#flowsDir()), path.relative(this.#loaded.root, this.#loaded.stateDir)].filter(l => l && !l.startsWith('..'));
      // The code fingerprinted once per set of covered files (the whole of it for flows that name none).
      const codes = new Map<string, Promise<string | undefined>>();
      const code = (covers?: string[]) => {
        const k = covers?.join('\n') ?? '';
        if (!codes.has(k)) codes.set(k, codeFingerprint(this.#loaded.root, leave, covers));
        return codes.get(k)!;
      };
      const builds = new Map<string, Promise<{exact: string; app: string} | undefined>>();
      const fresh = bool(p, 'fresh');
      const results = await runShards(picked, devices, async (f, device) => {
        const runs = flowsRun(f.source, n => this.#loadFlow(n));
        const covers = flowCovers([f.source, ...runs]);
        const at = fresh ? undefined : await code(covers);
        const build = at ? await (builds.get(device ?? '') ?? builds.set(device ?? '', this.#appBuild(device)).get(device ?? ''))! : undefined;
        const key = at && build ? passKey({code: at, device: covers ? build.app : build.exact, flow: f.source, runs, params, version: VERSION}) : undefined;
        if (key && passed.has(key)) return {ok: true, steps: 0, ms: 0, notes: [], cached: true as const};
        const r = await runFlow(this.#flowHost(device), f.source, params);
        if (key && r.ok) passed.add(key);
        return r;
      });
      const junitName = str(p, 'junit');
      const junit = junitName ? inside(this.#loaded.root, junitName, 'a junit report') : undefined;
      if (junit) {
        fs.mkdirSync(path.dirname(junit), {recursive: true});
        fs.writeFileSync(junit, junitReport(path.basename(dir), results));
      }
      return {results, ms: Date.now() - t0, ...(junit ? {junit} : {})};
    },

    goto: async (p: Params) => {
      const params = Object.fromEntries(Object.entries((p.params as Params) ?? {}).map(([k, v]) => [k, String(v)]));
      return {url: await this.#goto(str(p, 'device'), req(p, 'route'), params)};
    },

    as: async (p: Params) => runFlow(this.#flowHost(str(p, 'device')), this.#loadFlow(this.#needSignIn()), {user: req(p, 'user')}),

    stateList: async () => ({states: this.#states().list()}),

    stateSave: async (p: Params) => {
      const {snap} = await this.#stateDevice(str(p, 'device'));
      return this.#states().save(req(p, 'name'), snap);
    },

    stateRestore: async (p: Params) => {
      const {snap, serial} = await this.#stateDevice(str(p, 'device'));
      const r = await this.#states().restore(req(p, 'name'), snap);
      // Only an emulator snapshot moves the whole device back in time; app data leaves the runner and forwards be.
      if (serial && r.device && snap?.kind === 'emulator') await this.#afterRestore(serial);
      return r;
    },

    stateDelete: async (p: Params) => {
      const {snap} = await this.#stateDevice(str(p, 'device'));
      await this.#states().remove(req(p, 'name'), snap);
      return {deleted: req(p, 'name')};
    },

    recordStart: async (p: Params) => {
      (await this.ui(str(p, 'device'))).startRecording();
      return {recording: true};
    },

    recordStop: async (p: Params) => {
      const lines = (await this.ui(str(p, 'device'))).stopRecording();
      const name = str(p, 'name');
      if (!name) return {lines};
      const file = inside(this.#flowsDir(), name.endsWith('.flow') ? name : `${name}.flow`, 'a recorded flow');
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, `${lines.join('\n')}\n`);
      return {file, lines};
    },

    reverse: async () => {
      const applied = await this.ensureForwards(true);
      const devices = ((await this.android?.devices().catch(() => [])) ?? []).filter(d => d.state === 'device').length;
      return {applied, ports: exposedPorts(this.config), devices};
    },

    // Frames and memory from the device; with a dev server, the JS thread's profile over the same window.
    perf: async (p: Params) => {
      const t = await this.#target(str(p, 'device'));
      const reset = bool(p, 'reset');
      const device: Record<string, unknown> = t.platform === 'apple' ? await t.s.perf(t.id, this.#bundleId(p, t.id), reset) : await t.a.perf(t.id, this.#pkg(p), reset);
      // The platform trace (opt-in: it costs the device some speed while it runs) over the same window.
      if (t.platform === 'android') {
        const pkg = this.#pkg(p);
        if (this.#tracing.has(t.id)) {
          this.#tracing.delete(t.id);
          const summary = await t.a.traceStop(t.id, pkg).catch(e => ({note: `no trace: ${(e as Error).message}`}));
          if (!reset) device.trace = summary;
        }
        if (reset && bool(p, 'trace')) {
          await t.a.traceStart(t.id, pkg);
          this.#tracing.add(t.id);
          device.tracing = true;
        }
      } else if (reset && bool(p, 'trace')) device.tracing = 'no platform trace on Apple simulators';
      const dev = this.#dev;
      if (!dev) return device;
      // React commits come from the in-app script of the target's app: with apps on two platforms, its own.
      const platform = t.platform === 'apple' ? 'ios' : 'android';
      // With the app on several devices of the platform, this device's own: never another's commits.
      const renders = async (q: Record<string, unknown>, app: number | undefined) =>
        app === undefined ? undefined : (await dev.proxy.query<Record<string, unknown>>('renders', q, 2000, app))[0]?.data;
      const reactNote = `React commits not read: the app runs on several ${platform} devices and this one's could not be told apart\nhint: measure with the app open on one ${platform} device`;
      if (reset) {
        // Told apart before the profiler starts: on older runtimes a second debugger session would end it.
        const app = dev.proxy.listening ? await this.#appOn(t.id, platform) : undefined;
        this.#measured.set(t.id, app);
        const severalApps = app === undefined && dev.proxy.apps().some(a => a.hello?.platform === platform);
        if (severalApps) device.note = [device.note, reactNote].filter(Boolean).join(' · ');
        const [jsProfiling, react] = await Promise.all([dev.js.profileStart(await this.#jsDevice(str(p, 'device') ?? t.id)).catch(() => false), renders({start: true}, app).catch(() => undefined)]);
        return {...device, jsProfiling, reactRecording: !!react?.started && react.react !== false};
      }
      const app = this.#measured.get(t.id);
      this.#measured.delete(t.id);
      const [js, react] = await Promise.all([
        dev.js.profileStop().catch(e => ({ms: 0, busyMs: 0, samples: 0, self: [], app: [], note: `no JS profile: ${(e as Error).message}`})),
        renders({stop: true}, app).catch(() => undefined),
      ]);
      return {...device, js, react: react && !react.error ? react : undefined};
    },

    info: async (p: Params) => {
      const mac = await this.#macTarget(str(p, 'device'));
      if (mac) {
        const r = this.#macRunner(mac);
        const perms = await r.permissions();
        const pid = (await r.call<{pid?: number}>('pid')).pid;
        const win = pid && perms.accessibility ? await r.call<{window: string; width: number; height: number}>('info').catch(() => undefined) : undefined;
        return {
          serial: `mac:${mac}`,
          app: r.cfg.app,
          state: pid ? `running (pid ${pid})` : 'not running',
          ...(win ? {window: `${win.window} ${win.width}x${win.height}`} : {}),
          selected: r.window ?? 'front',
          accessibility: perms.accessibility ? 'granted' : `off for ${perms.host}`,
          screenRecording: perms.screen ? 'granted' : `off for ${perms.host}`,
        };
      }
      const t = await this.#target(str(p, 'device'), {observe: true});
      if (t.platform === 'apple') return {udid: t.id, ...(await t.s.info(t.id))};
      return {serial: t.id, ...(await t.a.info(t.id))};
    },

    doctor: async (p: Params) => {
      const extra = await loadProjectRules(this.#loaded.root, this.config.doctor);
      return runDoctor(
        {root: this.#loaded.root, config: this.config, unknownKeys: this.#loaded.unknownKeys, services: this.services, android: this.android, exposedPorts: exposedPorts(this.config), forwardHealth: () => this.forwardHealth(),
          othersHold: (serial, instance) => this.#othersHold('android', serial, instance),
          offline: serial => this.#offline.has(serial),
          useRelay: serial => this.useRelay(serial),
          physicalApple: async () => {
            const s = this.apple;
            if (!(s instanceof AppleDriver)) return {devices: [], teams: []};
            const devices = await s.physicalDevices(udid => this.#othersHold('apple', udid));
            const connected = devices.some(d => d.state === 'Booted');
            const teams = connected ? [...new Set((await readSigningIdentities().catch(() => [])).map(i => i.team))] : [];
            return {
              devices: devices.map(d => ({udid: d.udid, name: d.name, connected: d.state === 'Booted', ...(d.note ? {note: d.note} : {}), ...(d.lock ? {lock: d.lock} : {})})),
              teams,
              ...(this.config.apple?.team ? {team: this.config.apple.team} : {}),
            };
          },
          systemDialogs: async () => {
            const out: {serial: string; title: string}[] = [];
            for (const d of (await this.android?.devices().catch(() => [])) ?? []) {
              if (d.state !== 'device' || this.#othersHold('android', d.serial, d.instance)) continue;
              const ui = await this.ui(d.serial);
              const title = ui.systemDialog(await ui.snapshot({system: true}));
              if (title) out.push({serial: d.serial, title});
            }
            return out;
          },
          dismissDialog: async serial => (await (await this.ui(serial)).dismissSystemDialog()) ?? 'no dialog',
          macPermissions: this.config.mac && process.platform === 'darwin' ? () => this.#macRunner(Object.keys(this.config.mac!)[0]!).permissions() : undefined,
          daemonClients: () => ({version: this.activity.version, strangers: this.activity.strangers()}),
        },
        {fix: bool(p, 'fix'), only: list(p, 'only'), extra},
      );
    },

    docs: async (p: Params) => {
      const docs = this.config.docs ?? {};
      const name = str(p, 'name');
      if (!name) return {docs: Object.keys(docs)};
      const rel = docs[name];
      if (!rel) throw new Error(`unknown doc: ${name} (known: ${Object.keys(docs).join(', ') || 'none'})`);
      const text = readDoc(path.resolve(this.#loaded.root, rel));
      const op = str(p, 'op') ?? 'toc';
      // Every answer is held to DOC_MAX_LINES, with a line on how to read on: one call never brings a whole book.
      const capped = (lines: string[], more: string) => (lines.length > DOC_MAX_LINES ? [...lines.slice(0, DOC_MAX_LINES), `… ${lines.length - DOC_MAX_LINES} more lines: ${more}`] : lines);
      switch (op) {
        case 'toc':
          return {lines: capped(toc(text, num(p, 'depth') ?? 3), 'a smaller depth, or section <query>')};
        case 'section':
          return {lines: section(text, req(p, 'query'), num(p, 'maxLines') ?? 120)};
        case 'grep':
          return {lines: grep(text, req(p, 'query'), num(p, 'context') ?? 0, num(p, 'max') ?? 30)};
        case 'lines': {
          const from = num(p, 'from') ?? 1;
          const to = num(p, 'to') ?? from + 40;
          return {lines: capped(lineRange(text, from, to), `lines from ${from + DOC_MAX_LINES}`)};
        }
        default:
          throw new Error(`unknown docs op: ${op} (toc, section, grep, lines)`);
      }
    },
  };
}
