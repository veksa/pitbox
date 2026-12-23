// Device leases through the daemon's methods, against fake drivers: which calls take a device and which only look,
// what `force` may do, the boot paths (a free simulator, a twin, a new simulator, a second emulator instance), a
// reused emulator serial, and the push gateway's routing. Leases live in a temporary PITBOX_HOME (src/test-setup.ts).

import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {bundlerProbe, Engine} from './daemon/engine.ts';
import {AndroidDriver, avdConfigKey, avdDir, avdLocked, avdStamp, avdTaken, bootArgs, cloneAvd, createAvdLike, deleteAvd, headlessGpu, insideFolder, killTree, launchedWith, lockPid, type AndroidDevice, type Launch} from './drivers/android/driver.ts';
import {avdHome} from './drivers/android/sdk.ts';
import {CrashWatcher} from './drivers/android/events.ts';
import {AndroidRunner} from './drivers/android/runner.ts';
import type {Simulator} from './drivers/apple/driver.ts';
import {forgetTemplate, recordTemplate, templateOf} from './drivers/apple/templates.ts';
import {avdTemplateOf, bootMode, recordAvdTemplate} from './drivers/android/templates.ts';
import {isCreated, listCreated, recordCreated} from './lease/created.ts';
import {acquire, leaseDir, leaseKey, readLease, type Lease} from './lease/lease.ts';
import {PushCenter} from './push/push.ts';

type Sim = Simulator;

class FakeApple {
  sims: Sim[];
  deleted: string[] = [];
  stopped: string[] = [];

  constructor(sims: Partial<Sim>[]) {
    this.sims = sims.map((s, i) => ({udid: `U${i + 1}`, name: 'iPhone 17', state: 'Shutdown', runtime: 'iOS-27-2', os: 'iOS 27.2', kind: 'phone', available: true, deviceType: 'iPhone-17', ...s}));
    for (const s of this.sims) if (s.state === 'Booted') this.marks.set(s.udid, `launchd_sim:${8000 + this.marks.size}@1700000000`);
  }

  /** udid -> the boot it runs (its launchd_sim): a simulator booted again runs another. */
  marks = new Map<string, string>();
  #boots = 0;
  bootMarks = async () => new Map(this.marks);
  /** Boots it outside pitbox (by hand, Xcode). */
  bootElsewhere = (udid: string) => {
    this.sims.find(x => x.udid === udid)!.state = 'Booted';
    this.marks.set(udid, `launchd_sim:${9000 + ++this.#boots}@1700000000`);
  };
  simulators = async () => this.sims.map(s => ({...s}));
  booted = async () => this.sims.filter(s => s.state === 'Booted').map(s => ({...s}));
  resolve = async (sel?: string) => {
    const b = this.sims.filter(s => s.state === 'Booted' && (!sel || s.udid === sel || s.name === sel));
    if (b.length !== 1) throw new Error(`no booted simulator matches "${sel ?? ''}"`);
    return b[0]!.udid;
  };
  /** udid -> the preferences its boot was asked to set before it started. */
  prefs = new Map<string, unknown>();
  /** Simulators whose boot starts them and then waits (simctl bootstatus) until they are shut down. */
  slow = new Set<string>();
  #stuck = new Map<string, (e: Error) => void>();
  /** Simulators booted without `audio`. */
  quiet = new Set<string>();
  silent = async (udid: string) => this.quiet.has(udid);
  boot = async (sel: string, opts: {prefs?: unknown; audio?: boolean} = {}) => {
    const s = this.sims.find(x => x.udid === sel || x.name === sel)!;
    if (s.state !== 'Booted') this.quiet[opts.audio ? 'delete' : 'add'](s.udid);
    if (opts.prefs) this.prefs.set(s.udid, opts.prefs);
    const already = s.state === 'Booted';
    s.state = 'Booted';
    if (!already) this.marks.set(s.udid, `launchd_sim:${100 + ++this.#boots}@1700000000`);
    if (!already && this.slow.has(s.name)) await new Promise((_, reject) => this.#stuck.set(s.udid, reject));
    return {udid: s.udid, name: s.name, ms: 1, already};
  };
  shutdown = async (udid: string) => {
    this.sims.find(x => x.udid === udid)!.state = 'Shutdown';
    this.marks.delete(udid);
    this.#stuck.get(udid)?.(new Error('bootstatus: the simulator shut down'));
    this.#stuck.delete(udid);
    return {ms: 1, gone: true};
  };
  createLike = async (like: Sim, name: string) => {
    const s = {...like, udid: `NEW${this.sims.length + 1}`, name, state: 'Shutdown'};
    this.sims.push(s);
    return {...s};
  };
  cloned: string[] = [];
  cloneFrom = async (source: string, name: string) => {
    const src = this.sims.find(x => x.udid === source)!;
    const s = {...src, udid: `CLONE${this.sims.length + 1}`, name, state: 'Shutdown'};
    this.sims.push(s);
    this.cloned.push(source);
    return {...s};
  };
  delete = async (udid: string) => {
    this.sims = this.sims.filter(x => x.udid !== udid);
    this.deleted.push(udid);
  };
  stop = async (udid: string) => void this.stopped.push(udid);
  /** The simulators cleared (`clearApps`), in order; a udid in `clearFails` fails its clear. */
  clearedApps: string[] = [];
  clearFails = new Set<string>();
  clearApps = async (udid: string) => {
    if (this.clearFails.has(udid)) throw new Error('keychain reset failed: simctl exited 1');
    this.clearedApps.push(udid);
    return {apps: ['com.example.app']};
  };
  /** The simulators whose notification answers were forgotten, with the state each was in then. */
  forgotNotifications: string[] = [];
  forgetFails = new Set<string>();
  forgetNotificationAnswers = async (udid: string) => {
    if (this.forgetFails.has(udid)) throw new Error('forgetting the notification answer of com.example.app failed: plutil exited 1');
    this.forgotNotifications.push(`${udid} ${this.sims.find(x => x.udid === udid)!.state}`);
    return ['com.example.app'];
  };
  packages = async () => ['com.example.app'];
  screenshot = async (_udid: string, file: string) => ({file});
  /** What the app-data copies of named states did, as `save|restore <udid> <name>`. */
  appState: string[] = [];
  appStateSave = async (udid: string, _bundleId: string, name: string) => {
    this.appState.push(`save ${udid} ${name}`);
    return {wasRunning: false};
  };
  appStateRestore = async (udid: string, _bundleId: string, name: string) => void this.appState.push(`restore ${udid} ${name}`);
  /** The simulators the app was opened on, as `open <udid>` or `open! <udid>`. */
  opened: string[] = [];
  open = async (udid: string, _target: string, opts: {relaunch?: boolean} = {}) => {
    this.opened.push(`open${opts.relaunch ? '!' : ''} ${udid}`);
    return {ms: 1};
  };
}

class FakeAndroid {
  devs: AndroidDevice[] = [];
  bootOpts: Record<string, unknown>[] = [];
  stopped: string[] = [];
  aborted: string[] = [];
  avdNames = ['Test_Phone_Lease'];
  deletedAvds: string[] = [];
  /** Instances started -read-only (the emulator runs a second instance of an AVD only beside read-only ones). */
  readOnlyIds = new Set<string>();
  /** Instances started with audio (the others run -no-audio). */
  audioIds = new Set<string>();
  /** AVDs whose next boot never finishes. */
  hang = new Set<string>();
  /** AVD -> the instance holding its lock while one runs. */
  locks = new Map<string, string>();
  #boots = 0;

