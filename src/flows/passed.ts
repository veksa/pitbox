// Flows that passed, kept so a suite run again over the same code skips them. A flow's pass stands for exactly what
// it ran on: its text and the flows it runs, its parameters, the project's code (git's HEAD and every change in the
// working tree, the flows themselves and pitbox's state folder left out), the app build on the device, the device's
// model and system, and pitbox's version. Anything of that changed — or unreadable — and the flow runs.
//
// A flow that names the files it exercises (`# covers: src/checkout/**`) stands only for those: a change elsewhere
// leaves its pass, and so does a rebuild of the app (its version must stay); the app on the device is taken to be
// built from the working tree.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {run} from '../util/proc.ts';
import {writeWhole} from '../util/files.ts';

const sha = (...parts: string[]) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
};

/** Changed files past this many: the code is not fingerprinted (hashing them all would cost more than it saves). */
const CHANGED_MAX = 2000;

/**
 * The project's code as git sees it: HEAD and the content of every file changed or new in the working tree, paths
 * under `leave` (relative to `root`) left out. Undefined outside a git work tree.
 */
export const codeFingerprint = async (root: string, leave: string[], covers?: string[]): Promise<string | undefined> => {
  const git = (args: string[]) => run('git', ['-C', root, ...args], {timeoutMs: 30_000});
  const head = await git(['rev-parse', 'HEAD']).catch(() => undefined);
  if (!head || head.code !== 0) return undefined;
  // Covered files: what git holds of them (each file's blob), not the commit, which any change elsewhere moves.
  const specs = covers ? covers.map(c => `:(glob)${c}`) : ['.'];
  const held = covers ? await git(['ls-files', '-s', '-z', '--', ...specs]) : head;
  if (held.code !== 0) return undefined;
  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...specs, ...leave.map(l => `:(exclude)${l}`)]);
  if (status.code !== 0) return undefined;
  // Entries are `XY path`, a rename followed by its old path as an entry of its own.
  const entries = status.stdout.split('\0').filter(Boolean);
  if (entries.length > CHANGED_MAX) return undefined;
  const top = (await git(['rev-parse', '--show-toplevel'])).stdout.trim() || root;
  const parts = [covers ? `covers ${covers.join(',')}` : '', held.stdout.trim()];
  for (const e of entries) {
    const file = path.join(top, e.slice(3));
    let content = '-';
    try {
      content = fs.statSync(file).isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'dir';
    } catch {
      // deleted: its status says so
    }
    parts.push(e, content);
  }
  return sha(...parts);
};

/** The flows `source` runs (`run <name>`, also under `retry n`), and theirs, each once. */
export const flowsRun = (source: string, load: (name: string) => string, seen = new Set<string>()): string[] => {
  const out: string[] = [];
  for (const m of source.matchAll(/^\s*(?:retry\s+\d+\s+)?run\s+(\S+)/gm)) {
    const name = m[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    let text: string;
    try {
      text = load(name);
    } catch {
      text = '(missing)';
    }
    out.push(`${name}\n${text}`, ...flowsRun(text, load, seen));
  }
  return out;
};

/** A `# covers:` line: the files a flow exercises, as globs from the project's root, by commas or spaces. */
const COVERS = /^\s*#\s*covers:\s*(.+)$/gim;

/** The files a flow and the flows it runs say they exercise; undefined when none of them says (all the code). */
export const flowCovers = (texts: string[]): string[] | undefined => {
  const globs = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(COVERS)) for (const g of m[1]!.split(/[\s,]+/)) if (g) globs.add(g);
  return globs.size ? [...globs].sort() : undefined;
};

/** What a flow's pass stands for, as one key. */
export const passKey = (parts: {code: string; device: string; flow: string; runs: string[]; params: Record<string, string>; version: string}): string =>
  sha(parts.version, parts.code, parts.device, parts.flow, ...parts.runs, JSON.stringify(Object.entries(parts.params).sort()));

/** The most passes kept; the oldest go first. */
const KEPT = 5000;

/** Passes written down in a project's state folder (`passed-flows.json`: key → when). */
export class PassedFlows {
  readonly #file: string;
  #passes: Record<string, number> | undefined;

  constructor(stateDir: string) {
    this.#file = path.join(stateDir, 'passed-flows.json');
  }

  #read(): Record<string, number> {
    if (this.#passes) return this.#passes;
    try {
      const v = JSON.parse(fs.readFileSync(this.#file, 'utf8')) as unknown;
      this.#passes = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : {};
    } catch {
      this.#passes = {};
    }
    return this.#passes;
  }

  has(key: string): boolean {
    return key in this.#read();
  }

  add(key: string, at = Date.now()) {
    const passes = this.#read();
    passes[key] = at;
    const keys = Object.keys(passes);
    if (keys.length > KEPT) for (const k of keys.sort((a, b) => passes[a]! - passes[b]!).slice(0, keys.length - KEPT)) delete passes[k];
    fs.mkdirSync(path.dirname(this.#file), {recursive: true});
    writeWhole(this.#file, JSON.stringify(passes));
  }
}
