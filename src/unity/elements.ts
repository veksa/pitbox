// What a Unity app shows. Unity draws its whole screen into one surface, so the system's accessibility tree has one node
// for it and nothing of what is on it. pitbox's Unity package (connect/unity), compiled into development builds, answers
// on a port of the device's loopback with the elements: their ids, texts, places and state. Here they are put into the
// runner's tree under the surface, so selectors, waits, presses and flows work as with any other app; touches and keys
// still go through the runner, as a finger's would.

import net from 'node:net';
import type {AppEvent} from '../drivers/android/events.ts';
import type {AndroidDriver} from '../drivers/android/driver.ts';
import type {UiNode, UiWindow} from '../ui/snapshot.ts';

type Tree = {windows: UiWindow[]; nodes: UiNode[]; size?: [number, number]};
type Box = UiNode['b'];
/** A node as the package sends it: every field there, empty when it does not apply. */
type AppNode = {p: number; c: string; b: Box; id: string; t: string; d: string; h: string; f: string; z: number};
type Answer = {
  id: number; ok: boolean; error: string; app: string; device: string; screen: [number, number]; nodes: AppNode[]; paused: boolean;
  idle: boolean; busy: boolean; set: boolean; limit: number; lines: LogLine[]; now: number;
};
export type LogLine = {n: number; l: 'log' | 'warn' | 'error' | 'exception'; m: string; stack: string; at: number};

// The same numbers are in connect/unity/Runtime/Channel.cs.
const FIRST_PORT = 40_000;
const PORTS = 8000;
const TRIES = 4;

/** Return and back, as the runners take keys (Android's codes). */
const KEY_ENTER = 66;
const KEY_BACK = 4;

/** How long the app may take to answer: it does so between two frames. */
const ANSWER_MS = 1500;
/** How long an app that has shown its elements may stall (it loads something, the host is busy) before they count as not seen. */
const STALL_MS = 10_000;
const CONNECT_MS = 1000;
/** After an app that does not answer, how long until it is asked again by what can do without it. */
const SILENT_MS = 1000;

/**
 * The port the package listens on: from the app's id, and on a simulator from its udid too, as all simulators share the
 * Mac's loopback; on a device whose port is taken, the next one (`attempt`).
 */
export const unityPort = (app: string, udid: string, attempt = 0): number => {
  let hash = 2166136261;
  for (const c of `${udid}/${app}`) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619) >>> 0;
  return FIRST_PORT + (((hash % PORTS) + attempt) % PORTS);
};

/** How the app's pixels lie on the screen the runner measures (points on iOS, a letterboxed surface). */
type Place = {x: number; y: number; sx: number; sy: number};

const area = (b: Box) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

type Size = {width: number; height: number};

/**
 * The node of the surface Unity draws into: the largest of the app's windows, the innermost of equal ones. The app may
 * have more than one: on Android its text input is an empty dialog right above the keyboard, listed first. An app whose
 * window has no node at all (XCUITest lists nothing of a view with no accessibility) gets one where the runner says the
 * window stands (a letterboxed app), or as large as the screen.
 */
export const surfaceOf = (tree: Tree, app: string, screen: () => Promise<Size>): Promise<{tree: Tree; surface?: number}> | {tree: Tree; surface?: number} => {
  const isMine = (w: UiWindow | undefined) => w?.pkg === app && w.type === 'app';
  const window = tree.windows.findIndex(isMine);
  if (window < 0) return {tree};
  let best: number | undefined;
  tree.nodes.forEach((n, i) => {
    if (isMine(tree.windows[n.w]) && area(n.b) > 0 && (best === undefined || area(n.b) >= area(tree.nodes[best]!.b))) best = i;
  });
  if (best !== undefined) return {tree, surface: best};
  const at = (b: Box) => ({tree: {...tree, nodes: [...tree.nodes, {p: -1, w: window, c: 'View', b}]}, surface: tree.nodes.length});
  const own = tree.windows[window]!.b;
  return own ? at(own) : screen().then(({width, height}) => at([0, 0, width, height]));
};

