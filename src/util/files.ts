// Files other processes read while pitbox writes them: written whole or not at all.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Blocks the thread for `ms`: for the short retries below, which run where an await cannot. */
export const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Errors Windows gives for a moment on a name another process has open, is deleting (a file in "delete pending"
 * state keeps its name until the last handle closes) or is renaming: busy, not broken.
 */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const busy = (e: unknown) => process.platform === 'win32' && BUSY.has((e as NodeJS.ErrnoException).code ?? '');

/** A name next to `file` that no other process or call picks. */
export const aside = (file: string) => `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

/**
 * Replaces a file whole: written aside and renamed in, so a reader sees the old content or the new, never a torn
 * one. `mode` is the new file's (0o600 for a file holding a secret); the rename gives it to `file` even where an
 * older one had another.
 */
export const writeWhole = (file: string, content: string, opts: {mode?: number} = {}) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${aside(file)}.tmp`;
  fs.writeFileSync(tmp, content, opts.mode === undefined ? undefined : {mode: opts.mode});
  // Windows refuses a rename over a file another process is reading at that moment: retried briefly.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // EBUSY anywhere (a file held open for a moment); EPERM and EACCES only where Windows means busy by them.
      if (i >= 40 || !(busy(e) || (e as NodeJS.ErrnoException).code === 'EBUSY')) {
        fs.rmSync(tmp, {force: true});
        throw e;
      }
      sleepSync(5 + i * 5);
    }
  }
};

/**
 * Keeps a log that something appends to from growing without end: past `maxBytes` it becomes `<file>.1` (the one
 * before is dropped) and the next writer starts a new file. Called when the writer starts, never under one.
 */
export const rotateLog = (file: string, maxBytes = 5 * 1024 * 1024): void => {
  try {
    if (fs.statSync(file).size <= maxBytes) return;
    fs.rmSync(`${file}.1`, {force: true});
    fs.renameSync(file, `${file}.1`);
  } catch {
    // no log yet, or another process rotated it first
  }
};

/**
 * `name` resolved under `root`, refused when it leads out of it (`../../.ssh/x`, an absolute path elsewhere): a
 * file name a caller passes writes in the folder it is meant for, never anywhere on the disk.
 */
export const inside = (root: string, name: string, what: string): string => {
  const file = path.resolve(root, name);
  const rel = path.relative(path.resolve(root), file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${what} must stay inside ${root}: ${name}`);
  return file;
};
