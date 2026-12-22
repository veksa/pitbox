// Process helpers: one shell per platform, commands with timeouts, and killing whole process trees.

import {execFileSync, spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {fileURLToPath} from 'node:url';

export type ShellKind = 'bash' | 'sh' | 'cmd';
export type Shell = {kind: ShellKind; file: string; args: (command: string) => string[]};

const gitBashCandidates = () => [
  process.env.PITBOX_BASH,
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe') : undefined,
];

let cachedShell: Shell | undefined;

/**
 * The shell project commands run in. Stand commands are usually written for a POSIX shell, so on Windows
 * Git Bash is preferred when it is installed and `cmd.exe` is the fallback.
 */
export const resolveShell = (preferred?: string): Shell => {
  if (preferred === 'cmd') return {kind: 'cmd', file: process.env.ComSpec ?? 'cmd.exe', args: c => ['/d', '/s', '/c', c]};
  if (preferred && preferred !== 'bash' && preferred !== 'sh') {
    return {kind: 'bash', file: preferred, args: c => ['-c', c]};
  }
  if (cachedShell && !preferred) return cachedShell;
  let shell: Shell;
  if (process.platform === 'win32') {
    const bash = gitBashCandidates().find(p => p && fs.existsSync(p));
    shell = bash
      ? {kind: 'bash', file: bash, args: c => ['-c', c]}
      : {kind: 'cmd', file: process.env.ComSpec ?? 'cmd.exe', args: c => ['/d', '/s', '/c', c]};
  } else {
    shell = fs.existsSync('/bin/bash') ? {kind: 'bash', file: '/bin/bash', args: c => ['-c', c]} : {kind: 'sh', file: '/bin/sh', args: c => ['-c', c]};
  }
  if (!preferred) cachedShell = shell;
  return shell;
};

/** Quotes one argument for the given shell. */
export const quoteArg = (value: string, kind: ShellKind): string => {
  if (kind === 'cmd') {
    return /[\s"&|<>^%]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  }
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
};

/**
 * A command line from a template with `{key}` placeholders, each value quoted for where it stands: unquoted, it is
 * quoted as one argument; inside the template's own quotes (`echo '{msg}'`, `node -e "…'{file}'…"`), it is escaped
 * for those quotes, so a quote or `$(…)` in the value stays text and never ends them. Unknown keys are an error.
 */
export const fillCommand = (template: string, params: Record<string, string | number | undefined>, kind: ShellKind): string => {
  let out = '';
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    const key = ch === '{' ? /^\{(\w+)\}/.exec(template.slice(i))?.[1] : undefined;
    if (key !== undefined) {
      const raw = params[key];
      if (raw === undefined) throw new Error(`missing parameter {${key}}`);
      const v = String(raw);
      if (!quote) out += quoteArg(v, kind);
      else if (kind === 'cmd') out += v.replace(/"/g, '""');
      else if (quote === "'") out += v.replace(/'/g, `'\\''`);
      else out += v.replace(/[\\"$`]/g, m => `\\${m}`);
      i += key.length + 1;
      continue;
    }
    out += ch;
    if (quote) {
      if (ch === quote) quote = '';
      // A backslash escapes the next character inside POSIX double quotes (and outside any).
      else if (ch === '\\' && quote === '"' && kind !== 'cmd' && i + 1 < template.length) out += template[++i];
    } else if (ch === '"' || (ch === "'" && kind !== 'cmd')) {
      quote = ch;
    } else if (ch === '\\' && kind !== 'cmd' && i + 1 < template.length) {
      out += template[++i];
    }
  }
  return out;
};

export type RunResult = {code: number | null; stdout: string; stderr: string; timedOut: boolean; ms: number; signal?: NodeJS.Signals | null};

/**
 * Why a command failed, in one line: the last lines it wrote (stderr first, stdout when stderr is blank), or — when it
 * wrote nothing — how it ended: stopped on the timeout, killed by a signal (a crash, the Mac sleeping under it), or a
 * bare exit code. Never empty: a tool that dies silently still says so.
 */
export const failureText = (r: Pick<RunResult, 'code' | 'stdout' | 'stderr' | 'timedOut' | 'ms' | 'signal'>, lines = 2): string => {
  const said = (r.stderr.trim() || r.stdout.trim()).split('\n').map(l => l.trim()).filter(Boolean).slice(-lines).join(' ');
  if (said) return said;
  if (r.timedOut) return `no answer in ${Math.round(r.ms / 1000)}s, stopped`;
  if (r.signal) return `killed by ${r.signal}, no output`;
  return `exit ${r.code ?? '?'}, no output`;
};

/** Runs an executable directly (no shell) and collects its output. */
/**
 * How much of each stream `run` keeps: a command that prints more (a build's log, a log stream left on) keeps its last
 * part, where its errors are, instead of the daemon's memory filling up.
 */
export const RUN_KEEP_BYTES = 64 * 1024 * 1024;

/** A stream's chunks kept up to `max` bytes, the oldest dropped first; `cut` counts what was dropped. */
const keeper = (max: number) => {
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = 0;
  return {
    push(d: Buffer) {
      chunks.push(d);
      size += d.length;
      while (size > max && chunks.length) {
        const over = size - max;
        const first = chunks[0]!;
        if (first.length <= over) {
          chunks.shift();
          size -= first.length;
          cut += first.length;
        } else {
          chunks[0] = first.subarray(over);
          size -= over;
          cut += over;
        }
      }
    },
    get cut() {
      return cut;
    },
    all: () => Buffer.concat(chunks),
  };
};

export const run = (file: string, args: string[], opts: {cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string; encoding?: BufferEncoding | 'buffer'; keepBytes?: number} = {}): Promise<RunResult & {buffer?: Buffer}> =>
  new Promise(resolve => {
    const t0 = performance.now();
    // Its own process group on POSIX, so a timeout kills what it started too (a shell's pipeline, gradlew's
    // daemon client): killing the group of a child that shares the caller's group is refused.
    const child = spawn(file, args, {cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'});
    const out = keeper(opts.keepBytes ?? RUN_KEEP_BYTES);
    const err = keeper(opts.keepBytes ?? RUN_KEEP_BYTES);
    let timedOut = false;
    let grace: NodeJS.Timeout | undefined;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
          // Something that left the group can still hold the pipes open, and `close` waits for them: let go of them.
          grace = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }, 2000);
        }, opts.timeoutMs)
      : undefined;
    child.stdout?.on('data', d => out.push(d));
    child.stderr?.on('data', d => err.push(d));
    child.on('error', e => err.push(Buffer.from(String(e))));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      const buffer = out.all();
      const cut = (what: string, n: number) => (n ? `[pitbox: the first ${n} bytes of ${what} were dropped, only the last ${opts.keepBytes ?? RUN_KEEP_BYTES} kept]\n` : '');
      resolve({
        code,
        signal,
        stdout: opts.encoding === 'buffer' ? '' : buffer.toString(opts.encoding ?? 'utf8'),
        stderr: cut('stdout', out.cut) + cut('stderr', err.cut) + err.all().toString('utf8'),
        timedOut,
        ms: Math.round(performance.now() - t0),
        ...(opts.encoding === 'buffer' ? {buffer} : {}),
      });
    });
  });

