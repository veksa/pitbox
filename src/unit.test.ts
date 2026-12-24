import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, it, vi} from 'vitest';
import {checkFlags, failed, parseArgs, standStop, toCall} from './cli.ts';
import {bool, num} from './daemon/engine.ts';
import {loadConfig} from './config/load.ts';
import {configSchema, exposedPorts} from './config/schema.ts';
import {grep, headings, lineRange, section, toc} from './docs/docs.ts';
import {AndroidDriver, CONNECT_PREFS, isUnresolvedLink, mergeConnectPrefs} from './drivers/android/driver.ts';
import {deadTree, instrumentCommand} from './drivers/android/runner.ts';
import {shownPath} from './format.ts';
import {composeTarget, fileStack, parseInspect, stackVerdict, type ComposeContainer} from './stand/compose.ts';
import {parseProbe, probePort} from './stand/health.ts';
import {orderServices, restartOrder, stopOrder} from './stand/services.ts';
import {fillCommand, quoteArg} from './util/proc.ts';
import {tailLines, templateParams} from './util/text.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-test-'));

describe('config', () => {
  it('loads a TypeScript config from a package without "type": "module" with nothing on stderr', async () => {
    const {spawnSync} = await import('node:child_process');
    const {pathToFileURL} = await import('node:url');
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name": "app"}');
    fs.writeFileSync(path.join(dir, 'pitbox.config.ts'), `export default {app: {android: 'com.example.app'}};`);
    const loader = pathToFileURL(path.resolve('src/config/load.ts')).href;
    const script = `const {loadConfig} = await import(${JSON.stringify(loader)}); const c = await loadConfig({cwd: ${JSON.stringify(dir)}}); console.log(c.config.app.android);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8'});
    expect(r.stdout.trim()).toBe('com.example.app');
    expect(r.stderr).not.toMatch(/MODULE_TYPELESS_PACKAGE_JSON|Reparsing as ES module/);
    // A fresh node that compiles the loader: 20 s and more on a busy Windows runner.
  }, 60_000);

  it('loads a TypeScript config and resolves the state dir next to it', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.ts'), `export default {app: {android: 'com.example.app'}, services: {api: {start: 'node api.js', health: 'tcp:3000', expose: 3000}}};`);
    const loaded = await loadConfig({cwd: dir});
    expect(loaded.config.app?.android).toBe('com.example.app');
    expect(loaded.stateDir).toBe(path.join(dir, '.pitbox'));
  });

  it('rejects a bad probe with the path of the field', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({services: {api: {health: 'localhost:3000'}}}));
    await expect(loadConfig({cwd: dir})).rejects.toThrow(/services\.api\.health/);
  });

  it('rejects a tool placeholder that is not declared', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({tools: {sql: {run: 'psql -c {query}'}}}));
    await expect(loadConfig({cwd: dir})).rejects.toThrow(/missing query/);
  });

  it("keeps the dev server off React DevTools' port", async () => {
    const {defaultInternalPort} = await import('./devserver/devserver.ts');
    expect(defaultInternalPort(8081)).toBe(8082);
    expect(defaultInternalPort(8096)).toBe(8098);
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({devserver: {port: 8097}}));
    await expect(loadConfig({cwd: dir})).rejects.toThrow(/devserver\.port: 8097 is React DevTools' port/);
  });

  it('picks its own ports from PITBOX_PORTS, past one that answers', async () => {
    const {freePort, portAnswers, portRange} = await import('./util/net.ts');
    const net = await import('node:net');
    const taken = net.createServer();
    await new Promise<void>(r => taken.listen(0, '::', () => r()));
    const p = (taken.address() as import('node:net').AddressInfo).port;
    const bindable = (port: number) =>
      new Promise<boolean>(resolve => {
        const probe = net.createServer();
        probe.once('error', () => resolve(false));
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
      });
    try {
      // A range of two whose other port is free: the taken one is never given, wherever the pick starts.
      const other = p > 1024 ? p - 1 : p + 1;
      const range = other < p ? `${other}-${p}` : `${p}-${other}`;
      // The neighbour may be some other program's on a busy machine: then there is nothing to check here.
      if (await portAnswers(other)) return;
      for (let i = 0; i < 5; i++) {
        const got = await freePort({PITBOX_PORTS: range}).catch(() => undefined);
        // Test files run in parallel and take ephemeral ports too: a neighbour taken meanwhile proves nothing. Nor does
        // one nobody answers on that cannot be bound either (a socket still closing, a range Windows keeps reserved).
        if (got !== other && ((await portAnswers(other)) || !(await bindable(other)))) return;
        expect(got).toBe(other);
      }
      await expect(freePort({PITBOX_PORTS: `${p}-${p}`})).rejects.toThrow(/no free port in PITBOX_PORTS/);
    } finally {
      taken.close();
    }
    expect(() => portRange({PITBOX_PORTS: '9000'})).toThrow(/expected a range/);
    expect(portRange({})).toBeUndefined();
  });

  it('takes the device placeholders as built in and refuses to declare them', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({tools: {fresh: {run: 'simctl install {apple_device} {app}; adb -s {android_device} shell true', params: {app: 'app path'}}}}));
    expect((await loadConfig({cwd: dir})).config.tools?.fresh?.params).toEqual({app: 'app path'});
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({tools: {fresh: {run: 'simctl install {apple_device}', params: {apple_device: 'udid'}}}}));
    await expect(loadConfig({cwd: dir})).rejects.toThrow(/tools\.fresh\.params: apple_device is built in/);
  });

  it('takes optional tool parameters and lists them marked as such', async () => {
    const {formatResult} = await import('./format.ts');
    const {describeTool} = await import('./stand/tools.ts');
    const dir = tmp();
    const tools = {todo: {description: 'open tasks', run: 'todo {area} {platforms}', params: {area: 'which area', platforms: {description: 'which platforms', default: 'all'}}}};
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({tools}));
    const {config} = await loadConfig({cwd: dir});
    const listed = Object.entries(config.tools ?? {}).map(([n, t]) => describeTool(n, t));
    expect(formatResult('tools', listed)).toBe('todo(area, platforms?) — open tasks');
  });

  it('collects exposed ports from services, extra reverses and the mock', () => {
    expect(exposedPorts({services: {a: {expose: [3000, 8080]}, b: {expose: 3000}}, android: {reverse: [8097]}, mocks: {llm: {port: 4010}}})).toEqual([3000, 4010, 8080, 8097]);
  });
});

describe('dev server pointer on android', () => {
  it("sets the dev server in the connect library's preferences and keeps the other hosts", () => {
    const xml = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name="api">10.0.2.2:3000</string>\n    <string name="devserver">localhost:8081</string>\n</map>\n`;
    expect(mergeConnectPrefs(xml, {devserver: 'localhost:8081'})).toBeUndefined();
    const next = mergeConnectPrefs(xml, {devserver: 'localhost:9090'})!;
    expect(next).toContain('<string name="api">10.0.2.2:3000</string>');
    expect(next).toContain('<string name="devserver">localhost:9090</string>');
    expect(mergeConnectPrefs('', {devserver: 'localhost:8081'})).toMatch(/^<\?xml[^]*<map>\n {4}<string name="devserver">localhost:8081<\/string>\n<\/map>\n$/);
  });

  it.skipIf(process.platform === 'win32')("writes the preferences through the device's shell as the app, once, and leaves a build run-as refuses alone", async () => {
    const {execFileSync} = await import('node:child_process');
    const dir = tmp();
    const data = path.join(dir, 'data');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(data);
    fs.mkdirSync(bin);
    // run-as as Android has it: the package, then a command run in the app's data directory.
    fs.writeFileSync(path.join(bin, 'run-as'), `#!/bin/sh\n[ -f "${dir}/refuse" ] && { echo "run-as: package not debuggable: $1" >&2; exit 1; }\nshift\ncd "${data}" && exec "$@"\n`, {mode: 0o755});
    const commands: string[] = [];
    const driver = Object.assign(Object.create(AndroidDriver.prototype) as AndroidDriver, {
      shell: async (_serial: string, command: string) => {
        commands.push(command);
        try {
          return execFileSync('/bin/sh', ['-c', command], {encoding: 'utf8', env: {...process.env, PATH: `${bin}:${process.env.PATH}`}, stdio: ['ignore', 'pipe', 'pipe']});
        } catch (e) {
          const out = String((e as {stdout?: string}).stdout ?? '');
          if (out) return out;
          throw e;
        }
      },
    });
    expect(await driver.saveConnectHosts('emulator-5554', 'com.example.app', {devserver: "localhost:8081"})).toBe(true);
    expect(fs.readFileSync(path.join(data, CONNECT_PREFS), 'utf8')).toContain('<string name="devserver">localhost:8081</string>');
    const writes = commands.length;
    expect(await driver.saveConnectHosts('emulator-5554', 'com.example.app', {devserver: 'localhost:8081'})).toBe(false);
    expect(commands.length).toBe(writes + 1);
    fs.writeFileSync(path.join(dir, 'refuse'), '');
    expect(await driver.saveConnectHosts('emulator-5554', 'com.example.app', {devserver: 'localhost:9090'})).toBeUndefined();
  });
});

describe('services order', () => {
  const services = {db: {}, api: {dependsOn: ['db']}, web: {dependsOn: ['api']}};
  it('puts dependencies first', () => {
    expect(orderServices(services, ['web'])).toEqual(['db', 'api', 'web']);
  });
  it('stops dependents first and leaves dependencies running', () => {
    expect(stopOrder(services, ['api'])).toEqual(['web', 'api']);
    expect(stopOrder(services, ['web'])).toEqual(['web']);
  });
  it('restarts the dependents that were running, not the ones that were down', () => {
    expect(restartOrder(services, ['api'], new Set(['db', 'api', 'web']))).toEqual(['api', 'web']);
    expect(restartOrder(services, ['api'], new Set(['db', 'api']))).toEqual(['api']);
    expect(restartOrder(services, ['db'], new Set(['db', 'web']))).toEqual(['db', 'web']);
  });
  it('reports cycles and unknown names', () => {
    expect(() => orderServices({a: {dependsOn: ['b']}, b: {dependsOn: ['a']}}, ['a'])).toThrow(/cycle/);
    expect(() => orderServices(services, ['nope'])).toThrow(/unknown service/);
  });
});

