// The app's JS runtime as tools, over the debugger protocol: evaluate an expression in the app, and logpoints —
// a value logged at a source line without editing code or rebuilding.
//
// A logpoint is a conditional breakpoint whose condition records the values and answers false, so the app never
// stops. The condition calls a closure created in the paused frame, which reads its locals and lets an error in
// one expression be reported instead of silently skipping the hit. Hermes evaluates in a frame only with the
// debug information it builds when it compiles source itself; host-compiled bytecode does not carry it (hermesc
// cannot emit it), so while logpoints exist the dev server serves source, and the first logpoint reloads an app
// that runs bytecode.

import path from 'node:path';
import type {CdpEvent, CdpPage} from './cdp.ts';
import {CdpSession, devicePage, listPages, namedPages, pageMatches, pickPage} from './cdp.ts';
import type {DevProxy} from './proxy.ts';
import {bundleCandidates, indexMap, sourceOf, type BundlePos, type MapIndex, type RawSourceMap} from './sourcemap.ts';
import {isHostFn, summarizeProfile, type CpuProfile, type ProfiledFn} from './jsprofile.ts';
import {pitboxFmt} from './valuefmt.ts';

// The body below runs inside the app, not in Node. Plain ES5: it is sent as source and evaluated by the runtime.
/* eslint-disable */
function pitboxJs(fmt: (v: any, depth?: number, seen?: any[]) => string): any {
  var g: any = globalThis as any;
  if (g.__pitboxJs) return g.__pitboxJs;
  var LIMIT = 4000;
  var errText = function (e: any) {
    return e && e.name ? e.name + ': ' + e.message : String(e);
  };
  var show = function (v: any) {
    var s = fmt(v, 0, []);
    return s.length > LIMIT ? s.slice(0, LIMIT) + '… (' + s.length + ' chars)' : s;
  };
  var api: any = {
    hits: [],
    results: {},
    seq: 0,
    run: function (src: string) {
      var v;
      try {
        v = (0, eval)(src);
      } catch (e) {
        return {error: errText(e)};
      }
      if (v && typeof v.then === 'function') {
        var id = ++api.seq;
        v.then(
          function (x: any) {
            api.results[id] = {value: show(x)};
          },
          function (e: any) {
            api.results[id] = {error: errText(e)};
          },
        );
        return {pending: id};
      }
      return {value: show(v)};
    },
    take: function (id: number) {
      var r = api.results[id];
      if (!r) return {pending: id};
      delete api.results[id];
      return r;
    },
    // One closure per expression, so a typo in one still lets the others through.
    hit: function (id: string, fs: any[]) {
      var parts: string[] = [];
      for (var i = 0; i < fs.length; i++) {
        try {
          parts.push(fmt(fs[i](), 0, []));
        } catch (e) {
          parts.push('! ' + errText(e));
        }
      }
      var v = parts.join('  ');
      if (v.length > 1000) v = v.slice(0, 1000) + '…';
      api.hits.push({id: id, at: Date.now(), v: v});
      if (api.hits.length > 500) api.hits.shift();
      return false;
    },
    drain: function () {
      return api.hits.splice(0);
    },
  };
  g.__pitboxJs = api;
  return api;
}
/* eslint-enable */

const HELPER = `(${pitboxJs.toString()})(${pitboxFmt.toString()})`;

export type Hit = {at: number; v: string};

export type Logpoint = {
  id: string;
  file: string;
  line: number;
  exprs: string[];
  /** The source file and line the breakpoint landed on (the next line with code when `line` has none). */
  source?: string;
  codeLine?: number;
  at?: BundlePos;
  error?: string;
  count: number;
  hits: Hit[];
  /** When the breakpoint was last set in the running app (again after each reload or restart). */
  placedAt?: number;
  /** How many times the app's runtime was replaced (a reload, a cold start) since the logpoint was set. */
  restarts?: number;
  /** Whether the debugger is attached to the app now: hits are collected only while it is. */
  attached?: boolean;
};

