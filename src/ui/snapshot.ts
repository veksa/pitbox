// What an agent sees of a screen: one short line per node worth acting on or reading, with a ref (`@e12`).
// An interactive container without a label takes its descendants' text and those text nodes are folded into
// it, so a button is one line, not three. Platform-neutral: drivers produce `UiNode`s.

export type Bounds = [number, number, number, number];

export type UiNode = {
  /** Parent index in the flat list, -1 for a root. */
  p: number;
  /** Window index. */
  w: number;
  /** Class name without package. */
  c: string;
  b: Bounds;
  id?: string;
  t?: string;
  d?: string;
  h?: string;
  /** Flags: c clickable, l long-clickable, f focusable, F focused, A a11y-focused, e editable, s scrollable, x/X checkable/checked, S selected, d disabled, p password. */
  f?: string;
  /** Place in the window's painting, later on top (Android): follows elevation, unlike the tree's order. */
  z?: number;
  /** The error a field shows ("Enter a valid email"), Android's `AccessibilityNodeInfo.getError`. */
  er?: string;
  /**
   * Only part of it in sight though all of it would fit (web): cut by the window's edge or by an ancestor that clips
   * its overflow. Bounds are the part in the window; `scroll … until` goes on until it is whole.
   */
  cut?: true;
};

/** `b`: where the app stands on its screen, when the runner says it: a foldable iPhone's, which has two. */
export type UiWindow = {type: string; title: string; pkg: string; b?: [number, number, number, number]};

/** Packages of the platform's own apps: the permission controller, the package installer, the launcher. */
const SYSTEM_APP = /^com\.(google\.)?android\.(permissioncontroller|packageinstaller|launcher|apps\.nexuslauncher)/;
const PERMISSION_APP = /^com\.(google\.)?android\.(permissioncontroller|packageinstaller)$/;
// The process an Apple runner reads system alerts from (permissions, "Open in …?"): iOS's shell, visionOS's.
const SHELL_ALERT = /^com\.apple\.(springboard|RealityNotifications)$/;
// An alert or an action sheet the app presents (Apple runner node types): while it is up, nothing behind it takes a tap.
const MODAL = /^(Alert|Sheet)$/;
const SCROLL_BAR = /^(Vertical|Horizontal) scroll bar, (\d+) pages?$/;

/**
 * Whether `n`, a node of `before`, is a button of a system alert that `after` still shows: the shell's alert (an Apple
 * runner's permission request, "Open in …?"), Android's runtime permission request (its Allow / Don't allow, not its
 * precise / approximate choice) or an Android dialog's button. Every such button closes its alert: one still there
 * did not take the tap.
 */
export const shellAlertButtonStays = (before: Pick<Snapshot, 'windows' | 'nodes'>, n: UiNode, after: Pick<Snapshot, 'windows' | 'nodes'>): boolean => {
  const alert = (pkg: string) => SHELL_ALERT.test(pkg) || (PERMISSION_APP.test(pkg) && n.c === 'Button');
  if (alert(before.windows[n.w]?.pkg ?? '')) return after.nodes.some(m => alert(after.windows[m.w]?.pkg ?? '') && m.c === n.c && m.id === n.id && m.t === n.t && m.d === n.d);
  // An Android dialog's button: the same dialog still there, its words and the button where they were. A dialog the
  // button brought up next (an "Are you sure?" after a first question) says something else and is left alone.
  if (!dialogButton(n)) return false;
  const words = (x: Pick<Snapshot, 'nodes'>, w: number) => x.nodes.filter(m => m.w === w && !dialogButton(m)).map(m => m.t ?? '').filter(Boolean).join('\n');
  const said = words(before, n.w);
  return after.nodes.some(m => dialogButton(m) && m.id === n.id && m.t === n.t && m.b.join() === n.b.join() && words(after, m.w) === said);
};

/**
 * Whether `n` is a button of an Android dialog (`android:id/button1`…`button3` of an AlertDialog, which React
 * Native's `Alert` shows too): each closes its dialog, which takes a touch only once it has come in.
 */
export const dialogButton = (n: UiNode): boolean => /^button[123]$/.test(n.id ?? '');

/**
 * Whether `n`, a node of `snap`, is in a system alert: the shell's (an Apple runner's permission request, "Open in …?")
 * or Android's runtime permission request.
 */
export const inSystemAlert = (snap: Pick<Snapshot, 'windows'>, n: UiNode): boolean => {
  const pkg = snap.windows[n.w]?.pkg ?? '';
  return SHELL_ALERT.test(pkg) || PERMISSION_APP.test(pkg);
};

/**
 * The shell's alert (an Apple runner's permission request, "Open in …?") over the app when `n` is not in it: the
 * system takes every touch until it is answered, so a tap on the app around its frame does nothing. Its title or
 * first words; undefined when no such alert is up, or `n` is in it. iOS's offer to save a password is left out:
 * pitbox declines it by itself.
 */
export const shellAlertOver = (snap: Pick<Snapshot, 'windows' | 'nodes'>, n: UiNode): string | undefined =>
  SHELL_ALERT.test(snap.windows[n.w]?.pkg ?? '') ? undefined : shellAlert(snap);

/** The shell's alert up over the app (an Apple runner's permission request): its title or first words. */
export const shellAlert = (snap: Pick<Snapshot, 'windows' | 'nodes'>): string | undefined => {
  const w = snap.windows.findIndex(x => SHELL_ALERT.test(x.pkg));
  if (w < 0) return undefined;
  const nodes = snap.nodes.filter(m => m.w === w);
  if (!nodes.some(m => m.c === 'Button') || passwordOffer(snap)) return undefined;
  return snap.windows[w]!.title || nodes.find(m => m.t)?.t || 'a system alert';
};

/**
 * A system alert's buttons that flows name in English, found in the device's language too: Android's permission
 * request by its button's id, the shell's alert (an Apple runner's permission request) by the button's text in the
 * languages below. Apostrophes compare as `'`.
 */
const ALERT_BUTTONS = new Map<string, {ids: string[]; words: string[]}>([
  ['allow', {ids: ['permission_allow_button'], words: ['allow', 'разрешить', 'дозволити', 'erlauben', 'autoriser', 'permitir', 'consenti', 'toestaan']}],
  ["don't allow", {ids: ['permission_deny_button'], words: ["don't allow", 'не разрешать', 'запретить', 'не дозволяти', 'nicht erlauben', 'ne pas autoriser', 'no permitir', 'non consentire', 'niet toestaan']}],
  ['allow full access', {ids: [], words: ['allow full access', 'разрешить полный доступ']}],
]);
const apostrophes = (s: string) => s.replace(/[‘’ʼ]/g, "'");

/** The question of a runtime permission request over the app ("Allow MyApp to send you notifications?"), if any. */
export const permissionPrompt = (snap: Pick<Snapshot, 'windows' | 'nodes'>): string | undefined => {
  const w = snap.windows.findIndex(x => PERMISSION_APP.test(x.pkg));
  if (w < 0) return undefined;
  const nodes = snap.nodes.filter(n => n.w === w);
  return (nodes.find(n => n.id === 'permission_message') ?? nodes.find(n => n.t && /\?\s*$/.test(n.t)))?.t ?? 'a permission request';
};

/**
 * iOS's offer to keep a password the app just signed in with ("Save Password?", "Update Password?"). It covers the
 * app — what is under it is not in the tree — and the system shows it after any sign-in with a password field,
 * so no check is ever about it. Returns the button that declines it.
 */
export const passwordOffer = (snap: Pick<Snapshot, 'nodes'>): {title: string; decline: UiNode} | undefined => {
  const text = (n: UiNode) => (n.t ?? n.d ?? '').trim();
  const title = snap.nodes.map(text).find(t => /^(save|update) password\?$/i.test(t));
  if (!title) return undefined;
  const decline = snap.nodes.find(n => /^not now$/i.test(text(n)));
  return decline ? {title, decline} : undefined;
};

/**
 * A phone maker's own notice over the app, not the platform's: HyperOS and MIUI open an activity of theirs ("<app>
 * has crashed repeatedly… check for updates") after an app crashed a few times, some seconds later and over whatever
 * is in front. Only information, it hides the app from every check: its window's title, if one is there.
 */
const VENDOR_NOTICE = /^com\.miui\.thirdappassistant$/;
export const vendorNotice = (snap: Pick<Snapshot, 'windows'>): string | undefined => {
  const w = snap.windows.find(x => VENDOR_NOTICE.test(x.pkg));
  return w ? w.title || w.pkg : undefined;
};

/**
 * React Native's warnings or errors toast in a debug build ("Open debugger to view warnings."). After the first
 * warning it sits over the bottom of every screen — a tab bar under it takes no taps — and no check is about it.
 * Returns it and its dismiss button: the control without a label inside it, on its right.
 */
export const logBoxToast = (snap: Pick<Snapshot, 'nodes'>): {toast: UiNode; dismiss: UiNode} | undefined => {
  const toast = snap.nodes.find(n => /open debugger to view (warnings|errors)/i.test(n.t ?? n.d ?? ''));
  if (!toast) return undefined;
  const [x1, y1, x2, y2] = toast.b;
  const dismiss = snap.nodes.find(
    n => n !== toast && interactive(n) && !n.t && !n.d && n.b[0] >= (x1 + x2) / 2 && n.b[2] <= x2 && n.b[1] >= y1 && n.b[3] <= y2,
  );
  return dismiss ? {toast, dismiss} : undefined;
};

export type Snapshot = {
  windows: UiWindow[];
  nodes: UiNode[];
  lines: string[];
  /** ref → node index */
  refs: Map<string, number>;
  /** node index → ref, for nodes that got a line */
  refOf: Map<number, string>;
  /** node index → the string its line quotes (its text, or the label folded in from its children) */
  shown?: Map<number, string>;
};

const has = (n: UiNode, flag: string) => (n.f ?? '').includes(flag);