describe('probes', () => {
  it('parses every kind and finds the port', () => {
    expect(parseProbe('tcp:3000')).toEqual({kind: 'tcp', host: '127.0.0.1', port: 3000});
    expect(parseProbe('tcp:10.0.0.2:5432')).toEqual({kind: 'tcp', host: '10.0.0.2', port: 5432});
    expect(parseProbe('docker:db')).toEqual({kind: 'docker', container: 'db'});
    expect(probePort('http://localhost:8081/status')).toBe(8081);
    expect(probePort('docker:db')).toBeUndefined();
    expect(parseProbe('compose:my-stack')).toEqual({kind: 'compose', project: 'my-stack'});
    expect(() => parseProbe('compose:')).toThrow(/bad compose probe/);
  });

  it('take a compose project as healthy only when every container of it is', () => {
    const c = (name: string, state: string, more: Partial<ComposeContainer> = {}): ComposeContainer => ({service: name, name: `stack-${name}-1`, state, exitCode: 0, health: '', job: false, ...more});
    const up = [c('db', 'running', {health: 'healthy'}), c('cache', 'running'), c('migrate', 'exited', {job: true})];
    expect(stackVerdict('stack', up)).toEqual({ok: true, detail: '3 containers up', running: ['db', 'cache'], down: []});
    expect(stackVerdict('stack', [c('db', 'running'), c('cache', 'exited', {exitCode: 137})])).toEqual({ok: false, detail: 'stack-cache-1 exited (137)', running: ['db'], down: ['cache']});
    expect(stackVerdict('stack', [c('db', 'running', {health: 'starting'}), c('api', 'running', {health: 'unhealthy'})]).detail).toBe('stack-db-1 starting, stack-api-1 unhealthy');
    expect(stackVerdict('stack', []).detail).toBe('no containers of compose project stack');
    expect(configSchema.safeParse({services: {stack: {start: 'docker compose up -d', health: 'compose:stack'}}}).success).toBe(true);
  });

  it('take a service stopped with exit 0 for down, and only a real job for finished', () => {
    // `docker compose stop` ends a database or a cache with exit 0: that is a stopped service, not a finished job.
    const stopped = parseInspect(
      [
        '/stack_db\trunning\t0\thealthy\tdb\t\tunless-stopped\thc\t1',
        '/stack_cache\texited\t0\t\tcache\t\tunless-stopped\thc\t1',
        '/stack_init\texited\t0\t\tinit\t\tno\t\t0',
        '/stack_seed\texited\t0\t\tseed\t\tunless-stopped\t\t0',
        '/stack_api\trunning\t0\t\tapi\tseed:service_completed_successfully:false,db:service_healthy:false\tunless-stopped\t\t1',
      ].join('\n'),
    );
    expect(stopped.map(x => [x.name, x.job])).toEqual([['stack_db', false], ['stack_cache', false], ['stack_init', true], ['stack_seed', true], ['stack_api', false]]);
    expect(stackVerdict('stack', stopped)).toMatchObject({ok: false, detail: 'stack_cache stopped', down: ['cache']});
  });

  it('count a service a compose file declares but that has no container as down', () => {
    const config = {
      services: {
        db: {restart: 'unless-stopped', healthcheck: {}, ports: [{}]},
        cache: {restart: 'unless-stopped', ports: [{}]},
        buckets: {depends_on: {db: {condition: 'service_healthy'}}},
      },
    };
    const ps = ['{"Service":"db","Name":"s_db","State":"running","Health":"healthy","ExitCode":0}', '{"Service":"buckets","Name":"s_buckets","State":"exited","Health":"","ExitCode":0}'].join('\n');
    const s = fileStack(config, ps);
    expect(s.declared).toEqual(['db', 'cache', 'buckets']);
    expect(stackVerdict('s', s.containers, s.declared)).toEqual({ok: false, detail: 'cache not created', running: ['db'], down: ['cache']});
    // An older compose prints one JSON array.
    expect(fileStack(config, '[{"Service":"cache","Name":"s_cache","State":"running","ExitCode":0}]').containers.map(x => x.name)).toEqual(['s_cache']);
  });

  it('reads the compose stack a start command brings up', () => {
    expect(composeTarget('docker compose up -d --wait', '/p')).toEqual({cwd: '/p', args: [], services: [], detach: true});
    expect(composeTarget('docker compose -f a.yml -p x up -d --wait-timeout 60 db cache && docker exec x_db true', '/p')).toEqual({cwd: '/p', args: ['-f', 'a.yml', '-p', 'x'], services: ['db', 'cache'], detach: true});
    expect(composeTarget('(docker-compose up -d db) && echo ok', '/p')).toEqual({cwd: '/p', args: [], services: ['db'], detach: true});
    // Attached to its containers unless -d (alone or among short flags), --detach or --wait says otherwise.
    expect(composeTarget('docker compose up', '/p')?.detach).toBe(false);
    expect(composeTarget('docker compose up --wait-timeout 60 db', '/p')?.detach).toBe(false);
    expect(composeTarget('docker compose up -Vd db', '/p')).toMatchObject({detach: true, services: ['db']});
    expect(composeTarget('docker compose up --detach', '/p')?.detach).toBe(true);
    expect(composeTarget('docker compose up --wait', '/p')?.detach).toBe(true);
    expect(composeTarget('docker compose ps && yarn start', '/p')).toBeUndefined();
    expect(composeTarget('yarn start', '/p')).toBeUndefined();
    expect(composeTarget(undefined, '/p')).toBeUndefined();
  });
});

describe('templates and quoting', () => {
  it('quotes values for bash and cmd', () => {
    expect(quoteArg('plain-value_1', 'bash')).toBe('plain-value_1');
    expect(quoteArg(`it's {"a": 1}`, 'bash')).toBe(`'it'\\''s {"a": 1}'`);
    expect(quoteArg('a b', 'cmd')).toBe('"a b"');
  });
  it('fills placeholders and refuses missing ones', () => {
    expect(fillCommand('call {req} {json}', {req: 'Ping', json: '{}'}, 'sh')).toBe("call Ping '{}'");
    expect(() => fillCommand('x {y}', {}, 'sh')).toThrow(/missing parameter/);
    expect(templateParams('a {x} {y} {x}')).toEqual(['x', 'y']);
  });
  it('tails and filters lines', () => {
    expect(tailLines('a\nb\nERROR c\nd\n', 2)).toEqual(['ERROR c', 'd']);
    expect(tailLines('a\nERROR b\nc\nerror d', 5, 'error')).toEqual(['ERROR b', 'error d']);
  });
});

describe('docs', () => {
  const doc = ['# Plan', 'intro', '## Setup', 'install it', '### Windows', 'use bash', '## Run', 'start it', '```', '# not a heading', '```'].join('\n');
  it('lists headings outside code fences', () => {
    expect(headings(doc).map(h => h.text)).toEqual(['Plan', 'Setup', 'Windows', 'Run']);
    expect(toc(doc, 2)).toHaveLength(3);
  });
  it('returns a section with its subsections', () => {
    expect(section(doc, 'setup')).toEqual(['## Setup', 'install it', '### Windows', 'use bash']);
    expect(() => section(doc, 'deploy')).toThrow(/no heading/);
  });
  it('greps with line numbers and context', () => {
    expect(grep(doc, 'bash')).toEqual(['    6: use bash']);
    expect(grep(doc, 'bash', 1)).toEqual(['    5- ### Windows', '    6: use bash', '    7- ## Run']);
    expect(lineRange(doc, 2, 3)).toEqual(['    2  intro', '    3  ## Setup']);
  });
});

describe('cli', () => {
  it('exits non-zero on a failed verdict', () => {
    expect(failed('run', {ok: false, steps: 0, ms: 0})).toBe(true);
    expect(failed('run', {ok: true, steps: 3, ms: 10})).toBe(false);
    expect(failed('as', {ok: false})).toBe(true);
    expect(failed('matrix', {results: [{ok: true}, {ok: false}]})).toBe(true);
    expect(failed('matrix', {results: [{ok: true}]})).toBe(false);
    expect(failed('up', {services: [{status: 'failed'}]})).toBe(true);
    // A suite with a failed flow and a project tool that failed fail the command too, or CI goes green.
    expect(failed('suite', {results: [{ok: true}, {ok: false}], ms: 1})).toBe(true);
    expect(failed('suite', {results: [{ok: true}], ms: 1})).toBe(false);
    expect(failed('tool', {code: 2, output: '', ms: 1, timedOut: false})).toBe(true);
    expect(failed('tool', {code: null, output: '', ms: 1, timedOut: true})).toBe(true);
    expect(failed('tool', {code: 0, output: '', ms: 1, timedOut: false})).toBe(false);
    expect(failed('press', {})).toBe(false);
  });

  it('maps commands to daemon calls', () => {
    expect(toCall(parseArgs(['up', 'api', 'db']))).toEqual({method: 'up', params: {services: ['api', 'db']}});
    expect(toCall(parseArgs(['tool', 'sql', 'query=select 1']))).toEqual({method: 'tool', params: {name: 'sql', params: {query: 'select 1'}}});
    expect(toCall(parseArgs(['logs', 'api', '-n', '5', '--grep', 'err'])).params).toMatchObject({name: 'api', lines: '5', grep: 'err'});
    expect(toCall(parseArgs(['install', 'app.apk', '--replace', '--device', 'emulator-5554'])).params).toMatchObject({apk: 'app.apk', replace: true, device: 'emulator-5554'});
    expect(toCall(parseArgs(['settings', 'fontScale=1.3', 'dark=true'])).params).toMatchObject({fontScale: '1.3', dark: 'true'});
    expect(toCall(parseArgs(['wait', 'id=player', '30'])).params).toMatchObject({target: 'id=player', timeout: '30'});
    expect(toCall(parseArgs(['wait', 'gone', 'text=Loading', '5'])).params).toMatchObject({gone: true, target: 'text=Loading', timeout: '5'});
    expect(toCall(parseArgs(['wait', 'text=Page 2'])).params).toMatchObject({target: 'text=Page 2'});  });

  it('takes the user of as bare or as user=, like the MCP tool', () => {
    expect(toCall(parseArgs(['as', 'user=reader@example.test'])).params).toMatchObject({user: 'reader@example.test'});
    expect(toCall(parseArgs(['as', 'reader@example.test', '--device', 'emulator-5554'])).params).toEqual({device: 'emulator-5554', user: 'reader@example.test'});
    expect(() => toCall(parseArgs(['as']))).toThrow(/as <user>/);
  });

  it('maps the MCP stand actions under stand, bare or as action=', () => {
    expect(toCall(parseArgs(['stand', 'up']))).toEqual(toCall(parseArgs(['up'])));
    expect(toCall(parseArgs(['stand', 'action=up', 'services=api,db']))).toEqual({method: 'up', params: {services: ['api', 'db']}});
    expect(toCall(parseArgs(['stand', 'restart', 'api']))).toEqual({method: 'restart', params: {services: ['api']}});
    expect(toCall(parseArgs(['stand', 'action=down', 'keep=true']))).toEqual({method: 'down', params: {services: [], keepDaemon: true}});
    expect(toCall(parseArgs(['stand', 'action=down', 'services=api', 'force=true']))).toEqual({method: 'down', params: {services: ['api'], force: true}});
    expect(toCall(parseArgs(['down', 'api', '--force']))).toEqual({method: 'down', params: {services: ['api'], force: true}});
    expect(toCall(parseArgs(['restart', 'api', '--force']))).toEqual({method: 'restart', params: {services: ['api'], force: true}});
    expect(toCall(parseArgs(['stand', 'logs', 'api', '-n', '20'])).params).toMatchObject({name: 'api', lines: '20'});
    expect(() => toCall(parseArgs(['stand']))).toThrow(/stand up\|down/);
    expect(standStop(parseArgs(['stand', 'action=stop'])).positional).toEqual(['daemon', 'stop']);
    expect(standStop(parseArgs(['stand', 'up'])).positional).toEqual(['stand', 'up']);
  });

  it('maps the MCP device actions under device, so device boot reaches the boot and its unknown-AVD error', () => {
    expect(toCall(parseArgs(['device', 'boot', 'Missing_AVD', '--wipe']))).toEqual(toCall(parseArgs(['boot', 'Missing_AVD', '--wipe'])));
    expect(toCall(parseArgs(['device', 'boot', 'Missing_AVD'])).params).toMatchObject({avd: 'Missing_AVD'});
    expect(toCall(parseArgs(['device', 'list'])).method).toBe('devices');
    expect(toCall(parseArgs(['device', 'clean'])).method).toBe('cleanDevices');
    expect(toCall(parseArgs(['device', 'shutdown', '--device', 'emulator-5554'])).method).toBe('shutdown');
    expect(() => toCall(parseArgs(['device', 'nope']))).toThrow(/device boot/);
  });

  const check = (...argv: string[]) => () => checkFlags(standStop(parseArgs(argv)));

  it('refuses a flag the command does not take, naming the command, the flag and the one it meant', () => {
    expect(check('visual', 'home', '--maks', 'id=clock')).toThrow(/^pitbox visual: unknown flag --maks — did you mean --mask\?\nvisual takes --of, --update, --mask; every command: --config, --device, --json, --help/);
    expect(check('press', 'text=OK', '--devcie', 'web:ui')).toThrow(/pitbox press: unknown flag --devcie — did you mean --device\?\npress takes no flags of its own/);
    expect(check('boot', '--hedless')).toThrow(/unknown flag --hedless — did you mean --headless\?/);
    expect(check('wait', 'id=a', '--timout=5')).toThrow(/unknown flag --timout — did you mean --timeout\?/);
    expect(check('suite', 'flows', '--tag', 'smoke')).toThrow(/unknown flag --tag — did you mean --tags\?/);
    expect(check('snapshot', '--jsno')).toThrow(/did you mean --json\?/);
    expect(check('lease', 'acquire', 'emulator-5554', '--ass', 'me')).toThrow(/pitbox lease: unknown flag --ass — did you mean --as\?/);
    // A flag of another command is refused too, and -n where no lines are read is named as -n.
    expect(check('snapshot', '--timeout', '5')).toThrow(/pitbox snapshot: unknown flag --timeout\n/);
    expect(check('press', 'id=a', '-n', '5')).toThrow(/pitbox press: unknown flag -n\n/);
    // Nothing close: no guess, the flags the command takes instead.
    expect(check('visual', 'home', '--zzzzzz')).toThrow(/unknown flag --zzzzzz\nvisual takes/);
    // Every unknown flag at once; the device aliases are checked as the command they are.
    expect(check('open', '--relanch', '--frsh')).toThrow(/--relanch — did you mean --relaunch\?\n.*--frsh — did you mean --fresh\?/);
    expect(check('device', 'boot', '--wpie')).toThrow(/pitbox device boot: unknown flag --wpie — did you mean --wipe\?/);
    expect(check('device', 'lease', '--purpse', 'x')).toThrow(/pitbox device: unknown flag --purpse — did you mean --purpose\?/);
    expect(check('--verison')).toThrow(/pitbox \(no command\): unknown flag --verison/);
    // An unknown command keeps its own error.
    expect(check('nope', '--x')).not.toThrow();
  });

  it('takes every flag the help and the docs give each command, and the global ones everywhere', () => {
    const valid: string[][] = [
      ['init', '--dry-run', '--force'], ['serve-devices', '--listen', '0.0.0.0:7700'], ['mcp', '--slim'], ['daemon', 'status'],
      ['lease', 'acquire', 'emulator-5554', '--as', 'ci', '--ttl', '30m', '--purpose', 'x', '--pid', '1', '--wait', '5m'], ['lease', 'release', 'emulator-5554', '--as', 'ci', '--force'],
      ['up', 'api'], ['down', 'api', '--keep-daemon', '--force'], ['restart', 'api', '--force'], ['status'], ['logs', 'api', '-n', '40', '--grep', 'err'],
      ['stand', 'down', '--keep', '--keep-daemon', '--force'], ['stand', 'logs', 'api', '-n', '5', '--grep', 'x'], ['stand', 'stop'],
      ['llm', 'reply', 'hi', '--match', 'x', '--once'], ['llm', 'fail', '500', '--text', 'boom'], ['llm', 'log', '-n', '10'], ['trace', '-n', '20'],
      ['tools'], ['tool', 'sql', 'q=1'], ['actors'], ['actor', 'start', 't', 'n', '--port', '9'],
      ['devices', 'clean', '--all'], ['boot', 'Pixel_8', '--wipe', '--headless', '--audio', '--camera', 'emulated', '--stock', '--slim', '--twin', '--clear-twin'],
      ['shutdown', '--force'], ['device', 'lease', '--purpose', 'x'], ['device', 'release', '--keep', '--force'], ['device', 'pair', 'watch', '--watch', 'w'],
      ['device', 'boot', '--wipe', '--twin'], ['device', 'clean', '--all'], ['device', 'shutdown', '--force'], ['device', 'info'], ['device', 'unpair', 'watch'],
      ['install', 'a.apk', '--replace', '--pkg', 'p'], ['build', 'ios', '--no-install', '--replace'], ['open', '--relaunch', '--fresh', '--pkg', 'p'],
      ['stop-app', '--pkg', 'p'], ['clear-app', '--pkg', 'p'], ['uninstall', '--pkg', 'p'], ['apps', 'x'], ['app-logs', '-n', '50', '--grep', 'x', '--level', 'E', '--all'],
      ['settings', 'dark=true', '--pkg', 'p'], ['downloads', 'x', '-n', '10', '--wait', '5'], ['network', 'lte'], ['screenshot', 'a.png'], ['reverse'], ['pair', 'wait', '--timeout', '9'],
      ['info'], ['perf', 'reset', '--trace'],
      ['snapshot', '--system', '--bounds', '--since', 'abc', '--grep', 'x', '--in', 'id=a', '--interactive'], ['press', 'id=a'], ['longpress', 'id=a'], ['doubletap', 'id=a'],
      ['fill', 'id=a', 'x'], ['type', 'x'], ['key', 'back'], ['swipe', 'up', '--hold', '500'], ['scroll', 'down', 'until', 'id=a'], ['mouse', 'hover', 'id=a'],
      ['rotary', 'up'], ['touchpad', 'tap'], ['posture', 'half'], ['rotate', '90'], ['window', 'fullscreen', '--pkg', 'p'], ['wear', 'home'],
      ['widget', 'add', 'Clock', '--app', 'Clock', '--size', '4x2'], ['car', 'night'], ['xr', 'recenter'], ['touch', 'up'], ['wait', 'id=a', '--timeout', '5'],
      ['focus'], ['shot', 'a', '--scale', '0.4', '--marks'], ['focusmap', '--max', '150'], ['visual', 'home', '--of', 'id=a', '--update', '--mask', 'id=b', '--mask', 'id=c'],
      ['media', 'id=a', '--count', '3', '--interval', '200'], ['mic', 'tone'], ['capture', 'status'], ['camera', 'status'], ['library', 'clear'], ['call', 'end'], ['audio', 'status'],
      ['push', 'title=a', '--app', 'com.example.app'], ['push', 'tap', 'Sale', '--expect', 'away', '--pkg', 'p'], ['push', 'log', '-n', '10', '--wait', '500'],
      ['run', 'smoke', '--from', '3'], ['run', '--steps', 'press id=a'], ['matrix', 'smoke', '--steps', 'press id=a'],
      ['suite', 'flows', '--tags', 'a,b', '--exclude', 'c', '--devices', 'd1,d2', '--junit', 'r.xml', '--fresh'],
      ['goto', 'home'], ['as', 'u'], ['record', 'start'], ['state', 'list'], ['dev', 'status'], ['fresh'], ['qr', '--lan'],
      ['app-tree', '-n', '5'], ['app-log', '-n', '30'], ['app-errors', '-n', '5'], ['app-console', '-n', '30', '--level', 'warn', '--grep', 'x'],
      ['js', 'eval', '1', '--timeout', '5'], ['js', 'hits', '-n', '20'], ['net', 'fail', 'x', '--kind', 'http', '--status', '503', '--body', '{}', '--ms', '3000'],
      ['doctor', '--fix', '--only', 'a,b'], ['docs', 'flows', 'lines', '--context', '2', '--from', '1', '--to', '9', '--depth', '2'], ['help'],
    ];
    for (const argv of valid) {
      expect(check(...argv), argv.join(' ')).not.toThrow();
      expect(check(...argv, '--config', 'p.config.ts', '--device', 'emulator-5554', '--json', '--help'), `${argv.join(' ')} + global`).not.toThrow();
    }
  });

  it('accepts every flag toCall, main and the lease command read, so none is refused that a command uses', () => {
    // The flags each `case` of toCall reads, the ones main reads by command, and the lease command's.
    const source = fs.readFileSync(path.join(import.meta.dirname, 'cli.ts'), 'utf8');
    const body = source.slice(source.indexOf('export const toCall'), source.indexOf('/** `stand stop`'));
    const reads = (text: string) => [...text.matchAll(/flags(?:\.([\w]+)|\['([\w-]+)'\])/g)].map(m => m[1] ?? m[2]!);
    // Fall-through labels (`case 'press': case 'longpress':`) share the code that follows them.
    let labels: string[] = [];
    let code = false;
    let seen = 0;
    for (const line of body.split('\n')) {
      const label = /^\s+case '([\w-]+)':/.exec(line)?.[1];
      if (label) {
        labels = code ? [label] : [...labels, label];
        code = false;
        seen++;
        continue;
      }
      code = true;
      for (const flag of reads(line)) for (const cmd of labels) expect(check(cmd, `--${flag}`), `${cmd} --${flag}`).not.toThrow();
    }
    expect(seen).toBeGreaterThan(60);
    for (const [cmd, flag] of [['init', 'force'], ['init', 'dry-run'], ['serve-devices', 'listen'], ['mcp', 'slim']]) expect(check(cmd!, `--${flag}`)).not.toThrow();
    const lease = fs.readFileSync(path.join(import.meta.dirname, 'lease/cli.ts'), 'utf8');
    for (const flag of reads(lease)) expect(check('lease', `--${flag}`), `lease --${flag}`).not.toThrow();
  });

  it('keeps a word after a lone -- as a positional, and a value-less flag off the word after it', () => {
    expect(parseArgs(['type', '--', '--verbose', 'x'])).toEqual({positional: ['type', '--verbose', 'x'], flags: {}});
    expect(check('type', '--', '--verbose')).not.toThrow();
    expect(toCall(parseArgs(['perf', '--trace', 'reset'])).params).toMatchObject({reset: true, trace: true});
    expect(toCall(parseArgs(['llm', 'reply', '--once', 'hello'])).params).toMatchObject({once: true, text: 'hello'});
  });

  it('exits non-zero on an unknown flag before it reaches a daemon', () => {
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'bin.ts'), 'visual', 'home', '--maks', 'id=clock', '--config', path.join(os.tmpdir(), 'pitbox-none', 'pitbox.config.ts')], {encoding: 'utf8'});
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^pitbox visual: unknown flag --maks — did you mean --mask\?/);
    expect(r.stdout).toBe('');
  });
});

