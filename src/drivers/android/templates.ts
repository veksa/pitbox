// Warm AVD templates. A copy of an AVD (`<avd>_pitbox_N`, made when another session holds the AVD a session asks
// for) boots from empty data: a first boot, with its setup and dexopt, about twice as long as a cold boot of the AVD
// itself. A template — one AVD per base, booted once, left until it is quiet, a snapshot of it saved, shut down — is
// cloned instead (a copy-on-write copy of its folder on APFS) and the copy starts from that snapshot in a second or
// two. A snapshot loads only under the renderer it was saved with: a copy booted another way starts cold, from data
// that has settled already.
//
// Templates are the machine's, not a project's: any project's session clones them. They are written down in
// `~/.pitbox/avd-templates.json`; an AVD the file does not name is never taken for one.

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {parseProcs} from '../apple/templates.ts';
import {pitboxHome, withLock} from '../../lease/lease.ts';
import {writeWhole} from '../../util/files.ts';

/** The snapshot a template saves and its copies load. */
export const WARM_SNAPSHOT = 'pitbox-warm';

export type AvdTemplate = {
  /** The template AVD (`<like>_pitbox_template`). */
  name: string;
  /** The base AVD it is a copy of. */
  like: string;
  /** The base's config when the template was made (`avdConfigKey`): a base changed since (a new system image) makes it stale. */
  config: string;
  at: number;
  /** Booted, settled, its snapshot saved and shut down: ready to clone. Missing while it is being made. */
  ready?: boolean;
  /** The pid of the daemon making it (a template never made ready by a live pid is a leftover). */
  pid?: number;
  /** How it was booted when its snapshot was saved (`bootMode`): a copy booted the same way loads the snapshot. */
  mode?: string;
};

const file = () => path.join(pitboxHome(), 'avd-templates.json');

const read = (): AvdTemplate[] => {
  try {
    const list = JSON.parse(fs.readFileSync(file(), 'utf8')) as AvdTemplate[];
    return Array.isArray(list) ? list.filter(t => t && typeof t.name === 'string' && typeof t.like === 'string') : [];
  } catch {
    return [];
  }
};

const write = (list: AvdTemplate[]) => writeWhole(file(), JSON.stringify(list, null, 1));

export const listAvdTemplates = (): AvdTemplate[] => read();

/** The template of a base AVD, ready or being made. */
export const avdTemplateOf = (like: string): AvdTemplate | undefined => read().find(t => t.like === like);

/** Writes a template down, replacing the one of its base. */
export const recordAvdTemplate = (t: AvdTemplate) => withLock(file(), () => write([...read().filter(x => x.like !== t.like && x.name !== t.name), t]));

export const forgetAvdTemplate = (name: string) => withLock(file(), () => write(read().filter(t => t.name !== name)));

/** The name of a base's template: never one a session asks for, never one a copy takes (`_pitbox_<n>`). */
export const avdTemplateName = (like: string): string => `${like}_pitbox_template`;

/**
 * What decides whether a snapshot loads: the renderer (a window or none, the GPU), and the devices the emulator
 * was given (audio, the back camera). Loaded under another, the emulator starts from scratch.
 */
export const bootMode = (opts: {headless?: boolean; gpu?: string; audio?: boolean; camera?: string}): string =>
  JSON.stringify({headless: !!opts.headless, gpu: opts.gpu ?? '', audio: !!opts.audio, camera: opts.camera ?? ''});

/** CPU seconds the emulator of an AVD has used (its qemu process). */
export const readAvdCpu = (avd: string): number =>
  parseProcs(execFileSync('ps', ['-axo', 'pid=,ppid=,time=,command='], {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024}))
    .filter(p => /qemu-system/.test(p.command) && p.command.includes(`-avd ${avd} `))
    .reduce((s, p) => s + p.cpu, 0);