export type JsProfile = {
  ms: number;
  busyMs: number;
  samples: number;
  self: {at: string; ms: number}[];
  /** The app's own functions by time with their callees (library code is in `self`). */
  app: {at: string; ms: number}[];
  note?: string;
};

/**
 * One line per function: the profiler reports the position it sampled inside a function, so one function can
 * come as several lines (`work  App.tsx:14`, `work  App.tsx:16`); they add up under its first line.
 */
export const mergeByFunction = (list: {at: string; ms: number}[]): {at: string; ms: number}[] => {
  const by = new Map<string, {at: string; ms: number; line: number}>();
  for (const x of list) {
    const m = /^(.*):(\d+)$/.exec(x.at);
    const key = m ? m[1]! : x.at;
    const line = m ? Number(m[2]) : 0;
    const cur = by.get(key);
    if (!cur) by.set(key, {at: x.at, ms: x.ms, line});
    else {
      cur.ms += x.ms;
      if (line < cur.line) Object.assign(cur, {at: x.at, line});
    }
  }
  return [...by.values()].sort((a, b) => b.ms - a.ms).map(({at, ms}) => ({at, ms}));
};

export type EvalResult = {value?: string; error?: string; app: string; apps: number; picked?: boolean; ms: number};

const KEEP_HITS = 50;
/** How many of a line's mapped positions a logpoint tries, per bundle, before it gives up on the line. */
const MAX_SPOTS = 40;

/** `file:line` → parts; the file may contain a drive letter's colon. */
export const parseAt = (at: string): {file: string; line: number} => {
  const m = /^(.+):(\d+)$/.exec(at.trim());
  if (!m) throw new Error(`a logpoint goes at <file>:<line>, not "${at}"`);
  return {file: m[1]!, line: Number(m[2])};
};

/** Each expression must parse on its own: a syntax error in a breakpoint condition fails without a word. */
export const checkExprs = (exprs: string[]) => {
  for (const e of exprs) {
    try {
      new Function(`return (${e});`);
    } catch (err) {
      throw new Error(`cannot log "${e}": ${(err as Error).message}`);
    }
  }
};

export const conditionFor = (id: string, exprs: string[]) =>
  `globalThis.__pitboxJs ? globalThis.__pitboxJs.hit(${JSON.stringify(id)}, [${exprs.map(e => `function () { return (${e}); }`).join(', ')}]) : false`;

/** The bundler path behind a script URL the runtime reports (its host may be any address the device used). */
export const mapPathOf = (scriptUrl: string): string => {
  let p = scriptUrl.replace(/^\w+:\/\/[^/]+/, '');
  if (!p.includes('?')) p = p.replace('//&', '?');
  return p.replace(/\.bundle(?=\?|$)/, '.map');
};

const isBundle = (url: string) => /\.bundle(\?|\/\/&|$)/.test(url);
const isMain = (url: string) => isBundle(url) && !/modulesOnly=true/.test(url);

type Placed = Logpoint & {bps: string[]};

export class JsDebugger {
  readonly #proxy: DevProxy;
  readonly #port: number;
  readonly #reload: () => Promise<unknown>;
  #session?: CdpSession;
  #debuggerOn = false;
  /** While `Debugger.enable` runs: the scripts parsed meanwhile are its report of those already loaded, not a reload. */
  #enabling = false;
  /** Bundle scripts the runtime has parsed in this session, by script id, with when they were parsed. */
  readonly #scripts = new Map<string, {url: string; at: number}>();
  readonly #maps = new Map<string, RawSourceMap>();
  readonly #logpoints = new Map<string, Placed>();
  #seq = 0;
  #timer?: NodeJS.Timeout;
  #replacing?: NodeJS.Timeout;
  #paused = 0;
  /** The device the logpoints were set on: a reattach after the app restarted goes back to it, not to any app. */
  #device?: string;
  /** Set when the session to the app closed while logpoints existed: the next attach is to a new runtime. */
  #lost = false;