/** The tree with the app's elements under its surface, and how they were placed. */
export const withElements = (tree: Tree, surface: number, screen: [number, number], elements: AppNode[]): {tree: Tree; place: Place} => {
  const at = tree.nodes[surface]!;
  const place = {x: at.b[0], y: at.b[1], sx: (at.b[2] - at.b[0]) / (screen[0] || 1), sy: (at.b[3] - at.b[1]) / (screen[1] || 1)};
  const first = tree.nodes.length;
  const added = elements.map((e): UiNode => ({
    p: e.p < 0 ? surface : first + e.p,
    w: at.w,
    c: e.c,
    b: [Math.round(place.x + e.b[0] * place.sx), Math.round(place.y + e.b[1] * place.sy), Math.round(place.x + e.b[2] * place.sx), Math.round(place.y + e.b[3] * place.sy)],
    ...(e.id ? {id: e.id} : {}),
    ...(e.t ? {t: e.t} : {}),
    ...(e.d ? {d: e.d} : {}),
    ...(e.h ? {h: e.h} : {}),
    ...(e.f ? {f: e.f} : {}),
    ...(e.z ? {z: e.z} : {}),
  }));
  // The surface itself is nothing to press or read: what is on it is.
  const {d: _d, t: _t, f: _f, z: _z, ...bare} = at;
  return {tree: {...tree, nodes: [...tree.nodes.slice(0, surface), bare, ...tree.nodes.slice(surface + 1), ...added]}, place};
};

/**
 * How the host reaches a port of the device's loopback: a simulator's is the Mac's own, an emulator's goes through adb.
 * `appKeys`: return and back go to the app's field, as the system cannot send them there (iOS).
 */
export type UnityRoute = {udid: string; reach: (port: number) => Promise<number>; leave: (port: number) => Promise<void>; appKeys?: boolean};

/** Through adb's forward, one per connection. */
export const androidRoute = (adb: Pick<AndroidDriver, 'forward' | 'unforward'>, serial: string): UnityRoute => ({
  udid: '',
  reach: port => adb.forward(serial, `tcp:${port}`),
  leave: port => adb.unforward(serial, port),
});

/** One connection to the app: a line a question, a line an answer. */
class Line {
  readonly #socket: net.Socket;
  readonly #waits = new Map<number, (a: Answer | Error) => void>();
  #rest = '';
  #last = 0;
  closed = false;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (text: string) => {
      const lines = (this.#rest + text).split('\n');
      this.#rest = lines.pop()!;
      for (const line of lines) {
        const a = JSON.parse(line) as Answer;
        this.#waits.get(a.id)?.(a);
      }
    });
    const end = () => {
      this.closed = true;
      for (const done of this.#waits.values()) done(new Error('the app closed the connection'));
    };
    socket.on('close', end);
    socket.on('error', end);
  }

  static open(port: number): Promise<Line> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({port, host: '127.0.0.1'});
      const timer = setTimeout(() => socket.destroy(new Error('no connection')), CONNECT_MS);
      socket.once('error', e => (clearTimeout(timer), reject(e)));
      socket.once('connect', () => (clearTimeout(timer), socket.unref(), resolve(new Line(socket))));
    });
  }

  ask(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
    const id = ++this.#last;
    return new Promise((resolve, reject) => {
      const done = (a: Answer | Error) => {
        clearTimeout(timer);
        this.#waits.delete(id);
        if (a instanceof Error) reject(a);
        else if (a.ok) resolve(a);
        else reject(new Error(a.error));
      };
      const timer = setTimeout(() => done(new Error(`no answer to ${cmd} in ${timeoutMs} ms`)), timeoutMs);
      if (this.closed) return done(new Error('the app closed the connection'));
      this.#waits.set(id, done);
      this.#socket.write(`${JSON.stringify({id, cmd, ...args})}\n`);
    });
  }

  close() {
    this.#socket.destroy();
  }
}

