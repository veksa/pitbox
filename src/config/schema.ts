// The project config: what the stand consists of and how pitbox should treat the app.

import {z} from 'zod';

const env = z.record(z.string(), z.string());
const ports = z.union([z.number().int().positive(), z.array(z.number().int().positive())]);

/**
 * A health probe:
 * - `http://…` / `https://…` — any answer below 500;
 * - `tcp:3000` or `tcp:host:3000` — the port accepts a connection;
 * - `docker:<container>` — the container is running (and healthy, when it has a health check);
 * - `compose:<project>` — every container of the compose project is (a finished job with exit 0 aside);
 * - `cmd:<command>` — the command exits with 0.
 */
const probe = z.string().regex(/^(https?:\/\/|tcp:|docker:|compose:|cmd:)/, 'probe must start with http(s)://, tcp:, docker:, compose: or cmd:');

export const serviceSchema = z.object({
  description: z.string().optional(),
  /** Command that starts the service in the foreground. Omit for something pitbox only watches. */
  start: z.string().optional(),
  /** Command that stops it, for services started detached (for example `docker compose stop db`). */
  stop: z.string().optional(),
  cwd: z.string().optional(),
  env: env.optional(),
  health: probe.optional(),
  /** Host ports the device must reach (forwarded to Android devices automatically). */
  expose: ports.optional(),
  dependsOn: z.array(z.string()).optional(),
  /** Seconds to wait for health after starting. */
  startTimeout: z.number().positive().optional(),
  /** Started by a bare `up`. Default true. */
  autostart: z.boolean().optional(),
});

export const actorSchema = z.object({
  description: z.string().optional(),
  /** Command for one actor instance; `{name}` and `{port}` are filled in by pitbox. */
  start: z.string(),
  cwd: z.string().optional(),
  env: env.optional(),
  /** Probe with `{port}`; default `tcp:{port}`. */
  health: z.string().optional(),
  /** Where `actor_call` sends its JSON body. Default `POST /`. */
  call: z.object({method: z.string().optional(), path: z.string().optional()}).optional(),
});

export const toolSchema = z.object({
  description: z.string().optional(),
  /** Command with `{param}` placeholders, values quoted for the shell; `{apple_device}` / `{android_device}` are built in. */
  run: z.string(),
  cwd: z.string().optional(),
  env: env.optional(),
  /**
   * Parameters; every placeholder in `run` must be listed. A description makes one required; `{description,
   * default}` makes it optional: omitted, it is the default (quoted), or nothing at all when there is no default.
   */
  params: z.record(z.string(), z.union([z.string(), z.object({description: z.string(), default: z.string().optional()}).strict()])).optional(),
  timeout: z.number().positive().optional(),
});

/**
 * Built-in placeholders a tool's `run` may use without declaring them: the udid or serial of the device the calling
 * session holds on that platform. A script that calls `simctl` or `adb` itself targets it, never `booted` or the
 * only device adb sees, which may be another session's.
 */
export const DEVICE_PLACEHOLDERS = {apple_device: 'apple', android_device: 'android'} as const;
export type DevicePlaceholder = keyof typeof DEVICE_PLACEHOLDERS;

export const isDevicePlaceholder = (name: string): name is DevicePlaceholder => Object.hasOwn(DEVICE_PLACEHOLDERS, name);

export type ToolParam = {name: string; description: string; optional: boolean; default?: string};

/** A tool's parameters: a plain description is a required one, `{description, default}` an optional one. */
export const toolParams = (tool: ToolConfig): ToolParam[] =>
  Object.entries(tool.params ?? {}).map(([name, p]) => (typeof p === 'string' ? {name, description: p, optional: false} : {name, description: p.description, optional: true, default: p.default}));

