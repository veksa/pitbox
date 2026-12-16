// Flows: a line-per-step script the daemon executes on its own, so an agent spends one call — and one verdict —
// instead of a turn per tap.
//
//   # comment
//   open                         launch the app (open! relaunches); `open <url|package>`
//   goto item id=42           a route from the config (deep link template)
//   as viewer                    the config's sign-in flow with {user}
//   press id=start | longpress … | doubletap …
//   fill id=email "a@example.test"
//   type " more text"
//   key back | key down down center
//   swipe up [ms] | swipe 540,1800,540,600 [ms]    (the finger's direction: swipe up shows what is below)
//   swipe up until text="Popular items"          (= scroll down until …: the MCP tool's swipe with until)
//   touch down id=seek | touch move 900,1500 | touch up    (a finger held across steps)
//   scroll down until text="Popular items" | scroll right in id=carousel until text="Lamp" | swipe left in id=carousel
//   wait text="Home" [seconds] | wait gone id=spinner [seconds] | wait 5s (a plain pause)
//   expect text="Welcome" | expect gone id=error | expect focus id=play
//   expect playing id=player | expect paused id=player   (frames compared on the device; black is not playing)
//   perf [trace]                 start measuring (frames, JS thread, React commits, heap; trace: the platform's trace)
//   expect perf janky<5 js<300 renders:Row<=40   stop measuring and check the numbers against budgets
//   tool sql query="select 1" contains "1"
//   state signed-in              restore a named stand state (device snapshot + backend)
//   widget add "Clock" app="MyApp" size=4x2 | widget remove "Clock"   (home-screen widgets)
//   mic speech.wav [noise=pink snr=10] [bg] | mic tone 440 2s | mic wait | mic stop   (an emulator's microphone, or a simulator's through the Mac's loopback input, once the app records)
//   capture start [screen|audio] [fps=30] [touches] | capture stop | expect sound min=1s | expect silence | expect said "hi"
//   camera image card.png | library add photo.jpg | library clear | net offline | net fail /feed status=503 | net clear | push tap "Anna" | call incoming | call end | audio volume music max
//   location 52.52,13.405 | location route 52.52,13.405 52.51,13.39 speed=15 | location clear
//   device Pixel_8               the following steps run on another device (several devices in one flow)
//   visual home mask id=player   compare with a stored baseline (stored on the first run); `of <sel>` one node
//
// A step's tokens are words: a token a step does not know (`--mask`, `--timeout=5`) fails validation, never skipped.
//   sleep 500 | sleep 500ms | sleep 2s     (a bare number is milliseconds, and under 100 is refused)
//   screenshot [name] [full]     JPEG for a look, or full-resolution PNG (store screenshots)
//   run sign-in user=viewer      another flow file
//
//   copy text~=/Order #(\d+)/ as order   a value from the screen (a regex group, or the whole text) for later `${order}`
//   tool sql query="…" as count          a tool's output, trimmed, for later `${count}`
//
//   ios: key back | android: press? text=Later      a step for one platform only (android, ios, web, mac)
//   retry 3 run checkout                         a step again on failure, up to 3 times in all
//
// `${name}` in any step is replaced by a run parameter, or by a value a `copy` or `tool … as` step set before it.

import {parseBudget} from './budget.ts';

export type Step = {line: number; cmd: string; args: string[]; text: string; /** Runs only on this platform (`android:`, `ios:`, `web:`, `mac:` before the step). */ only?: Platform};

export type Platform = 'android' | 'ios' | 'web' | 'mac';
const PLATFORM_PREFIX = /^(android|ios|apple|web|mac):$/;

/** Splits a step into tokens; quotes keep spaces together and stay on the token (`text="A b"`). */
export const tokenize = (s: string): string[] => {
  const out: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === quote) {
        quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new Error(`unclosed ${quote} in: ${s}`);
  if (has || cur) out.push(cur);
  return out;
};

export const unquote = (s: string): string => {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return JSON.parse(s) as string;
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  return s;
};

/** `k=v` tokens into params, the value unquoted. */
export const kvArgs = (tokens: string[]): Record<string, string> =>
  Object.fromEntries(
    tokens.map(t => {
      const i = t.indexOf('=');
      if (i <= 0) throw new Error(`expected key=value, got ${t}`);
      return [t.slice(0, i), unquote(t.slice(i + 1))];
    }),
  );

/**
 * `${name}` in a step's token replaced by its value; names in `later` are left for the run to fill (values a step
 * sets). Per token, after the step is split: a value with spaces stays in its token (`fill id=name ${name}` with
 * "John Doe" fills "John Doe"), and in a quoted token it is escaped, so its quotes and backslashes do not end it.
 */