/**
 * The back button of the navigation bar on top, for `key back` where the platform has no back key (iOS): UIKit's
 * own (`BackButton`), or else the leftmost button of a navigation bar when it sits at the bar's start. The last bar
 * in reading order is the one on top (a pushed screen, the detail of a split view). Without a navigation bar, a
 * button named back at the top left of a header the app draws itself.
 */
export const backButton = (snap: Pick<Snapshot, 'nodes'>, screen?: {width: number; height: number}): number | undefined => {
  const bars = snap.nodes.flatMap((n, i) => (n.c === 'NavigationBar' ? [i] : []));
  const inBar = (i: number, bar: number) => {
    for (let k = snap.nodes[i]!.p, seen = 0; k >= 0 && seen < 64; k = snap.nodes[k]!.p, seen++) if (k === bar) return true;
    return false;
  };
  for (const bar of bars.reverse()) {
    const buttons = snap.nodes.flatMap((n, i) => (n.c === 'Button' && inBar(i, bar) ? [i] : []));
    const own = buttons.find(i => snap.nodes[i]!.id === 'BackButton');
    if (own !== undefined) return own;
    const [x1, , x2] = snap.nodes[bar]!.b;
    const first = buttons.sort((a, b) => snap.nodes[a]!.b[0] - snap.nodes[b]!.b[0])[0];
    if (first !== undefined && snap.nodes[first]!.b[2] <= x1 + (x2 - x1) / 3) return first;
  }
  // A bar that is not one to the runner (a header drawn by JS) still often carries UIKit's id for its back button.
  const any = snap.nodes.findLastIndex(n => n.c === 'Button' && n.id === 'BackButton');
  if (any >= 0) return any;
  // A header an app draws itself (React Native, Flutter, a web view): a button named back at the screen's top left.
  // The screen's size: a screen of few nodes reaches only partway down.
  const right = screen?.width ?? Math.max(0, ...snap.nodes.map(n => n.b[2]));
  const bottom = screen?.height ?? Math.max(0, ...snap.nodes.map(n => n.b[3]));
  const drawn = snap.nodes
    .flatMap((n, i) => (interactive(n) && n.b[1] < bottom * HEADER_SHARE && n.b[2] <= right * 0.4 && [n.t, n.d, n.id].some(v => v && BACK_NAME.test(v)) ? [i] : []))
    .sort((a, b) => snap.nodes[a]!.b[1] - snap.nodes[b]!.b[1] || snap.nodes[a]!.b[0] - snap.nodes[b]!.b[0]);
  return drawn[0];
};

/** How far down the screen a header an app draws itself reaches, as a share of the screen. */
const HEADER_SHARE = 0.2;
/** A back button's name: the word on its own (`Back`, `Go back`, `header-back`, not `Feedback`), or its symbol. */
const BACK_NAME = /(?:^|[^a-z])(?:go )?back(?:[^a-z]|$)|^назад$|chevron[._-]?(?:left|backward)|arrow[._-]?(?:left|back(?:ward)?)/i;
/**
 * What the app draws over a control of a navigation bar at the point `at` (Apple runners): a node listed ahead of the
 * control's bar that holds the point and shows something — a text, a control, an image. UIKit lists a navigation bar
 * before its screen's content, so what comes ahead of the bar is drawn by the app's root over the whole navigator: a
 * toast after a save covers the back button, and a tap there goes to the toast. A container that shows nothing of its
 * own (the toasts' holder, as wide as the screen) does not count. Undefined when the control is not in a navigation
 * bar or nothing covers the point.
 */
export const overBar = (snap: Pick<Snapshot, 'nodes'>, index: number, at: {x: number; y: number}): number | undefined => {
  const ancestors = new Set<number>();
  for (let k = snap.nodes[index]?.p ?? -1, seen = 0; k >= 0 && seen < 64; k = snap.nodes[k]!.p, seen++) ancestors.add(k);
  const bar = [...ancestors].find(k => snap.nodes[k]!.c === 'NavigationBar');
  if (bar === undefined) return undefined;
  const w = snap.nodes[index]!.w;
  const shows = (m: UiNode) => interactive(m) || !!m.t || !!m.d || /image/i.test(m.c);
  for (let j = 0; j < bar; j++) {
    const m = snap.nodes[j]!;
    if (m.w !== w || ancestors.has(j) || has(m, 's') || !shows(m)) continue;
    if (at.x >= m.b[0] && at.x < m.b[2] && at.y >= m.b[1] && at.y < m.b[3]) return j;
  }
  return undefined;
};
/**
 * Where to tap to close a context menu that is all the app shows (iOS hides the app under it from accessibility):
 * the app's tree is then a narrow list of buttons and little else, and a tap outside the menu closes it. Undefined
 * when the screen is not such a menu, or no spot outside it is free.
 */
export const menuOutside = (snap: Pick<Snapshot, 'nodes' | 'windows'>, width: number, height: number): {x: number; y: number} | undefined => {
  const app = snap.windows.findIndex(w => w.type === 'app');
  if (app < 0) return undefined;
  const nodes = snap.nodes.map((n, i) => ({n, i})).filter(({n}) => n.w === app);
  const roots = nodes.filter(({n}) => n.p === -1);
  if (!roots.length || roots.length > 3) return undefined;
  const menu = roots.find(({n, i}) => {
    if (!(n.f ?? '').includes('s') || n.b[2] - n.b[0] > width * 0.85) return false;
    const kids = nodes.filter(k => k.n.p === i);
    return kids.some(k => k.n.c === 'Button') && kids.every(k => k.n.c === 'Button' || k.n.c === 'Other');
  });
  if (!menu || nodes.some(({n}) => (n.f ?? '').includes('e'))) return undefined;
  const inside = (x: number, y: number) => nodes.some(({n}) => x >= n.b[0] - 8 && x <= n.b[2] + 8 && y >= n.b[1] - 8 && y <= n.b[3] + 8);
  // Clear of the status bar and the home indicator.
  const spots = [
    {x: width / 2, y: height * 0.12},
    {x: width / 2, y: height * 0.88},
    {x: width * 0.1, y: height / 2},
    {x: width * 0.9, y: height / 2},
  ].map(p => ({x: Math.round(p.x), y: Math.round(p.y)}));
  return spots.find(p => !inside(p.x, p.y));
};
export const interactive = (n: UiNode) => /[clesxX]/.test(n.f ?? '');

const role = (n: UiNode): string => {
  const c = n.c.toLowerCase();
  if (has(n, 'e') || c.includes('edittext')) return 'field';
  if (has(n, 'x') || has(n, 'X') || /checkbox|switch|toggle|radio/.test(c)) return 'check';
  if (c === 'select') return 'select';
  if (c === 'toast') return 'toast';
  if (c.includes('button')) return 'button';
  if (has(n, 's') || /scroll|recycler|listview|pager|gridview/.test(c)) return 'list';
  if (c.includes('image')) return has(n, 'c') ? 'button' : 'image';
  if (c.includes('textview') || c === 'text') return has(n, 'c') ? 'button' : 'text';
  if (has(n, 'c')) return 'button';
  return 'view';
};

const clean = (s: string, max = 80) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** Descendant indexes per node, from the flat parent links. */
const childrenOf = (nodes: UiNode[]) => {
  const kids = new Map<number, number[]>();
  nodes.forEach((n, i) => {
    const list = kids.get(n.p) ?? [];
    list.push(i);
    kids.set(n.p, list);
  });
  return kids;
};

const descendants = (kids: Map<number, number[]>, i: number): number[] => {
  const out: number[] = [];
  const stack = [...(kids.get(i) ?? [])];
  while (stack.length) {
    const j = stack.shift()!;
    out.push(j);
    stack.push(...(kids.get(j) ?? []));
  }
  return out;
};

export type SnapshotOptions = {
  /** Include system UI (status and navigation bars). */
  system?: boolean;
  /** Screen height, to mark nodes below the fold. */
  height?: number;
  /** Append each node's bounds `[l,t,r,b]` — for gestures that need coordinates. */
  bounds?: boolean;
};

/**
 * A control an Apple runner lists as a plain element whose accessibility value is its state — a radio button or a
 * checkbox a cross-platform framework draws as a view: "radio button, checked", "checkbox, unchecked" — is
 * checkable, and checked or not, as a native one is: `[on]`, `[off]` and `[checked]` find it.
 */
const VALUE_STATE = /^(?:[a-z ]+,\s*)?(checked|unchecked)$/i;
export const checkedByValue = (n: UiNode): UiNode => {
  const m = n.d && !/[xX]/.test(n.f ?? '') ? VALUE_STATE.exec(n.d.trim()) : null;
  return m ? {...n, f: `${n.f ?? ''}${m[1]!.toLowerCase() === 'checked' ? 'X' : 'x'}`} : n;
};

