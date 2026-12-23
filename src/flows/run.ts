// Executes a flow against a host (the daemon's engine). Stops at the first failing step and reports it with
// what is on screen, so the caller can act without taking another snapshot.

import {loadavg} from 'node:os';

import {WaitTimeout, type DeviceUi, type Spent, type Tally} from '../ui/device.ts';
import {closest, matches, resolveTarget, type Snapshot} from '../ui/snapshot.ts';
import {checkBudgets, parseBudget, type PerfData} from './budget.ts';
import {fillValues, kvArgs, parseFlow, parseLongpress, parseSwipe, parseVisual, setsValue, sleepMs, unquote, validateFlow, type Platform, type Step} from './flow.ts';
import {clipMiddle, seconds as fmtSeconds} from '../util/text.ts';

export type FlowHost = {
  ui: () => Promise<DeviceUi>;
  /** Opens the app; a cold start reports how long the activity and the JS took to come up. */
  open: (target: string | undefined, relaunch: boolean, args?: Record<string, string>) => Promise<{activityMs?: number; jsMs?: number} | void>;
  /** The platform of the device the steps run on now, for steps marked for one (`ios: key back`). */
  platform?: () => Promise<Platform>;
  goto: (route: string, params: Record<string, string>) => Promise<void>;
  signIn: (user: string) => Promise<FlowResult>;
  tool: (name: string, params: Record<string, string>) => Promise<{code: number | null; output: string}>;
  loadFlow: (name: string) => string;
  state: (name: string) => Promise<void>;
  /** Moves the following steps to another device (serial, AVD name or model). */
  setDevice: (name: string) => Promise<void>;
  /**
   * The host of a flow this one runs (`run <flow>`): on this run's device, and a `device` step in it moves only its
   * own steps. A host without one runs the flow on itself.
   */
  nested?: () => FlowHost;
  visual: (name: string, masks: string[], target?: string) => Promise<{status: string; score?: number; regions?: number[][]; resized?: string; current?: string}>;
  screenshot: (name?: string, full?: boolean) => Promise<string>;
  /** The run's device, to keep the pictures of runs going on at once on several devices apart. */
  deviceId?: () => Promise<string>;
  /** Where an image taken during a step goes (a held swipe's). */
  shotFile: (name: string) => string;
  /** Folds, rotates or re-windows the device (Android): posture, rotate, window. */
  reshape: (op: 'posture' | 'rotate' | 'window' | 'wear' | 'xr' | 'car' | 'widget' | 'mic' | 'camera' | 'library' | 'call' | 'audio' | 'location', value: string) => Promise<unknown>;
  /** Changes the device's settings as the settings tool does (`reduceMotion=true`): what it did, one line each. */
  settings?: (params: Record<string, string>) => Promise<string[]>;
  /** Network rules for the app on the run's device (`fail`, `offline`, `clear`…). */
  net?: (params: Record<string, string | undefined>) => Promise<unknown>;
  /** Sends, taps or clears a push notification on the run's device. */
  push?: (params: Record<string, string | undefined>) => Promise<unknown>;
  /** Puts back what the run's steps changed for its own time (network rules); called once, when the outermost run ends. */
  done?: () => Promise<void>;
  /** Records the screen or the sound (`start`, `stop`, `frames`), or checks the last recording's sound (`check`). */
  capture?: (action: string, params: Record<string, string | boolean | undefined>) => Promise<Record<string, unknown>>;
  /** Starts a perf window (`reset`), or ends it with the numbers and their text as `perf` prints it. */
  perf: (reset: boolean, trace?: boolean) => Promise<{data: PerfData; text: string}>;
  /** JS errors the app reported since `since`: a passing flow still mentions them. */
  jsErrors?: (since: number) => Promise<{summary: string; lines: string[]}[]>;
  /** Times the app stalled since `since` and was waited for: a run that got through it still says so. */
  stalls?: (since: number) => {at: number; ms: number}[];
  /** Where the run says what it does, step by step (the daemon's log): a run that hangs shows the step it hangs on. */
  log?: (line: string) => void;
};

export type FlowResult = {
  ok: boolean;
  steps: number;
  ms: number;
  failed?: {line: number; step: string; error: string; /** The step with the selector that broke swapped for the one control on screen most like it: a suggestion to check, never applied. */ fix?: string; screen?: string[]; screenshot?: string; crashes?: {kind: string; summary: string; lines: string[]}[]};
  notes: string[];
  timing?: FlowTiming;
};

/** One step's time: what the device's settle phases took of it, and how many screen reads it made. */
export type StepTime = {line: number; step: string; ms: number; phases?: Record<string, number>; reads?: number; readMs?: number; /** A `run` step: its nested flow's steps stand for it among the slowest. */ nested?: true};

/**
 * Where a flow's time went. `totals` splits the whole run: each settle phase of the device's actions (target, input,
 * quiet, network, snapshot, stabilise, grace, follow), then the rest of each step by its kind (wait: polling for a
 * selector; sleep: a fixed pause; open, tool, shot, sign-in, other). `calls` are the runner's round trips, which the
 * phases already contain.
 */
