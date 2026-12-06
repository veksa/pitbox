// The devices pitbox created for sessions, by id: simulators (`<name> (pitbox N)`, by udid), AVDs
// (`<avd>_pitbox_N`, as `android:<name>`) and watch pairs (`pair:<pair id>`, with their phone and watch). Only these are ever deleted — on release, and by `devices clean` — and an
// AVD only while its folder is still the one pitbox made (`stamp`). One someone named the same way by hand is not on
// the list and stays.

import fs from 'node:fs';
import path from 'node:path';
import {pitboxHome, withLock} from './lease.ts';
import {writeWhole} from '../util/files.ts';

export type Created = {
  udid: string;
  name: string;
  at: number;
  /** The AVD it is a copy of (Android). */
  like?: string;
  /** The AVD folder's inode and birth time, once created (Android). */
  stamp?: string;
  /** Made for a session that keeps what it creates (`devices.deleteCreated: false`): only `devices clean` deletes it. */
  keep?: boolean;
  /**
   * The project root whose daemon created it. `devices clean` deletes only its own project's: a shut-down twin of
   * another project may be kept for that project's next boot. Missing on entries an older pitbox wrote.
   */
  owner?: string;
  /** A watch pair pitbox made (`pair:<pair id>`): its phone and watch, unpaired only while it still joins these two. */
  phone?: string;
  watch?: string;
};

const file = () => path.join(pitboxHome(), 'created-simulators.json');

/**
 * The list. A file that is not a list (torn by an older pitbox, edited by hand) is moved aside, not read as empty
 * and written over: the next write would forget every device pitbox made, and nothing would ever delete them.
 */
const read = (): Created[] => {
  let text: string;
  try {
    text = fs.readFileSync(file(), 'utf8');
  } catch {
    return [];
  }
  try {
    const list = JSON.parse(text) as Created[];
    if (Array.isArray(list)) return list.filter(c => c && typeof c.udid === 'string');
  } catch {
    // moved aside below
  }
  const aside = `${file()}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(file(), aside);
    process.stderr.write(`pitbox: ${file()} was not a list of created devices; kept as ${aside}\n`);
  } catch {
    // another process moved it first
  }
  return [];
};

const write = (list: Created[]) => writeWhole(file(), JSON.stringify(list, null, 1));

export const listCreated = (): Created[] => read();

/** Lists of created devices `read` found broken and moved aside: what pitbox made before them is no longer known. */
export const createdListsAside = (): string[] => {
  const base = path.basename(file());
  try {
    return fs.readdirSync(path.dirname(file())).filter(f => f.startsWith(`${base}.corrupt-`)).map(f => path.join(path.dirname(file()), f));
  } catch {
    return [];
  }
};

export const createdEntry = (udid: string): Created | undefined => read().find(c => c.udid === udid);

export const isCreated = (udid: string): boolean => read().some(c => c.udid === udid);

export const recordCreated = (udid: string, name: string, extra: Partial<Pick<Created, 'like' | 'stamp' | 'keep' | 'owner' | 'phone' | 'watch'>> = {}) =>
  withLock(file(), () => write([...read().filter(c => c.udid !== udid), {udid, name, at: Date.now(), ...extra}]));

export const updateCreated = (udid: string, patch: Partial<Pick<Created, 'stamp'>>) => withLock(file(), () => write(read().map(c => (c.udid === udid ? {...c, ...patch} : c))));

export const forgetCreated = (udid: string) => withLock(file(), () => write(read().filter(c => c.udid !== udid)));