/** The elements of one Unity app on one device, and its log. */
export class UnityElements {
  readonly app: string;
  readonly #route: UnityRoute;
  #line?: Line;
  #opening?: Promise<Line>;
  #leave?: () => Promise<void>;
  /** Until when an app that did not answer is left alone. */
  #silentUntil = 0;
  /** The app answered its last tree: a silence now is a stall, waited out once. */
  #shows = false;
  /** Set by a tree with the app in front, cleared by one without it. */
  #place?: Place;
  #surface: Box = [0, 0, 0, 0];
  /** The size of the screen in the runner's units, for an app window with no node of its own, and the size the app had by then. */
  #screen?: Size & {of: string};
  #errors: AppEvent[] = [];
  #stalls: {at: number; ms: number}[] = [];
  #seen = 0;

  constructor(app: string, route: UnityRoute) {
    this.app = app;
    this.#route = route;
  }

  async #open(): Promise<Line> {
    let why = new Error('nobody listens');
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const port = unityPort(this.app, this.#route.udid, attempt);
      const local = await this.#route.reach(port);
      const line = await Line.open(local).catch((e: Error) => void (why = e));
      const hello = await line?.ask('hello', {}, ANSWER_MS).catch((e: Error) => void (why = e));
      if (line && hello && hello.app === this.app && hello.device === this.#route.udid) {
        this.#leave = () => this.#route.leave(local);
        // Another process of the app numbers its lines anew.
        this.#seen = 0;
        return line;
      }
      line?.close();
      await this.#route.leave(local);
    }
    throw why;
  }

  async #ask(cmd: string, args: Record<string, unknown> = {}, timeoutMs = ANSWER_MS): Promise<Answer> {
    if (this.#line?.closed) await this.close();
    this.#opening ??= this.#open();
    try {
      this.#line = await this.#opening;
      return await this.#line.ask(cmd, args, timeoutMs);
    } catch (e) {
      this.#silentUntil = Date.now() + SILENT_MS;
      if (!this.#line || this.#line.closed) await this.close();
      throw e;
    }
  }

  async close(): Promise<void> {
    this.#line?.close();
    const leave = this.#leave;
    this.#line = this.#opening = this.#leave = undefined;
    await leave?.().catch(() => undefined);
  }

  /** The runner's command `cmd` with the app's part in it (`UiHooks.around`). */
  async around(cmd: string, args: Record<string, unknown> | undefined, next: () => Promise<Record<string, unknown>>, call: (cmd: string) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    if (cmd === 'tree') return this.#tree((await next()) as Tree, async () => (await call('info')) as Size);
    if (cmd === 'focus' && this.#place) {
      // The system knows no field in there, at most the keyboard's own line of text above the keys.
      const surface: Tree = {windows: [{type: 'app', title: '', pkg: this.app}], nodes: [{p: -1, w: 0, c: 'View', b: this.#surface}]};
      const fields = (await this.#tree(surface)).nodes.filter(n => n.f?.includes('e'));
      if (fields.length) return {input: fields.find(n => n.f!.includes('F'))};
    }
    if (cmd === 'text' && this.#place) {
      const {x, y, sx, sy} = this.#place;
      const b = args?.bounds as Box | undefined;
      const bounds = b && [(b[0] - x) / sx, (b[1] - y) / sy, (b[2] - x) / sx, (b[3] - y) / sy].map(Math.round);
      const a = await this.#ask('text', {text: args?.text, append: args?.append === true, ...(bounds ? {bounds} : {})}).catch(() => undefined);
      if (a?.set) return {set: true, ...(a.limit ? {limit: a.limit} : {})};
    }
    if (cmd === 'key' && this.#route.appKeys && (args?.code === KEY_ENTER || args?.code === KEY_BACK) && !args.meta && this.#place) {
      // XCUITest sees no field in the surface, so it has nothing to send return to, and no back to close the keyboard
      // with: the field that has the keyboard lets go of it, as the keyboard's own return would make it.
      const a = await this.#ask('done', {submit: args.code === KEY_ENTER}).catch(() => undefined);
      if (a?.set) return {};
    }
    return next();
  }

  async #tree(read: Tree, measure?: () => Promise<Size>): Promise<Tree> {
    let measured: Size | undefined;
    const screen = async () => (measured = this.#screen ?? (await measure!()));
    let {tree, surface} = await surfaceOf(read, this.app, screen);
    this.#place = undefined;
    if (surface === undefined) return read;
    try {
      const wait = this.#shows ? STALL_MS : ANSWER_MS;
      this.#shows = false;
      const asked = Date.now();
      const a = await this.#ask('tree', {}, wait).finally(() => {
        const ms = Date.now() - asked;
        if (wait === STALL_MS && ms > ANSWER_MS) this.#stalls = [...this.#stalls, {at: asked, ms}].slice(-200);
      });
      this.#shows = true;
      if (measured) {
        const of = a.screen.join();
        // The app has turned or changed its size since the screen was measured.
        if (this.#screen && this.#screen.of !== of) {
          this.#screen = undefined;
          ({tree, surface} = await surfaceOf(read, this.app, screen) as {tree: Tree; surface: number});
        }
        // In the middle of a turn the two may still disagree: such a size is not kept.
        if (measured.width > measured.height === a.screen[0] > a.screen[1]) this.#screen = {...measured, of};
      }
      const put = withElements(tree, surface, a.screen, a.nodes);
      this.#place = put.place;
      this.#surface = tree.nodes[surface]!.b;
      return put.tree;
    } catch (e) {
      const d = `a Unity app whose elements are not seen: ${(e as Error).message} (pitbox's Unity package, port ${unityPort(this.app, this.#route.udid)}): still starting, or a build without the package, see docs/unity.md`;
      return {...tree, nodes: tree.nodes.map((n, i) => (i === surface ? {...n, d} : n))};
    }
  }

  /** Waits until the app's elements stand still for `quietMs`; undefined when the app cannot tell. */
  async quiet(quietMs: number, timeoutMs: number): Promise<{idle: boolean; busy: boolean} | undefined> {
    if (Date.now() < this.#silentUntil) return undefined;
    const a = await this.#ask('quiet', {quiet: quietMs, timeout: timeoutMs}, timeoutMs + ANSWER_MS).catch(() => undefined);
    return a && !a.paused ? {idle: a.idle, busy: a.busy} : undefined;
  }

  /** The lines of the player's log the app keeps, the oldest first. */
  async log(since = 0): Promise<LogLine[]> {
    const a = await this.#ask('log', {since});
    const off = Date.now() - a.now;
    return a.lines.map(l => ({...l, at: l.at + off}));
  }

  /** Since `since` (ms): how long the app kept its elements to itself, each time it was longer than an app may. */
  stalls(since: number): {at: number; ms: number}[] {
    return this.#stalls.filter(s => s.at >= since);
  }

  /** Exceptions nobody caught since `since` (ms): Unity logs them and goes on. */
  async errors(since: number): Promise<AppEvent[]> {
    if (Date.now() >= this.#silentUntil) {
      const lines = await this.log(this.#seen).catch(() => []);
      this.#seen = lines.at(-1)?.n ?? this.#seen;
      const found = lines.filter(l => l.l === 'exception');
      this.#errors = [...this.#errors, ...found.map(l => ({at: l.at, kind: 'js-error' as const, summary: l.m, lines: l.stack.split('\n').filter(Boolean)}))].slice(-50);
    }
    return this.#errors.filter(e => e.at >= since);
  }
}
