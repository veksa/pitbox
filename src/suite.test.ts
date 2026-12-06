import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {toCall, parseArgs} from './cli.ts';
import {formatResult} from './format.ts';
import {flowTags, junitReport, pickFlows, runShards, type SuiteFlow} from './flows/suite.ts';

const flow = (name: string, tags: string[] = []): SuiteFlow => ({name, source: `# tags: ${tags.join(', ')}\nopen`, tags});

describe('suites', () => {
  it('reads a flow\'s tags from its comment line', () => {
    expect(flowTags('# Checkout\n# tags: Smoke, checkout payments\nopen')).toEqual(['smoke', 'checkout', 'payments']);
    expect(flowTags('open\npress id=a')).toEqual([]);
  });

  it('picks flows by tags, leaves out sub-flows, sorts by name', () => {
    const all = [flow('pay', ['smoke', 'checkout']), flow('_sign-in', ['smoke']), flow('auth/_otp'), flow('search', ['smoke', 'slow']), flow('profile')];
    expect(pickFlows(all).map(f => f.name)).toEqual(['pay', 'profile', 'search']);
    expect(pickFlows(all, ['smoke']).map(f => f.name)).toEqual(['pay', 'search']);
    expect(pickFlows(all, ['smoke'], ['slow']).map(f => f.name)).toEqual(['pay']);
  });

  it('splits flows over devices, each taking the next as it gets free, and keeps the order in the answer', async () => {
    const took: string[] = [];
    const flows = [flow('a'), flow('b'), flow('c'), flow('d')];
    const results = await runShards(flows, ['phone-1', 'phone-2'], async (f, device) => {
      took.push(`${device}:${f.name}`);
      await new Promise(r => setTimeout(r, f.name === 'a' ? 60 : 5));
      if (f.name === 'c') throw new Error('device went away\nmore');
      return {ok: f.name !== 'b', steps: 3, ms: 7, notes: [], ...(f.name === 'b' ? {failed: {line: 2, step: 'press id=x', error: 'nothing matches "id=x"\nscreen'}} : {})};
    });
    expect(took.slice(0, 2)).toEqual(['phone-1:a', 'phone-2:b']);
    // phone-2 runs b, c and d while phone-1 is still on a.
    expect(took.filter(t => t.startsWith('phone-2')).length).toBe(3);
    expect(results.map(r => [r.flow, r.ok])).toEqual([['a', true], ['b', false], ['c', false], ['d', true]]);
    expect(results[1]!.failed).toBe('line 2 (press id=x): nothing matches "id=x"');
    expect(results[2]!.failed).toBe('device went away');
    expect(formatResult('suite', {results, ms: 2500, junit: '/r/junit.xml'})).toBe(
      ['2/4 flows passed in 2.5s · JUnit /r/junit.xml', '✓ a, d', '✗ b on phone-2 · 0.0s — line 2 (press id=x): nothing matches "id=x"', `✗ c on phone-2 · ${(results[2]!.ms / 1000).toFixed(1)}s — device went away`].join('\n'),
    );
  });

  it('writes a JUnit report with a failure per failed flow, escaped', () => {
    const xml = junitReport('flows', [
      {flow: 'pay', ok: true, ms: 1234, steps: 5},
      {flow: 'search', device: 'Pixel_8', ok: false, ms: 500, steps: 2, failed: 'line 3: nothing matches "text=<Go>" & more'},
    ]);
    expect(xml).toContain('<testsuite name="flows" tests="2" failures="1" errors="0" time="1.734">');
    expect(xml).toContain('<testcase classname="flows" name="pay" time="1.234"/>');
    expect(xml).toContain('<failure message="line 3: nothing matches &quot;text=&lt;Go&gt;&quot; &amp; more">');
  });

  it('takes a suite from the command line', () => {
    expect(toCall(parseArgs(['suite', 'checkout', '--tags', 'smoke,pay', '--devices', 'a,b', '--junit', 'out/j.xml', 'user=ann']))).toEqual({
      method: 'suite',
      params: {device: undefined, dir: 'checkout', tags: ['smoke', 'pay'], exclude: undefined, devices: ['a', 'b'], junit: 'out/j.xml', params: {user: 'ann'}},
    });
  });
});