  devices = async () => this.devs.map(d => ({...d}));
  avds = () => this.avdNames.map(name => ({name, kind: 'phone'}));
  /** Discovery files: emulators launched but not listed by adb yet. */
  starting: {serial: string; avd: string; instance: string; readOnly: boolean}[] = [];
  running = () => [...this.starting, ...this.devs.filter(d => d.avd && d.instance).map(d => ({serial: d.serial, avd: d.avd!, instance: d.instance!, readOnly: this.readOnly(d.instance), audio: this.audioIds.has(d.instance!)}))];
  readOnly = (instance?: string) => !!instance && this.readOnlyIds.has(instance);
  lockedBy = (avd: string) => this.locks.get(avd) ?? this.devs.find(d => d.avd === avd && !this.readOnly(d.instance))?.instance;
  avdTaken = (name: string) => this.avdNames.includes(name);
  avdStamp = (name: string) => (this.avdNames.includes(name) ? `stamp-${name}` : undefined);
  createLike = (like: string, name: string) => {
    if (!this.avdNames.includes(like) || this.avdNames.includes(name)) throw new Error('bad clone');
    this.avdNames.push(name);
  };
  deleteAvd = (name: string) => {
    this.avdNames = this.avdNames.filter(n => n !== name);
    this.deletedAvds.push(name);
  };
  /** AVD -> what its config is made of (`avdConfigKey`). */
  configs = new Map<string, string>();
  avdConfigKey = (name: string) => this.configs.get(name) ?? 'config-1';
  clonedAvds: string[] = [];
  cloneAvd = (from: string, name: string) => {
    if (!this.avdNames.includes(from) || this.avdNames.includes(name)) throw new Error('bad clone');
    this.avdNames.push(name);
    this.clonedAvds.push(`${from} -> ${name}`);
  };
  snapshots: string[] = [];
  saveSnapshot = async (serial: string, name: string) => void this.snapshots.push(`${serial} ${name}`);
  shell = async () => '';
  resolve = async (sel?: string) => {
    const hit = this.devs.filter(d => !sel || d.serial === sel || d.avd === sel);
    if (hit.length !== 1) throw new Error(`no online device matches "${sel ?? ''}"`);
    return hit[0]!.serial;
  };
  pick = async (sel?: string) => {
    const serial = await this.resolve(sel);
    return (await this.devices()).find(d => d.serial === serial)!;
  };
  /** A new emulator takes the lowest free port, as the emulator does: a serial comes back after a shutdown. */
  launch = async (avd: string, opts: Record<string, unknown>) => {
    this.bootOpts.push(opts);
    if (!this.avdNames.includes(avd)) throw new Error(`unknown AVD "${avd}"`);
    // The emulator's own rule: a second instance only when it and every running one are -read-only.
    if (this.devs.some(d => d.avd === avd && !(opts.newInstance && this.readOnly(d.instance)))) throw new Error('Another emulator instance is running');
    let port = 5554;
    while (this.devs.some(d => d.serial === `emulator-${port}`)) port += 2;
    const serial = `emulator-${port}`;
    const instance = `pid:${++this.#boots}`;
    if (opts.newInstance) this.readOnlyIds.add(instance);
    if (opts.audio) this.audioIds.add(instance);
    this.devs.push({serial, state: 'device', avd, emulator: true, instance});
    return {avd, serial, readOnly: !!opts.newInstance} as unknown as Launch;
  };
  untilListed = async () => undefined;
  /** AVDs whose next boot is under way until `finish` (or forever). */
  slow = new Set<string>();
  #finish: (() => void)[] = [];
  finish = () => this.#finish.splice(0).forEach(f => f());
  untilBooted = async (l: Launch) => {
    if (this.hang.has(l.avd)) throw new Error(`${l.avd} did not finish booting in 600s`);
    if (this.slow.has(l.avd)) await new Promise<void>(r => this.#finish.push(r));
    return {serial: l.serial!, ms: 1, already: false, ...(l.readOnly ? {readOnly: true} : {})};
  };
  abort = async (l: Launch) => {
    this.aborted.push(l.serial!);
    this.devs = this.devs.filter(d => d.serial !== l.serial);
  };
  shutdown = async (serial: string) => {
    this.devs = this.devs.filter(d => d.serial !== serial);
    return {ms: 1, gone: true};
  };
  stop = async (serial: string) => void this.stopped.push(serial);
  packages = async () => ['com.example.app'];
  screenshot = async (_s: string, file: string) => ({file});
  reverseList = async () => [];
  reverse = async (_s: string, ports: number[]) => ports;
}

const dirs: string[] = [];
const session = async (name: string, drivers: {android?: FakeAndroid | null; apple?: FakeApple | null}, extra: Record<string, unknown> = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pitbox-${name}-`));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({app: {android: 'com.example.app', apple: 'com.example.app'}, ...extra}));
  return Engine.create(path.join(dir, 'pitbox.config.json'), undefined, {android: (drivers.android ?? null) as never, apple: (drivers.apple ?? null) as never});
};

const avdTemplateHooks = {room: Engine.avdTemplateRoom, quiet: Engine.avdTemplateQuiet};
beforeEach(() => {
  // A created simulator's warm template would boot in the background on the fake: only the tests about it make one.
  Engine.WARM_TEMPLATES = false;
  Engine.avdTemplateRoom = avdTemplateHooks.room;
  Engine.avdTemplateQuiet = avdTemplateHooks.quiet;
  fs.rmSync(leaseDir(), {recursive: true, force: true});
  // The created-devices list lives beside the leases: each test starts with none.
  fs.rmSync(path.join(path.dirname(leaseDir()), 'created-simulators.json'), {force: true});
  fs.rmSync(path.join(path.dirname(leaseDir()), 'avd-templates.json'), {force: true});
});
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, {recursive: true, force: true});
});

describe('simulators', () => {
  it('boots with sound only when asked, and refuses to pass its own silent simulator off as one with sound', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    expect(await apple.silent('U1')).toBe(true);
    await expect(a.methods.boot({avd: 'iPhone 17', audio: true})).rejects.toThrow(/iPhone 17 \(U1\) runs without audio.*\nhint: give it back/);
    expect(await a.methods.boot({avd: 'iPhone 17'})).toMatchObject({already: true});
    await a.methods.release({});
    expect(await a.methods.boot({avd: 'iPhone 17', audio: true})).toMatchObject({udid: 'U1', already: false});
    expect(await apple.silent('U1')).toBe(false);
    // Its own simulator with sound is answered as it is, asked with or without.
    expect(await a.methods.boot({avd: 'iPhone 17', audio: true})).toMatchObject({already: true});
    expect(await a.methods.boot({avd: 'iPhone 17'})).toMatchObject({already: true});
    await a.methods.release({});
    // The config's default.
    const b = await session('bob', {apple}, {apple: {audio: true}});
    await b.methods.boot({avd: 'iPhone 17'});
    expect(await apple.silent('U1')).toBe(false);
  });

  it('a new simulator for the second session is a clone of the warm template; the template is never handed out', async () => {
    const apple = new FakeApple([{}, {name: 'pitbox template · iPhone 17 · iOS 27.2'}]);
    recordTemplate({udid: 'U2', name: 'pitbox template · iPhone 17 · iOS 27.2', deviceType: 'iPhone-17', runtime: 'iOS-27-2', at: 1, ready: true});
    try {
      const a = await session('alice', {apple});
      const b = await session('bob', {apple});
      await a.methods.boot({avd: 'iPhone 17'});
      const r = (await b.methods.boot({avd: 'iPhone 17'})) as {udid: string; instead: string};
      // U2 is shut down, of the same model and runtime and held by nobody: as a template it is still not taken.
      expect(r.udid).toBe('CLONE3');
      expect(r.instead).toMatch(/cloned a warm template as iPhone 17 \(pitbox 2\) instead/);
      expect(apple.cloned).toEqual(['U2']);
      expect(apple.sims.find(s => s.udid === 'U2')?.state).toBe('Shutdown');
      await b.methods.release({});
      expect(apple.deleted).toEqual(['CLONE3']);
    } finally {
      forgetTemplate('U2');
    }
  });

  it('the first simulator created for a model makes its warm template in the background, apart from the session', async () => {
    const apple = new FakeApple([{}]);
    Engine.WARM_TEMPLATES = true;
    const quiet = Engine.templateQuiet;
    const room = Engine.templateRoom;
    Engine.templateQuiet = async () => undefined;
    Engine.templateRoom = () => true;
    try {
      const a = await session('alice', {apple});
      const b = await session('bob', {apple});
      await a.methods.boot({avd: 'iPhone 17'});
      expect(((await b.methods.boot({avd: 'iPhone 17'})) as {udid: string}).udid).toBe('NEW2');
      await vi.waitFor(() => expect(templateOf('iPhone-17', 'iOS-27-2')?.ready).toBe(true));
      const t = templateOf('iPhone-17', 'iOS-27-2')!;
      expect(t.name).toBe('pitbox template · iPhone 17 · iOS 27.2');
      expect(apple.sims.find(s => s.udid === t.udid)?.state).toBe('Shutdown');
      // Never the session's: its lease is gone, and the session holds only the simulator it asked for.
      expect(readLease('apple', t.udid)).toBeUndefined();
      expect(await b.methods.release({})).toMatchObject({released: 'iPhone 17 (pitbox 2)'});
      // The next one is a clone of it.
      const c = await session('carol', {apple});
      expect(((await c.methods.boot({avd: 'iPhone 17'})) as {instead: string}).instead).toMatch(/cloned a warm template/);
      expect(apple.cloned).toEqual([t.udid]);
      forgetTemplate(t.udid);
    } finally {
      Engine.templateQuiet = quiet;
      Engine.templateRoom = room;
    }
  });

  it('a template not ready yet is not cloned: the simulator is created as before', async () => {
    const apple = new FakeApple([{}, {name: 'pitbox template · iPhone 17 · iOS 27.2'}]);
    recordTemplate({udid: 'U2', name: 'pitbox template · iPhone 17 · iOS 27.2', deviceType: 'iPhone-17', runtime: 'iOS-27-2', at: 1, pid: process.pid});
    try {
      const a = await session('alice', {apple});
      const b = await session('bob', {apple});
      await a.methods.boot({avd: 'iPhone 17'});
      expect(((await b.methods.boot({avd: 'iPhone 17'})) as {udid: string}).udid).toBe('NEW3');
      expect(apple.cloned).toEqual([]);
    } finally {
      forgetTemplate('U2');
    }
  });

  it('boots the named simulator for the first session and a new one for the second, deleted when given back', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple});
    expect(await a.methods.boot({avd: 'iPhone 17'})).toMatchObject({udid: 'U1', already: false});
    expect(readLease('apple', 'U1')).toMatchObject({booted: true});
    const r = (await b.methods.boot({avd: 'iPhone 17'})) as {udid: string; instead: string};
    expect(r.udid).toBe('NEW2');
    expect(r.instead).toMatch(/^iPhone 17 is held by "pitbox-alice-.*\); created iPhone 17 \(pitbox 2\) instead/);
    expect(readLease('apple', 'NEW2')).toMatchObject({created: true, booted: true});
    expect(await b.methods.release({})).toMatchObject({released: 'iPhone 17 (pitbox 2)', gone: true});
    expect(apple.deleted).toEqual(['NEW2']);
    expect(apple.sims.find(s => s.udid === 'U1')?.state).toBe('Booted');
  });

  it("starts a simulator it created in the project's language with no keyboard introduction, and leaves the user's alone", async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple}, {apple: {locale: 'fr-FR'}});
    await a.methods.boot({avd: 'iPhone 17'});
    expect(((await b.methods.boot({avd: 'iPhone 17'})) as {udid: string}).udid).toBe('NEW2');
    expect(apple.prefs.has('U1')).toBe(false);
    expect(apple.prefs.get('NEW2')).toEqual([
      {domain: '.GlobalPreferences', key: 'AppleLanguages', value: ['fr-FR']},
      {domain: '.GlobalPreferences', key: 'AppleLocale', value: 'fr_FR'},
      {domain: 'com.apple.keyboard.preferences', key: 'DidShowContinuousPathIntroduction', value: true},
    ]);
    await b.methods.release({});
  });

  it('starts no ui runner (a real xcodebuild) at the boot of a stand-in simulator', async () => {
    const {AppleRunner} = await import('./drivers/apple/runner.ts');
    const start = vi.spyOn(AppleRunner.prototype, 'start');
    try {
      const a = await session('alice', {apple: new FakeApple([{}])});
      expect(await a.methods.boot({avd: 'iPhone 17'})).toMatchObject({udid: 'U1', already: false});
      await new Promise(r => setTimeout(r, 50));
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
    }
  });

  it('leaves a simulator that runs with no lease alone and takes an idle twin', async () => {
    const apple = new FakeApple([{state: 'Booted'}, {}]);
    const b = await session('bob', {apple});
    const r = (await b.methods.boot({avd: 'iPhone 17'})) as {udid: string; instead: string};
    expect(r.udid).toBe('U2');
    expect(r.instead).toMatch(/runs without a lease .*: left alone; took iPhone 17 instead/);
    expect(readLease('apple', 'U1')).toBeUndefined();
  });

  it('boots a twin of a free simulator when asked, never the simulator itself, and answers that twin again', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const r = (await a.methods.boot({avd: 'iPhone 17', twin: true})) as {udid: string; instead: string};
    expect(r.udid).toBe('NEW2');
    expect(r.instead).toMatch(/^a twin of iPhone 17 asked for .*; created iPhone 17 \(pitbox 2\) instead/);
    expect(apple.sims.find(s => s.udid === 'U1')?.state).toBe('Shutdown');
    expect(readLease('apple', 'U1')).toBeUndefined();
    expect(await a.methods.boot({avd: 'iPhone 17', twin: true})).toMatchObject({udid: 'NEW2', already: true});
    expect(await a.methods.release({})).toMatchObject({released: 'iPhone 17 (pitbox 2)', gone: true});
    expect(apple.deleted).toEqual(['NEW2']);
  });

  describe('clearing a twin taken again', () => {
    // A shut-down twin pitbox created for another session (or an earlier run), held by nobody: what that run left is on it.
    const leftTwin = (extra: Partial<Sim>[] = []) => {
      const apple = new FakeApple([{}, {name: 'iPhone 17 (pitbox 2)'}, ...extra]);
      recordCreated('U2', 'iPhone 17 (pitbox 2)', {owner: '/elsewhere'});
      return apple;
    };

    it('clears a twin pitbox created and takes again, and says so', async () => {
      const apple = leftTwin();
      const a = await session('alice', {apple});
      const r = (await a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true})) as {udid: string; instead: string; cleared: string};
      expect(r.udid).toBe('U2');
      expect(r.instead).toMatch(/took iPhone 17 \(pitbox 2\) instead/);
      expect(r.cleared).toBe('com.example.app taken off with their data and privacy grants; keychain reset; notification answers forgotten: com.example.app');
      expect(apple.clearedApps).toEqual(['U2']);
    });

    it("forgets the apps' notification answers while the twin is still shut down, so the next install asks again", async () => {
      const apple = leftTwin();
      const a = await session('alice', {apple});
      await a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true});
      expect(apple.forgotNotifications).toEqual(['U2 Shutdown']);
      // Not when the twin is not cleared.
      const b = await session('bob', {apple: leftTwin()});
      await b.methods.boot({avd: 'iPhone 17', twin: true});
      expect(apple.forgotNotifications).toEqual(['U2 Shutdown']);
    });

    it('gives back unbooted a twin whose notification answers cannot be forgotten, and fails the boot', async () => {
      const apple = leftTwin();
      apple.forgetFails.add('U2');
      const a = await session('alice', {apple});
      await expect(a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true})).rejects.toThrow(/iPhone 17 \(pitbox 2\) could not be cleared: forgetting the notification answer.*given back/);
      expect(apple.sims.find(s => s.udid === 'U2')?.state).toBe('Shutdown');
      expect(readLease('apple', 'U2')).toBeUndefined();
      expect(apple.clearedApps).toEqual([]);
    });

    it('leaves a twin taken again as it is unless asked', async () => {
      const apple = leftTwin();
      const a = await session('alice', {apple});
      expect(await a.methods.boot({avd: 'iPhone 17', twin: true})).not.toHaveProperty('cleared');
      expect(apple.clearedApps).toEqual([]);
    });

    it('takes devices.clearTwin from the config, and a boot that says clearTwin=false wins', async () => {
      const apple = leftTwin();
      const a = await session('alice', {apple}, {devices: {twin: 'always', clearTwin: true}});
      expect(await a.methods.boot({avd: 'iPhone 17'})).toMatchObject({udid: 'U2', cleared: expect.any(String)});
      await a.methods.release({});
      expect(await a.methods.boot({avd: 'iPhone 17', clearTwin: false})).not.toHaveProperty('cleared');
      expect(apple.clearedApps).toEqual(['U2']);
    });

    it('never clears the named device, a new twin, or a twin the session already holds', async () => {
      const apple = new FakeApple([{}]);
      const a = await session('alice', {apple});
      expect(await a.methods.boot({avd: 'iPhone 17', clearTwin: true})).toMatchObject({udid: 'U1'});
      await a.methods.release({});
      expect(await a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true})).toMatchObject({udid: 'NEW2'});
      expect(await a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true})).toMatchObject({udid: 'NEW2', already: true});
      expect(apple.clearedApps).toEqual([]);
    });

    it('takes no shut-down simulator pitbox did not create as a twin to clear: makes a new one', async () => {
      // U2: someone's own simulator of the same model, not pitbox's to clear.
      const apple = new FakeApple([{}, {name: 'My iPhone 17'}]);
      const a = await session('alice', {apple});
      expect(await a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true})).toMatchObject({udid: 'NEW3'});
      expect(apple.clearedApps).toEqual([]);
      expect(apple.sims.find(s => s.udid === 'U2')?.state).toBe('Shutdown');
    });

    it('shuts down and gives back a twin it cannot clear, and fails the boot', async () => {
      const apple = leftTwin();
      apple.clearFails.add('U2');
      const a = await session('alice', {apple});
      await expect(a.methods.boot({avd: 'iPhone 17', twin: true, clearTwin: true})).rejects.toThrow(/iPhone 17 \(pitbox 2\) could not be cleared: keychain reset failed.*shut down and given back/);
      expect(apple.sims.find(s => s.udid === 'U2')?.state).toBe('Shutdown');
      expect(readLease('apple', 'U2')).toBeUndefined();
      expect(isCreated('U2')).toBe(true);
    });
  });

  it('makes every boot a twin with devices.twin: always, and boots the simulator itself when a boot says twin=false', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple}, {devices: {twin: 'always'}});
    expect(await a.methods.boot({avd: 'iPhone 17'})).toMatchObject({udid: 'NEW2'});
    await a.methods.release({});
    expect(await a.methods.boot({avd: 'iPhone 17', twin: false})).toMatchObject({udid: 'U1', already: false});
  });

  it('boots a twin beside a simulator a shell lease of another session of the project holds, and never drives it', async () => {
    const apple = new FakeApple([{state: 'Booted'}]);
    const a = await session('alice', {apple});
    const {root} = (await a.methods.ping({})) as {root: string};
    acquire('apple', 'U1', {owner: `as:hold base@${root}`, label: 'hold base', root, session: 'hold base'}, {ttlMs: 600_000});
    const r = (await a.methods.boot({avd: 'iPhone 17'})) as {udid: string; instead: string};
    expect(r.udid).toBe('NEW2');
    expect(r.instead).toMatch(/^iPhone 17 is held by "hold base"/);
    await expect(a.methods.stopApp({device: 'U1'})).rejects.toThrow(/held by "hold base"/);
    expect(await a.methods.stopApp({})).toEqual({udid: 'NEW2'});
    expect(readLease('apple', 'U1')?.owner).toBe(`as:hold base@${root}`);
  });

  it('takes, looks and refuses by method', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    // Driving: refused with or without the device named.
    await expect(b.methods.stopApp({})).rejects.toThrow(/no device of this session is online:\niPhone 17 — held by "pitbox-alice-/);
    await expect(b.methods.stopApp({device: 'U1'})).rejects.toThrow(/^iPhone 17 is held by "pitbox-alice-.*pitbox does not touch another session's device/);
    await expect(b.methods.lease({device: 'U1'})).rejects.toThrow(/held by "pitbox-alice-/);
    await expect(b.methods.shutdown({device: 'U1'})).rejects.toThrow(/held by "pitbox-alice-/);
    expect(apple.stopped).toEqual([]);
    // Looking: allowed.
    expect(await b.methods.apps({})).toEqual({packages: ['com.example.app']});
    expect(await b.methods.screenshot({device: 'U1', file: 'x.png'})).toMatchObject({udid: 'U1'});
    // The holder drives as before.
    expect(await a.methods.stopApp({})).toEqual({udid: 'U1'});
    expect(apple.stopped).toEqual(['U1']);
  });

  it('takes a running simulator nobody leased only when it is named', async () => {
    const apple = new FakeApple([{state: 'Booted'}]);
    const b = await session('bob', {apple});
    await expect(b.methods.stopApp({})).rejects.toThrow(/running, unleased\nhint: .*device=U1/);
    expect(await b.methods.stopApp({device: 'U1'})).toEqual({udid: 'U1'});
    expect(readLease('apple', 'U1')?.root).toMatch(/pitbox-bob-/);
    // Taken, not booted here: given back, it stays up.
    expect(await b.methods.release({})).toEqual({released: 'iPhone 17'});
    expect(apple.sims[0]!.state).toBe('Booted');
  });

  it('forces only onto a named device, and says whose it was', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await expect(b.methods.shutdown({force: true})).rejects.toThrow(/force needs a named device/);
    await expect(b.methods.release({force: true})).rejects.toThrow(/force needs a named device/);
    const r = (await b.methods.shutdown({device: 'U1', force: true})) as {note: string};
    expect(r.note).toMatch(/^it was held by "pitbox-alice-/);
    expect(readLease('apple', 'U1')).toBeUndefined();
  });

  it('refuses to shut down a running device nobody leased unless forced', async () => {
    const apple = new FakeApple([{state: 'Booted'}]);
    const b = await session('bob', {apple});
    await expect(b.methods.shutdown({device: 'U1'})).rejects.toThrow(/not this session's: pitbox neither booted nor leased it here/);
    expect(apple.sims[0]!.state).toBe('Booted');
  });

  it('shuts down what it booted on an explicit stop, and leaves what it found', async () => {
    const apple = new FakeApple([{}, {name: 'iPad', deviceType: 'iPad', state: 'Booted'}]);
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await a.methods.lease({device: 'U2'});
    await a.stopAll({release: true});
    expect(apple.sims.map(s => s.state)).toEqual(['Shutdown', 'Booted']);
    expect(fs.readdirSync(leaseDir()).filter(f => f.endsWith('.json'))).toEqual([]);
  });

  it('keeps its leases and its devices running on any stop but an explicit one (a restart, a signal, a version swap)', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await a.stopAll();
    expect(apple.sims[0]!.state).toBe('Booted');
    expect(readLease('apple', 'U1')).toMatchObject({booted: true});
  });

  it('hands its devices to the next daemon of the project, which still shuts down only what pitbox booted', async () => {
    const apple = new FakeApple([{}, {name: 'iPad', deviceType: 'iPad', state: 'Booted'}]);
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await a.methods.lease({device: 'U2'});
    await a.stopAll();
    const next = await Engine.create(a.loaded.file, undefined, {android: null, apple: apple as never});
    expect(apple.sims.map(s => s.state)).toEqual(['Booted', 'Booted']);
    await next.stopAll({release: true});
    expect(apple.sims.map(s => s.state)).toEqual(['Shutdown', 'Booted']);
  });

  it('cleans only the simulators it recorded creating, never one named like them by hand', async () => {
    // A user's own simulator named like pitbox's, of another model so no session takes it as a twin.
    const apple = new FakeApple([{}, {name: 'iPhone 17 (pitbox 3)', deviceType: 'iPhone-16e'}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await b.methods.boot({avd: 'iPhone 17'});
    expect(isCreated('NEW3')).toBe(true);
    // bob's daemon goes away keeping its lease: a held simulator is not cleaned, even a created one.
    await b.stopAll();
    expect(await a.methods.cleanDevices({})).toEqual({deleted: [], others: 1});
    const b2 = await Engine.create(b.loaded.file, undefined, {android: null, apple: apple as never});
    expect(await b2.methods.cleanDevices({})).toEqual({deleted: []});
    await b.methods.release({});
    expect(isCreated('NEW3')).toBe(false);
    // One recorded but left behind (a daemon killed before it gave it back).
    apple.sims.push({...apple.sims[0]!, udid: 'LEFT', name: 'iPhone 17 (pitbox 4)', state: 'Shutdown'});
    recordCreated('LEFT', 'iPhone 17 (pitbox 4)', {owner: a.loaded.root});
    recordCreated('GONE', 'iPhone 17 (pitbox 5)', {owner: a.loaded.root});
    expect(await a.methods.cleanDevices({})).toEqual({deleted: ['iPhone 17 (pitbox 4)']});
    expect(apple.sims.map(s => s.name)).toEqual(['iPhone 17', 'iPhone 17 (pitbox 3)']);
    expect(isCreated('GONE')).toBe(false);
  });

  it("cleans only its own project's simulators, never a shut-down twin another project created and keeps", async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple}, {devices: {deleteCreated: false}});
    await a.methods.boot({avd: 'iPhone 17'});
    await b.methods.boot({avd: 'iPhone 17'});
    // bob keeps the twin he created for his next boot: given back, shut down, held by nobody.
    await b.methods.release({});
    expect(apple.sims.find(s => s.udid === 'NEW2')).toMatchObject({name: 'iPhone 17 (pitbox 2)', state: 'Shutdown'});
    expect(listCreated()).toMatchObject([{udid: 'NEW2', owner: b.loaded.root, keep: true}]);
    // One an older pitbox recorded without a project: whose it is is unknown, so only `all` takes it.
    apple.sims.push({...apple.sims[0]!, udid: 'OLD', name: 'iPhone 17 (pitbox 3)', state: 'Shutdown'});
    recordCreated('OLD', 'iPhone 17 (pitbox 3)');
    expect(await a.methods.cleanDevices({})).toEqual({deleted: [], others: 2});
    expect(apple.deleted).toEqual([]);
    expect(await a.methods.cleanDevices({all: true})).toEqual({deleted: ['iPhone 17 (pitbox 3)'], others: 1});
    // bob's own clean takes his.
    expect(await b.methods.cleanDevices({})).toEqual({deleted: ['iPhone 17 (pitbox 2)']});
    expect(listCreated()).toEqual([]);
  });

  it('records the boot it made, and on a stop leaves a simulator booted again since by hand running', async () => {
    const apple = new FakeApple([{}, {name: 'iPad', deviceType: 'iPad'}]);
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await a.methods.boot({avd: 'iPad'});
    expect(readLease('apple', 'U1')?.boot).toBe(apple.marks.get('U1'));
    // The daemon goes away keeping its leases; meanwhile U1 is shut down and booted again by hand.
    await a.stopAll();
    await apple.shutdown('U1');
    apple.bootElsewhere('U1');
    const next = await Engine.create(a.loaded.file, undefined, {android: null, apple: apple as never});
    await next.stopAll({release: true});
    expect(apple.sims.map(s => s.state)).toEqual(['Booted', 'Shutdown']);
    expect(fs.readdirSync(leaseDir()).filter(f => f.endsWith('.json'))).toEqual([]);
  });

  it('waits for the boot mark of a simulator whose launchd_sim shows a moment after the boot, and shuts it down on release', async () => {
    const apple = new FakeApple([{}]);
    const boot = apple.boot;
    apple.boot = async (sel: string) => {
      const r = await boot(sel);
      const mark = apple.marks.get(r.udid)!;
      apple.marks.delete(r.udid);
      setTimeout(() => apple.marks.set(r.udid, mark), 600);
      return r;
    };
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    expect(readLease('apple', 'U1')?.boot).toMatch(/^launchd_sim:/);
    expect(await a.methods.release({device: 'U1'})).not.toHaveProperty('note');
    expect(apple.sims[0]!.state).toBe('Shutdown');
  });

  it('leaves running, on a release, a simulator whose lease has no boot mark (an older pitbox) or that was booted again', async () => {
    const apple = new FakeApple([{}, {name: 'iPad', deviceType: 'iPad'}]);
    const a = await session('alice', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await a.methods.boot({avd: 'iPad'});
    const file = path.join(leaseDir(), 'apple-U1.json');
    const {boot: _, ...older} = readLease('apple', 'U1')!;
    fs.writeFileSync(file, JSON.stringify(older));
    expect(await a.methods.release({device: 'U1'})).toMatchObject({note: expect.stringMatching(/^left running: it no longer runs the boot pitbox made/)});
    apple.bootElsewhere('U2');
    expect(await a.methods.release({device: 'U2'})).toMatchObject({note: expect.stringMatching(/^left running/)});
    expect(apple.sims.map(s => s.state)).toEqual(['Booted', 'Booted']);
  });

  it('never shuts down a device another session holds when it stops', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    await b.stopAll({release: true});
    expect(apple.sims[0]!.state).toBe('Booted');
    expect(readLease('apple', 'U1')).toMatchObject({booted: true});
  });
});

describe('emulators', () => {
  it('network offline takes the stand forwards away from an emulator too, and online brings them back', async () => {
    const android = Object.assign(new FakeAndroid(), {
      reversed: [4100],
      removed: [] as string[],
      network: async (_s: string, profile: string) => `airplane mode ${profile === 'offline' ? 'on' : 'off'}`,
      shell: async () => '',
      dropped: [] as number[],
      dropConnections: async (_s: string, ports: number[]) => (android.dropped.push(...ports), android.root),
      root: true,
    });
    android.reverseList = async () => android.reversed;
    android.reverse = async (_s: string, ports: number[]) => ((android.reversed = ports), ports);
    (android as unknown as {adb: (args: string[]) => Promise<unknown>}).adb = async (args: string[]) => {
      android.removed.push(args.join(' '));
      android.reversed = [];
      return {code: 0, stdout: '', stderr: ''};
    };
    const a = await session('alice', {android}, {services: {stand: {start: 'true', health: 'tcp:4100', expose: 4100}}, android: {forward: 'reverse'}});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    const off = (await a.methods.network({profile: 'offline'})) as {applied: string};
    expect(off.applied).toMatch(/stand forwards 4100 removed/);
    // A socket open through the forward outlives it: closed on the device, or said to be still open.
    expect(android.dropped).toEqual([4100]);
    expect(off.applied).not.toMatch(/already open/);
    expect(android.removed).toEqual(['reverse --remove tcp:4100']);
    await a.methods.network({profile: 'online'});
    expect(android.reversed).toEqual([4100]);
    android.root = false;
    expect(((await a.methods.network({profile: 'offline'})) as {applied: string}).applied).toMatch(/already open through them stay \(no root/);
  });

  it('creates an AVD of its own beside a writable instance another session holds, deleted when given back', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    expect(await a.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({serial: 'emulator-5554', already: false});
    const r = (await b.methods.boot({avd: 'Test_Phone_Lease'})) as {serial: string; avd: string; instead: string};
    expect(r).toMatchObject({serial: 'emulator-5556', avd: 'Test_Phone_Lease_pitbox_2'});
    expect(android.bootOpts.map(o => o.newInstance)).toEqual([false, false]);
    expect(r.instead).toMatch(/^Test_Phone_Lease runs for "pitbox-alice-.*\); created Test_Phone_Lease_pitbox_2 instead/);
    expect(readLease('android', 'emulator-5556')).toMatchObject({created: true, name: 'Test_Phone_Lease_pitbox_2'});
    expect(await b.methods.stopApp({})).toEqual({serial: 'emulator-5556'});
    await expect(b.methods.stopApp({device: 'emulator-5554'})).rejects.toThrow(/held by "pitbox-alice-/);
    expect(await b.methods.release({})).toMatchObject({released: 'Test_Phone_Lease_pitbox_2', gone: true});
    expect(android.deletedAvds).toEqual(['Test_Phone_Lease_pitbox_2']);
    expect(android.devs.map(d => d.serial)).toEqual(['emulator-5554']);
  });

  it('makes a copy of an AVD from its warm template, from the snapshot when booted the same way, never the template itself', async () => {
    const android = new FakeAndroid();
    android.avdNames.push('Test_Phone_Lease_pitbox_template');
    recordAvdTemplate({name: 'Test_Phone_Lease_pitbox_template', like: 'Test_Phone_Lease', config: 'config-1', at: 1, ready: true, mode: bootMode({})});
    Engine.WARM_TEMPLATES = true;
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    const c = await session('carol', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    const r = (await b.methods.boot({avd: 'Test_Phone_Lease'})) as {avd: string; instead: string};
    expect(r.avd).toBe('Test_Phone_Lease_pitbox_2');
    expect(r.instead).toMatch(/cloned a warm template as Test_Phone_Lease_pitbox_2 instead$/);
    expect(android.clonedAvds).toEqual(['Test_Phone_Lease_pitbox_template -> Test_Phone_Lease_pitbox_2']);
    expect(android.bootOpts[1]).toMatchObject({snapshot: 'pitbox-warm'});
    expect(android.bootOpts[1]!.noSnapshot).toBeUndefined();
    // Booted another way (with audio): the snapshot would not load, so the clone boots cold.
    await c.methods.boot({avd: 'Test_Phone_Lease', audio: true});
    expect(android.clonedAvds).toHaveLength(2);
    expect(android.bootOpts[2]).toMatchObject({noSnapshot: true});
    expect(android.bootOpts[2]!.snapshot).toBeUndefined();
    expect(android.devs.map(d => d.avd)).not.toContain('Test_Phone_Lease_pitbox_template');
  });

  it('says when a copy booted cold instead of from the snapshot of the template, and makes the template again', async () => {
    const android = new FakeAndroid();
    // The guest has been up 3 s: it started from scratch, not from a snapshot saved a minute into its life.
    android.shell = async () => '3.10 5.20';
    android.avdNames.push('Test_Phone_Lease_pitbox_template');
    recordAvdTemplate({name: 'Test_Phone_Lease_pitbox_template', like: 'Test_Phone_Lease', config: 'config-1', at: 1, ready: true, mode: bootMode({})});
    Engine.WARM_TEMPLATES = true;
    Engine.avdTemplateRoom = () => true;
    Engine.avdTemplateQuiet = async () => undefined;
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({note: expect.stringMatching(/snapshot did not load .*booted cold; the template is made again/)});
    await vi.waitFor(() => expect(avdTemplateOf('Test_Phone_Lease')).toMatchObject({ready: true, at: expect.any(Number)}));
    expect(avdTemplateOf('Test_Phone_Lease')!.at).toBeGreaterThan(1);
    expect(android.snapshots).toHaveLength(1);
  });

  it('makes an empty copy when the template is older than the AVD it was made from', async () => {
    const android = new FakeAndroid();
    android.avdNames.push('Test_Phone_Lease_pitbox_template');
    android.configs.set('Test_Phone_Lease', 'config-2');
    recordAvdTemplate({name: 'Test_Phone_Lease_pitbox_template', like: 'Test_Phone_Lease', config: 'config-1', at: 1, ready: true, mode: bootMode({})});
    Engine.WARM_TEMPLATES = true;
    Engine.avdTemplateRoom = () => false;
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    const log: string[] = [];
    b.logTo(l => log.push(l));
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({instead: expect.stringMatching(/; created Test_Phone_Lease_pitbox_2 instead$/)});
    expect(android.clonedAvds).toEqual([]);
    // Not made in the background either, and the daemon log says why.
    await vi.waitFor(() => expect(log).toContainEqual(expect.stringMatching(/^avd template of Test_Phone_Lease: not made, no room/)));
  });

  it('makes the warm template in the background after the first empty copy: booted, quiet, its snapshot saved, shut down', async () => {
    const android = new FakeAndroid();
    Engine.WARM_TEMPLATES = true;
    Engine.avdTemplateRoom = () => true;
    let quiet: () => void = () => undefined;
    Engine.avdTemplateQuiet = () => new Promise<void>(r => (quiet = r));
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await b.methods.boot({avd: 'Test_Phone_Lease', headless: true});
    await vi.waitFor(() => expect(android.devs.map(d => d.avd)).toContain('Test_Phone_Lease_pitbox_template'));
    expect(avdTemplateOf('Test_Phone_Lease')).toMatchObject({pid: process.pid});
    expect(avdTemplateOf('Test_Phone_Lease')?.ready).toBeUndefined();
    // Held by the template maker: no session takes it while it is made.
    const serial = android.devs.find(d => d.avd === 'Test_Phone_Lease_pitbox_template')!.serial;
    expect(readLease('android', serial)?.owner).toMatch(/^template:/);
    expect(android.bootOpts.at(-1)).toMatchObject({headless: true, noSnapshot: true});
    quiet();
    await vi.waitFor(() => expect(avdTemplateOf('Test_Phone_Lease')).toMatchObject({ready: true, config: 'config-1', mode: bootMode({headless: true, gpu: headlessGpu()})}));
    expect(android.snapshots).toEqual([`${serial} pitbox-warm`]);
    expect(android.devs.map(d => d.avd)).not.toContain('Test_Phone_Lease_pitbox_template');
    expect(readLease('android', serial)).toBeUndefined();
  });

  it('boots with audio only when asked, and refuses to pass its own silent emulator off as one with audio', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    expect(android.bootOpts[0]!.audio).toBeUndefined();
    await expect(a.methods.boot({avd: 'Test_Phone_Lease', audio: true})).rejects.toThrow(/emulator-5554 \(Test_Phone_Lease\) runs without audio.*\nhint: give it back/);
    await a.methods.release({});
    expect(await a.methods.boot({avd: 'Test_Phone_Lease', audio: true})).toMatchObject({serial: 'emulator-5554', already: false});
    expect(android.bootOpts[1]).toMatchObject({audio: true});
    // Its own emulator with audio is answered as it is, asked with or without.
    expect(await a.methods.boot({avd: 'Test_Phone_Lease', audio: true})).toMatchObject({already: true});
    expect(await a.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({already: true});
    // The config's default.
    const b = await session('bob', {android}, {android: {audio: true}});
    await b.methods.boot({avd: 'Test_Phone_Lease'});
    expect(android.bootOpts[2]).toMatchObject({audio: true});
  });

  it('passes -no-audio unless audio is asked for, and reads it back from the command line', () => {
    expect(bootArgs('Pixel', {}, false)).toEqual(['-avd', 'Pixel', '-no-boot-anim', '-no-audio', '-no-snapshot']);
    expect(bootArgs('Pixel', {audio: true, headless: true}, true)).toEqual(['-avd', 'Pixel', '-no-boot-anim', '-read-only', '-no-snapshot', '-no-window']);
    expect(launchedWith('"/sdk/qemu" "-avd" "Pixel" "-no-audio" "-prop" "qemu.pitbox_launch=x"')).toEqual({audio: false});
    expect(launchedWith('"/sdk/qemu" "-avd" "Pixel" "-no-boot-anim"')).toEqual({audio: true});
    expect(launchedWith('')).toEqual({});
  });

  it('starts a second -read-only instance beside one that runs -read-only', async () => {
    const android = new FakeAndroid();
    const b = await session('bob', {android});
    android.devs.push({serial: 'emulator-5554', state: 'device', avd: 'Test_Phone_Lease', emulator: true, instance: 'pid:ro'});
    android.readOnlyIds.add('pid:ro');
    const r = (await b.methods.boot({avd: 'Test_Phone_Lease'})) as {serial: string; instead: string; note: string};
    expect(r.serial).toBe('emulator-5556');
    expect(r.instead).toMatch(/runs without a lease .*: left alone; started another instance/);
    expect(r.note).toMatch(/-read-only/);
    expect(android.avdNames).toEqual(['Test_Phone_Lease']);
  });

  it('boots a copy of a free AVD when asked for a twin, never the AVD itself, and answers that copy again', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const r = (await a.methods.boot({avd: 'Test_Phone_Lease', twin: true})) as {serial: string; avd: string; instead: string};
    expect(r).toMatchObject({serial: 'emulator-5554', avd: 'Test_Phone_Lease_pitbox_2'});
    expect(r.instead).toMatch(/^a twin of Test_Phone_Lease asked for .*; created Test_Phone_Lease_pitbox_2 instead/);
    expect(android.bootOpts.map(o => o.newInstance)).toEqual([false]);
    expect(android.devs.map(d => d.avd)).toEqual(['Test_Phone_Lease_pitbox_2']);
    expect(await a.methods.boot({avd: 'Test_Phone_Lease', twin: true})).toMatchObject({serial: 'emulator-5554', already: true, avd: 'Test_Phone_Lease_pitbox_2'});
    expect(await a.methods.release({})).toMatchObject({released: 'Test_Phone_Lease_pitbox_2', gone: true});
    expect(android.deletedAvds).toEqual(['Test_Phone_Lease_pitbox_2']);
  });

  it('boots a copy beside its own session\'s instance of the AVD when asked for a twin, and leaves that instance alone', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    expect(await a.methods.boot({avd: 'Test_Phone_Lease', twin: true})).toMatchObject({serial: 'emulator-5556', avd: 'Test_Phone_Lease_pitbox_2'});
    expect(android.devs.map(d => d.avd)).toEqual(['Test_Phone_Lease', 'Test_Phone_Lease_pitbox_2']);
  });

  it('boots a copy beside an emulator a shell lease of another session of the project holds, and installs nothing on it', async () => {
    const android = new FakeAndroid();
    android.devs.push({serial: 'emulator-5554', state: 'device', avd: 'Test_Phone_Lease', emulator: true, instance: 'pid:base'});
    const a = await session('alice', {android});
    const {root} = (await a.methods.ping({})) as {root: string};
    acquire('android', 'emulator-5554', {owner: `as:hold base@${root}`, label: 'hold base', root, session: 'hold base'}, {name: 'Test_Phone_Lease', instance: 'pid:base', ttlMs: 600_000});
    const r = (await a.methods.boot({avd: 'Test_Phone_Lease'})) as {serial: string; avd: string; instead: string};
    expect(r).toMatchObject({serial: 'emulator-5556', avd: 'Test_Phone_Lease_pitbox_2'});
    expect(r.instead).toMatch(/^Test_Phone_Lease runs for "hold base"/);
    await expect(a.methods.stopApp({device: 'emulator-5554'})).rejects.toThrow(/held by "hold base"/);
    expect(await a.methods.stopApp({})).toEqual({serial: 'emulator-5556'});
    expect(readLease('android', 'emulator-5554')?.owner).toBe(`as:hold base@${root}`);
  });

  it('does not let a lease follow a serial to the next emulator', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    // alice's emulator goes away without pitbox; bob's comes up on the same serial
    android.devs = [];
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({serial: 'emulator-5554', already: false});
    expect(readLease('android', 'emulator-5554')?.root).toMatch(/pitbox-bob-/);
    expect(await b.methods.stopApp({})).toEqual({serial: 'emulator-5554'});
    // alice, with no device named, does not take bob's emulator for her old one
    await expect(a.methods.stopApp({})).rejects.toThrow(/held by "pitbox-bob-/);
    await expect(a.methods.shutdown({})).rejects.toThrow(/held by "pitbox-bob-/);
    expect(android.stopped).toEqual(['emulator-5554']);
  });

  it('on a stop leaves running an emulator that took the serial of one it booted (an adopted lease)', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    expect(readLease('android', 'emulator-5554')).toMatchObject({instance: 'pid:1', boot: 'pid:1'});
    await a.stopAll();
    // alice's emulator dies; another one, nobody's, comes up on its serial.
    android.devs = [{serial: 'emulator-5554', state: 'device', avd: 'Other', emulator: true, instance: 'pid:77'}];
    const next = await Engine.create(a.loaded.file, undefined, {android: android as never, apple: null});
    await next.stopAll({release: true});
    expect(android.devs.map(d => d.serial)).toEqual(['emulator-5554']);
    expect(readLease('android', 'emulator-5554')).toBeUndefined();
  });

  it('shuts down on a stop the emulator it booted while it still runs', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await a.stopAll({release: true});
    expect(android.devs).toEqual([]);
  });

  it('lists who holds each device', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    android.devs.push({serial: 'emulator-5580', state: 'device', avd: 'Other', emulator: true, instance: 'pid:x'});
    const r = (await b.methods.devices({})) as {devices: {serial: string; holder?: string}[]};
    expect(r.devices.map(d => `${d.serial} ${d.holder}`)).toEqual([expect.stringMatching(/^emulator-5554 held by "pitbox-alice-/), 'emulator-5580 running, unleased']);
  });
});

describe('a boot under way', () => {
  /** Waits until the fake shows the boot started. */
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 5));
    expect(ok()).toBe(true);
  };

  it('is cancelled when the daemon stops, even on a stop that keeps the devices: its emulator killed, no lease left', async () => {
    const android = new FakeAndroid();
    android.slow.add('Test_Phone_Lease');
    const a = await session('alice', {android});
    const boot = a.methods.boot({avd: 'Test_Phone_Lease'});
    await until(() => android.devs.length === 1);
    await a.stopAll();
    await expect(boot).rejects.toThrow(/boot cancelled: the daemon is stopping/);
    expect(android.aborted).toEqual(['emulator-5554']);
    expect(android.devs).toEqual([]);
    expect(readLease('android', 'emulator-5554')).toBeUndefined();
  });

  it('deletes the copy of an AVD it was booting when the daemon stops, and leaves the other session\'s emulator', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    android.slow.add('Test_Phone_Lease_pitbox_2');
    const boot = b.methods.boot({avd: 'Test_Phone_Lease'});
    await until(() => android.devs.length === 2);
    await b.stopAll({release: true});
    await expect(boot).rejects.toThrow(/boot cancelled/);
    expect(android.aborted).toEqual(['emulator-5556']);
    expect(android.devs.map(d => d.serial)).toEqual(['emulator-5554']);
    expect(android.deletedAvds).toEqual(['Test_Phone_Lease_pitbox_2']);
    expect(listCreated()).toEqual([]);
    expect(readLease('android', 'emulator-5554')).toMatchObject({label: expect.stringMatching(/alice/)});
  });

  it('is cancelled when the client that asked for it goes away', async () => {
    const android = new FakeAndroid();
    android.slow.add('Test_Phone_Lease');
    const a = await session('alice', {android});
    const gone = new AbortController();
    const boot = a.call('boot', {avd: 'Test_Phone_Lease'}, undefined, gone.signal);
    await until(() => android.devs.length === 1);
    gone.abort(new Error('the client that asked for it went away'));
    await expect(boot).rejects.toThrow(/boot cancelled: the client that asked for it went away/);
    expect(android.aborted).toEqual(['emulator-5554']);
    expect(android.devs).toEqual([]);
    expect(readLease('android', 'emulator-5554')).toBeUndefined();
  });

  it('leaves a boot that finished as before: leased, kept on a stop that keeps the devices, whatever its client does after', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const gone = new AbortController();
    await a.call('boot', {avd: 'Test_Phone_Lease'}, undefined, gone.signal);
    gone.abort(new Error('the client that asked for it went away'));
    await a.stopAll();
    expect(android.aborted).toEqual([]);
    expect(android.devs.map(d => d.serial)).toEqual(['emulator-5554']);
    expect(readLease('android', 'emulator-5554')).toMatchObject({booted: true});
  });

  it('shuts a simulator down and gives it back when the daemon stops during its boot', async () => {
    const apple = new FakeApple([{}]);
    apple.slow.add('iPhone 17');
    const a = await session('alice', {apple});
    const boot = a.methods.boot({avd: 'iPhone 17'});
    await until(() => apple.sims[0]!.state === 'Booted');
    await a.stopAll();
    await expect(boot).rejects.toThrow(/boot cancelled: the daemon is stopping/);
    expect(apple.sims[0]!.state).toBe('Shutdown');
    expect(readLease('apple', 'U1')).toBeUndefined();
  });

  it('shuts down and deletes a simulator it created when the client goes away during its boot', async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple});
    const b = await session('bob', {apple});
    await a.methods.boot({avd: 'iPhone 17'});
    apple.slow.add('iPhone 17 (pitbox 2)');
    const gone = new AbortController();
    const boot = b.call('boot', {avd: 'iPhone 17'}, undefined, gone.signal);
    await until(() => apple.sims.length === 2 && apple.sims[1]!.state === 'Booted');
    gone.abort(new Error('the client that asked for it went away'));
    await expect(boot).rejects.toThrow(/boot cancelled: the client/);
    expect(apple.deleted).toEqual(['NEW2']);
    expect(apple.sims.map(x => `${x.udid} ${x.state}`)).toEqual(['U1 Booted']);
    expect(readLease('apple', 'NEW2')).toBeUndefined();
  });
});

describe('a stand that holds no device', () => {
  it('comes up and goes down without a device list, which on a cold Mac can take minutes', async () => {
    const apple = new FakeApple([{}]);
    const listed: string[] = [];
    // Lists that never answer, as simctl and devicectl while the simulator service starts.
    apple.simulators = () => (listed.push('simulators'), new Promise(() => undefined));
    apple.booted = () => (listed.push('booted'), new Promise(() => undefined));
    const [push, llm] = [await freePort(), await freePort()];
    const e = await session('erin', {apple}, {mocks: {push: {port: push}, llm: {port: llm}}});
    await e.methods.up({});
    expect(await e.methods.down({})).toMatchObject({services: []});
    expect(listed).toEqual([]);
  }, 10_000);
});

describe('a lease whose holder is gone', () => {
  /** A pid that runs nothing: far above any real one. */
  const DEAD_PID = 2 ** 22 - 3;
  /** Rewrites the holder process of a lease, as if the daemon that took it ended (or its pid went to another program). */
  const holderNow = (serial: string, patch: Partial<Lease>) => {
    const file = path.join(leaseDir(), `${leaseKey('android', serial)}.json`);
    fs.writeFileSync(file, JSON.stringify({...readLease('android', serial), ...patch}));
  };
  const held = async (s: Engine) => ((await s.methods.devices({})) as {devices: {serial: string; holder?: string}[]}).devices.find(d => d.serial === 'emulator-5554')?.holder;

  it('frees the device at once: shown free, leased, released and shut down by the next session without force', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    holderNow('emulator-5554', {pid: DEAD_PID});
    expect(await held(b)).toBe('running, unleased');
    // Given back by nobody: the lease stays for the reaper, which knows pitbox booted the device.
    expect(await b.methods.release({device: 'emulator-5554'})).toMatchObject({note: 'nobody held it'});
    const r = (await b.methods.shutdown({device: 'emulator-5554'})) as {note: string};
    expect(r.note).toMatch(/^pitbox booted it for "pitbox-alice-.*whose lease ended \(its holder \(pid \d+\) is gone\)/);
    expect(android.devs).toEqual([]);
    expect(readLease('android', 'emulator-5554')).toBeUndefined();
  });

  it('lets the next session take the device over and shut it down as its own', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    holderNow('emulator-5554', {pid: DEAD_PID});
    expect(await b.methods.lease({device: 'emulator-5554'})).toMatchObject({id: 'emulator-5554', label: expect.stringMatching(/^pitbox-bob-/)});
    expect(await held(b)).toBe('yours');
    expect(await b.methods.shutdown({})).toMatchObject({serial: 'emulator-5554'});
    expect(android.devs).toEqual([]);
  });

  // Windows gives no start time of a process (processStart): a lease there is judged by its pid alone.
  it.skipIf(process.platform === 'win32')('counts a pid now running another program as gone (its start time differs)', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    // This very process runs under the pid, but it started long after the one the lease was taken by.
    holderNow('emulator-5554', {pid: process.pid, pidStart: 1_000_000_000});
    expect(await held(b)).toBe('running, unleased');
    await b.methods.shutdown({device: 'emulator-5554'});
    expect(android.devs).toEqual([]);
  });

  it('still protects the device of a holder that runs', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    expect(await held(b)).toMatch(/^held by "pitbox-alice-/);
    await expect(b.methods.lease({device: 'emulator-5554'})).rejects.toThrow(/held by "pitbox-alice-/);
    await expect(b.methods.release({device: 'emulator-5554'})).rejects.toThrow(/pitbox does not touch another session's device/);
    await expect(b.methods.shutdown({device: 'emulator-5554'})).rejects.toThrow(/held by "pitbox-alice-/);
    expect(android.devs.map(d => d.serial)).toEqual(['emulator-5554']);
    expect(readLease('android', 'emulator-5554')?.root).toMatch(/pitbox-alice-/);
  });
});

describe('project tools on the session device', () => {
  const node = JSON.stringify(process.execPath.replace(/\\/g, '/'));
  const args = `${node} -e "console.log(JSON.stringify(process.argv.slice(1)))"`;
  const tools = {
    tools: {
      install: {run: `${args} {apple_device} {app}`, params: {app: 'app path'}},
      reset: {run: `${args} {android_device}`},
    },
  };
  const run = async (e: Awaited<ReturnType<typeof session>>, name: string, params: Record<string, string> = {}) =>
    ((await e.methods.tool({name, params})) as {output: string}).output;

  it("fills {apple_device} with this session's simulator, never another booted one", async () => {
    const apple = new FakeApple([{}]);
    const a = await session('alice', {apple}, tools);
    const b = await session('bob', {apple}, tools);
    await a.methods.boot({avd: 'iPhone 17'});
    // Another session's simulator is booted, this one holds none: the tool does not run.
    await expect(run(b, 'install', {app: 'x.app'})).rejects.toThrow(/tool install runs on \{apple_device\}, and this session holds no booted simulator\nhint: `device action=boot`/);
    await b.methods.boot({avd: 'iPhone 17'});
    expect(await run(b, 'install', {app: 'x.app'})).toBe('["NEW2","x.app"]');
    expect(await run(a, 'install', {app: 'x.app'})).toBe('["U1","x.app"]');
    // A caller cannot point it elsewhere.
    expect(await run(b, 'install', {app: 'x.app', apple_device: 'U1'})).toBe('["NEW2","x.app"]');
  }, 30_000);

  it('refuses a simulator that runs with no lease, and several of its own', async () => {
    const apple = new FakeApple([{state: 'Booted'}, {}, {}]);
    const b = await session('bob', {apple}, tools);
    await expect(run(b, 'install', {app: 'x.app'})).rejects.toThrow(/holds no booted simulator/);
    await b.methods.boot({avd: 'U2'});
    await b.methods.boot({avd: 'U3'});
    await expect(run(b, 'install', {app: 'x.app'})).rejects.toThrow(/holds several: iPhone 17 \(U2\), iPhone 17 \(U3\)/);
  }, 30_000);

  it("fills {android_device} with this session's emulator", async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android}, tools);
    const b = await session('bob', {android}, tools);
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await expect(run(b, 'reset')).rejects.toThrow(/tool reset runs on \{android_device\}, and this session holds no online Android device/);
    expect(await run(a, 'reset')).toBe('["emulator-5554"]');
  }, 30_000);
});

describe('a run on a session that holds several devices', () => {
  const node = JSON.stringify(process.execPath.replace(/\\/g, '/'));
  const tools = {tools: {where: {run: `${node} -e "console.log(process.argv[1])" {apple_device}`}}};

  /** A session holding an emulator and two simulators, its UI stood in for: each UI call records the device it got. */
  const holder = async () => {
    const apple = new FakeApple([{}, {}]);
    const android = new FakeAndroid();
    const e = await session('carol', {apple, android}, tools);
    await e.methods.boot({avd: 'Test_Phone_Lease'});
    await e.methods.boot({avd: 'U1'});
    await e.methods.boot({avd: 'U2'});
    const ui: string[] = [];
    const stand = new Proxy({}, {get: (_t, k) => (k === 'spent' || k === 'then' ? undefined : k === 'crashesSince' ? async () => [] : k === 'record' ? () => undefined : async () => ({changed: true, lines: [], ms: 1, file: 'shot.jpg'}))});
    e.ui = async (device?: string) => {
      ui.push(String(device));
      return stand as never;
    };
    return {e, apple, ui};
  };
  type Run = {ok: boolean; failed?: {line: number; error: string}};

  it('sends every step to the device the run names, by its udid, and never asks which one', async () => {
    const {e, apple, ui} = await holder();
    await e.methods.stateSave({name: 'seeded', device: 'U2'});
    const r = (await e.methods.run({device: 'U2', steps: ['state seeded', 'press id=go', 'wait id=home', 'tool where as udid', 'fill id=q "x"', 'state seeded'].join('\n')})) as Run & {notes: string[]};
    expect(r.failed?.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(apple.appState).toEqual(['save U2 pitbox-seeded', 'restore U2 pitbox-seeded', 'restore U2 pitbox-seeded']);
    expect(new Set(ui)).toEqual(new Set(['U2']));
    // The tool's {apple_device} is the run's simulator, not "several" of the session's.
    expect(r.notes.join('\n')).toContain('udid = "U2"');
  }, 30_000);

  it('resolves a device named by a name two simulators share once, and keeps to it for the whole run', async () => {
    const {e, ui} = await holder();
    const r = (await e.methods.run({device: 'iPhone 17', steps: 'press id=a\npress id=b\nwait id=c'})) as Run;
    expect(r.ok).toBe(true);
    expect(ui.length).toBeGreaterThan(0);
    // One udid for every step, never the name looked up again.
    expect(new Set(ui).size).toBe(1);
    expect(ui[0]).toMatch(/^U[12]$/);
  }, 30_000);

  it('moves the following steps to the device a `device` step names, by its serial', async () => {
    const {e, ui} = await holder();
    const r = (await e.methods.run({device: 'U1', steps: 'press id=a\ndevice Test_Phone_Lease\npress id=b'})) as Run;
    expect(r.ok).toBe(true);
    expect([...new Set(ui)]).toEqual(['U1', 'emulator-5554']);
  }, 30_000);

  it('sends a settings step\'s network=… to the network method, as the settings tool does', async () => {
    const {e} = await holder();
    const calls: string[] = [];
    e.methods.network = async (p: Record<string, unknown>) => (calls.push(`network ${String(p.profile)}`), {serial: 'x', applied: `network ${String(p.profile)}`});
    e.methods.settings = async (p: Record<string, unknown>) => (calls.push(`settings ${Object.keys(p).filter(k => k !== 'device').join(',')}`), {applied: ['dark on']});
    const r = (await e.methods.run({device: 'U1', steps: 'settings network=offline\nsettings network=online dark=true'})) as Run;
    expect(r.failed?.error).toBeUndefined();
    expect(calls).toEqual(['network offline', 'network online', 'settings dark']);
  }, 30_000);

  it('measures the screen anew after a change of its size or density, and not after any other setting', async () => {
    const android = Object.assign(new FakeAndroid(), {settings: async () => ['done']});
    const e = await session('dave', {android});
    await e.methods.boot({avd: 'Test_Phone_Lease'});
    let width = 720;
    const crashes = vi.spyOn(CrashWatcher.prototype, 'start').mockImplementation(() => undefined);
    const call = vi.spyOn(AndroidRunner.prototype, 'call').mockImplementation(async () => ({width, height: 1600}) as never);
    try {
      const ui = await e.ui('emulator-5554');
      expect((await ui.size()).width).toBe(720);
      width = 1080;
      await e.methods.settings({device: 'emulator-5554', dark: 'true'});
      expect((await ui.size()).width).toBe(720);
      await e.methods.settings({device: 'emulator-5554', size: 'reset'});
      expect((await ui.size()).width).toBe(1080);
      width = 1440;
      await e.methods.settings({device: 'emulator-5554', density: 'reset'});
      expect((await ui.size()).width).toBe(1440);
    } finally {
      call.mockRestore();
      crashes.mockRestore();
    }
  }, 30_000);

  it('keeps the "several devices" error for a run that names no device', async () => {
    const {e} = await holder();
    const r = (await e.methods.run({steps: 'press id=a'})) as Run;
    expect(r.ok).toBe(false);
    expect(r.failed?.error).toMatch(/you hold several devices/);
    // The run, not the step, lacks the device: the answer says how to name one.
    expect(r.failed?.error).toMatch(/this run names no device: `pitbox run <flow> --device <id>`/);
    await expect(e.methods.tool({name: 'where'})).rejects.toThrow(/holds several/);
  }, 30_000);

  it('restores a backend-only state in a run with no device at all', async () => {
    const e = await session('dave', {apple: new FakeApple([{}]), android: new FakeAndroid()});
    await e.methods.stateSave({name: 'empty'});
    const r = (await e.methods.run({steps: 'state empty'})) as Run;
    expect(r.failed?.error).toBeUndefined();
    expect(r.ok).toBe(true);
  }, 30_000);

  /** A session holding an emulator and two simulators, with flow files of its own and its UI stood in for. */
  const withFlows = async (files: Record<string, string>) => {
    const flows = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-flows-'));
    dirs.push(flows);
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(flows, `${name}.flow`), `${text}\n`);
    const apple = new FakeApple([{}, {}]);
    const e = await session('erin', {apple, android: new FakeAndroid()}, {flows, signIn: 'sign-in'});
    await e.methods.boot({avd: 'Test_Phone_Lease'});
    await e.methods.boot({avd: 'U1'});
    await e.methods.boot({avd: 'U2'});
    const ui: string[] = [];
    const stand = new Proxy({}, {get: (_t, k) => (k === 'spent' || k === 'then' ? undefined : k === 'crashesSince' ? async () => [] : k === 'record' ? () => undefined : async () => ({changed: true, lines: [], ms: 1, file: 'shot.jpg'}))});
    e.ui = async (device?: string) => {
      ui.push(String(device));
      return stand as never;
    };
    await e.methods.stateSave({name: 'seeded', device: 'U2'});
    return {e, apple, ui};
  };
  const nestedFlows = (childTail: string[] = []) => ({
    child: ['state seeded', 'press id=go', 'open!', 'run _helper', 'as viewer', 'wait id=home', ...childTail].join('\n'),
    _helper: ['open!', 'press id=again'].join('\n'),
    'sign-in': ['open!', 'fill id=user "${user}"'].join('\n'),
  });

  it('sends every step of a nested run, of the `_` sub-flow and the sign-in it runs, to the device the outer run names', async () => {
    const {e, apple, ui} = await withFlows(nestedFlows());
    const r = (await e.methods.run({device: 'U2', steps: ['press id=start', 'run child', 'press id=end'].join('\n')})) as Run;
    expect(r.failed?.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(new Set(ui)).toEqual(new Set(['U2']));
    expect(apple.opened).toEqual(['open! U2', 'open! U2', 'open! U2']);
    expect(apple.appState).toEqual(['save U2 pitbox-seeded', 'restore U2 pitbox-seeded']);
  }, 30_000);

  it('gives a nested run whose first device step comes before any of its parent the device the parent names', async () => {
    const {e, apple, ui} = await withFlows(nestedFlows());
    const r = (await e.methods.run({device: 'U2', steps: 'run child'})) as Run;
    expect(r.failed?.error).toBeUndefined();
    expect(new Set(ui)).toEqual(new Set(['U2']));
    expect(apple.opened.every(o => o.endsWith(' U2'))).toBe(true);
  }, 30_000);

  it('moves only the rest of the sub-flow to the device a `device` step in it names, and the parent goes on where it was', async () => {
    const {e, apple, ui} = await withFlows(nestedFlows(['device U1', 'open!', 'press id=moved']));
    const r = (await e.methods.run({device: 'U2', steps: ['press id=start', 'run child', 'press id=end', 'open!'].join('\n')})) as Run;
    expect(r.failed?.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(apple.opened).toEqual(['open! U2', 'open! U2', 'open! U2', 'open! U1', 'open! U2']);
    // press id=moved went to U1; the parent's press id=end and its look after the open! to U2.
    expect(ui.lastIndexOf('U1')).toBeLessThan(ui.length - 1);
    expect(ui.at(-1)).toBe('U2');
  }, 30_000);
});

describe("another stand's bundler", () => {
  const listen = (port: number, cwd: string) => {
    const child = spawn(process.execPath, ['-e', `require('http').createServer((q, s) => s.end('packager-status:running')).listen(${port}, '::', () => console.log('up'))`], {cwd, stdio: ['ignore', 'pipe', 'pipe']});
    let err = '';
    child.stderr.on('data', d => (err += d));
    // Fails at once when the stand-in cannot listen, instead of hanging the test until its timeout.
    return new Promise<typeof child>((resolve, reject) => {
      child.stdout.once('data', () => resolve(child));
      child.once('exit', code => reject(new Error(`the bundler stand-in on port ${port} exited (${code}): ${err.trim()}`)));
    });
  };
  // Waits for the exit too: Windows will not remove a folder a live process runs in.
  const stop = (child: ReturnType<typeof spawn>) => new Promise<void>(resolve => (child.exitCode !== null || child.signalCode !== null ? resolve() : (child.once('exit', () => resolve()), child.kill())));

  // Windows cannot name a port's listener, so there it is adopted as before.
  it.skipIf(process.platform === 'win32')('is not adopted: the dev server fails with its pid, and the proxy is not started', async () => {
    const [port, internalPort] = [await freePort(), await freePort()];
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-other-'));
    dirs.push(elsewhere);
    const theirs = await listen(internalPort, elsewhere);
    try {
      const e = await session('bob', {}, {devserver: {adapter: 'command', start: 'node -e "setInterval(() => {}, 1000)"', port, internalPort}});
      const r = (await e.methods.up({services: ['devserver']})) as {services: {name: string; status: string; detail?: string}[]};
      const dev = r.services.find(s => s.name === 'devserver');
      expect(dev?.status).toBe('failed');
      expect(dev?.detail).toMatch(new RegExp(`^port ${internalPort}, the bundler's, is taken by pid ${theirs.pid}`));
      expect(await new Promise(resolve => net.connect(port, '127.0.0.1').once('connect', () => resolve(true)).once('error', () => resolve(false)))).toBe(false);
    } finally {
      await stop(theirs);
    }
  }, 60_000);

  describe('with every listener of the port named', () => {
    const realListeners = bundlerProbe.listeners;
    afterEach(() => (bundlerProbe.listeners = realListeners));
    /** A repository with the project in `app/` and another folder of it beside. */
    const repo = () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-repo-'));
      dirs.push(dir);
      fs.mkdirSync(path.join(dir, '.git'));
      fs.mkdirSync(path.join(dir, 'app'));
      fs.mkdirSync(path.join(dir, 'tools'));
      return dir;
    };
    /** Brings the dev server up beside a bundler stand-in run in `cwd`; `owners`, when given, is who lsof names. */
    const up = async (root: string, cwd: string, owners?: {pid: number; cwd?: string}[]) => {
      const [port, internalPort] = [await freePort(), await freePort()];
      const file = path.join(root, 'app', 'pitbox.config.json');
      fs.writeFileSync(file, JSON.stringify({devserver: {adapter: 'command', start: 'node -e "setInterval(() => {}, 1000)"', port, internalPort}}));
      const e = await Engine.create(file, undefined, {android: null, apple: null});
      if (owners) bundlerProbe.listeners = async () => owners;
      const child = await listen(internalPort, cwd);
      try {
        const r = (await e.methods.up({services: ['devserver']})) as {services: {name: string; status: string; detail?: string}[]};
        const dev = r.services.find(s => s.name === 'devserver')!;
        if (dev.status === 'external') await e.methods.down({});
        return dev;
      } finally {
        await stop(child);
      }
    };

    it("adopts a bundler run anywhere in the project's repository, as services do", async () => {
      const root = repo();
      expect((await up(root, path.join(root, 'tools'))).status).toBe('external');
    }, 60_000);

    it("is foreign when any of several listeners is not the project's, and adopted where none can be named", async () => {
      const root = repo();
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-other-'));
      dirs.push(elsewhere);
      const dev = await up(root, path.join(root, 'app'), [{pid: 4242, cwd: path.join(root, 'app')}, {pid: 4343, cwd: elsewhere}]);
      expect(dev.status).toBe('failed');
      expect(dev.detail).toMatch(/is taken by pid 4343 in /);
      const other = repo();
      expect((await up(other, path.join(other, 'app'), [])).status).toBe('external');
    }, 60_000);
  });

  it("is adopted when it runs in the dev server's own folder", async () => {
    const [port, internalPort] = [await freePort(), await freePort()];
    const e = await session('alice', {}, {devserver: {adapter: 'command', start: 'node -e "setInterval(() => {}, 1000)"', port, internalPort}});
    const mine = await listen(internalPort, dirs.at(-1)!);
    try {
      const r = (await e.methods.up({services: ['devserver']})) as {services: {name: string; status: string}[]};
      expect(r.services.find(s => s.name === 'devserver')?.status).toBe('external');
      await e.methods.down({});
    } finally {
      await stop(mine);
    }
  }, 60_000);
});

