// Services of the stand: started in dependency order, adopted when something of this project already answers the
// probe, supervised, logged to files, stopped as whole process trees.

import fs from 'node:fs';
import path from 'node:path';
import type {ServiceConfig} from '../config/schema.ts';
import {asArray} from '../config/schema.ts';
import {portListener, withinFolder} from '../util/net.ts';
import {isAlive, killTreeAndWait, liveTree, run, runShell, startService, STOP_GRACE_MS, stopTreeAndWait, type ServiceProcess} from '../util/proc.ts';
import {tailLines} from '../util/text.ts';
import {checkStack, composeTarget, startServices, stopServices, type ComposeTarget, type StackVerdict} from './compose.ts';
import {checkProbe, localProbePort, waitForProbe, type ProbeResult} from './health.ts';
import {rotateLog, writeWhole} from '../util/files.ts';
import {sessionLabel} from '../lease/devices.ts';
import {processStart, sameSession, staleReason, type Holder} from '../lease/lease.ts';

export type ServiceStatus = 'stopped' | 'starting' | 'up' | 'external' | 'down' | 'failed';

export type ServiceState = {
  name: string;
  status: ServiceStatus;
  /** Set when pitbox started the process itself. */
  pid?: number;
  startedAt?: number;
  /** Probe or failure detail. */
  detail?: string;
  /** How long the last start took until healthy, ms. */
  startMs?: number;
  /** Started by a command that exited after launching it in the background (pitbox has no pid). */
  detached?: boolean;
  /**
   * For a start command that runs `docker compose up`: the services of the stack that were not running when this
   * stand came up, which pitbox started — `down` stops these and no others.
   */
  own?: string[];
  /**
   * The services of the stack that already ran when this stand came up: never stopped by `down`. Empty when pitbox
   * started the whole stack (`down` then runs the `stop` command); unset in a record of an older pitbox.
   */
  kept?: string[];
  /** Said by a `down` that left the service running: why (not this stand's, another session's). */
  note?: string;
  expose: number[];
};

/** How a stand action is asked: `force` stops a service named outright though this stand did not start it. */
export type StandAsk = {force?: boolean; caller?: StandCaller};

const FORCE_HINT = 'force=true (--force) stops it';

/**
 * Who asks the stand for something: the session's own name (`PITBOX_SESSION`) and, when the session lives as one
 * process (the MCP server), that process. Sent by the client with every call.
 */
export type StandCaller = {session?: string; pid?: number};

/**
 * The session that started a service, as device leases know one (lease.ts): alive while its process runs, or — a
 * session with no process of its own, the command line — while it calls the daemon within `SESSION_TTL_MS`, the
 * default life of a shell lease.
 */
type StartedBy = Holder & {heartbeat: number; ttlMs: number};

export const SESSION_TTL_MS = 30 * 60_000;

type Saved = {pid?: number; startedAt: number; detached?: boolean; own?: string[]; kept?: string[]; by?: StartedBy};

const who = (by: StartedBy) => `session "${by.label}"${by.pid ? ` (pid ${by.pid})` : ''}`;

/**
 * What a stand's record proves it started of a compose stack: all of it (`whole`), some services (`part`, an older
 * record without `kept` too), or nothing it can show (`unknown`: a record of an older pitbox, which ran the start
 * command over containers already running as well).
 */
const claimOf = (s: Pick<ServiceState, 'own' | 'kept'>): 'whole' | 'part' | 'unknown' =>
  s.own === undefined ? 'unknown' : s.kept !== undefined && !s.kept.length ? 'whole' : 'part';

/** A service's health: its probe joined with the compose stack its start command brings up. */
type Check = ProbeResult & {stack?: StackVerdict};

export type StandContext = {root: string; stateDir: string; shell?: string; env?: NodeJS.ProcessEnv};

/** Dependency order for the requested services (dependencies first); throws on unknown names and cycles. */
export const orderServices = (services: Record<string, ServiceConfig>, requested: string[]): string[] => {
  const out: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (name: string, chain: string[]) => {
    const svc = services[name];
    if (!svc) throw new Error(`unknown service: ${name}${chain.length ? ` (needed by ${chain[chain.length - 1]})` : ''}`);
    const s = state.get(name);
    if (s === 'done') return;
    if (s === 'visiting') throw new Error(`dependency cycle: ${[...chain, name].join(' → ')}`);
    state.set(name, 'visiting');
    for (const dep of svc.dependsOn ?? []) visit(dep, [...chain, name]);
    state.set(name, 'done');
    out.push(name);
  };
  for (const name of requested) visit(name, []);
  return out;
};