  /** Origins the debugger connection presents, in order (see `CdpSession.open`). */
  readonly #origins?: string[];

  /** The app directory: source paths in the maps are taken relative to it. */
  readonly #root?: string;

  /** Bumped on every file change: the source maps of an older build are not used. */
  #edits = 0;

  constructor(proxy: DevProxy, upstreamPort: number, reload: () => Promise<unknown>, origins?: string[], root?: string) {
    this.#proxy = proxy;
    this.#root = root;
    this.#port = upstreamPort;
    this.#reload = reload;
    this.#origins = origins;
  }

  /** The file watcher saw a change: the source maps fetched so far are of an older build. */
  filesChanged() {
    this.#edits++;
  }

  async #open(device?: string, waitMs = 10_000): Promise<CdpSession> {
    const cur = this.#session;
    // The open session serves a named device only when it is that device's page: by its name, or as the page
    // the device's name picks out of the list now (a serial is in no page's name; with one device it is that one).
    if (cur && !cur.closed && !device) return cur;
    // An app that was just opened lists its runtime a few seconds later, once its JS has started.
    let pages = await listPages(this.#port);
    // A name the page only holds may be another device's in full (a simulator and its twin): the list decides.
    if (cur && !cur.closed && device && pageMatches(cur.page, device) && (!pages.length || namedPages([...pages.filter(p => p.id !== cur.page.id), cur.page], device).includes(cur.page))) return cur;
    if (cur && !cur.closed && pickPage(pages, device)?.id === cur.page.id) return cur;
    for (const end = Date.now() + waitMs; !pages.length && Date.now() < end; ) {
      await new Promise(r => setTimeout(r, 300));
      pages = await listPages(this.#port);
    }
    const page = pickPage(pages, device);
    if (!page) {
      throw new Error(
        pages.length
          ? `no app matches "${device}"; debuggable apps: ${pages.map(p => p.deviceName ?? p.title).join(', ')}`
          : 'no debuggable app: none runs a dev build against this dev server, or its JS has not started yet',
      );
    }
    // Closed by pitbox to move to another app, not lost with a runtime that went away.
    if (cur) this.#session = undefined;
    cur?.close();
    const s = await CdpSession.open(page, this.#port, 5000, this.#origins);
    this.#session = s;
    this.#debuggerOn = false;
    this.#scripts.clear();
    s.on(e => this.#event(s, e));
    s.onClose(() => {
      if (this.#session !== s) return;
      this.#session = undefined;
      if (this.#logpoints.size) this.#lost = true;
    });
    return s;
  }

  #event(s: CdpSession, e: CdpEvent) {
    if (s !== this.#session) return;
    if (e.method === 'Debugger.scriptParsed') {
      const url = String(e.params.url ?? '');
      if (!isBundle(url)) return;
      this.#scripts.set(String(e.params.scriptId), {url, at: Date.now()});
      // A reload parses a new main bundle in the same session: the breakpoints of the old one are gone. The scripts
      // `Debugger.enable` reports in a new session are the ones already running, which `#placeAll` covers.
      if (isMain(url) && this.#logpoints.size && !this.#enabling) this.#replaceSoon(true);
    } else if (e.method === 'Runtime.executionContextsCleared') {
      this.#scripts.clear();
    } else if (e.method === 'Debugger.paused') {
      // Some Hermes builds stop at a conditional breakpoint without evaluating its condition (reason "other", no
      // hitBreakpoints). A stop at a logpoint is then recorded here, from the paused frame, before going on.
      const frame = (e.params.callFrames as {callFrameId: string; location: {lineNumber: number; columnNumber?: number}}[] | undefined)?.[0];
      const lp = frame && [...this.#logpoints.values()].find(l => l.bps.length && l.at?.line === frame.location.lineNumber && l.at.column === (frame.location.columnNumber ?? 0));
      if (lp) {
        void s
          .send('Debugger.evaluateOnCallFrame', {callFrameId: frame.callFrameId, expression: conditionFor(lp.id, lp.exprs), returnByValue: true})
          .catch(() => undefined)
          .finally(() => void s.send('Debugger.resume').catch(() => undefined));
        return;
      }
      // pitbox never wants the app stopped: a `debugger` statement or a breakpoint left by someone else is passed.
      this.#paused++;
      void s.send('Debugger.resume').catch(() => undefined);
    }
  }

  /** A source path relative to the app root: Metro on Windows puts absolute paths into its source maps. */
  #rel(p: string): string {
    const root = this.#root;
    if (!root || !path.isAbsolute(p)) return p;
    const r = path.relative(root, p);
    return r.startsWith('..') ? p : r.replace(/\\/g, '/');
  }

  #replaceSoon(restarted = false) {
    clearTimeout(this.#replacing);
    this.#replacing = setTimeout(() => void this.#placeAll(restarted).catch(() => undefined), 300);
  }

  async #value<T>(s: CdpSession, expression: string, timeoutMs = 10_000): Promise<T> {
    const r = await s.send<{result?: {value?: unknown; description?: string}; exceptionDetails?: {text?: string; exception?: {description?: string}}}>('Runtime.evaluate', {expression, returnByValue: true}, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'evaluation failed');
    return r.result?.value as T;
  }

  /**
   * Reads a JSON value from the app on one device only: its runtime must be listed under that device's name. With
   * none there it says so instead of answering for another device's app (a watch paired with a phone that runs the
   * dev build has no runtime of its own).
   */
  async readOn<T>(device: string, expression: string, timeoutMs = 5000): Promise<{value: T; app: string}> {
    const pages = await listPages(this.#port);
    const page = namedPages(pages, device).at(-1);
    if (!page) {
      throw new Error(
        `${device} has no app on the dev server to inspect: no JS runtime of a dev build runs there${pages.length ? ` (debuggable apps: ${[...new Set(pages.map(p => p.deviceName ?? p.title))].join(', ')})` : ''}`,
      );
    }
    const app = page.deviceName ?? page.title;
    const cur = this.#session;
    // Logpoints live in the session to their device: a read of another device's app goes through a session of its
    // own, or opening it would close theirs and their breakpoints with it.
    if (this.#logpoints.size && cur && !cur.closed && cur.page.id !== page.id) {
      const s = await CdpSession.open(page, this.#port, 5000, this.#origins);
      try {
        return {value: await this.#value<T>(s, expression, timeoutMs), app};
      } finally {
        s.close();
      }
    }
    const s = await this.#open(app);
    return {value: await this.#value<T>(s, expression, timeoutMs), app: s.page.deviceName ?? s.page.title};
  }

  /**
   * When the app on `device` started, as its in-app script said in its hello: what tells the device's app from the
   * same app on another one. Read in a session of its own, so a profile or logpoints elsewhere stay. Undefined when
   * the device runs no dev build, or shares its name with another that does.
   */
  async startedOn(device: string): Promise<number | undefined> {
    const page = devicePage(await listPages(this.#port), device);
    if (!page) return undefined;
    const s = await CdpSession.open(page, this.#port, 5000, this.#origins);
    try {
      return await this.#value<number | undefined>(s, 'globalThis.__pitbox ? globalThis.__pitbox.startedAt : undefined', 3000);
    } finally {
      s.close();
    }
  }

  /** Evaluates `expr` in the app's global scope (statements allowed); a promise is awaited up to `timeoutMs`. */
  async evaluate(expr: string, device?: string, timeoutMs = 10_000): Promise<EvalResult> {
    const t0 = Date.now();
    const s = await this.#open(device);
    const app = s.page.deviceName ?? s.page.title;
    const apps = (await listPages(this.#port)).length;
    let r = await this.#value<{value?: string; error?: string; pending?: number}>(s, `${HELPER}.run(${JSON.stringify(expr)})`, timeoutMs);
    // `await` at the top: eval runs a script, where it does not parse; an async function around it does.
    if (r?.error?.startsWith('SyntaxError') && /\bawait\b/.test(expr)) {
      const wrapped = await this.#value<typeof r>(s, `${HELPER}.run(${JSON.stringify(`(async () => (${expr}))()`)})`, timeoutMs);
      const body = wrapped?.error?.startsWith('SyntaxError') ? await this.#value<typeof r>(s, `${HELPER}.run(${JSON.stringify(`(async () => {${expr}\n})()`)})`, timeoutMs) : wrapped;
      if (!body?.error?.startsWith('SyntaxError')) r = body;
    }
    // Git Bash rewrites an argument that looks like a path (`/a/` in `k => /a/.test(k)` becomes `A:/`) before the
    // CLI sees it, and the app gets code that does not parse.
    if (r?.error?.startsWith('SyntaxError') && process.platform === 'win32' && /[A-Za-z]:\//.test(expr)) {
      r = {...r, error: `${r.error} — Git Bash turned a /path/ in the argument into a drive path; run with MSYS_NO_PATHCONV=1`};
    }
    while (r?.pending !== undefined) {
      if (Date.now() - t0 > timeoutMs) return {error: `the promise did not settle in ${Math.round(timeoutMs / 1000)}s`, app, apps, picked: !!device, ms: Date.now() - t0};
      await new Promise(res => setTimeout(res, 100));
      r = await this.#value(s, `${HELPER}.take(${r.pending})`);
    }
    return {value: r?.value, error: r?.error, app, apps, picked: !!device, ms: Date.now() - t0};
  }

  async #enableDebugger(s: CdpSession) {
    if (this.#debuggerOn) return;
    this.#enabling = true;
    try {
      await s.send('Debugger.enable');
    } finally {
      this.#enabling = false;
    }
    this.#debuggerOn = true;
    const end = Date.now() + 3000;
    while (![...this.#scripts.values()].some(x => isMain(x.url)) && Date.now() < end) await new Promise(r => setTimeout(r, 50));
  }

  readonly #indexes = new Map<string, MapIndex>();

  /** The bundle's source map indexed for reverse lookups, once per build. */
  async #index(scriptUrl: string): Promise<MapIndex> {
    const key = `${this.#edits}|${mapPathOf(scriptUrl)}`;
    const hit = this.#indexes.get(key);
    if (hit) return hit;
    const ix = indexMap(await this.#map(scriptUrl));
    this.#indexes.clear();
    this.#indexes.set(key, ix);
    return ix;
  }

  async #map(scriptUrl: string): Promise<RawSourceMap> {
    const p = mapPathOf(scriptUrl);
    const key = `${this.#edits}|${p}`;
    const hit = this.#maps.get(key);
    if (hit) return hit;
    const res = await fetch(`http://127.0.0.1:${this.#port}${p}`, {signal: AbortSignal.timeout(120_000)});
    if (!res.ok) throw new Error(`the bundler did not give the source map (${res.status})`);
    const map = (await res.json()) as RawSourceMap;
    this.#maps.clear();
    this.#maps.set(key, map);
    return map;
  }

  /**
   * Where the logpoint's line runs in the parsed bundles: each bundle that holds its file (the main one first), with
   * the positions its line and the next lines with code map to. Read from the source maps alone, so a file or a line
   * that cannot take a logpoint fails before anything changes in the app.
   */
  async #locate(lp: Placed): Promise<{scriptId: string; source: string; spots: {line: number; at: BundlePos}[]}[]> {
    const scripts = [...this.#scripts.entries()].sort((a, b) => Number(isMain(b[1].url)) - Number(isMain(a[1].url)));
    if (!scripts.length) throw new Error('the app has no bundle loaded yet');
    const out: {scriptId: string; source: string; spots: {line: number; at: BundlePos}[]}[] = [];
    let lastError: Error | undefined;
    for (const [scriptId, {url}] of scripts) {
      try {
        out.push({scriptId, ...bundleCandidates(await this.#map(url), lp.file, lp.line)});
      } catch (e) {
        lastError = e as Error;
        if (!/is not in the bundle/.test(lastError.message)) throw lastError;
      }
    }
    if (!out.length) throw lastError ?? new Error(`${lp.file} is not in the running bundle`);
    return out;
  }

  /**
   * Sets the logpoint's breakpoint in whichever parsed bundle holds its file (the main one first), at the first of
   * its line's positions the runtime takes: Hermes refuses one with no code ("Breakpoint creation failed"), and a dev
   * bundle maps comments and closing braces too.
   */
  async #place(s: CdpSession, lp: Placed) {
    // Placed again in the same session (a reload): the old breakpoint goes first, or a line could run it twice.
    for (const bp of lp.bps) await s.send('Debugger.removeBreakpoint', {breakpointId: bp}).catch(() => undefined);
    lp.bps = [];
    let refused: {n: number; error?: string; last?: number} = {n: 0};
    for (const {scriptId, source, spots} of await this.#locate(lp)) {
      for (const spot of spots.slice(0, MAX_SPOTS)) {
        let r: {breakpointId: string; actualLocation?: {lineNumber: number; columnNumber?: number}};
        try {
          r = await s.send('Debugger.setBreakpoint', {location: {scriptId, lineNumber: spot.at.line, columnNumber: spot.at.column}, condition: conditionFor(lp.id, lp.exprs)});
        } catch (e) {
          if (s.closed) throw e;
          refused = {n: refused.n + 1, error: (e as Error).message, last: spot.line};
          continue;
        }
        lp.bps.push(r.breakpointId);
        lp.source = this.#rel(source);
        lp.codeLine = spot.line;
        // The runtime may move the breakpoint to the next statement it can stop at.
        lp.at = r.actualLocation ? {line: r.actualLocation.lineNumber, column: r.actualLocation.columnNumber ?? 0} : spot.at;
        lp.error = undefined;
        lp.placedAt = Date.now();
        return;
      }
    }
    throw new Error(`the app's runtime takes no breakpoint at ${lp.file}:${lp.line}${refused.last !== undefined && refused.last > lp.line ? ` or the lines after it up to ${refused.last}` : ''}: it refused all ${refused.n} places there ("${refused.error}") — put the logpoint on a line with a statement`);
  }

  async #placeAll(restarted = false) {
    const s = this.#session;
    if (!s || s.closed) return;
    await this.#enableDebugger(s);
    await this.#value(s, `${HELPER}, 0`).catch(() => undefined);
    for (const lp of this.#logpoints.values()) {
      try {
        await this.#place(s, lp);
      } catch (e) {
        lp.error = (e as Error).message;
      }
      // Counted once the attempt is over, so a restart and its placement time are read together.
      if (restarted) lp.restarts = (lp.restarts ?? 0) + 1;
    }
  }

  /** Collects recorded hits from the app; reattaches after the app restarted while logpoints exist. */
  async #tick() {
    if (!this.#logpoints.size) return;
    let s = this.#session;
    // Gone (the app restarted), or moved to another device's app by an eval there: back to the device the logpoints
    // are for — with several apps debuggable, any other one would do nothing — and their breakpoints set again.
    if (!s || s.closed || (this.#device && !pageMatches(s.page, this.#device))) {
      const was = s;
      try {
        s = await this.#open(this.#device, 0);
      } catch {
        return;
      }
      if (s !== was) {
        const restarted = this.#lost;
        this.#lost = false;
        await this.#placeAll(restarted).catch(() => undefined);
      }
    }
    const hits = await this.#value<{id: string; at: number; v: string}[]>(s, 'globalThis.__pitboxJs ? globalThis.__pitboxJs.drain() : []', 5000).catch(() => []);
    for (const h of hits ?? []) {
      const lp = this.#logpoints.get(h.id);
      if (!lp) continue;
      lp.count++;
      lp.hits.push({at: h.at, v: h.v});
      if (lp.hits.length > KEEP_HITS) lp.hits.shift();
    }
  }

  #startTimer() {
    if (this.#timer) return;
    // Hits live in the app until drained: a runtime that dies (a cold start by a notification, a crash) takes the
    // undrained ones with it, so the drain runs often.
    this.#timer = setInterval(() => void this.#tick().catch(() => undefined), 1000);
    this.#timer.unref();
  }

  /**
   * Serves source instead of bytecode while logpoints exist; reloads an app that runs bytecode and waits for its
   * new bundle. Answers whether it reloaded.
   */
  async #ensureSource(device?: string): Promise<boolean> {
    if (!this.#proxy.serveSourceForDebugger()) return false;
    // The app knows best (the in-app script carries how it was served); the proxy's memory is the fallback, and
    // it is empty after a daemon restart.
    let onBytecode = [...this.#proxy.servedKind.values()].includes('bytecode');
    try {
      const fromSource = await this.#value<boolean | null>(await this.#open(device), 'globalThis.__pitbox ? !!globalThis.__pitbox.fromSource : null');
      if (typeof fromSource === 'boolean') onBytecode = !fromSource;
    } catch {
      // no runtime to ask yet
    }
    if (!onBytecode) return false;
    const since = Date.now();
    await this.#reload();
    const end = since + 90_000;
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 250));
      try {
        const s = await this.#open(device);
        await this.#enableDebugger(s);
        if ([...this.#scripts.values()].some(x => isMain(x.url) && x.at >= since)) return true;
      } catch {
        // the app is between runtimes
      }
    }
    throw new Error('the app did not come back after the reload to source (logpoints need it); relaunch it and try again');
  }

  async log(at: string, exprs: string[], device?: string): Promise<{logpoint: Logpoint; reloaded: boolean}> {
    const {file, line} = parseAt(at);
    checkExprs(exprs);
    const lp: Placed = {id: `lp${++this.#seq}`, file, line, exprs, count: 0, hits: [], bps: [], restarts: 0};
    // A file the bundle does not hold, or a line with no code near it, fails here: before a reload to source,
    // which would restart the app for a logpoint that cannot be set.
    await this.#enableDebugger(await this.#open(device));
    await this.#locate(lp);
    const reloaded = await this.#ensureSource(device);
    const s = await this.#open(device);
    await this.#enableDebugger(s);
    await this.#value(s, `${HELPER}, 0`);
    try {
      await this.#place(s, lp);
    } catch (e) {
      if (!this.#logpoints.size) this.#proxy.serveBytecodeAgain();
      throw e;
    }
    this.#logpoints.set(lp.id, lp);
    this.#device = device;
    this.#startTimer();
    return {logpoint: this.#public(lp), reloaded};
  }

  #public({bps: _bps, ...lp}: Placed): Logpoint {
    return {...lp, hits: [...lp.hits], attached: !!this.#session && !this.#session.closed};
  }

  /** Logpoints with their hits so far (the newest `limit` each). */
  async hits(id?: string, limit = 20): Promise<{logpoints: Logpoint[]; paused: number}> {
    await this.#tick().catch(() => undefined);
    const lps = [...this.#logpoints.values()].filter(lp => !id || lp.id === id);
    if (id && !lps.length) throw new Error(`no logpoint ${id}`);
    return {logpoints: lps.map(lp => ({...this.#public(lp), hits: lp.hits.slice(-limit)})), paused: this.#paused};
  }

  /** Removes one logpoint or all; with none left the app goes back to bytecode on its next start. */
  async clear(id?: string): Promise<{cleared: string[]; bytecodeBack: boolean}> {
    await this.#tick().catch(() => undefined);
    const gone = [...this.#logpoints.values()].filter(lp => !id || lp.id === id);
    if (id && !gone.length) throw new Error(`no logpoint ${id}`);
    const s = this.#session;
    for (const lp of gone) {
      this.#logpoints.delete(lp.id);
      if (s && !s.closed) for (const bp of lp.bps) await s.send('Debugger.removeBreakpoint', {breakpointId: bp}).catch(() => undefined);
    }
    let bytecodeBack = false;
    if (!this.#logpoints.size) {
      clearInterval(this.#timer);
      this.#timer = undefined;
      if (s && !s.closed && this.#debuggerOn) await s.send('Debugger.disable').catch(() => undefined);
      this.#debuggerOn = false;
      this.#device = undefined;
      this.#lost = false;
      bytecodeBack = this.#proxy.serveBytecodeAgain();
    }
    return {cleared: gone.map(lp => lp.id), bytecodeBack};
  }

  #profiling?: CdpSession;

  /**
   * Starts the runtime's sampling profiler; answers false when no app is debuggable (a native app, or none
   * running), without waiting for one.
   */
  async profileStart(device?: string): Promise<boolean> {
    let s: CdpSession;
    try {
      // Right after a cold start the app's runtime is listed a moment later: a few seconds for it.
      s = await this.#open(device, 5000);
    } catch {
      return false;
    }
    await s.send('Profiler.stop').catch(() => undefined);
    await s.send('Profiler.start');
    this.#profiling = s;
    return true;
  }

  /** Stops the profiler started by `profileStart` and sums it up; undefined when none was started. */
  async profileStop(): Promise<JsProfile | undefined> {
    const s = this.#profiling;
    this.#profiling = undefined;
    if (!s) return undefined;
    if (s.closed) return {ms: 0, busyMs: 0, samples: 0, self: [], app: [], note: 'the app restarted during the measurement: no JS profile'};
    const {profile} = await s.send<{profile: CpuProfile}>('Profiler.stop', {}, 60_000);
    const sum = summarizeProfile(profile);
    const lines = new Map<ProfiledFn, {line: string; app: boolean} | undefined>();
    for (const f of [...sum.self.map(x => x.fn), ...sum.total.map(x => x.fn)]) {
      if (lines.has(f)) continue;
      if (isHostFn(f)) {
        lines.set(f, {line: `${f.name} (native)`, app: false});
        continue;
      }
      const src = await this.#index(f.url)
        .then(ix => sourceOf(ix, f.line, f.column))
        .catch(() => undefined);
      // Library code is everything under node_modules; the rest of the bundle is the app's.
      lines.set(f, src ? {line: `${f.name}  ${this.#rel(src.source)}:${src.line}`, app: !/(^|\/)node_modules\//.test(src.source)} : {line: `${f.name}  (bundle ${f.line + 1}:${f.column})`, app: false});
    }
    const self = mergeByFunction(
      sum.self.flatMap(x => {
        const l = lines.get(x.fn);
        return l ? [{at: l.line, ms: x.ms}] : [];
      }),
    );
    const app = mergeByFunction(
      sum.total.flatMap(x => {
        const l = lines.get(x.fn);
        return l?.app ? [{at: l.line, ms: x.ms}] : [];
      }),
    ).slice(0, 6);
    return {ms: sum.ms, busyMs: sum.busyMs, samples: sum.samples, self, app};
  }

  get page(): CdpPage | undefined {
    return this.#session?.page;
  }

  stop() {
    clearInterval(this.#timer);
    clearTimeout(this.#replacing);
    this.#timer = undefined;
    this.#logpoints.clear();
    this.#proxy.serveBytecodeAgain();
    this.#session?.close();
    this.#session = undefined;
  }
}