describe('push gateway routing', () => {
  const center = (online: {android: string[]; apple: string[]}) =>
    new PushCenter({target: async () => Promise.reject(new Error('unused')), online: async () => online, ui: async () => Promise.reject(new Error('unused'))});

  it("routes only to this session's devices and skips a token bound to a device it no longer holds", async () => {
    const c = center({android: ['emulator-5556'], apple: []});
    c.tokens.set('tok', 'emulator-5554');
    expect(await c.route('fcm', 'tok')).toEqual({device: 'emulator-5556', note: 'the token is bound to emulator-5554, which this session does not hold now: routed by kind instead'});
    c.tokens.set('mine', 'emulator-5556');
    expect(await c.route('fcm', 'mine')).toEqual({device: 'emulator-5556'});
    expect(await center({android: [], apple: []}).route('apns')).toEqual({device: undefined});
  });
});

const freePort = () =>
  new Promise<number>(resolve => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });

describe('AVD copies', () => {
  const grace = Engine.COPY_GRACE_MS;
  const letGo = Engine.AVD_LET_GO_MS;
  const offlineWait = Engine.OWN_OFFLINE_WAIT_MS;
  afterEach(() => {
    Engine.COPY_GRACE_MS = grace;
    Engine.AVD_LET_GO_MS = letGo;
    Engine.OWN_OFFLINE_WAIT_MS = offlineWait;
  });

  it('answers its own copy while it is offline instead of making another', async () => {
    Engine.OWN_OFFLINE_WAIT_MS = 50;
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await b.methods.boot({avd: 'Test_Phone_Lease'});
    android.devs.find(d => d.serial === 'emulator-5556')!.state = 'offline';
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({serial: 'emulator-5556', already: true, avd: 'Test_Phone_Lease_pitbox_2', note: expect.stringMatching(/offline: still this session's/)});
    expect(android.avdNames).toEqual(['Test_Phone_Lease', 'Test_Phone_Lease_pitbox_2']);
  });

  it('never takes another emulator that took its copy\'s port, and does not wait for a copy that is gone', async () => {
    Engine.OWN_OFFLINE_WAIT_MS = 5000;
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await b.methods.boot({avd: 'Test_Phone_Lease'});
    // bob's copy died; an emulator of someone else came up on its port.
    android.devs = android.devs.filter(d => d.serial !== 'emulator-5556');
    android.avdNames.push('Other');
    android.devs.push({serial: 'emulator-5556', state: 'offline', avd: 'Other', emulator: true, instance: 'pid:other'});
    const t0 = Date.now();
    const r = (await b.methods.boot({avd: 'Test_Phone_Lease'})) as {serial: string; already: boolean};
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r).toMatchObject({serial: 'emulator-5558', already: false});
    expect(android.devs.find(d => d.serial === 'emulator-5556')?.instance).toBe('pid:other');
    expect(android.aborted).toEqual([]);
  });

  it('answers its own copy that only its discovery file shows while adb lists nothing', async () => {
    Engine.OWN_OFFLINE_WAIT_MS = 50;
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await b.methods.boot({avd: 'Test_Phone_Lease'});
    // adb restarting: an empty list for a moment; the emulators still run.
    android.starting = android.running();
    android.devs = [];
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({serial: 'emulator-5556', already: true, note: expect.stringMatching(/not listed by adb: still this session's/)});
    expect(android.avdNames).toEqual(['Test_Phone_Lease', 'Test_Phone_Lease_pitbox_2']);
  });

  it('counts an instance adb does not list yet (seen by its discovery file) as running', async () => {
    const android = new FakeAndroid();
    const b = await session('bob', {android});
    android.starting.push({serial: 'emulator-5554', avd: 'Test_Phone_Lease', instance: 'pid:s', readOnly: false});
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({avd: 'Test_Phone_Lease_pitbox_2'});
    expect(android.bootOpts[0]).toMatchObject({newInstance: false, noSnapshot: true});
  });

  it('answers the copy it holds on the next boot instead of making another', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await b.methods.boot({avd: 'Test_Phone_Lease'});
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({serial: 'emulator-5556', already: true, avd: 'Test_Phone_Lease_pitbox_2'});
    expect(android.avdNames).toEqual(['Test_Phone_Lease', 'Test_Phone_Lease_pitbox_2']);
    expect(await b.methods.stopApp({})).toEqual({serial: 'emulator-5556'});
  });

  it('boots a copy without snapshots and with more time, and kills and deletes one that does not come up', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    android.hang.add('Test_Phone_Lease_pitbox_2');
    await expect(b.methods.boot({avd: 'Test_Phone_Lease'})).rejects.toThrow(/did not finish booting/);
    expect(android.bootOpts[1]).toMatchObject({noSnapshot: true, timeoutMs: 600_000, newInstance: false});
    expect(android.aborted).toEqual(['emulator-5556']);
    expect(android.deletedAvds).toEqual(['Test_Phone_Lease_pitbox_2']);
    expect(listCreated()).toEqual([]);
    expect(readLease('android', 'emulator-5556')).toBeUndefined();
  });

  it('says when a copy outlives its release, and a later sweep deletes it', async () => {
    Engine.AVD_LET_GO_MS = 50;
    Engine.COPY_GRACE_MS = 0;
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    await a.methods.boot({avd: 'Test_Phone_Lease'});
    await b.methods.boot({avd: 'Test_Phone_Lease'});
    // Its emulator is slow to let go of the AVD.
    android.locks.set('Test_Phone_Lease_pitbox_2', 'pid:99');
    expect(await b.methods.release({})).toMatchObject({note: expect.stringMatching(/Test_Phone_Lease_pitbox_2 not deleted yet: its emulator still runs/)});
    expect(android.avdNames).toContain('Test_Phone_Lease_pitbox_2');
    android.locks.delete('Test_Phone_Lease_pitbox_2');
    expect(await a.methods.cleanDevices({})).toEqual({deleted: ['Test_Phone_Lease_pitbox_2']});
  });

  it('lets two sessions booting one AVD at once each end up with an emulator of its own', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    const b = await session('bob', {android});
    const [ra, rb] = (await Promise.all([a.methods.boot({avd: 'Test_Phone_Lease'}), b.methods.boot({avd: 'Test_Phone_Lease'})])) as {serial: string; avd: string}[];
    expect(new Set([ra!.serial, rb!.serial]).size).toBe(2);
    expect([ra!.avd, rb!.avd].sort()).toEqual(['Test_Phone_Lease', 'Test_Phone_Lease_pitbox_2']);
    expect(android.aborted).toEqual([]);
  });

  it('makes a copy beside a writable instance that is still starting or offline, never a -read-only instance', async () => {
    const android = new FakeAndroid();
    const b = await session('bob', {android});
    android.devs.push({serial: 'emulator-5554', state: 'offline', avd: 'Test_Phone_Lease', emulator: true, instance: 'pid:w'});
    expect(await b.methods.boot({avd: 'Test_Phone_Lease'})).toMatchObject({avd: 'Test_Phone_Lease_pitbox_2'});
    expect(android.bootOpts[0]).toMatchObject({newInstance: false, noSnapshot: true});
  });

  it('sweeps only copies older than the grace, never a folder made later under the same name', async () => {
    const android = new FakeAndroid();
    const a = await session('alice', {android});
    android.avdNames.push('Test_Phone_Lease_pitbox_2', 'Test_Phone_Lease_pitbox_3');
    recordCreated('android:Test_Phone_Lease_pitbox_2', 'Test_Phone_Lease_pitbox_2', {like: 'Test_Phone_Lease', stamp: 'stamp-Test_Phone_Lease_pitbox_2'});
    recordCreated('android:Test_Phone_Lease_pitbox_3', 'Test_Phone_Lease_pitbox_3', {like: 'Test_Phone_Lease', stamp: 'an older folder'});
    // Just made: maybe booting right now.
    expect(await a.methods.cleanDevices({})).toEqual({deleted: []});
    Engine.COPY_GRACE_MS = 0;
    expect(await a.methods.cleanDevices({})).toEqual({deleted: ['Test_Phone_Lease_pitbox_2']});
    expect(android.avdNames).toEqual(['Test_Phone_Lease', 'Test_Phone_Lease_pitbox_3']);
    expect(listCreated()).toEqual([]);
  });
});

describe('push gateway through the daemon', () => {
  it("delivers only to the session's own device, and never takes a device for POST /push", async () => {
    const android = new FakeAndroid();
    const pa = await freePort();
    const pb = await freePort();
    const a = await session('alice', {android}, {mocks: {push: {port: pa}}});
    const b = await session('bob', {android}, {mocks: {push: {port: pb}}});
    try {
      await a.methods.boot({avd: 'Test_Phone_Lease'});
      await a.methods.up({});
      await b.methods.up({});
      const fcm = (port: number) =>
        fetch(`http://127.0.0.1:${port}/v1/projects/p/messages:send`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({message: {token: 't1', notification: {title: 'hi'}}})});
      // bob holds nothing: alice's emulator is not his to deliver to.
      expect((await fcm(pb)).status).toBe(503);
      // alice holds it: routed to it (whatever the fake makes of the delivery).
      expect((await fcm(pa)).status).not.toBe(503);
      // An explicit device on POST /push neither drives nor takes another session's emulator.
      const r = await fetch(`http://127.0.0.1:${pb}/push`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({device: 'emulator-5554', title: 'hi'})});
      expect(r.status).toBe(400);
      expect(((await r.json()) as {verdict: string}).verdict).toMatch(/held by "pitbox-alice-/);
      expect(readLease('android', 'emulator-5554')?.root).toMatch(/pitbox-alice-/);
      // A running emulator nobody leased is not taken by POST /push either.
      android.devs.push({serial: 'emulator-5580', state: 'device', avd: 'Other', emulator: true, instance: 'pid:x'});
      const free = await fetch(`http://127.0.0.1:${pb}/push`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({device: 'emulator-5580', title: 'hi'})});
      expect(free.status).toBe(400);
      expect(readLease('android', 'emulator-5580')).toBeUndefined();
    } finally {
      await a.stopAll({release: true});
      await b.stopAll({release: true});
    }
  });
});