export const devserverSchema = z.object({
  /** `metro` (React Native with Metro, Expo included), `rspack` (Re.Pack) or `command` (anything else). */
  adapter: z.enum(['metro', 'rspack', 'command']).optional(),
  /** App directory the bundler runs in. */
  root: z.string().optional(),
  /** Start command; `{port}` is the internal port pitbox gives it. Default `yarn start --port {port}`. */
  start: z.string().optional(),
  /** Port the device talks to (pitbox's proxy). Default 8081. */
  port: z.number().int().positive().optional(),
  /** Port the bundler itself listens on. Default `port + 1`, or `port + 2` when that is React DevTools' 8097. */
  internalPort: z.number().int().positive().optional(),
  /** Where the proxy listens: `127.0.0.1` (default, devices behind adb), `lan` (phones on the network) or an address. */
  host: z.string().optional(),
  env: env.optional(),
  /** Serve the app's main bundle as Hermes bytecode compiled on the host (React Native with Hermes). */
  bytecode: z.boolean().optional(),
  /**
   * Splice pitbox's in-app script into the dev bundle: which bundle runs (freshness), network log and rules,
   * trace headers, in-flight requests for settling. Default on for `metro` and `rspack`.
   */
  inApp: z.boolean().optional(),
  /** Platforms whose main bundle is built ahead of the device asking. Default `['android']`. */
  platforms: z.array(z.enum(['android', 'ios'])).optional(),
  /** Main bundle path for prewarming when it cannot be discovered (`/index.bundle?platform={platform}&dev=true`). */
  bundlePath: z.string().optional(),
  startTimeout: z.number().positive().optional(),
  /**
   * A build with the bundle inside, for a verification pass with no dev server: where each platform's bundle is
   * written (relative to `root`; for `metro` and `rspack` Android defaults to the app's assets), and the command
   * that builds the app around it.
   */
  embed: z
    .object({
      output: z.object({android: z.string().optional(), ios: z.string().optional()}).optional(),
      build: z.string().optional(),
      /** Seconds the build may take. Default 900. */
      timeout: z.number().positive().optional(),
    })
    .optional(),
});

const nativeBuildSchema = z
  .object({
    command: z.string(),
    output: z.string(),
    inputs: z.array(z.string()).optional(),
    /** Seconds the build may take. Default 1800. */
    timeout: z.number().positive().optional(),
    /**
     * Environment variables that are inputs (names or globs on names, `!name` / `!glob` leaves out, `{name, default}`
     * a name with the value it takes when unset): their values are in the fingerprint.
     */
    env: z
      .array(z.union([z.string(), z.object({name: z.string().regex(/^\w+$/, 'a plain variable name'), default: z.string().optional()}).strict()]))
      .optional(),
    /** Run the build with only the declared variables and a toolchain baseline (PATH, HOME, locale, SDK roots…), all from the caller. */
    envStrict: z.boolean().optional(),
    /** Files or folders outside what git lists (absolute, `~/…`, ignored, `$NAME` of `env`) whose content is an input. */
    files: z.array(z.string()).optional(),
    /** Old builds kept: `count` per variant (default 5), unused `days` (default 30), `mb` in all (no limit). */
    keep: z
      .object({count: z.number().int().positive().optional(), days: z.number().positive().optional(), mb: z.number().positive().optional()})
      .strict()
      .optional(),
  })
  .strict();

const unityBuildSchema = nativeBuildSchema.omit({command: true}).extend({
  /** The project's own editor method that writes the platform's project: `MyGame.Editor.Builder.ExportIosSimulator`. */
  method: z.string().regex(/^[\w.]+$/, 'a static method by its full name'),
});

/** A package name or bundle id: what goes into device shell command lines, so nothing a shell would read. */
export const APP_ID = /^[A-Za-z0-9][\w.-]*$/;
const appId = () => z.string().regex(APP_ID, 'a package name or bundle id (letters, digits, _, - and dots)');

