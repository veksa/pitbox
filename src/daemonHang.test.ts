// A daemon that hangs must still be seen and stopped: it answers ping while a call runs, says in its log what each
// run and call did, stops on SIGTERM within a deadline, and a daemon that follows a dead one brings the stand's
// in-process mocks back. Real daemons in child processes where the process itself is the subject.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {connect} from './daemon/client.ts';
import {Activity, watchLoop} from './daemon/activity.ts';
import {stopWithin} from './daemon/server.ts';
import {freePort, tcpOpen} from './util/net.ts';
import {isAlive, killTreeAndWait} from './util/proc.ts';

const dirs: string[] = [];
const started: number[] = [];

afterEach(async () => {
  // With every process it started: on Windows a killed process's children live on, and a process whose working
  // directory is the project's folder keeps that folder from being removed.
  for (const pid of started.splice(0)) await killTreeAndWait(pid, 15_000);
  for (const d of dirs.splice(0)) fs.rmSync(d, {recursive: true, force: true, maxRetries: 20, retryDelay: 250});
});

const project = (config: object) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-hang-'));
  dirs.push(dir);
  const file = path.join(dir, 'pitbox.config.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
};

const until = async (check: () => boolean | Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return check();
};

const logOf = (config: string) => fs.readFileSync(path.join(path.dirname(config), '.pitbox', 'daemon.log'), 'utf8');

describe('a daemon at work', () => {
  it('answers ping while a run is in flight, and logs the calls and the run step by step', {timeout: 60_000}, async () => {
    const config = project({});
    const c = await connect({config});
    started.push(c.info.pid);
    const run = c.call('run', {steps: 'sleep 1500ms'});
    await new Promise(r => setTimeout(r, 300));
    const t0 = Date.now();
    await c.call('ping', {}, 2000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await c.call('run' as string, {steps: 'sleep 100ms'})).toMatchObject({ok: true});
    expect(await run).toMatchObject({ok: true});
    const log = logOf(config);
    expect(log).toMatch(/ run started\n/);
    expect(log).toMatch(/ run: 1 step\n.* line 1: sleep 1500ms\n/);
    expect(log).toMatch(/ line 1 done in 1\.\ds\n/);
    expect(log).toMatch(/ run ok: 1 step in /);
    expect(log).toMatch(/ run done in \d+\.\d s\n/);
    expect(log).not.toMatch(/ ping started/);
    // The file holding the token is this user's alone.
    if (process.platform !== 'win32') expect(fs.statSync(path.join(path.dirname(config), '.pitbox', 'daemon.json')).mode & 0o777).toBe(0o600);
  });

  // Windows has no SIGTERM a process can catch: process.kill ends it at once.
  it.skipIf(process.platform === 'win32')('stops on SIGTERM and says so in its log', {timeout: 60_000}, async () => {
    const config = project({});
    const c = await connect({config});
    started.push(c.info.pid);
    process.kill(c.info.pid, 'SIGTERM');
    expect(await until(() => !isAlive(c.info.pid), 20_000)).toBe(true);
    expect(logOf(config)).toMatch(/ stopping \(SIGTERM\)\n[\s\S]* daemon exiting with 0\n/);
  });

  it("brings the stand's push and LLM mocks back in the daemon that follows one that died", {timeout: 90_000}, async () => {
    const push = await freePort();
    const llm = await freePort();
    const config = project({mocks: {push: {port: push}, llm: {port: llm}}});
    const first = await connect({config});
    started.push(first.info.pid);
    await first.call('up', {});
    expect(await tcpOpen(push)).toBe(true);
    expect(await tcpOpen(llm)).toBe(true);
    // Its whole tree: what it started would otherwise outlive it on Windows and hold the project's folder.
    await killTreeAndWait(first.info.pid, 15_000);
    expect(await until(async () => !isAlive(first.info.pid) && !(await tcpOpen(push)), 15_000)).toBe(true);
    const next = await connect({config});
    started.push(next.info.pid);
    expect(next.info.pid).not.toBe(first.info.pid);
    expect(await until(() => tcpOpen(push), 15_000)).toBe(true);
    expect(await until(() => tcpOpen(llm), 15_000)).toBe(true);
    expect(logOf(config)).toMatch(new RegExp(`brought back the stand's mocks: llm mock :${llm}, push gateway :${push}`));
    // A whole stand down forgets them: the daemon after it starts none.
    await next.call('down', {keepDaemon: true});
    expect(fs.existsSync(path.join(path.dirname(config), '.pitbox', 'mocks.json'))).toBe(false);
  });
});

describe('the parts that keep a daemon in hand', () => {
  it('ends a stop that does not finish at its deadline, and a quick one at once', async () => {
    const t0 = Date.now();
    expect(await stopWithin(new Promise(() => undefined), 200)).toBe('late');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    expect(await stopWithin(Promise.reject(new Error('device gone')), 5000)).toBe('done');
    expect(await stopWithin(Promise.resolve(), 5000)).toBe('done');
  });

  it('logs an event loop blocked past the threshold, with the calls under way', async () => {
    const activity = new Activity('1.0.0');
    const end = activity.begin('run', '1.0.0');
    const lines: string[] = [];
    const stop = watchLoop(l => lines.push(l), () => activity.running(), {intervalMs: 50, thresholdMs: 300});
    const until = Date.now() + 600;
    while (Date.now() < until) {
      // a synchronous computation that holds the loop, as an endless miss hint did
    }
    await new Promise(r => setTimeout(r, 120));
    stop();
    end();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^event loop blocked for \d s: nothing was answered meanwhile \(under way: run \d s\)$/);
    expect(activity.running()).toBe('');
  });
});