describe('android driver: emulator identity', () => {
  // A stand-in adb: `devices -l` prints the list file; `emu avd discoverypath` the path file; each emu call is counted.
  const fakeAdb = (alive: Set<number> = new Set()) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-adb-'));
    const running = path.join(dir, 'running');
    fs.mkdirSync(running);
    dirs.push(dir);
    const bin = path.join(dir, 'adb');
    fs.writeFileSync(
      bin,
      `#!/bin/sh
D=${JSON.stringify(dir)}
SERIAL=""
[ "$1" = "-s" ] && SERIAL="$2" && shift 2
case "$1 $2 $3" in
  "devices -l "*) echo "List of devices attached"; cat "$D/list";;
  "emu avd name") echo emu >> "$D/calls"; echo "Test_Phone_Lease"; echo OK;;
  "emu avd discoverypath") echo emu >> "$D/calls"; cat "$D/path"; echo; grep -q '^KO' "$D/path" || echo OK;;
  "emu kill "*) echo "$SERIAL" >> "$D/kills"; echo OK;;
esac
`,
      {mode: 0o755},
    );
    const set = (list: string, where = '') => {
      fs.writeFileSync(path.join(dir, 'list'), list);
      fs.writeFileSync(path.join(dir, 'path'), where);
    };
    const calls = () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).length : 0);
    /** A discovery file, as an emulator writes it when it starts. */
    const discover = (pid: number, port: number, avd: string, opts: {readOnly?: boolean; launch?: string} = {}) => {
      alive.add(pid);
      const extra = `${opts.readOnly ? ' "-read-only"' : ''}${opts.launch ? ` "-prop" "qemu.pitbox_launch=${opts.launch}"` : ''}`;
      fs.writeFileSync(path.join(running, `pid_${pid}.ini`), `avd.id=${avd}\nport.serial=${port}\nport.adb=${port + 1}\navd.name=${avd}\ncmdline="/sdk/qemu" "-avd" "${avd}"${extra}\n`);
    };
    const kills = () => (fs.existsSync(path.join(dir, 'kills')) ? fs.readFileSync(path.join(dir, 'kills'), 'utf8').split('\n').filter(Boolean) : []);
    /** Processes killed by pid: through the driver's stand-in, never a real kill. */
    const killed: number[] = [];
    /** Start times by pid (seconds since the epoch): a pid given to another process gets another one. */
    const starts = new Map<number, number>();
    const driver = new AndroidDriver(bin, {
      runningDirs: [running],
      alive: pid => alive.has(pid),
      kill: pid => {
        killed.push(pid);
        alive.delete(pid);
      },
      start: pid => starts.get(pid) ?? 1000,
      cacheMs: 0,
    });
    return {driver, set, calls, discover, kills, alive, killed, starts};
  };
  const line = (transport: number, state = 'device') => `emulator-5554          ${state} product:sdk model:sdk_phone device:emu transport_id:${transport}\n`;

  it.skipIf(process.platform === 'win32')('takes the instance from the emulator process, asks again on a new connection and after it went offline', async () => {
    const adb = fakeAdb();
    adb.set(line(1), '/Users/x/.android/avd/running/pid_4242.ini');
    expect((await adb.driver.devices())[0]).toMatchObject({serial: 'emulator-5554', avd: 'Test_Phone_Lease', instance: 'pid:4242'});
    await adb.driver.devices();
    expect(adb.calls()).toBe(2);
    // A quickboot snapshot brings back the same boot_id; the process is new, and so is adb's connection.
    adb.set(line(2), '/Users/x/.android/avd/running/pid_5151.ini');
    expect((await adb.driver.devices())[0]?.instance).toBe('pid:5151');
    expect(adb.calls()).toBe(4);
    // Offline: no answers kept, no instance claimed; back online on the same connection, asked again.
    adb.set(line(2, 'offline'), '/Users/x/.android/avd/running/pid_6060.ini');
    expect((await adb.driver.devices())[0]).toMatchObject({state: 'offline'});
    expect((await adb.driver.devices())[0]?.instance).toBeUndefined();
    adb.set(line(2), '/Users/x/.android/avd/running/pid_6060.ini');
    expect((await adb.driver.devices())[0]?.instance).toBe('pid:6060');
  });
  it.skipIf(process.platform === 'win32')('asks again for an instance the console did not give, and keeps one it did', async () => {
    const adb = fakeAdb();
    adb.set(line(7), 'KO: unknown command');
    expect((await adb.driver.devices())[0]).toMatchObject({avd: 'Test_Phone_Lease'});
    expect((await adb.driver.devices())[0]?.instance).toBeUndefined();
    // Not asked again at once (the console is slow to answer), but after a while.
    expect(adb.calls()).toBe(2);
    adb.set(line(7), '/Users/x/.android/avd/running/pid_7070.ini');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 16_000);
    try {
      expect((await adb.driver.devices())[0]?.instance).toBe('pid:7070');
      expect((await adb.driver.devices())[0]?.instance).toBe('pid:7070');
    } finally {
      clock.mockRestore();
    }
    // The name was kept: only the instance was asked again, once.
    expect(adb.calls()).toBe(3);
  });

  const launchOf = (over: Partial<Launch>): Launch => ({avd: 'Copy', t0: Date.now(), deadline: Date.now() + 3000, timeoutMs: 3000, readOnly: false, earlier: new Set(), earlierInstances: new Set(), id: 'L1', starts: new Map(), ...over});

  it.skipIf(process.platform === 'win32')('names the AVD and process of an offline emulator from its discovery file, without its console', async () => {
    const adb = fakeAdb();
    adb.set(line(3, 'offline'));
    adb.discover(4100, 5554, 'Phone');
    expect((await adb.driver.devices())[0]).toMatchObject({serial: 'emulator-5554', state: 'offline', avd: 'Phone', instance: 'pid:4100'});
    expect(adb.calls()).toBe(0);
    adb.discover(4200, 5556, 'Phone', {readOnly: true});
    expect(adb.driver.readOnly('pid:4200')).toBe(true);
    expect(adb.driver.readOnly('pid:4100')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('lets other boots go as soon as the launched emulator writes its discovery file, before adb lists it', async () => {
    const adb = fakeAdb();
    adb.set('');
    adb.discover(4100, 5554, 'Phone');
    // The launcher runs (this test process stands in for it); its emulator is not up yet. Another tool starts an
    // instance of the AVD meanwhile: not taken for this launch's, which is known by its marker.
    const l = launchOf({avd: 'Phone', pid: process.pid, earlierInstances: new Set(['pid:4100'])});
    setTimeout(() => adb.discover(4250, 5558, 'Phone'), 100);
    setTimeout(() => adb.discover(4300, 5556, 'Phone', {launch: 'L1'}), 300);
    const t0 = Date.now();
    await adb.driver.untilListed(l, 5000);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(l.instance).toBe('pid:4300');
  });

  it.skipIf(process.platform === 'win32')('gives up on a launch that never shows, instead of letting it come up unaccounted for', async () => {
    const adb = fakeAdb();
    adb.set('');
    const l = launchOf({avd: 'Phone', pid: process.pid});
    await expect(adb.driver.untilListed(l, 1200)).rejects.toThrow(/did not show in 1s/);
  });

  it.skipIf(process.platform === 'win32')('never kills a pid that now belongs to another process', async () => {
    const adb = fakeAdb();
    adb.set('');
    adb.discover(5100, 5556, 'Copy', {launch: 'L1'});
    const l = launchOf({avd: 'Copy', starts: new Map([[5100, 1000]])});
    // The emulator died and the system gave its pid to a newer process.
    adb.starts.set(5100, 9000);
    await adb.driver.abort(l);
    expect(adb.killed).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('never takes the next emulator on a serial its launch gave up for its own, and never kills it', async () => {
    const adb = fakeAdb();
    // The launch's copy came up as emulator-5556 and died; another session's emulator took the port.
    adb.set('emulator-5556          device product:sdk model:sdk_phone device:emu transport_id:9\n');
    adb.discover(5200, 5556, 'Other');
    const l = launchOf({avd: 'Copy', serial: 'emulator-5556', instance: 'pid:5100', deadline: Date.now() + 2500});
    await expect(adb.driver.untilBooted(l)).rejects.toThrow(/exited/);
    await adb.driver.abort(l);
    expect(adb.kills()).toEqual([]);
    expect(adb.killed).toEqual([]);
    expect(adb.alive.has(5200)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('kills its own launch by its serial while adb shows it as its own', async () => {
    const adb = fakeAdb();
    adb.set('emulator-5556          offline transport_id:9\n');
    adb.discover(5100, 5556, 'Copy');
    const l = launchOf({avd: 'Copy', serial: 'emulator-5556', instance: 'pid:5100'});
    await adb.driver.abort(l);
    expect(adb.kills()).toEqual(['emulator-5556']);
    expect(adb.killed).toEqual([5100]);
  });
});

describe('android driver: working directory', () => {
  // The first adb call starts the adb server, which outlives it: started in the project, it would hold the project's
  // folder, which Windows then refuses to remove or rename.
  it.skipIf(process.platform === 'win32')("runs adb outside the daemon's folder, so the server it starts never holds the project", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-adbcwd-'));
    dirs.push(dir);
    const bin = path.join(dir, 'adb');
    fs.writeFileSync(bin, '#!/bin/sh\npwd -P\n', {mode: 0o755});
    const driver = new AndroidDriver(bin);
    expect((await driver.adb(['devices'])).stdout.trim()).toBe(fs.realpathSync(os.tmpdir()));
    const child = driver.spawnAdb(['logcat'], 'emulator-5554', {stdio: ['ignore', 'pipe', 'ignore']});
    let out = '';
    child.stdout!.on('data', d => (out += d));
    await new Promise(r => child.on('close', r));
    expect(out.trim()).toBe(fs.realpathSync(os.tmpdir()));
  });
});

describe('android driver: adb shell', () => {
  it('fails a shell command cut off by its time limit, though it printed part of an answer', async () => {
    const d = Object.assign(new AndroidDriver(process.execPath), {
      adb: async () => ({code: null, signal: 'SIGKILL', stdout: 'package:com.example.one\n', stderr: '', timedOut: true, ms: 5000}),
    });
    await expect(d.shell('emulator-5554', 'pm list packages', 5000)).rejects.toThrow(/no full answer in 5s/);
  });
});

describe('android driver: reduce motion', () => {
  const driver = () => {
    const asked: string[] = [];
    const d = Object.assign(new AndroidDriver(process.execPath), {shell: async (_s: string, cmd: string) => (asked.push(cmd), '')});
    return {d, asked};
  };
  const scales = (v: number) => `settings put global window_animation_scale ${v}; settings put global transition_animation_scale ${v}; settings put global animator_duration_scale ${v}`;

  it('is the three animation scales at 0, and back at 1', async () => {
    const {d, asked} = driver();
    expect(await d.settings('emulator-5554', {reduceMotion: true})).toEqual(['reduce motion on (animations off)']);
    expect(await d.settings('emulator-5554', {reduceMotion: false})).toEqual(['reduce motion off (animations on)']);
    expect(asked).toEqual([scales(0), scales(1)]);
  });

  it('takes animations that agree with it, and refuses ones that contradict it before changing anything', async () => {
    const {d, asked} = driver();
    expect(await d.settings('emulator-5554', {reduceMotion: true, animations: false})).toEqual(['reduce motion on (animations off)']);
    await expect(d.settings('emulator-5554', {reduceMotion: true, animations: true, dark: true})).rejects.toThrow(/contradict/);
    expect(asked).toEqual([scales(0)]);
  });

  it('says in the info whether an app reads reduced motion: the transition scale at 0', async () => {
    const info = async (transition: string) => {
      const d = Object.assign(new AndroidDriver(process.execPath), {
        shell: async () => ['sdk_gphone64_arm64', '16', '36', 'arm64-v8a', 'Physical size: 1080x2400', 'Physical density: 420', '/dev/block/dm-5 6000000 1000000 5000000 17% /data', `transition ${transition}`].join('\n'),
      });
      return (await d.info('emulator-5554')).reduceMotion;
    };
    expect(await info('0')).toBe('on');
    expect(await info('0.0')).toBe('on');
    expect(await info('1.0')).toBe('off');
    expect(await info('null')).toBe('off');
  });
});

describe('android driver: screenshots', () => {
  it('asks which screen is lit once on a phone of one screen, and on every shot of a foldable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-shot-'));
    const screen = (id: string, state: string) => `  DisplayDeviceInfo{"Built-in Screen": uniqueId="local:${id}", 1080 x 2400, state ${state}, x}\n`;
    const shot = (dump: string) => {
      const asked: string[] = [];
      const d = Object.assign(new AndroidDriver(process.execPath), {
        shell: async (_s: string, cmd: string) => (asked.push(cmd), dump),
        adb: async (args: string[]) => (asked.push(args.join(' ')), {code: 0, stdout: '', stderr: '', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), ms: 1}),
      });
      return {d, asked};
    };
    const phone = shot(screen('1', 'ON'));
    for (let i = 0; i < 3; i++) await phone.d.screenshot('emulator-5554', path.join(dir, 'a.png'));
    expect(phone.asked.filter(c => c === 'dumpsys display')).toHaveLength(1);
    const fold = shot(screen('1', 'OFF') + screen('2', 'ON'));
    for (let i = 0; i < 2; i++) await fold.d.screenshot('emulator-5556', path.join(dir, 'b.png'));
    expect(fold.asked.filter(c => c === 'dumpsys display')).toHaveLength(2);
    expect(fold.asked.at(-1)).toBe('exec-out screencap -d 2 -p');
    fs.rmSync(dir, {recursive: true, force: true});
  });
});

describe('android driver: install', () => {
  it('leaves the very APK already installed alone, and installs any other', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-apk-'));
    const apk = path.join(dir, 'app.apk');
    fs.writeFileSync(apk, 'build one');
    const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
    const device = (installed: string, splits = false) => {
      const installs: string[] = [];
      const d = Object.assign(new AndroidDriver(process.execPath), {
        shell: async (_s: string, cmd: string) =>
          cmd.startsWith('pm path') ? `package:/data/app/~~x==/com.example.app-1/base.apk\n${splits ? 'package:/data/app/~~x==/com.example.app-1/split_config.arm64_v8a.apk\n' : ''}` : `${sha(installed)}  /data/app/~~x==/com.example.app-1/base.apk\n`,
        adb: async (args: string[]) => (installs.push(args.join(' ')), {code: 0, stdout: 'Success\n', stderr: '', ms: 1}),
      });
      return {d, installs};
    };
    const same = device('build one');
    expect(await same.d.install('emulator-5554', apk, {pkg: 'com.example.app'})).toMatchObject({same: true});
    expect(same.installs).toEqual([]);
    const other = device('build zero');
    expect((await other.d.install('emulator-5554', apk, {pkg: 'com.example.app'})).same).toBeUndefined();
    expect(other.installs).toHaveLength(1);
    // Installed in parts: the base alone is not the whole app.
    const split = device('build one', true);
    await split.d.install('emulator-5554', apk, {pkg: 'com.example.app'});
    expect(split.installs).toHaveLength(1);
    fs.rmSync(dir, {recursive: true, force: true});
  });
});

