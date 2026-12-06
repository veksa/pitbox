// Two pitbox versions on one project: a daemon in use is never stopped for a version swap, so one session's
// restart cannot take another session's run (and its devices) away, and two versions cannot replace each other in
// a loop.

import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {Activity, busyReason, compareVersions, IDLE_MS, UNVERSIONED} from './daemon/activity.ts';
import {connect, keepReason} from './daemon/client.ts';
import {DAEMON_ACTIVITY, DAEMON_STOP, daemonFile, VERSION} from './daemon/info.ts';
import {leaseDir, processStart} from './lease/lease.ts';
import {daemonVersions} from './doctor/rules.ts';
import type {DoctorContext} from './doctor/types.ts';
import {isAlive, startHidden} from './util/proc.ts';

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  // On Windows a daemon runs under a small wrapper (svcwrap) that writes the exit status into the project folder once
  // the daemon is gone; a test that stops a daemon waits for that status, and the removal is retried for the moment
  // the wrapper takes to exit after it.
  for (const d of dirs.splice(0)) fs.rmSync(d, {recursive: true, force: true, maxRetries: 20, retryDelay: 250});
  fs.rmSync(leaseDir(), {recursive: true, force: true});
});

const project = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-version-'));
  dirs.push(dir);
  const config = path.join(dir, 'pitbox.config.json');
  fs.writeFileSync(config, '{}');
  return config;
};

const exists = async (file: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!fs.existsSync(file) && Date.now() < end) await new Promise(r => setTimeout(r, 100));
  return fs.existsSync(file);
};

const gone = async (pid: number, ms = 15_000) => {
  const end = Date.now() + ms;
  while (isAlive(pid) && Date.now() < end) await new Promise(r => setTimeout(r, 100));
  return !isAlive(pid);
};

