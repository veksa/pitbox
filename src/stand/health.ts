// Health probes for services and actors.

import {httpAlive, tcpOpen} from '../util/net.ts';
import {run, runShell} from '../util/proc.ts';
import {checkProject} from './compose.ts';

export type ProbeResult = {ok: boolean; detail: string};

export type ParsedProbe =
  | {kind: 'http'; url: string}
  | {kind: 'tcp'; host: string; port: number}
  | {kind: 'docker'; container: string}
  | {kind: 'compose'; project: string}
  | {kind: 'cmd'; command: string};

export const parseProbe = (probe: string): ParsedProbe => {
  if (/^https?:\/\//.test(probe)) return {kind: 'http', url: probe};
  if (probe.startsWith('tcp:')) {
    const rest = probe.slice(4);
    const parts = rest.split(':');
    const port = Number(parts.pop());
    if (!Number.isInteger(port) || port <= 0) throw new Error(`bad tcp probe: ${probe}`);
    return {kind: 'tcp', host: parts.join(':') || '127.0.0.1', port};
  }
  if (probe.startsWith('docker:')) return {kind: 'docker', container: probe.slice(7)};
  if (probe.startsWith('compose:')) {
    const project = probe.slice(8);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error(`bad compose probe: ${probe} (a compose project name: lowercase letters, digits, - and _)`);
    return {kind: 'compose', project};
  }
  if (probe.startsWith('cmd:')) return {kind: 'cmd', command: probe.slice(4)};
  throw new Error(`unknown probe: ${probe}`);
};

/** The TCP port a probe watches, when it has one — used to find who holds it. */
export const probePort = (probe: string | undefined): number | undefined => {
  if (!probe) return undefined;
  const p = parseProbe(probe);
  if (p.kind === 'tcp') return p.port;
  if (p.kind === 'http') {
    const url = new URL(p.url);
    return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  }
  return undefined;
};

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

/** The port a probe watches on this machine: none for a probe to another host, whose listener lsof cannot see. */
export const localProbePort = (probe: string | undefined): number | undefined => {
  if (!probe) return undefined;
  const p = parseProbe(probe);
  const host = p.kind === 'tcp' ? p.host : p.kind === 'http' ? new URL(p.url).hostname : undefined;
  return host !== undefined && LOOPBACK.has(host) ? probePort(probe) : undefined;
};

export const checkProbe = async (probe: string, opts: {cwd?: string; shell?: string} = {}): Promise<ProbeResult> => {
  const p = parseProbe(probe);
  switch (p.kind) {
    case 'http': {
      const r = await httpAlive(p.url);
      return {ok: r.ok, detail: r.status !== undefined ? `HTTP ${r.status}` : (r.error ?? 'no answer')};
    }
    case 'tcp': {
      const ok = await tcpOpen(p.port, p.host);
      return {ok, detail: ok ? `tcp ${p.port} open` : `tcp ${p.port} closed`};
    }
    case 'docker': {
      const r = await run('docker', ['inspect', '-f', '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', p.container], {timeoutMs: 5000});
      if (r.code !== 0) return {ok: false, detail: r.stderr.trim().split('\n')[0] || 'docker inspect failed'};
      const [state, health] = r.stdout.trim().split(/\s+/);
      const ok = state === 'running' && (!health || health === 'healthy');
      return {ok, detail: health ? `${state}/${health}` : (state ?? 'unknown')};
    }
    case 'compose': {
      // Every service of the project, the stopped ones too: a project is up only when none of it is down.
      const v = await checkProject(p.project, opts.cwd);
      return {ok: v.ok, detail: v.detail};
    }
    case 'cmd': {
      const r = await runShell(p.command, {cwd: opts.cwd, shell: opts.shell, timeoutMs: 15000});
      return {ok: r.code === 0, detail: r.code === 0 ? 'exit 0' : `exit ${r.code}`};
    }
  }
};

/** Waits until a probe passes: a probe string, or a check of its own (a service's probe joined with its stack). */
export const waitForProbe = async (probe: string | (() => Promise<ProbeResult>), timeoutMs: number, opts: {cwd?: string; shell?: string; abort?: () => string | undefined} = {}): Promise<ProbeResult> => {
  const check = typeof probe === 'string' ? () => checkProbe(probe, opts) : probe;
  const deadline = Date.now() + timeoutMs;
  let last: ProbeResult = {ok: false, detail: 'not checked'};
  while (Date.now() < deadline) {
    const aborted = opts.abort?.();
    if (aborted) return {ok: false, detail: aborted};
    last = await check();
    if (last.ok) return last;
    await new Promise(r => setTimeout(r, 300));
  }
  return {ok: false, detail: `timed out after ${Math.round(timeoutMs / 1000)}s (${last.detail})`};
};