describe('android driver: connect link', () => {
  const driverWith = (answer: (cmd: string) => string) => {
    const cmds: string[] = [];
    const d = Object.assign(new AndroidDriver(process.execPath), {
      shell: async (_serial: string, cmd: string) => {
        cmds.push(cmd);
        return answer(cmd);
      },
    });
    return {d, cmds};
  };

  it('opens the connect link through the adb-only alias, which connects without asking the person', async () => {
    const {d, cmds} = driverWith(c => (c.startsWith('am start') ? 'Status: ok\nTotalTime: 120\n' : ''));
    const r = await d.open('emulator-5554', 'pitbox.com.example.app://connect?devserver=localhost:8081', {pkg: 'com.example.app'});
    expect(cmds.filter(c => c.startsWith('am start'))).toEqual(["am start -W -n com.example.app/dev.pitbox.connect.PitboxConnectFromAdb -a android.intent.action.VIEW -d 'pitbox.com.example.app://connect?devserver=localhost:8081'"]);
    expect(r).toEqual({totalMs: 120, component: 'com.example.app/dev.pitbox.connect.PitboxConnectFromAdb'});
  });

  it('opens it the public way in an app whose connect library has no alias yet', async () => {
    const {d, cmds} = driverWith(c => (c.includes('PitboxConnectFromAdb') ? 'Error type 3\nError: Activity class {com.example.app/dev.pitbox.connect.PitboxConnectFromAdb} does not exist.\n' : c.startsWith('am start') ? 'TotalTime: 90\n' : ''));
    await d.open('emulator-5554', 'pitbox.com.example.app://connect?devserver=localhost:8081', {pkg: 'com.example.app'});
    expect(cmds.filter(c => c.startsWith('am start')).at(-1)).toBe("am start -W -a android.intent.action.VIEW -d 'pitbox.com.example.app://connect?devserver=localhost:8081' com.example.app");
  });
});

