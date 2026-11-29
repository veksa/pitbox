// What pitbox builds from runners/apple on first use: where the sources are, the hash that names a build of them, the
// Xcode it is built with, and the small Swift helpers (keyboard, fold, audio) built with swiftc and cached per source
// hash and Xcode under ~/Library/Caches/pitbox.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {gcVersions, markInUse, withBuildLock} from '../../util/cache.ts';
import {run} from '../../util/proc.ts';
import {AppleError} from './error.ts';

export const runnerSources = (): string => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..', 'runners', 'apple');
};

/** A hash of the runner's sources: a changed runner is rebuilt without anyone bumping a number. */
export const sourceHash = (dir: string): string => {
  const h = crypto.createHash('sha256');
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.name === 'xcuserdata') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        h.update(path.relative(dir, p));
        h.update(fs.readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest('hex').slice(0, 12);
};

/** The build version of the selected Xcode (`unknown` when xcodebuild cannot tell): a build per Xcode. */
export const xcodeVersion = async (): Promise<string> =>
  (await run('xcodebuild', ['-version'], {timeoutMs: 20_000})).stdout.match(/Build version (\S+)/)?.[1] ?? 'unknown';

/** Runs swiftc through xcrun; throws `<what> build failed` with its first errors. */
export const swiftc = async (args: string[], what: string): Promise<void> => {
  const swift = await run('xcrun', args, {timeoutMs: 300_000});
  if (swift.code !== 0) throw new AppleError(`${what} build failed: ${swift.stderr.trim().split('\n').filter(l => /error:/.test(l)).slice(0, 2).join(' ') || swift.stderr.trim().split('\n').pop()}`);
};

/**
 * A helper from runners/apple/<dir>: `get()` gives its path, built if this source and Xcode have none yet. `compile`
 * writes the binary to the path it is given; it is moved into place when whole, so a build cut short leaves no binary
 * that looks finished. A failed build is tried again on the next call.
 */
export const swiftHelper = (opts: {dir: string; main: string; name: string; compile: (src: string, out: string) => Promise<void>}): (() => Promise<string>) => {
  const what = `${opts.name} helper`;
  const build = async (): Promise<string> => {
    const src = path.join(runnerSources(), opts.dir);
    if (!fs.existsSync(path.join(src, opts.main))) throw new AppleError(`${what} sources missing: ${src}`);
    const xcode = await xcodeVersion();
    const cache = path.join(os.homedir(), 'Library', 'Caches', 'pitbox', `apple-${opts.name}`);
    const version = `${sourceHash(src)}-${xcode}`;
    const bin = path.join(cache, version, opts.name);
    // In use for this process's life; older versions go only once nobody uses them (util/cache.ts).
    markInUse(path.dirname(bin));
    gcVersions(cache, version);
    return withBuildLock(cache, version, async () => {
      if (fs.existsSync(bin)) return bin;
      const partial = `${bin}.partial`;
      await opts.compile(src, partial);
      fs.renameSync(partial, bin);
      return bin;
    });
  };
  let built: Promise<string> | undefined;
  return () => {
    built ??= build().catch(e => {
      built = undefined;
      throw e;
    });
    return built;
  };
};
