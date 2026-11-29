// The helper that folds a foldable iPhone simulator (runners/apple/Fold): a small Swift tool for the iOS
// simulator, built with swiftc on first use and cached per source hash and Xcode under ~/Library/Caches/pitbox.
// simctl has no hinge; the simulator's motion inputs, which Xcode's device window drives, do.

import path from 'node:path';
import {run} from '../../util/proc.ts';
import {AppleError} from './error.ts';
import {swiftc, swiftHelper} from './tools.ts';

/** The helper's path, built if this source and Xcode have none yet. */
export const foldTool = swiftHelper({
  dir: 'Fold',
  main: 'fold.swift',
  name: 'fold',
  compile: async (src, out) => {
    // A simulator binary carries its entitlements in a section of its own, not in the signature.
    await swiftc(
      ['-sdk', 'iphonesimulator', 'swiftc', '-O', '-target', `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-ios17.0-simulator`, '-import-objc-header', path.join(src, 'Fold.h'), path.join(src, 'fold.swift'), '-o', out, '-framework', 'IOKit', '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__entitlements', '-Xlinker', path.join(src, 'fold.entitlements')],
      'fold helper',
    );
    const sign = await run('codesign', ['-s', '-', '-f', out], {timeoutMs: 30_000});
    if (sign.code !== 0) throw new AppleError(`fold helper signing failed: ${sign.stderr.trim()}`);
  },
});