describe('android AVD files', () => {
  const previous = {...process.env};
  let home = '';
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-avdhome-'));
    dirs.push(home);
    for (const k of ['ANDROID_AVD_HOME', 'ANDROID_EMULATOR_HOME', 'ANDROID_USER_HOME', 'ANDROID_PREFS_ROOT', 'ANDROID_SDK_HOME']) delete process.env[k];
  });
  afterEach(() => {
    process.env = {...previous};
    vi.restoreAllMocks();
  });

  it('finds the AVD home the way the emulator does', () => {
    process.env.ANDROID_SDK_HOME = path.join(home, 'sdkhome');
    expect(avdHome()).toBe(path.join(home, 'sdkhome', '.android', 'avd'));
    process.env.ANDROID_USER_HOME = path.join(home, 'user');
    expect(avdHome()).toBe(path.join(home, 'user', 'avd'));
    process.env.ANDROID_EMULATOR_HOME = path.join(home, 'emu');
    expect(avdHome()).toBe(path.join(home, 'emu', 'avd'));
    process.env.ANDROID_AVD_HOME = path.join(home, 'avds');
    expect(avdHome()).toBe(path.join(home, 'avds'));
  });

  it("finds avdmanager's AVDs in XDG_CONFIG_HOME when the home has none (GitHub's Linux runners)", () => {
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(home, 'me'));
    process.env.XDG_CONFIG_HOME = path.join(home, 'config');
    expect(avdHome()).toBe(path.join(home, 'me', '.android', 'avd'));
    fs.mkdirSync(path.join(home, 'config', '.android', 'avd'), {recursive: true});
    expect(avdHome()).toBe(path.join(home, 'config', '.android', 'avd'));
    fs.mkdirSync(path.join(home, 'me', '.android', 'avd'), {recursive: true});
    expect(avdHome()).toBe(path.join(home, 'me', '.android', 'avd'));
  });

  it.skipIf(process.platform === 'win32')('starts the emulator with the AVD home it found, which the emulator does not look for in XDG_CONFIG_HOME', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(home, 'me'));
    const avds = path.join(home, 'config', '.android', 'avd');
    fs.mkdirSync(path.join(avds, 'Phone.avd'), {recursive: true});
    fs.writeFileSync(path.join(avds, 'Phone.ini'), `path=${path.join(avds, 'Phone.avd')}\n`);
    process.env.XDG_CONFIG_HOME = path.join(home, 'config');
    process.env.ANDROID_HOME = path.join(home, 'sdk');
    const told = path.join(home, 'told');
    fs.mkdirSync(path.join(home, 'sdk', 'emulator'), {recursive: true});
    fs.writeFileSync(path.join(home, 'sdk', 'emulator', 'emulator'), `#!/bin/sh\nprintf '%s' "$ANDROID_AVD_HOME" > '${told}.part' && mv '${told}.part' '${told}'\n`, {mode: 0o755});
    await new AndroidDriver('adb', {runningDirs: []}).launch('Phone', {}, []);
    await vi.waitFor(() => expect(fs.readFileSync(told, 'utf8')).toBe(avds), 5000);
  });

  it("draws a headless emulator on the computer's GPU, but on the CPU on Linux in CI or without a render node", () => {
    expect(headlessGpu('darwin', true)).toBe('host');
    expect(headlessGpu('linux', false, () => ['card0', 'renderD128'])).toBe('host');
    expect(headlessGpu('linux', true, () => ['card0', 'renderD128'])).toBe('swiftshader_indirect');
    expect(headlessGpu('linux', false, () => [])).toBe('swiftshader_indirect');
    expect(headlessGpu('linux', false, () => {
      throw new Error('ENOENT');
    })).toBe('swiftshader_indirect');
  });

  it('reads an AVD lock as a file holding the pid (macOS, Linux) or a folder with a pid file (Windows)', () => {
    const avds = path.join(home, 'avds');
    fs.mkdirSync(path.join(avds, 'Phone.avd'), {recursive: true});
    process.env.ANDROID_AVD_HOME = avds;
    fs.writeFileSync(path.join(avds, 'Phone.ini'), `path=${path.join(avds, 'Phone.avd')}\n`);
    const lock = path.join(avds, 'Phone.avd', 'hardware-qemu.ini.lock');
    expect(lockPid('Phone')).toBeUndefined();
    fs.writeFileSync(lock, '33417 ');
    expect(lockPid('Phone')).toBe(33417);
    fs.rmSync(lock);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'pid'), '4242');
    expect(lockPid('Phone')).toBe(4242);
    // This test's own process holds no emulator: the lock does not count.
    fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
    expect(avdLocked('Phone')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('kills a process by pid', async () => {
    const child = spawn('sleep', ['30'], {stdio: 'ignore'});
    const gone = new Promise(r => child.on('exit', r));
    killTree(child.pid!);
    await gone;
    expect(child.signalCode).toBe('SIGTERM');
  });

  it('tells a path inside a folder by whole parts, and without case on Windows', () => {
    expect(insideFolder('/a/Phone.avd/sdcard.img', '/a/Phone.avd', false)).toBe(true);
    expect(insideFolder('/a/Phone.avd', '/a/Phone.avd', false)).toBe(true);
    expect(insideFolder('/a/Phone.avd2/sdcard.img', '/a/Phone.avd', false)).toBe(false);
    expect(insideFolder('/a/phone.avd/sdcard.img', '/a/Phone.avd', false)).toBe(false);
    expect(insideFolder('system-images/x/', '/a/Phone.avd', false)).toBe(false);
    expect(insideFolder('C:\\Users\\me\\.android\\avd\\phone.AVD\\sdcard.img', 'C:\\Users\\Me\\.android\\avd\\Phone.avd', true)).toBe(true);
    expect(insideFolder('C:\\Users\\me\\.android\\avd\\Phone.avd2\\x', 'C:\\Users\\me\\.android\\avd\\Phone.avd', true)).toBe(false);
  });

  it('copies an AVD from where its pointer says, never pointing back into it, and deletes only the copy', () => {
    const avds = path.join(home, 'avds');
    const elsewhere = path.join(home, 'disk2', 'Phone.avd');
    fs.mkdirSync(avds, {recursive: true});
    fs.mkdirSync(elsewhere, {recursive: true});
    process.env.ANDROID_AVD_HOME = avds;
    fs.writeFileSync(path.join(avds, 'Phone.ini'), `avd.ini.encoding=UTF-8\npath=${elsewhere}\npath.rel=avd/Phone.avd\ntarget=android-36\n`);
    fs.writeFileSync(
      path.join(elsewhere, 'config.ini'),
      `AvdId=Phone\navd.ini.displayname=Phone\nimage.sysdir.1=system-images/android-36/google_apis/arm64-v8a/\nsdcard.path=${path.join(elsewhere, 'sdcard.img')}\nhw.lcd.density=420\n`,
    );
    // A folder left without its pointer still takes the name.
    fs.mkdirSync(path.join(avds, 'Phone_pitbox_2.avd'));
    expect(avdTaken('Phone_pitbox_2')).toBe(true);
    createAvdLike('Phone', 'Phone_pitbox_3');
    const config = fs.readFileSync(path.join(avds, 'Phone_pitbox_3.avd', 'config.ini'), 'utf8');
    expect(config).toContain('AvdId=Phone_pitbox_3');
    expect(config).toContain('image.sysdir.1=system-images/android-36/');
    expect(config).toContain('hw.lcd.density=420');
    expect(config).not.toContain(elsewhere);
    expect(fs.readFileSync(path.join(avds, 'Phone_pitbox_3.ini'), 'utf8')).toContain(`path=${path.join(avds, 'Phone_pitbox_3.avd')}`);
    expect(avdDir('Phone')).toBe(elsewhere);
    expect(avdStamp('Phone_pitbox_3')).toMatch(/^\d+:\d+$/);
    expect(() => createAvdLike('Phone', 'Phone_pitbox_3')).toThrow(/exists already/);
    deleteAvd('Phone_pitbox_3');
    expect(fs.readdirSync(avds).sort()).toEqual(['Phone.ini', 'Phone_pitbox_2.avd']);
    expect(fs.existsSync(path.join(elsewhere, 'config.ini'))).toBe(true);
  });

  it('clones a template with its data and snapshot under the new name, leaving its locks behind', () => {
    const avds = path.join(home, 'avds-clone');
    fs.mkdirSync(path.join(avds, 'Phone_pitbox_template.avd', 'snapshots', 'pitbox-warm'), {recursive: true});
    process.env.ANDROID_AVD_HOME = avds;
    const tpl = path.join(avds, 'Phone_pitbox_template.avd');
    fs.writeFileSync(path.join(avds, 'Phone_pitbox_template.ini'), `avd.ini.encoding=UTF-8\npath=${tpl}\npath.rel=avd/Phone_pitbox_template.avd\n`);
    fs.writeFileSync(path.join(tpl, 'config.ini'), `AvdId=Phone_pitbox_template\navd.ini.displayname=Phone_pitbox_template\nhw.lcd.density=420\n`);
    fs.writeFileSync(path.join(tpl, 'userdata-qemu.img.qcow2'), 'data');
    fs.writeFileSync(path.join(tpl, 'snapshots', 'pitbox-warm', 'ram.bin'), 'ram');
    const hw = (avd: string) => `hw.cpu.ncore = 4\navd.name = ${avd}\navd.id = ${avd}\ndisk.dataPartition.path = ${path.join(avds, '..', path.basename(avds), `${avd}.avd`, 'userdata-qemu.img')}\n`;
    fs.writeFileSync(path.join(tpl, 'snapshots', 'pitbox-warm', 'hardware.ini'), hw('Phone_pitbox_template'));
    fs.writeFileSync(path.join(tpl, 'multiinstance.lock'), '123');
    cloneAvd('Phone_pitbox_template', 'Phone_pitbox_2');
    const dir = path.join(avds, 'Phone_pitbox_2.avd');
    expect(fs.readFileSync(path.join(dir, 'config.ini'), 'utf8')).toBe('AvdId=Phone_pitbox_2\navd.ini.displayname=Phone_pitbox_2\nhw.lcd.density=420\n');
    expect(fs.readFileSync(path.join(dir, 'snapshots', 'pitbox-warm', 'ram.bin'), 'utf8')).toBe('ram');
    // The snapshot names the copy: the emulator loads it only on the hardware it was saved on, names and paths included.
    expect(fs.readFileSync(path.join(dir, 'snapshots', 'pitbox-warm', 'hardware.ini'), 'utf8')).toBe(hw('Phone_pitbox_2'));
    expect(fs.readFileSync(path.join(tpl, 'snapshots', 'pitbox-warm', 'hardware.ini'), 'utf8')).toBe(hw('Phone_pitbox_template'));
    expect(fs.readFileSync(path.join(dir, 'userdata-qemu.img.qcow2'), 'utf8')).toBe('data');
    expect(fs.existsSync(path.join(dir, 'multiinstance.lock'))).toBe(false);
    expect(fs.readFileSync(path.join(avds, 'Phone_pitbox_2.ini'), 'utf8')).toContain(`path=${dir}`);
    // The same make-up under another name: the same key.
    expect(avdConfigKey('Phone_pitbox_2')).toBe(avdConfigKey('Phone_pitbox_template'));
    expect(() => cloneAvd('Phone_pitbox_template', 'Phone_pitbox_2')).toThrow(/exists already/);
  });

  it('boots a copy of a template from its snapshot without saving one, any other boot cold', () => {
    expect(bootArgs('Phone_pitbox_2', {snapshot: 'pitbox-warm'}, false)).toEqual(['-avd', 'Phone_pitbox_2', '-no-boot-anim', '-no-audio', '-snapshot', 'pitbox-warm', '-no-snapshot-save']);
    expect(bootArgs('Phone', {}, false)).toContain('-no-snapshot');
  });
});

