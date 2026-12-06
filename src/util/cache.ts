// Versioned build caches shared by every pitbox process on the machine (~/Library/Caches/pitbox/<tool>/<version>):
// the Apple runner, the fold helper, the Mac runner. Several daemons use them at once, from different projects and
// different pitbox versions, so a version is never deleted while someone uses it or builds it.
//
// - A process that uses a version leaves `<version>/.in-use-<pid>` for its life (gone on exit; a dead pid's marker
//   does not count) and touches `<version>/.last-used`.
// - A build holds `<version>.lock` (its pid inside); a second process building the same version waits for it.
// - GC removes a version only when nobody uses or builds it, it is not among the newest few, and it was last used
//   long ago.

import fs from 'node:fs';
import path from 'node:path';
import {isAlive} from './proc.ts';

export const GC_KEEP = 3;
export const GC_MAX_AGE_MS = 7 * 24 * 3_600_000;
/** A build that takes longer than this is wedged: its lock no longer holds others back. */
const BUILD_LOCK_MAX_MS = 30 * 60_000;

const IN_USE = '.in-use-';
const LAST_USED = '.last-used';

/** Pids whose in-use markers this process placed, to be removed when it exits. */
const placed = new Set<string>();
let exitHook = false;

/** Marks a version directory as used by this process for its lifetime, and stamps its last use. */
export const markInUse = (versionDir: string, pid = process.pid) => {
  fs.mkdirSync(versionDir, {recursive: true});
  const marker = path.join(versionDir, `${IN_USE}${pid}`);
  fs.writeFileSync(marker, String(Date.now()));
  fs.writeFileSync(path.join(versionDir, LAST_USED), String(Date.now()));
  if (pid !== process.pid) return;
  placed.add(marker);
  if (!exitHook) {
    exitHook = true;
    process.on('exit', () => {
      for (const m of placed) fs.rmSync(m, {force: true});
    });
  }
};

/** Live users of a version: pids with a marker whose process still runs. */
export const usersOf = (versionDir: string, alive: (pid: number) => boolean = isAlive): number[] => {
  let names: string[] = [];
  try {
    names = fs.readdirSync(versionDir);
  } catch {
    return [];
  }
  return names
    .filter(n => n.startsWith(IN_USE))
    .map(n => Number(n.slice(IN_USE.length)))
    .filter(pid => Number.isInteger(pid) && pid > 0 && alive(pid));
};

const lockFile = (cache: string, version: string) => path.join(cache, `${version}.lock`);

/** The pid building a version now, or undefined. */
export const builder = (cache: string, version: string, alive: (pid: number) => boolean = isAlive, now = Date.now()): number | undefined => {
  const file = lockFile(cache, version);
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return undefined;
    if (now - fs.statSync(file).mtimeMs > BUILD_LOCK_MAX_MS) return undefined;
    return pid;
  } catch {
    return undefined;
  }
};

/** A steal file left by a process that died in the middle of a takeover (held for microseconds by a live one). */
const STEAL_STALE_MS = 10_000;

/** Removes the lock `file`, judged left behind, if it still is that lock: one process at a time. */
export const takeOver = (file: string, left: () => boolean) => {
  let seen: string;
  try {
    seen = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const steal = `${file}.steal`;
  try {
    fs.writeFileSync(steal, String(process.pid), {flag: 'wx'});
  } catch {
    try {
      if (Date.now() - fs.statSync(steal).mtimeMs > STEAL_STALE_MS) fs.rmSync(steal, {force: true});
    } catch {
      // gone already
    }
    return;
  }
  try {
    // Judged first, compared last: with the steal held nobody else replaces the lock, so it is still the one seen.
    if (left() && fs.readFileSync(file, 'utf8') === seen) fs.rmSync(file, {force: true});
  } catch {
    // gone already
  } finally {
    fs.rmSync(steal, {force: true});
  }
};

/**
 * Runs a build of `version` with its lock held. Another process building the same version is waited for (up to
 * `waitMs`), after which `fn` runs and usually finds the build done. A dead builder's lock is taken over.
 */
export const withBuildLock = async <T>(cache: string, version: string, fn: () => Promise<T>, opts: {waitMs?: number; pollMs?: number} = {}): Promise<T> => {
  fs.mkdirSync(cache, {recursive: true});
  const file = lockFile(cache, version);
  const deadline = Date.now() + (opts.waitMs ?? BUILD_LOCK_MAX_MS);
  for (;;) {
    // Written aside and linked in: the lock is never seen empty (an empty one would read as a dead builder's).
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, String(process.pid));
    try {
      fs.linkSync(tmp, file);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(tmp, {force: true});
    }
    if (builder(cache, version) === undefined) {
      // Left by a process that died or wedged: removed by one process at a time, under `<lock>.steal`, and only while
      // it is still the very lock judged left behind — never one another process placed after taking it over.
      takeOver(file, () => builder(cache, version) === undefined);
      continue;
    }
    if (Date.now() > deadline) throw new Error(`another pitbox (pid ${builder(cache, version)}) has been building ${path.basename(cache)} ${version} for too long`);
    await new Promise(r => setTimeout(r, opts.pollMs ?? 1000));
  }
  // A cold build can outlast the lock's age limit: touched while it runs, it never looks wedged.
  const keep = setInterval(() => {
    try {
      const t = new Date();
      fs.utimesSync(file, t, t);
    } catch {
      // gone: nothing to keep fresh
    }
  }, 60_000);
  keep.unref();
  try {
    return await fn();
  } finally {
    clearInterval(keep);
    try {
      if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, {force: true});
    } catch {
      // gone already
    }
  }
};

const lastUsed = (versionDir: string): number => {
  for (const f of [path.join(versionDir, LAST_USED), versionDir]) {
    try {
      return fs.statSync(f).mtimeMs;
    } catch {
      // next
    }
  }
  return 0;
};

export type GcOptions = {keep?: number; maxAgeMs?: number; now?: number; alive?: (pid: number) => boolean};

/**
 * Removes old versions from a cache: never `current`, never one in use or being built, never the `keep` most
 * recently used, and only those unused for `maxAgeMs`. Returns the versions removed.
 */
export const gcVersions = (cache: string, current: string, opts: GcOptions = {}): string[] => {
  const keep = opts.keep ?? GC_KEEP;
  const maxAgeMs = opts.maxAgeMs ?? GC_MAX_AGE_MS;
  const now = opts.now ?? Date.now();
  const alive = opts.alive ?? isAlive;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(cache, {withFileTypes: true});
  } catch {
    return [];
  }
  const versions = entries
    .filter(e => e.isDirectory() && e.name !== current)
    .map(e => ({name: e.name, dir: path.join(cache, e.name), used: lastUsed(path.join(cache, e.name))}))
    .sort((a, b) => b.used - a.used);
  // Markers of processes that are gone say nothing; they go, in every version.
  for (const e of entries.filter(x => x.isDirectory())) {
    const dir = path.join(cache, e.name);
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      const pid = n.startsWith(IN_USE) ? Number(n.slice(IN_USE.length)) : NaN;
      if (Number.isInteger(pid) && pid > 0 && !alive(pid)) fs.rmSync(path.join(dir, n), {force: true});
    }
  }
  const removed: string[] = [];
  for (const [i, v] of versions.entries()) {
    if (i < keep - 1) continue; // `current` is one of the kept
    if (now - v.used < maxAgeMs) continue;
    if (usersOf(v.dir, alive).length) continue;
    if (builder(cache, v.name, alive, now) !== undefined) continue;
    fs.rmSync(v.dir, {recursive: true, force: true});
    removed.push(v.name);
  }
  return removed;
};
