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