/**
 * What stopping `names` takes: those services and everything that depends on them, dependents first.
 * Their own dependencies keep running — stopping the API must not stop the database.
 */
export const stopOrder = (services: Record<string, ServiceConfig>, names: string[]): string[] => {
  for (const n of names) if (!services[n]) throw new Error(`unknown service: ${n}`);
  const affected = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, svc] of Object.entries(services)) {
      if (!affected.has(name) && (svc.dependsOn ?? []).some(d => affected.has(d))) {
        affected.add(name);
        grew = true;
      }
    }
  }
  return orderServices(services, [...affected]).filter(n => affected.has(n)).reverse();
};

/**
 * What restarting `names` starts again: those services, and every dependent that stopping them took down
 * while it was running. A dependent that was not running stays down.
 */
export const restartOrder = (services: Record<string, ServiceConfig>, names: string[], running: Set<string>): string[] =>
  stopOrder(services, names).filter(n => names.includes(n) || running.has(n)).reverse();

/** The repository a folder belongs to (the nearest parent with `.git`), or the folder itself outside one. */
export const projectRoot = (dir: string): string => {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return path.resolve(dir);
  }
};

/**
 * Processes that listen for a container or VM runtime (Docker Desktop, Colima/Lima, OrbStack, Podman, an `ssh -L`
 * tunnel). Their folder is wherever the runtime was started, which says nothing about whose container answers.
 */
const PORT_FORWARDER = /^(com\.docker\..*|docker.*|vpnkit.*|limactl|lima.*|ssh|colima|orbstack.*|gvproxy|vfkit|krunkit|podman.*|qemu-system-.*|rancher.*|rd-.*)$/i;

export const isPortForwarder = (command: string): boolean => PORT_FORWARDER.test(path.basename(command.trim()));

const processCommand = async (pid: number): Promise<{name: string; args: string}> => {
  const [name, args] = await Promise.all([run('ps', ['-o', 'comm=', '-p', String(pid)], {timeoutMs: 5000}), run('ps', ['-o', 'args=', '-p', String(pid)], {timeoutMs: 5000})]);
  const full = args.stdout.trim();
  return {name: name.stdout.trim(), args: full.length > 100 ? `${full.slice(0, 97)}...` : full};
};


/**
 * Whether `pid` still names the process pitbox started at `startedAt`. After a reboot the saved pid can belong to
 * another program, started later: its group is not the service's to kill. Spawned right after `startedAt`, so its
 * start lies within seconds of it (the system keeps whole seconds); true where the system cannot tell (Windows).
 */
export const startedThen = (pid: number, startedAt: number | undefined): boolean => {
  if (!startedAt) return true;
  const start = processStart(pid);
  return start === undefined || (start >= Math.floor(startedAt / 1000) - 3 && start <= startedAt / 1000 + 30);
};
export class ServiceManager {
  readonly #ctx: StandContext;
  #services: Record<string, ServiceConfig>;
  readonly #children = new Map<string, ServiceProcess>();
  readonly #state = new Map<string, ServiceState>();
  readonly #pidFile: string;
  /** Services whose record of a start came from an earlier daemon, not from a start of this one. */
  readonly #recovered = new Set<string>();
  /** The session that started each service this stand has a record of. */
  readonly #by = new Map<string, StartedBy>();
  #savedBeat = 0;

  constructor(ctx: StandContext, services: Record<string, ServiceConfig>) {
    this.#ctx = ctx;
    this.#services = services;
    this.#pidFile = path.join(ctx.stateDir, 'pids.json');
    fs.mkdirSync(this.logDir, {recursive: true});
    this.#recoverPids();
  }