export const substitute = (token: string, params: Record<string, string>, later?: ReadonlySet<string>): string =>
  token.replace(/\$\{(\w+)\}/g, (whole, k: string) => {
    const v = params[k];
    if (v !== undefined) return token.startsWith('"') ? JSON.stringify(v).slice(1, -1) : v;
    if (later?.has(k)) return whole;
    throw new Error(`missing flow parameter \${${k}}`);
  });

/** The name a `copy … as <name>` or `tool … as <name>` step sets, if it is one: also under a platform or a retry. */
export const setsValue = (raw: string): string | undefined => /^(?:\w+:\s+)?(?:retry\s+\d+\s+)?(?:copy|tool)\s.*\sas\s+(\w+)\s*$/.exec(raw.trim())?.[1];

/**
 * A step's tokens with the values set so far: a quoted token takes the value escaped, so a value with quotes or
 * backslashes stays one token.
 */
export const fillValues = (args: string[], values: Record<string, string>): string[] =>
  args.map(t =>
    t.replace(/\$\{(\w+)\}/g, (whole, k: string) => {
      const v = values[k];
      if (v === undefined) throw new Error(`\${${k}} is not set yet: a copy or tool … as ${k} step before this one sets it`);
      return t.startsWith('"') ? JSON.stringify(v).slice(1, -1) : v;
    }),
  );

/**
 * A route's deep link with its `{param}`s filled in (URL-encoded); a missing parameter is an error. Parameters the
 * template does not name go in the link's query, in the order given, after the template's own query (`?` or `&`)
 * and before its `#fragment`. An empty value of such a parameter is left out, so a flow can pass an optional one
 * (`handle=${handle}`) unset; a `{param}` the template names takes an empty value as it is.
 */
