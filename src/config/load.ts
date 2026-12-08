// Finding and loading the project config.

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

let quieted = false;
/**
 * A `pitbox.config.ts` in a project whose package.json has no `"type": "module"` (most React Native apps) loads
 * fine, but Node warns about it on every load, into the daemon's and the MCP server's stderr. That one warning is
 * dropped; every other warning still reaches Node's own handler.
 */
const quietTypelessConfig = () => {
  if (quieted) return;
  quieted = true;
  const handlers = process.listeners('warning');
  process.removeAllListeners('warning');
  process.on('warning', w => {
    if ((w as Error & {code?: string}).code === 'MODULE_TYPELESS_PACKAGE_JSON' && /pitbox\.config\./.test(w.message)) return;
    for (const h of handlers) h(w);
  });
};
import {REACT_DEVTOOLS_PORT} from '../util/net.ts';
// The schema (zod) loads with the config, not with this module: the CLI imports it only to find the config, and
// zod is most of what a CLI call would load.
import type {PitboxConfig} from './schema.ts';

export const CONFIG_NAMES = ['pitbox.config.ts', 'pitbox.config.mts', 'pitbox.config.mjs', 'pitbox.config.js', 'pitbox.config.json'];

export type LoadedConfig = {
  /** Directory the config lives in; relative paths in the config resolve against it. */
  root: string;
  file: string;
  config: PitboxConfig;
  /** Where pitbox keeps logs and runtime state for this project. */
  stateDir: string;
  /** Keys pitbox does not know, which the schema dropped (`services.api.healthcheck`): most often a typo. */
  unknownKeys?: string[];
};

/**
 * The paths of keys in `raw` that are gone from `parsed`: what the schema stripped as unknown. A typo (`devServer`,
 * `healthcheck`) would otherwise be dropped without a word and its setting silently not apply. `$schema` and other
 * `$` keys are an editor's, never a typo.
 */
export const strippedKeys = (raw: unknown, parsed: unknown, at = ''): string[] => {
  if (!raw || !parsed || typeof raw !== 'object' || typeof parsed !== 'object') return [];
  if (Array.isArray(raw)) return Array.isArray(parsed) ? raw.flatMap((r, i) => strippedKeys(r, parsed[i], `${at}[${i}]`)) : [];
  if (Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(raw)) {
    const p = at ? `${at}.${k}` : k;
    if (!(k in parsed)) {
      if (!k.startsWith('$') && v !== undefined) out.push(p);
      continue;
    }
    out.push(...strippedKeys(v, (parsed as Record<string, unknown>)[k], p));
  }
  return out;
};

/** Walks up from `from` to the first directory holding a config file. */
export const findConfig = (from: string): string | undefined => {
  let dir = path.resolve(from);
  for (;;) {
    for (const name of CONFIG_NAMES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
};

export const formatIssues = (error: {issues: {path: PropertyKey[]; message: string}[]}) =>
  error.issues.map(i => `  ${i.path.map(String).join('.') || '(root)'}: ${i.message}`).join('\n');

export const loadConfig = async (opts: {file?: string; cwd?: string} = {}): Promise<LoadedConfig> => {
  const file = opts.file ? path.resolve(opts.file) : findConfig(opts.cwd ?? process.cwd());
  if (!file || !fs.existsSync(file)) {
    throw new Error(`no ${CONFIG_NAMES[0]} found from ${opts.cwd ?? process.cwd()} upwards — create one or pass --config`);
  }
  let raw: unknown;
  if (file.endsWith('.json')) {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } else {
    quietTypelessConfig();
    // Cache-busting query so a long-lived daemon picks up edits on reload.
    const mod = await import(`${pathToFileURL(file).href}?t=${fs.statSync(file).mtimeMs}`);
    raw = mod.default ?? mod.config;
  }
  const {configSchema, isDevicePlaceholder} = await import('./schema.ts');
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid config ${file}:\n${formatIssues(parsed.error)}`);
  }
  const config = parsed.data;
  for (const [name, tool] of Object.entries(config.tools ?? {})) {
    const declared = new Set(Object.keys(tool.params ?? {}));
    const reserved = [...declared].filter(isDevicePlaceholder);
    if (reserved.length) throw new Error(`invalid config ${file}:\n  tools.${name}.params: ${reserved.join(', ')} is built in (the device this session holds) and cannot be declared`);
    const missing = [...tool.run.matchAll(/\{(\w+)\}/g)].map(m => m[1]).filter(p => p && !declared.has(p) && !isDevicePlaceholder(p));
    if (missing.length) throw new Error(`invalid config ${file}:\n  tools.${name}.params: missing ${[...new Set(missing)].join(', ')}`);
  }
  for (const field of ['port', 'internalPort'] as const) {
    if (config.devserver?.[field] === REACT_DEVTOOLS_PORT) {
      throw new Error(`invalid config ${file}:\n  devserver.${field}: ${REACT_DEVTOOLS_PORT} is React DevTools' port, which apps in development connect to; pick another`);
    }
  }
  if (config.devserver && config.services?.devserver) {
    throw new Error(`invalid config ${file}:\n  services.devserver: the name is reserved for the devserver section`);
  }
  const root = path.dirname(file);
  const unknownKeys = strippedKeys(raw, config);
  return {root, file, config, stateDir: path.join(root, '.pitbox'), ...(unknownKeys.length ? {unknownKeys} : {})};
};

/** Resolves a path from the config against the config's directory. */
export const resolveFrom = (root: string, p: string | undefined) => (p ? path.resolve(root, p) : root);

/**
 * The config as it loads in `env` instead of this process's environment: read in a worker thread whose process.env
 * is `env`, so the daemon reads what a caller's environment chooses (a build variant, its flags) without touching its
 * own environment, which other sessions' calls read meanwhile.
 */
export const loadConfigIn = async (file: string, env: Record<string, string | undefined>): Promise<LoadedConfig> => {
  const {Worker} = await import('node:worker_threads');
  const here = fileURLToPath(import.meta.url);
  const entry = path.join(path.dirname(here), `loadWorker${path.extname(here)}`);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') clean[k] = v;
  const worker = new Worker(entry, {workerData: {file}, env: clean});
  try {
    const msg = await new Promise<{loaded?: LoadedConfig; error?: string}>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`the config loader stopped (exit ${code}) before it read ${file}`)));
    });
    if (msg.error !== undefined) throw new Error(msg.error);
    return msg.loaded!;
  } finally {
    void worker.terminate();
  }
};