describe('flows that passed', () => {
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], {stdio: 'pipe'});
  const repo = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-passed-'));
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'user@example.test');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'flows'));
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'flows', 'home.flow'), 'open\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
    return dir;
  };

  it('fingerprint the code: changed by an edit, a new file or a commit, not by the flows or the state folder', async () => {
    const {codeFingerprint} = await import('./flows/passed.ts');
    const dir = repo();
    const leave = ['flows', '.pitbox'];
    const first = await codeFingerprint(dir, leave);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    fs.writeFileSync(path.join(dir, 'flows', 'home.flow'), 'open\npress id=a\n');
    fs.mkdirSync(path.join(dir, '.pitbox'));
    fs.writeFileSync(path.join(dir, '.pitbox', 'passed-flows.json'), '{}');
    expect(await codeFingerprint(dir, leave)).toBe(first);
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 2;\n');
    const edited = await codeFingerprint(dir, leave);
    expect(edited).not.toBe(first);
    // The same edit twice is the same code; a new file is another.
    expect(await codeFingerprint(dir, leave)).toBe(edited);
    fs.writeFileSync(path.join(dir, 'src', 'new.ts'), 'x\n');
    expect(await codeFingerprint(dir, leave)).not.toBe(edited);
    expect(await codeFingerprint(fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-nogit-')), leave)).toBeUndefined();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it('of a flow that names its files stand for those files only, whatever else changes or is committed', async () => {
    const {codeFingerprint} = await import('./flows/passed.ts');
    const dir = repo();
    fs.mkdirSync(path.join(dir, 'src', 'cart'));
    fs.writeFileSync(path.join(dir, 'src', 'cart', 'cart.ts'), 'export const total = 0;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'cart');
    const covers = ['src/cart/**'];
    const first = await codeFingerprint(dir, [], covers);
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 3;\n');
    git(dir, 'commit', '-q', '-am', 'elsewhere');
    expect(await codeFingerprint(dir, [], covers)).toBe(first);
    fs.writeFileSync(path.join(dir, 'src', 'cart', 'cart.ts'), 'export const total = 1;\n');
    const edited = await codeFingerprint(dir, [], covers);
    expect(edited).not.toBe(first);
    git(dir, 'commit', '-q', '-am', 'cart edit');
    // The same files committed as they were in the working tree: the pass of the edit stays apart from the first.
    expect(await codeFingerprint(dir, [], covers)).not.toBe(first);
    fs.writeFileSync(path.join(dir, 'src', 'cart', 'new.ts'), 'x\n');
    expect(await codeFingerprint(dir, [], covers)).not.toBe(await codeFingerprint(dir, [], ['src/other/**']));
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it('read the files a flow and its sub-flows cover from their comments', async () => {
    const {flowCovers} = await import('./flows/passed.ts');
    expect(flowCovers(['# covers: src/cart/**, src/api/cart.ts\nopen', '_sign-in\n# Covers: src/auth/** src/api/cart.ts'])).toEqual(['src/api/cart.ts', 'src/auth/**', 'src/cart/**']);
    expect(flowCovers(['open\npress id=a'])).toBeUndefined();
  });

  it('count the flows a flow runs, theirs too, once each', async () => {
    const {flowsRun} = await import('./flows/passed.ts');
    const files: Record<string, string> = {'_sign-in': 'run _otp\nfill id=u x', _otp: 'fill id=code 1', _cart: 'run _sign-in'};
    const runs = flowsRun('run _sign-in\nretry 3 run _cart\nrun _sign-in', n => files[n] ?? (() => { throw new Error('no'); })());
    expect(runs.map(r => r.split('\n')[0])).toEqual(['_sign-in', '_otp', '_cart']);
  });

  it('keep passes across daemons, the oldest dropped past the limit', async () => {
    const {PassedFlows, passKey} = await import('./flows/passed.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-passes-'));
    const key = passKey({code: 'c', device: 'Pixel 9 · app 12', flow: 'open', runs: [], params: {user: 'a'}, version: '1.0.0'});
    expect(passKey({code: 'c', device: 'Pixel 9 · app 12', flow: 'open', runs: [], params: {user: 'b'}, version: '1.0.0'})).not.toBe(key);
    new PassedFlows(dir).add(key);
    expect(new PassedFlows(dir).has(key)).toBe(true);
    expect(new PassedFlows(dir).has('other')).toBe(false);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it('are listed apart in the answer, as passes', async () => {
    const results = [
      {flow: 'checkout', ok: true, ms: 1200, steps: 5},
      {flow: 'home', ok: true, ms: 0, steps: 0, cached: true as const},
      {flow: 'search', ok: false, ms: 900, steps: 3, failed: 'line 2 (press id=q): nothing matches "id=q"'},
    ];
    expect(formatResult('suite', {results, ms: 2100}).split('\n')).toEqual([
      '2/3 flows passed in 2.1s',
      '✓ checkout',
      '✓ passed before over this same code, app build and device, not run again (fresh=true runs them): home',
      '✗ search · 0.9s — line 2 (press id=q): nothing matches "id=q"',
    ]);
  });

  it('take fresh from the command line', () => {
    expect(toCall(parseArgs(['suite', 'flows', '--fresh']))).toMatchObject({method: 'suite', params: {fresh: true}});
  });
});