/** Runs a command line through the project shell and collects its output. */
export const runShell = (command: string, opts: {cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: string} = {}) => {
  const shell = resolveShell(opts.shell);
  return run(shell.file, shell.args(command), opts);
};

/**
 * Starts a long-lived command through the project shell, detached: its own process group on POSIX, its own
 * hidden console on Windows. Without that a Windows child shares the daemon's console, and when the daemon
 * exits the console's close event kills console processes deep in the child's tree — an API server under a
 * file watcher dies while the watcher lives on, which looks like the server crashing on its own.
 */
export const spawnShell = (command: string, opts: SpawnOptions & {shell?: string} = {}): ChildProcess => {
  const shell = resolveShell(typeof opts.shell === 'string' ? opts.shell : undefined);
  const {shell: _ignored, ...rest} = opts;
  return spawn(shell.file, shell.args(command), {windowsHide: true, detached: true, ...rest});
};

// CreateProcess from PowerShell: neither Node nor WMI can ask for CREATE_NO_WINDOW and a break from the job at once.
const CREATE_PROCESS_PS = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PitboxLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo { public int cb; public string reserved, desktop, title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, reserved2; public IntPtr reserved3, stdIn, stdOut, stdErr; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static int Start(string cmd, string dir, uint flags) {
    var si = new StartupInfo(); si.cb = Marshal.SizeOf(si);
    ProcessInfo pi;
    if (!CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, dir, ref si, out pi)) return -Marshal.GetLastWin32Error();
    CloseHandle(pi.thread); CloseHandle(pi.process);
    return pi.pid;
  }
}
'@
`;

/**
 * Starts a program that must outlive the daemon, with no window anywhere in its tree. On Windows a detached
 * child has no console at all, so a console program it starts (the emulator's qemu) opens a visible console of
 * its own, and Windows Terminal ignores a request to hide it. Created with CREATE_NO_WINDOW instead, the program
 * owns a windowless console its children inherit; CREATE_BREAKAWAY_FROM_JOB keeps it alive when the daemon
 * exits. Where the job forbids breaking away, WMI starts it (a window shows, but it survives). Elsewhere it is a
 * plain detached spawn. `env` is the program's whole environment (WMI gives its own instead); the daemon's when omitted.
 */
export const launchHidden = async (file: string, args: string[], cwd?: string, env: NodeJS.ProcessEnv = process.env): Promise<number | undefined> => {
  if (process.platform !== 'win32') {
    const child = spawn(file, args, {detached: true, stdio: 'ignore', cwd, env});
    child.unref();
    return child.pid;
  }
  const quoteArg = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const commandLine = ps([file, ...args].map(quoteArg).join(' '));
  const dir = ps(cwd ?? process.cwd());
  const script = `${CREATE_PROCESS_PS}