describe('activity', () => {
  it('counts calls in flight and the last call, but not pings', () => {
    const a = new Activity('1.0.0');
    a.begin('ping', '1.0.0', 0);
    expect(a.busy(0)).toBeUndefined();
    const done = a.begin('run', '1.0.0', 1000);
    expect(a.busy(IDLE_MS * 10)).toBe('1 call running');
    done(2000);
    expect(a.busy(2000 + IDLE_MS - 1)).toMatch(/^last call \d+ s ago$/);
    expect(a.busy(2000 + IDLE_MS)).toBeUndefined();
  });

  it('remembers the version of each recent client; one that sends none is an older pitbox', () => {
    const a = new Activity('1.0.0');
    a.begin('status', '1.0.0', 0)(0);
    a.begin('status', '0.9.0', 0)(0);
    a.begin('status', undefined, 0)(0);
    expect(a.strangers(1000).map(c => c.version)).toEqual(['0.9.0', UNVERSIONED]);
    expect(a.strangers(IDLE_MS + 1)).toEqual([]);
  });

  it('a daemon that reports nothing is not busy by its report', () => {
    expect(busyReason({inFlight: 0})).toBeUndefined();
  });

  it('orders versions', () => {
    expect(compareVersions('0.1.6', '0.1.10')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  });
});

describe('a daemon in use', () => {
  it('refuses a stop from a client of another version, and stops on an explicit one', async () => {
    const c = await connect({config: project()});
    try {
      await c.call('no-such-method').catch(() => undefined);
      expect(await c.call(DAEMON_ACTIVITY)).toMatchObject({inFlight: 0, clients: [{version: c.info.version}]});
      // What an older pitbox sends when it finds a daemon of another version: a stop with no params.
      await expect(c.call(DAEMON_STOP, {})).rejects.toThrow(/is in use \(last call \d+ s ago\): it is not replaced by another version/);
      await expect(c.call(DAEMON_STOP, {keepLeases: true})).rejects.toThrow(/is in use/);
      expect(isAlive(c.info.pid)).toBe(true);
    } finally {
      await c.call(DAEMON_STOP, {by: 'user'}).catch(() => undefined);
    }
    expect(await gone(c.info.pid)).toBe(true);
  }, 60_000);

  it('starts one daemon when several clients find none at once', async () => {
    const config = project();
    const clients = await Promise.all(Array.from({length: 4}, () => connect({config})));
    // Every daemon that started says so in the project's daemon log, also one no client ended up using.
    const log = path.join(path.dirname(config), '.pitbox', 'daemon.log');
    const started = () => [...fs.readFileSync(log, 'utf8').matchAll(/^pitbox daemon (\d+) on /gm)].map(m => Number(m[1]));
    await new Promise(r => setTimeout(r, 1500));
    const pids = started();
    try {
      expect(new Set(clients.map(c => c.info.pid)).size).toBe(1);
      expect(pids).toEqual([clients[0]!.info.pid]);
    } finally {
      await clients[0]!.call(DAEMON_STOP, {by: 'user'}).catch(() => undefined);
      for (const pid of pids) if (pid !== clients[0]!.info.pid) process.kill(pid);
      for (const pid of pids) await gone(pid);
    }
  }, 60_000);

  it('lets an idle one go', async () => {
    const config = project();
    const c = await connect({config});
    await c.call(DAEMON_STOP, {});
    expect(await gone(c.info.pid)).toBe(true);
    // Windows: the wrapper is done with the folder once it has written the daemon's exit status.
    if (process.platform === 'win32') expect(await exists(path.join(path.dirname(config), '.pitbox', 'daemon.log.exit'))).toBe(true);
  }, 60_000);
});

/**
 * A daemon of another version, as a real process: it answers ping, reports `activity` (or, like a daemon from
 * before that report, does not know the method), and on a stop either refuses or exits. Every request it gets is
 * appended to `requests.log`.
 */
const fakeDaemon = async (opts: {version: string; activity?: object; refuseStop?: boolean}) => {
  const config = project();
  const dir = path.dirname(config);
  const stateDir = path.join(dir, '.pitbox');
  fs.mkdirSync(stateDir);
  const script = path.join(dir, 'daemon.cjs');
  const log = path.join(dir, 'requests.log');
  fs.writeFileSync(
    script,
    `const fs = require('fs');
const s = require('http').createServer((q, r) => { let b = ''; q.on('data', c => (b += c)); q.on('end', () => {
  const m = JSON.parse(b || '{}').method; fs.appendFileSync(${JSON.stringify(log)}, m + '\\n');
  if (m === ${JSON.stringify(DAEMON_ACTIVITY)}) return r.end(JSON.stringify(${JSON.stringify(opts.activity)} ? {ok: true, result: ${JSON.stringify(opts.activity ?? null)}} : {ok: false, error: 'unknown method: ' + m}));
  if (m === ${JSON.stringify(DAEMON_STOP)} && ${!!opts.refuseStop}) return r.end(JSON.stringify({ok: false, error: 'in use'}));
  r.end(JSON.stringify({ok: true, result: 'pong'}));
  if (m === ${JSON.stringify(DAEMON_STOP)}) setTimeout(() => process.exit(0), 50); }); });
s.listen(0, '127.0.0.1', () => { const f = ${JSON.stringify(daemonFile(stateDir))}; fs.writeFileSync(f + '.tmp', JSON.stringify({pid: process.pid, port: s.address().port, token: 't', config: '', root: ${JSON.stringify(dir)}, startedAt: Date.now(), version: ${JSON.stringify(opts.version)}})); fs.renameSync(f + '.tmp', f); });`,
  );
  const child = spawn(process.execPath, [script], {stdio: 'ignore'});
  children.push(child);
  while (!fs.existsSync(daemonFile(stateDir))) await new Promise(r => setTimeout(r, 50));
  const requests = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  return {config, dir, pid: child.pid!, requests};
};

describe('a daemon of another version', () => {
  const older = '0.0.1';

  it('is kept, and never sent a stop, when it is newer than this client', async () => {
    const d = await fakeDaemon({version: '999.0.0', activity: {version: '999.0.0', inFlight: 0, clients: []}});
    const c = await connect({config: d.config});
    expect(c.info.pid).toBe(d.pid);
    expect(c.note).toMatch(/runs version 999\.0\.0, this is .*, and it is not older than this one: using it as it is/);
    expect(d.requests()).not.toContain(DAEMON_STOP);
  }, 30_000);

  it('is kept while another session uses it, and the agent hears why', async () => {
    const d = await fakeDaemon({version: older, activity: {version: older, inFlight: 1, idleMs: 2000, clients: []}});
    const c = await connect({config: d.config});
    expect(c.info.pid).toBe(d.pid);
    expect(c.note).toMatch(/another session uses it \(1 call running\)/);
    expect(c.note).toMatch(/pitbox daemon restart/);
    expect(d.requests()).not.toContain(DAEMON_STOP);
    expect(isAlive(d.pid)).toBe(true);
  }, 30_000);

  it('is kept when it says nothing of its clients but holds a device', async () => {
    const d = await fakeDaemon({version: older});
    fs.mkdirSync(leaseDir(), {recursive: true});
    const now = Date.now();
    fs.writeFileSync(
      path.join(leaseDir(), 'apple-SIM1.json'),
      JSON.stringify({owner: `daemon:${d.dir}`, label: 'MyApp', pid: d.pid, pidStart: processStart(d.pid), root: d.dir, platform: 'apple', device: 'SIM1', since: now, heartbeat: now, ttlMs: 600_000, booted: true}),
    );
    const c = await connect({config: d.config});
    expect(c.info.pid).toBe(d.pid);
    expect(c.note).toMatch(/it holds 1 device and does not say whether a session is at work/);
    expect(d.requests()).not.toContain(DAEMON_STOP);
  }, 30_000);

  it('is kept when it refuses the stop (a session started meanwhile)', async () => {
    const d = await fakeDaemon({version: older, activity: {version: older, inFlight: 0, idleMs: IDLE_MS + 1, clients: []}, refuseStop: true});
    const c = await connect({config: d.config});
    expect(c.info.pid).toBe(d.pid);
    expect(c.note).toMatch(/another session started using it/);
    expect(d.requests()).toContain(DAEMON_STOP);
    expect(isAlive(d.pid)).toBe(true);
  }, 30_000);

  it('is replaced when it is older and idle', async () => {
    const d = await fakeDaemon({version: older, activity: {version: older, inFlight: 0, idleMs: IDLE_MS + 1, clients: []}});
    const c = await connect({config: d.config});
    try {
      expect(await gone(d.pid)).toBe(true);
      expect(c.info.version).toBe(VERSION);
      expect(c.note).toBeUndefined();
    } finally {
      await c.call(DAEMON_STOP, {by: 'user'}).catch(() => undefined);
      await gone(c.info.pid);
    }
  }, 60_000);
});

describe('two versions on one project', () => {
  it('never replace each other in turn: only the newer replaces the older, and only when it is idle', () => {
    const idle = {version: '', inFlight: 0, idleMs: IDLE_MS, clients: []};
    const busy = {version: '', inFlight: 0, idleMs: 1000, clients: []};
    // The newer client takes over an idle older daemon; the older client then keeps the newer daemon.
    expect(keepReason('1.0.0', '1.1.0', idle, 0)).toBeUndefined();
    expect(keepReason('1.1.0', '1.0.0', idle, 0)).toBeDefined();
    // Neither touches a daemon in use.
    expect(keepReason('1.0.0', '1.1.0', busy, 0)).toBeDefined();
    expect(keepReason('1.1.0', '1.0.0', busy, 0)).toBeDefined();
    // A daemon that cannot report its clients is replaced only while it holds no device.
    expect(keepReason('1.0.0', '1.1.0', undefined, 0)).toBeUndefined();
    expect(keepReason('1.0.0', '1.1.0', undefined, 2)).toMatch(/holds 2 devices/);
  });
});

describe('doctor', () => {
  it('warns when clients of other versions share the daemon, and is quiet when every client runs its version', async () => {
    const a = new Activity('1.1.0');
    const ctx = {daemonClients: () => ({version: a.version, strangers: a.strangers()})} as unknown as DoctorContext;
    a.begin('status', '1.1.0')();
    expect(await daemonVersions.check(ctx)).toEqual([]);
    a.begin('status', '1.0.0')();
    a.begin('status', undefined)();
    const [f] = await daemonVersions.check(ctx);
    expect(f).toMatchObject({rule: 'daemon-versions', severity: 'warn'});
    expect(f!.message).toMatch(/runs pitbox 1\.1\.0, and clients of other versions \(1\.0\.0, an older pitbox\)/);
  });
});

describe('the wrapper a Windows service runs under', () => {
  // What a process holds is read from lsof (macOS) or /proc (Linux); the wrapper does the same on Windows, where a
  // folder it held could not be removed.
  const held = (pid: number): {cwd: string; files: string[]} => {
    if (process.platform === 'linux') {
      const fds = fs.readdirSync(`/proc/${pid}/fd`).map(f => {
        try {
          return fs.readlinkSync(`/proc/${pid}/fd/${f}`);
        } catch {
          return '';
        }
      });
      return {cwd: fs.readlinkSync(`/proc/${pid}/cwd`), files: fds};
    }
    const out = spawnSync('lsof', ['-a', '-p', String(pid), '-Fn'], {encoding: 'utf8'}).stdout;
    const cwdOut = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {encoding: 'utf8'}).stdout;
    const names = (s: string) => s.split('\n').filter(l => l.startsWith('n')).map(l => l.slice(1));
    return {cwd: names(cwdOut)[0] ?? '', files: names(out)};
  };

  it.skipIf(process.platform === 'win32')("leaves the service's folder and log to the service while it runs", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-version-')));
    dirs.push(dir);
    const log = path.join(dir, 'service.log');
    const spec = {file: process.execPath, args: ['-e', 'console.log("pid " + process.pid); setTimeout(() => {}, 20000)'], cwd: dir, env: {}, log, status: `${log}.exit`};
    const wrapper = spawn(process.execPath, [path.resolve('src/util/svcwrap.ts'), Buffer.from(JSON.stringify(spec)).toString('base64')], {cwd: dir, stdio: 'ignore'});
    children.push(wrapper);
    try {
      expect(await exists(log)).toBe(true);
      const end = Date.now() + 10_000;
      while (!fs.readFileSync(log, 'utf8').includes('pid ') && Date.now() < end) await new Promise(r => setTimeout(r, 100));
      const h = held(wrapper.pid!);
      expect(h.cwd).not.toBe(dir);
      expect(h.files).not.toContain(log);
    } finally {
      // The service outlives its wrapper (that is what the wrapper is for): stopped by its own pid.
      const pid = Number(/pid (\d+)/.exec(fs.readFileSync(log, 'utf8'))?.[1]);
      if (pid) process.kill(pid);
      await gone(wrapper.pid!);
    }
  }, 30_000);

  it("takes for its exit only the status its own wrapper wrote, not one a killed process's wrapper writes after the start", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-version-'));
    dirs.push(dir);
    const logFile = path.join(dir, 'service.log');
    const child = await startHidden(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {cwd: dir, env: {}, logFile});
    let exit: number | null | undefined;
    child.on('exit', code => (exit = code));
    // Written late by the wrapper of the process before, after this start cleared the file.
    fs.writeFileSync(`${logFile}.exit`, JSON.stringify({code: 1, signal: null, pid: child.pid! + 1}));
    await new Promise(r => setTimeout(r, 1000));
    expect(exit).toBeUndefined();
    const end = Date.now() + 10_000;
    while (exit === undefined && Date.now() < end) await new Promise(r => setTimeout(r, 100));
    expect(exit).toBe(0);
  }, 30_000);
});
