// Docker Compose stacks: which services a stack declares, which of their containers run, and which are down. A stack
// is up only when every declared service is: one running container of three is not a running stand.

import {run} from '../util/proc.ts';

/** A container of a compose stack, as pitbox judges it. */
export type ComposeContainer = {
  service: string;
  name: string;
  state: string;
  exitCode: number;
  /** `healthy`, `unhealthy`, `starting`, or empty without a health check. */
  health: string;
  /** Runs once and exits (a migration, a bucket init): exit 0 is its success, not a stop. */
  job: boolean;
};

export type StackVerdict = {
  ok: boolean;
  detail: string;
  /** Services whose containers all run (or finished, for jobs). */
  running: string[];
  /** Services with a container that is stopped, failing, unhealthy, still starting — or none at all. */
  down: string[];
};

/** How a stack is reached: the folder and the global `docker compose` options a start command uses. */
export type ComposeTarget = {
  cwd: string;
  args: string[];
  services: string[];
  /** The `up` returns once the containers run (`-d`, `--detach`, `--wait`), instead of staying attached to them. */
  detach?: boolean;
};

const KEEP_UP = new Set(['always', 'unless-stopped']);

/**
 * Whether a service runs once and exits: another service waits for it to complete, or it has no health check, no
 * restart policy that keeps it up and no published port. A database stopped by `docker compose stop` exits 0 too —
 * taking that for a finished job called a stand with a stopped Redis healthy.
 */
export const isJob = (s: {restart?: string; healthcheck: boolean; ports: boolean; awaited: boolean}) =>
  s.awaited || (!s.healthcheck && !KEEP_UP.has(s.restart ?? '') && !s.ports);

const problem = (c: ComposeContainer): string | undefined => {
  if (c.state === 'running') return c.health === 'unhealthy' || c.health === 'starting' ? c.health : undefined;
  if (c.state === 'exited') return c.exitCode !== 0 ? `exited (${c.exitCode})` : c.job ? undefined : 'stopped';
  return c.state || 'unknown';
};

/** The verdict on a stack: every declared service (when known) has a container, and none of them is down. */
export const stackVerdict = (label: string, containers: ComposeContainer[], declared?: string[]): StackVerdict => {
  const bad: string[] = [];
  const down = new Set<string>();
  for (const c of containers) {
    const why = problem(c);
    if (why) {
      bad.push(`${c.name} ${why}`);
      down.add(c.service);
    }
  }
  for (const s of declared ?? []) {
    if (!containers.some(c => c.service === s)) {
      bad.push(`${s} not created`);
      down.add(s);
    }
  }
  const running = [...new Set(containers.filter(c => c.state === 'running' && !down.has(c.service)).map(c => c.service))];
  if (!containers.length && !declared?.length) return {ok: false, detail: `no containers of compose project ${label}`, running, down: []};
  if (bad.length) return {ok: false, detail: bad.join(', '), running, down: [...down]};
  return {ok: true, detail: `${containers.length} container${containers.length === 1 ? '' : 's'} up`, running, down: []};
};

/** Services awaited with `service_completed_successfully`, from compose's `depends_on` labels (`svc:condition:restart,…`). */
const awaitedFromLabels = (labels: string[]) =>
  new Set(labels.flatMap(l => l.split(',')).map(d => d.split(':')).filter(([, cond]) => cond === 'service_completed_successfully').map(([svc]) => svc!));

