// Stand behaviour with real processes: start, adopt, fail with the log, stop, actors, tools, the mock.

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {builtinRules} from './doctor/rules.ts';
import type {DoctorContext} from './doctor/types.ts';
import {configSchema, type PitboxConfig} from './config/schema.ts';
import {ActorManager} from './stand/actors.ts';
import {LlmMock} from './stand/llmMock.ts';
import {isPortForwarder, ServiceManager} from './stand/services.ts';
import {runTool} from './stand/tools.ts';
import {freePort, tcpOpen} from './util/net.ts';
import {lanAddress} from './util/lan.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-stand-'));
const node = JSON.stringify(process.execPath.replace(/\\/g, '/'));
const server = (port: number) => `${node} -e "require('http').createServer((q,s)=>s.end('ok')).listen(${port});console.log('listening ${port}')"`;
const ctx = {root: dir, stateDir: path.join(dir, '.pitbox')};
const managers: ServiceManager[] = [];

afterAll(async () => {
  for (const m of managers) await m.killAll();
});

describe('services', () => {
  it('starts in dependency order, waits for health, logs, and stops', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const m = new ServiceManager(ctx, {
      first: {start: server(a), health: `tcp:${a}`},
      second: {start: server(b), health: `http://127.0.0.1:${b}/`, dependsOn: ['first'], expose: b},
    });
    managers.push(m);
    const up = await m.up(['second']);
    expect(up.map(s => [s.name, s.status])).toEqual([['first', 'up'], ['second', 'up']]);
    expect(m.logTail('first').join('\n')).toContain(`listening ${a}`);
    const down = await m.down();
    expect(down.every(s => s.status === 'stopped')).toBe(true);
    await new Promise(r => setTimeout(r, 800));
    expect(await tcpOpen(a)).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('asks a service to stop and waits for its cleanup, though the shell that started it is gone at once', async () => {
    const port = await freePort();
    const file = path.join(dir, 'tidy.cjs');
    const done = path.join(dir, 'tidy.done');
    fs.writeFileSync(file, `require('http').createServer((q,s)=>s.end()).listen(${port}); process.on('SIGTERM', () => setTimeout(() => {require('fs').writeFileSync(${JSON.stringify(done)}, 'ok'); process.exit(0);}, 700));`);
    const m = new ServiceManager(ctx, {tidy: {start: `${node} ${JSON.stringify(file)}; true`, health: `tcp:${port}`}});
    managers.push(m);
    expect((await m.up())[0]?.status).toBe('up');
    const [d] = await m.down();
    expect(d?.detail).toMatch(/^stopped pid \d+$/);
    expect(fs.readFileSync(done, 'utf8')).toBe('ok');
    expect(await tcpOpen(port)).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('kills a service that ignores SIGTERM, once its time is out', async () => {
    const {stopTreeAndWait, startService} = await import('./util/proc.ts');
    const port = await freePort();
    const file = path.join(dir, 'stubborn.cjs');
    fs.writeFileSync(file, `process.on('SIGTERM', () => {}); require('http').createServer((q,s)=>s.end()).listen(${port});`);
    const child = await startService(`${node} ${JSON.stringify(file)}; true`, {cwd: dir, env: {}, logFile: path.join(dir, 'stubborn.log')});
    for (let i = 0; i < 100 && !(await tcpOpen(port)); i++) await new Promise(r => setTimeout(r, 100));
    const t0 = Date.now();
    expect(await stopTreeAndWait(child.pid!, {graceMs: 600})).toBe('killed');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
    await new Promise(r => setTimeout(r, 200));
    expect(await tcpOpen(port)).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('never takes a saved pid that a later program has now for the service it started', async () => {
    const {startedThen} = await import('./stand/services.ts');
    // This test process started before now: a service saved as started now cannot be it.
    expect(startedThen(process.pid, Date.now() + 120_000)).toBe(false);
    expect(startedThen(process.pid, Date.now() - 3_600_000 * 24 * 365)).toBe(false);
    expect(startedThen(process.pid, undefined)).toBe(true);
    const child = spawn('sleep', ['5']);
    try {
      expect(startedThen(child.pid!, Date.now())).toBe(true);
    } finally {
      child.kill();
    }
  });

  it('fails a service whose start cannot spawn (its folder gone) at once, and leaves this process alone', async () => {
    const port = await freePort();
    const m = new ServiceManager(ctx, {x: {start: server(port), health: `tcp:${port}`, cwd: path.join(dir, 'gone'), startTimeout: 5}});
    managers.push(m);
    const t0 = Date.now();
    const [s] = await m.up();
    expect(s?.status).toBe('failed');
    expect(Date.now() - t0).toBeLessThan(4000);
    // ENOENT from spawn on POSIX; CreateProcess's refusal on Windows.
    expect(m.logTail('x').join('\n')).toMatch(/pitbox: .*(ENOENT|could not start)/);
  }, 30_000);

  it('adopts a service that already answers instead of starting a second one', async () => {
    const port = await freePort();
    const outside = new ServiceManager(ctx, {x: {start: server(port), health: `tcp:${port}`}});
    managers.push(outside);
    await outside.up();
    const m = new ServiceManager({...ctx, stateDir: path.join(dir, '.other')}, {x: {start: 'exit 1', health: `tcp:${port}`}});
    const [s] = await m.up();
    expect(s?.status).toBe('external');
    const [d] = await m.down();
    expect(d?.detail).toMatch(/left running/);
    await outside.down();
  }, 30_000);

  it('runs a stop command only for what it started, or a service named with force, never under a stand it found running', async () => {
    const port = await freePort();
    const outside = new ServiceManager(ctx, {x: {start: server(port), health: `tcp:${port}`}});
    managers.push(outside);
    await outside.up();
    const marker = path.join(dir, 'stopped-marker');
    const stop = `${node} -e "require('fs').writeFileSync(${JSON.stringify(JSON.stringify(marker.replace(/\\/g, '/'))).slice(1, -1)}, 'x')"`;
    const m = new ServiceManager({...ctx, stateDir: path.join(dir, '.third')}, {x: {start: 'exit 1', stop, health: `tcp:${port}`}});
    expect((await m.up())[0]?.status).toBe('external');
    expect((await m.down())[0]?.detail).toMatch(/left running/);
    expect(fs.existsSync(marker)).toBe(false);
    // Named outright, it is refused all the same, saying how to insist; a restart neither stops nor starts it.
    const [named] = await m.down(['x']);
    expect(named).toMatchObject({status: 'external', note: 'left running (not started by pitbox); force=true (--force) stops it'});
    expect((await m.restart(['x']))[0]?.note).toMatch(/force=true/);
    expect(fs.existsSync(marker)).toBe(false);
    expect((await m.down(['x'], {force: true}))[0]?.detail).toBe('ran stop');
    expect(fs.existsSync(marker)).toBe(true);
    await outside.down();
  }, 30_000);

  // lsof tells a listener's folder; Windows has no such lookup, and pitbox adopts there as before.
  it.skipIf(process.platform === 'win32')('refuses to adopt a server another project runs on the probed port', async () => {
    const port = await freePort();
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-elsewhere-'));
    const other = new ServiceManager({root: elsewhere, stateDir: path.join(elsewhere, '.pitbox')}, {api: {start: server(port), health: `tcp:${port}`}});
    managers.push(other);
    expect((await other.up())[0]?.status).toBe('up');
    const project = path.join(dir, 'project');
    fs.mkdirSync(project, {recursive: true});
    const m = new ServiceManager({root: project, stateDir: path.join(project, '.pitbox')}, {
      api: {start: 'exit 1', health: `http://localhost:${port}/`},
      watched: {health: `tcp:${port}`},
    });
    const [api, watched] = await m.up();
    expect(api?.status).toBe('failed');
    expect(api?.detail).toMatch(new RegExp(`port ${port} held by pid \\d+ .*\\(cwd .*pitbox-elsewhere-.*\\) from another project`));
    // A service with no start command is one pitbox only watches: whatever answers is what it asked for.
    expect(watched?.status).toBe('external');
    expect((await m.status())[0]?.status).toBe('failed');
    expect((await m.down(['api']))[0]?.detail).toBe("left running (another project's)");
    expect(await tcpOpen(port)).toBe(true);
    await other.down();
    fs.rmSync(elsewhere, {recursive: true, force: true});
  }, 30_000);

  it('tells a container runtime forwarder from a project server', () => {
    for (const c of ['/Applications/Docker.app/Contents/MacOS/com.docker.backend', 'limactl', 'ssh', 'vpnkit-bridge', 'gvproxy', 'qemu-system-aarch64']) expect(isPortForwarder(c), c).toBe(true);
    for (const c of ['node', '/usr/local/bin/node', 'java', 'python3']) expect(isPortForwarder(c), c).toBe(false);
  });

  it('fails fast with the log tail when the process exits before it is healthy', async () => {
    const port = await freePort();
    const m = new ServiceManager(ctx, {bad: {start: `${node} -e "console.error('boom: no config'); process.exit(3)"`, health: `tcp:${port}`, startTimeout: 20}});
    const t0 = Date.now();
    const [s] = await m.up();
    expect(s?.status).toBe('failed');
    expect(s?.detail).toContain('boom: no config');
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  it('keeps waiting for the probe when the start command exits 0 after launching in the background', async () => {
    const port = await freePort();
    const bg = path.join(dir, 'bg.cjs');
    fs.writeFileSync(bg, `const {spawn} = require('child_process'); const c = spawn(process.execPath, ['-e', "setTimeout(() => require('http').createServer((q,s)=>s.end()).listen(${port}), 700)"], {detached: true, stdio: 'ignore'}); c.unref(); fs = require('fs'); fs.writeFileSync(${JSON.stringify(path.join(dir, 'bg.pid').replace(/\\/g, '/'))}, String(c.pid));`);
    const m = new ServiceManager(ctx, {bg: {start: `${node} ${JSON.stringify(bg.replace(/\\/g, '/'))}`, health: `tcp:${port}`, startTimeout: 20}});
    const [s] = await m.up();
    expect(s?.status).toBe('up');
    expect((await m.status())[0]?.status).toBe('up');
    process.kill(Number(fs.readFileSync(path.join(dir, 'bg.pid'), 'utf8')));
  }, 30_000);

  it('counts a service as its own when the start command exits 0 after the probe already passed', async () => {
    const port = await freePort();
    const bg = path.join(dir, 'bg-late.cjs');
    const pidFile = path.join(dir, 'bg-late.pid').replace(/\\/g, '/');
    // Launches the server in the background at once, then lingers before exiting 0, like `docker compose up -d`
    // waiting for its containers: the probe passes while the start command still runs.
    fs.writeFileSync(bg, `const {spawn} = require('child_process'); const c = spawn(process.execPath, ['-e', "require('http').createServer((q,s)=>s.end()).listen(${port})"], {detached: true, stdio: 'ignore'}); c.unref(); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => process.exit(0), 1500);`);
    const m = new ServiceManager(ctx, {late: {start: `${node} ${JSON.stringify(bg.replace(/\\/g, '/'))}`, health: `tcp:${port}`, startTimeout: 20}});
    const [s] = await m.up();
    expect(s?.status).toBe('up');
    await new Promise(r => setTimeout(r, 2500));
    expect((await m.status())[0]?.status).toBe('up');
    process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
  }, 30_000);

  it('skips only the dependents of a service that fails, and starts the services that do not need it', async () => {
    const [dead, b] = [await freePort(), await freePort()];
    const m = new ServiceManager(ctx, {
      broken: {start: 'exit 1', health: `tcp:${dead}`, startTimeout: 10},
      needsBroken: {start: server(dead), health: `tcp:${dead}`, dependsOn: ['broken']},
      alone: {start: server(b), health: `tcp:${b}`},
    });
    managers.push(m);
    const up = await m.up();
    expect(up.map(s => [s.name, s.status, s.status === 'stopped' ? s.detail : undefined])).toEqual([
      ['broken', 'failed', undefined],
      ['needsBroken', 'stopped', 'skipped: broken failed'],
      ['alone', 'up', undefined],
    ]);
    await m.down();
  }, 30_000);

  it('fails without a start command when nothing answers', async () => {
    const port = await freePort();
    const m = new ServiceManager(ctx, {ext: {health: `tcp:${port}`}});
    const [s] = await m.up();
    expect(s?.status).toBe('failed');
    expect(s?.detail).toMatch(/no start command/);
  });
});

// A `docker` on PATH that keeps a compose stack in a JSON file: `config`, `ps`, `up` and `stop` of `docker compose`, and
// `inspect` for a `docker:` probe. `up` and `stop` are written to `calls`, so a test sees what pitbox ran.
const FAKE_DOCKER = `
const fs = require('fs');
const file = process.env.PITBOX_FAKE_DOCKER;
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
let a = process.argv.slice(2);
if (a[0] === 'inspect') {
  const hit = Object.entries(st.containers).find(([s]) => st.name + '_' + s === a[a.length - 1]);
  if (!hit) { console.error('Error: No such object'); process.exit(1); }
  console.log(hit[1].state + (hit[1].state === 'running' ? ' healthy' : ''));
  process.exit(0);
}
if (a[0] !== 'compose') process.exit(1);
a = a.slice(1);
while (a[0] && a[0].startsWith('-')) a = a.slice(2);
const [cmd, ...rest] = a;
const named = rest.filter(x => !x.startsWith('-'));
const all = named.length ? named : Object.keys(st.services);
if (cmd === 'config') console.log(JSON.stringify({name: st.name, services: st.services}));
if (cmd === 'ps') for (const [s, c] of Object.entries(st.containers)) console.log(JSON.stringify({Service: s, Name: st.name + '_' + s, State: c.state, Health: c.state === 'running' ? 'healthy' : '', ExitCode: 0}));
if (cmd === 'up' || cmd === 'stop') {
  for (const s of all) st.containers[s] = {state: cmd === 'up' ? 'running' : 'exited'};
  st.calls.push([cmd, ...rest].join(' '));
  fs.writeFileSync(file, JSON.stringify(st));
}
`;

// A shell script stands in for docker, which Windows would not run from PATH.
describe.skipIf(process.platform === 'win32')('compose stacks', () => {
  const bin = path.join(dir, 'fake-docker-bin');
  const savedPath = process.env.PATH;
  const long = {restart: 'unless-stopped', healthcheck: {test: ['CMD', 'true']}, ports: [{target: 1}]};
  const stack = (running: string[], n: number, then = '', o: {health?: (root: string) => string; record?: Record<string, unknown>; startTimeout?: number} = {}) => {
    const root = path.join(dir, `compose-${n}`);
    fs.mkdirSync(root, {recursive: true});
    const file = path.join(root, 'docker.json');
    const containers = Object.fromEntries(['postgres', 'redis', 'minio'].map(s => [s, {state: running.includes(s) ? 'running' : 'exited'}]));
    fs.writeFileSync(file, JSON.stringify({name: 'shop', services: {postgres: long, redis: long, minio: long}, containers, calls: []}));
    process.env.PITBOX_FAKE_DOCKER = file;
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8')) as {containers: Record<string, {state: string}>; calls: string[]};
    const marker = path.join(root, 'bootstrap-ran');
    // What an earlier daemon left of its stand: read when the manager starts.
    if (o.record) {
      fs.mkdirSync(path.join(root, '.pitbox'), {recursive: true});
      fs.writeFileSync(path.join(root, '.pitbox', 'pids.json'), JSON.stringify({docker: o.record}));
    }
    // The way a product declares its compose stack: a start that brings it up and makes a bucket, a probe on one container.
    const m = new ServiceManager({root, stateDir: path.join(root, '.pitbox')}, {
      docker: {start: `docker compose up -d --wait && ${then}touch ${JSON.stringify(marker)}`, stop: 'docker compose stop', health: o.health?.(root) ?? 'docker:shop_postgres', startTimeout: o.startTimeout ?? 20},
    });
    managers.push(m);
    return {m, read, bootstrapped: () => fs.existsSync(marker)};
  };

  beforeAll(() => {
    fs.mkdirSync(bin, {recursive: true});
    fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}\n${FAKE_DOCKER}`, {mode: 0o755});
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  });
  afterAll(() => {
    process.env.PATH = savedPath;
    delete process.env.PITBOX_FAKE_DOCKER;
  });

  it('adopts a stack whose every service runs as external, and leaves it running at down', async () => {
    const {m, read, bootstrapped} = stack(['postgres', 'redis', 'minio'], 1);
    expect((await m.up())[0]).toMatchObject({status: 'external', detail: 'running/healthy; 3 containers up'});
    expect((await m.down())[0]?.detail).toBe('left running (not started by pitbox)');
    expect(read().calls).toEqual([]);
    expect(bootstrapped()).toBe(false);
  }, 30_000);

  it('names the stopped services of a partly running stack, brings up only those, and stops only those', async () => {
    // A stopped database or cache exits 0 under `docker compose stop`: the probe on postgres alone used to pass.
    const {m, read, bootstrapped} = stack(['postgres'], 2);
    expect((await m.status())[0]).toMatchObject({status: 'stopped', detail: 'shop_redis stopped, shop_minio stopped'});
    const [up] = await m.up();
    expect(up).toMatchObject({status: 'up', own: ['redis', 'minio'], kept: ['postgres']});
    expect(up?.detail).toBe('started redis, minio; kept postgres running (not started by pitbox); the rest of the start command did not run');
    expect(read().calls).toEqual(['up -d --wait --no-recreate redis minio']);
    expect(bootstrapped()).toBe(false);
    expect((await m.status())[0]?.status).toBe('up');
    expect((await m.down())[0]?.detail).toBe('stopped redis, minio; left postgres running (running before stand up)');
    expect(read().calls).toEqual(['up -d --wait --no-recreate redis minio', 'stop redis minio']);
    expect(read().containers.postgres?.state).toBe('running');
  }, 30_000);

  it('starts a stack none of which runs with its start command, and stops it whole', async () => {
    // The rest of the command takes a moment after the containers run: up waits for it, not only for the probe.
    const {m, read, bootstrapped} = stack([], 3, 'sleep 1 && ');
    expect((await m.status())[0]?.status).toBe('stopped');
    expect((await m.up())[0]).toMatchObject({status: 'up', own: ['postgres', 'redis', 'minio'], kept: []});
    expect(read().calls).toEqual(['up -d --wait']);
    expect(bootstrapped()).toBe(true);
    // Up again in the same daemon: still the stack this stand started.
    expect((await m.up())[0]?.status).toBe('up');
    expect((await m.down())[0]?.status).toBe('stopped');
    expect(read().calls).toEqual(['up -d --wait', 'stop']);
  }, 30_000);

  it('never runs the start command over a stack that runs, though the probe fails, and leaves it running at down', async () => {
    // The probe (a file the start command makes) fails while every container runs: running the product's
    // `docker compose up` again could recreate them.
    const {m, read, bootstrapped} = stack(['postgres', 'redis', 'minio'], 5, '', {health: root => `cmd:test -f ${JSON.stringify(path.join(root, 'bootstrap-ran'))}`, startTimeout: 1});
    const [up] = await m.up();
    expect(up).toMatchObject({status: 'failed'});
    expect(up?.detail).toMatch(/every container of the stack runs, and this stand did not start them: the start command is not run over them/);
    expect(bootstrapped()).toBe(false);
    // Its probe fails, so it reads as not running: nothing is stopped all the same.
    expect((await m.down())[0]?.detail).toBe('not running');
    expect(read().calls).toEqual([]);
    expect(Object.values(read().containers).map(c => c.state)).toEqual(['running', 'running', 'running']);
  }, 30_000);

  it('stops only its own services of a stack named outright, and the whole stack with force', async () => {
    const {m, read} = stack(['postgres'], 10);
    await m.up();
    const [named] = await m.down(['docker']);
    expect(named?.note).toBe('stopped redis, minio; left postgres running (running before stand up); force=true (--force) stops it');
    expect(read().containers.postgres?.state).toBe('running');
    await m.up();
    expect((await m.down(['docker'], {force: true}))[0]?.detail).toBe('ran stop');
    expect(read().calls.at(-1)).toBe('stop');
    expect(read().containers.postgres?.state).toBe('exited');
  }, 30_000);

  it('runs the start command again over a stack it started whole, all of whose containers are its own', async () => {
    const {m, read} = stack([], 9);
    await m.up();
    // One of its containers stopped by hand: the rest are this stand's too, so the whole command runs (a bucket init).
    const f = process.env.PITBOX_FAKE_DOCKER!;
    const st = JSON.parse(fs.readFileSync(f, 'utf8'));
    st.containers.redis.state = 'exited';
    fs.writeFileSync(f, JSON.stringify(st));
    expect((await m.up())[0]).toMatchObject({status: 'up'});
    expect(read().calls).toEqual(['up -d --wait', 'up -d --wait']);
    await m.down();
  }, 30_000);

  it("does not take an earlier daemon's record for its own: a stack running before up stays up at down", async () => {
    // An earlier stand started the stack and never went down; its daemon is gone, its record is still there.
    const {m, read} = stack(['postgres', 'redis', 'minio'], 6, '', {record: {startedAt: Date.now() - 86_400_000, detached: true, own: ['postgres', 'redis', 'minio'], kept: []}});
    expect((await m.up())[0]).toMatchObject({status: 'external'});
    expect((await m.down())[0]?.detail).toBe('left running (not started by pitbox)');
    expect(read().calls).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'compose-6', '.pitbox', 'pids.json'), 'utf8'))).toEqual({});
  }, 30_000);

  it("stops at down what an earlier daemon's record shows this stand started, when no up came between", async () => {
    // The daemon restarted between this stand's up and its down: the record on disk says what it started.
    const {m, read} = stack(['postgres', 'redis', 'minio'], 7, '', {record: {startedAt: Date.now() - 60_000, detached: true, own: ['redis', 'minio'], kept: ['postgres']}});
    expect((await m.down())[0]?.detail).toBe('stopped redis, minio; left postgres running (running before stand up)');
    expect(read().calls).toEqual(['stop redis minio']);
  }, 30_000);

  it("stops nothing of an older pitbox's record, which does not say what it started, and says so", async () => {
    const {m, read} = stack(['postgres', 'redis', 'minio'], 8, '', {record: {startedAt: Date.now() - 60_000, detached: true}});
    const [d] = await m.down();
    expect(d).toMatchObject({status: 'external'});
    expect(d?.detail).toMatch(/^left running: no record of which containers this stand started/);
    expect(read().calls).toEqual([]);
  }, 30_000);

  it("leaves a stack another session started while that session runs, and cleans it up once it is gone", async () => {
    const a = {session: 'a', pid: process.pid};
    const {m, read} = stack([], 11);
    expect((await m.up([], {caller: a}))[0]?.status).toBe('up');
    // Session b: neither starts it again nor stops it while a runs.
    expect((await m.up([], {caller: {session: 'b'}}))[0]?.note).toBe('started by session "compose-11 · a" (pid ' + process.pid + '), still at work: left to it');
    const [refused] = await m.down([], {caller: {session: 'b'}});
    expect(refused?.note).toBe(`left running: started by session "compose-11 · a" (pid ${process.pid}), still at work; force=true (--force) stops it`);
    expect(read().calls).toEqual(['up -d --wait']);
    // Its own down, from the command line of the same session, stops it.
    expect((await m.down([], {caller: {session: 'a'}}))[0]?.detail).toBe('ran stop');
    // A session whose process has exited: another one may clean up after it, saying so.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    await m.up([], {caller: {session: 'a', pid: gone}});
    expect((await m.down([], {caller: {session: 'b'}}))[0]?.detail).toBe(`ran stop; session "compose-11 · a" (pid ${gone}) that started it is gone`);
    expect(read().calls).toEqual(['up -d --wait', 'stop', 'up -d --wait', 'stop']);
  }, 30_000);

  it('a call of a session never brings back its record once that session had gone', async () => {
    // A command-line session (no process of its own) silent for longer than a session lives: gone, though its name
    // comes back.
    const old = Date.now() - 2 * 3_600_000;
    const {m, read} = stack(['postgres', 'redis', 'minio'], 12, '', {record: {startedAt: old, detached: true, own: ['postgres', 'redis', 'minio'], kept: [], by: {owner: 'stand:x', label: 'compose-12', root: path.join(dir, 'compose-12'), heartbeat: old, ttlMs: 30 * 60_000}}});
    m.seen({});
    expect((await m.up())[0]).toMatchObject({status: 'external'});
    expect((await m.down())[0]?.detail).toBe('left running (not started by pitbox)');
    expect(read().calls).toEqual([]);
  }, 30_000);

  it('refuses to run a `docker compose up` that stays attached to its containers, and says to add -d', async () => {
    const root = path.join(dir, 'compose-13');
    fs.mkdirSync(root, {recursive: true});
    const file = path.join(root, 'docker.json');
    fs.writeFileSync(file, JSON.stringify({name: 'shop', services: {postgres: long}, containers: {postgres: {state: 'exited'}}, calls: []}));
    process.env.PITBOX_FAKE_DOCKER = file;
    const m = new ServiceManager({root, stateDir: path.join(root, '.pitbox')}, {docker: {start: 'docker compose up', stop: 'docker compose stop', health: 'docker:shop_postgres', startTimeout: 5}});
    const [up] = await m.up();
    expect(up?.status).toBe('failed');
    expect(up?.detail).toMatch(/in the foreground.*add -d \(or --wait\)/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).calls).toEqual([]);
  }, 30_000);

  it("leaves alone at down an older pitbox's attached `docker compose up` that still runs, stopping nothing it cannot show", async () => {
    // Stands in for a foreground `docker compose up` an older pitbox started: a process that is still running.
    const fg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
    const {read} = stack(['postgres', 'redis', 'minio'], 14, '', {record: {pid: fg.pid, startedAt: Date.now() - 1000}});
    const m = new ServiceManager({root: path.join(dir, 'compose-14'), stateDir: path.join(dir, 'compose-14', '.pitbox')}, {docker: {start: 'docker compose up', stop: 'docker compose stop', health: 'docker:shop_postgres'}});
    const [d] = await m.down();
    expect(d?.detail).toMatch(/^left running: no record.*runs attached to the containers and is left alone/);
    expect(fg.exitCode).toBeNull();
    expect(read().calls).toEqual([]);
    fg.kill();
  }, 30_000);

  it('fails a start whose command fails after the containers came up', async () => {
    const {m, bootstrapped} = stack([], 4, 'false && ');
    expect((await m.up())[0]).toMatchObject({status: 'failed'});
    expect(bootstrapped()).toBe(false);
    await m.down();
  }, 30_000);
});

describe('doctor services rule', () => {
  it('reads a service the engine adds, like the dev server, from the stand and not from the config', async () => {
    const port = await freePort();
    const m = new ServiceManager(ctx, {devserver: {start: server(port), health: `tcp:${port}`}});
    const rule = builtinRules.find(r => r.id === 'services')!;
    const [f] = await rule.check({root: dir, config: {}, services: m, exposedPorts: []} as DoctorContext);
    expect(f?.hint).toBe('start it: pitbox up devserver');
    expect(f?.fix).toBeUndefined();
  });
});

describe('doctor tool rule', () => {
  it("warns about a tool that reaches a device the system picks, not the session's", async () => {
    const tools = {
      fresh: {run: 'xcrun simctl uninstall booted com.example.app; xcrun simctl install {apple_device} {app}', params: {app: 'path'}},
      wipe: {run: 'adb shell pm clear com.example.app'},
      build: {run: 'cd android && ./gradlew installDebug'},
      ok: {run: 'adb -s {android_device} shell true && xcrun simctl install {apple_device} x.app'},
      serial: {run: './gradlew installDebug', env: {ANDROID_SERIAL: 'emulator-5554'}},
    };
    const rule = builtinRules.find(r => r.id === 'tool-device')!;
    const findings = await rule.check({root: dir, config: {tools}, exposedPorts: []} as unknown as DoctorContext);
    expect(findings.map(f => f.message)).toEqual([
      "tool fresh reaches a device by `booted`: with several devices up it may act on another session's",
      "tool wipe reaches a device by `adb` without `-s`: with several devices up it may act on another session's",
      "tool build reaches a device by a Gradle install without ANDROID_SERIAL: with several devices up it may act on another session's",
    ]);
  });
});

describe('doctor port-block rule', () => {
  const rule = builtinRules.find(r => r.id === 'port-block')!;
  const check = (config: PitboxConfig) => rule.check({root: dir, config, exposedPorts: []} as unknown as DoctorContext);
  const stand: PitboxConfig = {
    services: {
      api: {start: 'yarn start', health: 'http://localhost:4200/health', expose: [4200, 3000]},
      db: {start: 'docker compose up -d db', health: 'tcp:4220'},
      peer: {health: 'tcp:127.0.0.1:4300', expose: 4300},
      remote: {health: 'https://api.example.test/health'},
    },
    devserver: {port: 4210},
    mocks: {llm: {port: 4240}, push: {}},
    android: {reverse: [8097, 9090]},
  };

  it('says nothing without a block', async () => {
    expect(await check(stand)).toEqual([]);
  });

  it('warns about every bound, forwarded or probed port outside the block, less the allowed ones and React DevTools', async () => {
    const findings = await check({...stand, ports: {block: 4200, allow: [4300]}});
    expect(findings.map(f => [f.severity, f.message])).toEqual([
      ['warn', "port 3000 (services.api.expose) is outside this project's block 4200–4299"],
      ['warn', "port 4980 (mocks.push.port) is outside this project's block 4200–4299"],
      ['warn', "port 9090 (android.reverse) is outside this project's block 4200–4299"],
    ]);
  });

  it('counts the default dev server and bundler ports, and the last port of the block as inside', async () => {
    const findings = await check({devserver: {}, services: {api: {start: 'x', health: 'tcp:4299'}}, ports: {block: 4200}});
    expect(findings.map(f => f.message)).toEqual([
      "port 8081 (devserver.port) is outside this project's block 4200–4299",
      "port 8082 (devserver.internalPort) is outside this project's block 4200–4299",
    ]);
  });

  it('rejects an unknown field under ports', () => {
    expect(configSchema.safeParse({ports: {block: 4200, blocks: 1}}).success).toBe(false);
    expect(configSchema.safeParse({ports: {block: 4200, allow: [4300]}}).success).toBe(true);
  });
});

describe('doctor device rules', () => {
  it('neither checks nor fixes a device another session holds', async () => {
    const reversed: string[] = [];
    const android = {
      devices: async () => [
        {serial: 'emulator-5554', state: 'device', avd: 'Theirs', emulator: true},
        {serial: 'emulator-5556', state: 'device', avd: 'Mine', emulator: true},
      ],
      reverseList: async () => [],
      reverse: async (serial: string) => (reversed.push(serial), [4100]),
    };
    const rule = builtinRules.find(r => r.id === 'reverse-ports')!;
    const findings = await rule.check({root: dir, config: {}, exposedPorts: [4100], android, othersHold: serial => serial === 'emulator-5554'} as unknown as DoctorContext);
    expect(findings.map(f => f.message)).toEqual(['Mine: ports not forwarded: 4100']);
    await findings[0]!.fix!();
    expect(reversed).toEqual(['emulator-5556']);
  });
});

describe('actors', () => {
  it('starts an instance on a free port and relays a call', async () => {
    const script = path.join(dir, 'actor.cjs');
    fs.writeFileSync(script, `const [name, port] = process.argv.slice(2); require('http').createServer((q, s) => { let b = ''; q.on('data', d => b += d); q.on('end', () => s.end(JSON.stringify({name, got: JSON.parse(b)}))); }).listen(Number(port));`);
    const actors = new ActorManager(ctx, {peer: {start: `${node} ${JSON.stringify(script.replace(/\\/g, '/'))} {name} {port}`}});
    const a = await actors.start('peer', 'alice');
    expect(a.status).toBe('up');
    const r = await actors.call('alice', {hello: 1});
    expect(JSON.parse(r.body)).toEqual({name: 'alice', got: {hello: 1}});
    actors.stopAll();
  }, 30_000);
});

describe('tools', () => {
  it('keeps the head and the tail of a long output, where the verdict is', async () => {
    const r = await runTool(ctx, 'long', {run: `${node} -e "console.log('start'); for (let i = 0; i < 2000; i++) console.log('line ' + i); console.log('verdict: done')"`}, {}, 600);
    expect(r.output.startsWith('start')).toBe(true);
    expect(r.output).toContain('chars dropped');
    expect(r.output.endsWith('verdict: done')).toBe(true);
    expect(r.output.length).toBeLessThan(700);
  });

  it('quotes parameters and keeps output short', async () => {
    const r = await runTool(ctx, 'echo', {run: `${node} -e "console.log(process.argv[1])" {text}`}, {text: `it's a "test"`}, 200);
    expect(r.code).toBe(0);
    expect(r.output).toBe(`it's a "test"`);
  }, 30_000);

  it('leaves out an optional parameter that is not given, fills its default, and still requires the others', async () => {
    const args = `${node} -e "console.log(JSON.stringify(process.argv.slice(1)))"`;
    const tool = {run: `${args} {name} {platforms} {mode}`, params: {name: 'who', platforms: {description: 'which platforms'}, mode: {description: 'how', default: 'fast'}}};
    expect((await runTool(ctx, 'todo', tool, {name: 'a'})).output).toBe('["a","fast"]');
    expect((await runTool(ctx, 'todo', tool, {name: 'a', platforms: 'ios', mode: 'slow'})).output).toBe('["a","ios","slow"]');
    await expect(runTool(ctx, 'todo', tool, {})).rejects.toThrow(/missing parameter \{name\}/);
  }, 30_000);
});

describe('llm mock', () => {
  it('serves chat completions, plain and streamed', async () => {
    const port = await freePort();
    const fixtures = path.join(dir, 'fixtures.json');
    fs.writeFileSync(fixtures, JSON.stringify([{match: 'moderate', reply: '{"verdict":"ok"}'}]));
    const mock = new LlmMock(port, fixtures);
    await mock.start();
    const body = {model: 'm', messages: [{role: 'user', content: 'moderate this'}]};
    const plain = await (await fetch(`http://127.0.0.1:${port}/api/v1/chat/completions`, {method: 'POST', body: JSON.stringify(body)})).json();
    expect(plain.choices[0].message.content).toBe('{"verdict":"ok"}');
    const streamed = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {method: 'POST', body: JSON.stringify({...body, stream: true})})).text();
    expect(streamed).toContain('"content":"{\\"verdict\\":\\"ok\\"}"');
    expect(streamed.trim().endsWith('data: [DONE]')).toBe(true);
    // The last user message decides, in any case, its text parts joined.
    const parts = {model: 'm', messages: [{role: 'system', content: 'x'}, {role: 'user', content: [{type: 'text', text: 'Moderate hi'}]}]};
    const fromParts = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {method: 'POST', body: JSON.stringify(parts)})).json();
    expect(fromParts.choices[0].message.content).toBe('{"verdict":"ok"}');
    await mock.stop();
  });

  it('forces replies, errors and delays by rule, uses up a once rule, and logs every request', async () => {
    const port = await freePort();
    const fixtures = path.join(dir, 'fixtures-rules.json');
    fs.writeFileSync(fixtures, JSON.stringify([{match: 'summar', reply: 'a summary'}]));
    const mock = new LlmMock(port, fixtures);
    await mock.start();
    const ask = async (content: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {method: 'POST', body: JSON.stringify({model: 'm', messages: [{role: 'user', content}]})});
      return {status: res.status, body: (await res.json()) as {choices?: {message: {content: string}}[]; error?: {type: string}}};
    };
    mock.addRule({action: 'fail', match: 'translate', status: 429, once: true});
    mock.addRule({action: 'reply', match: 'summar', text: 'forced'});
    mock.addRule({action: 'delay', ms: 150});
    expect((await ask('translate this')).body.error?.type).toBe('rate_limit_exceeded');
    expect((await ask('translate this')).body.choices?.[0]?.message.content).toBe('mock reply to: translate this');
    const t0 = Date.now();
    expect((await ask('summarize it')).body.choices?.[0]?.message.content).toBe('forced');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    mock.clearRules();
    expect((await ask('summarize it')).body.choices?.[0]?.message.content).toBe('a summary');
    expect(mock.log.map(r => [r.status, r.source])).toEqual([
      [429, 'rule m1'],
      [200, 'default, delayed 150 ms'],
      [200, 'rule m2, delayed 150 ms'],
      [200, 'fixture /summar/'],
    ]);
    // The newest of a forced error and a forced reply decides.
    mock.addRule({action: 'fail', status: 503});
    mock.addRule({action: 'reply', match: 'hello', text: 'newer'});
    expect((await ask('hello')).body.choices?.[0]?.message.content).toBe('newer');
    expect((await ask('other')).status).toBe(503);
    expect(() => mock.addRule({action: 'reply', match: '(', text: 'x'})).toThrow();
    await mock.stop();
  });

  it('listens on this machine only by default, and refuses a browser request without logging it', async () => {
    const port = await freePort();
    const mock = new LlmMock(port);
    await mock.start();
    try {
      const lan = lanAddress();
      if (lan) expect(await tcpOpen(port, lan)).toBe(false);
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {method: 'POST', headers: {origin: 'https://attacker.example.test'}, body: '{"messages":[{"role":"user","content":"x"}]}'});
      expect(res.status).toBe(403);
      expect(mock.log).toHaveLength(0);
    } finally {
      await mock.stop();
    }
  });
});

