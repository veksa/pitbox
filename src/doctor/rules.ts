// Built-in doctor rules.

import fs from 'node:fs';
import path from 'node:path';
import {run, which} from '../util/proc.ts';
import {REACT_DEVTOOLS_PORT, tcpOpen} from '../util/net.ts';
import {lanAddress} from '../util/lan.ts';
import {localProbePort, probePort} from '../stand/health.ts';
import {defaultInternalPort} from '../devserver/devserver.ts';
import {asArray, type PitboxConfig} from '../config/schema.ts';
import {IDLE_MS, UNVERSIONED} from '../daemon/activity.ts';
import type {DoctorContext, Finding, Rule} from './types.ts';
import {allowCleartextInDebug, cleartextOf, detectProject} from '../init/project.ts';
import {listLeases} from '../lease/lease.ts';
import {createdListsAside} from '../lease/created.ts';
import {leaseWarnings} from '../lease/reap.ts';
import {unityRule} from '../unity/build.ts';
import {describeSlim, packageNames, slim, slimList} from '../drivers/android/slim.ts';

/** Who listens on a TCP port: `pid name`, best effort. */
export const portOwner = async (port: number): Promise<string | undefined> => {
  if (process.platform === 'win32') {
    const r = await run('netstat', ['-ano', '-p', 'tcp'], {timeoutMs: 10_000});
    const line = r.stdout.split(/\r?\n/).find(l => new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`).test(l));
    const pid = line?.trim().split(/\s+/).pop();
    if (!pid) return undefined;
    const t = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {timeoutMs: 10_000});
    const name = t.stdout.split(',')[0]?.replace(/"/g, '').trim();
    return `pid ${pid}${name ? ` ${name}` : ''}`;
  }
  const r = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {timeoutMs: 10_000});
  const line = r.stdout.split('\n')[1];
  if (!line) return undefined;
  const [name, pid] = line.split(/\s+/);
  return `pid ${pid} ${name}`;
};

/**
 * The online devices doctor looks at: not one another session holds, which has its own stand, forwards and
 * settings — a fix here would reset its display, move its forwards or dismiss its dialogs.
 */
const ownDevices = async (ctx: DoctorContext) =>
  (await ctx.android!.devices()).filter(x => x.state === 'device' && !ctx.othersHold?.(x.serial, x.instance));

const adbAvailable: Rule = {
  id: 'adb',
  title: 'adb is installed',
  check: async ctx => (ctx.android ? [] : [{rule: 'adb', severity: 'warn', message: 'adb not found', hint: 'install Android SDK platform-tools or set ANDROID_HOME'}]),
};

/** Restarts adb from scratch: a wedged server ignores `kill-server`, so every adb process goes. */

const adbServer: Rule = {
  id: 'adb-server',
  title: 'the adb server answers',
  check: async ctx => {
    if (!ctx.android) return [];
    // Two tries: other rules run adb at the same moment, and one slow answer under load is not a wedged server.
    let r = await ctx.android.adb(['devices'], undefined, {timeoutMs: 8000});
    if (r.timedOut) r = await ctx.android.adb(['devices'], undefined, {timeoutMs: 8000});
    if (!r.timedOut) return [];
    return [
      {
        rule: 'adb-server',
        severity: 'error',
        message: 'the adb server did not answer twice in 8 s — every device looks offline and every call hangs',
        hint: 'a wedged server ignores kill-server; all adb processes must go',
        fix: () => ctx.android!.restartServer(),
      },
    ];
  },
};

/** Two adb builds on one machine (an SDK one and one on PATH) take turns killing and starting the shared server. */
const adbBinaries: Rule = {
  id: 'adb-binaries',
  title: 'one adb on this machine',
  check: async ctx => {
    if (!ctx.android) return [];
    const onPath = which('adb');
    if (!onPath) return [];
    const [mine, b] = await Promise.all([ctx.android.adbBuild(), run(onPath, ['version'], {timeoutMs: 5000})]);
    if (path.resolve(onPath).toLowerCase() === path.resolve(mine.path).toLowerCase()) return [];
    const other = /Version (\S+)/.exec(b.stdout)?.[1] ?? '?';
    if (mine.version === other) return [];
    return [
      {
        rule: 'adb-binaries',
        severity: 'warn',
        message: `two adb builds: ${mine.path} (${mine.version}) and ${onPath} on PATH (${other})`,
        hint: 'tools using different builds share one server and can restart it under each other; keep one (put the SDK platform-tools first on PATH)',
      },
    ];
  },
};

const androidDevice: Rule = {
  id: 'android-device',
  title: 'an Android device is online',
  check: async ctx => {
    if (!ctx.android || !ctx.config.app?.android) return [];
    const devices = await ctx.android.devices();
    const offline = devices.filter(d => d.state !== 'device');
    const findings: Finding[] = offline.map(d => ({
      rule: 'android-device',
      severity: 'warn',
      message: `${d.serial} is ${d.state}`,
      hint: d.state === 'unauthorized' ? 'accept the USB debugging prompt on the device' : 'reconnect it, or restart adb',
      fix: async () => {
        await ctx.android!.adb(['reconnect', 'offline']);
        return 'adb reconnect offline';
      },
    }));
    if (!devices.some(d => d.state === 'device')) {
      findings.push({rule: 'android-device', severity: 'info', message: 'no Android device online', hint: ctx.config.android?.avd ? `boot ${ctx.config.android.avd}` : 'boot an emulator or connect a device'});
    }
    return findings;
  },
};

const reversePorts: Rule = {
  id: 'reverse-ports',
  title: 'exposed ports are forwarded to every Android device',
  check: async ctx => {
    if (!ctx.android || !ctx.exposedPorts.length) return [];
    const findings: Finding[] = [];
    const relayed = new Set((await ctx.forwardHealth?.())?.filter(h => h.via === 'relay').map(h => h.serial));
    for (const d of await ownDevices(ctx)) {
      // Devices on the runner relay have no adb forwards on purpose.
      if (relayed.has(d.serial)) continue;
      if (ctx.offline?.(d.serial)) {
        findings.push({rule: 'reverse-ports', severity: 'info', message: `${d.avd ?? d.serial}: offline (network offline): stand forwards removed until network online`});
        continue;
      }
      const have = await ctx.android.reverseList(d.serial);
      const missing = ctx.exposedPorts.filter(p => !have.includes(p));
      if (missing.length) {
        findings.push({
          rule: 'reverse-ports',
          severity: 'error',
          message: `${d.avd ?? d.serial}: ports not forwarded: ${missing.join(', ')}`,
          hint: 'the app cannot reach the stand on these ports; `adb reverse` silently drops forwards on reconnect',
          fix: async () => {
            const now = await ctx.android!.reverse(d.serial, missing);
            return `forwarded ${missing.join(', ')} → now ${now.join(', ')}`;
          },
        });
      }
    }
    return findings;
  },
};

const forwardData: Rule = {
  id: 'forward-data',
  title: 'forwarded ports really carry data',
  check: async ctx => {
    if (!ctx.forwardHealth || !ctx.exposedPorts.length) return [];
    const findings: Finding[] = [];
    for (const h of await ctx.forwardHealth()) {
      if (h.carries) continue;
      const emulator = h.serial.startsWith('emulator-');
      findings.push({
        rule: 'forward-data',
        severity: 'error',
        message: `${h.serial}: forwards (${h.via}) are in place but carry no data — the app sees every stand service as down`,
        hint: emulator ? 'adb reverse sometimes stops passing data while still listing its forwards; the runner relay goes through the emulator host alias instead' : 'reconnect the device or restart adb (doctor fix=true with the adb-server rule)',
        fix: emulator && ctx.useRelay ? () => ctx.useRelay!(h.serial) : undefined,
      });
    }
    return findings;
  },
};

const systemDialog: Rule = {
  id: 'system-dialog',
  title: 'no system dialog covers the screen',
  check: async ctx => {
    if (!ctx.systemDialogs) return [];
    return (await ctx.systemDialogs()).map(d => ({
      rule: 'system-dialog',
      severity: 'error' as const,
      message: `${d.serial}: "${d.title}" covers the screen — every wait and tap goes to the dialog`,
      hint: 'emulators show it after a slow boot or under load; Wait keeps the process, Close app restarts it',
      fix: ctx.dismissDialog ? () => ctx.dismissDialog!(d.serial) : undefined,
    }));
  },
};

/** CI mode makes Metro (and Expo) skip file watching: edits never reach the app, and it looks like a broken fix. */
const ciDevServer: Rule = {
  id: 'devserver-ci',
  title: 'the dev server watches files',
  check: async ctx => {
    const env = {...process.env, ...ctx.config.devserver?.env};
    if (!ctx.config.devserver || !env.CI || /^(0|false)$/i.test(env.CI)) return [];
    return [{rule: 'devserver-ci', severity: 'warn', message: `CI=${env.CI} reaches the dev server: Metro does not watch files in CI mode, edits never arrive`, hint: 'unset CI for the dev server (devserver.env: {CI: "false"} or start the daemon without it)'}];
  },
};

/**
 * What of a device's display (`settings get system font_scale; wm size; wm density`) is not at its default. A phone's
 * own resolution setting (HyperOS, One UI: WQHD+ / FHD+) is an override of size and density by one factor: the
 * user's choice, not a run's leftover, so on hardware it is left alone.
 */
export const displayLeftovers = (out: string, emulator: boolean): string[] => {
  const scale = Number(out.split('\n')[0]);
  const pair = (re: RegExp) => re.exec(out)?.slice(1).map(Number);
  const physSize = pair(/Physical size: (\d+)x(\d+)/);
  const overSize = pair(/Override size: (\d+)x(\d+)/);
  const physDensity = pair(/Physical density: (\d+)/)?.[0];
  const overDensity = pair(/Override density: (\d+)/)?.[0];
  const factor = physSize && overSize ? overSize[0]! / physSize[0]! : NaN;
  const resolution =
    !emulator &&
    !!physSize && !!overSize && !!physDensity && !!overDensity &&
    Math.abs(overSize[1]! / physSize[1]! - factor) < 0.01 &&
    Math.abs(overDensity / physDensity - factor) < 0.01;
  const found: string[] = [];
  if (Number.isFinite(scale) && scale !== 1) found.push(`font scale ${scale}`);
  if (overSize && !resolution) found.push('display size overridden');
  if (overDensity && !resolution) found.push('density overridden');
  return found;
};

/** A run that stopped half-way (a matrix, a font-size check) leaves the device enlarged or resized for the next. */
const leftoverDisplay: Rule = {
  id: 'device-display',
  title: 'device display settings are at their defaults',
  check: async ctx => {
    if (!ctx.android) return [];
    const findings: Finding[] = [];
    for (const d of await ownDevices(ctx)) {
      const out = await ctx.android.shell(d.serial, 'settings get system font_scale; wm size; wm density').catch(() => '');
      const found = displayLeftovers(out, d.emulator);
      if (!found.length) continue;
      const resetsDisplay = found.some(f => !f.startsWith('font scale'));
      findings.push({
        rule: 'device-display',
        severity: 'warn',
        message: `${d.avd ?? d.serial}: ${found.join(', ')}`,
        hint: 'probably left by an interrupted run; every screen and selector looks different until reset',
        fix: async () => {
          await ctx.android!.shell(d.serial, `settings put system font_scale 1${resetsDisplay ? '; wm size reset; wm density reset' : ''}`);
          return `${d.avd ?? d.serial}: font scale 1${resetsDisplay ? ', display size and density reset' : ''}`;
        },
      });
    }
    return findings;
  },
};

/** A release build on the device never asks the dev server for anything. */
const releaseBuild: Rule = {
  id: 'app-debuggable',
  title: 'the installed app is a debug build when a dev server is configured',
  check: async ctx => {
    const pkg = ctx.config.app?.android;
    if (!ctx.android || !pkg || !ctx.config.devserver) return [];
    const findings: Finding[] = [];
    for (const d of await ownDevices(ctx)) {
      const out = await ctx.android.shell(d.serial, `dumpsys package ${pkg} | grep -m1 "pkgFlags"`).catch(() => '');
      if (out && !/DEBUGGABLE/.test(out)) {
        findings.push({rule: 'app-debuggable', severity: 'warn', message: `${d.avd ?? d.serial}: ${pkg} is a release build — it runs its embedded bundle and never talks to the dev server`, hint: 'install a debug build to iterate (fresh will say no app is connected)'});
      }
    }
    return findings;
  },
};

/**
 * Animations make waits slower and flakier; turning them off is the usual setting for automated runs. A project that
 * keeps them (`android.slim.animations`: its app reads them as reduced motion) is not told otherwise.
 */
const animations: Rule = {
  id: 'device-animations',
  title: 'animations are off for automated runs',
  check: async ctx => {
    const slim = ctx.config.android?.slim;
    if (!ctx.android || (typeof slim === 'object' && slim.animations === true)) return [];
    const findings: Finding[] = [];
    for (const d of await ownDevices(ctx)) {
      const v = (await ctx.android.shell(d.serial, 'settings get global animator_duration_scale').catch(() => '')).trim();
      if (v && v !== '0' && v !== '0.0') {
        const shown = v === 'null' ? 'default (1)' : v;
        findings.push({
          rule: 'device-animations',
          severity: 'info',
          message: `${d.avd ?? d.serial}: animations on (${shown})`,
          hint: 'off makes settling faster and steadier; leave them on when the check is about an animation',
          fix: async () => (await ctx.android!.settings(d.serial, {animations: false})).join(', '),
        });
      }
    }
    return findings;
  },
};

/**
 * A slim emulator (`android.slim`, default on) keeps the image's background apps off. One booted outside pitbox, or
 * whose slimming failed, runs them all: more RAM and CPU on the Mac, more swapping in the guest.
 */
const emulatorSlim: Rule = {
  id: 'emulator-slim',
  title: 'emulators run without the background apps they do not need',
  check: async ctx => {
    if (!ctx.android || ctx.config.android?.slim === false) return [];
    const opts = typeof ctx.config.android?.slim === 'object' ? ctx.config.android.slim : {};
    const want = new Set(slimList(opts));
    const findings: Finding[] = [];
    for (const d of (await ownDevices(ctx)).filter(x => x.emulator)) {
      const on = packageNames(await ctx.android.shell(d.serial, 'pm list packages -e').catch(() => '')).filter(p => want.has(p));
      if (!on.length) continue;
      findings.push({
        rule: 'emulator-slim',
        severity: 'info',
        message: `${d.avd ?? d.serial}: ${on.length} background apps on (${on.slice(0, 3).join(', ')}${on.length > 3 ? ', …' : ''})`,
        hint: 'off saves RAM and idle CPU; once per AVD (android.slim: false or {keep: [...]} keeps them)',
        fix: async () => describeSlim(await slim((c, t) => ctx.android!.shell(d.serial, c, t), opts)),
      });
    }
    return findings;
  },
};

const servicesHealthy: Rule = {
  id: 'services',
  title: 'stand services answer their probes',
  check: async ctx => {
    const findings: Finding[] = [];
    for (const s of await ctx.services.status()) {
      if (s.status === 'up' || s.status === 'external') continue;
      // The stand's own definition: the dev server is not in `config.services`, but it has a start command.
      const svc = ctx.services.definition(s.name);
      if (svc?.autostart === false && s.status === 'stopped') continue;
      const port = probePort(svc?.health);
      let owner: string | undefined;
      // A port another project holds is already named, with its pid and folder, in the detail.
      const foreign = s.detail?.includes('from another project') ?? false;
      if (port && !(await tcpOpen(port))) owner = undefined;
      else if (port) owner = await portOwner(port);
      findings.push({
        rule: 'services',
        severity: 'error',
        message: `${s.name} is ${s.status}${s.detail ? ` (${s.detail.split('\n')[0]})` : ''}${owner && !foreign ? `; port ${port} held by ${owner}` : ''}`,
        hint: owner ? 'something else holds the port — find out what it is before killing it' : svc?.start ? `start it: pitbox up ${s.name}` : 'start it outside pitbox, it has no start command',
        // `up` through the engine: the dev server also needs its proxy, which the service manager does not start.
        fix: svc?.start && !owner && ctx.config.services?.[s.name] ? async () => {
          const [r] = await ctx.services.up([s.name]);
          return `${s.name}: ${r?.status}`;
        } : undefined,
      });
    }
    return findings;
  },
};

const dataPartition: Rule = {
  id: 'android-storage',
  title: 'Android devices have room to install',
  check: async ctx => {
    if (!ctx.android) return [];
    const findings: Finding[] = [];
    for (const d of await ownDevices(ctx)) {
      const info = await ctx.android.info(d.serial).catch(() => undefined);
      const free = Number(info?.freeDataMb);
      if (Number.isFinite(free) && free > 0 && free < 600) {
        findings.push({rule: 'android-storage', severity: 'warn', message: `${d.avd ?? d.serial}: only ${free} MB free on /data`, hint: 'large debug APKs fail with INSUFFICIENT_STORAGE; uninstall apps or wipe the emulator'});
      }
    }
    return findings;
  },
};

/**
 * Metro's file map enables its native recursive watcher only on macOS; elsewhere it walks the whole tree and
 * opens one watch handle per directory. On Windows that costs tens of seconds per start for a typical app.
 */
export const metroWindowsWatcher: Rule = {
  id: 'metro-watcher',
  title: 'Metro uses a native file watcher',
  check: async ctx => {
    if (process.platform !== 'win32') return [];
    // pitbox's own dev server enables the native watcher at runtime.
    if (ctx.config.devserver && (ctx.config.devserver.adapter ?? 'metro') === 'metro') return [];
    const roots = new Set<string>([ctx.root, ...Object.values(ctx.config.services ?? {}).map(s => (s.cwd ? path.resolve(ctx.root, s.cwd) : ctx.root))]);
    const findings: Finding[] = [];
    // Expo's fork is the file map an Expo project's Metro loads; the plain package is checked only without it.
    const candidates = ['node_modules/@expo/metro-file-map/build/watchers/NativeWatcher.js', 'node_modules/metro-file-map/src/watchers/NativeWatcher.js'];
    for (const r of roots) {
      const file = candidates.map(c => path.join(r, c)).find(f => fs.existsSync(f));
      if (!file) continue;
      if (/platform\)\(\)\s*===\s*['"]darwin['"]/.test(fs.readFileSync(file, 'utf8'))) {
        findings.push({
          rule: 'metro-watcher',
          severity: 'warn',
          message: `${file}: native watcher is macOS-only, Metro will crawl every directory on start`,
          hint: "patch isSupported() to allow 'win32' (a yarn/patch-package patch survives installs); measured ~39s → ~4s per start",
        });
      }
    }
    return findings;
  },
};

/**
 * `@react-native-community/cli` before 20.0.0 runs a command line taken from a request to its dev server's
 * `/open-url` (CVE-2025-11953), and that server listens on every interface by default.
 */
export const communityCliVulnerable = (root: string): string | undefined => {
  try {
    const {version} = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@react-native-community', 'cli-server-api', 'package.json'), 'utf8')) as {version: string};
    return Number(version.split('.')[0]) < 20 ? version : undefined;
  } catch {
    return undefined;
  }
};

const communityCli: Rule = {
  id: 'rn-cli-open-url',
  title: 'the React Native dev server is not open to remote commands',
  check: async ctx => {
    const version = communityCliVulnerable(ctx.root);
    if (!version) return [];
    return [{rule: 'rn-cli-open-url', severity: 'error', message: `@react-native-community/cli-server-api ${version} runs commands sent to its /open-url from the network (CVE-2025-11953)`, hint: 'upgrade @react-native-community/cli to 20.0.0 or later'}];
  },
};

/** The bundler behind pitbox's proxy needs no network: open on the LAN, it serves the app's source to anyone there. */
const bundlerOnLan: Rule = {
  id: 'bundler-lan',
  title: 'the bundler behind the dev server listens on this machine only',
  check: async ctx => {
    const cfg = ctx.config.devserver;
    const lan = lanAddress();
    if (!cfg || !lan) return [];
    const port = cfg.internalPort ?? defaultInternalPort(cfg.port ?? 8081);
    if (!(await tcpOpen(port, '127.0.0.1')) || !(await tcpOpen(port, lan))) return [];
    return [{rule: 'bundler-lan', severity: 'warn', message: `the bundler on :${port} answers on ${lan}: anyone on this network can read the app's source and call the bundler`, hint: "make devserver.start listen locally: 'react-native start --port {port} --host 127.0.0.1', or 'expo start --port {port} --localhost'"}];
  },
};

/** A device with a screen lock runs no app after a boot until someone unlocks it. */
const deviceLocked: Rule = {
  id: 'device-locked',
  title: 'no device waits for its screen lock to be entered',
  check: async ctx => {
    if (!ctx.android) return [];
    const findings: Finding[] = [];
    for (const d of await ownDevices(ctx)) {
      if (await ctx.android.userLocked(d.serial)) {
        findings.push({rule: 'device-locked', severity: 'error', message: `${d.avd ?? d.serial}: locked after boot — no app can start until the screen lock is entered`, hint: 'unlock it once, or remove the screen lock in Settings → Security (an AVD for tests is better without one)'});
      }
    }
    return findings;
  },
};

/** A physical iPhone or iPad runs tests only unlocked, in Developer Mode, with a team on this Mac to sign the runner. */
const physicalApple: Rule = {
  id: 'physical-apple',
  title: 'connected iPhones and iPads can run the UI runner',
  check: async ctx => {
    const r = await ctx.physicalApple?.().catch(() => undefined);
    const devices = r?.devices.filter(d => d.connected) ?? [];
    if (!r || !devices.length) return [];
    const findings: Finding[] = [];
    for (const d of devices) {
      if (d.note) findings.push({rule: 'physical-apple', severity: 'error', message: `${d.name}: ${d.note}`, hint: 'Settings › Privacy & Security › Developer Mode, then restart the device'});
      if (d.lock && d.lock !== 'unlocked') findings.push({rule: 'physical-apple', severity: 'warn', message: `${d.name}: ${d.lock} — no app or runner starts on it`, hint: 'unlock it and keep it awake while testing: Settings › Display & Brightness › Auto-Lock › Never'});
    }
    if (!r.teams.length) {
      findings.push({rule: 'physical-apple', severity: 'error', message: 'no Apple Development certificate on this Mac: the runner cannot be signed for a device', hint: 'Xcode › Settings › Accounts: sign in with an Apple ID, Manage Certificates › + Apple Development (a free Personal Team is enough)'});
    } else if (r.team && !r.teams.includes(r.team)) {
      findings.push({rule: 'physical-apple', severity: 'error', message: `apple.team ${r.team} has no Apple Development certificate on this Mac (teams here: ${r.teams.join(', ')})`, hint: 'create one in Xcode › Settings › Accounts › Manage Certificates, or name a team that has one'});
    } else if (!r.team && r.teams.length > 1) {
      findings.push({rule: 'physical-apple', severity: 'warn', message: `several teams can sign for devices: ${r.teams.join(', ')}`, hint: 'name one in the config: apple: {team: "<team id>"}'});
    }
    return findings;
  },
};

/** Android blocks plain HTTP since API 28: a debug build that may not use it never reaches the stand. */
const cleartext: Rule = {
  id: 'android-cleartext',
  title: 'the Android debug build may use plain HTTP to reach the dev server and the stand',
  check: async ctx => {
    const p = detectProject(ctx.config.devserver?.root ? path.resolve(ctx.root, ctx.config.devserver.root) : ctx.root);
    if (!p?.appModule) return [];
    const c = cleartextOf(p.appModule);
    if (c.status === 'blocked') {
      return [{rule: 'android-cleartext', severity: 'error', message: `debug builds cannot use plain HTTP: ${c.reason}`, hint: 'allow it in the debug manifest, then rebuild', fix: async () => allowCleartextInDebug(p.appModule!)}];
    }
    if (c.status === 'config') return [{rule: 'android-cleartext', severity: 'info', message: c.reason}];
    return [];
  },
};

/**
 * Driving a Mac app needs two permissions of the app that started pitbox (a terminal, an editor): without
 * Accessibility no tree and no input, without Screen Recording no image of a window. Missing, each call would fail;
 * here it is named once with where to turn it on.
 */
export const macPermissions: Rule = {
  id: 'mac-permissions',
  title: 'the app that started pitbox may read and drive Mac apps',
  check: async ctx => {
    if (!ctx.macPermissions) return [];
    const p = await ctx.macPermissions();
    const findings: Finding[] = [];
    if (!p.accessibility) {
      findings.push({rule: 'mac-permissions', severity: 'error', message: `Accessibility is off for ${p.host}: pitbox cannot read or drive Mac apps`, hint: `System Settings › Privacy & Security › Accessibility → turn on ${p.host} (add it with + if it is not listed), then run again`});
    }
    if (!p.screen) {
      findings.push({rule: 'mac-permissions', severity: 'warn', message: `Screen Recording is off for ${p.host}: no screenshots or visual checks of Mac apps`, hint: `System Settings › Privacy & Security › Screen & System Audio Recording → turn on ${p.host}, then quit and reopen ${p.host}`});
    }
    return findings;
  },
};

/**
 * Two sessions on one project with different pitbox versions share one daemon: the daemon of one version serves
 * the other's calls, so what the newer one adds is missing or behaves as the older one did, without an error.
 */
export const daemonVersions: Rule = {
  id: 'daemon-versions',
  title: 'every client of the daemon runs its version of pitbox',
  check: async ctx => {
    if (!ctx.daemonClients) return [];
    const {version, strangers} = ctx.daemonClients();
    if (!strangers.length) return [];
    const who = strangers.map(c => (c.version === UNVERSIONED ? 'an older pitbox' : c.version)).join(', ');
    return [
      {
        rule: 'daemon-versions',
        severity: 'warn',
        message: `the daemon runs pitbox ${version}, and clients of other versions (${who}) used it in the last ${IDLE_MS / 60_000} min: their calls get this version's behaviour`,
        hint: 'run one pitbox version per project (the same package version for every agent and script), then `pitbox daemon restart` once nobody is mid-run',
      },
    ];
  },
};

/** Touch input goes through Chromium's input protocol: a web app with touch in another browser gets the mouse. */
export const webTouch: Rule = {
  id: 'web-touch',
  title: 'web apps with touch run in Chromium',
  check: async ctx =>
    Object.entries(ctx.config.web ?? {})
      .filter(([, w]) => w.browser && w.browser !== 'chromium' && (w.touch === true || (w.device !== undefined && w.touch !== false)))
      .map(([name, w]) => ({
        rule: 'web-touch',
        severity: 'warn' as const,
        message: `web:${name} asks for touch${w.touch ? '' : ` (device ${w.device})`} in ${w.browser}: press, swipe and touch stay the mouse's there`,
        hint: `browser: 'chromium' (default) for touch input, or touch: false to say the mouse is meant`,
      })),
};

/**
 * A project tool that reaches a device by `simctl … booted`, a bare `adb` or a Gradle install task acts on whichever
 * device the system picks: with several sessions up, often another session's. `{apple_device}` / `{android_device}`
 * name the session's own.
 */
export const toolDeviceGuesses = (run: string, env: Record<string, string> = {}): string[] => {
  const out: string[] = [];
  // One shell command at a time: `adb -s x a; adb b` still guesses in its second command.
  for (const cmd of run.split(/;|&&|\|\||\||\n/)) {
    if (/(^|\s)['"]?booted['"]?(\s|$)/.test(cmd)) out.push('`booted`');
    if (/(^|[\s/])adb(\s|$)/.test(cmd) && !/\s-s\s/.test(cmd) && !/\bANDROID_SERIAL=/.test(cmd) && !env.ANDROID_SERIAL) out.push('`adb` without `-s`');
    if (/\binstall(Debug|Release)\b/.test(cmd) && !/\bANDROID_SERIAL=/.test(cmd) && !env.ANDROID_SERIAL) out.push('a Gradle install without ANDROID_SERIAL');
  }
  return [...new Set(out)];
};

const toolDevices: Rule = {
  id: 'tool-device',
  title: "project tools name the session's device",
  check: async ctx =>
    Object.entries(ctx.config.tools ?? {}).flatMap(([name, t]) => {
      const guesses = toolDeviceGuesses(t.run, t.env);
      return guesses.length
        ? [{rule: 'tool-device', severity: 'warn' as const, message: `tool ${name} reaches a device by ${guesses.join(', ')}: with several devices up it may act on another session's`, hint: 'name the device with {apple_device} / {android_device} (docs/config.md, tools)'}]
        : [];
    }),
};

/** The push gateway's port when `mocks.push` names none. */
const PUSH_GATEWAY_PORT = 4980;

/** Every local port the config binds, forwards or probes, with the fields that name it. */
export const configPorts = (config: PitboxConfig): Map<number, string[]> => {
  const out = new Map<number, string[]>();
  const add = (port: number | undefined, where: string) => {
    if (port === undefined) return;
    const list = out.get(port) ?? [];
    if (!list.includes(where)) list.push(where);
    out.set(port, list);
  };
  for (const [name, svc] of Object.entries(config.services ?? {})) {
    for (const p of asArray(svc.expose)) add(p, `services.${name}.expose`);
    add(localProbePort(svc.health), `services.${name}.health`);
  }
  if (config.devserver) {
    const port = config.devserver.port ?? 8081;
    add(port, 'devserver.port');
    add(config.devserver.internalPort ?? defaultInternalPort(port), 'devserver.internalPort');
  }
  if (config.mocks?.llm) add(config.mocks.llm.port, 'mocks.llm.port');
  if (config.mocks?.push) add(config.mocks.push.port ?? PUSH_GATEWAY_PORT, 'mocks.push.port');
  for (const p of config.android?.reverse ?? []) add(p, 'android.reverse');
  return out;
};

/** The ports of `configPorts` outside the project's block (`ports.block`), less `ports.allow` and React DevTools'. */
export const portsOutsideBlock = (config: PitboxConfig): {port: number; where: string[]}[] => {
  const block = config.ports?.block;
  if (block === undefined) return [];
  const allowed = new Set([REACT_DEVTOOLS_PORT, ...(config.ports?.allow ?? [])]);
  return [...configPorts(config)]
    .filter(([port]) => (port < block || port > block + 99) && !allowed.has(port))
    .sort(([a], [b]) => a - b)
    .map(([port, where]) => ({port, where}));
};

/**
 * Projects that share a machine each keep their stand in a block of ports. A port outside it is one another
 * project's stand may take — or one this stand takes from it, and then a probe adopts the wrong server or a device
 * reaches the wrong bundler without an error.
 */
const portBlock: Rule = {
  id: 'port-block',
  title: "the stand's ports stay in the project's block",
  check: async ctx => {
    const block = ctx.config.ports?.block;
    if (block === undefined) return [];
    return portsOutsideBlock(ctx.config).map(({port, where}) => ({
      rule: 'port-block',
      severity: 'warn' as const,
      message: `port ${port} (${where.join(', ')}) is outside this project's block ${block}–${block + 99}`,
      hint: "move it into the block, or list it in ports.allow when it is another project's stand that this one calls",
    }));
  },
};

/**
 * Device leases on this machine that cost memory without anyone using them: a device pitbox booted for a session whose
 * lease ended, waiting out its grace before it is shut down, and a holder with several devices of one platform.
 */
export const deviceLeases: Rule = {
  id: 'device-leases',
  title: 'every running device pitbox booted has a session using it',
  check: async () =>
    leaseWarnings(listLeases()).map(message => ({
      rule: 'device-leases',
      severity: 'warn' as const,
      message,
      hint: 'a restarted session takes its device again with `device boot` (same project, same PITBOX_SESSION); `pitbox lease list` shows every lease',
    })),
};

export const configKeys: Rule = {
  id: 'config-keys',
  title: 'every key in the config is one pitbox knows',
  check: async ctx =>
    (ctx.unknownKeys ?? []).map(key => ({
      rule: 'config-keys',
      severity: 'warn' as const,
      message: `the config's ${key} is not a pitbox setting and does nothing`,
      hint: 'a typo? docs/config.md lists every field',
    })),
};

export const createdListAside: Rule = {
  id: 'created-list',
  title: 'pitbox knows every simulator and emulator it created',
  check: async () =>
    createdListsAside().map(file => ({
      rule: 'created-list',
      severity: 'warn' as const,
      message: `the list of devices pitbox created was broken and is kept as ${file}: the simulators and AVDs on it are no longer deleted on release`,
      hint: 'delete the devices named "(pitbox N)" or "_pitbox_N" that no session uses (`pitbox lease list`), then the file',
    })),
};

export const builtinRules: Rule[] = [communityCli, bundlerOnLan, adbAvailable, adbServer, adbBinaries, androidDevice, reversePorts, forwardData, systemDialog, ciDevServer, leftoverDisplay, releaseBuild, deviceLocked, physicalApple, cleartext, animations, emulatorSlim, servicesHealthy, dataPartition, metroWindowsWatcher, macPermissions, daemonVersions, webTouch, toolDevices, portBlock, deviceLeases, createdListAside, configKeys, unityRule];