export const configSchema = z.object({
  app: z
    .object({
      android: appId().optional(),
      apple: appId().optional(),
      scheme: z.string().optional(),
      /**
       * Link that points the app at the dev server, for `qr` and for `open` without a target:
       * `{devserver}` (URL-encoded http://host:port), `{host}`, `{port}`. Default: pitbox's own connect link
       * (`pitbox.<android id>://connect?devserver=host:port`), handled by the connect library in debug builds.
       */
      connect: z.string().optional(),
      /**
       * The watch app: what `open`, `stop`, `install`'s checks, `push` and the like take on an Apple Watch simulator
       * or a Wear OS device when no app is named — `{apple: 'com.example.app.watchkitapp', android:
       * 'com.example.app'}`. Without it, `app.apple` / `app.android`. A Wear OS app the Data Layer pairs with the
       * phone has the phone's package, so `android` is needed only for a watch app of its own.
       */
      watch: z.object({apple: appId().optional(), android: appId().optional()}).optional(),
      /**
       * Native builds, made once per fingerprint of their native inputs and kept in a cache every checkout and session
       * of the app shares (`build`): `{android: {command: 'cd android && ./gradlew assembleDebug', output:
       * 'android/app/build/outputs/apk/debug/app-debug.apk'}, ios: {command: 'xcodebuild … build', output:
       * 'build/Build/Products/Debug-iphonesimulator/MyApp.app'}}`. `inputs` (globs; `!glob` excludes) defaults to the
       * platform's folder, manifests, lock files and app config when a dev server serves the JS, else every file git
       * sees. `env` and `files` add variables and files git does not list; `keep` says which old builds stay.
       */
      build: z
        .object({
          android: nativeBuildSchema.optional(),
          ios: nativeBuildSchema.optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * A Unity app: `project` is its folder. With pitbox's Unity package in its development builds (`connect/unity`) the
   * elements Unity draws are seen, found and pressed as any other app's, and the player's log is read from the app
   * itself. `build` makes `pitbox build` run the Editor's command line and xcodebuild or Gradle: `{ios: {method:
   * 'MyGame.Editor.Builder.ExportIosSimulator', output: 'Build/iOSSimulator'}}`, where `output` is the folder the
   * method writes the Xcode or Gradle project into. See docs/unity.md.
   */
  unity: z
    .object({
      project: z.string(),
      build: z.object({android: unityBuildSchema.optional(), ios: unityBuildSchema.optional()}).strict().optional(),
      /** The Unity CLI, as a word of the shell. Default `"$HOME/.unity/bin/unity"`. */
      cli: z.string().optional(),
      /** Where the Editors are, a folder per version. Default Unity Hub's. */
      editors: z.string().optional(),
    })
    .strict()
    .optional(),
  /** Shell for project commands: `bash` (default; Git Bash on Windows), `sh`, `cmd` or a path. */
  shell: z.string().optional(),
  services: z.record(z.string(), serviceSchema).optional(),
  /**
   * The project's own block of 100 local ports, `block … block + 99`, on a machine where several projects' stands
   * run at once: `doctor` (`port-block`) warns about any port the config binds or forwards outside it. `allow` lists
   * ports outside the block the stand may use anyway — another project's stand it calls as a client. React
   * DevTools' 8097 is always allowed.
   */
  ports: z
    .object({
      block: z.number().int().min(1).max(65436),
      allow: z.array(z.number().int().positive()).optional(),
    })
    .strict()
    .optional(),
  /** The JS dev server, run behind pitbox's proxy with a native watcher, prewarming and optional bytecode. */
  devserver: devserverSchema.optional(),
  actors: z.record(z.string(), actorSchema).optional(),
  tools: z.record(z.string(), toolSchema).optional(),
  /**
   * Media: `transcribe` is a command that prints what `{file}` (a 16 kHz mono WAV) says — `expect said "…"`;
   * `loopback` is the Mac's loopback audio device that feeds an iOS simulator's microphone (default BlackHole 2ch).
   */
  media: z.object({transcribe: z.string().optional(), loopback: z.string().optional()}).optional(),
  mocks: z
    .object({
      llm: z
        .object({
          port: z.number().int().positive(),
          /** JSON file or directory of JSON files: `[{match: "regex", reply: "text"}]`. */
          fixtures: z.string().optional(),
          /** Where it listens: 127.0.0.1 by default; `0.0.0.0` for a backend in a container. */
          host: z.string().optional(),
        })
        .optional(),
      /**
       * A stand-in for APNs and FCM that the project's server sends to in its local environment: the same paths
       * and bodies (`/3/device/<token>`, `/v1/projects/<id>/messages:send`, `/push`), delivered to the running
       * simulator or emulator. Port default 4980, on 127.0.0.1 unless `host` says otherwise.
       */
      push: z
        .object({
          port: z.number().int().positive().optional(),
          host: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  android: z
    .object({
      /** Default emulator for `boot`. */
      avd: z.string().optional(),
      /** Boot emulators with audio (default off: `-no-audio`); `mic` feeds the microphone of one that has it. */
      audio: z.boolean().optional(),
      /**
       * The back camera of emulators pitbox boots: `emulated` (the AVD's moving test scene), `virtualscene` (a 3D room
       * with posters), `none`, `webcam0` (the Mac's or PC's own camera: asks for camera access), `image:<file>` or
       * `video:<file>` (a picture or a clip shown to the camera; `camera image|video <file>` swaps it at run time).
       */
      camera: z.string().optional(),
      /**
       * The Wear OS emulator `device action=pair value=watch` pairs with an Android phone: an AVD name or a serial.
       * Without it, a Wear OS emulator this session holds, else the first Wear OS AVD.
       */
      watch: z.string().optional(),
      /**
       * Slim emulators (default true): a boot disables the image's background apps an app under test does not need
       * (YouTube, Maps, Gmail, the Google app, assistants…) once per AVD, and a headless one renders on the Mac's GPU.
       * `false` boots stock and enables again what pitbox disabled. `{keep: [...], disable: [...]}` tunes the list;
       * `animations: true` keeps the window, transition and animator animations on, which the boot otherwise turns off.
       */
      slim: z.union([z.boolean(), z.object({keep: z.array(z.string()).optional(), disable: z.array(z.string()).optional(), animations: z.boolean().optional()}).strict()]).optional(),
      /**
       * Warm templates (default true): an AVD copy pitbox makes for a session (another holds the AVD asked for) is a
       * clone of a template of that AVD — booted once until quiet, a snapshot saved, shut down — and starts from the
       * snapshot in seconds instead of a first boot. The first copy of an AVD is made as before, and its template made
       * in the background. The AVDs themselves always boot cold: their data is every project's.
       */
      templates: z.boolean().optional(),
      /** Extra host ports to forward besides the services' `expose`. */
      reverse: z.array(z.number().int().positive()).optional(),
      /**
       * How exposed ports reach devices: `reverse` (adb reverse), `relay` (pitbox runner on the emulator pipes to
       * the host alias 10.0.2.2), `auto` (default: adb reverse, switching an emulator to the relay when its forwards
       * stop carrying data).
       */
      forward: z.enum(['auto', 'reverse', 'relay']).optional(),
    })
    .optional(),
  apple: z
    .object({
      /** Default simulator for `boot`: a name (`iPhone 17`) or a udid. */
      simulator: z.string().optional(),
      /**
       * The watch `device action=pair value=watch` pairs with the phone: a simulator name (`Apple Watch Series 11
       * (46mm)`) or a udid. Without it, any free watch simulator.
       */
      watch: z.string().optional(),
      /** Boot simulators with sound (default off: volume 0, so apps play and nothing is heard); the microphone works either way. */
      audio: z.boolean().optional(),
      /**
       * A Mac that serves its simulators (`pitbox serve-devices` there): `http://mac.example.test:7700`. The
       * token goes in PITBOX_REMOTE_TOKEN (or `token`, kept out of version control).
       */
      remote: z.string().optional(),
      token: z.string().optional(),
      /**
       * Slim simulators (default true; iPhone and iPad on iOS 18.5+): a boot from shut down disables launchd daemons an
       * app under test does not need (Siri and Apple Intelligence, Spotlight, Mail, Screen Time, News, posters…).
       * `false` boots stock and puts back what pitbox disabled. `{keep: [...], disable: [...]}` takes launchd labels and the group `widgets` (widgets and Live Activities, on by default).
       */
      slim: z.union([z.boolean(), z.object({keep: z.array(z.string()).optional(), disable: z.array(z.string()).optional()}).strict()]).optional(),
      /**
       * Warm templates (default true): a simulator pitbox creates for a session (another holds the one asked for) is a
       * clone of a template of its model and runtime — booted once until quiet, then shut down — so it skips the busy
       * first boot. The first one made for a model is created as before, and its template made in the background.
       */
      templates: z.boolean().optional(),
      /**
       * Language and region of the simulators pitbox creates (session copies, templates): `en-US` (default), `fr-FR`;
       * `system` keeps the Mac's. Set before their first boot, with the keyboard's "Slide to Type" introduction
       * marked as shown. A simulator of yours is left as it is (`settings locale=` changes it).
       */
      locale: z.string().regex(/^(system|[a-z]{2,3}([-_][A-Za-z]{4})?([-_]([A-Z]{2}|\d{3}))?)$/, 'a locale like en-US, or system').optional(),
      /**
       * The Apple Development team (`ABCDE12345`) that signs the runner for a physical iPhone or iPad. Without it, the
       * only team with a development certificate in the keychain; a free Personal Team works.
       */
      team: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
    })
    .optional(),
  /**
   * Device leases (several sessions on one machine): every device this project's daemon drives is leased to it, and
   * a device another session holds is never touched.
   */
  devices: z
    .object({
      /** Shut down the devices this daemon booted when it gives them back (`device release`, `down`, daemon stop). Default true. */
      shutdownOnRelease: z.boolean().optional(),
      /** Delete the simulators pitbox created for this session (`<name> (pitbox N)`) when it gives them back. Default true. */
      deleteCreated: z.boolean().optional(),
      /**
       * When `boot` makes a twin (`<name> (pitbox N)`, `<avd>_pitbox_N`) of the device it is asked for: `busy` (the
       * default) only when another session holds the device or it runs with no lease; `always` also when it is free,
       * so this project never boots, installs on or changes the device itself (a shared base someone else installed
       * a build on). `boot --twin`, `device action=boot twin=true` or `PITBOX_TWIN=always` in the caller's environment
       * ask for one boot.
       */
      twin: z.enum(['busy', 'always']).optional(),
      /**
       * Clear a simulator twin `boot` takes again (one pitbox created, shut down and held by nobody: another
       * session's or an earlier run's), so the session starts from no app's state: every app taken off with its
       * data, app group and privacy grants, its notification answer forgotten, the keychain reset. A simulator pitbox did not create is then never
       * taken as a twin. Never the named device. Default false; `boot --clear-twin`, `device action=boot
       * clearTwin=true` for one boot.
       */
      clearTwin: z.boolean().optional(),
    })
    .optional(),
  /**
   * Web apps, driven in a browser through Playwright as devices named `web:<name>` (`web` alone when there is
   * one): `{admin: {url: 'http://localhost:3200'}}`.
   */
  web: z
    .record(
      z.string().regex(/^[\w-]+$/, 'a web app name: letters, digits, - and _'),
      z.object({
        url: z.string().url(),
        /** Window as `WxH` in CSS pixels; default 1440x900. */
        viewport: z.string().regex(/^\d+x\d+$/).optional(),
        browser: z.enum(['chromium', 'firefox', 'webkit']).optional(),
        /** A browser the machine has instead of Playwright's: `chrome`, `msedge`. */
        channel: z.string().optional(),
        headed: z.boolean().optional(),
        scale: z.number().positive().optional(),
        /** A Playwright device preset (`iPhone 15`, `Pixel 7`): viewport, scale, user agent, touch, mobile. */
        device: z.string().optional(),
        /** A mobile browser: the page's meta viewport is honoured. */
        mobile: z.boolean().optional(),
        /** Touch input: taps, long presses and swipes reach the page as touch events. */
        touch: z.boolean().optional(),
        userAgent: z.string().optional(),
        /**
         * How `alert()`, `confirm()`, `prompt()` and leave-page dialogs are answered: `dismiss` (the default) or
         * `accept`; `settings dialogs=accept` changes it at run time. Each answered dialog is told in the action's note.
         */
        dialogs: z.enum(['accept', 'dismiss']).optional(),
      }),
    )
    .optional(),
  /**
   * Native apps on this Mac, driven through the Accessibility API as devices named `mac:<name>` (`mac` alone when
   * there is one): `{main: {app: 'com.example.app', path: './build/MyApp.app'}}`.
   */
  mac: z
    .record(
      z.string().regex(/^[\w-]+$/, 'a Mac app name: letters, digits, - and _'),
      z.object({
        /** The app's bundle id. */
        app: z.string().min(1),
        /** The built .app that `open` starts; without it the app is found by its bundle id. */
        path: z.string().optional(),
        /** The window to read and drive: a title or part of one, `#2`, or `front` (the default, the one in front). */
        window: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * Named states. The backend side: `postgres` dumps the app's schemas and on restore drops them and makes them again
   * in one transaction; `redis` is emptied after a restore; `save` and `restore` are the project's own commands
   * (`{name}`, `{file}` — a file under .pitbox/states), run after the built-in ones. `migrate` runs after every
   * backend restore, so a dump older than the code gets the migrations added since it was taken. The device side is
   * an emulator snapshot or the app's data, taken by pitbox.
   */
  states: z
    .object({
      postgres: z
        .object({
          container: z.string().min(1).optional(),
          url: z.string().min(1).optional(),
          user: z.string().min(1).optional(),
          database: z.string().min(1).optional(),
          schemas: z.array(z.string().min(1)).min(1, 'name the app\'s schemas: they are what a restore drops'),
          extensions: z.array(z.string().min(1)).optional(),
        })
        .refine(p => !!p.container !== !!p.url, 'states.postgres takes a container or a url, one of them')
        .refine(p => !p.url || (!p.user && !p.database), 'states.postgres.url carries the user and the database itself')
        .optional(),
      redis: z
        .object({container: z.string().min(1).optional(), url: z.string().min(1).optional()})
        .refine(r => !!r.container !== !!r.url, 'states.redis takes a container or a url, one of them')
        .optional(),
      save: z.string().optional(),
      restore: z.string().optional(),
      migrate: z.string().optional(),
    })
    .optional(),
  /**
   * Variants for `matrix`: every combination runs the flow once, with screenshots and visual baselines kept
   * per variant. Devices are serials or AVD names.
   */
  matrix: z
    .object({
      fontScale: z.array(z.number()).optional(),
      dark: z.array(z.boolean()).optional(),
      locale: z.array(z.string()).optional(),
      devices: z.array(z.string()).optional(),
    })
    .optional(),
  /** Directory of visual baselines (`visual <name>`). Default `visual`. */
  visual: z.string().optional(),
  /** Directory of `.flow` files. Default `flows`. */
  flows: z.string().optional(),
  /** Deep link templates for `goto`: `{item: 'myapp://item/{id}'}`. */
  routes: z.record(z.string(), z.string()).optional(),
  /** Flow that signs a user in for `as <user>`; it gets `${user}`. */
  signIn: z.string().optional(),
  /** Named documents for `docs`: `{check: 'CHECK.md'}`. */
  docs: z.record(z.string(), z.string()).optional(),
  /** Module whose default export is an array of extra doctor rules. */
  doctor: z.string().optional(),
});

export type ServiceConfig = z.infer<typeof serviceSchema>;
export type DevserverConfig = z.infer<typeof devserverSchema>;
export type ActorConfig = z.infer<typeof actorSchema>;
export type ToolConfig = z.infer<typeof toolSchema>;
export type PitboxConfig = z.infer<typeof configSchema>;
export type UnityConfig = NonNullable<PitboxConfig['unity']>;

/** Identity helper that gives a config file type checking and completion. */
export const defineConfig = (config: PitboxConfig): PitboxConfig => config;

export const asArray = (value: number | number[] | undefined): number[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** Every host port the device side needs, deduplicated. */
export const exposedPorts = (config: PitboxConfig): number[] => {
  const all = [
    ...Object.values(config.services ?? {}).flatMap(s => asArray(s.expose)),
    ...(config.devserver ? [config.devserver.port ?? 8081] : []),
    ...(config.android?.reverse ?? []),
    ...(config.mocks?.llm ? [config.mocks.llm.port] : []),
  ];
  return [...new Set(all)].sort((a, b) => a - b);
};