export const buildSnapshot = (windows: UiWindow[], read: UiNode[], opts: SnapshotOptions = {}): Snapshot => {
  const nodes = read.map(checkedByValue);
  const kids = childrenOf(nodes);
  const hidden = new Set<number>();
  const label = new Map<number, string>();

  // iOS lists two scroll indicators per scroller ("Vertical scroll bar, 2 pages" with "0%"): two lines that say
  // nothing to act on. Hidden; a vertical one over more than a page moves onto its scroller's line as `[2 pages 0%]`.
  const scrolled = new Map<number, string>();
  nodes.forEach((n, i) => {
    const w = windows[n.w];
    // System UI windows (bars, and on XR the shell's own panels and window captions) unless asked for.
    if (!opts.system && w && w.pkg?.startsWith('com.android.systemui')) hidden.add(i);
    const bar = SCROLL_BAR.exec(n.t ?? '');
    if (!bar) return;
    hidden.add(i);
    if (bar[1] !== 'Vertical' || bar[2] === '1') return;
    let k = n.p;
    while (k >= 0 && !has(nodes[k]!, 's')) k = nodes[k]!.p;
    if (k >= 0 && !scrolled.has(k)) scrolled.set(k, `${bar[2]} pages${n.d ? ` ${n.d}` : ''}`);
  });

  // Fold unlabelled interactive containers with their text descendants — but not lists (they hold many items),
  // and never through another interactive descendant, whose texts are its own.
  nodes.forEach((n, i) => {
    if (hidden.has(i) || !interactive(n) || n.t || n.d || has(n, 'e') || has(n, 's')) return;
    const texts: string[] = [];
    const stack = [...(kids.get(i) ?? [])];
    while (stack.length) {
      const j = stack.shift()!;
      const m = nodes[j]!;
      if (interactive(m)) continue;
      const s = m.t ?? m.d;
      if (s && !m.id) {
        texts.push(s);
        hidden.add(j);
      }
      stack.push(...(kids.get(j) ?? []));
    }
    if (texts.length) label.set(i, texts.slice(0, 3).join(' · '));
  });

  // A node whose text or description already says what its children say (React Native gives a view the label of
  // the text inside it: `view "Home"` over `text "Home"`): the children without ids add nothing but tokens.
  nodes.forEach((n, i) => {
    if (hidden.has(i) || !(n.t ?? n.d)) return;
    const d = `${n.t ?? ''} ${n.d ?? ''}`.toLowerCase();
    const stack = [...(kids.get(i) ?? [])];
    while (stack.length) {
      const j = stack.shift()!;
      const m = nodes[j]!;
      if (interactive(m)) continue;
      const s = (m.t ?? m.d)?.toLowerCase();
      if (s && !m.id && d.includes(s)) hidden.add(j);
      stack.push(...(kids.get(j) ?? []));
    }
  });

  // A view that is only an id around one text (`view #banner-title` over `text "Welcome"`): one line,
  // `view "Welcome" #banner-title`. Both selectors still find it. On iOS React Native's text comes as the view's
  // sibling, in the same rectangle, rather than as its child.
  const same = (a: Bounds, b: Bounds) => a.every((v, k) => v === b[k]);
  nodes.forEach((n, i) => {
    if (hidden.has(i) || !n.id || n.t || n.d || interactive(n) || label.has(i)) return;
    const twin = [i + 1, i - 1].find(k => {
      const m = nodes[k];
      return !!m && m.p === n.p && same(m.b, n.b) && !!m.t && !m.id && !m.d && !interactive(m) && !(kids.get(k) ?? []).length && !hidden.has(k);
    });
    if (twin !== undefined) {
      label.set(i, nodes[twin]!.t!);
      hidden.add(twin);
      return;
    }
    // The nodes under it that would print, through the empty ones between (no text, id or role: not a line).
    const printed = (j: number) => !hidden.has(j) && (!!nodes[j]!.t || !!nodes[j]!.d || !!nodes[j]!.id || interactive(nodes[j]!));
    const below = (k: number): number[] => (kids.get(k) ?? []).flatMap(j => (printed(j) ? [j] : hidden.has(j) ? [] : below(j)));
    const children = below(i);
    if (children.length !== 1) return;
    const j = children[0]!;
    const m = nodes[j]!;
    if (m.id || m.d || interactive(m) || !m.t || below(j).length) return;
    label.set(i, m.t);
    hidden.add(j);
  });

  const lines: string[] = [];
  const refs = new Map<string, number>();
  const refOf = new Map<number, string>();
  const shown = new Map<number, string>();
  let lastWindow = -1;
  nodes.forEach((n, i) => {
    if (hidden.has(i)) return;
    const own = n.t ?? label.get(i) ?? (interactive(n) ? n.d : undefined);
    if (!own && !n.d && !n.id && !interactive(n)) return;
    if (own) shown.set(i, own);
    if (n.w !== lastWindow) {
      const w = windows[n.w];
      if (w && w.type !== 'app') lines.push(`— ${w.type}${w.title ? ` "${clean(w.title, 40)}"` : ''}`);
      // The first window is the app's, unless the system's own app is in front of it (a permission request, the
      // launcher): then say whose screen this is.
      else if (w && (lastWindow >= 0 || SYSTEM_APP.test(w.pkg))) lines.push(`— ${w.pkg}`);
      lastWindow = n.w;
    }
    const ref = `@e${refs.size + 1}`;
    refs.set(ref, i);
    refOf.set(i, ref);
    const parts = [ref, role(n)];
    if (own) parts.push(JSON.stringify(clean(own)));
    if (n.d && n.d !== own) parts.push(`(${clean(n.d, 60)})`);
    if (!own && n.h) parts.push(`hint ${JSON.stringify(clean(n.h, 40))}`);
    if (n.er) parts.push(`error ${JSON.stringify(clean(n.er, 60))}`);
    if (n.id) parts.push(`#${n.id}`);
    const flags = [scrolled.get(i), has(n, 'F') && 'focused', (has(n, 'X') || has(n, 'S')) && 'on', has(n, 'x') && !has(n, 'X') && 'off', has(n, 'd') && 'disabled', opts.height && n.b[1] >= opts.height && 'below'].filter(Boolean);
    if (flags.length) parts.push(`[${flags.join(' ')}]`);
    if (opts.bounds) parts.push(`@[${n.b.join(',')}]`);
    lines.push(parts.join(' '));
  });
  return {windows, nodes, lines, refs, refOf, shown};
};

/** Lines without their refs, for comparing two snapshots. */
const key = (line: string) => line.replace(/^@e\d+ /, '');

export type SnapshotDiff = {changed: boolean; full: boolean; lines: string[]};

/** What changed: added lines with their new refs and removed lines; the whole snapshot when most of it changed. */
export const diffSnapshots = (before: Snapshot | undefined, after: Snapshot): SnapshotDiff => {
  if (!before) return {changed: true, full: true, lines: after.lines};
  const old = new Map<string, number>();
  for (const l of before.lines) old.set(key(l), (old.get(key(l)) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after.lines) {
    const k = key(l);
    const c = old.get(k) ?? 0;
    if (c > 0) old.set(k, c - 1);
    else added.push(`+ ${l}`);
  }
  const removed = [...old.entries()].flatMap(([k, c]) => Array.from({length: c}, () => `- ${k}`));
  const total = Math.max(before.lines.length, after.lines.length, 1);
  if (!added.length && !removed.length) return {changed: false, full: false, lines: []};
  if ((added.length + removed.length) / total > 0.6) return {changed: true, full: true, lines: after.lines};
  return {changed: true, full: false, lines: [...added, ...removed.slice(0, 15), ...(removed.length > 15 ? [`- … ${removed.length - 15} more`] : [])]};
};

export type Target = {node?: UiNode; index?: number; x: number; y: number; ref?: string};

const centre = (b: Bounds) => ({x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2)});

const insideOf = (inner: Bounds, outer: Bounds) => inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];

/**
 * The field a fill aimed at a field's wrapper means: a target that is not editable itself but holds exactly one
 * editable field (a form row with its label and input) stands for that field. Held: under it in the tree, or, as an
 * Apple runner lists a wrapper's children beside it rather than under it, inside its frame in the same window.
 * The target itself otherwise.
 */
export const fieldOf = (snap: Snapshot, target: Target): Target => {
  const i = target.index;
  const t = target.node;
  if (i === undefined || !t || has(t, 'e')) return target;
  const under = (j: number) => {
    for (let k = snap.nodes[j]!.p, guard = 0; k >= 0 && guard < 500; k = snap.nodes[k]?.p ?? -1, guard++) if (k === i) return true;
    return false;
  };
  const framed = (n: UiNode) => n.w === t.w && insideOf(n.b, t.b);
  const fields = snap.nodes.flatMap((n, j) => (j !== i && has(n, 'e') && (under(j) || framed(n)) ? [j] : []));
  if (fields.length !== 1) return target;
  const j = fields[0]!;
  const node = snap.nodes[j]!;
  return {node, index: j, ...centre(node.b), ...(snap.refOf.get(j) ? {ref: snap.refOf.get(j)} : {})};
};

/**
 * The field a fill tapped in `before`, on a screen read after the tap: it can move or grow as it takes the focus, so
 * its old bounds do not find it. The editable node `selector` names when that one holds the focus; else the one of
 * the same kind and id that took the focus since (the selector can now name another: its label went, or a field
 * before it did); else what the selector names. A field alike that held the focus before the tap proves nothing.
 */
export const fieldNow = (now: Snapshot, selector: string, before: Snapshot, field: UiNode): UiNode | undefined => {
  let named: UiNode | undefined;
  try {
    named = resolveTarget(now, selector, {hint: false}).node;
  } catch {
    named = undefined;
  }
  if (named && !has(named, 'e')) named = undefined;
  if (named && has(named, 'F')) return named;
  const holds = (n: UiNode) => has(n, 'e') && has(n, 'F') && n.c === field.c && n.id === field.id;
  if (before.nodes.some(n => n !== field && holds(n))) return named;
  return now.nodes.find(n => holds(n) && now.windows[n.w]?.type !== 'ime') ?? named;
};