describe('runner version', () => {
  it('is the same in the host, the Gradle build and the runner code', async () => {
    const {RUNNER_VERSION} = await import('./drivers/android/runner.ts');
    const gradle = fs.readFileSync('runners/android/build.gradle.kts', 'utf8');
    const kotlin = fs.readFileSync('runners/android/src/main/kotlin/dev/pitbox/runner/Commands.kt', 'utf8');
    expect(Number(/versionCode = (\d+)/.exec(gradle)?.[1])).toBe(RUNNER_VERSION);
    expect(Number(/const val VERSION = (\d+)/.exec(kotlin)?.[1])).toBe(RUNNER_VERSION);
  });

  it('goes up whenever the runner code changes, or devices keep the old runner', async () => {
    // The host installs the runner only when the device's is older: changed code under the same version never
    // reaches a device that has the runner. The sources' hash (version line aside) is recorded with the version.
    const {RUNNER_VERSION} = await import('./drivers/android/runner.ts');
    const {createHash} = await import('node:crypto');
    const dir = 'runners/android/src';
    const files = (fs.readdirSync(dir, {recursive: true}) as string[]).filter(f => fs.statSync(path.join(dir, f)).isFile()).sort();
    const hash = createHash('sha256');
    for (const f of files) hash.update(`${f.split(path.sep).join('/')}\n`).update(fs.readFileSync(path.join(dir, f), 'utf8').replace(/const val VERSION = \d+/, 'const val VERSION = N'));
    const now = `${RUNNER_VERSION} ${hash.digest('hex')}`;
    const recorded = fs.readFileSync('runners/android/sources.sha256', 'utf8').trim();
    expect(recorded, `the runner's sources changed: raise RUNNER_VERSION, versionCode and BuildInfo.VERSION, run yarn build-runner, then write "${RUNNER_VERSION + (recorded.split(' ')[0] === String(RUNNER_VERSION) ? 1 : 0)} <hash>" to runners/android/sources.sha256 (now: ${now})`).toBe(now);
  });
});

describe('the apple runner version', () => {
  it('goes up whenever the runner code changes, or a running runner keeps the old code', async () => {
    // The host reuses a runner that is up (and one kept across a daemon restart) when its version matches:
    // changed code under the same version never runs. The sources' hash (version line aside) is recorded with it.
    const {RUNNER_VERSION} = await import('./drivers/apple/runner.ts');
    const {createHash} = await import('node:crypto');
    const dir = 'runners/apple/Runner';
    const files = (fs.readdirSync(dir, {recursive: true}) as string[]).filter(f => fs.statSync(path.join(dir, f)).isFile()).sort();
    const hash = createHash('sha256');
    for (const f of files) hash.update(`${f.split(path.sep).join('/')}\n`).update(fs.readFileSync(path.join(dir, f), 'utf8').replace(/let runnerVersion = \d+/, 'let runnerVersion = N'));
    expect(Number(/let runnerVersion = (\d+)/.exec(fs.readFileSync(path.join(dir, 'Commands.swift'), 'utf8'))?.[1])).toBe(RUNNER_VERSION);
    const now = `${RUNNER_VERSION} ${hash.digest('hex')}`;
    const recorded = fs.readFileSync('runners/apple/sources.sha256', 'utf8').trim();
    expect(recorded, `the runner's sources changed: raise RUNNER_VERSION and runnerVersion, then write "${RUNNER_VERSION + (recorded.split(' ')[0] === String(RUNNER_VERSION) ? 1 : 0)} <hash>" to runners/apple/sources.sha256 (now: ${now})`).toBe(now);
  });
});

describe('the apple runner before a touch', () => {
  it('waits for animations only when the host does not say otherwise', () => {
    // An animation that never ends (a playing video) keeps XCUITest's animation wait from returning: a host whose
    // app has pitbox's probe says `animations: false`, and the runner waits for the event loop only.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const quiet = fs.readFileSync('runners/apple/Runner/Quiescence.swift', 'utf8');
    expect(quiet).toMatch(/static func beforeEvent\(_ app: XCUIApplication, animations: Bool = true\)/);
    expect(quiet).toMatch(/\(process, long, animations, false, true\)/);
    expect(swift).toMatch(/Quiescence\.beforeEvent\(target, animations: req\["animations"\] as\? Bool \?\? true\)/);
    expect(swift).toMatch(/Quiescence\.beforeEvent\(front\(req\)\.0, animations: req\["animations"\] as\? Bool \?\? true\)/);
    // Typing waits for the app first too: the same word from the host.
    expect(swift).toMatch(/Quiescence\.beforeEvent\(a, animations: req\["animations"\] as\? Bool \?\? true\)/);
  });
});

describe('the apple runner on a turned interface', () => {
  it('turns a touch by the side the interface is on, never by how the phone is held', () => {
    // An app that allows landscape only is drawn on its side on a phone held upright, on either side: a point turned
    // by the device's orientation landed on another control. A runner just started reads portrait from the app for a
    // moment, so an answer that does not fit the frame is settled by the screen's image.
    const swift = fs.readFileSync('runners/apple/Runner/Events.swift', 'utf8');
    const side = swift.slice(swift.indexOf('private static func side('), swift.indexOf('private static func upright('));
    const upright = swift.slice(swift.indexOf('private static func upright('), swift.indexOf('static func tap('));
    expect(side.indexOf('"interfaceOrientation"')).toBeGreaterThan(0);
    expect(side.indexOf('screenshot().image')).toBeGreaterThan(side.indexOf('"interfaceOrientation"'));
    expect(side).toMatch(/case \.left: return landscapeRight\s+case \.right: return landscapeLeft\s+case \.down: return upsideDown/);
    expect(upright).toMatch(/switch side\(of: app, wide: wide, on: screen\)/);
    expect(upright).not.toMatch(/XCUIDevice/);
  });

  it('presses a banner where the shell names it, never turned once more', () => {
    // The shell names a banner over a landscape app in the screen's own upright: its coordinate turned the point again,
    // and the press was reported while the banner never got it.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    expect(swift).toMatch(/let turned = lit == nil \|\| hit\.frame\.height > hit\.frame\.width\s+if Events\.tap\([^\n]*turned: turned\)/);
  });
});

