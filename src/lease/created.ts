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

const read = (): Created[] => {
  try {
    const list = JSON.parse(fs.readFileSync(file(), 'utf8')) as Created[];
    return Array.isArray(list) ? list.filter(c => c && typeof c.udid === 'string') : [];
  } catch {
    return [];
  }
};


const write = (list: Created[]) => writeWhole(file(), JSON.stringify(list, null, 1));

export const listCreated = (): Created[] => read();

export const createdEntry = (udid: string): Created | undefined => read().find(c => c.udid === udid);

export const isCreated = (udid: string): boolean => read().some(c => c.udid === udid);

export const recordCreated = (udid: string, name: string, extra: Partial<Pick<Created, 'like' | 'stamp' | 'keep' | 'owner' | 'phone' | 'watch'>> = {}) =>
  withLock(file(), () => write([...read().filter(c => c.udid !== udid), {udid, name, at: Date.now(), ...extra}]));

export const updateCreated = (udid: string, patch: Partial<Pick<Created, 'stamp'>>) => withLock(file(), () => write(read().map(c => (c.udid === udid ? {...c, ...patch} : c))));

export const forgetCreated = (udid: string) => withLock(file(), () => write(read().filter(c => c.udid !== udid)));
