// Emptying a device's photo library, so a flow that picks from it starts from what it adds itself.
import fs from 'node:fs';
import path from 'node:path';

type Run = (args: string[]) => Promise<{code: number | null; stderr: string; stdout: string}>;

/** The launchd job that owns a simulator's photo library: it holds the database open while it runs. */
const ASSETSD = 'user/foreground/com.apple.assetsd';

/** What a simulator's photo library is made of under its data folder: the pictures and the Photos database. */
export const APPLE_LIBRARY = ['DCIM', 'PhotoData'] as const;

/**
 * Empties a booted simulator's photo library. simctl can add to it (addmedia) but has nothing that takes away, and
 * the Photos database is rebuilt from nothing only while its daemon is down: assetsd is kept from starting again,
 * stopped, its folders removed, then let start. Apps that read the library see it empty from their next request.
 */
export const clearAppleLibrary = async (simctl: Run, udid: string, mediaDir: string): Promise<string[]> => {
  const launchctl = async (...args: string[]) => {
    const r = await simctl(['spawn', udid, 'launchctl', ...args]);
    if (r.code !== 0 && args[0] !== 'kill') throw new Error(`library clear: launchctl ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  };
  const removed = APPLE_LIBRARY.filter(d => fs.existsSync(path.join(mediaDir, d)));
  await launchctl('disable', ASSETSD);
  try {
    await launchctl('kill', 'SIGKILL', ASSETSD);
    for (const d of removed) fs.rmSync(path.join(mediaDir, d), {recursive: true, force: true});
  } finally {
    await launchctl('enable', ASSETSD);
  }
  await launchctl('kickstart', ASSETSD);
  return [...removed];
};

/** MediaStore's tables of shared pictures, videos and sound: deleting a row deletes its file too. */
export const ANDROID_LIBRARY = ['images', 'video', 'audio'].map(kind => `content://media/external/${kind}/media`);

/** The shell commands that empty an Android device's gallery: every picture, video and sound in shared storage. */
export const androidLibraryClear = (): string[] => ANDROID_LIBRARY.map(uri => `content delete --uri ${uri}`);