/** Containers from `docker inspect` lines: name, state, exit code, health, service, depends_on, restart, health check, ports. */
export const parseInspect = (out: string): ComposeContainer[] => {
  const rows = out.split('\n').map(l => l.trim()).filter(Boolean).map(l => l.split('\t'));
  const awaited = awaitedFromLabels(rows.map(r => r[5] ?? ''));
  return rows.map(([name = '', state = '', exit = '0', health = '', service = '', , restart = '', hc = '', ports = '0']) => ({
    name: name.replace(/^\//, ''),
    state,
    exitCode: Number(exit) || 0,
    health,
    service: service || name.replace(/^\//, ''),
    job: isJob({restart, healthcheck: hc === 'hc', ports: Number(ports) > 0, awaited: awaited.has(service)}),
  }));
};

const INSPECT_FORMAT = [
  '{{.Name}}',
  '{{.State.Status}}',
  '{{.State.ExitCode}}',
  '{{if .State.Health}}{{.State.Health.Status}}{{end}}',
  '{{index .Config.Labels "com.docker.compose.service"}}',
  '{{index .Config.Labels "com.docker.compose.depends_on"}}',
  '{{.HostConfig.RestartPolicy.Name}}',
  '{{if .Config.Healthcheck}}hc{{end}}',
  '{{len .HostConfig.PortBindings}}',
].join('\t');

/** The containers of a compose project found by its label: what exists, without knowing what the file declares. */
const projectContainers = async (project: string): Promise<{error?: string; containers: ComposeContainer[]}> => {
  const ids = await run('docker', ['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${project}`], {timeoutMs: 5000});
  if (ids.code !== 0) return {error: ids.stderr.trim().split('\n')[0] || 'docker ps failed', containers: []};
  const list = ids.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  if (!list.length) return {containers: []};
  const r = await run('docker', ['inspect', '-f', INSPECT_FORMAT, ...list], {timeoutMs: 5000});
  if (r.code !== 0) return {error: r.stderr.trim().split('\n')[0] || 'docker inspect failed', containers: []};
  return {containers: parseInspect(r.stdout)};
};

type ComposeService = {restart?: string; healthcheck?: {disable?: boolean}; ports?: unknown[]; depends_on?: Record<string, {condition?: string}>};

/** `docker compose ps --format json`: one array (older compose) or one object per line. */
const parsePs = (out: string): Record<string, unknown>[] => {
  const text = out.trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text) as Record<string, unknown>[];
  return text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
};

/** A stack read from its compose file: the services it declares, joined with the containers `ps` shows. */
export const fileStack = (config: {services?: Record<string, ComposeService>}, psOut: string): {declared: string[]; containers: ComposeContainer[]} => {
  const services = config.services ?? {};
  const awaited = new Set(Object.values(services).flatMap(s => Object.entries(s.depends_on ?? {}).filter(([, d]) => d.condition === 'service_completed_successfully').map(([n]) => n)));
  const containers = parsePs(psOut).map(p => {
    const service = String(p.Service ?? '');
    const svc = services[service] ?? {};
    return {
      service,
      name: String(p.Name ?? service),
      state: String(p.State ?? ''),
      exitCode: Number(p.ExitCode ?? 0) || 0,
      health: String(p.Health ?? ''),
      job: isJob({restart: svc.restart, healthcheck: !!svc.healthcheck && !svc.healthcheck.disable, ports: !!svc.ports?.length, awaited: awaited.has(service)}),
    };
  });
  return {declared: Object.keys(services), containers};
};

const readFileStack = async (t: Omit<ComposeTarget, 'services'>) => {
  const [cfg, ps] = await Promise.all([
    run('docker', ['compose', ...t.args, 'config', '--format', 'json'], {cwd: t.cwd, timeoutMs: 15000}),
    run('docker', ['compose', ...t.args, 'ps', '-a', '--format', 'json'], {cwd: t.cwd, timeoutMs: 15000}),
  ]);
  if (cfg.code !== 0) return {error: cfg.stderr.trim().split('\n')[0] || 'docker compose config failed'};
  if (ps.code !== 0) return {error: ps.stderr.trim().split('\n')[0] || 'docker compose ps failed'};
  const config = JSON.parse(cfg.stdout) as {name?: string; services?: Record<string, ComposeService>};
  return {name: config.name, ...fileStack(config, ps.stdout)};
};

const failed = (detail: string): StackVerdict => ({ok: false, detail, running: [], down: []});

/** The stack a start command brings up, checked against its compose file: only the services it names, when it names any. */
export const checkStack = async (t: ComposeTarget): Promise<StackVerdict> => {
  try {
    const s = await readFileStack(t);
    if ('error' in s) return failed(s.error ?? 'docker compose failed');
    const declared = t.services.length ? s.declared.filter(n => t.services.includes(n)) : s.declared;
    return stackVerdict(s.name ?? 'stack', s.containers.filter(c => declared.includes(c.service)), declared);
  } catch (e) {
    return failed(`docker compose: ${(e as Error).message}`);
  }
};

/**
 * A compose project by name. With the compose file in `cwd` naming that project, every service it declares counts —
 * one never created is down too; otherwise only the containers the project has.
 */
export const checkProject = async (project: string, cwd?: string): Promise<StackVerdict> => {
  try {
    if (cwd) {
      const s = await readFileStack({cwd, args: []});
      if (!('error' in s) && s.name === project) return stackVerdict(project, s.containers, s.declared);
    }
    const p = await projectContainers(project);
    return p.error ? failed(p.error) : stackVerdict(project, p.containers);
  } catch (e) {
    return failed(`docker: ${(e as Error).message}`);
  }
};

/** Brings up the named services of a stack without touching the containers that already run. */
export const startServices = (t: ComposeTarget, services: string[], timeoutMs: number) =>
  run('docker', ['compose', ...t.args, 'up', '-d', '--wait', '--no-recreate', ...services], {cwd: t.cwd, timeoutMs});

/** Stops the named services of a stack, and only those. */
export const stopServices = (t: ComposeTarget, services: string[]) => run('docker', ['compose', ...t.args, 'stop', ...services], {cwd: t.cwd, timeoutMs: 60000});

const SEPARATORS = new Set(['&&', '||', ';', '|', '&']);
const GLOBAL_VALUE = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--ansi', '--progress', '--parallel']);
const UP_VALUE = new Set(['--scale', '--pull', '-t', '--timeout', '--wait-timeout', '--exit-code-from', '--attach', '--no-attach']);

/** Shell words of a command, with quotes removed and `&&`, `;`, `(` and `)` as words of their own. */
const words = (command: string): string[] => {
  const out: string[] = [];
  for (const m of command.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(&&|\|\||[;|&()])|([^\s"';|&()]+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
  return out;
};

/**
 * The compose stack a start command brings up with `docker compose up` (or `docker-compose up`): its global options
 * (`-f`, `-p`, `--profile`) and the services it names. Undefined when the command runs no compose `up`.
 */
export const composeTarget = (start: string | undefined, cwd: string): ComposeTarget | undefined => {
  if (!start) return undefined;
  const w = words(start);
  for (let i = 0; i < w.length; i++) {
    let j = w[i] === 'docker-compose' ? i + 1 : w[i] === 'docker' && w[i + 1] === 'compose' ? i + 2 : -1;
    if (j < 0) continue;
    const args: string[] = [];
    while (j < w.length && w[j]!.startsWith('-')) {
      const flag = w[j]!;
      args.push(flag);
      if (GLOBAL_VALUE.has(flag) && j + 1 < w.length) args.push(w[++j]!);
      j++;
    }
    if (w[j] !== 'up') continue;
    const services: string[] = [];
    let detach = false;
    for (j++; j < w.length && !SEPARATORS.has(w[j]!) && w[j] !== ')' && w[j] !== '('; j++) {
      const word = w[j]!;
      if (UP_VALUE.has(word)) j++;
      else if (word === '--detach' || word === '--wait' || word.startsWith('--wait=') || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(word)) detach = true;
      else if (!word.startsWith('-')) services.push(word);
    }
    return {cwd, args, services, detach};
  }
  return undefined;
};
