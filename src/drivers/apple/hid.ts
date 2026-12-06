// The helper that sends a Mac keyboard's keys and a finger's taps to a simulator (runners/apple/Hid), as Xcode's
// device window sends them. A small Swift tool for the Mac, built with swiftc on first use and cached per source hash
// and Xcode under ~/Library/Caches/pitbox. XCUITest's `typeKey` does not reach the GameController framework, where a
// visionOS app reads keys for its 3D content (an immersive space has no focused view); XCUITest's tap takes about
// 200 ms to synthesize, the helper's 25 ms.

import {spawn, type ChildProcess} from 'node:child_process';
import path from 'node:path';
import {run} from '../../util/proc.ts';
import {AppleError} from './error.ts';
import {swiftc, swiftHelper} from './tools.ts';

/** The helper's path, built if this source and Xcode have none yet. */
export const hidTool = swiftHelper({
  dir: 'Hid',
  main: 'hid.swift',
  name: 'hid',
  compile: (src, out) => swiftc(['-sdk', 'macosx', 'swiftc', '-O', path.join(src, 'hid.swift'), '-o', out], 'hid helper'),
});

/** USB HID keyboard usages (page 7) for Android key codes, which is how pitbox names keys on every platform. */
const USAGES: Record<number, number> = {
  66: 0x28, // enter
  111: 0x29, // escape
  67: 0x2a, // del (backspace)
  61: 0x2b, // tab
  62: 0x2c, // space
  92: 0x4b, // page up
  93: 0x4e, // page down
  122: 0x4a, // home (of a line)
  123: 0x4d, // end
  112: 0x4c, // forward delete
  22: 0x4f, // right
  21: 0x50, // left
  20: 0x51, // down
  19: 0x52, // up
};

/** Android meta flags as the modifier keys' usages: control, shift, option, command. */
const MODIFIERS: [number, number][] = [
  [0x3000, 0xe0],
  [0x41, 0xe1],
  [0x12, 0xe2],
  [0x30000, 0xe3],
];

/**
 * A key as a chord of HID usages for the helper (`e3+09` is ⌘F), or undefined when the keyboard has no such key
 * (home, back: the device's own buttons).
 */
export const hidChord = (code: number, meta = 0): string | undefined => {
  const usage = code >= 29 && code <= 54 ? 0x04 + code - 29 : code >= 8 && code <= 16 ? 0x1e + code - 8 : code === 7 ? 0x27 : USAGES[code];
  if (usage === undefined) return undefined;
  const mods = MODIFIERS.filter(([flag]) => (meta & flag) === flag).map(([, u]) => u);
  return [...mods, usage].map(u => u.toString(16).padStart(2, '0')).join('+');
};

export const hid = async (udid: string, args: string[]): Promise<void> => {
  const developer = (await run('xcode-select', ['-p'], {timeoutMs: 10_000})).stdout.trim();
  const r = await run(await hidTool(), [udid, ...args], {timeoutMs: 30_000, env: {...process.env, ...(developer ? {DEVELOPER_DIR: developer} : {})}});
  if (r.code !== 0) throw new AppleError(`hardware input failed: ${r.stderr.trim().split('\n').pop()}`);
};

/** A helper kept running for a simulator, taking commands on stdin, so a tap pays for no process or client start. */
type Served = {child: ChildProcess; waiting: ((line: string) => void)[]};
const served = new Map<string, Served>();

const serve = async (udid: string): Promise<Served> => {
  const have = served.get(udid);
  if (have && have.child.exitCode === null) return have;
  const developer = (await run('xcode-select', ['-p'], {timeoutMs: 10_000})).stdout.trim();
  const child = spawn(await hidTool(), [udid, 'serve'], {stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, ...(developer ? {DEVELOPER_DIR: developer} : {})}});
  const s: Served = {child, waiting: []};
  let buf = '';
  let err = '';
  child.stdout!.on('data', d => {
    buf += d.toString('utf8');
    for (let k = buf.indexOf('\n'); k >= 0; k = buf.indexOf('\n')) {
      const line = buf.slice(0, k);
      buf = buf.slice(k + 1);
      s.waiting.shift()?.(line);
    }
  });
  child.stderr!.on('data', d => (err = (err + d.toString('utf8')).slice(-500)));
  const end = () => {
    if (served.get(udid) === s) served.delete(udid);
    for (const w of s.waiting.splice(0)) w(`error ${err.trim().split('\n').pop() || 'the hid helper ended'}`);
  };
  child.on('exit', end);
  child.on('error', end);
  // The daemon does not wait for it: it ends with the daemon's pipe.
  child.unref();
  served.set(udid, s);
  return s;
};

/** One command for the served helper; its answer (`ok`, or `error <why>`). */
const ask = async (udid: string, command: string, timeoutMs = 5000): Promise<string> => {
  const s = await serve(udid);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      s.child.kill();
      resolve(`error the hid helper did not answer in ${timeoutMs} ms`);
    }, timeoutMs);
    s.waiting.push(line => {
      clearTimeout(timer);
      resolve(line);
    });
    s.child.stdin!.write(`${command}\n`);
  });
};

/** Taps a point of the simulator's upright screen (points); the reason when it could not. */
export const hidTap = async (udid: string, x: number, y: number): Promise<string | undefined> => {
  const r = await ask(udid, `tap ${Math.round(x)} ${Math.round(y)}`).catch((e: Error) => `error ${e.message}`);
  return r === 'ok' ? undefined : r.replace(/^error /, '');
};

/** Ends the helper served for a simulator (it shut down). */
export const stopHid = (udid: string) => {
  served.get(udid)?.child.kill();
  served.delete(udid);
};