export type FlowTiming = {totals: Record<string, number>; calls: Tally; slowest: StepTime[]; steps: StepTime[]};

const SLOWEST = 3;

const copySpent = (s: Spent): Spent => ({phases: Object.fromEntries(Object.entries(s.phases).map(([k, v]) => [k, {...v}])), calls: Object.fromEntries(Object.entries(s.calls).map(([k, v]) => [k, {...v}]))});

const minus = (now: Tally, then: Tally): Tally => {
  const out: Tally = {};
  for (const [k, v] of Object.entries(now)) {
    const d = {n: v.n - (then[k]?.n ?? 0), ms: v.ms - (then[k]?.ms ?? 0)};
    if (d.n > 0) out[k] = d;
  }
  return out;
};

const addTally = (to: Tally, from: Tally) => {
  for (const [k, v] of Object.entries(from)) {
    const e = (to[k] ??= {n: 0, ms: 0});
    e.n += v.n;
    e.ms += v.ms;
  }
};

/** The kind of a step's own time, outside the device's settle phases. */
const restKind = (s: Step): string => {
  if (s.cmd === 'sleep' || (s.cmd === 'wait' && /^\d+(\.\d+)?s$/.test(s.args[0] ?? ''))) return 'sleep';
  if (s.cmd === 'wait' || s.cmd === 'expect' || s.cmd === 'press?') return 'wait';
  if (s.cmd === 'open' || s.cmd === 'open!' || s.cmd === 'goto') return 'open';
  if (s.cmd === 'tool') return 'tool';
  if (s.cmd === 'screenshot' || s.cmd === 'visual') return 'shot';
  if (s.cmd === 'as') return 'sign-in';
  return 'other';
};

/**
 * Times each step of a flow: the host's `ui()` is wrapped so the device a step drove is known, and its running
 * tally of phases and round trips is read before and after the step.
 */
class StepClock {
  readonly totals: Record<string, number> = {};
  readonly calls: Tally = {};
  readonly steps: StepTime[] = [];
  readonly nested: StepTime[] = [];
  #seen = new Map<DeviceUi, Spent>();
  readonly host: FlowHost;
  /** Whether a step used a device: a run of pauses and tools picks none to read crashes from. */
  touched = false;

  constructor(host: FlowHost) {
    this.host = {...host, ui: async () => {
      const u = await host.ui();
      // A device without a tally (a stand-in) is driven untimed.
      if (u.spent && !this.#seen.has(u)) this.#seen.set(u, copySpent(u.spent));
      return u;
    }};
  }

  start() {
    this.#seen.clear();
    return Date.now();
  }

  stop(s: Step, t0: number, inner?: FlowTiming) {
    const ms = Date.now() - t0;
    const phases: Tally = {};
    const calls: Tally = {};
    for (const [u, then] of this.#seen) {
      addTally(phases, minus(u.spent.phases, then.phases));
      addTally(calls, minus(u.spent.calls, then.calls));
    }
    this.#seen.clear();
    addTally(this.calls, calls);
    if (inner) {
      // A nested flow's own split stands for this step's: its rest is told by its steps' kinds.
      for (const [k, v] of Object.entries(inner.totals)) this.totals[k] = (this.totals[k] ?? 0) + v;
      this.totals.other = (this.totals.other ?? 0) + Math.max(0, ms - Object.values(inner.totals).reduce((a, b) => a + b, 0));
      this.nested.push(...inner.slowest);
      this.steps.push({line: s.line, step: s.text, ms, nested: true});
      return;
    }
    let inPhases = 0;
    for (const [k, v] of Object.entries(phases)) {
      this.totals[k] = (this.totals[k] ?? 0) + v.ms;
      inPhases += v.ms;
    }
    const kind = restKind(s);
    this.totals[kind] = (this.totals[kind] ?? 0) + Math.max(0, ms - inPhases);
    const t: StepTime = {line: s.line, step: s.text, ms};
    if (Object.keys(phases).length) t.phases = Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, v.ms]));
    if (calls.tree) Object.assign(t, {reads: calls.tree.n, readMs: calls.tree.ms});
    this.steps.push(t);
  }

  timing(): FlowTiming {
    const own = this.steps.filter(x => !x.nested);
    const slowest = [...own, ...this.nested].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST);
    return {totals: this.totals, calls: this.calls, slowest, steps: this.steps};
  }
}

const DEFAULT_EXPECT_SECONDS = 5;

/**
 * How long one step may take before the run ends with an error instead of waiting on: a device, a runner or an app
 * that stops answering must not hold a run (and the client waiting on it) for good. A step that names its own time
 * (`wait … 30`, `sleep 2s`) gets that time and `graceMs`; one that starts or builds something (`open`, `tool`,
 * `state`, a scroll until) gets `longMs`; any other `defaultMs`. Settable for tests.
 */
export const stepTiming = {graceMs: 60_000, defaultMs: 120_000, longMs: 10 * 60_000};

const LONG_STEPS = new Set(['open', 'open!', 'goto', 'as', 'tool', 'state', 'device', 'capture', 'visual', 'perf', 'fill', 'type', 'swipe', 'scroll', 'posture', 'rotate', 'window', 'wear', 'xr', 'car', 'widget', 'mic', 'camera', 'library', 'call', 'audio', 'location']);