describe('a failed emulator snapshot', () => {
  it('says the emulator is gone instead of an empty reason', async () => {
    const {snapshotFailure} = await import('./stand/states.ts');
    const gone = {devices: async () => []};
    expect(await snapshotFailure(gone as never, 'emulator-5554', {stdout: '', stderr: '', code: 1})).toMatch(/emulator-5554 is gone .*boot it again/);
    const there = {devices: async () => [{serial: 'emulator-5554', state: 'device'}]};
    expect(await snapshotFailure(there as never, 'emulator-5554', {stdout: '', stderr: '', code: 1})).toBe('adb exited with 1 and said nothing');
    expect(await snapshotFailure(there as never, 'emulator-5554', {stdout: 'KO: no space', stderr: ''})).toBe('KO: no space');
  });
});

describe('a restored emulator', () => {
  const store = async (dir: string) => {
    const {StateStore} = await import('./stand/states.ts');
    const s = new StateStore({root: dir, stateDir: dir});
    fs.mkdirSync(path.join(dir, 'states'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'states', 's1.json'), JSON.stringify({name: 's1', savedAt: 0, device: 'emulator-5554', avd: 'Pixel', backend: false}));
    return s;
  };

  it('is a restore only once adb reaches it again, and an offline one is reported', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-state-'));
    const calls: string[] = [];
    let state = 'offline';
    const android = {
      adb: async (args: string[]) => {
        calls.push(args.join(' '));
        return {stdout: args[0] === 'emu' ? 'OK' : '', stderr: '', code: 0};
      },
      devices: async () => [{serial: 'emulator-5554', state}],
    };
    const s = await store(dir);
    const {emulatorSnapshot} = await import('./stand/states.ts');
    const emulator = emulatorSnapshot(android as never, 'emulator-5554', 'Pixel', 300);
    await expect(s.restore('s1', emulator)).rejects.toThrow(/stayed offline in adb .* boot it again/);
    expect(calls).toContain('reconnect offline');
    state = 'device';
    await expect(s.restore('s1', emulator)).resolves.toMatchObject({name: 's1'});
  });
});

