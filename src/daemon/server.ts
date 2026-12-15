// The daemon: one per project, HTTP RPC on loopback with a random token, discovered through
// `.pitbox/daemon.json`. It keeps services, actors, mocks and port forwards alive between agent sessions, and goes
// when the whole stand goes down (afterDown) or on `pitbox daemon stop`, closing the browsers it started.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {Engine} from './engine.ts';
import {daemonAnswers, resolveProject} from './client.ts';
import {takeOver} from './siblings.ts';
import {reapOrphanBrowsers} from '../drivers/web/orphans.ts';
import {withLockAsync} from '../lease/lease.ts';
import {tokenMatches} from '../util/net.ts';
import {IDLE_MS, watchLoop} from './activity.ts';
import {CALLER_HEADER, DAEMON_ACTIVITY, DAEMON_STOP, daemonFile, VERSION, VERSION_HEADER, type DaemonInfo} from './info.ts';
import {writeWhole} from '../util/files.ts';
import type {StandCaller} from '../stand/services.ts';

export {DAEMON_STOP, daemonFile, VERSION, type DaemonInfo};





/**
 * One daemon per config: refused while the daemon in the daemon file answers; the other daemons of the config that
 * have run past their start — unreachable, their file overwritten — are stopped first, so this one adopts their device
 * leases (siblings.ts). Runs under the config's start lock (serve), so two daemons starting at once never judge each
 * other unreachable: the second waits, then finds the first answering.
 */
const onlyDaemon = async (file: string, stateDir: string) => {
  let listed: DaemonInfo | undefined;
  try {
    listed = JSON.parse(fs.readFileSync(daemonFile(stateDir), 'utf8')) as DaemonInfo;
  } catch {
    listed = undefined;
  }
  const reachable = listed && listed.pid !== process.pid && (await daemonAnswers(listed)) ? listed.pid : undefined;
  const r = await takeOver(file, reachable);
  if (r.refuse) throw new Error(r.refuse);
  const stamp = new Date().toISOString();
  if (r.stopped.length) process.stderr.write(`${stamp} stopped ${r.stopped.length} other daemon${r.stopped.length > 1 ? 's' : ''} of this config nobody could reach: pid ${r.stopped.join(', ')}\n`);
  if (r.left.length) process.stderr.write(`${stamp} another daemon of this config did not stop on SIGTERM: pid ${r.left.join(', ')}\n`);
  if (r.starting.length) process.stderr.write(`${stamp} another daemon of this config is still starting, left alone: pid ${r.starting.join(', ')}\n`);
};

/** The caller's session from its header; undefined from an older client, which sends none. */
export const parseCaller = (header: string | string[] | undefined): StandCaller | undefined => {
  if (typeof header !== 'string') return undefined;
  try {
    const c = JSON.parse(decodeURIComponent(header)) as {session?: unknown; pid?: unknown};
    return {...(typeof c.session === 'string' && c.session ? {session: c.session} : {}), ...(typeof c.pid === 'number' ? {pid: c.pid} : {})};
  } catch {
    return undefined;
  }
};

/**
 * What the daemon does after a `down`: `stopping` when the whole stand went down (no services named) — services are
 * stopped and devices given back, so nothing is left for it to keep warm; kept, saying why, while another session's
 * call still runs in it or the caller asked to keep it (`keepDaemon`); undefined for a `down` of named services.
 */
export const afterDown = (params: Record<string, unknown>, otherCalls: number): string | undefined => {
  const named = Array.isArray(params.services) && params.services.length > 0;
  if (named) return undefined;
  if (params.keepDaemon === true) return 'kept (asked to)';
  if (otherCalls > 0) return `kept: ${otherCalls} call${otherCalls > 1 ? 's' : ''} of another session still running in it; \`pitbox daemon stop\` (stand action=stop) ends it`;
  return 'stopping';
};

