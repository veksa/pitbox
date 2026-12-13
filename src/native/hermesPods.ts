// The Hermes binary a CocoaPods install of React Native keeps in `Pods/hermes-engine`, swapped between its Debug and
// Release builds by a build phase of the `hermes-engine` pod (React Native's `replace_hermes_version.js`). That phase
// records the build it put there in `Pods/hermes-engine/.last_build_configuration`; with no record it assumes the
// Debug one is in place and leaves it for a Debug build. A Pods folder that holds the Release Hermes without the record
// then fails a Debug build at link time (the debugger's CDP symbols are only in the Debug Hermes). Only files on disk
// are read: no framework is loaded.

import fs from 'node:fs';
import path from 'node:path';

/** The record of the Hermes build in place, relative to the Pods folder. */
export const HERMES_MARKER = path.join('hermes-engine', '.last_build_configuration');

/**
 * The Xcode configuration a build command makes: its `-configuration`, else the `<Configuration>-<platform>` folder of
 * its output (`Debug-iphonesimulator`). Undefined when neither says.
 */
export const xcodeConfiguration = (spec: {command: string; output: string}): string | undefined =>
  /(?:^|\s)-configuration\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(spec.command)?.slice(1).find(Boolean) ??
  /(?:^|[\\/])([^\\/]+)-(?:iphone|appletv|watch|xr)(?:simulator|os)(?:[\\/]|$)/.exec(spec.output)?.[1];

/** The Pods folders an iOS build of the project may use: `ios/Pods` (React Native) and `Pods` at the root. */
const podsFolders = (root: string) => [path.join(root, 'ios', 'Pods'), path.join(root, 'Pods')];

/**
 * Before a Debug build: a `hermes-engine` pod with no record of the Hermes build in place, and the Debug tarball to
 * extract, gets `Release` recorded, so the pod's build phase extracts the Debug Hermes again — seconds when it already
 * was the Debug one, and the right binary when it was the Release one. A record that exists is never touched. Returns
 * what was done, for the log; undefined when nothing was.
 */
export const recordUnknownHermes = (root: string): string | undefined => {
  for (const pods of podsFolders(root)) {
    if (!fs.statSync(path.join(pods, 'hermes-engine'), {throwIfNoEntry: false})?.isDirectory()) continue;
    const marker = path.join(pods, HERMES_MARKER);
    if (fs.existsSync(marker)) continue;
    const artifacts = path.join(pods, 'hermes-engine-artifacts');
    let tarballs: string[];
    try {
      tarballs = fs.readdirSync(artifacts).filter(f => /^hermes-ios-.+-debug\.tar\.gz$/.test(f));
    } catch {
      continue;
    }
    if (!tarballs.length) continue;
    fs.writeFileSync(marker, 'Release');
    return `hermes: ${path.relative(root, marker)} was missing, so the pod's build phase would keep whichever Hermes is in ${path.relative(root, path.dirname(marker))} (a Release one fails a Debug build's link): recorded Release, so this Debug build extracts the Debug Hermes again`;
  }
  return undefined;
};
