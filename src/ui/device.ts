// UI automation on one device through its on-device runner: snapshots, actions that settle and answer with what
// changed, waits, scrolling to a target, focus (TV), downscaled screenshots, and recording into a flow. The
// runners of every platform speak the same JSON-lines protocol, so this class does not know which one it drives.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {KEYS} from '../drivers/android/driver.ts';
import {keyOf} from '../drivers/android/formfactor.ts';
import type {AppEvent} from '../drivers/android/events.ts';
import {framesMotion, isMoving} from './motion.ts';
import {compareFingerprints, type Fingerprint, type Region} from './visual.ts';
import {awaitFocus} from './focus.ts';
import {scrolledBy, SEEN_KEPT, sideOf} from './seen.ts';
import {FRESH_MS, STEADY_READS, STEADY_SPAN_MS, standsStill, type Look} from './steady.ts';
import {backButton, fieldNow, fieldOf, shellAlert, shellAlertOver, overBar, buildSnapshot, marksFor, menuOutside, controlAt, diffSnapshots, keyboardTop, logBoxToast, matches, missHint, vendorNotice, onlyClosedKeyboard, outcomeStep, passwordOffer, permissionPrompt, inSystemAlert, dialogButton, resolveTarget, selectorFor, shellAlertButtonStays, outFromUnder, swipeArea, tapPoint, iosTapArea, inSight, type TapArea, type Bounds, type Snapshot, type SnapshotDiff, type Target, type UiNode, type UiWindow} from './snapshot.ts';

/** A wait whose target never came (or never went) in its time: the one failure an optional step skips on. */
export class WaitTimeout extends Error {}

/**
 * What a runner's `text` answers: whether a field took the text, and how. `gone`: the field went away once all the
 * keys were typed; `left`: it stayed but gave up the keyboard focus as the last key went in — either way the app moved
 * on and the text counts as typed.
 */
/** `pasteVia`: how the Apple runner pasted a secure fill — from the field's edit menu, or with ⌘V. */
type TextAnswer = {set: boolean; retyped?: boolean; /** The field took only this many characters of the text. */ limit?: number; pasted?: boolean; pasteVia?: 'menu' | 'shortcut'; gone?: boolean; left?: boolean};

/** For a check that swallows a miss (a poll, a look again): the closest-nodes hint is for an error a person reads. */
const QUIET = {hint: false} as const;
/** How long a fill follows a field that keeps moving after the tap that gave it the focus. */
const MOVED_MS = 1500;
/** How long a press that only closed the keyboard waits for a late effect before it presses again. */
const LATE_EFFECT_MS = 600;
/**
 * How long after its input an action that changed nothing watches the screen for a late effect. A request the
 * action started restarts it once the request ends (dev server apps); a step after it whose target is not there
 * yet waits for the target a moment more (see #target), so an effect that comes later still reaches the flow.
 */
const GRACE_MS = 600;
/**
 * How long the UI must be quiet after an action before its screen is read: no accessibility event for that long
 * (Android), or two trees that far apart the same (XCUITest). A change is then followed until two looks agree.
 */
const QUIET_MS = 120;
/** How long a change seen after the UI looked quiet is followed until the screen it leads to stands still. */
const FOLLOW_MS = 1200;
/** Between two looks at the screen while it is watched for a late effect or followed until it stands still. */
const LOOK_MS = 80;
/** How many screens a caller was shown are kept for `snapshot since=`. */
const SHOWN_KEPT = 8;
/**
 * How long after a runner that compares trees calls a new screen quiet its tree may still hold nodes of the screen
 * it left: measured on iOS up to about 270 ms after a navigation back.
 */
const LEFTOVER_MS = 300;
/** How long an app with pitbox's probe must have nothing animating for a target in it to count as still. */
const APP_STILL_MS = 50;
/** Between two looks while a scrolled list is watched for gliding on: longer than a frame, so a slow glide shows. */
const STILL_LOOK_MS = 150;
/** How long a scrolled list is watched for gliding on before it counts as still anyway. */
const STILL_MS = 2500;
/** How long after a scroll a press first makes sure the content has stopped moving. */
const SCROLLED_MS = 4000;
/** How many swipes each way a press looks down and up the screen's list for a target that is not on screen. */
const SCROLL_FIND = 8;
/**
 * How long a list swiped to find a target is watched as it glides on. A swipe's fling carries the list two to three
 * times as far as the finger went, for about 2.5 s: the screen is read meanwhile and the search ends as soon as the
 * target is in sight, else the next swipe goes once the glide has slowed this long (a swipe on a list still gliding
 * waits for it inside XCUITest anyway).
 */
const GLIDE_MS = 1500;
/** How long a gliding list is given between two reads of the screen while a search watches it. */
const GLIDE_LOOK_MS = 120;
/**
 * A list that moved less than this between two reads glides on too slowly to matter: what is left of the glide is a
 * few rows at most, and the next swipe takes it up as a finger would.
 */
const GLIDE_SLOW_PX = 20;
/** How long a button of the shell's alert that was pressed may stay on screen (its alert closing) before the press counts as dropped. */
const ALERT_GONE_MS = 1000;
/** Between two looks at a system alert's button before it is tapped, and how long it may take to stand still. */
const ALERT_LOOK_MS = 150;
const ALERT_STILL_MS = 2000;
/** How long `key back` waits for what the app draws over the back button (a toast) to go, and between its looks. */
const BACK_COVER_MS = 6000;
const BACK_LOOK_MS = 200;
/** How long a gesture waits for its target to stop moving (a banner springing in) before it goes where the target last was. */
const STEADY_MS = 1500;
/**
 * Between two reads of a target that may still be moving: STEADY_READS of them span STEADY_SPAN_MS. A few ms over the
 * even share, as a timer may fire a millisecond early by the wall clock the span is measured on, and two such waits
 * would fall short of it and cost one read more.
 */
const STEADY_LOOK_MS = Math.max(FRESH_MS, Math.ceil(STEADY_SPAN_MS / (STEADY_READS - 1)) + 5);
/** How many of the last reads of the screen are kept for telling whether a target stands still. */
const READS_KEPT = 12;
/** Runner commands that only look: any other one is input, after which a screen seen standing still may move. */
const LOOKS = new Set(['tree', 'idle', 'inflight', 'info', 'screenshot', 'fingerprint', 'frames', 'focus', 'settle', 'node-actions']);
/**
 * The calls that touch the screen or type into it. Before one the iOS runner waits for the app as XCUITest would,
 * its animations done too, so a control still animating in does not drop the touch; an app with pitbox's probe has
 * said by then that the target stands still, and the call tells the runner to wait for the event loop only: an
 * animation that never ends (a playing video, a spinner) never lets XCUITest's animation wait return, and the touch
 * or the typing timed out.
 */
const TOUCHES = new Set(['tap', 'doubletap', 'longpress', 'swipe', 'text']);

/** The same lines, each with its node where it was: a screen that has stopped moving. */
const sameScreen = (a: Snapshot, b: Snapshot) =>
  a.lines.join('\n') === b.lines.join('\n') && [...a.refs].every(([ref, i]) => a.nodes[i]?.b.join() === b.nodes[b.refs.get(ref) ?? -1]?.b.join());
/** How a node's size moved off its baseline's, when by more than a tenth on a side (a grid of its own hides it). */
export const visualResize = (base: {width: number; height: number}, cur: {width: number; height: number}): string | undefined =>
  Math.abs(cur.width - base.width) > base.width / 10 || Math.abs(cur.height - base.height) > base.height / 10 ? `${base.width}×${base.height} → ${cur.width}×${cur.height}` : undefined;

/**
 * A watch's screen, whose screenshot is not downscaled: small and nearly square. Size alone does not tell it apart,
 * as press coordinates are pixels on Android (a watch about 450 wide) and points on Apple (an iPhone 390 wide).
 */
export const watchScreen = (s: {width: number; height: number}) => Math.min(s.width, s.height) < 500 && Math.max(s.width, s.height) < Math.min(s.width, s.height) * 1.4;

export type ActResult = {action: string; target?: string; /** An image of the screen taken during the action (a held swipe). */ shot?: string; /** The flow step that repeats the action, when it differs from what the action was given. */ step?: string; /** A hint when the action did something unexpected. */ note?: string; diff: SnapshotDiff; idle: boolean; ms: number; trace?: string; phases?: Record<string, number>; crashes?: AppEvent[]};

export type UiHooks = {
  /** Called before each action; returns the trace id the app will stamp on the requests it causes. */
  beforeAction?: () => string | undefined;
  /** Resolves when the app has no requests in flight (or after `timeoutMs`): true when it waited for some. */
  networkIdle?: (timeoutMs: number) => Promise<boolean | void>;
  /** JS errors the app reported since `since` (ms epoch), symbolicated. */
  jsErrors?: (since: number) => Promise<AppEvent[]>;
  /** Before a tap, a gesture or the mouse goes to a point: waits out a window still moving there (an app just launched). */
  beforePointer?: () => Promise<void>;
  /**
   * Asks the app itself (pitbox's probe in it) to be still for `quietMs`: `busy` when it moved meanwhile. Undefined
   * when it cannot tell (no probe, another app in front): the screen then settles by the runner's trees.
   */
  appQuiet?: (quietMs: number, timeoutMs: number) => Promise<{idle: boolean; busy: boolean} | undefined>;
  /**
   * Stands around every command of the runner, for an app the platform sees less of than the app itself tells (one that
   * draws its whole screen into a surface): adds to the runner's answer, or answers in its place without `next`.
   */
  around?: (cmd: string, args: Record<string, unknown> | undefined, next: () => Promise<Record<string, unknown>>, call: UiRunner['call']) => Promise<Record<string, unknown>>;
  /** Lets go of what the hooks hold (a connection to the app) when the device is let go of. */
  close?: () => Promise<void>;
};

const quote = (s: string) => JSON.stringify(s);

/** Time summed by name, with how many times each name came up. */
export type Tally = Record<string, {n: number; ms: number}>;
/** Where a device's time went: the settle phases of its actions and its runner's commands. */
export type Spent = {phases: Tally; calls: Tally};

const tally = (t: Tally, name: string, ms: number) => {
  const e = (t[name] ??= {n: 0, ms: 0});
  e.n++;
  e.ms += ms;
};

export type FocusMap = {start: string; reached: number; focusable: number; unreached: string[]; traps: string[]; asymmetric: string[]; presses: number; complete: boolean; ms: number};

export type VisualResult = {name: string; status: 'saved' | 'match' | 'changed'; /** The node compared alone, when one was named. */ target?: string; score?: number; changedShare?: number; regions?: Region[]; /** The node's size moved off the baseline's. */ resized?: string; baseline: string; current?: string};

export type MediaResult = {target?: string; moving: boolean; black: boolean; playing: boolean; motion: number; luma: number};