export const fillRoute = (route: string, template: string, params: Record<string, string>): string => {
  const named = new Set<string>();
  const filled = template.replace(/\{(\w+)\}/g, (_, k: string) => {
    if (params[k] === undefined) throw new Error(`route ${route} needs ${k}`);
    named.add(k);
    return encodeURIComponent(params[k]!);
  });
  const extra = Object.entries(params)
    .filter(([k, v]) => !named.has(k) && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  if (!extra.length) return filled;
  const hash = filled.indexOf('#');
  const [base, fragment] = hash < 0 ? [filled, ''] : [filled.slice(0, hash), filled.slice(hash)];
  const joint = !base.includes('?') ? '?' : base.endsWith('?') || base.endsWith('&') ? '' : '&';
  return `${base}${joint}${extra.join('&')}${fragment}`;
};

/**
 * Whether a link opens the app itself: its scheme is the app's (`app.scheme`) or one of its routes'. pitbox's own
 * connect link is not one — it is the pointer, not a screen.
 */
export const isAppLink = (target: string, app: {scheme?: string} | undefined, routes: Record<string, string> | undefined): boolean => {
  const at = target.indexOf('://');
  if (at <= 0) return false;
  const scheme = target.slice(0, at).toLowerCase();
  if (scheme.startsWith('pitbox.')) return false;
  const own = [app?.scheme, ...Object.values(routes ?? {}).map(r => (r.includes('://') ? r.slice(0, r.indexOf('://')) : undefined))];
  return own.some(s => !!s && s.toLowerCase() === scheme);
};

export const parseFlow = (source: string, params: Record<string, string> = {}): Step[] => {
  const lines = source
    .split(/\r?\n/)
    .map((raw, i) => ({raw: raw.trim(), line: i + 1}))
    .filter(({raw}) => raw && !raw.startsWith('#'));
  // A value a step sets is filled in when the run gets to a step that uses it, never before the step that sets it.
  const set = new Set<string>();
  return lines.map(({raw, line}) => {
    try {
      let [cmd = '', ...args] = tokenize(raw).map(t => substitute(t, params, set));
      const prefix = PLATFORM_PREFIX.exec(cmd)?.[1];
      if (prefix) [cmd = '', ...args] = args;
      const name = setsValue(raw);
      if (name && params[name] === undefined) set.add(name);
      return {line, cmd, args, text: raw, ...(prefix ? {only: (prefix === 'apple' ? 'ios' : prefix) as Platform} : {})};
    } catch (e) {
      throw new Error(`line ${line}: ${(e as Error).message}`);
    }
  });
};

const DIRECTIONS = ['up', 'down', 'left', 'right'];
const SWIPE_USAGE = 'swipe up|down|left|right [in <selector> | on <selector>] [ms] · swipe <direction> [in <selector>] until <selector> · swipe x1,y1,x2,y2 [ms] [hold=<ms>]';

/** A `swipe` step's parts. The direction is the finger's: `swipe up` moves the content up and shows what is below. */
export type SwipeStep = {spec: string; ms: number; hold: number; within?: string; on?: string; until?: string};

/** A `longpress` step's target, and how long the finger stays down when it says so (`hold=<ms>` last). */
export const parseLongpress = (args: string[]): {selector: string; hold?: number} => {
  const held = /^hold=(\d+)$/.exec(args[args.length - 1] ?? '')?.[1];
  const selector = (held ? args.slice(0, -1) : args).join(' ');
  if (!selector) throw new Error('longpress needs a selector: longpress <selector> [hold=<ms>]');
  return {selector, ...(held ? {hold: Number(held)} : {})};
};

/**
 * Reads a `swipe` step; anything it does not know fails, so a step written for another tool (`swipe down until …`
 * with no direction, `swipe up fast`) is refused before the run instead of swiping once and passing.
 */
export const parseSwipe = (args: string[]): SwipeStep => {
  const [spec = '', ...rest] = args;
  const isDir = DIRECTIONS.includes(spec);
  if (!isDir && !/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/.test(spec)) throw new Error(`${SWIPE_USAGE}; not "${spec}"`);
  const u = rest.indexOf('until');
  if (u >= 0) {
    const until = rest.slice(u + 1).join(' ');
    const head = rest.slice(0, u);
    if (!isDir) throw new Error(`swipe … until takes a direction, not points: ${SWIPE_USAGE}`);
    if (!until) throw new Error(`swipe ${spec} until needs a selector: ${SWIPE_USAGE}`);
    if (head.length && (head[0] !== 'in' || head.length < 2)) throw new Error(`unexpected "${head.join(' ')}" before until: ${SWIPE_USAGE}`);
    return {spec, ms: 300, hold: 0, until, ...(head.length ? {within: head.slice(1).join(' ')} : {})};
  }
  const held = rest.filter(x => /^hold=\d+$/.test(x));
  if (held.length > 1) throw new Error(`one hold=<ms>, not ${held.length}`);
  let b = rest.filter(x => !held.includes(x));
  let ms = 300;
  if (b.length && /^\d+$/.test(b[b.length - 1]!)) {
    ms = Number(b[b.length - 1]);
    b = b.slice(0, -1);
  }
  if (b.length && (!isDir || !['in', 'on'].includes(b[0]!) || b.length < 2)) throw new Error(`unexpected "${b.join(' ')}": ${SWIPE_USAGE}`);
  return {spec, ms, hold: held.length ? Number(held[0]!.slice(5)) : 0, ...(b.length ? {[b[0] === 'on' ? 'on' : 'within']: b.slice(1).join(' ')} : {})};
};

const VISUAL_USAGE = 'visual <name> [of <selector>] [mask <selector>]…';

/** A `visual` step's parts: the baseline's name, the one node it compares (`of`) and the targets it blanks (`mask`). */
export type VisualStep = {name: string; of?: string; masks: string[]};

/**
 * Reads a `visual` step; any token it does not know fails, so a mask written as a CLI option (`--mask label="…"`)
 * is refused before the run instead of being dropped and leaving the masked region compared pixel by pixel.
 */
export const parseVisual = (args: string[]): VisualStep => {
  const [name = '', ...rest] = args;
  if (!name || name.startsWith('-') || name === 'mask' || name === 'of') throw new Error(`visual needs a baseline name first: ${VISUAL_USAGE}${name ? `; not "${name}"` : ''}`);
  const masks: string[] = [];
  let of: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t === 'mask' || t === 'of') {
      const sel = rest[i + 1];
      if (sel === undefined || sel === 'mask' || sel === 'of') throw new Error(`visual … ${t} needs a selector, like ${t} label="…": ${VISUAL_USAGE}`);
      if (t === 'of' && of !== undefined) throw new Error(`visual takes one of <selector>, not two: ${VISUAL_USAGE}`);
      if (t === 'mask') masks.push(sel);
      else of = sel;
      i++;
      continue;
    }
    // `--mask x`, `--mask=x`, `masks x`: the word it most likely meant, with the selector written after it.
    const word = t.replace(/^-+/, '').replace(/=.*$/s, '');
    const meant = word.startsWith('mask') ? 'mask' : word === 'of' ? 'of' : undefined;
    const sel = t.includes('=') && t.startsWith('-') ? t.slice(t.indexOf('=') + 1) : rest[i + 1];
    const hint = meant ? ` — did you mean \`${meant} ${sel && !/^-|^(mask|of)$/.test(sel) ? sel : 'label="…"'}\`?` : '';
    throw new Error(`visual: unknown "${t}"${hint} (${VISUAL_USAGE})`);
  }
  return {name, masks, ...(of !== undefined ? {of} : {})};
};

