// The probe pitbox loads into an app it launches on an iOS simulator (runners/apple/Probe): the app itself says
// whether it is still moving — animations that end, a view controller transition, a main thread slow to answer.
// Built with clang on first use and cached per source hash and Xcode, like the Swift helpers. An app without it (a
// tvOS, watchOS or visionOS one, an app launched outside pitbox, a library that did not load) settles as before, by
// comparing trees.

import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {pitboxHome} from '../../lease/lease.ts';
import {run} from '../../util/proc.ts';
import {AppleError} from './error.ts';
import {swiftHelper} from './tools.ts';

/** The library for iOS simulators, both Mac architectures. */
export const probeLibrary = swiftHelper({
  dir: 'Probe',
  main: 'probe.m',
  name: 'probe-ios.dylib',
  compile: async (src, out) => {
    const sdk = (await run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], {timeoutMs: 30_000})).stdout.trim();
    const r = await run(
      'xcrun',
      ['--sdk', 'iphonesimulator', 'clang', '-dynamiclib', '-fobjc-arc', '-O2', '-arch', 'arm64', '-arch', 'x86_64', '-isysroot', sdk, '-mios-simulator-version-min=15.0', '-framework', 'UIKit', '-framework', 'QuartzCore', path.join(src, 'probe.m'), '-o', out],
      {timeoutMs: 300_000},
    );
    if (r.code !== 0) throw new AppleError(`probe build failed: ${r.stderr.trim().split('\n').filter(l => /error:/.test(l)).slice(0, 2).join(' ') || r.stderr.trim().split('\n').pop()}`);
  },
});

/** A socket path holds at most 103 bytes: under pitbox's home when it fits, else under the system's temp folder. */
export const probeSocket = (udid: string, bundle: string): string => {
  const name = `${udid.slice(0, 8)}-${crypto.createHash('sha1').update(bundle).digest('hex').slice(0, 8)}.sock`;
  const home = path.join(pitboxHome(), 'probe', name);
  return Buffer.byteLength(home) <= 103 ? home : path.join(os.tmpdir(), `pitbox-probe-${name}`);
};

export type ProbeState = {app: string; active: boolean; anims: number; transitions: number; lag: number} | {main: 'busy'};

/** One answer from the probe at `socket`, or undefined when nothing listens there (no probe, the app gone). */
export const askProbe = (socket: string, timeoutMs = 1500): Promise<ProbeState | undefined> =>
  new Promise(resolve => {
    let buf = '';
    const c = net.createConnection({path: socket});
    const done = (v: ProbeState | undefined) => {
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done(undefined), timeoutMs);
    c.on('connect', () => c.write('q'));
    c.on('data', d => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        done(JSON.parse(buf.slice(0, nl)) as ProbeState);
      } catch {
        done(undefined);
      }
    });
    c.on('error', () => done(undefined));
  });

/** The main thread this slow to take a question is doing work for the screen (building it, laying it out). */
const BUSY_LAG_MS = 30;
/** Between two questions while the app is watched. */
const ASK_MS = 15;

export type AppQuiet = {idle: boolean; busy: boolean};

/**
 * Waits until the app has been still for `quietMs`: no animation that ends, no transition, a main thread that
 * answers at once. `busy`: it moved at some point (an action that was still to show, when it did not). Undefined
 * when the probe cannot tell — none listens, or the app is not the one in front (a system alert over it).
 */
export const untilAppQuiet = async (socket: string, quietMs: number, timeoutMs: number, ask = askProbe): Promise<AppQuiet | undefined> => {
  const end = Date.now() + timeoutMs;
  let since = Date.now();
  let busy = false;
  for (;;) {
    const s = await ask(socket);
    if (!s) return undefined;
    const still = 'app' in s && s.anims === 0 && s.transitions === 0 && s.lag < BUSY_LAG_MS;
    if ('app' in s && !s.active) return undefined;
    if (!still) {
      busy = true;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return {idle: true, busy};
    if (Date.now() > end) return {idle: false, busy};
    await new Promise(r => setTimeout(r, ASK_MS));
  }
};