/** An on-device runner: one request, one JSON answer. */
export type UiRunner = {
  call<T extends Record<string, unknown> = Record<string, unknown>>(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  stop(): Promise<void>;
  /** Lets go of the runner and leaves it running for the next daemon, where it can (`AppleRunner.detach`). */
  detach?(): Promise<void>;
  /** What the runner changed on its own since the last action (a Mac app's followed window closed), told in its note. */
  notices?: string[];
  /**
   * Holds a swipe at its end itself and takes the screen image meanwhile (`swipe` with `hold` and `shot`), for a
   * runner that cannot keep a finger down between calls (XCUITest): the image comes from outside the runner, which
   * is busy holding.
   */
  holdsSwipes?: boolean;
  /**
   * `text` waits by itself for the field to take keyboard focus (an iOS runner), so a fill types right after its tap
   * instead of first waiting for the screen to go quiet while the keyboard slides in.
   */
  waitsForFocus?: boolean;
  /**
   * `text` types into whichever field holds the keyboard focus (XCUITest's typeText) and `focus` reports that field:
   * a fill or a type first waits for its field to hold the focus (`awaitFocus`), as a tap moves it a moment after
   * the tap returns and keys typed meanwhile go to the field focused before.
   */
  typesIntoFocus?: boolean;
  /**
   * `idle` answers quiet only once two trees `quiet` apart are the same, nodes where they were (XCUITest), rather
   * than when the platform's events stop: a change seen right after it needs no second look.
   */
  settlesByTrees?: boolean;
  /** `inflight` answers how many requests the page has open (a browser): a settle waits for them to end. */
  countsRequests?: boolean;
  /**
   * The app the runner reads and drives while it is in front, for a runner that reads the system shell in its place
   * otherwise (XCUITest, `front()` in Commands.swift): a tree whose first window is not this app's is the shell's.
   */
  readonly app?: string;
  /** Starts the runner ahead of the first action, for one slow to start (`AppleRunner.start`). */
  start?(): Promise<void>;
  /** The Mac's ports relayed on a physical device's loopback, and the relaying (`AppleRunner.reverse`). */
  reversed?: number[];
  reverse?(ports: number[]): Promise<number[]>;
};

/** Crashes of the app under test, collected in the background. */
export type CrashSource = {
  start(): void;
  stop(): void;
  /** Called when an action begins with the apps the last snapshot showed, for sources that compare before and after. */
  begin?(front?: string[]): void;
  /** `after`: the apps on screen once the action settled. */
  /** `final`: a failed flow asks; a crash just after the last action still has its report on the way. */
  since(t: number, after?: string[], final?: boolean): AppEvent[] | Promise<AppEvent[]>;
};

const noCrashes: CrashSource = {start: () => undefined, stop: () => undefined, since: () => []};

/** What a runner needs to press the node itself rather than a point (visionOS, where windows overlap in coordinates). */
// What a runner may press instead of the point: the node itself, and whose window it is in (an Apple runner presses
// a button of the shell's alert as the shell's element).
const aim = (n?: UiNode, snap?: Snapshot) => (n ? {ident: n.id, label: n.t ?? n.d, bounds: n.b, window: snap?.windows[n.w]?.pkg} : {});

/** Swipes in a row that change nothing in the tree before a list filled by one text counts as ended. */
const ALIKE_SWIPES = 8;

/** One text covers the swiped area from edge to edge: the tree cannot tell how far it has scrolled. */
const textFills = (snap: Snapshot, [, top, , bottom]: Bounds): boolean =>
  snap.nodes.some(n => !!n.t && n.b[1] <= top + 2 && n.b[3] >= bottom - 2);

/**
 * Whether the app is wider than tall by the frame of its content (`android.R.id.content`, in every activity): the Android
 * runner's tree does not say it by itself. Undefined when there is none to go by.
 */
const wideApp = ({windows, nodes}: {windows: UiWindow[]; nodes: UiNode[]}): boolean | undefined => {
  const content = nodes.find(n => windows[n.w]?.type === 'app' && n.id !== undefined && /(^|\/)content$/.test(n.id));
  return content && content.b[2] - content.b[0] !== content.b[3] - content.b[1] ? content.b[2] - content.b[0] > content.b[3] - content.b[1] : undefined;
};

export class DeviceUi {
  readonly #runner: UiRunner;
  last?: Snapshot;

  /** Screens the caller was shown, by their short hash: the last few, for a `snapshot since=<hash>`. */
  readonly #shown = new Map<string, Snapshot>();
  /** The last distinct screens read, for which way a target not on screen lies (`sideOf`). */
  readonly #seen: Snapshot[] = [];

  /** A short hash of a screen's lines, the screen kept under it for a later `since`. */
  remember(snap: Snapshot): string {
    const hash = createHash('sha1').update(snap.lines.join('\n')).digest('hex').slice(0, 8);
    this.#shown.delete(hash);
    this.#shown.set(hash, snap);
    for (const k of this.#shown.keys()) {
      if (this.#shown.size <= SHOWN_KEPT) break;
      this.#shown.delete(k);
    }
    return hash;
  }

  /** A screen `remember` kept, if it still has it. */
  shownAs(hash: string): Snapshot | undefined {
    return this.#shown.get(hash);
  }
  /** The last reads of the screen, oldest first, with when each was sent and answered: what `#steady` looks back on. */
  #reads: {sent: number; answered: number; snap: Snapshot}[] = [];
  #size?: {width: number; height: number};
  /** Whether the app's frame was wider than tall in the last tree. */
  #wide?: boolean;
  /** When the content was last scrolled (a swipe, a scroll until, a press that scrolled its target in). */
  #scrolledAt = 0;
  /** The runner's platform (`ios`, `tvos`…), from its info; empty when it names none. */
  #platform?: string;
  /** Flow lines recorded since `record start`, or undefined when not recording. */
  #recording?: string[];

  readonly #hooks: UiHooks;
  #trace?: string;

  readonly #crashes: CrashSource;

  constructor(runner: UiRunner, hooks: UiHooks = {}, crashes: CrashSource = noCrashes) {
    this.#hooks = hooks;
    this.#crashes = crashes;
    this.#crashes.start();
    this.#runner = runner;
  }

  /**
   * Sends one command to the device's runner and answers its reply: the platform's own operations (relays, banners,
   * a raw touch) that have no action of their own here.
   */
  command<T extends Record<string, unknown> = Record<string, unknown>>(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    return this.#call<T>(cmd, args, timeoutMs);
  }

  /**
   * Where the time went since this device was first driven, summed: each settle phase and each runner command
   * (round trips), with how many of each. A flow reads it before and after a step to say where a slow step's
   * time went.
   */
  readonly spent: Spent = {phases: {}, calls: {}};

  /** The app's probe's word on whether it is quiet (undefined without one), and whether the app has a probe. */
  async #appQuiet(quietMs: number, timeoutMs: number) {
    const app = await this.#hooks.appQuiet?.(quietMs, timeoutMs);
    this.#probed = app !== undefined;
    return app;
  }

  async #call<T extends Record<string, unknown> = Record<string, unknown>>(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const t = Date.now();
    if (!LOOKS.has(cmd)) this.#seenStill = undefined;
    // The app's probe has waited for what ends: the runner waits for the event loop only (TOUCHES).
    if (this.#probed && TOUCHES.has(cmd)) args = {...args, animations: false};
    try {
      const next = () => this.#runner.call<T>(cmd, args, timeoutMs);
      return this.#hooks.around ? ((await this.#hooks.around(cmd, args, next, (c, a, ms) => this.#runner.call(c, a, ms))) as T) : await next();
    } finally {
      tally(this.spent.calls, cmd, Date.now() - t);
    }
  }

  /** Starts the runner now, for one slow to start, so the first action does not wait for it. */
  async warmUp(): Promise<void> {
    await this.#runner.start?.();
  }

  /**
   * Makes the Mac's `ports` reachable on a physical device's loopback through the runner, where it relays them
   * (an iPhone's). Answers the ports it had to relay again: none when all were relayed already or the runner
   * relays none.
   */
  async relayMacPorts(ports: number[]): Promise<number[]> {
    if (!this.#runner.reverse) return [];
    const missing = ports.filter(p => !(this.#runner.reversed ?? []).includes(p));
    if (missing.length) await this.#runner.reverse(ports);
    return missing;
  }

  /** Starts recording the actions into flow lines (`record start`). */
  startRecording() {
    this.#recording = [];
  }

  /** Stops recording and answers the lines recorded; none when nothing was recording. */
  stopRecording(): string[] {
    const lines = this.#recording ?? [];
    this.#recording = undefined;
    return lines;
  }

  /** Runs the steps without recording each into a flow being recorded: the recording gets the one `line`. */
  async asOneStep<T>(line: string, run: () => Promise<T>): Promise<T> {
    const recording = this.#recording;
    this.#recording = undefined;
    try {
      return await run();
    } finally {
      this.#recording = recording;
      this.#recording?.push(line);
    }
  }

  async size() {
    if (!this.#size) {
      const info = await this.#call<{width: number; height: number; platform?: string}>('info');
      this.#size = {width: info.width, height: info.height};
      this.#platform = info.platform ?? '';
    }
    return this.#size;
  }

  /**
   * The screen once nothing on it moves: looked at every STILL_LOOK_MS until two looks running have every node
   * where the one before had it (STILL_MS at most). A list flung by a swipe glides on after the runner calls the
   * UI quiet, by a pixel or less per frame at the end, and a scroller still gliding spends a touch on stopping:
   * React Native's ScrollView and UIScrollView both take the tap for themselves, and the control under it never
   * gets it.
   */
  /**
   * Waits for the UI to go quiet: the app's own word when it has pitbox's probe (a list still gliding is moving
   * there), else the runner's. The quiet time is the runner's, between two trees; the app's is at most QUIET_MS.
   */
  async #quiet(quietMs: number, timeoutMs: number): Promise<boolean> {
    const app = await this.#appQuiet(Math.min(quietMs, QUIET_MS), timeoutMs);
    if (app) return app.idle;
    return (await this.#call<{idle: boolean}>('idle', {quiet: quietMs, timeout: timeoutMs}, timeoutMs + 5000)).idle;
  }

  /**
   * The screen after a swipe of a search, read as the list glides on: at once when it shows the target, else once
   * the list stops, slows down (`GLIDE_SLOW_PX`) or has glided `GLIDE_MS`. The caller makes sure a target seen is
   * still before a tap.
   */
  async #glide(selector: string, area?: TapArea): Promise<Snapshot> {
    const end = Date.now() + GLIDE_MS;
    let last: Snapshot | undefined;
    for (;;) {
      // The app's probe says when the list stops; without one, two reads of the screen that agree.
      const app = await this.#appQuiet(QUIET_MS, GLIDE_LOOK_MS);
      if (!app) await new Promise(r => setTimeout(r, GLIDE_LOOK_MS));
      const snap = await this.snapshot();
      const slow = !!last && (sameScreen(last, snap) || (scrolledBy(last, snap) ?? Infinity) < GLIDE_SLOW_PX);
      if (app?.idle || slow || Date.now() >= end || inSight(snap, selector, area)) return snap;
      last = snap;
    }
  }

  async #untilStill(snap: Snapshot): Promise<Snapshot> {
    // The app says when its lists stop gliding; its tree is then read until two reads agree, as it catches up a read
    // after the app stops.
    const app = await this.#appQuiet(APP_STILL_MS, STILL_MS);
    if (app) {
      snap = await this.snapshot();
      for (let i = 0; i < 3; i++) {
        await new Promise(res => setTimeout(res, LOOK_MS));
        const next = await this.snapshot();
        const same = sameScreen(next, snap);
        snap = next;
        if (same) {
          this.#sawStill(snap);
          break;
        }
      }
      return snap;
    }
    const end = Date.now() + STILL_MS;
    let still = 0;
    while (still < 2 && Date.now() < end) {
      await new Promise(res => setTimeout(res, STILL_LOOK_MS));
      const next = await this.snapshot();
      still = sameScreen(next, snap) ? still + 1 : 0;
      snap = next;
    }
    if (still >= 2) this.#sawStill(snap);
    return snap;
  }

  /**
   * The last screen looks running agreed on, nodes where they were, and when; dropped on any input. A read later
   * that is that same screen is a look of its own a while after: with the looks before, three reads that span more
   * than STEADY_SPAN_MS, so a press after an action that settled needs no looks of its own to know its target stands
   * still. A screen changed outside the runner (a link, a launch) is not that screen any more.
   */
  #seenStill?: {snap: Snapshot; at: number};
  /** The app answered through pitbox's probe when last asked whether it is quiet. */
  #probed = false;

  #sawStill(snap: Snapshot) {
    this.#seenStill = {snap, at: Date.now()};
  }

  /** The part of the screen a tap reaches, for where a press lands and for when a scroll has brought a target in. */
  async #tapArea(): Promise<TapArea> {
    const {width, height} = await this.size();
    if (this.#platform === undefined) this.#platform = (await this.#call<{platform?: string}>('info').catch(() => ({}) as {platform?: string})).platform ?? '';
    return this.#platform === 'ios' ? iosTapArea(width, height) : {width, height};
  }

  /**
   * Adds a step to the recording. `chosen` is the selector the step names when the action picked it (from a ref,
   * plain words or a point): the action's answer then shows the step, so an agent writes flows from what it did.
   */
  record(line: string, chosen?: string) {
    this.#recording?.push(line);
    if (chosen !== undefined && chosen !== this.#asked) this.#step = line;
  }

  /** The selector the current action was given, and the step to show in its answer. */
  #asked?: string;
  #step?: string;

  /** System offers declined and overlays closed on the way (iOS "Save Password?", React Native's warnings toast), told in the next press's note. */
  declined: string[] = [];

  /** Whether a tree read since this began was the runner's app's (`UiRunner.app`). */
  #appSeen = false;

  /**
   * What to tell when the runner read the system shell in place of its app (`UiRunner.app`): taps by point still
   * land, but the screen is the shell's and no text field of the app takes text. Most often the build installed has
   * another bundle id than the config's. `always`: also once the app has been in front (an error); otherwise a shell
   * screen after that is the step's own doing (the home screen, a widget) and is not told.
   */
  notInFront(snap = this.last, always = false): string | undefined {
    const app = this.#runner.app;
    const read = snap?.windows[0]?.pkg;
    if (!app || !read || read === app || (this.#appSeen && !always)) return undefined;
    return `${app} is not in front: the runner reads ${read} in its place (its screen, not the app's; no text field of the app to type into) — is ${app} (app.apple in the config) the bundle id of the build installed?`;
  }

  /** An action's error, with why when the screen is the shell's in place of the app. */
  async #hinted(e: unknown, fresh = false): Promise<never> {
    if (this.#runner.app && e instanceof Error) {
      // `type` reads no screen of its own; press and fill read it on the way.
      const snap = fresh ? await this.snapshot().catch(() => this.last) : this.last;
      const hint = this.notInFront(snap, true);
      if (hint && !e.message.includes(hint)) e.message = `${e.message} — ${hint}`;
    }
    throw e;
  }

  async snapshot(opts: {system?: boolean; bounds?: boolean} = {}): Promise<Snapshot> {
    let sent = 0;
    const read = async () => {
      sent = Date.now();
      const [tree, known] = await Promise.all([this.#call<{windows: UiWindow[]; nodes: UiNode[]; size?: [number, number]; wide?: boolean}>('tree'), this.size()]);
      let size = known;
      // An app that turned the interface by itself (it allows landscape only) left the size of the screen as it was before:
      // every point past it would count as off the screen.
      const wide = tree.wide ?? (tree.size ? undefined : wideApp(tree));
      if (wide !== undefined && wide !== (this.#wide ?? size.width > size.height)) {
        this.#size = undefined;
        size = await this.size();
      }
      this.#wide = wide;
      // A runner whose screen changes shape between calls (a Mac app's window) says its size with the tree.
      if (tree.size) this.#size = {width: tree.size[0], height: tree.size[1]};
      return buildSnapshot(tree.windows, tree.nodes, {system: opts.system, bounds: opts.bounds, height: tree.size?.[1] ?? size.height});
    };
    let snap = await read();
    // iOS's "Save Password?" after a sign-in hides the app until it is answered: declined as a person would, so a
    // wait, a press or a flow sees the app behind it instead of timing out on a sheet no check is about.
    for (let i = 0; i < 2; i++) {
      const offer = passwordOffer(snap);
      if (!offer) break;
      const [x1, y1, x2, y2] = offer.decline.b;
      await this.#call('tap', {x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2)});
      this.declined.push(`declined "${offer.title}"`);
      await new Promise(r => setTimeout(r, 600));
      snap = await read();
    }
    // A phone maker's "the app crashed repeatedly" notice: closed with back, as a person closes it.
    for (let i = 0; i < 2; i++) {
      const notice = vendorNotice(snap);
      if (!notice) break;
      await this.#call('key', {code: 4});
      this.declined.push(`closed the phone's own crash notice "${notice}" (the phone's settings can stop it for the app)`);
      await new Promise(r => setTimeout(r, 600));
      snap = await read();
    }
    if (snap.windows.some(w => w.type === 'ime')) this.#keyboards = true;
    if (this.#runner.app && snap.windows[0]?.pkg === this.#runner.app) this.#appSeen = true;
    this.last = snap;
    this.#reads.push({sent, answered: Date.now(), snap});
    if (this.#seen.at(-1)?.lines.join('\n') !== snap.lines.join('\n')) {
      this.#seen.push(snap);
      if (this.#seen.length > SEEN_KEPT) this.#seen.shift();
    }
    if (this.#reads.length > READS_KEPT) this.#reads.shift();
    return this.last;
  }

  /** Whether this device has shown an on-screen keyboard: one with a hardware keyboard never does. */
  #keyboards = false;

  /**
   * Waits until the on-screen keyboard stands still — there or not, at the same height, with the target (when one
   * is named) where it was — and returns the screen then. A keyboard on its way up covers a control the app lifts
   * above it once it is up (a composer that rides on the keyboard), and the screen read mid-way says the control
   * is under the keys.
   */
  async #keyboardStill(snap: Snapshot, selector?: string, timeoutMs = 1500): Promise<{snap: Snapshot; still: boolean}> {
    const end = Date.now() + timeoutMs;
    const {height} = await this.size();
    const at = (s: Snapshot) => {
      if (!selector) return '';
      try {
        const t = resolveTarget(s, selector, QUIET);
        return `${t.x},${t.y}`;
      } catch {
        return 'none';
      }
    };
    const state = (s: Snapshot) => `${s.windows.some(w => w.type === 'ime')}|${keyboardTop(s, height)}|${at(s)}`;
    let prev = snap;
    for (;;) {
      await this.#call('idle', {quiet: 150, timeout: 600}, 6000);
      const next = await this.snapshot();
      if (state(next) === state(prev)) return {snap: next, still: true};
      if (Date.now() > end) return {snap: next, still: false};
      prev = next;
    }
  }

  /**
   * Waits for the UI to go quiet and diffs. An action's effect can start after the first quiet window (a sheet
   * that animates on the next frame, a navigation that waits for a promise), so an unchanged screen is checked
   * again for a little while before it is reported as unchanged.
   */
  /** Where the last action's time went (ms per phase) — reported when the action was slow. */
  phases: Record<string, number> = {};

  #phase(name: string, since: number) {
    this.phases[name] = (this.phases[name] ?? 0) + (Date.now() - since);
    tally(this.spent.phases, name, Date.now() - since);
    return Date.now();
  }

  /** Resolves when the page has no requests open (or after `timeoutMs`): true when it waited for some. */
  async #requestsEnd(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let waited = false;
    while (Date.now() < deadline) {
      const r = await this.#call<{inflight?: number}>('inflight', {}, 2000).catch(() => ({inflight: 0}));
      if (!((r.inflight ?? 0) > 0)) return waited;
      waited = true;
      await new Promise(res => setTimeout(res, 50));
    }
    return waited;
  }

  async #settle(before: Snapshot | undefined, quietMs = QUIET_MS, timeoutMs = 1200, graceMs = GRACE_MS): Promise<{diff: SnapshotDiff; idle: boolean}> {
    const t0 = Date.now();
    let t = t0;
    // The app's own word when it has a probe: still once no animation that ends, no transition and no busy main
    // thread for `quietMs` — the tree read after that is the screen's, with no leftover of the one it left.
    const app = await this.#appQuiet(quietMs, timeoutMs);
    const r = app ?? (await this.#call<{idle: boolean}>('idle', {quiet: quietMs, timeout: timeoutMs}, timeoutMs + 5000));
    // Quiet at once: the runner saw no event after the input, so the effect had not begun yet (JS work before a
    // navigation) and the first change seen can be only its first frame. The probe tells it outright: nothing moved.
    const quietAtOnce = app ? !app.busy : r.idle && Date.now() - t < quietMs;
    const quietEnd = Date.now();
    t = this.#phase('quiet', t);
    // Requests the action started: what they bring shows after they end, so the watch for a late effect starts then.
    const waited = this.#runner.countsRequests ? await this.#requestsEnd(1500) : this.#hooks.networkIdle ? await this.#hooks.networkIdle(1500) : false;
    t = this.#phase('network', t);
    let snap = await this.snapshot();
    t = this.#phase('snapshot', t);
    if (!r.idle) {
      // A UI that never goes quiet (a playing video, a looping animation): settled once the snapshot stops
      // changing, instead of waiting for silence that never comes.
      for (let i = 0; i < 4; i++) {
        await new Promise(res => setTimeout(res, 250));
        const next = await this.snapshot();
        const same = next.lines.join('\n') === snap.lines.join('\n');
        snap = next;
        if (same) break;
      }
      t = this.#phase('stabilise', t);
    }
    let diff = diffSnapshots(before, snap);
    // A new screen on a runner that settles by comparing trees: a navigation back keeps nodes of the screen it
    // leaves (its back button, its title) in the tree, frames and all, until a moment after its transition, so two
    // trees agree on a screen that is about to lose them. Looked at once more after that moment; follows on below
    // when it changed.
    let stale = false;
    if (r.idle && !app && diff.full && before && this.#runner.settlesByTrees) {
      await new Promise(res => setTimeout(res, Math.max(0, quietEnd + LEFTOVER_MS - Date.now())));
      const next = await this.snapshot();
      stale = !sameScreen(next, snap);
      snap = next;
      diff = diffSnapshots(before, snap);
      t = this.#phase('leftover', t);
    }
    const late = !diff.changed;
    // Nothing changed yet: the screen is looked at again until `graceMs` after the input, so an effect that starts
    // a moment late (a sheet on the next frame, a render after a promise) is in the answer.
    const graceEnd = (waited ? Date.now() : t0) + graceMs;
    while (!diff.changed && Date.now() < graceEnd) {
      await new Promise(res => setTimeout(res, Math.min(LOOK_MS, Math.max(0, graceEnd - Date.now()))));
      const next = await this.snapshot();
      if (sameScreen(next, snap)) this.#sawStill(next);
      snap = next;
      diff = diffSnapshots(before, snap);
    }
    t = this.#phase('grace', t);
    // A change can be the first frame of a bigger one — a tab bar gone before the next screen is mounted. Followed
    // until two looks agree, nodes where they were included (a screen still sliding in has its lines but not its
    // places), so the answer is the screen the action led to; while only lines have gone, the screen it leaves for
    // is not drawn yet and is waited for (up to FOLLOW_MS). A runner whose quiet answer already compared trees
    // after the change needs no second look, unless the change began after that answer.
    // With the probe: the app is still, but its accessibility tree catches up a read later (measured up to ~110 ms
    // after a push or a pop ended), so a changed screen is always looked at once more.
    if (diff.changed && (app || quietAtOnce || late || stale || !this.#runner.settlesByTrees)) {
      const onlyGone = (d: SnapshotDiff) => !d.full && d.lines.every(l => l.startsWith('- '));
      const end = Date.now() + FOLLOW_MS;
      for (;;) {
        await new Promise(res => setTimeout(res, LOOK_MS));
        const next = await this.snapshot();
        const same = sameScreen(next, snap);
        if (same) this.#sawStill(next);
        snap = next;
        diff = diffSnapshots(before, snap);
        if ((same && !onlyGone(diff)) || Date.now() > end) break;
      }
      this.#phase('follow', t);
    } else if (r.idle && !quietAtOnce && this.#runner.settlesByTrees && this.#reads.at(-1)?.snap === snap) {
      // The runner's quiet answer compared two whole trees, frames and all, after the change: the screen stood still.
      this.#sawStill(snap);
    }
    return {diff, idle: r.idle};
  }

  /**
   * Opens a link into the app with `open` and returns once what it does shows. The system hands a link to an app
   * already running and returns at once, before the app has acted on it (a JS handler that hides an overlay or
   * moves to a screen): a step right after would read, or tap, the screen the link is about to change. Waits for
   * a change, the UI to go quiet and requests in flight to end; a link that changes nothing on screen costs the
   * grace time. A screen that cannot be read before the link does not stop it: XCUITest answers the first query
   * after the app it last saw was uninstalled (a reinstall outside pitbox) with "Lost connection to the
   * application", and the link is what starts the app again.
   */
  async afterLink<T>(open: () => Promise<T>, graceMs = 1000): Promise<T> {
    const before = await this.snapshot().catch(() => undefined);
    const r = await open();
    await this.#settle(before, 250, 1200, graceMs);
    return r;
  }

  /** Text went into a field: a keyboard may still be on its way up. */
  #typed = false;
  /** The editable field the last action pressed or filled, for a `type` right after it to wait for its focus. */
  #field?: {selector: string; node: UiNode};

  /**
   * On a runner that types into the focused field: waits for `node` to hold the keyboard focus (`awaitFocus`) and
   * answers the node to type into; elsewhere the node as it is. `selector` finds the node again on a new screen, so
   * never a ref (`steady`).
   */
  async #focusOn(selector: string, node: UiNode, retap: boolean): Promise<{node: UiNode; retapped: boolean}> {
    if (!this.#runner.typesIntoFocus) return {node, retapped: false};
    return awaitFocus(selector, node, {
      focused: async () => (await this.#call<{input?: UiNode}>('focus').catch(() => ({}) as {input?: UiNode})).input,
      relocate: async () => {
        try {
          return resolveTarget(await this.snapshot(), selector, QUIET).node;
        } catch {
          return undefined;
        }
      },
      tap: async n => {
        await this.#call('tap', {x: Math.round((n.b[0] + n.b[2]) / 2), y: Math.round((n.b[1] + n.b[3]) / 2)});
      },
    }, retap);
  }

  /**
   * Resolves against the last snapshot for refs, against a fresh one for everything else. With `scroll`, a target
   * not on screen is looked for in the screen's list (`#scrollToFind`); `found` then says how it was brought in.
   */
  async #target(selector: string, opts: {scroll?: boolean} = {}): Promise<{snap: Snapshot; target: Target; found?: string}> {
    this.#asked = selector.trim();
    const ref = /^@e\d+$/.test(selector.trim());
    let snap = ref && this.last ? this.last : await this.snapshot();
    // Right after text went in, the keyboard can show up a moment after the screen looked settled; a tap taken
    // from the screen before it would land on a key.
    if (this.#typed && !ref) {
      this.#typed = false;
      const end = Date.now() + 1000;
      while (!snap.windows.some(w => w.type === 'ime') && Date.now() < end) {
        await new Promise(r => setTimeout(r, 150));
        snap = await this.snapshot();
      }
    }
    // A target under the on-screen keyboard, or pushed out of a window the keyboard shrank (a car's keyboard
    // covers half the screen), is reached by hiding the keyboard first; tapping its coordinates would type a
    // letter instead.
    // Where the keyboard starts; 0 when its window is there but shows no views of its own size (a car's keyboard
    // exposes only its root).
    // The window list holds only windows on screen, so an input method window means a keyboard is up — whether
    // or not it exposes any views (a car's keyboard sometimes shows none at all).
    let imeShown = snap.windows.some(w => w.type === 'ime');
    let target: ReturnType<typeof resolveTarget> | undefined;
    try {
      target = resolveTarget(snap, selector);
    } catch (e) {
      // A field that takes focus on launch brings up a keyboard by itself, a fullscreen one on a watch, which
      // hides the app a moment after it looked ready: a miss waits a second for one before it fails.
      // The same second covers the late effect of the step before (a screen it opens after a request, a system
      // alert, after its own watch for one ended): a target that shows up meanwhile is taken once the screen it
      // came with stands still — a button of an alert still sliding in drops the tap.
      // A target a screen read before shows further along this list is there to scroll to, not a late effect to wait for.
      const side = ref || imeShown || !opts.scroll ? undefined : sideOf(this.#seen, snap, selector, (await this.size()).height);
      if (ref || imeShown) {
        if (!imeShown) throw e;
      } else {
        const end = side ? 0 : Date.now() + 1000;
        while (!imeShown && !target && Date.now() < end) {
          await new Promise(r => setTimeout(r, 150));
          snap = await this.snapshot();
          imeShown = snap.windows.some(w => w.type === 'ime');
          try {
            target = resolveTarget(snap, selector, QUIET);
          } catch {
            target = undefined;
          }
        }
        if (!imeShown && !target) {
          // A runner reads only what is on the screen (Android: visible to the user; iOS: frames on the screen), so
          // a control further down a list is not in the tree at all: the list is scrolled to it, as a person would.
          if (!opts.scroll || /^\d+,\d+$/.test(selector.trim())) throw e;
          // Under the shell's alert nothing scrolls, and XCUITest answers the alert itself to get the swipe through.
          const alert = shellAlert(snap);
          if (alert) throw new Error(`${(e as Error).message}\na system alert is on top: "${alert}" — answer it first`);
          const found = await this.#scrollToFind(selector, snap, side);
          if (!found.target) throw new Error(found.error ?? (e as Error).message);
          return {snap: found.snap, target: found.target, found: found.how};
        }
        if (target) {
          await this.#call('idle', {quiet: QUIET_MS, timeout: 1000}, 6000);
          const still = Date.now() + FOLLOW_MS;
          for (;;) {
            await new Promise(r => setTimeout(r, LOOK_MS));
            const next = await this.snapshot();
            const same = sameScreen(next, snap);
            snap = next;
            if (same || Date.now() > still) break;
          }
          target = resolveTarget(snap, selector);
        }
      }
    }
    const coveredIn = async (s: Snapshot, t: typeof target) => {
      const top = ref || !s.windows.some(w => w.type === 'ime') ? undefined : (keyboardTop(s, (await this.size()).height) ?? 0);
      return top !== undefined && (!t || (!!t.node && s.windows[t.node.w]?.type !== 'ime' && t.y >= top));
    };
    let covered = await coveredIn(snap, target);
    // Whether the keyboard was just seen standing still: hiding it needs no wait for the screen to go quiet first.
    let still = false;
    // Under a keyboard that may still be moving: looked at again once it stands still, so a control the app
    // lifts above it is tapped where it ends up instead of closing the keyboard for it.
    if (covered && target && !ref) {
      ({snap, still} = await this.#keyboardStill(snap, selector));
      try {
        target = resolveTarget(snap, selector, QUIET);
      } catch {
        target = undefined;
      }
      covered = await coveredIn(snap, target);
    }
    // Still under it: a target in a scroller is scrolled up above the keyboard, as a person would, before the
    // keyboard is closed — on iOS only return closes it, and from a single-line field return submits its form.
    if (covered && target?.index !== undefined) {
      const {width, height} = await this.size();
      const drag = outFromUnder(snap, target.index, [0, keyboardTop(snap, height) ?? 0, width, height]);
      if (drag) {
        await this.#call('swipe', {...drag, duration: 600}, 12_000);
        await this.#call('idle', {quiet: 200, timeout: 1500}, 6000);
        snap = await this.#untilStill(await this.snapshot());
        still = false;
        try {
          target = resolveTarget(snap, selector, QUIET);
        } catch {
          target = undefined;
        }
        covered = await coveredIn(snap, target);
      }
    }
    if (covered || !target) {
      snap = await this.#hideKeyboard(selector, still ? snap : undefined);
      target = resolveTarget(snap, selector);
    }
    // React Native's warnings toast over the target (a tab bar under it): closed with its own dismiss button, as a
    // person would, and the target found again. A target that is part of the toast is left alone.
    const toast = ref ? undefined : logBoxToast(snap);
    if (toast && target.index !== undefined && target.node !== toast.toast && target.node !== toast.dismiss) {
      const [x1, y1, x2, y2] = toast.toast.b;
      if (target.x >= x1 && target.x < x2 && target.y >= y1 && target.y < y2) {
        const [d1, e1, d2, e2] = toast.dismiss.b;
        await this.#call('tap', {x: Math.round((d1 + d2) / 2), y: Math.round((e1 + e2) / 2)});
        this.declined.push("closed React Native's warnings toast that covered the target");
        await this.#call('idle', {quiet: 200, timeout: 1000}, 6000);
        // The toast slides away: the target is found again once it has left the tree.
        const end = Date.now() + 1500;
        snap = await this.snapshot();
        while (logBoxToast(snap) && Date.now() < end) {
          await new Promise(r => setTimeout(r, 150));
          snap = await this.snapshot();
        }
        target = resolveTarget(snap, selector);
      }
    }
    return {snap, target};
  }

  /**
   * Hides the on-screen keyboard with back and returns the screen once the app is there again: a fullscreen keyboard
   * (landscape on a small screen) hides the app's window from the list until a moment after it goes. Never with
   * return: from a single-line field it submits the field's form (a sign-in sent with the password half typed), from
   * a multi-line one it types a new line. Where there is no back (iOS) the action fails with a hint instead.
   */
  async #hideKeyboard(selector?: string, still?: Snapshot): Promise<Snapshot> {
    // A keyboard that is still coming up does not take back yet: the app does, and closes. Back goes once the
    // screen is quiet and the keyboard is still there — or at once on a screen just seen with the keyboard still.
    if (!still) await this.#call('idle', {quiet: 300, timeout: 1500}, 6000);
    const now = still ?? (await this.snapshot());
    if (!now.windows.some(w => w.type === 'ime')) return now;
    await this.#call('key', {code: 4}).catch(async (e: Error) => {
      if (!/no equivalent/.test(e.message)) throw e;
      const focused = (await this.#call<{input?: UiNode}>('focus').catch(() => ({}) as {input?: UiNode})).input;
      const what = selector ? `"${selector}"` : 'the target';
      if (focused?.c === 'TextView') {
        throw new Error(`${what} is under the keyboard of a multi-line field, where return would type a new line: close the keyboard first with a control of the app (or a swipe down a list that closes it)`);
      }
      throw new Error(`${what} is under the keyboard, and this device closes it only with return, which would submit the focused field's form: close the keyboard first with a control of the app (or a swipe down a list that closes it), or send \`key enter\` where return is meant`);
    });
    await this.#call('idle', {quiet: 200, timeout: 1500}, 6000);
    const end = Date.now() + 2500;
    for (;;) {
      const snap = await this.snapshot();
      // Done when the keyboard is gone and the target is back: a fullscreen keyboard keeps the app's window
      // listed behind it while it closes, and hides it from the list for a moment after.
      if ((!snap.windows.some(w => w.type === 'ime') && (!selector || matches(snap, selector))) || Date.now() > end) return snap;
      await new Promise(r => setTimeout(r, 200));
    }
  }

  /** Crashes, ANRs and JS errors of the app since `since`, for an action's result. */
  async crashesSince(since: number, final = false): Promise<AppEvent[]> {
    const [native, js] = await Promise.all([Promise.resolve(this.#crashes.since(since, this.last?.windows.map(w => w.pkg), final)).catch(() => []), this.#hooks.jsErrors?.(since).catch(() => []) ?? []]);
    return [...native, ...js].sort((a, b) => a.at - b.at);
  }

  /** The end of an action's answer: its note with what the runner changed on its own, and the crashes since it began. */
  async #end(since: number, note?: string) {
    const c = await this.crashesSince(since);
    const notes = [note, ...(this.#runner.notices?.splice(0) ?? []), this.notInFront()].filter(Boolean);
    return {...(notes.length ? {note: notes.join('; ')} : {}), ...(c.length ? {crashes: c} : {}), ...(this.#step ? {step: this.#step} : {})};
  }

  /** Tells the crash source which apps were on screen just before the input: the snapshot the action used. */
  #front(snap?: Snapshot) {
    this.#crashes.begin?.(snap?.windows.map(w => w.pkg));
  }

  /** The action under way on this device, which the next one waits for. */
  #turn: Promise<unknown> = Promise.resolve();

  /**
   * Runs an action once the one before it on this device has ended. An action keeps its own state here (its step,
   * phases, the snapshot its diff starts from) and moves the device's screen: two at once (parallel tool calls, two
   * sessions of one project) would reset each other's state and press on a screen the other is changing.
   */
  #inTurn<T>(action: () => Promise<T>): Promise<T> {
    const run = this.#turn.then(action, action);
    this.#turn = run.catch(() => undefined);
    return run;
  }

  #begin() {
    this.#field = undefined;
    this.phases = {};
    this.#asked = undefined;
    this.#step = undefined;
    this.#trace = this.#hooks.beforeAction?.();
    return Date.now();
  }

  /** `hold`: how long a long press stays down, in ms (800 when not said). */
  press(selector: string, kind: 'tap' | 'longpress' | 'doubletap' = 'tap', hold?: number): Promise<ActResult> {
    return this.#inTurn(() => this.#press(selector, kind, hold).catch(e => this.#hinted(e)));
  }

  async #press(selector: string, kind: 'tap' | 'longpress' | 'doubletap', hold?: number): Promise<ActResult> {
    const t0 = this.#begin();
    // Before the target is looked up: a window still moving puts its nodes where it is on the way.
    await this.#hooks.beforePointer?.();
    // Right after a scroll the list may still glide (a fling's momentum): the press waits for it to stop, so the
    // tap goes to the control and is not spent on stopping the scroll.
    if (Date.now() - this.#scrolledAt < SCROLLED_MS && !/^@e\d+$/.test(selector.trim())) {
      this.#scrolledAt = 0;
      await this.#untilStill(this.last ?? (await this.snapshot()));
    }
    let {snap, target, found} = await this.#target(selector, {scroll: true});
    const isRef = /^@e\d+$/.test(selector.trim());
    // A target still moving (a banner springing in) is read again until it stands still, so the tap lands where it
    // is and not where the snapshot caught it on the way. A system alert's button and a tap with the keyboard up wait
    // for the screen to stand still further down; a target the reads just before already saw still costs nothing.
    const stillLater = kind === 'tap' && !isRef && !!target.node && (inSystemAlert(snap, target.node) || dialogButton(target.node) || snap.windows.some(w => w.type === 'ime'));
    let moving = false;
    if (!stillLater) ({snap, target, moving} = await this.#steady(selector, snap, target));
    const area = await this.#tapArea();
    let at: {x: number; y: number; coveredBy?: string; cover?: Bounds; guess?: true; edge?: true} = target.index !== undefined ? tapPoint(snap, target.index, area) : target;
    const hidden = () => !!at.coveredBy && at.x === target.x && at.y === target.y;
    // Covered all over, nothing of it left to tap: a cover on its way out (an overlay the last step hid, a sheet
    // closing) is waited for once, as the tap would go to it; a guessed cover (below) is not.
    if (hidden() && !at.guess && !/^@e\d+$/.test(selector.trim())) {
      await this.#call('idle', {quiet: 200, timeout: 1000}, 6000);
      ({snap, target} = await this.#target(selector));
      at = target.index !== undefined ? tapPoint(snap, target.index, area) : target;
    }
    // Still covered: a target in a scroller is scrolled out from under the cover (a floating tab bar over a list's
    // last row); one that cannot be is refused, as the tap would press the cover instead — silently a wrong control.
    // A cover known only from the tree's order (iOS, which lists in reading order: a sheet's button before the step's
    // button it is drawn over) is a guess, and the tap goes ahead with a note: neither the tree nor the accessibility
    // hit test tells what is drawn on top there.
    // A target its list has scrolled under a bar or off the screen (its centre out of sight) is scrolled in too,
    // also when a sliver of it shows: a tap on a sliver at the edge is a tap on whatever the edge is.
    let unhid: string | undefined;
    let dragged = false;
    if ((hidden() || at.edge) && target.index !== undefined && at.cover) {
      const drag = outFromUnder(snap, target.index, at.cover);
      if (drag) {
        dragged = true;
        const covered = at.coveredBy;
        await this.#call('swipe', {...drag, duration: 600}, 12_000);
        await this.#call('idle', {quiet: 200, timeout: 1500}, 6000);
        await this.#untilStill(await this.snapshot());
        ({snap, target} = await this.#target(selector.trim().startsWith('@') ? selectorFor(snap, target.index) : selector));
        at = target.index !== undefined ? tapPoint(snap, target.index, area) : target;
        unhid = `scrolled the target out from under ${covered}`;
      }
    }
    // The shell's alert over the app (a permission request) takes every touch until it is answered: a tap on the app
    // around it would do nothing and the step pass on with "no change on screen".
    const alert = target.node ? shellAlertOver(snap, target.node) : undefined;
    if (alert) throw new Error(`"${selector}" is under a system alert: "${alert}" — the system takes every tap until it is answered\nhint: answer it first (press? text="Allow"), or grant the permission before: settings grant=<permission>`);
    if (hidden() && !at.guess && target.index !== undefined && (at.cover || at.edge)) {
      throw new Error(`"${selector}" is under ${at.coveredBy}: a tap there would ${at.edge && /^the /.test(at.coveredBy!) ? 'miss it' : 'press it instead'}${dragged ? ', and scrolling did not bring the target out' : ''}\nhint: scroll the target into view (swipe), or close what covers it`);
    }
    // A button of a system alert is tapped once the alert stands still: one still sliding in has its buttons where
    // they are on the way, and a tap there can land on the button that gets there next (Don't allow, under Allow),
    // which closes the alert — no press again takes that back.
    if (kind === 'tap' && target.node && (inSystemAlert(snap, target.node) || dialogButton(target.node)) && !/^@e\d+$/.test(selector.trim())) {
      ({snap, target} = await this.#alertStill(selector, snap, target));
      at = target.index !== undefined ? tapPoint(snap, target.index, area) : target;
    }
    // With the keyboard up, a form can still scroll a control above it a moment after the step before changed a
    // field (a validation line that came or went moves the submit, and the form lifts it again): a tap read before
    // that lands where the control was, and a scroller still moving takes the touch for itself — the control never
    // gets it, and nothing on the screen says so. The tap waits for the target to stand still, so no press is ever
    // sent twice to make up for it.
    if (kind === 'tap' && target.index !== undefined && !/^@e\d+$/.test(selector.trim()) && snap.windows.some(w => w.type === 'ime')) {
      const still = await this.#untilStill(snap);
      if (!sameScreen(still, snap)) {
        try {
          const moved = resolveTarget(still, selector, QUIET);
          if (moved.index !== undefined) {
            snap = still;
            target = moved;
            at = tapPoint(snap, moved.index, area);
          }
        } catch {
          // Gone while it moved: the tap goes where it was read, and the press answers what that did.
        }
      }
    }
    this.#front(snap);
    let t = this.#phase('target', t0);
    // A browser scrolls all of a target only partly in sight into the middle of its lists before the tap, and says so.
    const sent = await this.#call<{revealed?: boolean}>(kind, {x: at.x, y: at.y, ...aim(target.node, snap), ...(hold ? {hold} : {})}, hold ? hold + 12_000 : undefined);
    if (sent?.revealed) unhid = [unhid, 'scrolled the target, only partly in sight, into view'].filter(Boolean).join('; ');
    t = this.#phase('input', t);
    const chosen = target.index !== undefined ? selectorFor(snap, target.index) : `${target.x},${target.y}`;
    this.record(`${kind === 'tap' ? 'press' : kind} ${chosen}`, chosen);
    let settled = await this.#settle(snap);
    let note: string | undefined = [found, moving ? `the target was still moving after ${STEADY_MS / 1000} s: ${kind === 'tap' ? 'tapped' : 'pressed'} where it was last seen` : undefined, unhid, at.coveredBy ? (hidden() ? (at.guess ? `tapped the centre, which may be under ${at.coveredBy} (a guess from the tree's order, not its painting order)` : `the target is under ${at.coveredBy}: the tap went to it`) : `tapped ${at.x},${at.y}: the centre ${at.guess ? 'may be' : 'is'} under ${at.coveredBy}`) : undefined].filter(Boolean).join('; ') || undefined;
    // A control can close the keyboard itself and show what it did a moment later (a save that answers after
    // the screen settles): looked at once more before pressing again, so a control that got the tap is never
    // pressed twice (a message sent twice).
    if (this.last && onlyClosedKeyboard(snap, this.last)) {
      await new Promise(r => setTimeout(r, LATE_EFFECT_MS));
      settled = await this.#settle(snap);
    }
    // A list that spends the first tap on the keyboard (React Native's default) closed it and nothing else
    // changed: the control did not get the tap. Pressed once more, where the control is now.
    if (this.last && onlyClosedKeyboard(snap, this.last)) {
      const closed = this.last;
      let again: ReturnType<typeof resolveTarget> | undefined;
      try {
        again = resolveTarget(closed, selector, QUIET);
      } catch {
        again = undefined;
      }
      if (again && kind === 'tap' && !/^@e\d+$/.test(selector.trim())) {
        await this.#call(kind, {x: again.x, y: again.y, ...aim(again.node, closed)});
        settled = await this.#settle(snap);
        note = 'the first tap only closed the keyboard or took the focus off the field: pressed again';
      } else note = 'the tap closed the keyboard and nothing else changed: the control may not have got it (a list that spends the first tap on the keyboard; press again)';
    }
    // A button of a system alert (the shell's, Android's permission request, an app's dialog) closes it. One still there a moment after
    // the press did not take the tap (the system drops a touch while its alert animates in): pressed once more, and said, rather than passing a press that
    // left the alert over the app, where it outlives even a relaunch and takes every later tap.
    if (kind === 'tap' && target.node && this.last && shellAlertButtonStays(snap, target.node, this.last)) {
      const stays = async () => {
        const end = Date.now() + ALERT_GONE_MS;
        let now = this.last!;
        while (shellAlertButtonStays(snap, target.node!, now) && Date.now() < end) {
          await new Promise(r => setTimeout(r, LOOK_MS));
          now = await this.snapshot();
        }
        return shellAlertButtonStays(snap, target.node!, now) ? now : undefined;
      };
      const still = await stays();
      if (still) {
        const again = resolveTarget(still, selector);
        await this.#call(kind, {x: again.x, y: again.y, ...aim(again.node, still)});
        settled = await this.#settle(snap);
        const stayed = await stays();
        // An app's dialog may stay on purpose (a check that failed keeps it open): said, not refused.
        if (stayed && !dialogButton(target.node)) throw new Error(`"${selector}" is a button of the system alert, and the alert stayed after two presses: it takes no tap there`);
        const what = dialogButton(target.node) ? "the dialog's button" : "the system alert's button";
        note = [note, stayed ? `${what} was pressed twice and the dialog stayed: the app keeps it open` : `${what} did not take the first tap: pressed again`].filter(Boolean).join('; ');
      }
    }
    // What the press did, as the check that follows it in a recorded flow and in the step the answer shows.
    if ((this.#recording || this.#step) && this.last) {
      const outcome = outcomeStep(snap, this.last);
      if (outcome) {
        this.#recording?.push(outcome);
        if (this.#step) this.#step += `\n${outcome}`;
      }
    }
    // A tap at a point says what it landed on, or that nothing there takes a tap (a point taken from a downscaled
    // screenshot lands short of where it was meant to).
    if (target.index === undefined) note = [note, await this.#pointNote(snap, at.x, at.y)].filter(Boolean).join('; ');
    // A system offer declined while the press settled (the sign-in it answered brought it up).
    const declined = this.declined.splice(0);
    if (declined.length) note = [note, ...declined].filter(Boolean).join('; ');
    // A field pressed: a `type` right after waits for it to hold the keyboard focus.
    if (kind === 'tap' && target.node && target.index !== undefined && (target.node.f ?? '').includes('e')) this.#field = {selector: selectorFor(snap, target.index), node: target.node};
    return {action: kind, target: target.ref ?? `${target.x},${target.y}`, ...settled, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  /**
   * A system alert's button, read again until it is where it was on two looks running (or for ALERT_STILL_MS at
   * most): the screen and the target to tap. A button gone meanwhile leaves them as they were.
   */
  async #alertStill(selector: string, snap: Snapshot, target: Target): Promise<{snap: Snapshot; target: Target}> {
    const end = Date.now() + ALERT_STILL_MS;
    for (let still = 0; still < 2 && Date.now() < end; ) {
      await new Promise(r => setTimeout(r, ALERT_LOOK_MS));
      const next = await this.snapshot();
      let found: Target | undefined;
      try {
        found = resolveTarget(next, selector, QUIET);
      } catch {
        found = undefined;
      }
      if (!found?.node || !(inSystemAlert(next, found.node) || dialogButton(found.node))) break;
      still = found.node.b.join() === target.node?.b.join() ? still + 1 : 0;
      snap = next;
      target = found;
    }
    return {snap, target};
  }

  /**
   * The target read again until it stands still (`standsStill`: three separate reads running over a quarter second
   * agree on its frame), or for STEADY_MS at most: the screen and the target to aim at. A control still animating in
   * (a banner on a spring, a toast sliding down) is read from a snapshot taken mid-way and has moved by the time the
   * gesture lands. The reads just before count, so a target the last action's settle or a wait already saw standing
   * still costs nothing more. `moving` when it never stood still: the gesture goes where it was last seen. A target
   * gone meanwhile leaves the screen and the target as they were.
   */
  async #steady(selector: string, snap: Snapshot, target: Target): Promise<{snap: Snapshot; target: Target; moving: boolean}> {
    if (target.index === undefined || !target.node) return {snap, target, moving: false};
    // A ref names a node of one snapshot: found again in the next by a selector that does not change between reads.
    const steady = /^@e\d+$/.test(selector.trim()) ? selectorFor(snap, target.index) : selector;
    const find = (s: Snapshot) => {
      try {
        const t = resolveTarget(s, steady, QUIET);
        return t.node && t.index !== undefined ? t : undefined;
      } catch {
        return undefined;
      }
    };
    const looks = (): Look[] => this.#reads.map(r => ({sent: r.sent, answered: r.answered, b: find(r.snap)?.node?.b}));
    const seen = this.#seenStill;
    if (seen && Date.now() - seen.at >= STEADY_SPAN_MS && this.#reads.at(-1)?.snap === snap && sameScreen(snap, seen.snap)) return {snap, target, moving: false};
    const end = Date.now() + STEADY_MS;
    // The app's own word: nothing in it animating, no transition, so nothing moves. Moving a moment: the target is
    // found again in a tree read once it stopped. Still moving after that moment: something of the app animates
    // (a spinner, a shimmer, a looping banner), maybe not the target, which its own frame tells, read again below.
    const app = await this.#appQuiet(APP_STILL_MS, STEADY_SPAN_MS);
    if (app) {
      if (!app.busy) return {snap, target, moving: false};
      if (app.idle) {
        const next = await this.snapshot();
        const found = find(next);
        return found ? {snap: next, target: found, moving: false} : {snap, target, moving: false};
      }
    }
    for (;;) {
      if (this.#reads.at(-1)?.snap === snap && standsStill(looks(), Date.now())) return {snap, target, moving: false};
      if (Date.now() > end) return {snap, target, moving: true};
      // Past the runner's cache of its last tree, so the next read is a look of its own; spaced so the fewest reads
      // span the time a target must stand still.
      await new Promise(r => setTimeout(r, STEADY_LOOK_MS));
      const next = await this.snapshot();
      const found = find(next);
      if (!found) return {snap, target, moving: false};
      snap = next;
      target = found;
    }
  }

  async #pointNote(snap: Snapshot, x: number, y: number): Promise<string> {
    const size = await this.size().catch(() => undefined);
    const screen = size ? ` (the screen is ${size.width}×${size.height} in press coordinates; a screenshot's are smaller by its scale)` : '';
    if (size && (x >= size.width || y >= size.height)) return `${x},${y} is off the screen${screen}`;
    const hit = controlAt(snap, x, y);
    return 'none' in hit ? `no control at ${x},${y}: the tap hit no element${screen}` : `the tap at ${x},${y} hit ${hit.line}`;
  }

  fill(selector: string, text: string): Promise<ActResult> {
    return this.#inTurn(() => this.#fill(selector, text).catch(e => this.#hinted(e)));
  }

  async #fill(selector: string, text: string): Promise<ActResult> {
    const t0 = this.#begin();
    await this.#hooks.beforePointer?.();
    const t = await this.#target(selector);
    const steadied = await this.#steady(selector, t.snap, t.target);
    const {snap, moving} = steadied;
    // A field's wrapper (a form row with its label) holding one field stands for that field: the tap goes to the field
    // and the text waits for its focus, as it would aimed at the field itself.
    const target = fieldOf(snap, steadied.target);
    this.#front(snap);
    // Where the screen shows the field, as a press would tap it: a button drawn over its centre would take the tap.
    const at = target.index !== undefined ? tapPoint(snap, target.index, await this.#tapArea()) : target;
    await this.#call('tap', {x: at.x, y: at.y});
    if (!this.#runner.waitsForFocus) await this.#call('idle', {quiet: 150, timeout: 1000}, 6000);
    const editable = target.node && (target.node.f ?? '').includes('e');
    let note: string | undefined = moving ? `the field was still moving after ${STEADY_MS / 1000} s: tapped where it was last seen` : undefined;
    // Typed only into the field once it holds the keyboard focus, never into the one that held it before the tap.
    const steady = target.index !== undefined ? selectorFor(snap, target.index) : selector;
    const focus = editable ? await this.#focusOn(steady, target.node!, true) : undefined;
    if (focus?.retapped) note = [note, 'the field did not take the keyboard focus at first: tapped again'].filter(Boolean).join('; ');
    const args = {text, ...(focus ? {bounds: focus.node.b} : {})};
    let r = await this.#call<TextAnswer>('text', args);
    // The tap brought up a fullscreen keyboard, which hides the field's window: with the keyboard gone the field
    // keeps its focus and takes the text.
    let after = r.set ? undefined : await this.snapshot();
    // The field moved or grew as it took the focus, so nothing editable is at its old bounds: typed where it is now,
    // under the keyboard its tap brought up. Closing that keyboard would take the focus from a field that folds back.
    if (after && editable) {
      const moved = await this.#typeMoved(steady, snap, target.node!, focus!.node.b, text, after);
      if (moved.r) r = moved.r;
      after = r.set ? undefined : moved.snap;
    }
    if (after && editable && !after.windows.some(w => w.type === 'ime')) {
      // An editable field that took no focus and no keyboard up: the tap did not reach it (the system dropped the
      // touch). Tapped once more where the field is now, then typed into.
      let again: ReturnType<typeof resolveTarget> | undefined;
      try {
        again = resolveTarget(after, steady, QUIET);
      } catch {
        again = undefined;
      }
      if (again?.node && (again.node.f ?? '').includes('e')) {
        await this.#call('tap', {x: again.x, y: again.y});
        if (!this.#runner.waitsForFocus) await this.#call('idle', {quiet: 150, timeout: 1000}, 6000);
        const field = (await this.#focusOn(steady, again.node, false)).node;
        r = await this.#call<TextAnswer>('text', {text, bounds: field.b});
        if (r.set) note = [note, 'the field did not take the first tap: tapped again'].filter(Boolean).join('; ');
      }
    } else if (after?.windows.some(w => w.type === 'ime')) {
      // The layout may have moved with the keyboard: the field where it is now, or the one with input focus.
      const now = await this.#hideKeyboard(steady);
      let node: UiNode | undefined;
      try {
        node = resolveTarget(now, steady, QUIET).node;
      } catch {
        node = undefined;
      }
      r = await this.#call<TextAnswer>('text', {text, ...(node && (node.f ?? '').includes('e') ? {bounds: node.b} : {})});
    }
    if (!r.set) throw new Error(`could not set text on "${selector}" — it is not an editable field and no field took focus`);
    const chosen = target.index !== undefined ? selectorFor(snap, target.index) : `${target.x},${target.y}`;
    this.record(`fill ${chosen} ${quote(text)}`, chosen);
    let settled = await this.#settle(snap);
    // Under load the text can go to the keyboard's own window as it comes up (its focus, or the field's bounds from
    // before the keys moved it), and the field keeps the text it had: typed again, once the screen is quiet, into the
    // field where it is now. A password field shows no text to compare, and one whose text changed took the fill.
    const had = target.node?.t;
    const astray = (s?: Snapshot) => {
      let node: UiNode | undefined;
      try {
        node = s && resolveTarget(s, selector, QUIET).node;
      } catch {
        node = undefined;
      }
      const f = node?.f ?? '';
      return node && f.includes('e') && !f.includes('p') && node.t === had && !(node.t ?? '').includes(text) ? node : undefined;
    };
    // The field went away with the last key, or gave the focus up as it went in: the app moved on (an entered code
    // submits itself and the screen changes). Not typed again — that would submit twice — nor waited on for a keyboard.
    const movedOn = !!(r.gone || r.left);
    if (r.gone) note = [note, 'the field went away as the last key went in (the app moved on): taken as typed'].filter(Boolean).join('; ');
    if (r.left) note = [note, 'the field gave up the keyboard focus as the last key went in (the app submitted or moved on): what it holds was not checked'].filter(Boolean).join('; ');
    if (!movedOn && astray(this.last)) {
      await this.#call('idle', {quiet: 300, timeout: 3000}, 8000);
      const now = await this.snapshot();
      const field = astray(now);
      if (field) {
        r = await this.#call<TextAnswer>('text', {text, bounds: (await this.#focusOn(steady, field, false)).node.b});
        note = [note, "the text went to the keyboard's window, not the field: typed into the field again"].filter(Boolean).join('; ');
        settled = await this.#settle(snap);
      }
    }
    // The keyboard can go while the text is typed and come back a moment after (an iOS simulator): the fill ends
    // once it is back and still, so the next step does not read a screen with the keys on their way up.
    const ime = (s?: Snapshot) => !!s?.windows.some(w => w.type === 'ime');
    if (!movedOn && this.#keyboards && this.last && !ime(this.last)) {
      let now = this.last;
      const end = Date.now() + 1000;
      while (!ime(now) && Date.now() < end) {
        await new Promise(r => setTimeout(r, 150));
        now = await this.snapshot();
      }
      if (ime(now)) await this.#keyboardStill(now);
      settled = {...settled, diff: diffSnapshots(snap, this.last)};
    }
    // Without a keyboard yet, the next press still gives one a moment to come up.
    this.#typed = !ime(this.last);
    if (target.node && editable) this.#field = {selector: steady, node: target.node};
    // The field dropped keys typed in one go and the runner typed it all again key by key: said, as a controlled
    // input then renders about twice per key (a render budget over the fill counts them).
    if (r.retyped) note = [note, 'the field dropped keys typed in one go: cleared and typed again key by key'].filter(Boolean).join('; ');
    if (r.limit !== undefined) note = [note, `the field takes no more than ${r.limit} of the ${text.length} characters`].filter(Boolean).join('; ');
    // A secure field the keys did not fill (a layout without keys for some characters, the strong password sheet
    // over the keyboard) took the text as a paste, from its edit menu or with ⌘V.
    const via = r.pasteVia === 'menu' ? ' from the edit menu' : r.pasteVia === 'shortcut' ? ' with ⌘V' : '';
    if (r.pasted) note = [note, `the keyboard did not type it all: pasted${via}`].filter(Boolean).join('; ');
    return {action: 'fill', target: target.ref, ...settled, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  /**
   * Types into a field that is no longer at `tried`, the bounds the runner found nothing editable at: once at each
   * place it is seen at, as it may still be on its way there. Answers no text result when the field is not on the
   * screen (a fullscreen keyboard hides its window) or stands where it was tried, and the last screen read.
   */
  async #typeMoved(selector: string, before: Snapshot, field: UiNode, tried: UiNode['b'], text: string, snap: Snapshot): Promise<{r?: TextAnswer; snap: Snapshot}> {
    const end = Date.now() + MOVED_MS;
    for (;;) {
      const node = fieldNow(snap, selector, before, field);
      if (!node || node.b.every((v, i) => v === tried[i])) return {snap};
      // Moved, but neither focused nor under a keyboard: the tap did not reach it, and it is tapped again first.
      if (!(node.f ?? '').includes('F') && !snap.windows.some(w => w.type === 'ime')) return {snap};
      tried = node.b;
      const r = await this.#call<TextAnswer>('text', {text, bounds: node.b});
      if (r.set) return {r, snap};
      snap = await this.snapshot();
      if (Date.now() > end) return {snap};
    }
  }

  type(text: string): Promise<ActResult> {
    return this.#inTurn(() => this.#type(text).catch(e => this.#hinted(e, true)));
  }

  async #type(text: string): Promise<ActResult> {
    const field = this.#field;
    const t0 = this.#begin();
    const before = this.last;
    this.#front(before);
    // Right after a press or fill of a field: typed once that field holds the focus. Not tapped again, which would
    // move the cursor inside the text appended to.
    if (field) {
      await this.#focusOn(field.selector, field.node, false);
      this.#field = field;
    }
    const r = await this.#call<TextAnswer>('text', {text, append: true});
    if (!r.set) throw new Error('no focused text field to type into');
    this.record(`type ${quote(text)}`);
    this.#typed = true;
    const note = r.gone ? 'the field went away as the last key went in (the app moved on): taken as typed' : r.left ? 'the field gave up the keyboard focus as the last key went in (the app submitted or moved on): what it holds was not checked' : undefined;
    return {action: 'type', ...(await this.#settle(before)), ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  key(keys: string[]): Promise<ActResult> {
    return this.#inTurn(() => this.#key(keys));
  }

  async #key(keys: string[]): Promise<ActResult> {
    const t0 = this.#begin();
    const before = this.last ?? (await this.snapshot());
    this.#front(before);
    const notes: string[] = [];
    for (const k of keys) {
      const {code, meta} = keyOf(k, KEYS);
      await this.#call('key', meta ? {code, meta} : {code}).catch(async (e: Error) => {
        // No back key (iOS): back is what a person does there, the navigation bar's back button or a swipe in from
        // the left edge.
        if (code !== 4 || meta || !/no equivalent/.test(e.message)) throw e;
        notes.push(await this.#back());
      });
    }
    this.record(`key ${keys.join(' ')}`);
    const settled = await this.#settle(before);
    if (notes.length && !settled.diff.changed) notes.push('nothing changed: no screen to go back from');
    return {action: 'key', target: keys.join(' '), ...settled, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, notes.join('; ')))};
  }

  /**
   * Back where the device has no back key: the navigation bar's back button, or a swipe in from the left edge. A
   * button the app draws something over (a toast after a save, `overBar`) is not tapped while it is covered — the tap
   * would go to the toast and the screen stay: the cover is waited for to go, for BACK_COVER_MS at most, and a button
   * still covered then is gone around with the swipe.
   */
  async #back(): Promise<string> {
    let snap = await this.snapshot();
    const {width, height} = await this.size();
    let i = backButton(snap, {width, height});
    const t0 = Date.now();
    let cover: number | undefined;
    let waited = false;
    while (i !== undefined && (cover = overBar(snap, i, tapPoint(snap, i))) !== undefined && Date.now() - t0 < BACK_COVER_MS) {
      waited = true;
      await new Promise(r => setTimeout(r, BACK_LOOK_MS));
      snap = await this.snapshot();
      i = backButton(snap, {width, height});
    }
    const what = (s: Snapshot, j: number) => {
      const m = s.nodes[j]!;
      const name = m.t ?? m.d ?? m.id;
      return name ? `"${name.length > 40 ? `${name.slice(0, 40)}…` : name}"` : m.c;
    };
    let stayed: string | undefined;
    if (i !== undefined && cover === undefined) {
      const n = snap.nodes[i]!;
      const at = tapPoint(snap, i);
      await this.#call('tap', {x: at.x, y: at.y, ...aim(n, snap)});
      const after = waited ? ` once what covered it went (${((Date.now() - t0) / 1000).toFixed(1)} s)` : '';
      let inBar = false;
      for (let k = n.p, seen = 0; k >= 0 && seen < 64 && !inBar; k = snap.nodes[k]!.p, seen++) inBar = snap.nodes[k]!.c === 'NavigationBar';
      return `back: pressed the ${inBar || n.id === 'BackButton' ? "navigation bar's back button" : "back button of the screen's header"}${n.t ? ` "${n.t}"` : ''}${after}`;
    }
    if (i !== undefined && cover !== undefined) stayed = `the back button stayed under ${what(snap, cover)} for ${BACK_COVER_MS / 1000} s`;
    const outside = menuOutside(snap, width, height);
    if (outside) {
      await this.#call('tap', outside);
      return 'back: a context menu was open, tapped outside it';
    }
    await this.#call('swipe', {x1: 1, y1: Math.round(height / 2), x2: Math.round(width * 0.75), y2: Math.round(height / 2), duration: 300}, 10_300);
    return stayed ? `back: ${stayed}: swiped in from the left edge` : 'back: no back button, swiped in from the left edge';
  }

  /**
   * A mouse, for tablets, desktops and headsets: `right` clicks the secondary button on a target (context menus),
   * `hover` moves the pointer over it (tooltips, hover states), `wheel` turns the wheel `steps` notches up or down
   * over a target or the middle of the app's scroller.
   */
  mouse(action: 'right' | 'hover' | 'wheel', selector?: string, opts: {direction?: 'up' | 'down'; steps?: number} = {}): Promise<ActResult> {
    return this.#inTurn(() => this.#mouse(action, selector, opts));
  }

  async #mouse(action: 'right' | 'hover' | 'wheel', selector?: string, opts: {direction?: 'up' | 'down'; steps?: number} = {}): Promise<ActResult> {
    const t0 = this.#begin();
    await this.#hooks.beforePointer?.();
    const before = this.last ?? (await this.snapshot());
    this.#front(before);
    let x: number;
    let y: number;
    let label: string;
    let note: string | undefined;
    if (selector) {
      const r = await this.#target(selector);
      const {snap, target, moving} = await this.#steady(selector, r.snap, r.target);
      if (moving) note = `the target was still moving after ${STEADY_MS / 1000} s: aimed where it was last seen`;
      x = target.x;
      y = target.y;
      label = target.index !== undefined ? selectorFor(snap, target.index) : `${x},${y}`;
    } else {
      if (action !== 'wheel') throw new Error(`mouse ${action} needs a target`);
      const {width, height} = await this.size();
      const [ax, ay, ax2, ay2] = swipeArea(before, width, height);
      x = Math.round((ax + ax2) / 2);
      y = Math.round((ay + ay2) / 2);
      label = '';
    }
    if (action === 'wheel') {
      const steps = Math.max(1, Math.min(opts.steps ?? 3, 50));
      // One notch per event, as a wheel sends them; negative scrolls the content down.
      for (let i = 0; i < steps; i++) await this.#call('mouse', {action: 'wheel', x, y, amount: opts.direction === 'up' ? 1 : -1});
      this.record(`mouse wheel ${opts.direction ?? 'down'} ${steps}${label ? ` ${label}` : ''}`, label || undefined);
    } else {
      await this.#call('mouse', {action, x, y});
      this.record(`mouse ${action} ${label}`, label);
    }
    return {action: `mouse ${action}`, target: label || undefined, ...(await this.#settle(before)), ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  /**
   * A watch crown or rotating bezel turned `steps` detents; `down` moves the content as a swipe up would. The
   * events go to the focused view: a scroller that never takes focus does not move (the app's bug, not the tool's).
   */
  rotary(direction: 'up' | 'down', steps = 3): Promise<ActResult> {
    return this.#inTurn(() => this.#rotary(direction, steps));
  }

  async #rotary(direction: 'up' | 'down', steps = 3): Promise<ActResult> {
    const t0 = this.#begin();
    const before = this.last ?? (await this.snapshot());
    this.#front(before);
    // Scrolling views read a positive AXIS_SCROLL as "towards the top".
    await this.#call('rotary', {amount: direction === 'down' ? -1 : 1, steps: Math.max(1, Math.min(steps, 50))}, 15_000);
    this.record(`rotary ${direction} ${steps}`);
    const settled = await this.#settle(before);
    const note = settled.diff.changed ? undefined : 'nothing moved: crown events go to the focused view, and no scroller has focus (a Wear OS app calls requestFocus() on it)';
    return {action: 'rotary', target: `${direction} ${steps}`, ...settled, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  /**
   * Clicks a node of the system UI by its id, through accessibility rather than a tap: on XR each panel and its
   * caption have coordinates of their own, so a tap at a caption's bounds would land in the app. False when no
   * such node is on screen.
   */
  /** Clicks a system control by its id, or the first of several (a toggle has one id per state): the id clicked. */
  async clickSystem(id: string | string[]): Promise<string | undefined> {
    const ids = Array.isArray(id) ? id : [id];
    const tree = await this.#call<{windows: UiWindow[]; nodes: UiNode[]}>('tree', {all: true}, 30_000);
    const n = ids.map(i => tree.nodes.find(x => x.id === i && tree.windows[x.w]?.pkg !== undefined)).find(Boolean);
    if (!n) return undefined;
    const r = await this.#call<{done: boolean}>('node-action', {window: n.w, bounds: n.b, action: 16}, 15_000);
    this.last = undefined;
    await new Promise(res => setTimeout(res, 800));
    return r.done ? n.id : undefined;
  }

  /**
   * A touchpad that navigates rather than points (the temple of AI glasses): `forward`/`back`/`up`/`down`
   * swipes move the focus as D-pad keys would, `tap` presses the focused control.
   */
  touchpad(gesture: 'forward' | 'back' | 'up' | 'down' | 'tap'): Promise<ActResult> {
    return this.#inTurn(() => this.#touchpad(gesture));
  }

  async #touchpad(gesture: 'forward' | 'back' | 'up' | 'down' | 'tap'): Promise<ActResult> {
    const t0 = this.#begin();
    const before = this.last ?? (await this.snapshot());
    this.#front(before);
    await this.#call('touchnav', {gesture});
    this.record(`touchpad ${gesture}`);
    return {action: 'touchpad', target: gesture, ...(await this.#settle(before)), ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0))};
  }

  /** The screen changed shape (folded, rotated, resized): the next action measures it again. */
  screenChanged() {
    this.#size = undefined;
    this.last = undefined;
    this.#reads = [];
  }

  swipe(spec: string, durationMs = 300, opts: {hold?: number; shot?: string; within?: string; on?: string} = {}): Promise<ActResult> {
    return this.#inTurn(() => this.#swipe(spec, durationMs, opts));
  }

  async #swipe(spec: string, durationMs = 300, opts: {hold?: number; shot?: string; within?: string; on?: string} = {}): Promise<ActResult> {
    const t0 = this.#begin();
    const before = opts.within || opts.on ? await this.snapshot() : (this.last ?? (await this.snapshot()));
    this.#front(before);
    const {width, height} = await this.size();
    const [ax, ay, ax2, ay2] = this.#area(before, width, height, opts.on ?? opts.within, !!opts.on);
    const w = ax2 - ax;
    const h = ay2 - ay;
    const dirs: Record<string, [number, number, number, number]> = {
      up: [ax + w / 2, ay + h * 0.8, ax + w / 2, ay + h * 0.2],
      down: [ax + w / 2, ay + h * 0.2, ax + w / 2, ay + h * 0.8],
      left: [ax + w * 0.85, ay + h / 2, ax + w * 0.15, ay + h / 2],
      right: [ax + w * 0.15, ay + h / 2, ax + w * 0.85, ay + h / 2],
    };
    const coords = dirs[spec] ?? (spec.split(/[\s,]+/).map(Number) as [number, number, number, number]);
    if (coords.length !== 4 || coords.some(n => !Number.isFinite(n))) throw new Error('swipe up|down|left|right or "x1,y1,x2,y2"');
    const [x1, y1, x2, y2] = coords.map(Math.round) as [number, number, number, number];
    const hold = Math.max(0, Math.round(opts.hold ?? 0));
    let shot: string | undefined;
    if (hold > 0) shot = await this.#heldSwipe(x1, y1, x2, y2, durationMs, hold, opts.shot);
    else await this.#call('swipe', {x1, y1, x2, y2, duration: durationMs}, durationMs + 10_000);
    this.record(`swipe ${spec}${opts.within ? ` in ${opts.within}` : ''}${opts.on ? ` on ${opts.on}` : ''}${durationMs !== 300 || hold ? ` ${durationMs}` : ''}${hold ? ` hold=${hold}` : ''}`);
    const note = hold && !shot && opts.shot ? 'no image of the held finger: the screen could not be taken while the runner held it' : undefined;
    let settled = await this.#settle(before);
    // A list flung by the swipe glides on past the quiet the runner reports: the answer is the screen where it
    // stops, and a press next waits for that too.
    if (settled.diff.changed && this.last) {
      const t = Date.now();
      const still = await this.#untilStill(this.last);
      if (!sameScreen(still, this.last)) settled = {...settled, diff: diffSnapshots(before, still)};
      this.#phase('glide', t);
    }
    this.#scrolledAt = Date.now();
    return {action: 'swipe', target: spec, ...settled, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(shot ? {shot} : {}), ...(await this.#end(t0, note))};
  }

  /**
   * A swipe that stops at its end with the finger still down for `hold` ms, and the screen as it is then (a
   * scrubber's preview under the finger, a drag's drop target), taken halfway through the hold. A runner that keeps
   * a finger between calls does it as `touch` down, move and up; one that cannot (XCUITest) holds by itself while
   * the image is taken outside it.
   */
  async #heldSwipe(x1: number, y1: number, x2: number, y2: number, durationMs: number, hold: number, file?: string): Promise<string | undefined> {
    if (this.#runner.holdsSwipes) {
      const r = await this.#call<{shot?: string}>('swipe', {x1, y1, x2, y2, duration: durationMs, hold, shot: file}, durationMs + hold + 20_000);
      return r.shot;
    }
    await this.#call('touch', {phase: 'down', x: x1, y: y1});
    try {
      // Through points on the way, so a control that follows the finger (a slider) sees a drag, not a jump.
      const steps = Math.max(1, Math.round(durationMs / 50));
      for (let i = 1; i <= steps; i++) {
        await this.#call('touch', {phase: 'move', x: Math.round(x1 + ((x2 - x1) * i) / steps), y: Math.round(y1 + ((y2 - y1) * i) / steps)});
        await new Promise(r => setTimeout(r, durationMs / steps));
      }
      await new Promise(r => setTimeout(r, hold / 2));
      const shot = file ? (await this.screenshot(file)).file : undefined;
      await new Promise(r => setTimeout(r, hold / 2));
      return shot;
    } finally {
      await this.#call('touch', {phase: 'up', x: x2, y: y2}).catch(() => undefined);
    }
  }

  /**
   * A finger held between calls: `down` on a target, `move` to another, `up`. Each answers with what changed,
   * so a state that exists only while the finger is down (a scrubber's time label) can be seen.
   */
  touch(phase: 'down' | 'move' | 'up', selector?: string): Promise<ActResult> {
    return this.#inTurn(() => this.#touch(phase, selector));
  }

  async #touch(phase: 'down' | 'move' | 'up', selector?: string): Promise<ActResult> {
    const t0 = this.#begin();
    let x = 0;
    let y = 0;
    let target: string | undefined;
    let note: string | undefined;
    const before = this.last ?? (await this.snapshot());
    this.#front(before);
    if (phase !== 'up') {
      if (!selector) throw new Error(`touch ${phase} needs a target`);
      const r = await this.#target(selector);
      // Where a finger goes down first: a target still moving is waited for, as a press waits for it.
      const at = phase === 'down' ? await this.#steady(selector, r.snap, r.target) : {...r, moving: false};
      if (at.moving) note = `the target was still moving after ${STEADY_MS / 1000} s: touched where it was last seen`;
      x = at.target.x;
      y = at.target.y;
      target = at.target.ref ?? `${x},${y}`;
    }
    await this.#call('touch', {phase, x, y});
    this.record(`touch ${phase}${selector ? ` ${selector}` : ''}`);
    const settled = await this.#settle(before, 150, 800, 300);
    return {action: `touch ${phase}`, target, ...settled, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  /**
   * A target not on screen, looked for in the screen's main list (`swipeArea`): down until it is in sight or the list
   * stops moving, then back up. Only on a screen with a list in the app's window; at most SCROLL_FIND swipes each
   * way. Fails naming how far it looked, with the closest controls of the screen it ends on.
   */
  async #scrollToFind(selector: string, start: Snapshot, side?: 'up' | 'down'): Promise<{snap: Snapshot; target?: Target; how?: string; error?: string}> {
    const miss = (snap: Snapshot, looked: string) => `nothing matches "${selector}" — ${looked}${missHint(snap, selector).replace(/^ — /, '; ')}`;
    if (!start.nodes.some(n => (n.f ?? '').includes('s') && start.windows[n.w]?.type === 'app')) return {snap: start, error: miss(start, 'and no list on the screen to scroll to it')};
    const area = await this.#tapArea();
    let snap = start;
    let swipes = 0;
    // Down first, unless a screen read before shows the target above what is on screen now.
    const first = side ?? 'down';
    for (const dir of first === 'up' ? (['up', 'down'] as const) : (['down', 'up'] as const)) {
      let moved = 0;
      for (let i = 0; i < SCROLL_FIND && !inSight(snap, selector, area); i++) {
        const prev = snap.lines.join('\n');
        // The list may still glide from the swipe before: the next one takes it up, as a finger would.
        await this.#call('swipe', {...(await this.#dirCoords(dir === 'down' ? 'up' : 'down', snap)), gliding: true}, 12_000);
        swipes++;
        snap = await this.#glide(selector, area);
        if (snap.lines.join('\n') === prev) break;
        moved++;
      }
      if (matches(snap, selector)) {
        // A flung list still glides: the tap waits for it to stand still (see scrollUntil).
        snap = await this.#untilStill(snap);
        try {
          return {snap, target: resolveTarget(snap, selector, QUIET), how: `scrolled the list ${dir} ${moved === 1 ? 'once' : `${moved} times`} to bring the target into view`};
        } catch {
          // gone past while it glided: looked for the other way
        }
      }
    }
    return {snap, error: miss(snap, `not on the screen, and ${swipes} swipes down its list to the end and back up did not bring it`)};
  }

  /**
   * Where a directional swipe runs: inside the scroller a selector names (the nearest one around its target, or the
   * target itself), cut to the screen and above the keyboard; the screen's main scroller without one.
   */
  #area(snap: Snapshot, width: number, height: number, within?: string, itself = false): Bounds {
    if (!within) return swipeArea(snap, width, height);
    const t = resolveTarget(snap, within);
    if (t.index === undefined) throw new Error(`"${within}" is a point: name a list or an element in it`);
    let k = t.index;
    for (let guard = 0; !itself && k >= 0 && !(snap.nodes[k]!.f ?? '').includes('s') && guard < 200; guard++) k = snap.nodes[k]!.p;
    const b = snap.nodes[k >= 0 ? k : t.index]!.b;
    const imeTop = keyboardTop(snap, height) ?? height;
    const area: Bounds = [Math.max(0, b[0]), Math.max(0, b[1]), Math.min(width, b[2]), Math.min(height, imeTop, b[3])];
    if (area[2] - area[0] < 10 || area[3] - area[1] < 10) throw new Error(`"${within}" has no room in sight to swipe in`);
    return area;
  }

  /**
   * Scrolls the content in `direction` (down shows what is below, as a mouse wheel turned down does: the finger goes
   * up) until `selector` is in sight or the content stops moving.
   */
  async scrollUntil(direction: string, selector: string, max = 25, within?: string): Promise<ActResult> {
    const swipeDir = {down: 'up', up: 'down', left: 'right', right: 'left'}[direction];
    if (!swipeDir) throw new Error(`scroll up|down|left|right until <selector>, not "${direction}"`);
    return this.#inTurn(() => this.#seek(swipeDir, direction, selector, max, within));
  }

  /**
   * Swipes the finger in `direction`, as `swipe` does (up moves the content up and shows what is below), until
   * `selector` is in sight or the content stops moving: `swipe up until X` is `scroll down until X`.
   */
  async swipeUntil(direction: string, selector: string, max = 25, within?: string): Promise<ActResult> {
    const scrollDir = {up: 'down', down: 'up', left: 'right', right: 'left'}[direction];
    if (!scrollDir) throw new Error(`swipe up|down|left|right until <selector>, not "${direction}"`);
    return this.#inTurn(() => this.#seek(direction, scrollDir, selector, max, within));
  }

  async #seek(swipeDir: string, direction: string, selector: string, max: number, within?: string): Promise<ActResult> {
    // An action of its own: its step, trace and phases, never the ones the last press left.
    const t0 = this.#begin();
    const start = this.last;
    let snap = await this.snapshot();
    this.#front(snap);
    // On until the target can take a tap: one whose top edge peeks above the home indicator or out from under a
    // tab bar is on the screen, but a press of its centre would land off it or on the bar.
    const area = await this.#tapArea();
    const {width, height} = await this.size();
    let alike = 0;
    for (let i = 0; i < max && !inSight(snap, selector, area); i++) {
      const prev = snap.lines.join('\n');
      await this.#call('swipe', {...(await this.#dirCoords(swipeDir, snap, within)), gliding: true}, 12_000);
      snap = await this.#glide(selector, area);
      if (snap.lines.join('\n') !== prev) alike = 0;
      // One text taller than the list (a long message, a field typed full) looks the same after every swipe inside it.
      else if (++alike >= ALIKE_SWIPES || !textFills(snap, this.#area(snap, width, height, within))) break;
    }
    if (!matches(snap, selector)) throw new Error(`scrolled ${direction} (the finger swiping ${swipeDir}) but "${selector}" never appeared`);
    // Quiet for 200 ms is not still: a flung list shows the target while it still glides. Followed until two looks
    // have every node where it was, so a press next lands on the target and not on a moving list (which spends the
    // tap on stopping the scroll: Android fires the press-in, never the press).
    snap = await this.#untilStill(snap);
    this.#scrolledAt = Date.now();
    if (!matches(snap, selector)) throw new Error(`scrolled ${direction} (the finger swiping ${swipeDir}) but "${selector}" went past and off the screen`);
    this.record(`scroll ${direction}${within ? ` in ${within}` : ''} until ${selector}`);
    // The end of the content with the target still partly out of sight (the last row under a floating tab bar): a
    // press scrolls it out or says why it cannot.
    const note = inSight(snap, selector, area) ? undefined : `"${selector}" is only partly in sight: the content stopped moving`;
    return {action: 'scroll', target: selector, diff: diffSnapshots(start, snap), idle: true, ms: Date.now() - t0, trace: this.#trace, phases: this.phases, ...(await this.#end(t0, note))};
  }

  async #dirCoords(dir: string, snap?: Snapshot, within?: string) {
    const {width, height} = await this.size();
    const [ax, ay, ax2, ay2] = snap ? this.#area(snap, width, height, within) : swipeArea(snap, width, height);
    const w = ax2 - ax;
    const h = ay2 - ay;
    // Shorter than a page: content that moved stays recognisable between snapshots.
    const c: Record<string, number[]> = {
      up: [ax + w / 2, ay + h * 0.75, ax + w / 2, ay + h * 0.3],
      down: [ax + w / 2, ay + h * 0.3, ax + w / 2, ay + h * 0.75],
      left: [ax + w * 0.8, ay + h / 2, ax + w * 0.3, ay + h / 2],
      right: [ax + w * 0.3, ay + h / 2, ax + w * 0.8, ay + h / 2],
    };
    const [x1, y1, x2, y2] = (c[dir] ?? c.up!).map(Math.round);
    // Unhurried: a short, fast drag starts no scroll on some screens (a 4K desktop display), while this one moves
    // the content everywhere.
    return {x1, y1, x2, y2, duration: 450};
  }

  /** A system dialog over everything ("System UI isn't responding", "… keeps stopping"), if there is one. */
  systemDialog(snap: Snapshot = this.last!): string | undefined {
    return snap?.windows.find(w => /isn.t responding|keeps stopping|has stopped/i.test(w.title))?.title;
  }

  /** Dismisses a system dialog: waits on a frozen app, closes a crashed one. */
  async dismissSystemDialog(): Promise<string | undefined> {
    const snap = await this.snapshot({system: true});
    const title = this.systemDialog(snap);
    if (!title) return undefined;
    // Wait keeps a frozen process alive; Close app only when there is nothing to wait for.
    const button = ['wait', 'close app', 'ok'].map(label => snap.nodes.find(n => (n.t ?? '').toLowerCase() === label)).find(Boolean);
    if (!button) return `"${title}" has no Wait / Close app button`;
    const x = Math.round((button.b[0] + button.b[2]) / 2);
    const y = Math.round((button.b[1] + button.b[3]) / 2);
    await this.#call('tap', {x, y});
    return `dismissed "${title}" with ${button.t}`;
  }

  /** Waits until `selector` matches (or stops matching with `gone`). */
  async wait(selector: string, opts: {gone?: boolean; timeoutMs?: number} = {}): Promise<{ms: number; snapshot: Snapshot}> {
    // The first read may start the runner (an XCUITest runner takes a minute and more on a busy machine) and see
    // the runner's own app still in front: the wait's seconds start once the screen has been read, so an optional
    // step does not spend them all on the start and give up after a single look.
    let snap = await this.snapshot();
    const t0 = Date.now();
    const deadline = t0 + (opts.timeoutMs ?? 10_000);
    let waitedOut = 0;
    while (matches(snap, selector) === !!opts.gone) {
      // A loaded machine makes the system UI miss its deadline ("System UI isn't responding"); Wait is what a
      // person would press, and the dialog would otherwise hide the screen until the wait times out.
      if (waitedOut < 3 && /isn.t responding/i.test(this.systemDialog(snap) ?? '')) {
        waitedOut++;
        await this.dismissSystemDialog().catch(() => undefined);
      }
      if (Date.now() > deadline) {
        const dialog = this.systemDialog(snap);
        const permission = permissionPrompt(snap) ?? shellAlert(snap);
        const why = dialog
          ? ` — a system dialog is on top: "${dialog}" (doctor fix=true dismisses it)`
          : permission
            ? ` — a permission request is on top: "${permission}" (press its Allow or Deny, or grant it before: settings grant=<permission>)`
            : opts.gone ? '' : missHint(snap, selector);
        throw new WaitTimeout(`timed out after ${Math.round((opts.timeoutMs ?? 10_000) / 1000)}s waiting for ${opts.gone ? `"${selector}" to go` : `"${selector}"`}${why}`);
      }
      await new Promise(r => setTimeout(r, 300));
      snap = await this.snapshot();
    }
    this.record(`wait ${opts.gone ? 'gone ' : ''}${selector}`);
    return {ms: Date.now() - t0, snapshot: snap};
  }

  /**
   * Is the region of a node (or the screen) moving, and is it black? Frames are compared on the device.
   * playing: something moves and it is not black; paused: nothing moves.
   */
  async media(selector?: string, opts: {count?: number; intervalMs?: number} = {}): Promise<MediaResult> {
    let bounds: [number, number, number, number] | undefined;
    let target: string | undefined;
    if (selector) {
      const {target: t} = await this.#target(selector);
      if (!t.node) throw new Error('media needs a node, not a point');
      bounds = t.node.b;
      target = t.ref;
    }
    const r = await this.#call<{luma: number[]; diff: number[]; cols?: number; rows?: number; grids?: number[][]}>('frames', {bounds, count: opts.count ?? 4, interval: opts.intervalMs ?? 400}, 30_000);
    // By tiles when the runner sends its grids (`motion.ts`); a runner from before them sends only the mean.
    const m = r.grids && r.cols && r.rows ? framesMotion(r.grids, r.cols, r.rows) : {mean: Math.max(0, ...r.diff), peak: 0};
    const motion = Math.max(m.mean, m.peak);
    const luma = r.luma.reduce((a, b) => a + b, 0) / Math.max(1, r.luma.length);
    const black = luma < 8;
    const moving = isMoving(m);
    return {target, moving, black, playing: moving && !black, motion: Math.round(motion * 10) / 10, luma: Math.round(luma)};
  }

  /**
   * Walks the screen with the D-pad from the current focus: from every node it reaches it tries the four
   * directions and steps back. Reports focusable nodes never reached, nodes focus cannot leave, and moves that
   * do not reverse (right goes to B, left from B does not come back). Bounded by `maxPresses`.
   */
  async focusMap(maxPresses = 150): Promise<FocusMap> {
    const t0 = Date.now();
    const text = (n: UiNode) => n.t ?? n.d;
    const label = (n?: UiNode) => (n ? (n.id ? `#${n.id}${text(n) ? ` ${JSON.stringify(text(n))}` : ''}` : n.t ? JSON.stringify(n.t) : n.d ? `(${n.d})` : `@[${n.b.join(',')}]`) : 'nothing');
    // Ids are stable while a rail scrolls; bounds are not.
    // Ids and texts are stable while a list or rail scrolls under the focus; bounds are not. The text also tells
    // apart cells that share one id (a grid of `AppCell`s). Bounds only for a node with neither.
    const keyOf = (n?: UiNode) => (n ? (n.id ? `#${n.id}|${text(n) ?? ''}` : text(n) ? `"${text(n)}"` : `@${n.b.join(',')}`) : 'none');
    const opposite: Record<string, string> = {up: 'down', down: 'up', left: 'right', right: 'left'};
    const codes: Record<string, number> = {up: 19, down: 20, left: 21, right: 22};
    let presses = 0;
    const current = async () => (await this.#call<{input?: UiNode}>('focus')).input;
    const press = async (dir: string) => {
      presses++;
      await this.#call('key', {code: codes[dir]});
      await this.#call('idle', {quiet: 120, timeout: 700}, 5000);
      return current();
    };
    const seen = new Map<string, UiNode>();
    const edges = new Map<string, Map<string, string>>();
    const asymmetric: string[] = [];
    const start = await current();
    if (!start) throw new Error('nothing has input focus — press a D-pad key first, or this screen has no focusable nodes');
    seen.set(keyOf(start), start);
    const visit = async (node: UiNode): Promise<void> => {
      const k = keyOf(node);
      const out = new Map<string, string>();
      edges.set(k, out);
      for (const dir of ['right', 'down', 'left', 'up']) {
        if (presses >= maxPresses) return;
        const next = await press(dir);
        const nk = keyOf(next);
        out.set(dir, nk);
        if (nk === k || !next) continue;
        const isNew = !seen.has(nk);
        seen.set(nk, next);
        if (isNew) await visit(next);
        if (presses >= maxPresses) return;
        // Step back to where this direction started.
        const back = await press(opposite[dir]!);
        if (keyOf(back) !== k) {
          asymmetric.push(`${label(node)} —${dir}→ ${label(next)}, but ${opposite[dir]} from there → ${label(back)}`);
          return;
        }
      }
    };
    await visit(start);
    const snap = await this.snapshot();
    const focusable = snap.nodes.filter(n => (n.f ?? '').includes('f') && !(n.f ?? '').includes('d'));
    const unreached = focusable.filter(n => !seen.has(keyOf(n)));
    const traps = [...edges.entries()].filter(([k, out]) => out.size === 4 && [...out.values()].every(v => v === k)).map(([k]) => label(seen.get(k)));
    return {start: label(start), reached: seen.size, focusable: focusable.length, unreached: unreached.map(label), traps, asymmetric, presses, complete: presses < maxPresses, ms: Date.now() - t0};
  }

  /**
   * Compares the screen with a stored baseline (`dir/name.json` plus a JPEG to look at), or stores it when there
   * is none or `update` is set. Masked targets (a video, a clock) are blanked on both sides. With `target` only that
   * node is compared, as a grid of its own: wherever it is on the screen, and with the rest of the screen free to
   * change (a list that scrolled, a clock).
   */
  async visual(name: string, dir: string, opts: {update?: boolean; masks?: string[]; target?: string} = {}): Promise<VisualResult> {
    const snap = await this.snapshot();
    const masks = (opts.masks ?? []).map(m => {
      const t = resolveTarget(snap, m);
      if (!t.node) throw new Error(`mask "${m}" must be a node`);
      return t.node.b;
    });
    let node: UiNode | undefined;
    if (opts.target) {
      const t = resolveTarget(snap, opts.target);
      if (!t.node) throw new Error(`"${opts.target}" must be a node, not a point`);
      node = t.node;
    }
    const fp = node ? await this.#nodeFingerprint(node.b) : await this.#call<Fingerprint>('fingerprint', {cols: 54, masks}, 20_000);
    // Masks over the node are taken into its own coordinates.
    const own = node ? masks.map(m => [m[0] - node.b[0], m[1] - node.b[1], m[2] - node.b[0], m[3] - node.b[1]] as Region) : masks;
    const step = `visual ${name}${opts.target ? ` of ${opts.target}` : ''}${(opts.masks ?? []).map(m => ` mask ${m}`).join('')}`;
    const target = node ? opts.target : undefined;
    const base = path.join(dir, `${name}.json`);
    fs.mkdirSync(dir, {recursive: true});
    if (opts.update || !fs.existsSync(base)) {
      fs.writeFileSync(base, JSON.stringify({cols: fp.cols, rows: fp.rows, width: fp.width, height: fp.height, grid: fp.grid, masks: own, ...(target ? {target} : {})}));
      await this.screenshot(path.join(dir, `${name}.jpg`), 0.5, 75);
      this.record(step);
      return {name, status: 'saved', target, baseline: base};
    }
    const stored = JSON.parse(fs.readFileSync(base, 'utf8')) as Fingerprint & {masks?: Region[]; target?: string};
    if (!!stored.target !== !!target) throw new Error(stored.target ? `baseline ${name} is of ${stored.target} alone: name the node (of <selector>), or update the baseline` : `baseline ${name} is of the whole screen: compare it without a node, or update the baseline`);
    const diff = compareFingerprints(stored, fp, [...own, ...(stored.masks ?? [])]);
    this.record(step);
    const resized = node ? visualResize(stored, fp) : undefined;
    // A node's regions are given on the screen, where it is now.
    const regions = node ? diff.regions.map(r => [r[0] + node.b[0], r[1] + node.b[1], r[2] + node.b[0], r[3] + node.b[1]] as Region) : diff.regions;
    if (diff.same && !resized) return {name, status: 'match', target, score: diff.score, changedShare: diff.changedShare, baseline: base};
    const current = path.join(dir, `${name}.current.jpg`);
    await this.screenshot(current, 0.5, 75);
    return {name, status: 'changed', target, score: diff.score, changedShare: diff.changedShare, regions, ...(resized ? {resized} : {}), baseline: base, current};
  }

  /** A node's own brightness grid, 32 cells across, from one frame of the region (`frames`). */
  async #nodeFingerprint(b: Bounds): Promise<Fingerprint> {
    const r = await this.#call<{cols?: number; rows?: number; grids?: number[][]}>('frames', {bounds: b, count: 1, interval: 0, size: 32}, 20_000);
    if (!r.grids?.[0] || !r.cols || !r.rows) throw new Error('this runner cannot read a region of the screen: update pitbox on the device');
    return {cols: r.cols, rows: r.rows, width: b[2] - b[0], height: b[3] - b[1], grid: r.grids[0]};
  }

  async focus(): Promise<{input?: UiNode; accessibility?: UiNode}> {
    return this.#call('focus');
  }

  /**
   * A downscaled JPEG of the screen. The answer names the screen's size in the coordinates `press x,y` takes and
   * the factor from image to those coordinates: they differ (the scale, and points against pixels on Apple
   * devices). With no scale given, a small screen (a watch) is not downscaled: its image would be a thumbnail.
   */
  async screenshot(file: string, scale?: number, quality = 70, opts: {marks?: boolean} = {}): Promise<{file: string; width: number; height: number; kb: number; screen?: {width: number; height: number}; toScreen?: number; marks?: number}> {
    const size = await this.size().catch(() => undefined);
    const s = scale ?? (size && watchScreen(size) ? 1 : 0.4);
    // With marks, each ref of the snapshot is framed and labelled on the image by the runner (set-of-marks).
    const marks = opts.marks ? marksFor(await this.snapshot(), size?.width ?? Infinity, size?.height ?? Infinity) : undefined;
    const r = await this.#call<{jpeg: string; width: number; height: number; marked?: number}>('screenshot', {scale: s, quality, ...(marks ? {marks} : {})}, 20_000);
    if (marks && r.marked === undefined) throw new Error('this runner draws no refs on a screenshot: update pitbox on the device');
    const buf = Buffer.from(r.jpeg, 'base64');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, buf);
    const toScreen = size && r.width ? Math.round((size.width / r.width) * 1000) / 1000 : undefined;
    return {file, width: r.width, height: r.height, kb: Math.round(buf.length / 1024), ...(size && {screen: size, toScreen}), ...(marks ? {marks: r.marked} : {})};
  }

  async stop() {
    this.#crashes.stop();
    await this.#hooks.close?.();
    await this.#runner.stop();
  }

  /** At a daemon's stop that keeps its devices: a runner that can outlive the daemon is left for the next one. */
  async detach() {
    this.#crashes.stop();
    await this.#hooks.close?.();
    await (this.#runner.detach ? this.#runner.detach() : this.#runner.stop());
  }
}
