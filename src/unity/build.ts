// Builds of a Unity project: the Editor, from its command line, writes an Xcode or a Gradle project through a method of
// the project's own, and xcodebuild or Unity's own Gradle makes the app of it. As any native build it is made once per
// fingerprint of its inputs (src/native/builds.ts), so an unchanged project costs seconds.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {PitboxConfig, UnityConfig} from '../config/schema.ts';
import type {NativeBuildSpec, NativePlatform} from '../native/builds.ts';
import type {Rule} from '../doctor/types.ts';

const PACKAGE = 'dev.pitbox.connect';
const APK = 'launcher/build/outputs/apk/debug/launcher-debug.apk';
const IOS = '.pitbox/unity';

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);

/** The version of the Editor the project is made in. */
const editorVersion = (project: string) => /^m_EditorVersion: (\S+)/m.exec(read(path.join(project, 'ProjectSettings/ProjectVersion.txt')) ?? '')?.[1];

const packages = (project: string): Record<string, string> => (JSON.parse(read(path.join(project, 'Packages/manifest.json')) ?? '{}') as {dependencies?: Record<string, string>}).dependencies ?? {};

const editorsOf = (unity: UnityConfig) => unity.editors ?? '/Applications/Unity/Hub/Editor';

/** The packages the manifest takes from folders, relative to the root: inputs of the build that git may not list. */
const localPackages = (root: string, project: string): string[] =>
  Object.values(packages(path.join(root, project)))
    .filter(v => v.startsWith('file:'))
    // With `/` on every system, like the build's inputs: the cache key is the same on Windows.
    .map(v => path.relative(root, path.resolve(root, project, 'Packages', v.slice(5))).split(path.sep).join('/'))
    .sort();

/** The build of a platform a config's `unity` describes; undefined when it describes none. */
export const unityBuild = (config: PitboxConfig, root: string, platform: NativePlatform): NativeBuildSpec | undefined => {
  const unity = config.unity;
  const build = unity?.build?.[platform];
  if (!unity || !build) return undefined;
  const {method, output, inputs, files, ...rest} = build;
  const project = unity.project;
  const version = editorVersion(path.join(root, project));
  if (!version) throw new Error(`unity.project: no Unity project in ${path.join(root, project)} (ProjectSettings/ProjectVersion.txt)`);
  // A full path: the CLI takes a bare name for a project of its own list, which may be another checkout.
  const write = (target: string) => `${unity.cli ?? '"$HOME/.unity/bin/unity"'} run "$PWD/${project}" -- -buildTarget ${target} -executeMethod ${method}`;
  const player = `${editorsOf(unity)}/${version}/PlaybackEngines/AndroidPlayer`;
  const command =
    platform === 'ios'
      ? [
          write('iOS'),
          // Signed ad hoc: an app with no signature at all has no keychain on a simulator.
          `xcodebuild -project "${output}/Unity-iPhone.xcodeproj" -scheme Unity-iPhone -configuration Release -sdk iphonesimulator -destination "generic/platform=iOS Simulator" -derivedDataPath ${IOS}/DerivedData CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= build`,
          `rm -rf ${IOS}/App.app`,
          `cp -cR ${IOS}/DerivedData/Build/Products/Release-iphonesimulator/*.app ${IOS}/App.app`,
        ].join(' && ')
      : [
          write('Android'),
          `cd "${output}"`,
          `JAVA_HOME="${player}/OpenJDK" "${player}/OpenJDK/bin/java" -cp "$(echo "${player}"/Tools/gradle/lib/gradle-launcher-*.jar)" org.gradle.launcher.GradleMain --no-daemon --console=plain :launcher:assembleDebug`,
        ].join(' && ');
  return {
    ...rest,
    command,
    output: platform === 'ios' ? `${IOS}/App.app` : `${output}/${APK}`,
    inputs: inputs ?? ['Assets', 'Packages', 'ProjectSettings'].map(d => path.posix.join(project, d, '**')),
    files: [...localPackages(root, project), ...(files ?? [])],
  };
};

/** What fails with no word of the reason: a build Unity cannot start, an app whose screen stays one blank surface. */
export const unityRule: Rule = {
  id: 'unity',
  title: 'the Unity project builds and shows its elements',
  check: async ({root, config}) => {
    const unity = config.unity;
    if (!unity) return [];
    const finding = (message: string, hint: string) => ({rule: 'unity', severity: 'warn' as const, message, hint});
    const project = path.join(root, unity.project);
    const version = editorVersion(project);
    if (!version) return [{...finding(`no Unity project in ${project}`, 'unity.project is the folder with Assets/ and ProjectSettings/, relative to the config'), severity: 'error' as const}];
    const out = [];
    if (unity.build) {
      if (!unity.cli && !fs.existsSync(path.join(os.homedir(), '.unity/bin/unity'))) out.push(finding('the Unity CLI is not in ~/.unity/bin', 'install it, or name another command in unity.cli'));
      if (!fs.existsSync(path.join(editorsOf(unity), version))) out.push(finding(`the Editor ${version} of the project is not in ${editorsOf(unity)}`, 'install it in Unity Hub, or name the folder in unity.editors'));
    }
    const from = packages(project)[PACKAGE];
    if (!from) out.push(finding(`${PACKAGE} is not in Packages/manifest.json: the app's screen is one surface with nothing on it`, 'docs/unity.md'));
    else if (from.startsWith('file:') && !fs.existsSync(path.resolve(project, 'Packages', from.slice(5), 'package.json'))) out.push(finding(`${PACKAGE} is not at ${from}: Unity stops at it before it compiles anything`, 'install the packages (npm, yarn) that bring it'));
    return out;
  },
};