/** A step's time limit in ms; undefined for a step whose own steps are limited (`run`). */
export const stepLimitMs = (s: Step): number | undefined => {
  const a = s.args;
  const last = a[a.length - 1];
  const own = a.length > 1 && /^\d+(\.\d+)?$/.test(last ?? '') ? Number(last) * 1000 : undefined;
  switch (s.cmd) {
    case 'run':
      return undefined;
    case 'retry': {
      const inner = stepLimitMs({...s, cmd: a[1] ?? '', args: a.slice(2)});
      return inner === undefined ? undefined : inner * Math.max(1, Number(a[0]) || 1);
    }
    case 'sleep':
      try {
        return sleepMs(a[0]) + stepTiming.graceMs;
      } catch {
        return stepTiming.defaultMs;
      }
    case 'wait':
      if (a.length === 1 && /^\d+(\.\d+)?s$/.test(a[0]!)) return Number(a[0]!.slice(0, -1)) * 1000 + stepTiming.graceMs;
      return Math.max(own ?? 10_000, 0) + stepTiming.graceMs;
    case 'expect':
      return (a[0] === 'perf' || a[0] === 'sound' || a[0] === 'silence' || a[0] === 'said' ? stepTiming.longMs : DEFAULT_EXPECT_SECONDS * 1000 + stepTiming.defaultMs);
    case 'press?':
      return (own ?? 3000) + stepTiming.defaultMs;
    default:
      return LONG_STEPS.has(s.cmd) ? stepTiming.longMs : stepTiming.defaultMs;
  }
};