  get logDir() {
    return path.join(this.#ctx.stateDir, 'logs');
  }

  logFile(name: string) {
    return path.join(this.logDir, `${name}.log`);
  }

  /** Swaps in a reloaded config; running processes are kept. */
  setServices(services: Record<string, ServiceConfig>) {
    this.#services = services;
  }

  names() {
    return Object.keys(this.#services);
  }

  /** A service as the stand runs it: the config's, or one the engine adds (the dev server). */
  definition(name: string): ServiceConfig | undefined {
    return this.#services[name];
  }

  #cwd(svc: ServiceConfig) {
    return svc.cwd ? path.resolve(this.#ctx.root, svc.cwd) : this.#ctx.root;
  }

  /**
   * Who answers a service's probe when it is a process from another project: one whose working folder is neither in
   * the service's `cwd` nor in this project's repository. Adopting it as `external` would point this stand — and the
   * devices behind it — at another project's server. Undefined when the holder is this project's, cannot be told
   * (Windows, a probe without a local port), or is a container runtime's forwarder. A service without `start` is one
   * pitbox only watches: whatever answers is what it asked for.
   */
  async #foreignHolder(svc: ServiceConfig): Promise<string | undefined> {
    if (!svc.start) return undefined;
    const port = localProbePort(svc.health);
    if (!port) return undefined;
    const owner = await portListener(port);
    if (!owner?.cwd || owner.cwd === '/') return undefined;
    if (withinFolder(owner.cwd, this.#cwd(svc)) || withinFolder(owner.cwd, projectRoot(this.#ctx.root))) return undefined;
    const cmd = await processCommand(owner.pid);
    if (isPortForwarder(cmd.name)) return undefined;
    return `port ${port} held by pid ${owner.pid} ${cmd.args || cmd.name || '?'} (cwd ${owner.cwd}) from another project — not adopted; give this stand its own port, or stop that process`;
  }

  #recoverPids() {
    try {
      const pids = JSON.parse(fs.readFileSync(this.#pidFile, 'utf8')) as Record<string, Saved>;
      for (const [name, {pid, startedAt, detached, own, kept, by}] of Object.entries(pids)) {
        if (this.#services[name]) {
          this.#state.set(name, {name, status: 'up', pid, startedAt, detached, own, kept, expose: asArray(this.#services[name].expose), detail: 'recovered'});
          this.#recovered.add(name);
          if (by) this.#by.set(name, by);
        }
      }
    } catch {
      // no state yet
    }
  }

  /** Whether a process pitbox started for this service is still running (its tree, on Windows). */
  async #owned(known: ServiceState | undefined): Promise<boolean> {
    if (!known) return false;
    if (known.detached) return true;
    if (known.pid === undefined) return false;
    return startedThen(known.pid, known.startedAt) && (await liveTree(known.pid, known.startedAt ?? 0)).length > 0;
  }

  #savePids() {
    const pids: Record<string, Saved> = {};
    for (const s of this.#state.values()) {
      if (!s.startedAt || (s.status !== 'up' && s.status !== 'starting')) continue;
      const by = this.#by.get(s.name);
      const claim = {...(s.own ? {own: s.own} : {}), ...(s.kept ? {kept: s.kept} : {}), ...(by ? {by} : {})};
      if (s.pid) pids[s.name] = {pid: s.pid, startedAt: s.startedAt, ...claim};
      else if (s.detached) pids[s.name] = {startedAt: s.startedAt, detached: true, ...claim};
    }
    fs.mkdirSync(this.#ctx.stateDir, {recursive: true});
    writeWhole(this.#pidFile, JSON.stringify(pids, null, 2));
  }

  /** The session a caller is of, as it would start a service now. */
  #holder(c: StandCaller = {}): StartedBy {
    const root = this.#ctx.root;
    const pid = c.pid && Number.isInteger(c.pid) && c.pid > 0 ? c.pid : undefined;
    const session = c.session?.trim() || undefined;
    return {owner: `stand:${root}`, label: sessionLabel(root, {PITBOX_SESSION: session}), root, ...(session ? {session} : {}), ...(pid ? {pid, pidStart: processStart(pid)} : {}), heartbeat: Date.now(), ttlMs: SESSION_TTL_MS};
  }

  /**
   * A call of a session to the daemon: the services it started and that still count as its own are renewed — never a
   * record whose session had already gone, which a call of a session of the same name does not bring back.
   */
  seen(caller: StandCaller = {}) {
    const me = this.#holder(caller);
    for (const [name, by] of this.#by) {
      if (!sameSession(by, me) || staleReason(by)) continue;
      this.#by.set(name, {...by, heartbeat: me.heartbeat, ...(me.pid ? {pid: me.pid, pidStart: me.pidStart} : {})});
    }
    // Written at most once a minute: a heartbeat is minutes long.
    if (this.#by.size && me.heartbeat - this.#savedBeat > 60_000) {
      this.#savedBeat = me.heartbeat;
      this.#savePids();
    }
  }

  #set(name: string, patch: Partial<ServiceState>) {
    const svc = this.#services[name];
    const prev = this.#state.get(name) ?? {name, status: 'stopped' as const, expose: asArray(svc?.expose)};
    const next = {...prev, ...patch, name, expose: asArray(svc?.expose)};
    this.#state.set(name, next);
    return next;
  }

  async status(): Promise<ServiceState[]> {
    return Promise.all(
      this.names().map(async name => {
        const svc = this.#services[name]!;
        const known = this.#state.get(name);
        if (known?.status === 'starting') return known;
        const ours = await this.#owned(known);
        const probe = await this.#check(svc);
        if (!probe) {
          return this.#set(name, ours ? {status: 'up', detail: 'running (no probe)'} : {status: 'stopped', pid: undefined, detail: svc.start ? undefined : 'no probe, no start'});
        }
        if (probe.ok && !ours) {
          const foreign = await this.#foreignHolder(svc);
          if (foreign) return this.#set(name, {status: 'failed', pid: undefined, detail: foreign});
        }
        if (probe.ok) return this.#set(name, {status: ours ? 'up' : 'external', detail: probe.detail, ...(ours ? {} : {pid: undefined})});
        if (ours) return this.#set(name, {status: 'down', detail: known?.detached ? `probe failing: ${probe.detail}` : `process alive, probe failing: ${probe.detail}`});
        return this.#set(name, {status: known?.status === 'failed' ? 'failed' : 'stopped', pid: undefined, detail: known?.status === 'failed' ? known.detail : probe.detail});
      }),
    );
  }

  /** Brings services up (all autostart ones when `names` is empty), dependencies first. */
  async up(names: string[] = [], ask: StandAsk = {}): Promise<ServiceState[]> {
    const me = this.#holder(ask.caller);
    const requested = names.length ? names : this.names().filter(n => this.#services[n]!.autostart !== false);
    const order = orderServices(this.#services, requested);
    const results: ServiceState[] = [];
    // A failed service blocks only what depends on it (through any chain); the rest still comes up. The order
    // has dependencies first, so a blocked dependency is known before its dependents.
    const blocked = new Map<string, string>();
    for (const name of order) {
      const cause = (this.#services[name]!.dependsOn ?? []).map(d => blocked.get(d)).find(c => c !== undefined);
      if (cause !== undefined) {
        blocked.set(name, cause);
        results.push(this.#set(name, {status: 'stopped', detail: `skipped: ${cause} failed`}));
        continue;
      }
      const result = await this.#upOne(name, me);
      results.push(result);
      if (result.status === 'failed' || result.status === 'down') blocked.set(name, name);
    }
    return results;
  }

  async #upOne(name: string, me: StartedBy): Promise<ServiceState> {
    const svc = this.#services[name]!;
    const cwd = this.#cwd(svc);
    let known = this.#state.get(name);
    const by = this.#by.get(name);
    const recovered = this.#recovered.delete(name);
    if (known?.startedAt !== undefined && (known.detached || known.pid !== undefined)) {
      const live = by !== undefined && !staleReason(by);
      const mine = by !== undefined && sameSession(by, me);
      if (live && !mine) {
        // Another session started it and is still at work: neither taken nor started again by this one.
        const st = (await this.status()).find(s => s.name === name)!;
        return {...st, note: `started by ${who(by)}, still at work: left to it`};
      }
      if (!live && known.detached && (recovered || !mine)) {
        // A start in the background whose session is gone (an earlier stand that never went down; a record of an older
        // pitbox): what runs of it now ran before this stand came up, and is not this stand's to stop at `down`.
        known = this.#set(name, {status: 'stopped', pid: undefined, startedAt: undefined, detached: false, own: undefined, kept: undefined, detail: undefined});
        this.#by.delete(name);
        this.#savePids();
      } else {
        // This session's own, or a process pitbox started for a session that is gone: this one takes it over.
        this.#by.set(name, me);
      }
    }
    const target = composeTarget(svc.start, cwd);
    const first = await this.#check(svc);
    let claim: Pick<ServiceState, 'own' | 'kept'> = {own: undefined, kept: undefined};
    if (first) {
      const ours = await this.#owned(known);
      if (first.ok) {
        const foreign = ours ? undefined : await this.#foreignHolder(svc);
        if (foreign) return this.#set(name, {status: 'failed', pid: undefined, detail: foreign});
        return this.#set(name, {status: ours ? 'up' : 'external', detail: first.detail});
      }
      // Part of the stack runs and this stand did not start all of it: the start command is never run over it — it is
      // the product's own `docker compose up`, which recreates a running container whose config changed. Only what is
      // down comes up (`--no-recreate`), and the rest stays as it is.
      const whole = ours && known !== undefined && claimOf(known) === 'whole';
      if (target && first.stack?.running.length && !whole) {
        if (first.stack.down.length) return this.#upMissing(name, svc, target, first.stack, ours ? known?.own : undefined, me);
        return this.#runningStack(name, svc, ours);
      }
      // The start command runs over a stack none of which runs, or one this stand started whole: all of it is its own.
      if (target && first.stack) claim = {own: [...new Set([...(whole ? (known?.own ?? []) : []), ...first.stack.down])], kept: []};
    } else if (known?.pid !== undefined && isAlive(known.pid)) {
      return this.#set(name, {status: 'up', detail: 'running (no probe)'});
    }
    if (!svc.start) {
      return this.#set(name, {status: 'failed', detail: `not answering (${svc.health ?? 'no probe'}) and no start command`});
    }
    // A `docker compose up` attached to its containers stops every one of them when it is ended — those it found running
    // too: pitbox cannot end it and stop only what it started, so it does not run one.
    if (target && !target.detach) {
      return this.#set(name, {status: 'failed', detail: 'its start runs `docker compose up` in the foreground, which stops every container it attached to when it is ended, those it found running too: add -d (or --wait) to it'});
    }

    const logFile = this.logFile(name);
    rotateLog(logFile);
    fs.appendFileSync(logFile, `\n--- pitbox start ${new Date().toISOString()} :: ${svc.start}\n`);
    // The child writes straight into the log file. Piping through the daemon would tie the service to it: once
    // the daemon exits, the next write hits a closed pipe and the service dies of EPIPE.
    const t0 = Date.now();
    let child: Awaited<ReturnType<typeof startService>>;
    try {
      child = await startService(svc.start, {cwd, env: {...this.#ctx.env, ...svc.env, FORCE_COLOR: '0'}, logFile, shell: this.#ctx.shell});
    } catch (e) {
      // Windows starts it through CreateProcess, which refuses at once (its folder gone): the service fails with why.
      fs.appendFileSync(logFile, `--- pitbox: ${(e as Error).message}\n`);
      return this.#failed(name, `could not start: ${(e as Error).message}`);
    }
    const log = {write: (line: string) => fs.appendFileSync(logFile, line)};
    // A start command that exits with 0 launched something in the background (`docker compose up -d`): keep
    // waiting for the probe. Any other exit before the service is healthy is a failure.
    let failedExit: string | undefined;
    let detachedStart = false;
    let ended = false;
    let exited!: () => void;
    const exit = new Promise<void>(r => (exited = r));
    child.on('exit', (code, signal) => {
      ended = true;
      exited();
      const how = `exited with ${signal ?? code}`;
      log.write(`--- pitbox: process ${how}\n`);
      this.#children.delete(name);
      const cur = this.#state.get(name);
      const starting = cur?.status === 'starting';
      // The command may also exit after the probe has already passed (`docker compose up -d` returns once its
      // containers run): the service is still the one pitbox started, now without a pid.
      const upByThis = cur?.status === 'up' && cur.pid === child.pid;
      if ((starting || upByThis) && code === 0 && first) {
        detachedStart = true;
        this.#set(name, {pid: undefined, detached: true});
        this.#savePids();
        return;
      }
      if (starting) failedExit = how;
      if (cur && cur.pid === child.pid && cur.status !== 'stopped') {
        this.#set(name, {status: starting ? 'failed' : 'down', detail: how, pid: undefined});
        this.#savePids();
      }
    });
    this.#children.set(name, child);
    this.#set(name, {status: 'starting', pid: child.pid, startedAt: t0, detail: undefined, detached: false, ...claim});
    this.#by.set(name, me);
    this.#savePids();

    if (!first) {
      await new Promise(r => setTimeout(r, 1500));
      if (failedExit) return this.#failed(name, failedExit);
      return this.#set(name, {status: 'up', startMs: Date.now() - t0, detail: 'running (no probe)'});
    }
    const probe = await waitForProbe(async () => (await this.#check(svc))!, (svc.startTimeout ?? 120) * 1000, {abort: () => failedExit});
    if (!probe.ok) {
      if (!failedExit && !detachedStart && child.pid !== undefined) await stopTreeAndWait(child.pid);
      return this.#failed(name, probe.detail);
    }
    // `docker compose up -d --wait && make-bucket`: the probe passes once the containers run, while the rest of the
    // command (a bucket, a migration) still works. The stand is up when the whole command has finished, within the
    // start timeout; one that fails fails the service.
    if (target && !ended) {
      const left = Math.max(1000, (svc.startTimeout ?? 120) * 1000 - (Date.now() - t0));
      await Promise.race([exit, new Promise(r => setTimeout(r, left))]);
    }
    // Also a command that failed between the probe's last look and now: its exit is not missed.
    if (failedExit) return this.#failed(name, failedExit);
    return this.#set(name, {status: 'up', startMs: Date.now() - t0, detail: probe.detail});
  }

  /** The service's probe and, for a start command that runs `docker compose up`, every service of that stack. */
  async #check(svc: ServiceConfig): Promise<Check | undefined> {
    const target = composeTarget(svc.start, this.#cwd(svc));
    if (!svc.health && !target) return undefined;
    const [probe, stack] = await Promise.all([
      svc.health ? checkProbe(svc.health, {cwd: this.#cwd(svc), shell: this.#ctx.shell}) : undefined,
      target ? checkStack(target) : undefined,
    ]);
    if (probe && !probe.ok) return {...probe, stack};
    if (stack && !stack.ok) return {ok: false, detail: stack.detail, stack};
    return {ok: true, detail: [probe?.detail, stack?.detail].filter(Boolean).join('; '), stack};
  }

  /**
   * A stack every container of which runs while the probe fails, not started whole by this stand: nothing is started
   * over it. The probe gets a moment (a service inside still starting); then the service is up as it is, or failed.
   */
  async #runningStack(name: string, svc: ServiceConfig, ours: boolean): Promise<ServiceState> {
    const probe = await waitForProbe(async () => (await this.#check(svc))!, Math.min(svc.startTimeout ?? 120, 30) * 1000);
    if (probe.ok) return this.#set(name, {status: ours ? 'up' : 'external', detail: probe.detail});
    return this.#set(name, {status: 'failed', detail: `${probe.detail}; every container of the stack runs, and this stand did not start them: the start command is not run over them (it could recreate them)`});
  }

  /**
   * Brings up the down services of a stack that partly runs without pitbox, with `--no-recreate`: the containers
   * already running are neither stopped nor recreated, and they stay someone else's at `down`. The rest of the start
   * command (a bucket init after the `up`) does not run — the detail says so.
   */
  async #upMissing(name: string, svc: ServiceConfig, target: ComposeTarget, stack: StackVerdict, ownBefore: string[] | undefined, me: StartedBy): Promise<ServiceState> {
    const logFile = this.logFile(name);
    const t0 = Date.now();
    fs.appendFileSync(logFile, `\n--- pitbox start ${new Date().toISOString()} :: docker compose up -d --wait --no-recreate ${stack.down.join(' ')} (kept running: ${stack.running.join(', ')})\n`);
    this.#set(name, {status: 'starting', pid: undefined, startedAt: t0, detail: undefined});
    const r = await startServices(target, stack.down, (svc.startTimeout ?? 120) * 1000);
    fs.appendFileSync(logFile, `${r.stdout}${r.stderr}--- pitbox: docker compose exited with ${r.timedOut ? 'a timeout' : r.code}\n`);
    const own = [...new Set([...(ownBefore ?? []), ...stack.down])];
    const kept = stack.running.filter(s => !own.includes(s));
    this.#set(name, {own, kept});
    this.#by.set(name, me);
    const probe = r.code === 0 ? await waitForProbe(async () => (await this.#check(svc))!, 30_000) : {ok: false, detail: `docker compose up exited with ${r.timedOut ? 'a timeout' : r.code}`};
    // What pitbox started is its own even when the probe then fails: `down` must stop it.
    this.#set(name, {detached: true});
    if (!probe.ok) return this.#failed(name, probe.detail);
    const rest = /&&|\|\||;/.test(svc.start ?? '') ? '; the rest of the start command did not run' : '';
    const state = this.#set(name, {status: 'up', startMs: Date.now() - t0, detail: `started ${stack.down.join(', ')}; kept ${kept.join(', ')} running (not started by pitbox)${rest}`});
    this.#savePids();
    return state;
  }

  #failed(name: string, detail: string) {
    const tail = this.logTail(name, 12).join('\n');
    const state = this.#set(name, {status: 'failed', detail: tail ? `${detail}\n${tail}` : detail, pid: undefined});
    this.#savePids();
    return state;
  }

  /** Stops what pitbox started; runs `stop` commands for those and for services named outright; leaves external ones alone. */
  async down(names: string[] = [], ask: StandAsk = {}): Promise<ServiceState[]> {
    return (await this.#down(names, ask)).results;
  }

  /** `down`, and the services it refused to stop: `restart` does not start those again. */
  async #down(names: string[], ask: StandAsk): Promise<{results: ServiceState[]; refused: Set<string>}> {
    const refused = new Set<string>();
    const me = this.#holder(ask.caller);
    const leave = (name: string, patch: Partial<ServiceState>, note: string) => {
      if (names.includes(name)) refused.add(name);
      return {...this.#set(name, patch), note};
    };
    const targets = names.length ? stopOrder(this.#services, names) : orderServices(this.#services, this.names()).reverse();
    const results: ServiceState[] = [];
    for (const name of targets) {
      const svc = this.#services[name]!;
      const known = this.#state.get(name);
      const by = known?.startedAt !== undefined ? this.#by.get(name) : undefined;
      if (by && !sameSession(by, me) && !staleReason(by) && !ask.force) {
        // Another session started it and is still at work: its own `down` stops it, or this one when it has gone.
        results.push(leave(name, {}, `left running: started by ${who(by)}, still at work; ${FORCE_HINT}`));
        continue;
      }
      const gone = by && !sameSession(by, me) ? `; ${who(by)} that started it is gone` : '';
      let detail: string;
      const target = known?.startedAt !== undefined ? composeTarget(svc.start, this.#cwd(svc)) : undefined;
      const claim = target && known ? claimOf(known) : undefined;
      // Forced, a service named outright goes down with its stop command, the containers it found running too.
      const forced = !!ask.force && names.includes(name);
      if (target && known && claim !== 'whole' && !forced) {
        // pitbox started only part of this stack, or cannot show what it started: it stops what it can show, never
        // the containers that ran before its stand came up. A start command still running is ended first — unless its
        // `docker compose up` is attached to the containers (an older pitbox ran one): ending it stops all of them.
        const running = known.pid !== undefined && startedThen(known.pid, known.startedAt) && (await liveTree(known.pid, known.startedAt ?? 0)).length > 0;
        if (running && target.detach) await stopTreeAndWait(known.pid!, {since: known.startedAt ?? 0});
        const attached = running && !target.detach ? `; its \`docker compose up\` (pid ${known.pid}) runs attached to the containers and is left alone: ending it stops them all` : '';
        const own = known.own ?? [];
        const r = own.length ? await stopServices(target, own) : undefined;
        const left = known.kept === undefined ? 'the rest' : known.kept.join(', ');
        detail =
          claim === 'unknown'
            ? 'left running: no record of which containers this stand started (an older pitbox started it, maybe over containers already running); stop them by hand if they are yours'
            : own.length
              ? `stopped ${own.join(', ')}; left ${left} running (running before stand up)`
              : `left ${left} running (running before stand up)`;
        if (r && r.code !== 0) detail += `; stop exited ${r.code}: ${r.stderr.trim().split('\n').pop() ?? ''}`;
        detail += attached + gone;
        if (names.includes(name)) detail += `; ${FORCE_HINT}`;
        this.#by.delete(name);
        const patch = {status: claim === 'unknown' || !own.length ? ('external' as const) : ('stopped' as const), pid: undefined, detached: false, own: undefined, kept: undefined, startedAt: undefined, detail};
        // What it stopped comes back with a `restart`; a service it stopped none of is refused.
        results.push(patch.status === 'external' ? leave(name, patch, detail) : {...this.#set(name, patch), note: detail});
        continue;
      }
      if (known?.pid !== undefined && startedThen(known.pid, known.startedAt) && (await liveTree(known.pid, known.startedAt ?? 0)).length) {
        this.#set(name, {status: 'stopped'});
        const end = await stopTreeAndWait(known.pid, {since: known.startedAt ?? 0});
        const why = process.platform === 'win32' ? '' : ` (still ran ${STOP_GRACE_MS / 1000} s after SIGTERM)`;
        detail = end === 'stopped' ? `stopped pid ${known.pid}` : end === 'killed' ? `killed pid ${known.pid}${why}` : `pid ${known.pid} did not exit`;
      } else if (svc.stop && (known?.startedAt !== undefined || forced)) {
        // A stop command only for what pitbox started here, or a service named outright with force: a `down` used to
        // run `docker compose stop` under another session's or project's stand that pitbox had only found running.
        detail = 'ran stop';
      } else {
        const st = (await this.status()).find(s => s.name === name);
        detail = st?.status === 'external' ? 'left running (not started by pitbox)' : st?.detail?.includes('from another project') ? "left running (another project's)" : 'not running';
        if (detail === 'not running') results.push(this.#set(name, {detail}));
        else results.push(leave(name, {detail}, names.includes(name) && svc.stop ? `${detail}; ${FORCE_HINT}` : detail));
        continue;
      }
      if (svc.stop) {
        const r = await runShell(svc.stop, {cwd: this.#cwd(svc), shell: this.#ctx.shell, timeoutMs: 60000});
        if (r.code !== 0) detail += `; stop exited ${r.code}: ${r.stderr.trim().split('\n').pop() ?? ''}`;
      }
      this.#by.delete(name);
      results.push(this.#set(name, {status: 'stopped', pid: undefined, detached: false, own: undefined, kept: undefined, detail: detail + gone}));
    }
    this.#savePids();
    return {results, refused};
  }

  async restart(names: string[], ask: StandAsk = {}): Promise<ServiceState[]> {
    // `down` also stops what depends on the named services; those that were running come back with them. A service
    // `down` would not stop (not this stand's) is not started again either: its answer says why.
    const running = new Set((await this.status()).filter(s => s.status === 'up' || s.status === 'external').map(s => s.name));
    const {results, refused} = await this.#down(names, ask);
    const again = await this.up(restartOrder(this.#services, names, running).filter(n => !refused.has(n)), ask);
    return [...results.filter(r => refused.has(r.name)), ...again];
  }

  logTail(name: string, lines = 40, grep?: string): string[] {
    if (!this.#services[name]) throw new Error(`unknown service: ${name}`);
    try {
      const file = this.logFile(name);
      const size = fs.statSync(file).size;
      // Read only the end of big logs.
      const fd = fs.openSync(file, 'r');
      const len = Math.min(size, grep ? 4_000_000 : 400_000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      return tailLines(buf.toString('utf8'), lines, grep);
    } catch {
      return [];
    }
  }

  /** Stops every process pitbox started, without running stop commands (tests). */
  async killAll() {
    for (const s of this.#state.values()) if (s.pid && startedThen(s.pid, s.startedAt)) await killTreeAndWait(s.pid, 5000, s.startedAt ?? 0);
  }
}