const STATE_WORDS = new Set(['on', 'off', 'checked', 'selected', 'focused', 'disabled', 'enabled']);
const RELATIONS = ['in', 'below', 'above', 'left-of', 'right-of'] as const;
type Relation = (typeof RELATIONS)[number];
// A relation is a keyword followed by a selector that names its field (or a ref, or quoted words), so plain words
// that happen to hold one ("Log in to continue") stay one selector.
const RELATION = /\s+(in|below|above|left-of|right-of)\s+(?=(?:id|text|label)~?=|@e\d+\b|["'])/;
const QUALIFIER = /\s*\[([^\]]*)\]\s*$/;

/** A selector split into its base, the states and the place among matches it asks for, and a relation to another. */
type Parsed = {base: string; states: string[]; nth?: number; rel?: {kind: Relation; to: string}};

const parseSelector = (sel: string): Parsed => {
  const r = RELATION.exec(sel);
  let base = r ? sel.slice(0, r.index) : sel;
  const rel = r ? {kind: r[1] as Relation, to: sel.slice(r.index + r[0].length).trim()} : undefined;
  const states: string[] = [];
  let nth: number | undefined;
  for (let q = QUALIFIER.exec(base); q; q = QUALIFIER.exec(base)) {
    const words = q[1]!.trim().toLowerCase().split(/\s+/);
    if (!words.every(w => STATE_WORDS.has(w) || /^\d+$/.test(w))) break;
    for (const w of words) {
      if (/^\d+$/.test(w)) nth = Number(w);
      else states.push(w);
    }
    base = base.slice(0, q.index);
  }
  return {base: base.trim(), states, ...(nth !== undefined ? {nth} : {}), ...(rel ? {rel} : {})};
};

const hasState = (n: UiNode, state: string): boolean => {
  switch (state) {
    case 'on':
      return has(n, 'X') || has(n, 'S');
    case 'off':
      return has(n, 'x') && !has(n, 'X');
    case 'checked':
      return has(n, 'X');
    case 'selected':
      return has(n, 'S');
    case 'focused':
      return has(n, 'F');
    case 'disabled':
      return has(n, 'd');
    default:
      return !has(n, 'd');
  }
};

/**
 * A selector's value without its quotes. A double-quoted value is read as JSON, so the selectors pitbox writes
 * (`text="Line one\nline two"`, `text="Say \"hi\""`, from JSON.stringify) find the node they were made from; `=` and
 * `~=` alike. A value that is not a quoted pair loses a stray quote at either end, as before.
 */
export const unquoteValue = (raw: string): string => {
  const s = raw.trim();
  if (s.length >= 2 && s[0] === '"' && s.endsWith('"')) {
    try {
      const v: unknown = JSON.parse(s);
      if (typeof v === 'string') return v;
    } catch {
      // not JSON: the quotes go as they are
    }
    return s.slice(1, -1);
  }
  if (s.length >= 2 && s[0] === "'" && s.endsWith("'")) return s.slice(1, -1);
  return s.replace(/^["']|["']$/g, '');
};

/** A `/…/` value as a case-insensitive regular expression, undefined for plain words. */
const regexOf = (raw: string): RegExp | undefined => {
  const r = /^\/(.+)\/$/s.exec(raw.trim());
  if (!r) return undefined;
  try {
    return new RegExp(r[1]!, 'i');
  } catch (e) {
    throw new Error(`bad regular expression ${raw.trim()}: ${(e as Error).message}`);
  }
};

const boxArea = (b: Bounds) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

/**
 * Resolves a selector against a snapshot:
 * `@e12` · `id=submit` · `text=Continue` / `text~=Contin` · `text~=/Order #\d+/` (a regular expression, any case) ·
 * `label=Close` / `label~=…` · `540,1200` · bare words (id, text or label, exact first, then contains). Several
 * matches prefer a node of an alert or a sheet on top (whatever matches behind it cannot be tapped), then one whose
 * centre is in sight and nothing is drawn over, then interactive nodes, then reading order.
 *
 * After the base, in the brackets a line shows: states (`[on]`, `[off]`, `[checked]`, `[selected]`, `[focused]`,
 * `[disabled]`, `[enabled]`) and the place among the matches in reading order (`[2]`). Then one relation to another
 * selector: `in <selector>` (the match sharing the smallest container with it: a row's button by the row's text, or
 * a control inside a list by the list's id), `below`, `above`, `left-of`, `right-of` (the nearest match on that side).
 */
export const resolveTarget = (snap: Snapshot, selector: string, opts: ResolveOptions = {}): Target => {
  const sel = selector.trim();
  const point = /^(\d+)\s*,\s*(\d+)$/.exec(sel);
  if (point) return {x: Number(point[1]), y: Number(point[2])};
  const best = pick(snap, sel, opts.hint !== false);
  return {node: best.n, index: best.i, ref: snap.refOf.get(best.i), ...centre(best.n.b)};
};

/**
 * `hint: false`: a miss throws without the closest nodes on screen. Every check that only asks whether a selector
 * matches (a wait's poll, a proof of a selector) passes it: the hint is for a person reading the error, it costs a
 * look at every node, and a proof inside it must never compute another one.
 */
export type ResolveOptions = {hint?: boolean};

/** Every node a selector matches, best first; throws the "nothing matches" error when none does. */
const pick = (snap: Snapshot, sel: string, hint = true): {n: UiNode; i: number} => {
  if (/^@e\d+$/.test(sel)) {
    const i = snap.refs.get(sel);
    if (i === undefined) throw new Error(`unknown ref ${sel} — refs change after every snapshot; take a fresh one`);
    return {n: snap.nodes[i]!, i};
  }
  const parsed = parseSelector(sel);
  if (!parsed.states.length && parsed.nth === undefined && !parsed.rel) return baseHits(snap, sel, sel, hint)[0]!;
  let hits: {n: UiNode; i: number}[];
  try {
    hits = baseHits(snap, parsed.base, sel, hint);
  } catch (e) {
    // A text that ends in brackets or holds a relation word ("Inbox [2]") is still found as it is written.
    try {
      return baseHits(snap, sel, sel, hint)[0]!;
    } catch {
      throw e;
    }
  }
  const all = hits;
  hits = hits.filter(h => parsed.states.every(st => hasState(h.n, st)));
  if (parsed.rel) {
    const {kind, to} = parsed.rel;
    if (kind === 'in') {
      const anchors = baseOrComposite(snap, to, hint);
      const ancestors = (i: number) => {
        const out: number[] = [];
        for (let k = i, guard = 0; k >= 0 && guard < 500; k = snap.nodes[k]!.p, guard++) out.push(k);
        return out;
      };
      const scored = hits.flatMap(h => {
        const mine = ancestors(h.i);
        let best = Infinity;
        for (const a of anchors) {
          if (a === h.i) continue;
          const theirs = new Set(ancestors(a));
          const shared = mine.find(k => theirs.has(k));
          if (shared !== undefined) best = Math.min(best, boxArea(snap.nodes[shared]!.b));
          // An Apple runner can list a container's children beside it, with nothing above both: inside its frame is in it.
          const box = snap.nodes[a]!;
          if (h.n.w === box.w && insideOf(h.n.b, box.b)) best = Math.min(best, boxArea(box.b));
        }
        return Number.isFinite(best) ? [{...h, score: best}] : [];
      });
      // An Apple app's accessible group is one node that reads its children's words itself: they are in it all the same.
      hits = scored.length ? scored.sort((a, b) => a.score - b.score || a.i - b.i) : hits.filter(h => anchors.includes(h.i));
    } else {
      const anchor = pick(snap, to, hint);
      const a = anchor.n.b;
      const c = centre(a);
      const side = (b: Bounds) =>
        kind === 'below' ? b[1] >= a[3] - 2 : kind === 'above' ? b[3] <= a[1] + 2 : kind === 'right-of' ? b[0] >= a[2] - 2 : b[2] <= a[0] + 2;
      hits = hits
        .filter(h => h.i !== anchor.i && side(h.n.b))
        .map(h => {
          const m = centre(h.n.b);
          // Along the relation's axis counts once, across it twice: `right-of` prefers the same row.
          const across = kind === 'below' || kind === 'above' ? Math.abs(m.x - c.x) : Math.abs(m.y - c.y);
          const along = kind === 'below' || kind === 'above' ? Math.abs(m.y - c.y) : Math.abs(m.x - c.x);
          return {...h, score: along + 2 * across};
        })
        .sort((x, y) => x.score - y.score);
    }
  } else if (parsed.nth !== undefined) {
    hits.sort((a, b) => a.i - b.i);
  }
  if (parsed.nth !== undefined) hits = hits.slice(parsed.nth - 1, parsed.nth);
  if (!hits.length) {
    const why = parsed.rel ? ` ${parsed.rel.kind} ${parsed.rel.to}` : parsed.states.length ? ` [${parsed.states.join(' ')}]` : ` [${parsed.nth}]`;
    const lines = all.slice(0, 3).map(h => snap.lines.find(l => l.startsWith(`${snap.refOf.get(h.i)} `)) ?? h.n.c);
    throw new Error(`nothing matches "${sel}" — ${all.length === 1 ? '1 node matches' : `${all.length} nodes match`} "${parsed.base}", none${why}: ${lines.join('; ')}`);
  }
  return hits[0]!;
};

/** The indexes of every node a selector (a base or one with qualifiers) matches. */
const baseOrComposite = (snap: Snapshot, sel: string, hint: boolean): number[] => {
  const parsed = parseSelector(sel);
  if (!parsed.states.length && parsed.nth === undefined && !parsed.rel && !/^@e\d+$/.test(sel)) return baseHits(snap, sel, sel, hint).map(h => h.i);
  return [pick(snap, sel, hint).i];
};

/** The nodes a base selector (no states, place or relation) matches, the best first. */
const baseHits = (snap: Snapshot, sel: string, whole: string, hint: boolean): {n: UiNode; i: number}[] => {
  if (/^@e\d+$/.test(sel)) return [pick(snap, sel, hint)];
  const m = /^(id|text|label)(~?=)(.*)$/s.exec(sel);
  // Lines show any run of whitespace (a no-break space too) as one space; selectors match what lines show.
  const lower = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  let match: (n: UiNode, i: number) => boolean;
  // `text=` matches what a line quotes: a control with no text of its own is shown by its label or by the text of
  // the children folded into it (`button "Close"`).
  const quoted = (n: UiNode, i: number) => n.t ?? snap.shown?.get(i) ?? (interactive(n) ? n.d : undefined);
  if (m) {
    const [, field, op, raw] = m;
    const re = op === '~=' ? regexOf(raw!) : undefined;
    const v = lower(unquoteValue(raw!));
    const by = (get: (n: UiNode, i: number) => string) =>
      re ? (n: UiNode, i: number) => re.test(get(n, i)) : op === '=' ? (n: UiNode, i: number) => get(n, i) === v : (n: UiNode, i: number) => get(n, i).includes(v);
    match = by((n, i) => lower(field === 'id' ? n.id : field === 'text' ? quoted(n, i) : n.d));
    // A field's error is text on screen too: `expect text~="valid email"` finds the field that shows it.
    if (field === 'text') {
      const own = match;
      const err = by(n => lower(n.er));
      match = (n, i) => own(n, i) || (!!n.er && err(n, i));
    }
    // An Apple runner reports an element's accessibility label as its text (a button or a static text has no
    // separate description; its value goes to the label slot): `label=` finds it there when no label matches.
    if (field === 'label' && !snap.nodes.some(match)) match = by(n => lower(n.t));
  } else {
    const v = lower(unquoteValue(sel));
    const exact = (n: UiNode, i: number) => lower(n.id) === v || lower(quoted(n, i)) === v || lower(n.d) === v;
    match = snap.nodes.some(exact) ? exact : (n, i) => lower(quoted(n, i)).includes(v) || lower(n.d).includes(v) || lower(n.id).includes(v);
  }
  // An exact text or label (or bare words) naming a system alert's button in English matches that button in any
  // language: `press? text="Allow"` answers a permission request on a device set to another language.
  const asked = m ? (m[2] === '=' && m[1] !== 'id' ? m[3]! : undefined) : sel;
  const button = asked === undefined ? undefined : ALERT_BUTTONS.get(apostrophes(lower(unquoteValue(asked))));
  const alertButton = (n: UiNode, i: number) =>
    !!button && inSystemAlert(snap, n) && (button.ids.includes(n.id ?? '') || [quoted(n, i), n.t, n.d].some(s => s !== undefined && button.words.includes(apostrophes(lower(s)))));
  const hits = snap.nodes.map((n, i) => ({n, i})).filter(({n, i}) => match(n, i) || alertButton(n, i));
  if (!hits.length) {
    const prompt = permissionPrompt(snap);
    throw new Error(`nothing matches "${whole}"${prompt ? ` — a permission request is on top: "${prompt}"` : hint ? missHint(snap, sel) : ''}`);
  }
  // Android lists a dialog's window first, so reading order already puts it ahead. An Apple runner lists an app's
  // alert after the screen it covers and the shell's alert after the app: a button there that repeats a row behind
  // it ("Sign out" over the "Sign out" row) would lose to the covered row.
  const onTop = (i: number) => {
    if (SHELL_ALERT.test(snap.windows[snap.nodes[i]!.w]?.pkg ?? '')) return true;
    const seen = new Set<number>();
    for (let k = i; k >= 0 && !seen.has(k); k = snap.nodes[k]?.p ?? -1) {
      seen.add(k);
      if (MODAL.test(snap.nodes[k]!.c)) return true;
    }
    return false;
  };
  // A match whose centre something is painted over for certain (a page slid over the screen it covers, which an
  // Android tree still lists with every view, hidden from screen readers or not), or whose centre its list has
  // scrolled out of sight, cannot take a tap there: one a tap reaches goes first, before an interactive one behind
  // the page and before the first in reading order half out of the top.
  const hidden = hits.length > 1 ? new Set(hits.filter(h => outOfReach(snap, h.i)).map(h => h.i)) : new Set<number>();
  return hits.sort(
    (a, b) =>
      Number(onTop(b.i)) - Number(onTop(a.i)) ||
      Number(hidden.has(a.i)) - Number(hidden.has(b.i)) ||
      Number(interactive(b.n)) - Number(interactive(a.n)),
  );
};

/**
 * Whether a node's centre is out of a tap's reach: under something drawn over it for certain (not a guess from an
 * Apple tree's order), or past the edge of its scroller or the screen.
 */
const outOfReach = (snap: Snapshot, index: number): boolean => {
  const at = tapPoint(snap, index);
  return !!at.coveredBy && !at.guess;
};

/**
 * What a tap at a point lands on: the smallest control (clickable, editable, checkable…) whose bounds hold the point,
 * as its snapshot line; `none` when no control does (bare background, or a point off the screen).
 */
export const controlAt = (snap: Snapshot, x: number, y: number): {line: string} | {none: true} => {
  let best: number | undefined;
  let area = Infinity;
  snap.nodes.forEach((n, i) => {
    if (!interactive(n) || has(n, 'd')) return;
    const [l, t, r, b] = n.b;
    if (x < l || x >= r || y < t || y >= b) return;
    const a = (r - l) * (b - t);
    if (a < area || (a === area && (n.z ?? 0) >= (snap.nodes[best!]?.z ?? 0))) {
      area = a;
      best = i;
    }
  });
  if (best === undefined) return {none: true};
  const ref = snap.refOf.get(best);
  const n = snap.nodes[best]!;
  return {line: (ref && snap.lines.find(l => l.startsWith(`${ref} `))) || `${n.c}${n.t || n.d ? ` "${n.t ?? n.d}"` : ''}`};
};

/**
 * The screen a tap can reach: its size, less the bands the system keeps (iOS's home indicator at the bottom, the
 * status bar at the top), in the tree's units.
 */
export type TapArea = {width: number; height: number; top?: number; bottom?: number};

/**
 * The bands of an iOS screen where the system, not the app, takes a touch: the home indicator's strip at the bottom
 * of a screen without a home button (34 pt on a phone held upright, 21 pt turned, 20 pt on a tablet) and the status
 * bar's at the top. A phone with a home button (a screen under 2:1) has no strip at the bottom.
 */
export const iosTapArea = (width: number, height: number): TapArea => {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const phone = short < 600;
  const homeButton = phone && long / short < 2;
  const bottom = homeButton ? 0 : !phone ? 20 : height > width ? 34 : 21;
  // A tap on the status bar scrolls the list under it to the top: 44 pt clears it on every phone without a home button.
  return {width, height, top: phone && height > width ? (homeButton ? 20 : 44) : 0, bottom};
};

const within = (b: Bounds, x: number, y: number) => x >= b[0] && x < b[2] && y >= b[1] && y < b[3];
const meet = (a: Bounds, b: Bounds): Bounds | undefined => {
  const r: Bounds = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return r[0] < r[2] && r[1] < r[3] ? r : undefined;
};

/**
 * What of a node can be seen: its bounds cut to every scroller around it (an Apple runner gives a row's whole frame,
 * also the part its list has scrolled under the tab bar below it or off the screen) and to the reachable screen.
 * `limit` is the box it is cut to; `seen` is undefined when nothing of the node is left.
 */
export const seenPart = (snap: Snapshot, index: number, area?: TapArea): {limit: Bounds; seen?: Bounds; by: 'scroller' | 'screen'} => {
  const n = snap.nodes[index]!;
  const big = 1e9;
  let limit: Bounds = [-big, -big, big, big];
  let scrolled = false;
  for (let k = n.p, guard = 0; k >= 0 && snap.nodes[k] && guard < 500; k = snap.nodes[k]!.p, guard++) {
    const m = snap.nodes[k]!;
    if (!has(m, 's')) continue;
    limit = meet(limit, m.b) ?? m.b;
    scrolled = true;
  }
  let by: 'scroller' | 'screen' = 'scroller';
  if (area) {
    // The system's bands cut only what scrolls: content scrolled under them. A control the app placed there on
    // purpose (a full-screen player's close button) takes the tap.
    const screen: Bounds = [0, scrolled ? (area.top ?? 0) : 0, area.width, area.height - (scrolled ? (area.bottom ?? 0) : 0)];
    // Named by what cuts the node on the side its centre went out, so the answer says "the home indicator" for a
    // list that runs to the bottom of the screen, and "its scroll view" for one that ends above a tab bar.
    const c = centre(n.b);
    const cut = meet(limit, screen) ?? screen;
    if (!within(cut, c.x, c.y)) {
      const side = c.y >= cut[3] ? 3 : c.y < cut[1] ? 1 : c.x >= cut[2] ? 2 : 0;
      if (cut[side] === screen[side]) by = 'screen';
    }
    limit = cut;
  }
  return {limit, seen: meet(n.b, limit), by};
};

/** The classes of the system's bars an Apple runner names (`TabBar`, `Toolbar`, `NavigationBar`). */
const NATIVE_BAR = /^(TabBar|Toolbar|NavigationBar)$/;

/**
 * The system's bars an Apple runner lists after the content of their screen: a tab bar and a toolbar, at its bottom.
 * A navigation bar is listed before its screen's content (UIKit puts it first), so what is listed ahead of one is not
 * on its screen at all: an overlay the app draws over the whole navigator (a banner at its root) comes first.
 */
const BAR_AFTER_CONTENT = /^(TabBar|Toolbar)$/;

/** The tallest a system bar is drawn, in points: a floating tab bar with its labels at the largest text size. */
const MAX_BAR_HEIGHT = 160;

/**
 * Where a tap reaches a node: its centre, or the point of it nearest the centre that nothing covers when something
 * painted over it (a floating button, an overlay, a window above) owns the centre. `coveredBy` names the cover.
 * Within a window the painting order (`z`) decides; without it only windows above count, and a control listed later
 * is a guess (`guess`): the tree's order is not its painting order there. A centre its scroller has scrolled out of
 * sight (under a tab bar below the list), off the screen or in a band the system keeps (`area`) is not reached
 * either: `edge` says so, with the region past that edge as the cover, and the point is the nearest one in sight.
 */
/** Half a switch's width: UIKit's is 51 points (63 from iOS 26), a Material one about as wide. */
const SWITCH_HALF = 26;

/**
 * Where a tap on a node aims: its centre, except on a switch as wide as a row (a settings cell, whose switch on iOS
 * spans the cell with its label): there the centre is the label, which takes no tap, so the tap goes to the end
 * away from the label — the trailing end when the switch holds no label of its own (right to left, the left one).
 */
const aimOf = (snap: Snapshot, index: number): {x: number; y: number} => {
  const n = snap.nodes[index]!;
  const c = centre(n.b);
  const w = n.b[2] - n.b[0];
  if (!/switch|toggle/i.test(n.c) || w < 3 * (n.b[3] - n.b[1]) || w < 4 * SWITCH_HALF) return c;
  const labels = snap.nodes.filter(m => m.p === index && (m.t || m.d));
  const labelX = labels.length ? labels.reduce((sum, m) => sum + (m.b[0] + m.b[2]) / 2, 0) / labels.length : n.b[0];
  return {x: labelX <= c.x ? n.b[2] - SWITCH_HALF : n.b[0] + SWITCH_HALF, y: c.y};
};

export const tapPoint = (snap: Snapshot, index: number, area?: TapArea): {x: number; y: number; coveredBy?: string; cover?: Bounds; guess?: true; edge?: true} => {
  const n = snap.nodes[index]!;
  const c = aimOf(snap, index);
  const {limit, seen, by} = seenPart(snap, index, area);
  const grid = () => {
    const pts: {x: number; y: number}[] = [];
    for (let i = 0; i < 9; i++) {
      for (let k = 0; k < 9; k++) pts.push({x: Math.round(n.b[0] + ((n.b[2] - n.b[0]) * (i + 0.5)) / 9), y: Math.round(n.b[1] + ((n.b[3] - n.b[1]) * (k + 0.5)) / 9)});
    }
    return pts.sort((a, b) => Math.hypot(a.x - c.x, a.y - c.y) - Math.hypot(b.x - c.x, b.y - c.y));
  };
  if (!within(limit, c.x, c.y)) {
    const big = 1e9;
    const below = c.y >= limit[3];
    const above = c.y < limit[1];
    // Past a vertical edge the cover is the band beyond it, which a drag of the scroller can bring the node out of.
    const cover: Bounds | undefined = below ? [limit[0], limit[3], limit[2], big] : above ? [limit[0], -big, limit[2], limit[1]] : undefined;
    const mine = new Set<number>();
    for (let k = index; k >= 0 && !mine.has(k); k = snap.nodes[k]?.p ?? -1) mine.add(k);
    // The control drawn where the centre is (a tab of the bar below the list) names the cover when there is one.
    let there: number | undefined;
    snap.nodes.forEach((m, j) => {
      if (mine.has(j) || !interactive(m) || has(m, 's') || !within(m.b, c.x, c.y)) return;
      let k = m.p;
      while (k >= 0 && snap.nodes[k] && k !== index) k = snap.nodes[k]!.p;
      if (k === index) return;
      if (there === undefined || (m.b[2] - m.b[0]) * (m.b[3] - m.b[1]) < (snap.nodes[there]!.b[2] - snap.nodes[there]!.b[0]) * (snap.nodes[there]!.b[3] - snap.nodes[there]!.b[1])) there = j;
    });
    const ref = there === undefined ? undefined : snap.refOf.get(there);
    const named = there === undefined ? undefined : (ref && snap.lines.find(l => l.startsWith(`${ref} `))) || `${snap.nodes[there]!.c}${snap.nodes[there]!.t || snap.nodes[there]!.d ? ` "${snap.nodes[there]!.t ?? snap.nodes[there]!.d}"` : ''}`;
    const band = area && below && (area.bottom ?? 0) > 0 && c.y < area.height ? 'the home indicator' : area && above && (area.top ?? 0) > 0 && c.y >= 0 ? 'the status bar' : 'the edge of the screen';
    const coveredBy = named ?? (by === 'screen' ? band : 'the edge of its scroll view');
    // A sliver of a few points is no place for a tap: a point counts only clear of the edge by a quarter of the
    // node (8 at most), as a person's finger would be.
    const pad = Math.min(8, Math.round((n.b[3] - n.b[1]) / 4), Math.round((n.b[2] - n.b[0]) / 4));
    const inner: Bounds | undefined = seen && [seen[0] + (seen[0] > n.b[0] ? pad : 0), seen[1] + (seen[1] > n.b[1] ? pad : 0), seen[2] - (seen[2] < n.b[2] ? pad : 0), seen[3] - (seen[3] < n.b[3] ? pad : 0)];
    const free = inner && inner[0] < inner[2] && inner[1] < inner[3] ? grid().find(p => within(inner, p.x, p.y)) : undefined;
    return {...(free ?? c), coveredBy, ...(cover ? {cover} : {}), edge: true as const};
  }
  const chain = (j: number) => {
    const out = new Set<number>();
    for (let k = j; k >= 0 && !out.has(k); k = snap.nodes[k]?.p ?? -1) out.add(k);
    return out;
  };
  const mine = chain(index);
  const meets = (a: Bounds, b: Bounds) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const drawn = (m: UiNode) => interactive(m) || !!m.t || !!m.d || /image/i.test(m.c);
  // Android lists the top window first. An Apple runner lists the shell's alert after the app, and it is on top of
  // everything: nothing covers a node of it, and it covers the app.
  const alert = (w: number) => SHELL_ALERT.test(snap.windows[w]?.pkg ?? '');
  const above = (m: UiNode) =>
    alert(n.w) ? m.w === n.w && m.z !== undefined && n.z !== undefined && m.z > n.z
    : alert(m.w) ? true
    // What UIKit lays over the app around a popover lies under the popover itself, whose content may be another
    // process's window (the photo picker's on an iPad).
    : m.id === 'PopoverDismissRegion' ? false
    : m.w < n.w ? snap.windows[m.w]?.type === 'app' : m.w === n.w && m.z !== undefined && n.z !== undefined && m.z > n.z;
  // A tree with no painting order (an Apple runner's, a Mac app's) may paint in its own order, later on top: a control
  // listed after the target that overlaps it (a floating tab bar over a list's last row) may take the tap. Only a
  // control counts there, not a label or a container that merely shares the area. Only may: an accessibility tree
  // lists in reading order, and a sheet's button is listed before the step's button it is drawn over. Such a cover
  // is a guess: a press scrolls the target out from under it when it can, and never refuses over it.
  const later = (m: UiNode, j: number) => m.w === n.w && m.z === undefined && n.z === undefined && j > index && interactive(m) && !has(m, 's');
  // A native bar listed after its screen's content (a tab bar, a toolbar) is drawn by the system over that content, a
  // floating tab bar too: listed after the target, the bar and its controls cover it for certain, not as a guess. A
  // sheet presented over the bar is listed after it, so the sheet's buttons are not taken for covered by it. A
  // navigation bar listed after the target is no such sign: its own content comes after it, and what comes before it
  // (a banner the app's root draws over a large title) is drawn on top of it. Its controls stay a guess (`later`).
  const inBar = (j: number, kind = NATIVE_BAR) => [...chain(j)].some(k => kind.test(snap.nodes[k]?.c ?? ''));
  const targetInBar = inBar(index);
  // The bar itself counts only as tall as a bar is: a hidden one (the keyboard's toolbar while no keyboard shows) can
  // report a frame over the whole screen, and nothing is drawn there. Its controls still count.
  const barLike = (m: UiNode) => BAR_AFTER_CONTENT.test(m.c) && m.b[3] - m.b[1] <= MAX_BAR_HEIGHT;
  const bar = (m: UiNode, j: number) => !targetInBar && m.w === n.w && m.z === undefined && n.z === undefined && j > index && !has(m, 's') && (interactive(m) || barLike(m)) && inBar(j, BAR_AFTER_CONTENT);
  // A cover counts only where it is drawn: cut to the scrollers around it, which clip it. Android reports a row of
  // an inverted list (scaleY -1) scrolled partly out of the list's top with bounds that run on past the list, over
  // the header above it, where the list paints nothing of it.
  const covers = snap.nodes
    .map((m, j) => ({m, j, b: seenPart(snap, j).seen, sure: above(m) || bar(m, j)}))
    .filter((v): v is typeof v & {b: Bounds} => !!v.b)
    .filter(({m, j, b}) => (above(m) ? drawn(m) : later(m, j) || bar(m, j)) && meets(b, n.b) && !mine.has(j) && !chain(j).has(index))
    // The smallest first: the tab under the centre names the cover, not the bar around it.
    .sort((a, b) => (a.b[2] - a.b[0]) * (a.b[3] - a.b[1]) - (b.b[2] - b.b[0]) * (b.b[3] - b.b[1]));
  if (!covers.length) return c;
  const inside = (x: number, y: number) => covers.find(({b}) => within(b, x, y));
  const cover = inside(c.x, c.y);
  if (!cover) return c;
  const ref = snap.refOf.get(cover.j);
  const coveredBy = (ref && snap.lines.find(l => l.startsWith(`${ref} `))) || `${cover.m.c}${cover.m.t || cover.m.d ? ` "${cover.m.t ?? cover.m.d}"` : ''}`;
  const free = grid().find(p => !inside(p.x, p.y) && within(limit, p.x, p.y));
  return {...(free ?? c), coveredBy, cover: cover.b, ...(cover.sure ? {} : {guess: true as const})};
};

/**
 * A drag that moves a node out from under what covers it, inside the scroller that holds it: up when the cover is in
 * the lower half of the node, down otherwise, and the other way when that one has no room. Starts and ends inside
 * the scroller and off the cover; none when the node is in no vertical scroller or the scroller has no room for it.
 * Never starts on a text field, right above its keyboard on a low screen: a drag on the one being typed into moves its
 * cursor, and iOS does not always say which one that is.
 */
export const outFromUnder = (snap: Snapshot, index: number, cover: Bounds): {x1: number; y1: number; x2: number; y2: number} | undefined => {
  const n = snap.nodes[index]!;
  let k = n.p;
  while (k >= 0 && snap.nodes[k] && !has(snap.nodes[k]!, 's')) k = snap.nodes[k]!.p;
  const sc = k >= 0 ? snap.nodes[k] : undefined;
  if (!sc) return undefined;
  const [sx1, sy1, sx2, sy2] = sc.b;
  const margin = Math.max(8, Math.round((n.b[3] - n.b[1]) / 2));
  const x = Math.round((Math.max(sx1, n.b[0]) + Math.min(sx2, n.b[2])) / 2);
  const onField = (y: number) => snap.nodes.find(m => m.w === n.w && has(m, 'e') && x >= m.b[0] && x < m.b[2] && y >= m.b[1] && y < m.b[3])?.b;
  const dragUp = () => {
    let y1 = Math.min(sy2, cover[1]) - 10;
    for (let field = onField(y1); field; field = onField(y1)) y1 = field[1] - 10;
    const y2 = Math.max(sy1 + 10, y1 - (n.b[3] - cover[1]) - margin);
    return y1 - y2 > 10 ? {x1: x, y1, x2: x, y2} : undefined;
  };
  const dragDown = () => {
    let y1 = Math.max(sy1, cover[3]) + 10;
    for (let field = onField(y1); field; field = onField(y1)) y1 = field[3] + 10;
    const y2 = Math.min(sy2 - 10, y1 + (cover[3] - n.b[1]) + margin);
    return y2 - y1 > 10 ? {x1: x, y1, x2: x, y2} : undefined;
  };
  // The other way when there is no room for the first: a node wholly under a bar taller than it (a floating tab bar
  // over a list's last row) has its centre above the bar's, and below the bar is only the screen's edge.
  return (cover[1] + cover[3]) / 2 >= (n.b[1] + n.b[3]) / 2 ? (dragUp() ?? dragDown()) : (dragDown() ?? dragUp());
};

/**
 * Whether a selector's target can take a tap where it is: it matches, and its centre is in sight — not scrolled
 * under a bar or off the screen, not in a band the system keeps, not under a control drawn over it. A target that
 * only peeks in at an edge is not in sight yet, nor one a runner reports `cut` (a web element partly scrolled out
 * of its list or the window): there all of it must show.
 */
export const inSight = (snap: Snapshot, selector: string, area?: TapArea): boolean => {
  let t: Target;
  try {
    t = resolveTarget(snap, selector, {hint: false});
  } catch {
    return false;
  }
  return t.index === undefined || (!snap.nodes[t.index]!.cut && !tapPoint(snap, t.index, area).coveredBy);
};

/** Whether a selector currently matches anything. */
export const matches = (snap: Snapshot, selector: string) => {
  try {
    resolveTarget(snap, selector, {hint: false});
    return true;
  } catch {
    return false;
  }
};

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
/** Words of a name, an id split at its separators and its camel case too (`applyCode`, `apply-code`). */
const wordsOf = (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const distance = (a: string, b: string): number => {
  let prev = Array.from({length: b.length + 1}, (_, k) => k);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let k = 1; k <= b.length; k++) cur[k] = Math.min(prev[k]! + 1, cur[k - 1]! + 1, prev[k - 1]! + (a[i - 1] === b[k - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
};

/** How alike two names are, 0 to 1: shared words, one inside the other, or few edits apart. */
export const similarity = (a: string, b: string): number => {
  const x = norm(a).slice(0, 80);
  const y = norm(b).slice(0, 80);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const wx = new Set(wordsOf(x));
  const wy = new Set(wordsOf(y));
  const all = new Set([...wx, ...wy]).size;
  const shared = all ? [...wx].filter(w => wy.has(w)).length / all : 0;
  const inside = x.includes(y) || y.includes(x) ? 0.5 + (0.5 * Math.min(x.length, y.length)) / Math.max(x.length, y.length) : 0;
  const edits = 1 - distance(x, y) / Math.max(x.length, y.length);
  return Math.max(shared, inside, edits);
};

/**
 * Ids Android gives the containers of every window (`android:id/content`, the action bar's): the runner reports ids
 * without their package, so these read like an app's own, and every screen has them. Never a suggestion: a check on
 * one passes on any screen.
 */
const FRAMEWORK_IDS = new Set(['content', 'action_bar_root', 'action_bar_container', 'action_bar', 'action_mode_bar_stub', 'decor_content_parent', 'statusBarBackground', 'navigationBarBackground']);

export type Candidate = {index: number; ref: string; line: string; selector?: string; score: number};

/**
 * What on screen looks most like what a selector asked for, best first: a renamed id, reworded text, a label that
 * moved into the text. Only nodes with a line, only when they are alike enough to be worth a look — a hint for the
 * one who reads the error, never a node to act on in the selector's place.
 */
export const closest = (snap: Snapshot, selector: string, limit = 3): Candidate[] => {
  const sel = selector.trim();
  if (/^@e\d+$/.test(sel) || /^\d+\s*,\s*\d+$/.test(sel)) return [];
  const m = /^(id|text|label)~?=(.*)$/s.exec(sel);
  const field = m?.[1] ?? 'any';
  const want = unquoteValue(m ? m[2]! : sel);
  if (!want.trim()) return [];
  const out: Candidate[] = [];
  for (const [index, ref] of snap.refOf) {
    const n = snap.nodes[index]!;
    if (n.id && FRAMEWORK_IDS.has(n.id) && !n.t && !n.d && !interactive(n)) continue;
    const named: [string, string | undefined][] = [['id', n.id], ['text', n.t ?? snap.shown?.get(index)], ['label', n.d]];
    // The field asked for counts in full, the others a little less: an id renamed is likelier than a text gone.
    const score = Math.max(...named.map(([f, v]) => (v ? similarity(want, v) * (field === 'any' || f === field ? 1 : 0.8) : 0)));
    if (score < 0.5) continue;
    const line = snap.lines.find(l => l.startsWith(`${ref} `)) ?? ref;
    const best = selectorFor(snap, index);
    out.push({index, ref, line, score: score + (interactive(n) ? 0.01 : 0), ...(/^\d+,\d+$/.test(best) ? {} : {selector: best})});
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
};

/** A Compose view without a single id under it: Compose reports test tags only when a root opts in. */
const composeWithoutIds = (snap: Snapshot): boolean => {
  const compose = snap.nodes.flatMap((n, i) => (/ComposeView$/.test(n.c) ? [i] : []));
  if (!compose.length) return false;
  const under = (i: number) => {
    for (let k = snap.nodes[i]!.p, seen = 0; k >= 0 && seen < 256; k = snap.nodes[k]!.p, seen++) if (compose.includes(k)) return true;
    return false;
  };
  return !snap.nodes.some((n, i) => n.id && under(i));
};

/** The end of a "nothing matches" error: the closest nodes on screen, or why an id cannot be there at all. */
export const missHint = (snap: Snapshot, selector: string): string => {
  // A hint never computes another one: the proofs of its suggestions resolve selectors, and a miss among them
  // asking for its own hint recursed over every similar node without end (the daemon stopped answering).
  if (hinting) return '';
  hinting = true;
  try {
    return hintFor(snap, selector);
  } finally {
    hinting = false;
  }
};

let hinting = false;

const hintFor = (snap: Snapshot, selector: string): string => {
  const parts: string[] = [];
  if (/^id~?=/.test(selector.trim()) && composeWithoutIds(snap)) {
    parts.push('this screen is Jetpack Compose and shows no ids: Compose reports a testTag as an id only under Modifier.semantics { testTagsAsResourceId = true } on a root composable');
  }
  const near = closest(snap, selector);
  if (near.length) parts.push(`closest: ${near.map(c => `${c.line}${c.selector ? ` → ${c.selector}` : ''}`).join('; ')}`);
  return parts.length ? ` — ${parts.join('; ')}` : '';
};

/**
 * The check that proves an action did what it did, as a flow step: a control that appeared (`expect id=receipt`),
 * or when nothing appeared, one that went away (`expect gone id=dialog`). Only selectors that name one node by id,
 * text or label, only the app's own windows (not a keyboard that came up), and no text with digits in it: a count,
 * a time or a price differs on the next run.
 */
export const outcomeStep = (before: Snapshot, after: Snapshot): string | undefined => {
  // A node's selectors, best first: the recorded one, then its text and its label — a status line keeps its id
  // and changes its text ("#greeting" becomes "Hello, Ada"), and the text is then what tells the screens apart.
  const options = (snap: Snapshot, i: number): string[] => {
    if (snap.windows[snap.nodes[i]!.w]?.type !== 'app') return [];
    const n = snap.nodes[i]!;
    const text = n.t ?? snap.shown?.get(i);
    const all = [selectorFor(snap, i), ...(text ? [`text=${JSON.stringify(text)}`] : []), ...(n.d ? [`label=${JSON.stringify(n.d)}`] : [])];
    return [...new Set(all)].filter(sel => {
      if (/^\d+,\d+$/.test(sel) || (!sel.startsWith('id=') && /\d/.test(sel))) return false;
      if (sel.startsWith('id=') && FRAMEWORK_IDS.has(sel.slice(3))) return false;
      // Proved against the screen it names: the selector finds this node and nothing in its place.
      try {
        return resolveTarget(snap, sel, {hint: false}).index === i;
      } catch {
        return false;
      }
    });
  };
  const pick = (snap: Snapshot, other: Snapshot) => {
    const found = [...snap.refOf.keys()].flatMap(i => {
      const sel = options(snap, i).find(s => !matches(other, s));
      return sel ? [sel] : [];
    });
    return found.find(s => s.startsWith('id=')) ?? found[0];
  };
  const appeared = pick(after, before);
  if (appeared) return `expect ${appeared}`;
  const gone = pick(before, after);
  return gone ? `expect gone ${gone}` : undefined;
};

/** The best selector to record for a node: id, then exact text, then label, then its centre. */
export const selectorFor = (snap: Snapshot, index: number): string => {
  const n = snap.nodes[index]!;
  const unique = (pred: (m: UiNode) => boolean) => snap.nodes.filter(pred).length === 1;
  if (n.id && unique(m => m.id === n.id)) return `id=${n.id}`;
  if (n.t && unique(m => m.t === n.t)) return `text=${JSON.stringify(n.t)}`;
  if (n.d && unique(m => m.d === n.d)) return `label=${JSON.stringify(n.d)}`;
  const kids = childrenOf(snap.nodes);
  for (const j of descendants(kids, index)) {
    const m = snap.nodes[j]!;
    if (m.t && unique(o => o.t === m.t)) return `text=${JSON.stringify(m.t)}`;
  }
  // A text repeated on screen (the Add button of every row): narrowed by a unique text that shares the smallest
  // container with it, then by its place among the matches; each proved against this screen.
  const own = n.t ?? snap.shown?.get(index);
  if (own) {
    const base = `text=${JSON.stringify(own)}`;
    const proved = (sel: string) => {
      try {
        return resolveTarget(snap, sel, {hint: false}).index === index;
      } catch {
        return false;
      }
    };
    for (let k = n.p, guard = 0; k >= 0 && guard < 50; k = snap.nodes[k]!.p, guard++) {
      const near = descendants(kids, k).find(j => j !== index && !interactive(snap.nodes[j]!) && snap.nodes[j]!.t && snap.nodes[j]!.t !== own && unique(o => o.t === snap.nodes[j]!.t));
      if (near === undefined) continue;
      const sel = `${base} in text=${JSON.stringify(snap.nodes[near]!.t)}`;
      if (proved(sel)) return sel;
      break;
    }
    const place = snap.nodes.filter((m, j) => j < index && (m.t ?? snap.shown?.get(j)) === own).length + 1;
    if (proved(`${base} [${place}]`)) return `${base} [${place}]`;
  }
  const c = centre(n.b);
  return `${c.x},${c.y}`;
};

/**
 * The top edge of the on-screen keyboard, or undefined when none is shown. The keyboard's own views count, not
 * its window's root, which can span the whole screen (a split keyboard).
 */
export const keyboardTop = (snap: Snapshot, height: number): number | undefined => {
  const top = Math.min(...snap.nodes.filter(n => snap.windows[n.w]?.type === 'ime' && n.b[3] - n.b[1] < height * 0.6).map(n => n.b[1]));
  return Number.isFinite(top) ? top : undefined;
};

/**
 * Where a directional swipe should run: the app's largest scrollable view, above the keyboard. A swipe across the
 * whole screen starts on whatever is there — the keyboard a large screen keeps open, a tablet's taskbar — and
 * scrolls nothing.
 */
export const swipeArea = (snap: Snapshot | undefined, width: number, height: number): Bounds => {
  let area: Bounds = [0, 0, width, height];
  if (!snap) return area;
  const size = (b: Bounds) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  // The topmost app window that scrolls (windows come top layer first): on a desktop the launcher behind a small
  // app window has a larger scroller, and a swipe there moves nothing the app shows.
  const scrollables = snap.nodes.filter(n => (n.f ?? '').includes('s') && snap.windows[n.w]?.type === 'app' && size(n.b) > 0);
  const top = Math.min(...scrollables.map(n => n.w));
  const largest = scrollables.filter(n => n.w === top).sort((a, b) => size(b.b) - size(a.b))[0];
  const root = largest ? snap.nodes.find(n => n.w === largest.w && n.p === -1) : undefined;
  // Large within its own window: a small strip that happens to scroll (a chip row) is not the content.
  // Clipped to the screen: a view that runs past it (an iOS context menu's list does) would start the swipe off the
  // screen, at its bottom edge, where the system takes it for the gesture that goes to the Home Screen.
  if (largest && size(largest.b) >= (root ? size(root.b) : width * height) * 0.3) {
    const [l, t, r, b] = largest.b;
    const clipped: Bounds = [Math.max(0, l), Math.max(0, t), Math.min(width, r), Math.min(height, b)];
    if (size(clipped) > 0) area = clipped;
  }
  const imeTop = keyboardTop(snap, height) ?? Infinity;
  if (Number.isFinite(imeTop) && imeTop > area[1] + 100 && imeTop < area[3]) area = [area[0], area[1], area[2], imeTop];
  return area;
};

/**
 * A tap that only closed the on-screen keyboard: it was up before and is gone after, and nothing else on screen
 * changed. A scrolling list in React Native (keyboardShouldPersistTaps "never", the default) and many native forms
 * spend the first tap on closing the keyboard, so the control under the finger never got it.
 */
export const onlyClosedKeyboard = (before: Snapshot, after: Snapshot): boolean => {
  const ime = (s: Snapshot) => s.windows.some(w => w.type === 'ime');
  // React Native decides by the focused field, not by the keyboard: with a hardware keyboard (an emulator's)
  // there is none on screen, and the first tap still only takes the focus off the field; with a soft one the
  // keyboard may still be on its way down when the screen looks settled.
  const focusedField = (s: Snapshot) => s.nodes.some(n => s.windows[n.w]?.type !== 'ime' && (n.f ?? '').includes('e') && (n.f ?? '').includes('F'));
  const closed = ime(before) && !ime(after);
  const blurred = focusedField(before) && !focusedField(after);
  if (!closed && !blurred) return false;
  // A window the keyboard had shrunk grows back: what shows up where the keyboard was (more rows of a list) is
  // the screen coming back, not the tap's doing.
  // Its keys, not its window: an input method's window can span the whole screen (Gboard's does), which would
  // make all of the screen "where the keyboard was".
  const screen = Math.max(0, ...before.nodes.map(n => n.b[3]));
  const imeTop = keyboardTop(before, screen) ?? Infinity;
  const key = (n: UiNode) => `${n.c}|${n.id ?? ''}|${n.t ?? ''}|${n.d ?? ''}|${n.h ?? ''}|${(n.f ?? '').replace(/[FA]/g, '')}`;
  // iOS's scroll indicators say where their scroller is ("Vertical scroll bar, 2 pages" at "13%"): the keyboard going
  // takes its inset off the scroller, which moves the content and the indicator with it — the keyboard's doing, not the
  // tap's, as rows moved by it are. Left out on both sides, like the keyboard's own window.
  const counted = (s: Snapshot, n: UiNode) => s.windows[n.w]?.type !== 'ime' && !SCROLL_BAR.test(n.t ?? '');
  const left = new Map<string, number>();
  for (const n of before.nodes) if (counted(before, n)) left.set(key(n), (left.get(key(n)) ?? 0) + 1);
  // Rows shown where the keyboard was belong to a list that scrolls; anything else new there (a note under the
  // control that was pressed, "Saved") is what the tap did.
  const inScroller = (i: number): boolean => {
    for (let k = after.nodes[i]!.p; k >= 0; k = after.nodes[k]!.p) if (has(after.nodes[k]!, 's')) return true;
    return false;
  };
  for (const [i, n] of after.nodes.entries()) {
    if (!counted(after, n)) continue;
    const k = key(n);
    const count = left.get(k) ?? 0;
    if (count > 0) left.set(k, count - 1);
    else if (n.b[1] < imeTop || !inScroller(i)) return false;
  }
  return [...left.values()].every(c => c === 0);
};

/** A ref drawn on a screenshot: the node's box in press coordinates and its ref without the `@`. */
export type Mark = {b: Bounds; t: string};

/**
 * The refs worth drawing on a screenshot of a `width`×`height` screen (set-of-marks): every node that got a line and
 * shows on the screen, except containers over half of it (a list, a page) whose box would frame everything else.
 */
export const marksFor = (snap: Snapshot, width: number, height: number, max = 150): Mark[] => {
  const out: Mark[] = [];
  for (const [i, ref] of snap.refOf) {
    const b = snap.nodes[i]?.b;
    if (!b) continue;
    const l = Math.max(0, b[0]), t = Math.max(0, b[1]), r = Math.min(width, b[2]), btm = Math.min(height, b[3]);
    if (r - l < 2 || btm - t < 2) continue;
    if ((r - l) * (btm - t) > (width * height) / 2) continue;
    out.push({b: [l, t, r, btm], t: ref.slice(1)});
    if (out.length >= max) break;
  }
  return out;
};

export type SnapshotFilter = {grep?: string; in?: string; interactive?: boolean};

/**
 * The lines of a snapshot an agent asked for: those inside a container (`in`, any selector; nodes whose bounds lie
 * within its bounds), only controls (`interactive`: clickable, editable, scrollable, checkable), and those holding
 * `grep` (case-insensitive words, or /regex/). Refs stay those of the whole screen, so a press after it works.
 */
export const filterSnapshot = (snap: Snapshot, f: SnapshotFilter): string[] => {
  if (!f.grep && !f.in && !f.interactive) return snap.lines;
  let box: Bounds | undefined;
  if (f.in) {
    const t = resolveTarget(snap, f.in);
    if (!t.node) throw new Error(`in=${f.in}: no node there`);
    box = t.node.b;
  }
  const re = f.grep ? (/^\/(.+)\/$/.exec(f.grep) ? new RegExp(f.grep.slice(1, -1), 'i') : undefined) : undefined;
  const words = f.grep && !re ? f.grep.toLowerCase() : undefined;
  return snap.lines.filter(line => {
    if (re && !re.test(line)) return false;
    if (words && !line.toLowerCase().includes(words)) return false;
    if (!box && !f.interactive) return true;
    const ref = /^@e\d+/.exec(line)?.[0];
    const i = ref === undefined ? undefined : snap.refs.get(ref);
    const n = i === undefined ? undefined : snap.nodes[i];
    if (!n) return false;
    if (f.interactive && !interactive(n)) return false;
    if (box && !(n.b[0] >= box[0] && n.b[1] >= box[1] && n.b[2] <= box[2] && n.b[3] <= box[3])) return false;
    return true;
  });
};