describe('the apple runner typing', () => {
  it('appends to what a field holds, not to its placeholder', () => {
    // An empty field reports its placeholder as its value: read raw, `type` into an empty field checked for
    // placeholder + text and retyped exactly that, so the placeholder landed in the field.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    expect(swift).toMatch(/let before = req\["append"\] as\? Bool \?\? false \? shown\(field\) : ""/);
    expect(swift).not.toMatch(/let before = [^\n]*field\.value/);
  });
});

describe('the apple runner tree', () => {
  it('turns frames into points only through the clamping helper', () => {
    // Int(_:) traps on an infinite or NaN edge, and the system shell reports such frames (lock-screen
    // Live Activity cards, the largest text sizes): one raw conversion takes the whole runner down.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    expect(swift.match(/Int\(\s*\w+\.(?:min|max)[XY]/g) ?? []).toEqual([]);
    expect(swift).toMatch(/let visible = Self\.finite\(f\)/);
  });

  it('pastes a secure fill the keys did not put in before it types it again key by key', () => {
    // A layout with no keys for a character drops it, and the strong password sheet over the keyboard makes each key
    // replace the field: typing again key by key failed the same way twice (about 20 s) before the paste that worked.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const secure = swift.slice(swift.indexOf('private func secureText('), swift.indexOf('private func paste('));
    const paste = secure.indexOf('try paste(text, into: field');
    const retype = secure.indexOf('for settle in [0.5, 1.5]');
    expect(paste).toBeGreaterThan(0);
    expect(retype).toBeGreaterThan(paste);
    // Tried twice, each time only once the focus is on the field (⌘V goes to the field holding it).
    expect(secure).toMatch(/for attempt in 1\.\.\.2 \{\s+(?:\/\/[^\n]*\s+)*guard try regain\(mark, in: a\) else \{ return \["set": true, "gone": true, "pasted": true\] \}/);
    expect(secure).toMatch(/return \["set": true, "pasted": true, "pasteVia": pasted\.via\]/);
    // The key-by-key rounds stay for a field that takes no paste, tapped where the field is now, never through `field`.
    expect(secure).toMatch(/try clear\(field\)\s+let frame = locate\(mark, in: a\) \?\? mark\.frame\s+a\.coordinate\(withNormalizedOffset: \.zero\)\.withOffset\(CGVector\(dx: frame\.midX, dy: frame\.midY\)\)\.tap\(\)/);
    expect(secure).not.toMatch(/field\.tap\(\)/);
    expect(secure).toMatch(/guard try regain\(mark, in: a\) else \{ throw RunnerError\([^\n]+\) \}\s+try typeKeys\(text, into: field, mark: mark, in: a\)/);
    // A fill nothing put in fails saying what each try left.
    expect(secure).toMatch(/throw RunnerError\("the secure field holds \\\(typed\) characters, not \\\(held \+ text\.count\) \(\\\(tried\.joined/);
  });

  it('keeps the text on the pasteboard until the field takes the paste, and never writes back what it could not read', () => {
    // The app reads the pasteboard when it handles ⌘V, after XCUITest sent it: the pasteboard "restored" at once was
    // pasted empty ("holds 0 characters"). Another app's items read from the runner come back empty, so the restore
    // only ever emptied it.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const paste = swift.slice(swift.indexOf('private func paste('), swift.indexOf('/// Android key codes'));
    expect(swift).not.toMatch(/let saved = board\.items/);
    // On this device only and expiring by itself: it may be a password, and the runner may die before it clears it.
    expect(paste).toMatch(/board\.setItems\(\[\["public\.utf8-plain-text": text\]\], options: \[\.localOnly: true, \.expirationDate: Date\(\)\.addingTimeInterval\(10\)\]\)\s+let mine = board\.changeCount/);
    expect(paste).toMatch(/guard board\.string == text else \{ throw RunnerError\("the pasteboard did not take the text to paste: nothing pasted"\) \}\s+let via = menu && before == 0 && pasteFromMenu\(mark, in: a\) \? "menu" : "shortcut"\s+if via == "shortcut" \{ Quiescence\.waiting \{ field\.typeKey\(XCUIKeyboardKey\(rawValue: "v"\), modifierFlags: \.command\) \} \}/);
    expect(paste).toMatch(/let end = Date\(\)\.addingTimeInterval\(3\)/);
    expect(paste).toMatch(/while now == before && Date\(\) < end \{/);
    // A prompt asking to allow the paste is answered, once.
    expect(paste).toMatch(/prompt = allowPaste\(a\)/);
    // Emptied only after the wait, and only while it still holds this text.
    const wait = paste.indexOf('while now == before');
    const empty = paste.indexOf('if board.changeCount == mine { board.items = [] }');
    expect(empty).toBeGreaterThan(wait);
  });

  it('pastes an empty secure field from its edit menu, pressed once the field stands still, and with ⌘V the other try', () => {
    // On a simulator whose first keyboard is Russian a secure fill typed 5 of 14 characters (the digits and dashes)
    // and two ⌘V changed nothing with the text on the pasteboard; the edit menu's Paste goes around the keyboard.
    // The first touch on the focused field brought no menu and scrolled the form 67 points; the next press did.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const menu = swift.slice(swift.indexOf('private func pasteFromMenu('), swift.indexOf('private func stillFrame('));
    expect(menu).toMatch(/for _ in 1\.\.\.3 \{\s+guard let f = stillFrame\(mark, in: a\) else \{ return false \}\s+a\.coordinate\(withNormalizedOffset: \.zero\)\.withOffset\(CGVector\(dx: f\.midX, dy: f\.midY\)\)\.press\(forDuration: 0\.8\)/);
    // The item by its label (it has no identifier), in English and in the device's language.
    expect(menu).toMatch(/a\.menuItems\.matching\(NSPredicate\(format: "label IN %@", Self\.pasteLabels\)\)\.firstMatch/);
    expect(menu).toMatch(/if item\.waitForExistence\(timeout: 1\.5\) \{\s+item\.tap\(\)\s+return true/);
    expect(swift).toMatch(/localizedString\(forKey: "Paste", value: nil, table: nil\)/);
    // Still: three reads in a row agree; a field gone is no field to press.
    const still = swift.slice(swift.indexOf('private func stillFrame('), swift.indexOf("/// The Paste item's label"));
    expect(still).toMatch(/guard let f = locate\(mark, in: a\) else \{ return nil \}/);
    expect(still).toMatch(/frames\.count >= 3, frames\.suffix\(3\)\.allSatisfy/);
    // The menu only for an empty field (a press into text moves the cursor); the second try goes the other way.
    expect(swift).toMatch(/let via = menu && before == 0 && pasteFromMenu\(mark, in: a\) \? "menu" : "shortcut"/);
    expect(swift).toMatch(/try paste\(text, into: field, mark: mark, menu: via != "menu", from: count\(\), count: count, in: a\)\s+via = pasted\.via/);
    // The host is told how it went in, and a failed paste names it.
    expect(swift).toMatch(/return \["set": true, "pasted": true, "pasteVia": pasted\.via\]/);
    expect(swift).toMatch(/let how = pasted\.via == "menu" \? "from the edit menu" : "with ⌘V"/);
  });

  it('types a dropped fill again only while the focus is on its field, taking the focus back rather than giving up', () => {
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const type = swift.slice(swift.indexOf('private func type('), swift.indexOf('struct FieldMark {'));
    expect(type).toMatch(/let mark = FieldMark\(try field\.snapshot\(\)\)/);
    expect(type).toMatch(/case let held = holds\(s, whole: whole, live: field\), held != whole \{[\s\S]+?\n      \}\s+guard try regain\(mark, in: a\) else \{ return \["set": true, "gone": true\] \}\s+try clear\(field\)/);
    // The start of the text alone: the rest goes in once more, and a field it does not change is full, not retyped.
    expect(type).toMatch(/whole\.hasPrefix\(held\) \{\s+field\.typeText\(String\(whole\.dropFirst\(held\.count\)\)\)[\s\S]+?if holding == held \{ return \[\"set\": true, \"limit\": held\.count\] \}[\s\S]+?guard try regain/);
    // A part of the text is in the field when the retype starts: the field is tapped where it is now before any
    // failure, and the failure does not claim that nothing was typed.
    const regain = swift.slice(swift.indexOf('private func regain('), swift.indexOf('private func shown('));
    expect(regain).toMatch(/if let f = locate\(mark, in: a\) \{\s+a\.coordinate\(withNormalizedOffset: \.zero\)\.withOffset\(CGVector\(dx: f\.midX, dy: f\.midY\)\)\.tap\(\)/);
    expect(regain).toMatch(/throw RunnerError\("the keyboard focus left the field for .*the field may hold a part of the text"\)/);
    expect(regain).not.toMatch(/nothing typed"/);
  });

  it('tells the focused field by what it is, not by where it was, as a form scrolls it while it is typed into', () => {
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const mark = swift.slice(swift.indexOf('struct FieldMark {'), swift.indexOf('private func awaitFocus('));
    // An id decides alone; without one the field's place is not compared up and down, and its frame decides only
    // when no other field on the screen looks the same.
    expect(mark).toMatch(/guard s\.elementType == type, s\.identifier == id else \{ return false \}\s+if !id\.isEmpty \{ return true \}/);
    expect(mark).not.toMatch(/minY|maxY|midY/);
    expect(mark).toMatch(/if mark\.alike\(s\) \{ return !mark\.id\.isEmpty \|\| Self\.same\(s\.frame, mark\.frame\) \|\| fields\(like: mark, in: a\)\.count == 1 \}/);
  });

  it('puts the share sheet, whose frames count from its own corner, where it is on the screen', () => {
    // The sheet lives in another process: its app icons answered with frames from the sheet's corner, so a press on
    // one touched the app above the sheet, which only closed it.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const walk = swift.slice(swift.indexOf('private func walk('), swift.indexOf('private static func twin('));
    expect(walk).toMatch(/let children = Self\.placed\(n, host: host\)/);
    expect(walk).not.toMatch(/for child in n\.children/);
    expect(walk).toMatch(/Moved\(c, by: CGVector\(dx: host\.minX, dy: host\.minY\)\)/);
  });

  it('empties a field with the same event as the text, typed without waits, a secure field the careful way', () => {
    // Moving the cursor twice and deleting as an event of its own, each with XCUITest's waits around it, made a fill
    // of a field with text take 6 s; the check after the keys still types again key by key, with the waits.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const type = swift.slice(swift.indexOf('private func type('), swift.indexOf('enum Landing {'));
    expect(type).toMatch(/if field\.elementType == \.secureTextField \{\s+try clear\(field\)\s+\} else if !held\.isEmpty \{/);
    expect(type).toMatch(/field\.typeKey\(\.downArrow, modifierFlags: \.command\)\s+#endif\s+erase = String\(repeating: XCUIKeyboardKey\.delete\.rawValue, count: held\.count\)/);
    expect(type).toMatch(/if !\(erase \+ text\)\.isEmpty \{ field\.typeText\(erase \+ text\) \}/);
    expect(type).toMatch(/try clear\(field\)\s+try typeKeys\(before \+ text/);
    const keys = swift.slice(swift.indexOf('private func typeKeys('), swift.indexOf('private func beforeKey('));
    expect(keys).toMatch(/Quiescence\.waiting \{ field\.typeText\(String\(ch\)\) \}/);
  });

  it('takes a field gone, or one that gave the focus up, once all its keys were typed for a fill done, not a failure', () => {
    // An entered code that submits itself on its last key takes the field away with the screen: the focus query
    // then matches nothing, and reading the field through it failed a fill that had done its work.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const type = swift.slice(swift.indexOf('private func type('), swift.indexOf('enum Landing {'));
    const burst = type.slice(type.indexOf('field.typeText(erase + text)'));
    // After the burst the field is read by its mark, never through the focus query.
    expect(burst).not.toMatch(/field\.value/);
    expect(burst).toMatch(/let now = landing\(field, mark, in: a\)\s+if case \.left\(let s\) = now, holds\(s, whole: before \+ text, live: element\(of: s, in: a\)\) == before \+ text \{\s+forgive\(since: issued\)\s+return \["set": true\]\s+\}\s+if let done = movedOn\(now, since: issued\) \{ return done \}/);
    const landing = swift.slice(swift.indexOf('private func landing('), swift.indexOf('private func movedOn('));
    expect(landing).toMatch(/if field\.exists, let s = try\? field\.snapshot\(\) \{/);
    expect(landing).toMatch(/guard let s = find\(mark, in: a\) else \{ return \.gone \}/);
    const moved = swift.slice(swift.indexOf('private func movedOn('), swift.indexOf('private func typeKeys('));
    expect(moved).toMatch(/case \.there: return nil\s+case \.gone: out\["gone"\] = true\s+case \.left: out\["left"\] = true/);
    // The query's own failure for the match it lost is dropped, not reported as the command's error.
    expect(moved).toMatch(/filter \{ !\$0\.contains\("No matches found"\) \}/);
    // The secure path too, before it counts what the field holds or types it again.
    const secure = swift.slice(swift.indexOf('private func secureText('), swift.indexOf('/// Android key codes'));
    expect(secure).toMatch(/field\.typeText\(text\) \} \}\s+(?:\/\/[^\n]*\s+)*if let done = movedOn\(landing\(field, mark, in: a\), since: issued\) \{ return done \}\s+var typed = count\(\)/);
    expect(secure).toMatch(/guard try regain\(mark, in: a\) else \{ return \["set": true, "gone": true\] \}\s+try clear\(field\)/);
  });

  it('checks that a field is still there before it taps or types it again, and stops a key-by-key retype it lost with a count', () => {
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    // A field no longer on the screen after all the keys went is not tapped at: the app moved on.
    const regain = swift.slice(swift.indexOf('private func regain('), swift.indexOf('private func shown('));
    expect(regain).toMatch(/private func regain\(_ mark: FieldMark, in a: XCUIApplication\) throws -> Bool/);
    expect(regain).toMatch(/\} else if fields\(like: mark, in: a\)\.isEmpty \{\s+return false\s+\}/);
    // Key by key, each key after the first goes only to the field still there and holding the focus.
    const keys = swift.slice(swift.indexOf('private func typeKeys('), swift.indexOf('struct FieldMark {'));
    expect(keys).toMatch(/if i > 0 \{\s+switch beforeKey\(field, mark, in: a\) \{\s+case \.there: break/);
    expect(keys).toMatch(/case \.gone: throw RunnerError\("the field went away after \\\(i\) of \\\(keys\.count\) keys typed one by one: typing stopped, \\\(keys\.count - i\) keys not typed/);
    expect(keys).toMatch(/case \.left: throw RunnerError\("the keyboard focus left the field after \\\(i\) of \\\(keys\.count\) keys[^"]*nothing typed elsewhere"\)/);
    // No key-by-key loop types past these checks.
    expect(swift.match(/for ch in (?:before \+ )?text \{/g) ?? []).toEqual([]);
  });

  it('looks at a field again for a second before a key-by-key retype gives it up as gone or out of focus', () => {
    // The key just typed re-renders the field (a controlled input; a secure field masking its last character): one
    // look meanwhile found neither the focus on it nor the field, and the retype stopped with "the field went away"
    // on a field that never left.
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const look = swift.slice(swift.indexOf('private func beforeKey('), swift.indexOf('struct FieldMark {'));
    expect(look).toMatch(/private func beforeKey\(_ field: XCUIElement, _ mark: FieldMark, in a: XCUIApplication, steady: TimeInterval = 1\) -> Landing \{/);
    expect(look).toMatch(/let now = landing\(field, mark, in: a\)/);
    expect(look).toMatch(/if case \.there = now \{ return now \}/);
    expect(look).toMatch(/if Date\(\) >= end \{ return now \}\s+Thread\.sleep\(forTimeInterval: 0\.1\)/);
  });

  it('reads the focused element as one snapshot, so a field gone meanwhile is no focus rather than a failure', () => {
    const swift = fs.readFileSync('runners/apple/Runner/Commands.swift', 'utf8');
    const focus = swift.slice(swift.indexOf('private func focus('), swift.indexOf('// MARK: input'));
    expect(focus).toMatch(/guard field\.exists, let s = try\? field\.snapshot\(\) else \{ return \[:\] \}/);
    expect(focus).not.toMatch(/describe\(field\)/);
  });
});

describe('the android runner tree', () => {
  it('fetches nodes in batches the app does not cut short on a screen that keeps redrawing', () => {
    const kotlin = fs.readFileSync('runners/android/src/main/kotlin/dev/pitbox/runner/Commands.kt', 'utf8');
    // An interruptible batch stops whenever the app's UI thread has work waiting: with text streaming in, a tree
    // then costs one call into the app per node and takes longer than the host waits.
    expect(kotlin).toMatch(/val PREFETCH = [^\n]*FLAG_PREFETCH_UNINTERRUPTIBLE/);
    expect(kotlin).toMatch(/val CHILD_PREFETCH = [^\n]*FLAG_PREFETCH_UNINTERRUPTIBLE/);
    expect(kotlin).toMatch(/w\.getRoot\(PREFETCH\)/);
    expect(kotlin).toMatch(/n\.getChild\(i, CHILD_PREFETCH\)/);
  });

  it('reads a node gone before the app answered an uninterruptible fetch as no node, not as a failed tree', () => {
    const kotlin = fs.readFileSync('runners/android/src/main/kotlin/dev/pitbox/runner/Commands.kt', 'utf8');
    // Debuggable builds (emulators) check the answer's list and throw on the single-node "no node" answer.
    expect(kotlin).toMatch(/prefetched \{ w\.getRoot\(PREFETCH\) \}/);
    expect(kotlin).toMatch(/prefetched \{ n\.getChild\(i, CHILD_PREFETCH\) \}/);
    expect(kotlin).toMatch(/catch \(e: NullPointerException\) \{\s*if \(e\.stackTrace\.none \{ it\.methodName == "checkFindAccessibilityNodeInfoResultIntegrity" \}\) throw e\s*null/);
    expect(kotlin).not.toMatch(/getChild\(i, CHILD_PREFETCH\)\)? \?: continue/);
  });
});

describe('cli and engine agree', () => {
  it('maps every command to an engine method, never to the daemon stop rpc', async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const {DAEMON_STOP} = await import('./daemon/server.ts');
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), '{}');
    const engine = await Engine.create(path.join(dir, 'pitbox.config.json'));
    const methods = new Set(Object.keys(engine.methods));
    const commands = ['up', 'down', 'restart', 'status', 'logs x', 'tools', 'tool x', 'actors', 'actor start a b', 'actor stop a', 'actor call a', 'devices', 'boot', 'shutdown', 'install a.apk', 'open', 'stop-app', 'clear-app', 'uninstall', 'apps', 'app-logs', 'settings', 'network full', 'screenshot', 'key back', 'reverse', 'info', 'doctor', 'docs', 'dev status', 'dev prewarm', 'dev reload', 'dev restart', 'snapshot', 'press a', 'longpress a', 'doubletap a', 'fill a b', 'type a', 'swipe up', 'scroll down until a', 'wait a', 'focus', 'shot', 'run f', 'goto r', 'as u', 'record start', 'record stop', 'fresh', 'app-log', 'net clear', 'media', 'touch up', 'focusmap', 'state list', 'state save a', 'state restore a', 'state rm a', 'perf', 'visual a', 'matrix f', 'app-tree', 'app-errors', 'downloads'];
    for (const c of commands) {
      const {method} = toCall(parseArgs(c.split(' ')));
      expect(method, c).not.toBe(DAEMON_STOP);
      expect(methods.has(method), `${c} → ${method}`).toBe(true);
    }
  });
});

describe('crash events', () => {
  it('collects crashes and ANRs of the app with their stack, ignoring other apps', async () => {
    const {CrashParser} = await import('./drivers/android/events.ts');
    const p = new CrashParser('com.example.app');
    const t = 1_800_000_000;
    [
      `${t}.100  4242  4242 E AndroidRuntime: FATAL EXCEPTION: main`,
      `${t}.101  4242  4242 E AndroidRuntime: Process: com.example.app, PID: 4242`,
      `${t}.102  4242  4242 E AndroidRuntime: java.lang.IllegalStateException: boom`,
      `${t}.103  4242  4242 E AndroidRuntime: \tat com.example.app.Main.onCreate(Main.kt:12)`,
      `${t}.200   700   720 I ActivityManager: Start proc 4300:com.other/u0a1`,
      `${t}.300   700   720 E ActivityManager: ANR in com.example.app (com.example.app/.MainActivity)`,
      `${t}.400   700   720 E ActivityManager: ANR in com.other.app`,
      `${t}.500  5000  5000 E AndroidRuntime: FATAL EXCEPTION: main`,
      `${t}.501  5000  5000 E AndroidRuntime: Process: com.other, PID: 5000`,
    ].forEach(l => p.feed(l));
    const events = p.since(t * 1000);
    expect(events.map(e => e.kind)).toEqual(['crash', 'anr']);
    expect(events[0]?.summary).toBe('java.lang.IllegalStateException: boom');
    expect(events[0]?.lines[0]).toBe('Process: com.example.app, PID: 4242');
  });
});

describe('mcp tools', () => {
  it('route every tool and every action to an existing engine method, and stay small', async () => {
    const {registerTools, STOP_DAEMON} = await import('./mcp/server.ts');
    const {Engine} = await import('./daemon/engine.ts');
    const dir = tmp();
    const config = {app: {android: 'com.example.app'}, devserver: {}, actors: {peer: {start: 'x {name} {port}'}}, tools: {sql: {run: 'q {query}', params: {query: 'SQL'}}}};
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify(config));
    const engine = await Engine.create(path.join(dir, 'pitbox.config.json'));
    const methods = new Set([...Object.keys(engine.methods), STOP_DAEMON]);
    type Handler = (a: Record<string, unknown>) => Promise<unknown>;
    const tools: {name: string; schema: Record<string, {options?: string[]; def?: {values?: unknown}}>; handler: Handler; size: number}[] = [];
    registerTools({registerTool: (name, def, handler) => tools.push({name, schema: def.inputSchema as never, handler: handler as Handler, size: JSON.stringify(def).length})}, config as never, async () => ({
      call: async (method: string) => {
        called.push(method);
        throw new Error('stop');
      },
    }), undefined, {
      // Run by the MCP server itself, never sent to the daemon.
      stopDaemon: async () => {
        called.push(STOP_DAEMON);
        return 'stopped';
      },
    });
    const called: string[] = [];
    let checks = 0;
    for (const t of tools) {
      const enumKey = Object.keys(t.schema).find(k => k === 'action' || k === 'what');
      const values = enumKey ? ((t.schema[enumKey] as unknown as {options: string[]}).options ?? []) : [undefined];
      for (const v of values) {
        called.length = 0;
        await t.handler(enumKey ? {[enumKey]: v} : {});
        expect(called.length, `${t.name} ${v ?? ''}`).toBe(1);
        expect(methods.has(called[0]!), `${t.name} ${v ?? ''} → ${called[0]}`).toBe(true);
        checks++;
      }
    }
    // Every action of every tool was exercised, not skipped for want of enum options.
    expect(checks).toBeGreaterThan(50);
    expect(tools.length).toBeLessThanOrEqual(30);
  });

  it('bring a running iOS app to the front on open, and start it again only on relaunch', async () => {
    const {appleOpenMode} = await import('./daemon/engine.ts');
    expect(appleOpenMode({relaunch: false, running: true, byBundleId: true, dev: true})).toBe('front');
    expect(appleOpenMode({relaunch: false, running: true, byBundleId: true, dev: false})).toBe('front');
    expect(appleOpenMode({relaunch: true, running: true, byBundleId: true, dev: true})).toBe('pointed');
    expect(appleOpenMode({relaunch: false, running: false, byBundleId: true, dev: true})).toBe('pointed');
    expect(appleOpenMode({relaunch: false, running: undefined, byBundleId: true, dev: true})).toBe('pointed');
    expect(appleOpenMode({relaunch: false, running: false, byBundleId: true, dev: false})).toBe('start');
    // A link is never started over: the system hands it to the app.
    expect(appleOpenMode({relaunch: false, running: true, byBundleId: false, dev: true})).toBe('start');
  });

  it('save the dev server in an iOS app before a link that starts it, also after an install outside pitbox', async () => {
    const {pointsBeforeLink} = await import('./daemon/engine.ts');
    // Not running: the link starts it, whatever was saved before (a project tool may have reinstalled it since).
    expect(pointsBeforeLink({relaunch: false, running: false, pointedBefore: true})).toBe(true);
    expect(pointsBeforeLink({relaunch: false, running: false, pointedBefore: false})).toBe(true);
    // Running: it keeps the dev server it started with, unless the link restarts it.
    expect(pointsBeforeLink({relaunch: false, running: true, pointedBefore: false})).toBe(false);
    expect(pointsBeforeLink({relaunch: true, running: true, pointedBefore: true})).toBe(true);
    // Unknown (a remote Mac): once per app data, as pitbox saw it.
    expect(pointsBeforeLink({relaunch: false, running: undefined, pointedBefore: false})).toBe(true);
    expect(pointsBeforeLink({relaunch: false, running: undefined, pointedBefore: true})).toBe(false);
  });

  it('take numbers and booleans as route and flow parameters, as their strings', async () => {
    const {registerTools} = await import('./mcp/server.ts');
    const schemas = new Map<string, Record<string, {safeParse: (v: unknown) => {success: boolean}}>>();
    registerTools({registerTool: (name, def) => schemas.set(name, def.inputSchema as never)}, {} as never, async () => ({call: async () => undefined}));
    for (const name of ['goto', 'run']) {
      const params = schemas.get(name)!.params!;
      expect(params.safeParse({id: 42, draft: true, name: 'x'}).success, name).toBe(true);
      expect(params.safeParse({id: {nested: 1}}).success, name).toBe(false);
    }
    const {fillRoute} = await import('./flows/flow.ts');
    expect(fillRoute('item', 'myapp://item/{id}?d={draft}', Object.fromEntries(Object.entries({id: 42, draft: false}).map(([k, v]) => [k, String(v)])))).toBe('myapp://item/42?d=false');
  });

  it('list in the slim profile a line per tool and bare parameters, the full text on docs tool=<name>', async () => {
    const {registerTools} = await import('./mcp/server.ts');
    const {BRIEFS} = await import('./mcp/briefs.ts');
    const {z} = await import('zod');
    type Handler = (a: Record<string, unknown>) => Promise<{content: {text: string}[]; isError?: boolean}>;
    const config = {app: {android: 'com.example.app'}, devserver: {}, actors: {peer: {start: 'x {name} {port}'}}, mocks: {llm: {}}, tools: {sql: {run: 'q {query}', description: 'Query the database (read-only, through the stand\'s replica) and print rows', params: {query: 'SQL'}}}};
    const list = (slim: boolean) => {
      const tools = new Map<string, {description: string; size: number; handler: Handler}>();
      registerTools(
        {registerTool: (name, def, handler) => tools.set(name, {description: def.description, size: JSON.stringify(z.toJSONSchema(z.object(def.inputSchema))).length + def.description.length, handler: handler as Handler})},
        config as never,
        async () => ({call: async () => undefined}),
        undefined,
        {},
        {slim},
      );
      return tools;
    };
    const full = list(false);
    const slim = list(true);
    const size = (m: typeof full) => [...m.values()].reduce((n, t) => n + t.size, 0);
    expect(size(slim)).toBeLessThan(size(full) * 0.6);
    // Every pitbox tool has a line of its own; a project's tool gets its text without explanations.
    for (const name of slim.keys()) if (!name.startsWith('tool_')) expect(BRIEFS[name], name).toBeDefined();
    expect(slim.get('tool_sql')!.description).toBe('Query the database and print rows More: docs tool=tool_sql.');
    expect(slim.get('device')!.description).toMatch(/^Devices: list, boot, .* More: docs tool=device\.$/);
    const doc = await slim.get('docs')!.handler({tool: 'device'});
    expect(doc.content[0]!.text).toBe(await full.get('docs')!.handler({tool: 'device'}).then(r => r.content[0]!.text));
    expect(doc.content[0]!.text).toMatch(/leased to this session[\s\S]*\n- action \(required\)[\s\S]*\n- device: serial, AVD/);
    const unknown = await slim.get('docs')!.handler({tool: 'nope'});
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toMatch(/^no tool "nope": status, stand, /);
  });

  it('tell the agent once what the client noted about the daemon (one of another version kept as it is)', async () => {
    const {registerTools} = await import('./mcp/server.ts');
    type Handler = (a: Record<string, unknown>) => Promise<{content: {text: string}[]}>;
    const tools = new Map<string, Handler>();
    const daemon = {note: 'pitbox: the project\'s daemon runs version 0.0.1', call: async () => ({docs: ['guide']})};
    registerTools({registerTool: (name, _def, handler) => tools.set(name, handler as Handler)}, {} as never, async () => daemon);
    const first = await tools.get('docs')!({});
    const second = await tools.get('docs')!({});
    expect(first.content[0]!.text).toMatch(/^pitbox: the project's daemon runs version 0\.0\.1\n/);
    expect(second.content[0]!.text).not.toMatch(/daemon runs version/);
  });
});

describe('swipe area', () => {
  it('runs inside the app scroller and above the keyboard, ignoring a keyboard window that spans the screen', async () => {
    const {buildSnapshot, swipeArea} = await import('./ui/snapshot.ts');
    const windows = [
      {type: 'app', title: '', pkg: 'com.example'},
      {type: 'ime', title: 'Keyboard', pkg: 'ime'},
      {type: 'system', title: 'Taskbar', pkg: 'launcher'},
    ];
    const snap = buildSnapshot(windows, [
      {p: -1, w: 0, c: 'ScrollView', b: [0, 200, 2000, 2000], f: 's'},
      {p: -1, w: 1, c: 'FrameLayout', b: [0, 0, 2000, 2100]},
      {p: 1, w: 1, c: 'KeyboardView', b: [0, 1100, 2000, 2000]},
      {p: -1, w: 2, c: 'View', b: [0, 2000, 2000, 2100], f: 's'},
    ]);
    expect(swipeArea(snap, 2000, 2100)).toEqual([0, 200, 2000, 1100]);
    expect(swipeArea(undefined, 1080, 2400)).toEqual([0, 0, 1080, 2400]);
  });
});

describe('avd kinds', () => {
  it('tells device kinds apart from an AVD config', async () => {
    const {kindOfAvdConfig} = await import('./drivers/android/sdk.ts');
    const ini = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n');
    const screen = (w: number, h: number, d: number) => ({'hw.lcd.width': String(w), 'hw.lcd.height': String(h), 'hw.lcd.density': String(d)});
    expect(kindOfAvdConfig(ini({'tag.id': 'google_apis_playstore', ...screen(1080, 2400, 420)}))).toBe('phone');
    expect(kindOfAvdConfig(ini({'tag.id': 'google_apis_playstore', 'hw.device.name': 'pixel_tablet', ...screen(2560, 1600, 320)}))).toBe('tablet');
    expect(kindOfAvdConfig(ini({'tag.id': 'google_apis_playstore', 'hw.sensor.hinge': 'yes', ...screen(2076, 2152, 390)}))).toBe('foldable');
    expect(kindOfAvdConfig(ini({'tag.id': 'google_apis_playstore', 'hw.device.name': 'desktop_medium', ...screen(1920, 1080, 160)}))).toBe('desktop');
    expect(kindOfAvdConfig(ini({'tag.id': 'android-wear', ...screen(454, 454, 320)}))).toBe('wear');
    expect(kindOfAvdConfig(ini({'tag.id': 'google-tv'}))).toBe('tv');
    expect(kindOfAvdConfig(ini({'tag.id': 'google-xr'}))).toBe('xr');
    expect(kindOfAvdConfig(ini({'tag.id': 'ai-glasses'}))).toBe('glasses');
    expect(kindOfAvdConfig(ini({'tag.id': 'android-automotive'}))).toBe('automotive');
  });
});

describe('form factors', () => {
  it('reads keys, combinations, letters and keycodes', async () => {
    const {keyOf} = await import('./drivers/android/formfactor.ts');
    const keys = {tab: 61, back: 4};
    expect(keyOf('back', keys)).toEqual({code: 4, meta: 0});
    expect(keyOf('ctrl+c', keys)).toEqual({code: 31, meta: 0x3000});
    expect(keyOf('ctrl+shift+tab', keys)).toEqual({code: 61, meta: 0x3041});
    expect(keyOf('7', keys)).toEqual({code: 14, meta: 0});
    expect(keyOf('264', keys)).toEqual({code: 264, meta: 0});
    expect(() => keyOf('hyper+x', keys)).toThrow(/unknown modifier/);
    expect(() => keyOf('nosuchkey', keys)).toThrow(/unknown key/);
  });

  it('reads fold states and finds the app task', async () => {
    const {parseDeviceStates, taskIdOf} = await import('./drivers/android/formfactor.ts');
    const states = "Supported states: [\n  DeviceState{identifier=0, name='CLOSED', app_accessible=true},\n  DeviceState{identifier=1, name='HALF_OPENED', app_accessible=true},\n]";
    expect(parseDeviceStates(states)).toEqual([{id: '0', name: 'CLOSED'}, {id: '1', name: 'HALF_OPENED'}]);
    const dump = '  * Task{1a2b #12 type=home A=10001:com.example.launcher}\n  * Task{3c4d #63 type=standard A=10222:com.example.app U=0 visible=true}\n';
    expect(taskIdOf(dump, 'com.example.app')).toBe('63');
    expect(taskIdOf(dump, 'com.example')).toBeUndefined();
  });

  it('folds to a state and dismisses the keyguard folding put up', async () => {
    const {posture} = await import('./drivers/android/formfactor.ts');
    const calls: string[] = [];
    const shell = async (_s: string, c: string) => {
      calls.push(c);
      return c.includes('print-states') ? "DeviceState{identifier=0, name='CLOSED'}\nDeviceState{identifier=3, name='OPENED'}" : '';
    };
    await posture(shell, 'emulator-5554', 'closed');
    expect(calls).toEqual(['cmd device_state print-states', 'cmd device_state state 0', 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard']);
  }, 10_000);
});

describe('watch and window helpers', () => {
  it('reads Wear OS debug broadcast results', async () => {
    const {parseBroadcast} = await import('./drivers/android/formfactor.ts');
    expect(parseBroadcast('Broadcast completed: result=1, data="Index=[0]"')).toEqual({ok: true, data: 'Index=[0]', code: 1});
    expect(parseBroadcast('Broadcast completed: result=2, data="set-watchface failed."')).toMatchObject({ok: false, code: 2});
    expect(parseBroadcast('Broadcast completed: result=0')).toMatchObject({ok: false, code: 0});
  });

  it('swipes in the topmost app window, not a larger scroller behind it', async () => {
    const {buildSnapshot, swipeArea} = await import('./ui/snapshot.ts');
    const windows = [
      {type: 'app', title: 'small app window', pkg: 'com.example.app'},
      {type: 'app', title: 'launcher', pkg: 'com.example.launcher'},
    ];
    const snap = buildSnapshot(windows, [
      {p: -1, w: 0, c: 'FrameLayout', b: [0, 0, 600, 900]},
      {p: 0, w: 0, c: 'ScrollView', b: [0, 200, 600, 900], f: 's'},
      {p: -1, w: 1, c: 'FrameLayout', b: [0, 0, 3840, 2160]},
      {p: 2, w: 1, c: 'RecyclerView', b: [0, 0, 3840, 2100], f: 's'},
    ]);
    expect(swipeArea(snap, 3840, 2160)).toEqual([0, 200, 600, 900]);
  });
});

describe('screens', () => {
  it('finds the lit screen of a foldable and the png after screencap warnings', async () => {
    const {physicalDisplays, pngFrom} = await import('./drivers/android/formfactor.ts');
    const dump = '  DisplayDeviceInfo{"Built-in Screen": uniqueId="local:111", 1080 x 2364, state OFF, x}\n  DisplayDeviceInfo{"Built-in Screen": uniqueId="local:222", 2076 x 2152, state ON, y}\n  DisplayDeviceInfo{"Overlay": uniqueId="overlay:1", state ON}';
    expect(physicalDisplays(dump)).toEqual([{id: '111', on: false}, {id: '222', on: true}]);
    const png = Buffer.concat([Buffer.from('[Warning] Multiple displays were found\n'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2])]);
    expect([...pngFrom(png)]).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2]);
  });
});

describe('plain wait', () => {
  it('pauses for seconds with no target or device, and keeps a bare number a text selector', async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const {formatResult} = await import('./format.ts');
    const {parseArgs, toCall} = await import('./cli.ts');
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({}));
    const engine = await Engine.create(path.join(dir, 'pitbox.config.json'));
    const r = (await engine.methods.wait({seconds: 0.2})) as {ms: number; paused: boolean};
    expect(r.paused).toBe(true);
    // Date.now on Windows moves in steps of about 16 ms: a 200 ms pause can read as 185.
    expect(r.ms).toBeGreaterThanOrEqual(180);
    expect(formatResult('wait', r)).toMatch(/^waited 0\.\ds$/);
    await expect(engine.methods.wait({})).rejects.toThrow(/seconds=<n>/);
    await expect(engine.methods.wait({seconds: 10_000})).rejects.toThrow(/at most/);
    expect(toCall(parseArgs(['wait', '5s']))).toMatchObject({method: 'wait', params: {seconds: '5'}});
    expect(toCall(parseArgs(['wait', '5']))).toMatchObject({method: 'wait', params: {target: '5'}});
    expect(formatResult('wait', {ms: 40, gone: true})).toBe('gone in 40 ms');
  });
});

describe('trace lookup', () => {
  it("finds an action's trace id in the stand's service logs, and says so when nothing logged it", async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({services: {api: {start: 'node api.js'}, db: {start: 'node db.js'}}}));
    const engine = await Engine.create(path.join(dir, 'pitbox.config.json'));
    const id = 'ab'.repeat(16);
    fs.mkdirSync(path.dirname(engine.services.logFile('api')), {recursive: true});
    fs.writeFileSync(engine.services.logFile('api'), `GET /health\nGET /feed trace=${id} 200 12ms\nPOST /like trace=${'cd'.repeat(16)}\nSELECT * FROM feed -- trace=${id}\n`);
    fs.writeFileSync(engine.services.logFile('db'), 'ready\n');
    const r = (await engine.methods.trace({id: id.toUpperCase()})) as {found: {name: string; lines: string[]}[]; searched: number};
    expect(r.searched).toBe(2);
    expect(r.found).toEqual([{name: 'api', lines: [`GET /feed trace=${id} 200 12ms`, `SELECT * FROM feed -- trace=${id}`]}]);
    await expect(engine.methods.trace({})).rejects.toThrow(/no action has carried a trace yet/);
    await expect(engine.methods.trace({id: 'nope'})).rejects.toThrow(/32 hex characters/);
  });
});

describe('android perf', () => {
  it('reports no frame times when nothing was drawn, not the empty histogram top bucket', async () => {
    const {AndroidDriver} = await import('./drivers/android/driver.ts');
    const {formatResult} = await import('./format.ts');
    const gfx = 'Total frames rendered: 0\nJanky frames: 0 (0.00%)\n50th percentile: 4950ms\n90th percentile: 4950ms\n99th percentile: 4950ms\n';
    const driver = Object.create(AndroidDriver.prototype) as InstanceType<typeof AndroidDriver>;
    driver.shell = async (_serial: string, command: string) => (command.includes('gfxinfo') ? gfx : '        TOTAL PSS:   724000');
    const r = await driver.perf('emulator-5554', 'com.example.app');
    expect(r).toMatchObject({frames: 0, p50: undefined, p90: undefined, p99: undefined, memoryMb: 707});
    const text = formatResult('perf', r);
    expect(text).toMatch(/^frames 0 — nothing drawn since the reset/);
    expect(text).not.toContain('4950');
  });
});

describe('xr emulator surroundings', () => {
  it('reads back the options it writes', async () => {
    const {decodeXrOptions, encode} = await import('./drivers/android/emulatorGrpc.ts');
    expect(decodeXrOptions(Buffer.alloc(0))).toEqual({environment: 0, passthrough: 0, dimming: 0});
    const o = decodeXrOptions(encode.xrOptions({environment: 1, passthrough: 1, dimming: 0.5}));
    expect(o).toEqual({environment: 1, passthrough: 1, dimming: 0.5});
    // What the emulator answered for night with full passthrough.
    expect(decodeXrOptions(Buffer.from('0801150000803f', 'hex'))).toEqual({environment: 1, passthrough: 1, dimming: 0});
  });
});

describe('answers of the stand and the forwards', () => {
  it('say which actor stopped and where the ports were forwarded', async () => {
    const {formatResult} = await import('./format.ts');
    expect(formatResult('actorStop', {name: 'p1', type: 'peer', port: 5, pid: 9})).toBe('stopped actor p1 (peer)');
    expect(formatResult('reverse', {applied: [{serial: 'emulator-5554', ports: [4100]}], ports: [4100]})).toBe('forwarded to devices: 4100 · set up on emulator-5554');
    expect(formatResult('reverse', {applied: [], ports: [4100], devices: 1})).toBe('forwarded to devices: 4100 · already in place');
    expect(formatResult('reverse', {applied: [], ports: [4100], devices: 0})).toBe('forwarded to devices: 4100 · no Android device online');
  });

  it('report an app that is not running instead of failing on pidof', async () => {
    const {AndroidDriver} = await import('./drivers/android/driver.ts');
    const d = new AndroidDriver();
    (d as unknown as {shell: () => Promise<string>}).shell = async () => {
      throw new Error('adb shell failed: pidof com.example.app');
    };
    expect(await d.logs('emulator-5554', {pkg: 'com.example.app'})).toEqual(['(com.example.app is not running)']);
  });
});

describe('network back online', () => {
  it('waits for the device to have a network again', async () => {
    const {AndroidDriver} = await import('./drivers/android/driver.ts');
    const d = new AndroidDriver();
    let polls = 0;
    (d as unknown as {shell: (s: string, c: string) => Promise<string>}).shell = async (_s, c) => (c.startsWith('dumpsys') ? (++polls < 3 ? 'Active default network: none' : 'Active default network: 108') : '');
    expect(await d.network('emulator-5554', 'online')).toMatch(/^airplane mode off · connected in \d/);
    expect(polls).toBe(3);
  }, 10_000);
});

describe('a cold start', () => {
  it("waits for the stopped app's window to go before it launches again", async () => {
    const {AndroidDriver} = await import('./drivers/android/driver.ts');
    const d = new AndroidDriver();
    const calls: string[] = [];
    let left = 2;
    (d as unknown as {shell: (s: string, c: string) => Promise<string>}).shell = async (_s, c) => {
      calls.push(c.split(' ').slice(0, 3).join(' '));
      if (c.startsWith('dumpsys window')) return String(left-- > 0 ? 1 : 0);
      if (c.startsWith('am start')) return 'TotalTime: 300';
      return '';
    };
    (d as unknown as {launcherActivity: () => Promise<string>}).launcherActivity = async () => 'com.example.app/.Main';
    expect(await d.open('emulator-5554', 'com.example.app', {relaunch: true})).toMatchObject({totalMs: 300});
    expect(calls.filter(c => c.startsWith('dumpsys window'))).toHaveLength(3);
    expect(calls.indexOf('am start -W')).toBeGreaterThan(calls.lastIndexOf('dumpsys window windows'));
  });
});

describe('the device list', () => {
  it('says why there are no simulators when they cannot be read', async () => {
    const {formatResult} = await import('./format.ts');
    expect(formatResult('devices', {devices: [], avds: [], simulators: [], simulatorsError: 'the Mac at http://mac.example.test:7700 refused the token'})).toBe('no devices online\n✗ simulators: the Mac at http://mac.example.test:7700 refused the token');
  });
});

describe('paths in answers', () => {
  it('shows a path under the project with forward slashes, on Windows too', () => {
    expect(shownPath('/p', '/p/.pitbox/downloads/demo/a.pdf', path.posix)).toBe('.pitbox/downloads/demo/a.pdf');
    expect(shownPath('C:\\work\\p', 'C:\\work\\p\\.pitbox\\downloads\\demo', path.win32)).toBe('.pitbox/downloads/demo');
  });
});

describe('the npm package', () => {
  it('ships every Apple runner source directory that pitbox builds on the Mac', () => {
    const files: string[] = JSON.parse(fs.readFileSync('package.json', 'utf8')).files;
    const shipped = (p: string) => files.some(f => f === p || f.startsWith(`${p}/`) || p.startsWith(`${f}/`));
    // sources.sha256 is the record of the runner version test, not built.
    const missing = fs.readdirSync('runners/apple').filter(e => !e.startsWith('.') && e !== 'sources.sha256').map(e => `runners/apple/${e}`).filter(p => !shipped(p));
    expect(missing).toEqual([]);
  });
});

describe('the CLI start', () => {
  it('loads no config schema: every call would pay for zod, which only the daemon needs', () => {
    const probe = "const {registerHooks} = await import('node:module'); const seen = []; registerHooks({load(u, c, n) { seen.push(u); return n(u, c); }}); await import('./src/cli.ts'); console.log(JSON.stringify(seen.filter(u => /zod|schema/.test(u))));";
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {encoding: 'utf8'});
    expect(out.stderr.replace(/.*ExperimentalWarning.*\n?|.*node --trace-warnings.*\n?/g, '')).toBe('');
    expect(JSON.parse(out.stdout)).toEqual([]);
  });
});

describe('android runner start', () => {
  it('passes --no-hidden-api-checks only where am takes it (API 28 and later)', () => {
    expect(instrumentCommand(26)).not.toContain('--no-hidden-api-checks');
    expect(instrumentCommand(27)).not.toContain('--no-hidden-api-checks');
    expect(instrumentCommand(28)).toContain('--no-hidden-api-checks');
    expect(instrumentCommand(36)).toContain('--no-hidden-api-checks');
    // An unreadable level keeps the option, as before.
    expect(instrumentCommand(Number.NaN)).toContain('--no-hidden-api-checks');
    expect(instrumentCommand(26)).toMatch(/^rm -f \S+; nohup am instrument -w -r dev\.pitbox\.runner\/\.RunnerInstrumentation > \S+ 2>&1 &$/);
  });
});

describe('android runner after adbd restarted', () => {
  it('takes a tree without any window for a runner whose UiAutomation died, and nothing else', () => {
    expect(deadTree('tree', {windows: [], nodes: []})).toBe(true);
    expect(deadTree('tree', {windows: [{type: 'app'}], nodes: []})).toBe(false);
    expect(deadTree('info', {windows: []})).toBe(false);
    expect(deadTree('tree', {})).toBe(false);
  });
});

describe('isUnresolvedLink', () => {
  it('tells a link no activity takes (a release build without the connect library) from other launch failures', () => {
    expect(isUnresolvedLink(new Error('launch failed: Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=pitbox.com.x://connect/... }'))).toBe(true);
    expect(isUnresolvedLink(new Error('launch failed: Error: Activity class {com.x/.Main} does not exist'))).toBe(false);
    expect(isUnresolvedLink('adb: device offline')).toBe(false);
  });
});

describe('engine boolean parameters', () => {
  it('reads true and false as the CLI, a flow and the MCP tool give them, and nothing when absent', () => {
    for (const v of [true, 'true', '1', 1]) expect(bool({reduceMotion: v}, 'reduceMotion')).toBe(true);
    for (const v of [false, 'false', '0', 0]) expect(bool({reduceMotion: v}, 'reduceMotion')).toBe(false);
    expect(bool({}, 'reduceMotion')).toBeUndefined();
  });

  it('refuses any other value by name instead of reading it as false', () => {
    // `settings reduceMotion=on` turned Reduce Motion off and answered "reduce motion off".
    expect(() => bool({reduceMotion: 'on'}, 'reduceMotion')).toThrow('parameter reduceMotion must be true or false, got "on"');
    expect(() => bool({dark: 'yes'}, 'dark')).toThrow(/dark must be true or false/);
  });
});

describe('engine numeric parameters', () => {
  it('reads a number given as a string or a number, and nothing when absent', () => {
    expect(num({duration: '450'}, 'duration')).toBe(450);
    expect(num({duration: 450}, 'duration')).toBe(450);
    expect(num({}, 'duration')).toBeUndefined();
  });

  it('refuses a value that is not a number by name instead of passing NaN on as a timeout', () => {
    // `pitbox swipe down id=list` put `id=list` where the duration goes: it became "timed out after NaN ms"
    expect(() => num({duration: 'id=list'}, 'duration')).toThrow('parameter duration must be a number, got "id=list"');
  });
});

describe('token check', () => {
  it('takes only the exact token, and no header, a list or a prefix of it', async () => {
    const {tokenMatches} = await import('./util/net.ts');
    expect(tokenMatches('s3cret', 's3cret')).toBe(true);
    expect(tokenMatches('s3cre', 's3cret')).toBe(false);
    expect(tokenMatches(undefined, 's3cret')).toBe(false);
    expect(tokenMatches(['s3cret'], 's3cret')).toBe(false);
  });
});

describe('react native cli check', () => {
  it('flags a dev server api before 20, which runs commands sent to its open-url', async () => {
    const {communityCliVulnerable} = await import('./doctor/rules.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-rncli-'));
    try {
      expect(communityCliVulnerable(root)).toBeUndefined();
      const dir = path.join(root, 'node_modules', '@react-native-community', 'cli-server-api');
      fs.mkdirSync(dir, {recursive: true});
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({version: '18.0.0'}));
      expect(communityCliVulnerable(root)).toBe('18.0.0');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({version: '20.0.2'}));
      expect(communityCliVulnerable(root)).toBeUndefined();
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('a command past its time limit', () => {
  it.skipIf(process.platform === 'win32')('is stopped with what it started, and answers on time even when a pipe stays open', async () => {
    const {runShell, isAlive} = await import('./util/proc.ts');
    const t0 = Date.now();
    const r = await runShell('sleep 7 & echo $!; wait', {timeoutMs: 800});
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
    const pid = Number(r.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    await new Promise(res => setTimeout(res, 200));
    expect(isAlive(pid)).toBe(false);
    const piped = Date.now();
    await runShell('sleep 6 | cat', {timeoutMs: 800});
    expect(Date.now() - piped).toBeLessThan(4000);
  });
});

describe('killing a process tree', () => {
  it('never takes a pid of 0 or below, which names the caller itself', async () => {
    const {killTree, killTreeAndWait} = await import('./util/proc.ts');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      killTree(0);
      killTree(-1);
      expect(await killTreeAndWait(0)).toBe(true);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe('stand output', () => {
  it('says when forwards to devices failed and when a device would not shut down', async () => {
    const {formatResult} = await import('./format.ts');
    const up = formatResult('up', {services: [], forwards: [], forwardsError: 'adb reverse could not forward 8081 to emulator-5554'});
    expect(up).toContain('⚠ forwards to devices: adb reverse could not forward 8081');
    const down = formatResult('down', {services: [], devices: {released: [], notShutDown: ['Pixel: timed out (still leased)']}});
    expect(down).toContain('⚠ not shut down: Pixel: timed out');
  });
});

describe('log rotation', () => {
  it('moves a log past its size aside, once, and leaves a small one', async () => {
    const {rotateLog} = await import('./util/files.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-rotate-'));
    const log = path.join(dir, 'daemon.log');
    fs.writeFileSync(log, 'x'.repeat(200));
    rotateLog(log, 100);
    expect(fs.existsSync(log)).toBe(false);
    expect(fs.readFileSync(`${log}.1`, 'utf8')).toHaveLength(200);
    fs.writeFileSync(log, 'small');
    rotateLog(log, 100);
    expect(fs.readFileSync(log, 'utf8')).toBe('small');
    rotateLog(path.join(dir, 'missing.log'), 100);
    fs.rmSync(dir, {recursive: true, force: true});
  });
});

describe('daemon call timeouts', () => {
  it('waits hours for a build or a suite and a quarter of an hour for an action', async () => {
    const {callTimeoutMs} = await import('./daemon/client.ts');
    expect(callTimeoutMs('suite')).toBeGreaterThan(2 * 60 * 60_000);
    expect(callTimeoutMs('build')).toBeGreaterThan(2 * 60 * 60_000);
    expect(callTimeoutMs('press')).toBe(15 * 60_000);
  });
});

describe('config keys pitbox does not know', () => {
  it('are named, typos above all, while known and editor keys pass clean', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-keys-'));
    const file = path.join(dir, 'pitbox.config.json');
    fs.writeFileSync(file, JSON.stringify({$schema: './schema.json', app: {android: 'com.example.app'}, devServer: {port: 1}, services: {api: {start: 'x', healthcheck: 'tcp:1'}}}));
    expect((await loadConfig({file})).unknownKeys).toEqual(['devServer', 'services.api.healthcheck']);
    // Every key the schema knows, defaults and transforms included, passes clean.
    fs.writeFileSync(file, JSON.stringify({app: {android: 'com.example.app', watch: {android: 'com.example.app'}}, services: {api: {start: 'x', health: 'tcp:1', expose: [1]}}, devserver: {port: 18081}}));
    expect((await loadConfig({file})).unknownKeys).toBeUndefined();
    fs.rmSync(dir, {recursive: true, force: true});
  });
});

describe('doctor on config keys', () => {
  it('warns of each key pitbox does not know', async () => {
    const {runDoctor} = await import('./doctor/run.ts');
    const ctx = {root: '/work/app', config: {}, unknownKeys: ['devServer'], services: {} as never, exposedPorts: []};
    const r = await runDoctor(ctx, {only: ['config-keys']});
    expect(r.findings).toEqual([expect.objectContaining({rule: 'config-keys', severity: 'warn', message: expect.stringContaining('devServer')})]);
    await expect(runDoctor(ctx, {only: ['config-kyes']})).rejects.toThrow(/no doctor rule config-kyes/);
  });
});

describe('a command filled from a template', () => {
  it.skipIf(process.platform === 'win32')('keeps every value text, inside the template\'s own quotes too', async () => {
    const {runShell} = await import('./util/proc.ts');
    // Run as a command, either substitution prints PWNED; kept as text, the output holds only the split word.
    const evil = `a'b"c $(echo PW''NED) \`echo PW""NED\` \\ end`;
    for (const template of ['printf %s {v}', "printf %s '{v}'", 'printf %s "{v}"', `node -e "process.stdout.write('{v}'.length + ':' + process.argv.length)"`]) {
      const cmd = fillCommand(template, {v: evil}, 'sh');
      const r = await runShell(cmd, {shell: '/bin/sh'});
      expect(r.stdout, template).not.toContain('PWNED');
      if (template.startsWith('printf')) expect(r.stdout, template).toBe(evil);
    }
  });
});

describe('a file name a caller passes', () => {
  it('stays inside the folder it is meant for', async () => {
    const {inside} = await import('./util/files.ts');
    const root = path.join(os.tmpdir(), 'pitbox-root');
    expect(inside(root, 'reports/junit.xml', 'a report')).toBe(path.join(root, 'reports', 'junit.xml'));
    expect(() => inside(root, '../../.ssh/authorized_keys', 'a report')).toThrow(/must stay inside/);
    expect(() => inside(root, path.join(os.homedir(), '.zshrc'), 'a report')).toThrow(/must stay inside/);
    expect(() => inside(root, '.', 'a report')).toThrow(/must stay inside/);
  });
});

describe('app ids in a call', () => {
  it('refuses one a device shell would read as a command', async () => {
    const {checkAppIds} = await import('./daemon/engine.ts');
    expect(() => checkAppIds({pkg: 'com.example.app'})).not.toThrow();
    expect(() => checkAppIds({bundle: 'com.example.my-app.watchkitapp'})).not.toThrow();
    expect(() => checkAppIds({app: 'My App'})).not.toThrow();
    expect(() => checkAppIds({pkg: 'com.example.app; reboot'})).toThrow(/not a package name/);
    expect(() => checkAppIds({package: '$(id)'})).toThrow(/not a package name/);
  });

  it('refuses a config whose app id is not one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-appid-'));
    const file = path.join(dir, 'pitbox.config.json');
    fs.writeFileSync(file, JSON.stringify({app: {android: 'com.example.app && reboot'}}));
    await expect(loadConfig({file})).rejects.toThrow(/app.android: a package name or bundle id/);
    fs.rmSync(dir, {recursive: true, force: true});
  });
});

describe('a snapshot since a screen', () => {
  it('says unchanged, or only what changed, with the hash for the next one', async () => {
    const {formatResult} = await import('./format.ts');
    expect(formatResult('snapshot', {unchanged: true, hash: 'ab12cd34'})).toBe('unchanged · screen ab12cd34');
    expect(formatResult('snapshot', {diff: ['+ @e9 text "Saved"'], since: 'ab12cd34', hash: 'ef56ab78'})).toBe('changed since ab12cd34:\n+ @e9 text "Saved"\nscreen ef56ab78');
    expect(formatResult('snapshot', {lines: ['@e1 button "Go"'], hash: 'ef56ab78'})).toBe('@e1 button "Go"\nscreen ef56ab78');
    expect(formatResult('snapshot', {lines: [], of: 0, hash: 'ef56ab78'})).toBe('(empty screen)\nscreen ef56ab78');
    expect(formatResult('snapshot', {lines: [], of: 12, hash: 'ef56ab78'})).toBe('(no line matches, of 12)\nscreen ef56ab78');
  });

  it('keeps the last screens shown by their hash, the same lines under the same hash', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {buildSnapshot} = await import('./ui/snapshot.ts');
    const ui = new DeviceUi({call: async () => ({}), stop: async () => undefined} as never);
    const screen = (t: string) => buildSnapshot([{type: 'app', title: '', pkg: 'com.example.app'}], [{p: -1, w: 0, c: 'Button', b: [0, 0, 10, 10], t, f: 'c'}]);
    const first = ui.remember(screen('A'));
    expect(ui.remember(screen('A'))).toBe(first);
    for (let i = 0; i < 8; i++) ui.remember(screen(`B${i}`));
    expect(ui.shownAs(first)).toBeUndefined();
  });
});

describe('a filtered snapshot', () => {
  it('keeps the lines inside a container, the controls, or those holding the words, with the screen refs', async () => {
    const {buildSnapshot, filterSnapshot} = await import('./ui/snapshot.ts');
    const snap = buildSnapshot(
      [{type: 'app', title: '', pkg: 'com.example.app'}],
      [
        {p: -1, w: 0, c: 'Frame', b: [0, 0, 100, 200], id: 'root'},
        {p: 0, w: 0, c: 'Frame', b: [0, 0, 100, 50], id: 'header'},
        {p: 1, w: 0, c: 'Button', b: [0, 0, 50, 50], t: 'Back', f: 'c'},
        {p: 1, w: 0, c: 'TextView', b: [50, 0, 100, 50], t: 'Title'},
        {p: 0, w: 0, c: 'Button', b: [0, 100, 100, 150], t: 'Save', f: 'c'},
      ],
    );
    const refOf = (t: string) => snap.lines.find(l => l.includes(`"${t}"`))!;
    expect(filterSnapshot(snap, {})).toBe(snap.lines);
    expect(filterSnapshot(snap, {grep: 'save'})).toEqual([refOf('Save')]);
    expect(filterSnapshot(snap, {grep: '/^@e\\d+ button "(Back|Save)"/'})).toEqual([refOf('Back'), refOf('Save')]);
    expect(filterSnapshot(snap, {interactive: true})).toEqual([refOf('Back'), refOf('Save')]);
    const inHeader = filterSnapshot(snap, {in: 'id=header'});
    expect(inHeader).toContain(refOf('Back'));
    expect(inHeader).toContain(refOf('Title'));
    expect(inHeader).not.toContain(refOf('Save'));
  });
});

describe('a command that prints more than run keeps', () => {
  it('keeps the last part of each stream and says how much went', async () => {
    const {run} = await import('./util/proc.ts');
    const r = await run(process.execPath, ['-e', "process.stdout.write('a'.repeat(5000) + 'END'); process.stderr.write('e'.repeat(3000))"], {keepBytes: 1000});
    expect(r.stdout).toHaveLength(1000);
    expect(r.stdout.endsWith('aEND')).toBe(true);
    expect(r.stderr).toMatch(/^\[pitbox: the first 4003 bytes of stdout were dropped, only the last 1000 kept\]\n\[pitbox: the first 2000 bytes of stderr were dropped/);
    expect(r.stderr.endsWith('e'.repeat(1000))).toBe(true);
  });
});

describe('a long project document', () => {
  it('comes 200 lines at a time, with where to read on', async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'guide.md'), Array.from({length: 1000}, (_, i) => `## Part ${i}\ntext ${i}`).join('\n'));
    fs.writeFileSync(path.join(dir, 'pitbox.config.json'), JSON.stringify({docs: {guide: 'guide.md'}}));
    const engine = await Engine.create(path.join(dir, 'pitbox.config.json'));
    const all = (await engine.methods.docs({name: 'guide', op: 'lines', from: 1, to: 99_999})) as {lines: string[]};
    expect(all.lines).toHaveLength(201);
    expect(all.lines.at(-1)).toBe('… 1800 more lines: lines from 201');
    const toc = (await engine.methods.docs({name: 'guide'})) as {lines: string[]};
    expect(toc.lines).toHaveLength(201);
    expect(toc.lines.at(-1)).toMatch(/^… 800 more lines: /);
  });
});

describe('install from a subfolder', () => {
  it('names the file from the shell folder, so the daemon in the project root finds it', async () => {
    const {parseArgs, toCall} = await import('./cli.ts');
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'app.apk'), '');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(toCall(parseArgs(['install', 'app.apk']))).toMatchObject({params: {apk: path.join(fs.realpathSync(dir), 'app.apk')}});
      expect(toCall(parseArgs(['install', 'missing.apk']))).toMatchObject({params: {apk: 'missing.apk'}});
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('the notes of a flow', () => {
  it('list 20 at most, with how many more there were', async () => {
    const {formatResult} = await import('./format.ts');
    const notes = Array.from({length: 30}, (_, i) => `note ${i}`);
    const out = formatResult('run', {ok: true, steps: 30, ms: 1000, notes} as never).split('\n');
    expect(out).toContain('note 19');
    expect(out).not.toContain('note 20');
    expect(out.at(-1)).toBe('… 10 more notes');
  });
});

describe('a list flag given again', () => {
  it('adds to the list, each value whole, instead of keeping the last', async () => {
    const {parseArgs, toCall} = await import('./cli.ts');
    expect(toCall(parseArgs(['visual', 'home', '--mask', 'id=clock', '--mask', 'text=Live now']))).toMatchObject({params: {masks: ['id=clock', 'text=Live now']}});
    expect(toCall(parseArgs(['suite', 'flows', '--tags', 'smoke,fast', '--tags=login']))).toMatchObject({params: {tags: ['smoke', 'fast', 'login']}});
    // An empty text empties the field; without one the call says what is missing.
    expect(toCall(parseArgs(['fill', 'id=name', '']))).toMatchObject({method: 'fill', params: {target: 'id=name', text: ''}});
    expect(toCall(parseArgs(['doctor', '--only', 'adb']))).toMatchObject({params: {only: ['adb']}});
  });
});
