// The test ids of a page in an Android WebView. The accessibility tree reports a page's text and roles but none of
// its ids (`data-testid`, `id`): a debuggable WebView (a debug build of a hybrid app) is asked for them through its
// DevTools socket, and each id is given to the tree node drawn where its element is.

import WebSocket from 'ws';

type Box = [number, number, number, number];
type TreeNode = {p: number; w: number; c: string; b: Box; id?: string};
type Tree = {windows?: {pkg?: string}[]; nodes?: TreeNode[]};
/** An element with an id, its box in CSS pixels of the page's viewport. */
export type DomId = {k: string; b: Box};
export type Target = {id: string; type: string; description?: string; webSocketDebuggerUrl?: string};

/** The process ids with a WebView DevTools socket, from `/proc/net/unix`. */
export const webviewSockets = (procNetUnix: string): number[] =>
  [...new Set([...procNetUnix.matchAll(/@webview_devtools_remote_(\d+)\s*$/gm)].map(m => Number(m[1])))];

/** The page a WebView on the screen shows: attached and visible, the one nearest the node's top-left corner. */
export const pickTarget = (targets: Target[], box: Box): Target | undefined => {
  const shown = targets
    .filter(t => t.type === 'page' && t.webSocketDebuggerUrl)
    .map(t => {
      let d: {attached?: boolean; visible?: boolean; empty?: boolean; screenX?: number; screenY?: number} = {};
      try {
        d = JSON.parse(t.description || '{}');
      } catch {
        // A target without the WebView description: kept, at no known place.
      }
      return {t, d};
    })
    .filter(({d}) => d.attached !== false && d.visible !== false && !d.empty);
  const far = (d: {screenX?: number; screenY?: number}) => (d.screenX === undefined ? 1e9 : Math.abs(d.screenX - box[0]) + Math.abs((d.screenY ?? 0) - box[1]));
  return shown.sort((a, b) => far(a.d) - far(b.d))[0]?.t;
};

/** Runs in the page: the elements with a test id or an id that show in the viewport. */
export const DOM_IDS = `(() => {
  const out = [];
  for (const e of document.querySelectorAll('[data-testid],[data-test-id],[data-test],[data-qa],[id]')) {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
    const k = e.getAttribute('data-testid') || e.getAttribute('data-test-id') || e.getAttribute('data-test') || e.getAttribute('data-qa') || e.id;
    if (k) out.push({k, b: [r.left, r.top, r.right, r.bottom]});
  }
  return {w: innerWidth, els: out};
})()`;

/**
 * Gives each node inside the WebView `web` (its index) that has no id the id of the smallest element over its centre
 * whose line matches it: the vertical extents overlap by most of both, so a paragraph's id goes to its text and not
 * a container's to everything in it. `scale` turns CSS pixels into screen pixels. Answers how many got one.
 */
export const attachIds = (tree: Tree, web: number, dom: {w: number; els: DomId[]}): number => {
  const nodes = tree.nodes ?? [];
  const wb = nodes[web]?.b;
  if (!wb || !dom.w) return 0;
  const scale = (wb[2] - wb[0]) / dom.w;
  const els = dom.els.map(e => ({k: e.k, b: [wb[0] + e.b[0] * scale, wb[1] + e.b[1] * scale, wb[0] + e.b[2] * scale, wb[1] + e.b[3] * scale] as Box}));
  const inside = (i: number) => {
    for (let p = nodes[i]!.p, n = 0; p >= 0 && n < 400; p = nodes[p]!.p, n++) if (p === web) return true;
    return false;
  };
  let given = 0;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.id || !inside(i)) continue;
    const cx = (n.b[0] + n.b[2]) / 2;
    const cy = (n.b[1] + n.b[3]) / 2;
    const h = n.b[3] - n.b[1];
    let best: {k: string; area: number} | undefined;
    for (const e of els) {
      if (cx < e.b[0] || cx > e.b[2] || cy < e.b[1] || cy > e.b[3]) continue;
      const eh = e.b[3] - e.b[1];
      const overlap = Math.min(n.b[3], e.b[3]) - Math.max(n.b[1], e.b[1]);
      if (overlap < 0.7 * Math.max(h, eh)) continue;
      const area = (e.b[2] - e.b[0]) * eh;
      if (!best || area < best.area) best = {k: e.k, area};
    }
    if (best) {
      n.id = best.k;
      given++;
    }
  }
  return given;
};