/** A step's work against its limit: the run ends with a clear error at the limit; what was under way is left behind. */
const withinLimit = async <T>(work: Promise<T>, limitMs: number | undefined, what: string): Promise<T> => {
  if (limitMs === undefined) return work;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish in ${fmtSeconds(limitMs)}: the device, its runner or the app stopped answering (the run was ended, not the device)`)), limitMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
};

/** A step that needs no device: a run of only these reads no device's crashes at its end. */
const deviceFree = (s: Step) => s.cmd === 'sleep' || s.cmd === 'tool' || (s.cmd === 'wait' && s.args.length === 1 && /^\d+(\.\d+)?s$/.test(s.args[0]!));

/** How long a failed run spends on the screen, crashes and screenshot it reports: a device that hangs gets no more. */
const FAILURE_LOOK_MS = 30_000;

const seconds = (s: string | undefined, fallback: number) => {
  const n = s === undefined ? NaN : Number(s);
  return Number.isFinite(n) ? n * 1000 : fallback * 1000;
};

/** A cold start (`open!`) waiting for the first check after it, which marks the first screen. */
type ColdStart = {pending?: {t0: number; activityMs?: number; jsMs?: number}};

const coldNote = (c: NonNullable<ColdStart['pending']>, first?: Step) =>
  `cold start: ${[
    c.activityMs !== undefined ? `activity ${c.activityMs} ms` : '',
    c.jsMs !== undefined ? `JS running at ${fmtSeconds(c.jsMs)}` : '',
    first ? `${first.text} at ${fmtSeconds(Date.now() - c.t0)}` : '',
  ]
    .filter(Boolean)
    .join(' · ')}`;

/** A step's argument that names something (a device, a window, a state): quotes are the flow's, not the name's. */
const words = (a: string[]): string => a.map(unquote).join(' ');

/**
 * A press that changed nothing passed, but it may have passed the wrong way: the control took no tap, or the screen
 * already showed what the next check looks for. Said in the run's notes, for `press?` too.
 */
const pressNote = (s: Step, r: {diff?: {changed: boolean}; note?: string} | undefined, notes: string[]) => {
  const quiet = r?.diff && !r.diff.changed ? 'no change on screen' : undefined;
  const note = [quiet, r?.note].filter(Boolean).join(' — ');
  if (note) notes.push(`line ${s.line} (${s.text}): ${note}`);
};

/** What the app's stalls took of the run: a slow app is not to pass for a good one because it was waited for. */
const stallNotes = (host: FlowHost, t0: number): string[] => (host.stalls?.(t0) ?? []).map(s => `! the app stalled for ${fmtSeconds(s.ms)}, ${fmtSeconds(s.at - t0)} into the run (load ${loadavg()[0]!.toFixed(0)} now)`);

const runStep = async (host: FlowHost, s: Step, notes: string[], depth: number, cold: ColdStart = {}, values: Record<string, string> = {}): Promise<FlowTiming | void> => {
  const a = s.args;
  switch (s.cmd) {
    case 'open':
    case 'open!': {
      const t0 = Date.now();
      // `open [target] [key=value…]`: launch arguments after the target (a link keeps its own `=`s).
      const target = a[0] && (a[0].includes('://') || !/^\w[\w.-]*=/.test(a[0])) ? unquote(a[0]) : undefined;
      const extra = a.slice(target === undefined ? 0 : 1);
      const r = await host.open(target, s.cmd === 'open!', extra.length ? kvArgs(extra) : undefined);
      if (s.cmd === 'open!') cold.pending = {t0, activityMs: r?.activityMs, jsMs: r?.jsMs};
      return;
    }
    case 'goto':
      return host.goto(unquote(a[0]!), kvArgs(a.slice(1)));
    case 'posture':
    case 'rotate':
    case 'window':
    case 'wear':
    case 'xr':
    case 'car':
    case 'mic':
    case 'camera':
    case 'library':
    case 'call':
    case 'audio':
    case 'location':
      await host.reshape(s.cmd, words(a));
      return;
    case 'settings': {
      if (!host.settings) throw new Error('settings is not available here');
      const applied = await host.settings(kvArgs(a));
      if (applied.length) notes.push(`line ${s.line} (${s.text}): ${applied.join(', ')}`);
      return;
    }
    case 'net': {
      if (!host.net) throw new Error('net is not available here');
      const opts = a.slice(1).filter(x => /^(kind|status|ms|body)=/.test(x));
      const match = a.slice(1).filter(x => !opts.includes(x)).map(unquote).join(' ') || undefined;
      await host.net({action: a[0], match, ...kvArgs(opts)});
      return;
    }
    case 'push': {
      if (!host.push) throw new Error('push is not available here');
      const [action, ...rest] = a;
      const opts = rest.filter(x => /^\w+=/.test(x));
      const title = rest.filter(x => !opts.includes(x)).map(unquote).join(' ') || undefined;
      await host.push({action, ...(title ? {title} : {}), ...kvArgs(opts)});
      return;
    }
    case 'capture': {
      if (!host.capture) throw new Error('capture is not available here');
      const [action = '', ...rest] = a;
      const opts = Object.fromEntries(rest.filter(x => /^\w+=/.test(x)).map(x => [x.slice(0, x.indexOf('=')), unquote(x.slice(x.indexOf('=') + 1))]));
      const plain = rest.filter(x => !/^\w+=/.test(x)).map(unquote);
      const params: Record<string, string | boolean | undefined> =
        action === 'start' ? {what: plain.includes('audio') ? 'audio' : 'screen', touches: plain.includes('touches') || undefined, ...opts} : action === 'check' ? {value: rest.join(' ')} : {...opts, ...(plain.includes('transcribe') ? {transcribe: true} : {})};
      const r = await host.capture(action, params);
      if (action === 'stop') notes.push(`line ${s.line} (${s.text}): ${r.file}${r.audio ? ` · ${r.audio}` : ''}`);
      if (action === 'frames') notes.push(`line ${s.line} (${s.text}): ${r.frames} frames in ${r.dir}`);
      return;
    }
    case 'widget':
      // The tokens as written: a quoted name stays one name, app= and size= stay apart.
      await host.reshape('widget', a.join(' '));
      return;
    case 'touchpad':
      await (await host.ui()).touchpad(a[0] as 'forward' | 'back' | 'up' | 'down' | 'tap');
      return;
    case 'rotary':
      await (await host.ui()).rotary(a[0] === 'up' ? 'up' : 'down', a[1] ? Number(a[1]) : 3);
      return;
    case 'mouse': {
      const ui = await host.ui();
      if (a[0] === 'wheel') {
        const steps = /^\d+$/.test(a[2] ?? '') ? Number(a[2]) : undefined;
        await ui.mouse('wheel', a.slice(steps === undefined ? 2 : 3).join(' ') || undefined, {direction: a[1] === 'up' ? 'up' : 'down', steps});
      } else await ui.mouse(a[0] as 'right' | 'hover', a.slice(1).join(' '));
      return;
    }
    case 'as': {
      const r = await host.signIn(unquote(a[0]!));
      if (!r.ok) throw new Error(`sign-in as ${a[0]} failed at line ${r.failed?.line}: ${r.failed?.error}`);
      return;
    }
    case 'longpress': {
      const {selector, hold} = parseLongpress(a);
      pressNote(s, await (await host.ui()).press(selector, 'longpress', hold), notes);
      return;
    }
    case 'press':
    case 'doubletap':
      {
        const r = await (await host.ui()).press(a.join(' '), s.cmd === 'press' ? 'tap' : s.cmd);
        pressNote(s, r, notes);
      }
      return;
    case 'press?': {
      // A sheet that may or may not come (a permission prompt, a one-time tip): pressed when it shows within the seconds given (default 3), skipped otherwise.
      const last = a[a.length - 1];
      const hasTimeout = a.length > 1 && /^\d+(\.\d+)?$/.test(last ?? '');
      const selector = (hasTimeout ? a.slice(0, -1) : a).join(' ');
      const ui = await host.ui();
      try {
        await ui.wait(selector, {timeoutMs: seconds(hasTimeout ? last : undefined, 3)});
      } catch (e) {
        // Only a sheet that did not show is skipped: a bad selector, a dead runner or a lost device fail the step.
        if (e instanceof WaitTimeout) return;
        throw e;
      }
      try {
        pressNote(s, await ui.press(selector, 'tap'), notes);
      } catch (e) {
        // Shown, then gone by the tap: the sheet left on its own, as one that never came.
        if (!goneBeforeTap(e)) throw e;
        notes.push(`line ${s.line}: ${selector} was gone by the tap, passed`);
      }
      return;
    }
    case 'fill':
      await (await host.ui()).fill(a.slice(0, -1).join(' '), unquote(a[a.length - 1]!));
      return;
    case 'type':
      await (await host.ui()).type(unquote(a.join(' ')));
      return;
    case 'key': {
      const r = await (await host.ui()).key(a);
      if (r?.note) notes.push(`line ${s.line} (${s.text}): ${r.note}`);
      return;
    }
    case 'touch':
      await (await host.ui()).touch(a[0] as 'down' | 'move' | 'up', a.slice(1).join(' ') || undefined);
      return;
    case 'swipe': {
      // The finger's direction. `hold=<ms>`: the finger stays down at the end and the screen is taken meanwhile
      // (saved with the run's shots). `in <selector>`: inside the list it names, not the screen's main one.
      // `on <selector>`: across that element itself (a list's row that shows its actions).
      // `until <selector>`: swiped so until the target is in sight (`swipe up until X` is `scroll down until X`).
      const w = parseSwipe(a);
      if (w.until) {
        await (await host.ui()).swipeUntil(w.spec, w.until, 25, w.within);
        return;
      }
      const r = await (await host.ui()).swipe(w.spec, w.ms, {...(w.hold ? {hold: w.hold, shot: host.shotFile(`held-line-${s.line}`)} : {}), ...(w.within ? {within: w.within} : {}), ...(w.on ? {on: w.on} : {})});
      if (r.shot) notes.push(`line ${s.line} (${s.text}): shot while held: ${r.shot}`);
      return;
    }
    case 'scroll': {
      // `scroll <direction> [in <selector>] until <selector>`
      const until = a.indexOf('until');
      await (await host.ui()).scrollUntil(a[0]!, a.slice(until + 1).join(' '), 25, a[1] === 'in' ? a.slice(2, until).join(' ') : undefined);
      return;
    }
    case 'wait': {
      // `wait 5s`: a plain pause (a bare number stays a text selector).
      if (a.length === 1 && /^\d+(\.\d+)?s$/.test(a[0]!)) {
        await new Promise(r => setTimeout(r, Number(a[0]!.slice(0, -1)) * 1000));
        return;
      }
      const gone = a[0] === 'gone';
      const rest = gone ? a.slice(1) : a;
      const last = rest[rest.length - 1];
      const hasTimeout = rest.length > 1 && /^\d+(\.\d+)?$/.test(last ?? '');
      await (await host.ui()).wait((hasTimeout ? rest.slice(0, -1) : rest).join(' '), {gone, timeoutMs: seconds(hasTimeout ? last : undefined, 10)});
      return;
    }
    case 'perf':
      await host.perf(true, a[0] === 'trace');
      return;
    case 'expect': {
      if (a[0] === 'perf') {
        const budgets = a.slice(1).map(parseBudget);
        const {data, text} = await host.perf(false);
        const r = checkBudgets(data, budgets);
        if (!r.ok) throw new Error(`over budget: ${r.lines.filter(l => !l.includes(' ✓ ')).join('; ')}\n${text}`);
        notes.push(`perf: ${r.lines.join(' · ')}`);
        return;
      }
      if (a[0] === 'sound' || a[0] === 'silence' || a[0] === 'said') {
        // The sound of the last capture (capture stop came before).
        if (!host.capture) throw new Error('audio checks are not available here');
        const r = await host.capture('check', {value: a.join(' ')});
        notes.push(`line ${s.line} (${s.text}): ${r.audio}`);
        return;
      }
      const ui = await host.ui();
      if (a[0] === 'focus') {
        const want = resolveTarget(await ui.snapshot(), a.slice(1).join(' '));
        const f = await ui.focus();
        const b = f.input?.b;
        if (!b || !want.node || b.join() !== want.node.b.join()) {
          throw new Error(`focus is on ${f.input ? JSON.stringify({id: f.input.id, t: f.input.t, d: f.input.d}) : 'nothing'}, expected ${a.slice(1).join(' ')}`);
        }
        return;
      }
      if (a[0] === 'playing' || a[0] === 'paused') {
        const sel = a.slice(1).join(' ') || undefined;
        // A player needs a moment to start; give "playing" a few tries.
        let m = await ui.media(sel);
        for (let i = 0; a[0] === 'playing' && !m.playing && i < 3; i++) m = await ui.media(sel);
        if (a[0] === 'playing' && !m.playing) throw new Error(`not playing: ${m.black ? 'black' : 'no motion'} (motion ${m.motion}, brightness ${m.luma})`);
        if (a[0] === 'paused' && m.moving) throw new Error(`still moving (motion ${m.motion})`);
        return;
      }
      const gone = a[0] === 'gone';
      const sel = (gone ? a.slice(1) : a).join(' ');
      const snap = await ui.snapshot();
      if (matches(snap, sel) !== gone) return;
      await ui.wait(sel, {gone, timeoutMs: DEFAULT_EXPECT_SECONDS * 1000});
      return;
    }
    case 'tool': {
      // `tool <name> k=v… [contains "text"] [as <name>]`
      const as = setsValue(s.text) && a[a.length - 2] === 'as' ? a[a.length - 1]! : undefined;
      const b = as ? a.slice(0, -2) : a;
      const i = b.indexOf('contains');
      const params = kvArgs(i >= 0 ? b.slice(1, i) : b.slice(1));
      const r = await host.tool(unquote(b[0]!), params);
      if (r.code !== 0) throw new Error(`tool ${b[0]} exited ${r.code}: ${r.output.split('\n').slice(-3).join(' ')}`);
      if (i >= 0) {
        const want = unquote(b.slice(i + 1).join(' '));
        if (!r.output.includes(want)) throw new Error(`tool ${b[0]} output does not contain ${JSON.stringify(want)}: ${r.output.slice(0, 300)}`);
      }
      if (as) {
        values[as] = r.output.trim();
        notes.push(`line ${s.line}: ${as} = ${JSON.stringify(clipMiddle(values[as]!, 80))}`);
      }
      return;
    }
    case 'copy': {
      // `copy <selector> as <name>`: the target's text (its label when it has none); with a regex selector, its first
      // group when it has one.
      const name = a[a.length - 1]!;
      const sel = a.slice(0, -2).join(' ');
      const ui = await host.ui();
      let snap = await ui.snapshot();
      if (!matches(snap, sel)) {
        await ui.wait(sel, {timeoutMs: DEFAULT_EXPECT_SECONDS * 1000});
        snap = await ui.snapshot();
      }
      const t = resolveTarget(snap, sel);
      const text = (t.index !== undefined ? (t.node?.t ?? snap.shown?.get(t.index) ?? t.node?.d) : undefined) ?? '';
      const re = /^(?:id|text|label)~=\/(.+?)\/(?=\s|$)/s.exec(sel);
      const group = re ? new RegExp(re[1]!, 'i').exec(text)?.[1] : undefined;
      values[name] = (group ?? text).replace(/\s+/g, ' ').trim();
      if (!values[name]) throw new Error(`${sel} has no text to copy`);
      notes.push(`line ${s.line}: ${name} = ${JSON.stringify(clipMiddle(values[name]!, 80))}`);
      return;
    }
    case 'visual': {
      // visual <name> [of <selector>] [mask <selector>]…
      const {name, masks, of} = parseVisual(a);
      const r = await host.visual(unquote(name), masks, of);
      if (r.status === 'changed') throw new Error(`${of ?? 'screen'} differs from baseline ${a[0]} (score ${r.score}${r.resized ? `; size ${r.resized}` : ''}; regions ${(r.regions ?? []).map(x => `[${x.join(',')}]`).join(' ')}); current: ${r.current}`);
      if (r.status === 'saved') notes.push(`baseline saved: ${a[0]}`);
      return;
    }
    case 'device':
      await host.setDevice(words(a));
      return;
    case 'state':
      await host.state(unquote(a[0]!));
      return;
    case 'sleep':
      await new Promise(r => setTimeout(r, sleepMs(a[0])));
      return;
    case 'retry': {
      const times = Number(a[0]);
      const inner: Step = {...s, cmd: a[1]!, args: a.slice(2), text: s.text.replace(/^(\w+:\s+)?retry\s+\d+\s+/, '')};
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await runStep(host, inner, notes, depth, cold, values);
          if (attempt > 1) notes.push(`line ${s.line} (${inner.text}): passed on attempt ${attempt} of ${times}`);
          return r;
        } catch (e) {
          if (attempt >= times) throw new Error(`failed ${times} times, the last: ${(e as Error).message}`);
        }
      }
    }
    case 'screenshot':
      notes.push(`screenshot: ${await host.screenshot(a[0] === undefined ? undefined : unquote(a[0]), a[1] === 'full')}`);
      return;
    case 'run': {
      if (depth > 5) throw new Error('flows nested too deep');
      const r = await runFlow(host.nested?.() ?? host, host.loadFlow(unquote(a[0]!)), kvArgs(a.slice(1)), depth + 1);
      // What the sub-flow noted (screenshots, baselines saved, numbers) is the run's too, passed or failed.
      notes.push(...r.notes.map(n => `${unquote(a[0]!)}: ${n}`));
      if (!r.ok) throw new Error(`${a[0]} failed at line ${r.failed?.line} (${r.failed?.step}): ${r.failed?.error}`);
      return r.timing;
    }
    default:
      throw new Error(`unknown step "${s.cmd}"`);
  }
};

const POINT = /^\d+\s*,\s*\d+$/;

/**
 * An optional target that showed and was gone by the tap (the step before it took it away: a Send button that leaves
 * once the message goes): not shown after all. A permission request on top is not that, and fails the step.
 */
const goneBeforeTap = (e: unknown) => e instanceof Error && e.message.startsWith('nothing matches "') && !e.message.includes('a permission request is on top');

/** A `press?` step's selector and the time it gives its target to show. */
const optional = (s: Step) => {
  const a = s.args;
  const last = a[a.length - 1];
  const hasTimeout = a.length > 1 && /^\d+(\.\d+)?$/.test(last ?? '');
  return {step: s, selector: (hasTimeout ? a.slice(0, -1) : a).join(' '), ms: seconds(hasTimeout ? last : undefined, 3)};
};

/**
 * `press?` steps in a row, watched for together: the first of them whose target shows is pressed, the ones before
 * it are passed (their target did not show before it), and the ones after it are watched for again. Each gives its
 * target its seconds from the last press, or from the start, so sheets that never come cost the longest wait
 * among them, not the sum of all: a sign-in's optional steps for both platforms in a row are one wait, not seven.
 * A point (`20,440`) names no control that shows or not: it is pressed only in its turn, once the steps before it
 * are pressed or out of time, never ahead of them (a cell of a system picker tapped before the picker is up).
 */
const pressFirstShown = async (host: FlowHost, group: Step[]): Promise<void> => {
  const ui = await host.ui();
  let left = group.map(optional);
  let snap = await ui.snapshot();
  let since = Date.now();
  while (left.length) {
    const k = left.findIndex((o, n) => (POINT.test(o.selector.trim()) ? n === 0 : matches(snap, o.selector)));
    if (k >= 0) {
      const o = left[k]!;
      let pressed = true;
      try {
        await ui.press(o.selector, 'tap');
      } catch (e) {
        if (!goneBeforeTap(e)) throw Object.assign(e as Error, {step: o.step});
        pressed = false;
      }
      if (pressed) {
        left = left.slice(k + 1);
        since = Date.now();
      } else {
        // Gone by the tap: watched for again, in its seconds.
        left = left.filter(o => POINT.test(o.selector.trim()) || Date.now() - since < o.ms);
        if (!left.length) return;
        await new Promise(r => setTimeout(r, 300));
      }
    } else {
      // A point does not run out: it is pressed in its turn, as one alone is pressed at once.
      left = left.filter(o => POINT.test(o.selector.trim()) || Date.now() - since < o.ms);
      if (!left.length) return;
      await new Promise(r => setTimeout(r, 300));
    }
    if (left.length) snap = await ui.snapshot();
  }
};

/** The selector a step's error says matched nothing, or never showed up in time. */
const missedSelector = (error: string): string | undefined => /^(?:nothing matches|timed out after \d+s waiting for) "(.*?)"(?= — |$)/.exec(error)?.[1];

/**
 * The failed step with its selector replaced by the control on screen most like it, when one stands out from the
 * rest and the new selector finds it on that screen. Only a suggestion: a step is never run against a control it
 * did not name.
 */
export const suggestFix = (step: Step, error: string, snap: Snapshot): string | undefined => {
  const sel = missedSelector(error);
  if (!sel || !step.text.includes(sel)) return undefined;
  const [best, next] = closest(snap, sel, 2);
  if (!best?.selector || (next && best.score - next.score < 0.1)) return undefined;
  // Checked on the screen the flow stopped at, without acting: the new selector finds that control and no other
  // one before it (a case or spacing twin, an alert on top).
  try {
    if (resolveTarget(snap, best.selector, {hint: false}).index !== best.index) return undefined;
  } catch {
    return undefined;
  }
  return step.text.replace(sel, best.selector);
};

/** `file`: the flow's file, named in what fails validation (an inline flow has none). */
export const runFlow = async (host: FlowHost, source: string, params: Record<string, string> = {}, depth = 0, from = 0, file?: string): Promise<FlowResult> => {
  try {
    return await runSteps(host, source, params, depth, from, file);
  } finally {
    if (depth === 0) await host.done?.().catch(e => host.log?.(`after the run: ${(e as Error).message}`));
  }
};

const runSteps = async (host: FlowHost, source: string, params: Record<string, string>, depth: number, from: number, file?: string): Promise<FlowResult> => {
  const t0 = Date.now();
  const notes: string[] = [];
  const all = parseFlow(source, params);
  // Resuming at a line (after a failed step was fixed on the screen it failed on) skips what came before it.
  const steps = from > 0 ? all.filter(s => s.line >= from) : all;
  if (from > 0 && !steps.length) return {ok: false, steps: 0, ms: 0, failed: {line: from, step: 'from', error: `no step at or after line ${from}`}, notes};
  const errors = validateFlow(steps);
  if (errors.length) return {ok: false, steps: 0, ms: 0, failed: {line: 0, step: 'validate', error: errors.map(e => (file ? `${file}: ${e}` : e)).join('; ')}, notes};
  let done = 0;
  // Nested flows say only their own steps; the run's start and end come from the outermost one.
  const log = host.log;
  if (depth === 0) log?.(`run: ${steps.length} step${steps.length === 1 ? '' : 's'}${from > 0 ? ` from line ${from}` : ''}`);
  const cold: ColdStart = {};
  const started: {step: Step; at: number}[] = [];
  const clock = new StepClock(host);
  // Values `copy` and `tool … as` steps set, for the `${name}`s of the steps after them.
  const values: Record<string, string> = {};
  for (let i = 0; i < steps.length; i++) {
    let s = steps[i]!;
    // Optional presses in a row are watched for together (pressFirstShown).
    let j = i;
    while (s.cmd === 'press?' && steps[j + 1]?.cmd === 'press?') j++;
    const group = steps.slice(i, j + 1);
    for (const g of group) started.push({step: g, at: Date.now()});
    const at = clock.start();
    try {
      if (group.length > 1) {
        clock.touched = true;
        // Each step as it would run alone: one for another platform is passed, and the values set so far filled in.
        const platform = group.some(g => g.only) && clock.host.platform ? await clock.host.platform() : undefined;
        const live = group.filter(g => !g.only || !platform || g.only === platform).map(g => (g.text.includes('${') ? {...g, args: fillValues(g.args, values)} : g));
        const limit = live.reduce((sum, g) => sum + (stepLimitMs(g) ?? 0), 0);
        log?.(`line ${s.line}: ${group.length} press? steps`);
        // None for this platform: passed, as one alone is, not held to a limit of 0 s that no device meets.
        if (live.length) await withinLimit(pressFirstShown(clock.host, live), limit, `the press? steps at line ${s.line}`).catch((e: Error & {step?: Step}) => {
          if (e.step) s = e.step;
          throw e;
        });
        clock.stop({...s, text: `${group.length} press? steps at lines ${s.line}-${steps[j]!.line}`}, at);
        done += group.length;
        i = j;
        continue;
      }
      if (s.only && host.platform && (await host.platform()) !== s.only) {
        clock.stop(s, at);
        done++;
        continue;
      }
      if (s.text.includes('${')) s = {...s, args: fillValues(s.args, values)};
      log?.(`line ${s.line}: ${s.text}`);
      if (!deviceFree(s)) clock.touched = true;
      const inner = await withinLimit(runStep(clock.host, s, notes, depth, cold, values), stepLimitMs(s), `line ${s.line} (${s.text})`);
      clock.stop(s, at, inner ?? undefined);
      log?.(`line ${s.line} done in ${fmtSeconds(Date.now() - at)}`);
      done++;
      if (cold.pending && (s.cmd === 'wait' || s.cmd === 'expect') && s.args[0] !== 'gone') {
        notes.push(coldNote(cold.pending, s));
        cold.pending = undefined;
      }
    } catch (e) {
      clock.stop(s, at);
      const failed: NonNullable<FlowResult['failed']> = {line: s.line, step: s.text, error: (e as Error).message};
      log?.(`line ${s.line} failed after ${fmtSeconds(Date.now() - at)}: ${failed.error.split('\n')[0]}`);
      if (depth === 0) {
        const look = async () => {
          const ui = await host.ui();
          const crashes = await ui.crashesSince(t0, true);
          if (crashes.length) failed.crashes = crashes;
          const snap = await ui.snapshot();
          failed.screen = snap.lines.slice(0, 40);
          const fix = suggestFix(s, failed.error, snap);
          if (fix) failed.fix = `line ${s.line}: ${fix}`;
          const on = (await host.deviceId?.())?.replace(/[^\w.-]+/g, '-');
          failed.screenshot = await host.screenshot(`failed-${on ? `${on}-` : ''}line-${s.line}`);
        };
        // The device itself may be the problem: what it shows is reported only when it answers in time.
        await withinLimit(look(), FAILURE_LOOK_MS, 'the look at the screen').catch(() => undefined);
      }
      if (depth === 0) notes.push(...stallNotes(host, t0));
      log?.(`run failed at line ${s.line} in ${fmtSeconds(Date.now() - t0)}`);
      return {ok: false, steps: done, ms: Date.now() - t0, failed, notes, timing: clock.timing()};
    }
  }
  if (cold.pending) notes.push(coldNote(cold.pending));
  // An app that crashed can leave its window on screen a while (a vendor's crash dialog comes first), so the steps
  // after the crash still find what they look for: a crash in the log fails the flow all the same, at its step.
  if (depth === 0 && clock.touched) {
    const crashLog = async () => {
      const ui = await host.ui().catch(() => undefined);
      return (await ui?.crashesSince(t0, true).catch(() => [])) ?? [];
    };
    const crashes = (await withinLimit(crashLog(), FAILURE_LOOK_MS, 'the crash log').catch(() => [])).filter(c => c.kind === 'crash' || c.kind === 'native-crash');
    if (crashes.length) {
      const at = [...started].reverse().find(x => x.at <= crashes[0]!.at) ?? started[0]!;
      const failed: NonNullable<FlowResult['failed']> = {line: at.step.line, step: at.step.text, error: 'the app crashed at this step; its window stayed on screen a while, so the steps after it still passed', crashes};
      log?.(`run failed: the app crashed at line ${at.step.line}`);
      return {ok: false, steps: started.indexOf(at), ms: Date.now() - t0, failed, notes, timing: clock.timing()};
    }
  }
  if (depth === 0 && host.jsErrors) {
    for (const e of await withinLimit(host.jsErrors(t0), FAILURE_LOOK_MS, 'the JS errors').catch(() => [])) notes.push(`! JS error: ${e.summary}`, ...e.lines.slice(0, 3).map(l => `    ${l}`));
  }
  if (depth === 0) notes.push(...stallNotes(host, t0));
  if (depth === 0) log?.(`run ok: ${done} step${done === 1 ? '' : 's'} in ${fmtSeconds(Date.now() - t0)}`);
  return {ok: true, steps: done, ms: Date.now() - t0, notes, timing: clock.timing()};
};