$p = [PitboxLaunch]::Start(${commandLine}, ${dir}, 0x0D000200)
if ($p -le 0) {
  $si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow = [uint16]0}
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine = ${commandLine}; CurrentDirectory = ${dir}; ProcessStartupInformation = $si}
  if ($r.ReturnValue -ne 0) { Write-Output "error $($r.ReturnValue)"; exit }
  $p = $r.ProcessId
}
Write-Output $p`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {env, timeoutMs: 60_000});
  const out = r.stdout.trim().split(/\r?\n/).pop() ?? '';
  const pid = Number(out);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`could not start ${path.basename(file)}: ${out || r.stderr.trim().split('\n')[0]}`);
  return pid;
};

/** A started service as the daemon watches it: its pid and one `exit` event with the code or signal. */
export type ServiceProcess = {pid?: number; on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown};

/**
 * Starts a stand service through the project shell, its output into `logFile`, outliving the daemon. On Windows
 * it goes through `launchHidden` and a small wrapper (`svcwrap`) instead of a detached spawn: a detached child has
 * no console, and every console program it starts (yarn, node) then opens a visible window of its own.
 */
export const startService = async (command: string, opts: {cwd: string; env: Record<string, string>; logFile: string; shell?: string}): Promise<ServiceProcess> => {
  const shell = resolveShell(opts.shell);
  if (process.platform !== 'win32') {
    const fd = fs.openSync(opts.logFile, 'a');
    const child = spawnShell(command, {cwd: opts.cwd, env: {...process.env, ...opts.env}, stdio: ['ignore', fd, fd], shell: opts.shell});
    fs.closeSync(fd);
    // A start that cannot spawn (its folder gone) emits only `error`: it becomes the exit callers wait for, with the
    // shell's "command not found" code, and the reason goes to the service's log.
    child.on('error', e => {
      fs.appendFileSync(opts.logFile, `--- pitbox: ${e.message}\n`);
      child.emit('exit', 127, null);
    });
    return child as unknown as ServiceProcess;
  }
  return startHidden(shell.file, shell.args(command), opts);
};

/**
 * Windows: starts a program that outlives its starter in a windowless console of its own (`launchHidden` and the
 * `svcwrap` wrapper), output into `logFile`, exit code reported. Everything it starts inherits that console, so
 * even a library that spawns a console program without `windowsHide` (Playwright's browser) opens no window.
 */
export const startHidden = async (file: string, args: string[], opts: {cwd: string; env: Record<string, string>; logFile: string}): Promise<ServiceProcess> => {
  const status = `${opts.logFile}.exit`;
  fs.rmSync(status, {force: true});
  const here = fileURLToPath(import.meta.url);
  const wrapper = path.join(path.dirname(here), `svcwrap${path.extname(here)}`);
  const spec = Buffer.from(JSON.stringify({file, args, cwd: opts.cwd, env: opts.env, log: opts.logFile, status})).toString('base64');
  const pid = await launchHidden(process.execPath, [wrapper, spec], opts.cwd);
  const events = new EventEmitter();
  const timer = setInterval(() => {
    let r: {code: number | null; signal: string | null; pid?: number} | undefined;
    try {
      r = JSON.parse(fs.readFileSync(status, 'utf8'));
    } catch {
      // none yet
    }
    // A status another wrapper wrote (the one of a process killed just before this start) is not this one's exit.
    if (r && pid !== undefined && r.pid !== undefined && r.pid !== pid) r = undefined;
    if (!r) {
      if (pid !== undefined && isAlive(pid)) return;
      r = {code: null, signal: 'SIGKILL'};
    }
    clearInterval(timer);
    events.emit('exit', r!.code, r!.signal);
  }, 500);
  timer.unref();
  return {pid, on: (event, listener) => events.on(event, listener)};
};

/** Kills a process and everything it started. */
export const killTree = (child: ChildProcess | number) => {
  const pid = typeof child === 'number' ? child : child.pid;
  // 0 and below name the caller's own process group (and -1 every process it may signal): never a tree to end.
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // already gone
  }
};

export type ProcInfo = {pid: number; ppid: number; name: string; created: number};

let tableCache: {at: number; procs: ProcInfo[]} | undefined;

/**
 * The Windows process table. Needed because a command started through Git Bash runs as a chain of processes
 * (bash → bash → node → cmd → node) in which the root can exit while its descendants live on: they keep the
 * dead root as their ParentProcessId, so the tree is still found from the root's pid.
 */
export const processTable = async (maxAgeMs = 1500): Promise<ProcInfo[]> => {
  if (process.platform !== 'win32') return [];
  if (tableCache && Date.now() - tableCache.at < maxAgeMs) return tableCache.procs;
  const r = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$([long]($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds),$($_.Name)" }`],
    {timeoutMs: 20_000},
  );
  const procs = r.stdout
    .split(/\r?\n/)
    .map(l => l.split(','))
    .filter(p => p.length >= 4)
    .map(([pid, ppid, created, ...name]) => ({pid: Number(pid), ppid: Number(ppid), created: Number(created), name: name.join(',')}));
  tableCache = {at: Date.now(), procs};
  return procs;
};

