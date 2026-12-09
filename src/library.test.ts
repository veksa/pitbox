import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {androidLibraryClear, clearAppleLibrary} from './media/library.ts';
import {parseFlow, validateFlow} from './flows/flow.ts';
import {parseArgs, toCall} from './cli.ts';

const udid = '0A1B2C3D-0000-4000-8000-000000000002';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, {recursive: true, force: true});
});

const media = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-library-'));
  dirs.push(dir);
  for (const f of ['DCIM/100APPLE/IMG_0001.JPG', 'PhotoData/Photos.sqlite', 'Downloads/keep.txt']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), {recursive: true});
    fs.writeFileSync(path.join(dir, f), 'x');
  }
  return dir;
};

describe('library clear', () => {
  it('removes a simulator\'s photo library only while its daemon is kept down, and lets it start again', async () => {
    const dir = media();
    const calls: string[] = [];
    const simctl = async (args: string[]) => {
      calls.push(`${args.slice(3).join(' ')}${fs.existsSync(path.join(dir, 'DCIM')) ? '' : ' (gone)'}`);
      expect(args.slice(0, 3)).toEqual(['spawn', udid, 'launchctl']);
      return {code: 0, stderr: '', stdout: ''};
    };
    expect(await clearAppleLibrary(simctl, udid, dir)).toEqual(['DCIM', 'PhotoData']);
    expect(calls).toEqual([
      'disable user/foreground/com.apple.assetsd',
      'kill SIGKILL user/foreground/com.apple.assetsd',
      'enable user/foreground/com.apple.assetsd (gone)',
      'kickstart user/foreground/com.apple.assetsd (gone)',
    ]);
    expect(fs.readdirSync(dir)).toEqual(['Downloads']);
  });

  it('lets the daemon start again when it cannot be stopped, and says why', async () => {
    const dir = media();
    const calls: string[] = [];
    const simctl = async (args: string[]) => {
      calls.push(args[3]!);
      return args[3] === 'disable' ? {code: 1, stderr: 'Could not disable', stdout: ''} : {code: 0, stderr: '', stdout: ''};
    };
    await expect(clearAppleLibrary(simctl, udid, dir)).rejects.toThrow(/launchctl disable failed: Could not disable/);
    expect(fs.existsSync(path.join(dir, 'DCIM'))).toBe(true);
    expect(calls).toEqual(['disable']);
  });

  it('takes a daemon that was not running, and a library never made', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-library-'));
    dirs.push(dir);
    const simctl = async (args: string[]) => ({code: args[3] === 'kill' ? 3 : 0, stderr: 'No such process', stdout: ''});
    expect(await clearAppleLibrary(simctl, udid, dir)).toEqual([]);
  });

  it('empties MediaStore\'s pictures, videos and sound on Android', () => {
    expect(androidLibraryClear()).toEqual([
      'content delete --uri content://media/external/images/media',
      'content delete --uri content://media/external/video/media',
      'content delete --uri content://media/external/audio/media',
    ]);
  });

  it('is a command and a flow step', () => {
    expect(toCall(parseArgs(['library', 'clear']))).toEqual({method: 'library', params: {device: undefined, value: 'clear'}});
    expect(validateFlow(parseFlow('library clear\nlibrary add a.jpg'))).toEqual([]);
  });
});