/**
 * How long a daemon's stop may take before it exits anyway: one that keeps its devices (a signal, a restart) has
 * only its own processes to end; one that gives them back shuts down the devices it booted, which takes longer,
 * and stays under the client's wait for it (stop.ts). Settable for tests.
 */
export const shutdownTiming = {keepMs: 15_000, releaseMs: 100_000};

/** Runs a stop's work up to `ms`; says `late` when it ran out, and the stop goes on to exit all the same. */
export const stopWithin = async (work: Promise<unknown>, ms: number): Promise<'done' | 'late'> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.then(() => 'done' as const, () => 'done' as const), new Promise<'late'>(r => (timer = setTimeout(() => r('late'), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/** Calls the daemon's log leaves out: the clients' own checks, every few seconds. */
const UNLOGGED = new Set(['ping', DAEMON_ACTIVITY]);

/** How long a daemon waits for another one of its config to finish starting before it gives up. */
const START_LOCK_WAIT_MS = 90_000;

export const serve = async (configFile?: string) => {
  const project = resolveProject({config: configFile});
  fs.mkdirSync(project.stateDir, {recursive: true});
  // From the check for other daemons until this one's daemon file is written, one start of the config at a time.
  // Not the clients' `daemon` lock: a client holds that while it waits for the daemon it spawned to answer.
  await withLockAsync(path.join(project.stateDir, 'daemon-start'), () => start(configFile, project), START_LOCK_WAIT_MS);
};

const start = async (configFile: string | undefined, project: {file: string; stateDir: string}) => {
  await onlyDaemon(project.file, project.stateDir);
  // Browsers an earlier daemon of this project started and left running when it died without stopping.
  const reaped = await reapOrphanBrowsers(project.stateDir).catch(() => []);
  if (reaped.length) process.stderr.write(`${new Date().toISOString()} closed ${reaped.length} browser${reaped.length > 1 ? 's' : ''} an earlier daemon of this project left running: pid ${reaped.join(', ')}\n`);
  const engine = await Engine.create(configFile);
  const {stateDir, root, file} = engine.loaded;
  fs.mkdirSync(stateDir, {recursive: true});
  const gitignore = path.join(stateDir, '.gitignore');
  if (!fs.existsSync(gitignore)) fs.writeFileSync(gitignore, '*\n');
  const token = crypto.randomBytes(24).toString('hex');
  const stamp = () => new Date().toISOString();
  const log = (line: string) => void process.stderr.write(`${stamp()} ${line}\n`);
  // Each run's steps go to the log: a run that hangs shows the step it hangs on.
  engine.logTo(log);

  let shuttingDown = false;
  /**
   * `release`: give the devices back (an explicit stop); any other exit hands them to the next daemon. Bounded: a
   * device or a process that does not stop holds the exit up only to the deadline, and a second signal exits at once.
   */
  const shutdown = async (code = 0, release = false, why = 'stop') => {
    if (shuttingDown) {
      if (why.startsWith('SIG')) {
        log(`${why} again while stopping: exiting now`);
        process.exit(code);
      }
      return;
    }
    shuttingDown = true;
    const ms = release ? shutdownTiming.releaseMs : shutdownTiming.keepMs;
    log(`stopping (${why}${release ? ', giving the devices back' : ''})${engine.activity.running() ? `; under way: ${engine.activity.running()}` : ''}`);
    if ((await stopWithin(engine.stopAll({release}), ms)) === 'late') log(`the stop did not finish in ${ms / 1000} s: exiting anyway`);
    try {
      const info = JSON.parse(fs.readFileSync(daemonFile(stateDir), 'utf8')) as DaemonInfo;
      if (info.pid === process.pid) fs.unlinkSync(daemonFile(stateDir));
    } catch {
      // already gone
    }
    process.exit(code);
  };

  const server = http.createServer(async (req, res) => {
    if (!tokenMatches(req.headers['x-pitbox-token'], token)) {
      res.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let method = '';
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {method: string; params?: Record<string, unknown>};
      method = body.method;
      // Answered here, past the engine (no config reload, no queue): a client tells a busy daemon from a hung one by it.
      if (method === 'ping') {
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: true, result: {pid: process.pid, root, config: file}}));
        return;
      }
      if (method === DAEMON_ACTIVITY) {
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: true, result: engine.activity.report()}));
        return;
      }
      if (method === DAEMON_STOP) {
        // `pitbox daemon stop|restart` always stops it. Any other stop is a client of another version replacing the
        // daemon — an older pitbox sends no params at all — and waits until no session is at work here.
        const busy = body.params?.by === 'user' ? undefined : engine.activity.busy();
        if (busy) {
          const error = `pitbox daemon ${process.pid} (version ${VERSION}) is in use (${busy}): it is not replaced by another version while a session works with it; it may be once idle for ${IDLE_MS / 60_000} min, or now with \`pitbox daemon restart\``;
          res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: false, error}));
          process.stderr.write(`${new Date().toISOString()} refused a stop from a client of version ${req.headers[VERSION_HEADER] ?? 'unknown'}: ${busy}\n`);
          return;
        }
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: true, result: {stopping: true}}));
        // Only a stop that asks for it gives the devices back: an older client's upgrade restart sends no params.
        const release = body.params?.release === true;
        setTimeout(() => void shutdown(0, release, `asked by a client of version ${req.headers[VERSION_HEADER] ?? 'unknown'}`), 50);
        return;
      }
      const header = req.headers[VERSION_HEADER];
      const done = engine.activity.begin(method, typeof header === 'string' ? header : undefined);
      const logged = !UNLOGGED.has(method);
      const t0 = Date.now();
      if (logged) log(`${method} started`);
      let result: unknown;
      // The client gone before its answer (its process ended, Ctrl-C, its own timeout): a boot under way for it is
      // cancelled, never left running with no lease (Engine.call).
      const gone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) gone.abort(new Error('the client that asked for it went away'));
      });
      try {
        result = await engine.call(method, body.params ?? {}, parseCaller(req.headers[CALLER_HEADER]), gone.signal);
        if (logged) log(`${method} done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      } catch (e) {
        if (logged) log(`${method} failed after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${String((e as Error)?.message ?? e).split('\n')[0]}`);
        throw e;
      } finally {
        done();
      }
      // The whole stand down leaves the daemon nothing to keep: it goes too, with the browsers it started.
      const after = method === 'down' ? afterDown(body.params ?? {}, engine.activity.report().inFlight) : undefined;
      if (after) result = {...(result as object), daemon: after};
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: true, result}));
      if (after === 'stopping') setTimeout(() => void shutdown(0, true, 'the whole stand went down'), 50);
    } catch (e) {
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: false, error: (e as Error).message}));
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('daemon failed to listen');
  const info: DaemonInfo = {pid: process.pid, port: address.port, token, config: file, root, startedAt: Date.now(), version: VERSION};
  // It holds the token: readable by this user only.
  writeWhole(daemonFile(stateDir), JSON.stringify(info, null, 2), {mode: 0o600});
  engine.startWatching();
  watchLoop(log, () => engine.activity.running());
  // A stray rejection in one request must not take the stand down with it; it goes to the log instead.
  process.on('uncaughtException', e => process.stderr.write(`${stamp()} uncaught: ${e.stack ?? e}
`));
  process.on('unhandledRejection', e => process.stderr.write(`${stamp()} unhandled rejection: ${(e as Error)?.stack ?? e}
`));
  process.on('exit', code => {
    engine.restoreMicInputSync();
    process.stderr.write(`${stamp()} daemon exiting with ${code}
`);
  });
  process.on('SIGINT', () => void shutdown(0, false, 'SIGINT'));
  process.on('SIGTERM', () => void shutdown(0, false, 'SIGTERM'));
  process.stdout.write(`pitbox daemon ${process.pid} on 127.0.0.1:${address.port} for ${root}\n`);
};