/** Descendants of `root` (alive or not) created at or after `since`, which guards against reused pids. */
export const descendants = (procs: ProcInfo[], root: number, since = 0): number[] => {
  const children = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    if (p.pid === p.ppid) continue;
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const out: number[] = [];
  const queue = [root];
  const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const c of children.get(cur) ?? []) {
      if (seen.has(c.pid) || c.created < since - 2000) continue;
      seen.add(c.pid);
      out.push(c.pid);
      queue.push(c.pid);
    }
  }
  return out;
};

/** Pids of a tree that are still alive: the root and, on Windows, every descendant found from it. */
export const liveTree = async (root: number, since = 0): Promise<number[]> => {
  if (process.platform !== 'win32') return isAlive(root) ? [root] : [];
  const procs = await processTable();
  const alive = new Set(procs.map(p => p.pid));
  return [root, ...descendants(procs, root, since)].filter(p => alive.has(p));
};

/** Kills a process tree — including descendants that outlived their root — and waits until it is gone. */
export const killTreeAndWait = async (pid: number, timeoutMs = 5000, since = 0): Promise<boolean> => {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (process.platform === 'win32') {
    const pids = await liveTree(pid, since);
    if (pids.length) await run('taskkill', ['/T', '/F', ...pids.flatMap(p => ['/PID', String(p)])], {timeoutMs});
    tableCache = undefined;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!pids.some(isAlive)) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return !pids.some(isAlive);
  }
  killTree(pid);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return !isAlive(pid);
};

/** How long a service may take to close what it holds after SIGTERM, before it is killed. */
export const STOP_GRACE_MS = 10_000;

/** Whether anything of a process group still runs: its leader (a shell) may be gone while what it started cleans up. */
const groupAlive = (pid: number) => isAlive(-pid);

/**
 * Stops a process tree the way a service expects it: SIGTERM to its whole group, time to finish (requests, a
 * connection, a child of its own), and SIGKILL only for what still runs after `graceMs`. Windows has no signal a
 * windowless process can catch: there the tree is killed at once.
 */
export const stopTreeAndWait = async (pid: number, opts: {graceMs?: number; since?: number} = {}): Promise<'stopped' | 'killed' | 'alive'> => {
  const kill = async () => ((await killTreeAndWait(pid, 8000, opts.since)) ? 'killed' : 'alive');
  if (!Number.isInteger(pid) || pid <= 0) return 'stopped';
  if (process.platform === 'win32') return kill();
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // Not a group leader, or already gone.
    return isAlive(pid) ? kill() : 'stopped';
  }
  const deadline = Date.now() + (opts.graceMs ?? STOP_GRACE_MS);
  while (Date.now() < deadline) {
    if (!groupAlive(pid)) return 'stopped';
    await new Promise(r => setTimeout(r, 50));
  }
  return kill();
};

/** `ps -ax -o <columns>` now, in the C locale: empty on Windows or when ps fails. */
export const psSync = (columns: string): string => {
  if (process.platform === 'win32') return '';
  try {
    return execFileSync('ps', ['-ax', '-o', columns], {encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: {...process.env, LC_ALL: 'C'}});
  } catch {
    return '';
  }
};

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Finds an executable on PATH. */
export const which = (name: string): string | undefined => {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext.toLowerCase());
      if (fs.existsSync(candidate)) return candidate;
      const upper = path.join(dir, name + ext);
      if (fs.existsSync(upper)) return upper;
    }
  }
  return undefined;
};
