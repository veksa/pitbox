import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {configSchema} from './config/schema.ts';
import {builtinRules} from './doctor/rules.ts';
import {DeviceUi} from './ui/device.ts';
import {unityBuild} from './unity/build.ts';
import {surfaceOf, UnityElements, unityPort, withElements} from './unity/elements.ts';

const APP = 'com.example.app';
const UDID = 'AAAA1111-0000-0000-0000-000000000000';
type Box = [number, number, number, number];

/** An iPhone's tree of a Unity app: a window and a view in it, in points. */
const tree = () => ({
  windows: [{type: 'app', title: 'App', pkg: APP}],
  nodes: [
    {p: -1, w: 0, c: 'Window', b: [0, 0, 400, 800] as Box},
    {p: 0, w: 0, c: 'Other', b: [0, 0, 400, 800] as Box, d: 'a surface', f: 'c'},
  ],
});

const node = (o: object) => ({p: -1, c: 'Button', b: [0, 0, 100, 100] as Box, id: '', t: '', d: '', h: '', f: 'c', z: 1, ...o});

/** The package's side of the port, in Node. */
const standIn = async (answers: Record<string, (q: Record<string, unknown>) => object>, appKeys = false) => {
  const sockets = new Set<net.Socket>();
  const asked: Record<string, unknown>[] = [];
  const server = net.createServer(s => {
    sockets.add(s);
    s.on('error', () => undefined);
    s.on('data', text => {
      for (const line of String(text).split('\n').filter(Boolean)) {
        const q = JSON.parse(line) as Record<string, unknown>;
        asked.push(q);
        const a = q.cmd === 'hello' ? {app: APP, device: UDID, ...answers.hello?.(q)} : answers[q.cmd as string]?.(q);
        if (a) s.write(`${JSON.stringify({id: q.id, ok: true, ...a})}\n`);
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const left: number[] = [];
  const port = (server.address() as net.AddressInfo).port;
  const elements = new UnityElements(APP, {udid: UDID, reach: async () => port, leave: async p => void left.push(p), appKeys});
  return {asked, elements, left, drop: () => sockets.forEach(s => s.destroy()), close: async () => (await elements.close(), sockets.forEach(s => s.destroy()), server.close())};
};

const open: {close: () => Promise<unknown>}[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});
const start = async (answers: Parameters<typeof standIn>[0], appKeys = false) => {
  const s = await standIn(answers, appKeys);
  open.push(s);
  return s;
};

describe('the elements of a Unity app', () => {
  it('counts the port as the package does', () => {
    // The same numbers are in connect/unity/Tests/ScreenfulTests.cs.
    expect(unityPort(APP, '')).toBe(47938);
    expect(unityPort(APP, UDID)).toBe(43422);
    expect(unityPort(APP, UDID, 1)).toBe(43423);
  });

  it('puts them under the surface, in the units of the runner', async () => {
    const {tree: t, surface} = (await surfaceOf(tree(), APP, async () => ({width: 0, height: 0}))) as {tree: ReturnType<typeof tree>; surface: number};
    expect(surface).toBe(1);
    const {tree: out} = withElements(t, surface, [1200, 2400], [node({id: 'start', b: [300, 600, 600, 900]}), node({p: 0, c: 'Text', t: 'Play', f: '', z: 0, b: [330, 630, 570, 870]})]);
    expect(out.nodes[1]).toEqual({p: 0, w: 0, c: 'Other', b: [0, 0, 400, 800]});
    expect(out.nodes.slice(2)).toEqual([
      {p: 1, w: 0, c: 'Button', b: [100, 200, 200, 300], id: 'start', f: 'c', z: 1},
      {p: 2, w: 0, c: 'Text', b: [110, 210, 190, 290], t: 'Play'},
    ]);
  });

  it('give a window with no node of its own a surface as large as the screen', async () => {
    const empty = {windows: [{type: 'app', title: 'App', pkg: APP}], nodes: []};
    const s = await start({tree: () => ({screen: [800, 1600], nodes: [node({id: 'start', b: [0, 0, 400, 400]})]})});
    const out = (await s.elements.around('tree', undefined, async () => empty, async () => ({width: 400, height: 800}))) as ReturnType<typeof tree>;
    expect(out.nodes).toEqual([{p: -1, w: 0, c: 'View', b: [0, 0, 400, 800]}, {p: 0, w: 0, c: 'Button', b: [0, 0, 200, 200], id: 'start', f: 'c', z: 1}]);
  });

  it('are laid over the screen as it is after the app has turned, not as it was', async () => {
    const empty = {windows: [{type: 'app', title: 'App', pkg: APP}], nodes: []};
    let app: [number, number] = [800, 1600];
    let screen = {width: 400, height: 800};
    let measured = 0;
    const s = await start({tree: () => ({screen: app, nodes: [node({id: 'start', b: [0, 0, 400, 400]})]})});
    const surface = async () => {
      const out = (await s.elements.around('tree', undefined, async () => empty, async () => (measured++, screen))) as ReturnType<typeof tree>;
      return out.nodes.map(n => n.b);
    };
    expect(await surface()).toEqual([[0, 0, 400, 800], [0, 0, 200, 200]]);
    await surface();
    expect(measured).toBe(1);
    // The app has turned already, the system tells the old size for one read more.
    app = [1600, 800];
    await surface();
    screen = {width: 800, height: 400};
    expect(await surface()).toEqual([[0, 0, 800, 400], [0, 0, 200, 200]]);
    const after = measured;
    expect(await surface()).toEqual([[0, 0, 800, 400], [0, 0, 200, 200]]);
    expect(measured).toBe(after);
  });

  it('go where a letterboxed window stands, not over all of the screen', async () => {
    const empty = {windows: [{type: 'app', title: 'App', pkg: APP, b: [245, 0, 705, 668] as Box}], nodes: []};
    const s = await start({tree: () => ({screen: [1380, 2004], nodes: [node({id: 'start', b: [0, 0, 690, 1002]})]})});
    const out = (await s.elements.around('tree', undefined, async () => empty, async () => ({width: 950, height: 668}))) as ReturnType<typeof tree>;
    expect(out.nodes.map(n => n.b)).toEqual([[245, 0, 705, 668], [245, 0, 475, 334]]);
  });

  it('stay on the game while its text input has a window of its own over the keyboard', async () => {
    // Android: Unity keeps an empty dialog, a pixel high, right above the keyboard, and it is listed before the game.
    const typing = {
      windows: [{type: 'ime', title: 'Keyboard', pkg: 'com.example.keyboard'}, {type: 'app', title: 'App', pkg: APP}, {type: 'app', title: 'App', pkg: APP}],
      nodes: [{p: -1, w: 0, c: 'View', b: [140, 0, 2400, 1000] as Box}, {p: -1, w: 1, c: 'View', b: [140, 390, 2400, 391] as Box}, {p: -1, w: 2, c: 'View', b: [0, 0, 2400, 1000] as Box}],
    };
    const {surface} = await surfaceOf(typing, APP, async () => ({width: 0, height: 0}));
    expect(surface).toBe(2);
    const {tree: out} = withElements(typing, surface!, [2400, 1000], [node({id: 'send', b: [900, 200, 1500, 300]})]);
    expect(out.nodes[3]).toMatchObject({w: 2, b: [900, 200, 1500, 300], id: 'send'});
  });

  it('leaves the tree of another app, and of a system alert alone, as it is', async () => {
    const s = await start({tree: () => ({screen: [100, 200], nodes: [node({id: 'start'})]})});
    const other = {windows: [{type: 'app', title: 'Settings', pkg: 'com.example.settings'}], nodes: tree().nodes};
    expect(await s.elements.around('tree', undefined, async () => other, async () => ({}))).toBe(other);
    expect(s.asked).toEqual([]);
  });

  it('are pressed, waited for and filled as any other app\'s', async () => {
    let text = '';
    let focused = false;
    const taps: object[] = [];
    const s = await start({
      tree: () => ({screen: [1200, 2400], nodes: [node({id: 'name', c: 'TextField', t: text, f: focused ? 'ceF' : 'ce', b: [300, 600, 600, 900]})]}),
      quiet: () => ({idle: true, busy: false}),
      text: q => ((text = q.text as string), {set: true, limit: 5}),
    });
    const runner = {
      call: async (cmd: string, args?: object) => {
        if (cmd === 'tap') (taps.push({...args}), (focused = true));
        return cmd === 'tree' ? tree() : cmd === 'info' ? {width: 400, height: 800} : cmd === 'idle' ? {idle: true} : {};
      },
      stop: async () => undefined,
      typesIntoFocus: true,
    };
    const ui = new DeviceUi(runner as never, {appQuiet: (q, t) => s.elements.quiet(q, t), around: (c, a, n, call) => s.elements.around(c, a, n, call)});
    const r = await ui.fill('id=name', 'Orange cat');
    expect(text).toBe('Orange cat');
    expect(taps).toMatchObject([{x: 150, y: 250}]);
    expect(r.note).toContain('no more than 5');
    expect(s.asked.find(q => q.cmd === 'text')).toMatchObject({text: 'Orange cat', append: false, bounds: [300, 600, 600, 900]});
  });

  it('close the keyboard of their field by return and back where the system cannot reach it', async () => {
    let hasKeyboard = true;
    const make = (appKeys: boolean) =>
      start({tree: () => ({screen: [400, 800], nodes: [node({id: 'code', c: 'TextField', f: 'ceF'})]}), done: () => ({set: hasKeyboard})}, appKeys);
    const press = async (s: Awaited<ReturnType<typeof make>>, code: number) => {
      let passed = false;
      await s.elements.around('tree', undefined, async () => tree(), async () => ({}));
      await s.elements.around('key', {code}, async () => ((passed = true), {}), async () => ({}));
      return passed;
    };
    const simulator = await make(true);
    expect(await press(simulator, 66)).toBe(false);
    expect(await press(simulator, 4)).toBe(false);
    expect(simulator.asked.filter(q => q.cmd === 'done').map(q => q.submit)).toEqual([true, false]);
    hasKeyboard = false;
    expect(await press(simulator, 4)).toBe(true);
    hasKeyboard = true;
    const emulator = await make(false);
    expect(await press(emulator, 66)).toBe(true);
    expect(emulator.asked.some(q => q.cmd === 'done')).toBe(false);
  });

  it('say why they are not seen when the app does not answer, or is another one', async () => {
    const s = await start({hello: () => ({app: 'com.example.other'})});
    const out = (await s.elements.around('tree', undefined, async () => tree(), async () => ({}))) as ReturnType<typeof tree>;
    expect(out.nodes).toHaveLength(2);
    expect(out.nodes[1]!.d).toContain("pitbox's Unity package");
    expect(await s.elements.quiet(100, 100)).toBeUndefined();
    expect(s.left.length).toBeGreaterThan(0);
  });

  it('are waited for while an app that has shown them stalls, and once only', async () => {
    let stalled = false;
    const s = await start({tree: () => (stalled ? undefined! : {screen: [400, 800], nodes: [node({id: 'home'})]})});
    const look = async () => ((await s.elements.around('tree', undefined, async () => tree(), async () => ({}))) as ReturnType<typeof tree>).nodes;
    expect(await look()).toHaveLength(3);
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
    try {
      stalled = true;
      const first = look();
      await vi.waitFor(() => expect(s.asked.filter(q => q.cmd === 'tree')).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await first)[1]!.d).toContain('no answer to tree in 10000 ms');
      const second = look();
      await vi.waitFor(() => expect(s.asked.filter(q => q.cmd === 'tree')).toHaveLength(3));
      await vi.advanceTimersByTimeAsync(1500);
      expect((await second)[1]!.d).toContain('no answer to tree in 1500 ms');
    } finally {
      vi.useRealTimers();
    }
    expect(s.elements.stalls(0).map(x => x.ms)).toEqual([10_000]);
    stalled = false;
    expect(await look()).toHaveLength(3);
  });

  it('are read again from an app that was started again', async () => {
    const s = await start({tree: () => ({screen: [400, 800], nodes: [node({id: 'start'})]})});
    const look = async () => ((await s.elements.around('tree', undefined, async () => tree(), async () => ({}))) as ReturnType<typeof tree>).nodes.length;
    expect(await look()).toBe(3);
    s.drop();
    await new Promise(r => setTimeout(r, 50));
    expect(await look()).toBe(3);
  });

  it('cannot tell whether a paused app is quiet: a system screen is over it', async () => {
    const s = await start({quiet: () => ({idle: true, busy: false, paused: true})});
    expect(await s.elements.quiet(100, 1000)).toBeUndefined();
  });

  it('reports the exceptions nobody caught, by the host\'s clock, each read once', async () => {
    const late = 60_000;
    const lines = [{n: 1, l: 'log', m: 'hello', stack: '', at: Date.now() - late}, {n: 2, l: 'exception', m: 'NullReferenceException: x', stack: 'Game.Play ()\nGame.Update ()\n', at: Date.now() - late}];
    const s = await start({log: q => ({now: Date.now() - late, lines: lines.filter(l => l.n > (q.since as number))})});
    const before = Date.now() - 1000;
    const want = [{kind: 'js-error', summary: 'NullReferenceException: x', lines: ['Game.Play ()', 'Game.Update ()']}];
    expect(await s.elements.errors(before)).toMatchObject(want);
    expect(await s.elements.errors(before)).toMatchObject(want);
    expect(s.asked.filter(q => q.cmd === 'log').map(q => q.since)).toEqual([0, 2]);
    expect(await s.elements.errors(Date.now() + 1000)).toEqual([]);
  });
});

describe('the build of a Unity project', () => {
  const project = (manifest: object = {dependencies: {'dev.pitbox.connect': 'file:../../packages/connect'}}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-unity-'));
    for (const d of ['game/Packages', 'game/ProjectSettings', 'packages/connect', 'editors/6000.0.1f1']) fs.mkdirSync(path.join(root, d), {recursive: true});
    fs.writeFileSync(path.join(root, 'game/Packages/manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, 'game/ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: 6000.0.1f1\nm_EditorVersionWithRevision: 6000.0.1f1 (abc)\n');
    fs.writeFileSync(path.join(root, 'packages/connect/package.json'), '{}');
    open.push({close: async () => fs.rmSync(root, {recursive: true, force: true})});
    return root;
  };
  const config = (root: string) => configSchema.parse({
    unity: {
      project: 'game', cli: 'unity', editors: path.join(root, 'editors'),
      build: {
        ios: {method: 'MyGame.Builder.ExportIosSimulator', output: 'game/Build/iOSSimulator', env: ['GAME_*']},
        android: {method: 'MyGame.Builder.ExportAndroid', output: 'game/Build/Android'},
      },
    },
  });

  it('writes the platform\'s project from the command line and builds it', () => {
    const root = project();
    const ios = unityBuild(config(root), root, 'ios')!;
    expect(ios.command).toContain('unity run "$PWD/game" -- -buildTarget iOS -executeMethod MyGame.Builder.ExportIosSimulator && xcodebuild -project "game/Build/iOSSimulator/Unity-iPhone.xcodeproj"');
    expect(ios).toMatchObject({output: '.pitbox/unity/App.app', inputs: ['game/Assets/**', 'game/Packages/**', 'game/ProjectSettings/**'], files: ['packages/connect'], env: ['GAME_*']});
    // The same in every checkout: they share the cache of builds.
    expect(ios.command).not.toContain(`${root}/game`);
    const android = unityBuild(config(root), root, 'android')!;
    expect(android.command).toContain('editors/6000.0.1f1/PlaybackEngines/AndroidPlayer/OpenJDK');
    expect(android.output).toBe('game/Build/Android/launcher/build/outputs/apk/debug/launcher-debug.apk');
  });

  it('is nobody\'s without `unity`, and names a folder that is no project', () => {
    expect(unityBuild(configSchema.parse({}), '/', 'ios')).toBeUndefined();
    expect(() => unityBuild(configSchema.parse({unity: {project: 'nowhere', build: {ios: {method: 'A.B', output: 'x'}}}}), '/', 'ios')).toThrow(/no Unity project/);
    expect(() => configSchema.parse({unity: {project: 'game', build: {ios: {method: 'A; rm', output: 'x'}}}})).toThrow();
  });

  it('is looked over by doctor: the package, where it is, and the Editor', async () => {
    const rule = builtinRules.find(r => r.id === 'unity')!;
    const check = async (root: string) => (await rule.check({root, config: config(root)} as never)).map(f => f.message);
    expect(await check(project())).toEqual([]);
    expect(await check(project({dependencies: {}}))).toEqual([expect.stringContaining('one surface with nothing on it')]);
    expect(await check(project({dependencies: {'dev.pitbox.connect': 'file:../../gone'}}))).toEqual([expect.stringContaining('is not at file:../../gone')]);
    const root = project();
    fs.rmSync(path.join(root, 'editors/6000.0.1f1'), {recursive: true});
    expect(await check(root)).toEqual([expect.stringContaining('the Editor 6000.0.1f1')]);
  });
});