/** The tokens of a step that are free text (typed, filled, looked for), where `--…` is the text and not an option. */
const freeText = (s: Step): Set<number> => {
  const from = s.cmd === 'type' || s.cmd === 'retry' ? 0 : s.cmd === 'fill' ? s.args.length - 1 : s.cmd === 'tool' && s.args.includes('contains') ? s.args.indexOf('contains') + 1 : (s.cmd === 'expect' && s.args[0] === 'said') || (s.cmd === 'capture' && s.args[0] === 'check') ? 1 : s.args.length;
  return new Set(s.args.map((_, i) => i).filter(i => i >= from));
};

/**
 * A step's first token written as a CLI option (`--mask`, `--timeout=5`): flow steps take words, never `--options`,
 * and a step that skipped such a token would run without what it asked for.
 */
const optionToken = (s: Step): string | undefined => {
  const free = freeText(s);
  return s.args.find((t, i) => !free.has(i) && /^--[A-Za-z]/.test(t));
};

/**
 * A `sleep` step's milliseconds: `500` and `500ms` are milliseconds, `2s` and `1.5s` seconds. A bare number under
 * 100 is refused — `sleep 2` meant as seconds would pass at once — and so is anything that is not a duration.
 */
export const sleepMs = (arg: string | undefined): number => {
  const m = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(arg ?? '');
  if (!m) throw new Error(`sleep <ms> | <n>ms | <n>s, not "${arg ?? ''}"`);
  const n = Number(m[1]);
  if (!m[2] && n > 0 && n < 100) throw new Error(`sleep ${arg} is ${arg} milliseconds: write sleep ${arg}s for seconds, or sleep ${arg}ms if you mean it`);
  return m[2] === 's' ? n * 1000 : n;
};

export const STEP_COMMANDS = ['open', 'open!', 'goto', 'as', 'press', 'press?', 'longpress', 'doubletap', 'fill', 'type', 'key', 'touch', 'swipe', 'scroll', 'mouse', 'rotary', 'touchpad', 'posture', 'rotate', 'window', 'wear', 'xr', 'car', 'mic', 'camera', 'library', 'call', 'audio', 'location', 'settings', 'net', 'push', 'capture', 'widget', 'wait', 'expect', 'perf', 'tool', 'copy', 'retry', 'state', 'device', 'visual', 'sleep', 'screenshot', 'run'];