describe('named states', () => {
  it("save and bring back the backend and the device's side, backend first", async () => {
    const {StateStore} = await import('./stand/states.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-states-'));
    const order: string[] = [];
    const store = new StateStore(
      {root, stateDir: path.join(root, '.pitbox')},
      // `{file}` arrives quoted for the shell, so it is an argument, not part of the script: a Windows path quoted
      // inside a JS string literal breaks it.
      {save: `node -e "require('fs').writeFileSync(process.argv[1], '7')" {file}`, restore: `node -e "require('fs').writeFileSync('restored', require('fs').readFileSync(process.argv[1]))" {file}`},
    );
    const device = {
      id: 'AAA',
      label: 'iPhone',
      kind: 'app-data' as const,
      save: async (n: string) => void order.push(`save ${n}`),
      load: async (n: string) => void order.push(`load ${n}`),
      remove: async (n: string) => void order.push(`remove ${n}`),
    };
    const info = await store.save('signed-in', device);
    expect(info).toMatchObject({name: 'signed-in', device: 'AAA', avd: 'iPhone', backend: true, kind: 'app-data'});
    await store.restore('signed-in', device);
    expect(fs.readFileSync(path.join(root, 'restored'), 'utf8')).toBe('7');
    await expect(store.restore('signed-in', {...device, id: 'BBB'})).rejects.toThrow(/boot or connect that device first/);
    await store.remove('signed-in', device);
    expect(order).toEqual(['save pitbox-signed-in', 'load pitbox-signed-in', 'remove pitbox-signed-in']);
    expect(store.list()).toEqual([]);
  });

  it('migrate the backend after every restore, so a dump older than the code does not take migrations back', async () => {
    const {StateStore} = await import('./stand/states.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-states-'));
    const log = path.join(root, 'log');
    // The commands run in the project's root, so a relative file needs no quoting on any shell.
    const append = (word: string) => `node -e "require('fs').appendFileSync('log', '${word} ')"`;
    const store = new StateStore({root, stateDir: path.join(root, '.pitbox')}, {save: 'node -e 0', restore: append('restore'), migrate: append('migrate')});
    await store.save('clean', undefined);
    await store.restore('clean', undefined);
    expect(fs.readFileSync(log, 'utf8')).toBe('restore migrate ');
    const failing = new StateStore({root, stateDir: path.join(root, '.pitbox')}, {save: 'node -e 0', restore: 'node -e 0', migrate: 'node -e "process.exit(3)"'});
    await expect(failing.restore('clean', undefined)).rejects.toThrow(/state migrate command failed \(exit 3\)/);
  });

  it('empty a browser when the state brought back has no device side, and leave a device without reset alone', async () => {
    const {StateStore} = await import('./stand/states.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-states-'));
    const store = new StateStore({root, stateDir: path.join(root, '.pitbox')}, {save: 'node -e 0', restore: 'node -e 0'});
    await store.save('clean', undefined);
    const order: string[] = [];
    const device = {
      id: 'web:app',
      kind: 'app-data' as const,
      save: async (n: string) => void order.push(`save ${n}`),
      load: async (n: string) => void order.push(`load ${n}`),
      remove: async (n: string) => void order.push(`remove ${n}`),
    };
    await store.restore('clean', {...device, reset: async () => void order.push('reset')});
    await store.restore('clean', device);
    expect(order).toEqual(['reset']);
  });

  it("keep an android phone's side as a tar of the app's data, read and written through run-as", async () => {
    const {androidAppData} = await import('./stand/states.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-appdata-'));
    const calls: string[] = [];
    let relaunched = 0;
    const android = {
      adb: async (args: string[]) => {
        calls.push(args.join(' '));
        if (args[0] === 'exec-out') return {code: 0, stdout: '', stderr: '', buffer: Buffer.from('TAR')};
        if (args[1]?.includes('ls -A')) return {code: 0, stdout: 'files\r\nshared_prefs\r\n', stderr: ''};
        return {code: 0, stdout: '', stderr: ''};
      },
      shell: async (_serial: string, cmd: string) => (calls.push(cmd), cmd.startsWith('pidof') ? '123\n' : ''),
    };
    const snap = androidAppData(android as never, '0123abcd', 'com.example.app', dir, 'Phone', async () => relaunched++);
    await snap.save('pitbox-s');
    expect(fs.readFileSync(path.join(dir, 'pitbox-s.tar'), 'utf8')).toBe('TAR');
    expect(calls).toContain("exec-out run-as com.example.app tar -cf - 'files' 'shared_prefs'");
    expect(relaunched).toBe(1);
    calls.length = 0;
    await snap.load('pitbox-s');
    expect(calls[0]).toBe('am force-stop com.example.app');
    expect(calls.some(c => c.startsWith('push '))).toBe(true);
    expect(calls).toContain('shell cat /data/local/tmp/pitbox-state-com.example.app.tar | run-as com.example.app tar -xf -');
    expect(calls.at(-1)).toBe('shell rm -f /data/local/tmp/pitbox-state-com.example.app.tar');

    const release = {...android, adb: async () => ({code: 1, stdout: '', stderr: "run-as: package not debuggable: com.example.app"})};
    await expect(androidAppData(release as never, '0123abcd', 'com.example.app', dir).save('pitbox-r')).rejects.toThrow(/takes a debug build/);
  });
});

describe('a service started for the stand', () => {
  it('writes its output into the log and reports its exit code (on Windows through the hidden wrapper)', {timeout: 60_000}, async () => {
    const {startService} = await import('./util/proc.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-svc-'));
    const logFile = path.join(dir, 'svc.log');
    const child = await startService(`node -e "console.log(process.env.GREETING); process.exit(3)"`, {cwd: dir, env: {GREETING: 'hello from the service'}, logFile});
    const code = await new Promise(r => child.on('exit', c => r(c)));
    expect(code).toBe(3);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('hello from the service');
  });
});
