// pitbox against real apps on real emulators, through its CLI.
//
// examples/android, a native app (plus a watch app and a watch face for watches): for every kind of device that has an AVD on this machine (phone, foldable,
// tablet, desktop, tv, xr, glasses, wear, automotive) one AVD is booted, the app installed and the kind's flows run.
// examples/react-native: on a phone, through pitbox's dev server — the connect link, bytecode, the in-app channel
// (freshness, the network log) and a JS error mapped back to its source line.
// A device that was already running is left running; what the run booted it shuts down.
//
//   yarn e2e                                   both examples, every kind with an AVD
//   PITBOX_E2E_EXAMPLES=react-native yarn e2e
//   PITBOX_E2E_KINDS=phone,tv yarn e2e
//   PITBOX_E2E_AVD_TV=My_TV yarn e2e           a given AVD for a kind
//   PITBOX_E2E_DEVICE=<serial> yarn e2e        a phone on USB instead of a phone AVD (the other kinds are skipped)

import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {rnChecks, rnEmbedChecks} from './e2e-rn.mjs';
import {featureChecks} from './e2e-features.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'dist', 'bin.js');
const nativeDir = path.join(root, 'examples', 'android');
const rnDir = path.join(root, 'examples', 'react-native');
const nativeApk = path.join(nativeDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const rnApk = path.join(rnDir, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');

/** What each kind runs in the native example; `fails` flows must fail, with the app's crash in the verdict. */
const PLAN = {
  phone: {flows: ['smoke', 'rotate', 'errors', 'webview'], fails: ['crash'], features: true},
  foldable: {flows: ['smoke', 'fold', 'mouse', 'window'], fails: []},
  tablet: {flows: ['smoke', 'rotate', 'mouse', 'window'], fails: []},
  desktop: {flows: ['smoke', 'mouse', 'window'], fails: []},
  xr: {flows: ['smoke', 'mouse', 'xr', 'xr-poses', 'xr-panel', 'xr-world'], fails: []},
  tv: {flows: ['tv'], fails: [], focusMap: true},
  wear: {flows: ['wear', 'watch'], fails: [], apks: ['wear', 'wearface']},
  glasses: {flows: ['smoke', 'glasses'], fails: []},
  automotive: {flows: ['smoke', 'car'], fails: []},
};

const pitboxIn = cwd => (args, opts = {}) => {
  const r = spawnSync(process.execPath, [bin, ...args], {cwd, encoding: 'utf8', timeout: opts.timeout ?? 600_000});
  return {code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim(), stdout: r.stdout ?? ''};
};

const mustIn = cwd => (args, opts) => {
  const r = pitboxIn(cwd)(args, opts);
  if (r.code !== 0) throw new Error(`pitbox ${args.join(' ')} failed:\n${r.out}`);
  return r.out;
};

/** A command's --json answer: stdout alone, as a notice on stderr (a restarted daemon, a warning) is no JSON. */
const jsonIn = cwd => (args, opts) => {
  const r = pitboxIn(cwd)([...args, '--json'], opts);
  if (r.code !== 0) throw new Error(`pitbox ${args.join(' ')} failed:\n${r.out}`);
  return JSON.parse(r.stdout);
};

const step = msg => process.stdout.write(`\n▸ ${msg}\n`);
const head = (out, n = 6) => console.log(out.split('\n').slice(0, n).join('\n'));

/** Runs a project script: through cmd.exe on Windows, where gradlew and yarn are batch files. */
const exec = (file, args, cwd) =>
  process.platform === 'win32' ? execFileSync('cmd.exe', ['/d', '/c', file, ...args], {cwd, stdio: 'inherit'}) : execFileSync(file, args, {cwd, stdio: 'inherit'});

const gradlew = dir => path.join(dir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');

/**
 * A booted device of `kind`, as its serial: a running one this session holds, the AVD named in the environment, or
 * the first AVD of the kind that can start apps (one with a screen lock cannot after a boot). A device another
 * session holds is never used: booting its AVD gives this run a copy, and the flows name the copy by serial, since
 * the AVD's name would also match the other session's emulator.
 */
const deviceOf = (kind, pitbox, json) => {
  const phone = process.env.PITBOX_E2E_DEVICE;
  if (phone) {
    if (kind !== 'phone') return {skip: 'a phone on USB runs only the phone plan'};
    step(`${kind}: ${phone} (a device on USB)`);
    const listed = json(['devices']).devices.find(d => d.serial === phone);
    if (!listed || listed.state !== 'device') throw new Error(`${phone} is not online: ${listed?.state ?? 'not listed'} (unlock it and allow USB debugging)`);
    return {avd: phone, name: listed.model ?? phone, booted: false};
  }
  const {devices, avds} = json(['devices']);
  const named = process.env[`PITBOX_E2E_AVD_${kind.toUpperCase()}`];
  const running = devices.find(d => d.state === 'device' && /^yours\b/.test(d.holder ?? '') && (named ? d.avd === named : d.kind === kind));
  const candidates = running ? [running.avd] : named ? [named] : avds.filter(a => a.kind === kind).map(a => a.name);
  if (!candidates.length) return {skip: 'no AVD of this kind'};
  for (const name of candidates) {
    step(`${kind}: ${name}`);
    let serial = running?.serial;
    let avd = name;
    let booted = false;
    if (!running) {
      const b = json(['boot', name], {timeout: 900_000});
      ({serial, avd} = b);
      // One this session held already (booted by hand in this project) is not shut down after its kind, as a running
      // one is not; the daemon's stop at the end takes down what it booted.
      booted = !b.already;
      console.log(`${avd} ${b.already ? 'already running' : 'booted'} as ${serial}${b.instead ? ` (${b.instead})` : ''}`);
    }
    if (pitbox(['doctor']).out.includes(`${avd}: locked after boot`)) {
      console.log(`${avd} has a screen lock: apps cannot start after a boot — next`);
      if (booted) pitbox(['shutdown', '--device', serial], {timeout: 120_000});
      continue;
    }
    return {avd: serial, name: avd, booted};
  }
  return {skip: 'every AVD of this kind has a screen lock'};
};

const results = [];

const runKind = async (label, kind, pitbox, json, body) => {
  let dev;
  const checks = [];
  try {
    dev = deviceOf(kind, pitbox, json);
    if (dev.skip) return results.push({kind: label, status: 'skip', note: dev.skip});
    await body(dev.avd, checks);
  } catch (e) {
    checks.push({name: 'setup', ok: false, note: e.message.split('\n').slice(0, 4).join(' ')});
  } finally {
    if (dev?.booted) pitbox(['shutdown', '--device', dev.avd], {timeout: 120_000});
  }
  results.push({kind: label, avd: dev?.name, status: checks.length && checks.every(c => c.ok) ? 'pass' : 'fail', checks});
};

const examples = process.env.PITBOX_E2E_EXAMPLES?.split(',').map(s => s.trim()) ?? ['android', 'react-native'];

// ---- native ---------------------------------------------------------------------------------------------------

if (examples.includes('android')) {
  const pitbox = pitboxIn(nativeDir);
  const must = mustIn(nativeDir);
  step('android example: build, stand');
  // The relay module takes the connect library as the AAR its standalone build makes.
  exec(gradlew(path.join(root, 'runners', 'android')), ['-p', path.join(root, 'android', 'standalone'), ':connect:assembleDebug', '-q'], root);
  exec(gradlew(nativeDir), ['assembleDebug', '-q'], nativeDir);
  // A daemon left from an older build would answer with the older code.
  must(['daemon', 'restart']);
  console.log(must(['up']));
  const wanted = process.env.PITBOX_E2E_KINDS?.split(',').map(s => s.trim()) ?? Object.keys(PLAN);
  for (const kind of wanted) {
    const plan = PLAN[kind];
    if (!plan) {
      results.push({kind, status: 'skip', note: `no plan for "${kind}"`});
      continue;
    }
    await runKind(kind, kind, pitbox, jsonIn(nativeDir), async (avd, checks) => {
      console.log(must(['install', nativeApk, '--device', avd, '--replace']));
      // Watches also get the watch app (tile, complication, ambient) and the watch face that shows it.
      for (const m of plan.apks ?? []) console.log(must(['install', path.join(nativeDir, m, 'build', 'outputs', 'apk', 'debug', `${m}-debug.apk`), '--device', avd, '--replace']));
      for (const flow of plan.flows) {
        const r = pitbox(['run', flow, '--device', avd]);
        head(r.out);
        checks.push({name: flow, ok: r.code === 0 && r.out.startsWith('✓')});
      }
      for (const flow of plan.fails) {
        const r = pitbox(['run', flow, '--device', avd]);
        head(r.out);
        checks.push({name: `${flow} (fails with the crash)`, ok: r.out.startsWith('✗') && /app crashed: java\.lang\.IllegalStateException: example crash/.test(r.out)});
      }
      if (plan.features) checks.push(...(await featureChecks({pitbox, device: avd, dir: nativeDir, platform: 'android', bin})));
      if (plan.focusMap) {
        const r = pitbox(['focusmap', '--device', avd]);
        head(r.out);
        checks.push({name: 'focus map', ok: r.code === 0 && !/trap/i.test(r.out.split('\n')[0] ?? '')});
      }
    });
  }
  // The stand goes too: one left running would answer the next run as an external service, without its logs.
  pitbox(['down']);
  pitbox(['daemon', 'stop']);
}

// ---- react native -----------------------------------------------------------------------------------------------

if (examples.includes('react-native') && (!process.env.PITBOX_E2E_KINDS || process.env.PITBOX_E2E_KINDS.includes('phone'))) {
  const pitbox = pitboxIn(rnDir);
  const must = mustIn(rnDir);
  step('react-native example: install, build, stand and dev server');
  if (!fs.existsSync(path.join(rnDir, 'node_modules', 'react-native'))) exec(process.platform === 'win32' ? 'yarn.cmd' : 'yarn', ['install'], rnDir);
  const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  exec(gradlew(path.join(rnDir, 'android')), ['assembleDebug', '-q', `-PreactNativeArchitectures=${abi}`], path.join(rnDir, 'android'));
  must(['daemon', 'restart']);
  console.log(must(['up'], {timeout: 900_000}));
  await runKind('react-native', 'phone', pitbox, jsonIn(rnDir), async (avd, checks) => {
    console.log(must(['install', rnApk, '--device', avd, '--replace']));
    checks.push(...rnChecks({rn: pitbox, device: avd, rnDir, platform: 'android'}));
    checks.push(...rnEmbedChecks({rn: pitbox, device: avd, apk: rnApk, install: apk => console.log(must(['install', apk, '--device', avd, '--replace']))}));
  });
  pitbox(['down']);
  pitbox(['daemon', 'stop']);
}

step('summary');
for (const r of results) {
  const detail = r.checks ? r.checks.map(c => `${c.ok ? '✓' : '✗'} ${c.name}${c.note ? ` — ${c.note}` : ''}`).join(', ') : r.note;
  console.log(`${r.status === 'pass' ? '✓' : r.status === 'skip' ? '·' : '✗'} ${r.kind.padEnd(12)} ${r.avd ?? ''}  ${detail}`);
}
if (results.some(r => r.status === 'fail')) process.exitCode = 1;
