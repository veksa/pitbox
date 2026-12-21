// The sound of a simulator pitbox boots: off by default, as an emulator's (`-no-audio`), so what an app plays never
// comes out of the Mac's speakers. simctl has no switch for it. A simulator's volume is the state of a Darwin
// notification inside it: CoreSimulatorBridge writes it down with the audio devices, on the Mac's side of the
// simulator, for Core Audio in every app to follow. At 0 the audio session, players, engines and queues start, run and
// finish as before and hand the Mac zeros; `AVAudioSession.outputVolume` reads 0, as on a phone turned all the way
// down. Two things are left as they are: the Mac's own volume and devices, and the input (the microphone).
// System sounds (AudioServicesPlaySystemSound, keyboard clicks, alert tones) follow no volume in a simulator.

import path from 'node:path';
import {run} from '../../util/proc.ts';

const VOLUME_STATE = 'com.apple.springboard.volumestate';

/** The `simctl` arguments that turn a booted simulator's volume to 0. It lasts until the simulator shuts down. */
export const silenceArgs = (udid: string): string[] => ['spawn', udid, 'notifyutil', '-s', VOLUME_STATE, '0', '-p', VOLUME_STATE];

/** The `simctl` arguments that read the volume SpringBoard says. */
export const volumeArgs = (udid: string): string[] => ['spawn', udid, 'notifyutil', '-g', VOLUME_STATE];

/** Whether SpringBoard has said a volume yet (`<name> 60`): a state nobody has set reads 0. */
export const volumeSpoken = (out: string): boolean => new RegExp(`${VOLUME_STATE.replaceAll('.', '\\.')} [1-9]`).test(out);

/** What Core Audio in the simulator goes by, in its data folder (`<device>/data`). */
export const audioSettings = (dataDir: string) => path.join(dataDir, 'var', 'run', 'simulatoraudio', 'audiosettings.plist');

/** A booted simulator's volume, 0–100; undefined when it cannot be read. */
export const simVolume = async (dataDir: string): Promise<number | undefined> => {
  const r = await run('plutil', ['-extract', 'sim_volume', 'raw', audioSettings(dataDir)], {timeoutMs: 10_000});
  return r.code === 0 && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : undefined;
};
