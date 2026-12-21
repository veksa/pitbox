// The host side of the Android runner against a fake device: several daemons reaching one device at once install
// and start the runner once between them, and a runner that is already there (this version or a newer one) is used
// as it is. Installing or force-stopping the runner on a real device kills it mid-call for whoever uses it.

import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {afterEach, describe, expect, it} from 'vitest';
import type {AndroidDriver} from './drivers/android/driver.ts';
import {AndroidDriver as Driver, installFailure, securityHint, wirelessSerial} from './drivers/android/driver.ts';
import {AndroidError} from './drivers/android/error.ts';
import {AndroidRunner, RUNNER_VERSION, retriedRead} from './drivers/android/runner.ts';

type Device = {
  version?: number;
  updated: number;
  running: boolean;
  out: string;
  installs: number;
  launches: number;
  kills: number;
  /** The runner's answer to a command; ok when not given. */
  answer?: (cmd: string) => {ok: boolean; error?: string};
};

/** A device whose runner listens on a local port while `running`; installing or stopping it drops its connections. */
const fakeDevice = async (init: Partial<Device> = {}) => {
  const dev: Device = {updated: 0, running: false, out: '', installs: 0, launches: 0, kills: 0, ...init};
  const sockets = new Set<net.Socket>();
  const server = net.createServer(s => {
    // The runner side drops connections it gave up on: a reset seen here is that, not a failure.
    s.on('error', () => undefined);
    if (!dev.running) return void s.destroy();
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    let buf = '';
    s.on('data', d => {
      buf += d.toString();
      let k: number;
      while ((k = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, k)) as {id: number; cmd: string};
        buf = buf.slice(k + 1);
        const reply = dev.answer?.(req.cmd) ?? {ok: true};
        // A runner answers after a moment: long enough for another daemon to act in between.
        setTimeout(() => s.writable && s.write(`${JSON.stringify({id: req.id, ...reply})}\n`), 30);
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  const kill = () => {
    if (dev.running) dev.kills++;
    dev.running = false;
    for (const s of sockets) s.destroy();
  };
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
  const driver = {
    forward: Driver.prototype.forward,
    unforward: Driver.prototype.unforward,
    async adb(args: string[]) {
      await pause(20);
      // The runner serves only adb, on its abstract socket: a forward to a TCP port on the device reaches nothing.
      if (args[0] === 'forward' && args[1] !== '--remove' && args[2] !== 'localabstract:pitbox-runner') throw new Error(`forward to ${args[2]}`);
      if (args[0] === 'forward') return {code: 0, stdout: args[1] === '--remove' ? '' : `${port}\n`, stderr: ''};
      if (args[0] === 'install') {
        await pause(150);
        kill();
        dev.installs++;
        dev.version = RUNNER_VERSION;
        dev.updated++;
        return {code: 0, stdout: 'Success\n', stderr: ''};
      }
      if (args[0] === 'uninstall') {
        kill();
        dev.version = undefined;
        return {code: 0, stdout: 'Success\n', stderr: ''};
      }
      throw new Error(`unexpected adb ${args.join(' ')}`);
    },
    async shell(_serial: string, cmd: string) {
      await pause(20);
      if (cmd.startsWith('dumpsys package')) return dev.version === undefined ? '' : `    versionCode=${dev.version} minSdk=24\n    lastUpdateTime=2026-01-01 00:00:${String(dev.updated).padStart(2, '0')}\n`;
      if (cmd.startsWith('am force-stop')) {
        kill();
        return '';
      }
      if (cmd.startsWith('getprop')) return '36\n';
      if (cmd.startsWith('cat ')) return dev.out;
      if (cmd.includes('am instrument')) {
        dev.launches++;
        dev.out = '';
        setTimeout(() => {
          dev.running = true;
          dev.out = 'INSTRUMENTATION_STATUS: pitbox=ready @pitbox-runner\n';
        }, 200);
        return '';
      }
      throw new Error(`unexpected shell ${cmd}`);
    },
  } as unknown as AndroidDriver;
  return {dev, driver, close: () => new Promise<void>(r => (kill(), server.close(() => r())))};
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

describe('the android runner on a device several daemons use', () => {
  it('is installed and started once when several daemons reach a fresh device at once, and none is cut off', async () => {
    const {dev, driver, close} = await fakeDevice();
    closers.push(close);
    const runners = Array.from({length: 3}, () => new AndroidRunner(driver, 'emulator-5554'));
    try {
      await Promise.all(runners.map(r => r.call('info')));
      // Every daemon's runner is still connected after all of them started: nobody's install or start killed another's.
      await Promise.all(runners.map(r => r.call('info')));
      expect({installs: dev.installs, launches: dev.launches, kills: dev.kills}).toEqual({installs: 1, launches: 1, kills: 0});
    } finally {
      for (const r of runners) await r.stop();
    }
  }, 30_000);

  it('uses a newer runner as it is: two versions of pitbox do not replace each other in turn', async () => {
    const {dev, driver, close} = await fakeDevice({version: RUNNER_VERSION + 1, running: true});
    closers.push(close);
    const r = new AndroidRunner(driver, 'emulator-5554');
    try {
      await r.call('info');
      expect({installs: dev.installs, launches: dev.launches, kills: dev.kills}).toEqual({installs: 0, launches: 0, kills: 0});
    } finally {
      await r.stop();
    }
  }, 30_000);

  it('replaces an older runner once', async () => {
    const {dev, driver, close} = await fakeDevice({version: RUNNER_VERSION - 1, running: true});
    closers.push(close);
    const runners = [new AndroidRunner(driver, 'emulator-5554'), new AndroidRunner(driver, 'emulator-5554')];
    try {
      await Promise.all(runners.map(r => r.call('info')));
      expect({installs: dev.installs, launches: dev.launches, version: dev.version}).toEqual({installs: 1, launches: 1, version: RUNNER_VERSION});
    } finally {
      for (const r of runners) await r.stop();
    }
  }, 30_000);
});

describe('the android runner while windows are in transition', () => {
  const npe = {ok: false, error: "NullPointerException: Attempt to invoke interface method 'int java.util.List.size()' on a null object reference"};

  it('restarts a runner whose tree went dead once for all the reads that saw it', async () => {
    const {dev, driver, close} = await fakeDevice({version: RUNNER_VERSION, running: true});
    closers.push(close);
    // The first runner reads no windows (its UiAutomation died); the one started after it reads the screen.
    dev.answer = () => (dev.launches === 0 ? ({ok: true, windows: []} as never) : ({ok: true, windows: [{type: 'app'}]} as never));
    const r = new AndroidRunner(driver, 'emulator-5554');
    try {
      const all = await Promise.all([r.call('tree'), r.call('tree'), r.call('tree')]);
      expect(all.every(t => (t.windows as unknown[]).length === 1)).toBe(true);
      expect(dev.launches).toBe(1);
    } finally {
      await r.stop();
    }
  }, 30_000);

  it('asks a read the framework failed on a null list once more instead of failing the command', async () => {
    const asked: string[] = [];
    const {driver, close} = await fakeDevice({
      version: RUNNER_VERSION,
      running: true,
      answer: cmd => (asked.push(cmd), cmd === 'tree' && asked.filter(c => c === 'tree').length === 1 ? npe : {ok: true}),
    });
    closers.push(close);
    const r = new AndroidRunner(driver, 'emulator-5554');
    try {
      await expect(r.call('tree')).resolves.toMatchObject({ok: true});
      expect(asked.filter(c => c === 'tree')).toHaveLength(2);
    } finally {
      await r.stop();
    }
  }, 30_000);

  it('answers the second failure, and never repeats a command that acts on the device', async () => {
    const asked: string[] = [];
    const {driver, close} = await fakeDevice({version: RUNNER_VERSION, running: true, answer: cmd => (asked.push(cmd), cmd === 'info' ? {ok: true} : npe)});
    closers.push(close);
    const r = new AndroidRunner(driver, 'emulator-5554');
    try {
      await expect(r.call('tree')).rejects.toThrow(/NullPointerException/);
      await expect(r.call('text', {text: 'a'})).rejects.toThrow(/NullPointerException/);
      expect(asked.filter(c => c !== 'info')).toEqual(['tree', 'tree', 'text']);
      expect(retriedRead('tree', new AndroidError('runner: IllegalArgumentException: no node'))).toBe(false);
    } finally {
      await r.stop();
    }
  }, 30_000);
});

describe('a phone that keeps adb from tapping and granting', () => {
  it('names the switch for a refusal, and the reason of a failed install', () => {
    const stack = 'Performing Streamed Install\nadb: failed to install app.apk: \nException occurred while executing \'install\':\njava.lang.SecurityException: You need the android.permission.INSTALL_GRANT_RUNTIME_PERMISSIONS permission to use the PackageManager.INSTALL_GRANT_ALL_REQUESTED_PERMISSIONS flag\n\tat com.android.server.pm.PackageInstallerService.createSessionInternal(PackageInstallerService.java:900)';
    expect(installFailure(stack)).toBe('SecurityException: You need the android.permission.INSTALL_GRANT_RUNTIME_PERMISSIONS permission to use the PackageManager.INSTALL_GRANT_ALL_REQUESTED_PERMISSIONS flag');
    expect(installFailure('adb: failed to install app.apk: Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]')).toBe('INSTALL_FAILED_USER_RESTRICTED: Install canceled by user');
    expect(securityHint(stack)).toMatch(/USB debugging \(Security settings\)/);
    expect(securityHint('SecurityException: Injecting input events requires the caller (or the source of the instrumentation, if any) to have the INJECT_EVENTS permission.')).toMatch(/Security settings/);
    expect(securityHint('Failure [INSUFFICIENT_STORAGE]')).toBeUndefined();
  });
});

describe('wireless adb', () => {
  it('tells a phone adb reaches over Wi-Fi from one on USB or an emulator', () => {
    expect(wirelessSerial('192.168.1.20:5555')).toBe(true);
    expect(wirelessSerial('adb-0123456789-AbCdEf._adb-tls-connect._tcp')).toBe(true);
    expect(wirelessSerial('0123abcd')).toBe(false);
    expect(wirelessSerial('emulator-5554')).toBe(false);
  });
});

describe("Google Play Protect's question at install", () => {
  const focus = (protect: boolean) =>
    protect ? '  mCurrentFocus=Window{1a2b u0 com.android.vending/com.google.android.finsky.protectdialogs.activity.PlayProtectDialogsActivity}\n' : '  mCurrentFocus=Window{1a2b u0 com.example.app/com.example.app.MainActivity}\n';
  const driver = (protect: () => boolean, installMs: number) => {
    const d = new Driver('/usr/bin/false', {playProtect: {pollMs: 20, waitMs: 150}});
    d.adb = async (args: string[]) => {
      if (args[0] === 'install') {
        await new Promise(r => setTimeout(r, installMs));
        return {code: 0, stdout: 'Performing Streamed Install\nSuccess\n', stderr: ''};
      }
      return {code: 0, stdout: focus(protect()), stderr: ''};
    };
    return d;
  };
  const apk = fileURLToPath(new URL('../package.json', import.meta.url));

  it('says the install waits on it once it has stayed up, instead of hanging silently', async () => {
    const err = await driver(() => true, 5000).install('0123abcd', apk).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AndroidError);
    expect(String((err as AndroidError).message)).toMatch(/waits on Google Play Protect/);
    expect((err as AndroidError).hint).toMatch(/Verify apps over USB/);
  });

  it('lets an install through when the question was answered in time, or never came', async () => {
    let up = true;
    setTimeout(() => (up = false), 60);
    expect(await driver(() => up, 300).install('0123abcd', apk)).toMatchObject({replaced: false});
    expect(await driver(() => false, 300).install('0123abcd', apk)).toMatchObject({replaced: false});
  });
});
