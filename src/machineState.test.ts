// pitbox's machine-wide state (leases, the mic input to put back, the AVDs that need the relay) lives under
// PITBOX_HOME, which every test moves to a temporary folder (test-setup.ts). A path built from the home folder
// straight would reach the real state of the sessions running on this machine from a test, and from any daemon a
// test starts.
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {pitboxHome} from './lease/lease.ts';

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });

describe('machine-wide state', () => {
  it('is reached only through PITBOX_HOME, never as ~/.pitbox built by hand', () => {
    const root = import.meta.dirname;
    const byHand = sources(root).flatMap(file =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({line, at: `${path.relative(root, file)}:${i + 1}`}))
        .filter(({line}) => /homedir\(\)[^\n]*['"`]\.pitbox['"`]/.test(line) && !line.includes('process.env.PITBOX_HOME ??'))
        .map(({at}) => at),
    );
    expect(byHand).toEqual([]);
  });

  it('is in a temporary folder of its own while tests run', () => {
    expect(path.basename(pitboxHome())).toMatch(/^pitbox-home-/);
  });
});