/** Static check before running: unknown commands and missing arguments fail with the line, not mid-run. */
export const validateFlow = (steps: Step[]): string[] => {
  const errors: string[] = [];
  for (const s of steps) {
    const need = (n: number) => s.args.length < n && errors.push(`line ${s.line}: ${s.cmd} needs ${n} argument${n > 1 ? 's' : ''}`);
    const option = s.cmd === 'visual' ? undefined : optionToken(s);
    if (option && STEP_COMMANDS.includes(s.cmd)) {
      const word = option.replace(/^-+/, '').replace(/=.*$/s, '');
      errors.push(`line ${s.line}: ${s.cmd}: unknown option "${option}" — flow steps take words, not --options (did you mean \`${word} …\`? see docs/flows.md)`);
      continue;
    }
    switch (s.cmd) {
      case 'open':
      case 'open!':
      case 'screenshot':
      case 'perf':
        break;
      case 'longpress':
        try {
          if (s.args.length) parseLongpress(s.args);
        } catch (e) {
          errors.push(`line ${s.line}: ${(e as Error).message}`);
        }
        break;
      case 'goto':
      case 'as':
      case 'press':
      case 'doubletap':
      case 'type':
      case 'key':
      case 'touch':
      case 'state':
      case 'device':
      case 'run':
      case 'tool':
      case 'rotary':
      case 'touchpad':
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
        need(1);
        break;
      case 'capture':
        if (!['start', 'stop', 'frames', 'check'].includes(s.args[0] ?? '')) errors.push(`line ${s.line}: capture start [screen|audio] [fps=…] [size=…] [touches] | capture stop | capture frames [every=…] | capture check <sound|silence|said …>`);
        break;
      case 'widget':
        if (!['add', 'remove', 'list'].includes(s.args[0] ?? '') || (s.args[0] !== 'list' && s.args.length < 2)) errors.push(`line ${s.line}: widget add|remove <name> [app=<label>] [size=…] or widget list [app]`);
        break;
      case 'settings': {
        // `settings key=value…`: what the settings tool takes, as the CLI writes it.
        if (!s.args.length || s.args.some(t => !/^\w+=./.test(t))) errors.push(`line ${s.line}: settings key=value…, like settings reduceMotion=true dark=true`);
        // The last of two would win in silence, and the first permission stay ungranted.
        const twice = s.args.map(t => t.split('=')[0]!).find((k, i, all) => all.indexOf(k) !== i);
        if (twice) errors.push(`line ${s.line}: settings takes one ${twice}= in a step: write another settings step for the second`);
        break;
      }
      case 'net':
        if (!['fail', 'mock', 'delay', 'freeze', 'offline', 'clear'].includes(s.args[0] ?? '')) errors.push(`line ${s.line}: net fail|mock|delay|freeze <match> [kind=http|ws] [status=503] [ms=3000] [body=…] | net offline | net clear`);
        break;
      case 'push':
        if (!['send', 'tap', 'clear', 'grant'].includes(s.args[0] ?? '')) errors.push(`line ${s.line}: push send title=… [body=…] [data=…] | push tap [title] [expect=app|away|any] | push clear | push grant`);
        break;
      case 'mouse':
        if (!['right', 'hover', 'wheel'].includes(s.args[0] ?? '') || (s.args[0] !== 'wheel' && s.args.length < 2)) errors.push(`line ${s.line}: mouse right|hover <selector> or mouse wheel up|down [steps] [selector]`);
        break;
      case 'press?':
        need(1);
        break;
      case 'visual':
        try {
          parseVisual(s.args);
        } catch (e) {
          errors.push(`line ${s.line}: ${(e as Error).message}`);
        }
        break;
      case 'swipe':
        try {
          parseSwipe(s.args);
        } catch (e) {
          errors.push(`line ${s.line}: ${(e as Error).message}`);
        }
        break;
      case 'sleep':
        try {
          if (s.args.length !== 1) errors.push(`line ${s.line}: sleep takes one duration: sleep 500, sleep 500ms or sleep 2s`);
          else sleepMs(s.args[0]);
        } catch (e) {
          errors.push(`line ${s.line}: ${(e as Error).message}`);
        }
        break;
      case 'retry': {
        // `retry <times> <step>`: the step again on failure, up to that many times in all.
        const times = Number(s.args[0]);
        if (!(Number.isInteger(times) && times >= 2 && times <= 10) || s.args.length < 2) errors.push(`line ${s.line}: retry <2-10> <step>`);
        else if (s.args[1] === 'retry') errors.push(`line ${s.line}: retry takes one step, not another retry`);
        else errors.push(...validateFlow([{...s, cmd: s.args[1]!, args: s.args.slice(2)}]));
        break;
      }
      case 'copy':
        if (s.args.length < 3 || s.args[s.args.length - 2] !== 'as' || !/^\w+$/.test(s.args[s.args.length - 1]!)) errors.push(`line ${s.line}: copy <selector> as <name>`);
        break;
      case 'fill':
        need(2);
        break;
      case 'scroll':
        if (s.args.length < 3 || !(s.args[1] === 'until' || (s.args[1] === 'in' && s.args.indexOf('until') > 2 && s.args.indexOf('until') < s.args.length - 1))) errors.push(`line ${s.line}: scroll <direction> [in <selector>] until <selector>`);
        break;
      case 'wait':
      case 'expect':
        need(1);
        // `gone` goes first; after a selector it is read as part of it (`wait id=sheet gone` waits for a node with
        // the id "sheet gone" to show) and the step times out however gone the target is.
        if (s.args[0] !== 'gone' && s.args.slice(1).includes('gone')) {
          const rest = s.args.filter(t => t !== 'gone');
          errors.push(`line ${s.line}: gone goes before the selector: ${s.cmd} gone ${rest.join(' ')} (a text that ends in "gone" is quoted: ${s.cmd} "… gone")`);
        }
        if (s.cmd === 'expect' && s.args[0] === 'perf') {
          if (s.args.length < 2) errors.push(`line ${s.line}: expect perf needs a budget, like janky<5 or js<300`);
          for (const t of s.args.slice(1)) {
            try {
              parseBudget(t);
            } catch (e) {
              errors.push(`line ${s.line}: ${(e as Error).message}`);
            }
          }
        }
        break;
      default:
        errors.push(`line ${s.line}: unknown step "${s.cmd}" (${STEP_COMMANDS.join(', ')})`);
    }
  }
  return errors;
};