/** One evaluation over a DevTools WebSocket, closed after. */
const evaluate = (url: string, expression: string, timeoutMs: number): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {perMessageDeflate: false});
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('the WebView did not answer'));
    }, timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({id: 1, method: 'Runtime.evaluate', params: {expression, returnByValue: true}})));
    ws.on('message', data => {
      const m = JSON.parse(String(data)) as {id?: number; result?: {result?: {value?: unknown}}; error?: {message: string}};
      if (m.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result?.result?.value);
    });
    ws.on('error', e => {
      clearTimeout(timer);
      reject(e);
    });
  });

/** What the reader needs from adb. */
export type Adb = {
  shell: (command: string) => Promise<string>;
  forward: (socket: string) => Promise<number>;
  unforward: (port: number) => Promise<void>;
};

/**
 * Reads the ids of the pages in a device's WebViews into its trees. A forward per WebView process is kept while the
 * process lives; a WebView that is not debuggable (a release build) has no socket and costs one shell call a tree.
 */
export class WebViewIds {
  readonly #adb: Adb;
  readonly #ports = new Map<number, number>();
  #pids = new Map<string, {at: number; pid: number}>();

  constructor(adb: Adb) {
    this.#adb = adb;
  }

  /**
   * The tree with ids given to the nodes of its WebViews, as far as each answers within `budgetMs`. The whole
   * pass is bounded, adb's questions too (a busy device can take seconds to list its sockets): the tree is
   * answered on time without ids rather than late with them, and a pass cut off leaves the tree as it was.
   */
  async enrich(tree: Tree, budgetMs = 1500): Promise<number> {
    let open = true;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<number>(r => (timer = setTimeout(() => ((open = false), r(0)), budgetMs + 250)));
    try {
      return await Promise.race([this.#enrich(tree, budgetMs, () => open), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #enrich(tree: Tree, budgetMs: number, open: () => boolean): Promise<number> {
    const nodes = tree.nodes ?? [];
    const webs = nodes.map((n, i) => (/WebView$/.test(n.c) ? i : -1)).filter(i => i >= 0);
    if (!webs.length) return 0;
    const sockets = webviewSockets(await this.#adb.shell('cat /proc/net/unix'));
    if (!sockets.length) return 0;
    let given = 0;
    const deadline = Date.now() + budgetMs;
    for (const web of webs) {
      const pkg = tree.windows?.[nodes[web]!.w]?.pkg;
      const pid = pkg ? await this.#pid(pkg) : undefined;
      if (!pid || !sockets.includes(pid)) continue;
      const port = await this.#port(pid);
      const left = deadline - Date.now();
      if (left <= 0) break;
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(left)})).json()) as Target[];
      const target = pickTarget(targets, nodes[web]!.b);
      if (!target?.webSocketDebuggerUrl) continue;
      const dom = (await evaluate(target.webSocketDebuggerUrl, DOM_IDS, Math.max(100, deadline - Date.now()))) as {w: number; els: DomId[]};
      if (!open()) return given;
      given += attachIds(tree, web, dom);
    }
    for (const [pid, port] of this.#ports) {
      if (sockets.includes(pid)) continue;
      this.#ports.delete(pid);
      await this.#adb.unforward(port).catch(() => undefined);
    }
    return given;
  }

  /** The app's process, asked again after a few seconds (a relaunched app has a new one). */
  async #pid(pkg: string): Promise<number | undefined> {
    const kept = this.#pids.get(pkg);
    if (kept && Date.now() - kept.at < 5000) return kept.pid;
    if (!/^[\w.]+$/.test(pkg)) return undefined;
    const pid = Number((await this.#adb.shell(`pidof ${pkg}`).catch(() => '')).trim().split(/\s+/)[0]);
    if (!pid) return undefined;
    this.#pids.set(pkg, {at: Date.now(), pid});
    return pid;
  }

  async #port(pid: number): Promise<number> {
    const kept = this.#ports.get(pid);
    if (kept) return kept;
    const port = await this.#adb.forward(`webview_devtools_remote_${pid}`);
    this.#ports.set(pid, port);
    return port;
  }

  async stop() {
    for (const port of this.#ports.values()) await this.#adb.unforward(port).catch(() => undefined);
    this.#ports.clear();
  }
}
