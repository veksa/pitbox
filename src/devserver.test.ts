// Dev server pieces against fakes: the watcher patch in a child process, the proxy in front of a fake bundler.

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {WebSocket as WsClient} from 'ws';
import {BytecodeCache} from './devserver/hermes.ts';
import {appBootedAt, DevProxy, eagerUrl, isNativeBundleRequest, trustedHost, trustedOrigin} from './devserver/proxy.ts';
import {freePort} from './util/net.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-dev-'));

describe('ports', () => {
  it("refuses a port another process serves on the wildcard address, which a loopback bind would quietly steal", async () => {
    // The probe drops the connection at once, so writing back resets: the error is expected, not a failure.
    const other = net.createServer(s => s.on('error', () => {}).end('theirs'));
    await new Promise<void>(r => other.listen(0, '::', () => r()));
    const port = (other.address() as net.AddressInfo).port;
    try {
      await expect(new DevProxy({port, upstreamPort: 1}).start()).rejects.toMatchObject({code: 'EADDRINUSE'});
    } finally {
      other.close();
    }
  });
});

describe('watcher patch', () => {
  it('allows the native watcher of a file map package that hides it behind exports', () => {
    const pkg = path.join(dir, 'app', 'node_modules', 'metro-file-map');
    fs.mkdirSync(path.join(pkg, 'src', 'watchers'), {recursive: true});
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({name: 'metro-file-map', main: 'src/index.js', exports: {'.': './src/index.js'}}));
    fs.writeFileSync(path.join(pkg, 'src', 'watchers', 'NativeWatcher.js'), `"use strict";\nclass NativeWatcher { static isSupported() { return require('os').platform() === 'darwin'; } }\nexports.default = NativeWatcher;\n`);
    fs.writeFileSync(path.join(pkg, 'src', 'index.js'), `exports.supported = () => require('./watchers/NativeWatcher').default.isSupported();\n`);
    const preload = pathToFileURL(path.resolve('src/devserver/preload.ts')).href;
    const out = execFileSync(process.execPath, ['--import', preload, '-e', "console.log(require('metro-file-map').supported())"], {cwd: path.join(dir, 'app'), encoding: 'utf8'}).trim();
    expect(out).toBe('true');
  });

  it('drops recursive watch events that carry no file name instead of passing them to the bundler', () => {
    const preload = pathToFileURL(path.resolve('src/devserver/preload.ts')).href;
    const script = [
      "const fs = require('fs');",
      "const seen = [];",
      "const w = fs.watch(process.cwd(), {recursive: true}, (type, name) => seen.push(name));",
      "w.emit('change', 'rename', null);",
      "w.emit('change', 'change', 'a.js');",
      "w.close();",
      "console.log(JSON.stringify(seen));",
    ].join(' ');
    const out = execFileSync(process.execPath, ['--import', preload, '-e', script], {cwd: dir, encoding: 'utf8'}).trim();
    expect(JSON.parse(out)).toEqual(process.platform === 'win32' ? ['a.js'] : [null, 'a.js']);
  });
});

describe('apps of two emulators of one model', () => {
  const app = (id: number, connectedAt: number, booted?: number) => ({id, remote: '', connectedAt, hello: {bundle: 'x', gen: 0, platform: 'android', startedAt: 0, booted}});

  it('are told apart by the moment their device booted, the newest of one device first', () => {
    const apps = [app(1, 10, 1_000_000), app(2, 20, 8_000_000), app(3, 30, 1_000_007), app(4, 40)];
    expect(appBootedAt(apps, 1_000_300)?.id).toBe(3);
    expect(appBootedAt(apps, 8_000_000)?.id).toBe(2);
    expect(appBootedAt(apps, 5_000_000)).toBeUndefined();
  });
});

describe('bundle request rules', () => {
  it('converts only the native main bundle request', () => {
    expect(isNativeBundleRequest('GET', '/index.bundle?platform=android&dev=true', 'multipart/mixed')).toBe(true);
    expect(isNativeBundleRequest('GET', '/en.bundle?platform=android&modulesOnly=true', 'multipart/mixed')).toBe(false);
    expect(isNativeBundleRequest('GET', '/index.bundle?platform=android', undefined)).toBe(false);
    expect(isNativeBundleRequest('GET', '/status', 'multipart/mixed')).toBe(false);
    expect(eagerUrl('/a.bundle?platform=android&lazy=true&dev=true')).toBe('/a.bundle?platform=android&lazy=false&dev=true');
  });
});

describe('proxy', () => {
  let upstream: http.Server;
  let proxy: DevProxy;
  let port: number;
  let compiles = 0;
  /** Appended to every bundle: a file the bundler serves changing where pitbox's watcher does not look. */
  let extra = '';
  const seen: string[] = [];

  beforeAll(async () => {
    const upPort = await freePort();
    port = await freePort();
    upstream = http.createServer((req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/status') return void res.end('packager-status:running');
      if (req.url?.startsWith('/broken.bundle')) return void res.writeHead(500, {'content-type': 'application/json'}).end('{"message":"syntax error"}');
      if (req.url?.includes('.bundle')) return void res.writeHead(200, {'content-type': 'application/javascript'}).end(`var src = ${JSON.stringify(req.url)};${extra}`);
      res.writeHead(404).end();
    });
    upstream.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', d => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
    });
    await new Promise<void>(r => upstream.listen(upPort, '127.0.0.1', () => r()));
    proxy = new DevProxy({
      port,
      upstreamPort: upPort,
      bytecode: {
        compile: async src => {
          compiles++;
          return Buffer.concat([Buffer.from('HBC:'), src]);
        },
        cache: new BytecodeCache(path.join(dir, 'cache')),
      },
    });
    await proxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
    upstream.closeAllConnections();
    upstream.close();
  });

  const get = (url: string, accept?: string) =>
    fetch(`http://127.0.0.1:${port}${url}`, {headers: accept ? {accept} : {}}).then(async r => ({status: r.status, body: await r.text()}));

  const raw = (headers: Record<string, string>, url = '/status') =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({host: '127.0.0.1', port, path: url, headers}, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('upgrade', res => {
        res.socket.destroy();
        resolve(101);
      });
      req.on('error', reject);
      req.end();
    });

  it('refuses a Host that is not this machine, as a page that pointed its domain here sends, and a page origin on a socket', async () => {
    expect(await raw({host: `localhost:${port}`})).toBe(200);
    expect(await raw({host: `10.0.2.2:${port}`})).toBe(200);
    expect(await raw({host: `attacker.example.test:${port}`})).toBe(403);
    const ws = {connection: 'Upgrade', upgrade: 'websocket', host: `localhost:${port}`};
    expect(await raw({...ws, origin: 'http://attacker.example.test'}, '/debugger-proxy')).toBe(403);
    expect(await raw({...ws, origin: 'null'}, '/debugger-proxy')).toBe(403);
    expect(await raw({...ws, origin: 'devtools://devtools'}, '/debugger-proxy')).toBe(101);
    expect(await raw(ws, '/debugger-proxy')).toBe(101);
  });

  it('tells hosts and origins of this machine from any other', () => {
    for (const ok of ['localhost:8081', '127.0.0.1:8081', '[::1]:8081', '192.168.1.20:8081', 'app.localhost', undefined]) expect(trustedHost(ok)).toBe(true);
    expect(trustedHost('devbox.example.test:8081', 'devbox.example.test')).toBe(true);
    for (const bad of ['attacker.example.test:8081', 'localhost.attacker.example.test', '%%%']) expect(trustedHost(bad)).toBe(false);
    expect(trustedOrigin('http://localhost:8081')).toBe(true);
    expect(trustedOrigin('chrome-devtools://devtools')).toBe(true);
    expect(trustedOrigin('https://attacker.example.test')).toBe(false);
  });

  it('answers a failed request with its status, and a mock with its body', async () => {
    proxy.setRules([
      {id: 'f1', kind: 'http', match: '/a', action: 'fail', status: 503},
      {id: 'f2', kind: 'http', match: '/b', action: 'fail'},
      {id: 'm1', kind: 'http', match: '/c', action: 'mock', body: 'mocked'},
    ]);
    expect(await get('/pitbox/mock/f1')).toEqual({status: 503, body: '503 from pitbox'});
    expect((await get('/pitbox/mock/f2')).status).toBe(404);
    expect(await get('/pitbox/mock/m1')).toEqual({status: 200, body: 'mocked'});
    proxy.setRules([]);
  });

  it('gives a device its own network rules, and leaves the apps on other devices theirs', async () => {
    const apps = await Promise.all(
      [1, 2].map(async n => {
        const ws = new WsClient(`ws://127.0.0.1:${port}/pitbox/app`);
        const got: string[][] = [];
        ws.on('message', raw => {
          const m = JSON.parse(String(raw)) as {type: string; rules?: {id: string}[]};
          if (m.type === 'rules') got.push(m.rules!.map(r => r.id));
        });
        await new Promise(r => ws.on('open', r));
        ws.send(JSON.stringify({type: 'hello', bundle: 'x', gen: 0, platform: 'ios', startedAt: n}));
        return {ws, got};
      }),
    );
    try {
      await expect.poll(() => proxy.apps().filter(a => a.hello).length).toBe(2);
      const appOf = async (device: string) => proxy.apps().find(a => String(a.hello?.startedAt) === device)?.id;
      expect(await proxy.setRules([{id: 'all', match: '/a', action: 'fail'}, {id: 'one', match: '*', action: 'fail', device: '1', platform: 'ios'}], appOf)).toEqual([]);
      await expect.poll(() => apps.map(a => a.got.at(-1))).toEqual([['all', 'one'], ['all']]);
      // A device whose app is not running is named: it gets the rules when it connects.
      expect(await proxy.setRules([{id: 'late', match: '*', action: 'fail', device: 'D-3', platform: 'android'}])).toEqual(['D-3']);
    } finally {
      await proxy.setRules([]);
      for (const a of apps) a.ws.terminate();
    }
  });

  it('never makes the device wait for a compile: source first, bytecode from cache once it is ready', async () => {
    const a = await get('/main.bundle?platform=android&lazy=true', 'multipart/mixed');
    expect(a.status).toBe(200);
    expect(a.body).toBe('var src = "/main.bundle?platform=android&lazy=false";');
    await proxy.whenIdle();
    const b = await get('/main.bundle?platform=android&lazy=true', 'multipart/mixed');
    expect(b.body).toBe('HBC:var src = "/main.bundle?platform=android&lazy=false";');
    const c = await get('/main.bundle?platform=android&lazy=true', 'multipart/mixed');
    expect(c.body).toBe(b.body);
    expect(compiles).toBe(1);
    expect(proxy.stats.cacheHits).toBeGreaterThanOrEqual(1);
    expect(proxy.mainUrls.get('android')).toBe('/main.bundle?platform=android&lazy=true');
  });

  it('rechecks the source after a file change but does not recompile identical output', async () => {
    const before = seen.length;
    proxy.filesChanged();
    await get('/main.bundle?platform=android&lazy=true', 'multipart/mixed');
    expect(seen.length).toBe(before + 1);
    expect(compiles).toBe(1);
  });

  it('serves new code after a change outside the watched folder, which leaves the generation as it was', async () => {
    const url = '/main.bundle?platform=android&lazy=true';
    const generation = proxy.generation;
    await get(url, 'multipart/mixed');
    await proxy.whenIdle();
    expect((await get(url, 'multipart/mixed')).body).toBe('HBC:var src = "/main.bundle?platform=android&lazy=false";');
    extra = 'var linked = 2;';
    try {
      // Source first while the new bytecode compiles, then the new bytecode: never the cached old one.
      expect((await get(url, 'multipart/mixed')).body).toBe('var src = "/main.bundle?platform=android&lazy=false";var linked = 2;');
      await proxy.whenIdle();
      expect((await get(url, 'multipart/mixed')).body).toBe('HBC:var src = "/main.bundle?platform=android&lazy=false";var linked = 2;');
      expect(proxy.generation).toBe(generation);
    } finally {
      extra = '';
    }
    // Back to the old output: its bytecode is still cached, so nothing is compiled again.
    const before = compiles;
    expect((await get(url, 'multipart/mixed')).body).toBe('HBC:var src = "/main.bundle?platform=android&lazy=false";');
    expect(compiles).toBe(before);
  });

  it('passes lazy bundles and other requests through as they are', async () => {
    const lazy = await get('/en.bundle?platform=android&modulesOnly=true&lazy=true');
    expect(lazy.body).toBe('var src = "/en.bundle?platform=android&modulesOnly=true&lazy=true";');
    expect((await get('/status')).body).toBe('packager-status:running');
    expect(proxy.stats.requests.some(r => r.kind === 'lazy')).toBe(true);
  });

  it('relays bundler errors instead of compiling them', async () => {
    const r = await get('/broken.bundle?platform=android', 'multipart/mixed');
    expect(r.status).toBe(500);
    expect(r.body).toContain('syntax error');
  });

  it('pipes websocket upgrades both ways', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write('GET /message HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
      let buf = '';
      s.on('data', d => {
        buf += d.toString();
        if (buf.includes('101') && !buf.includes('echo:')) s.write('ping');
        if (buf.includes('echo:ping')) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on('error', reject);
    });
    expect(reply).toContain('echo:ping');
  });
});

describe('embedded build', () => {
  it("writes the whole bundle from the running bundler into the app's sources, then runs the build", async () => {
    const {DevServer} = await import('./devserver/devserver.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-embed-'));
    const internalPort = await freePort();
    let failing = false;
    const asked: string[] = [];
    const bundler = http.createServer((req, res) => {
      asked.push(req.url ?? '');
      if (failing) return void res.writeHead(500, {'content-type': 'application/json'}).end('{"type":"TransformError"}');
      res.end('__d(function(){},0);\n__r(0);');
    });
    await new Promise<void>(r => bundler.listen(internalPort, '127.0.0.1', () => r()));
    try {
      const build = `node -e "require('fs').writeFileSync('built.txt', require('fs').readFileSync('assets/main.bundle'))"`;
      const dev = new DevServer({adapter: 'metro', internalPort, port: await freePort(), bundlePath: '/index.bundle?platform={platform}&dev=true&lazy=true', embed: {output: {android: 'assets/main.bundle'}, build}}, root, path.join(root, '.pitbox'));
      const r = await dev.embed();
      // No Hermes compiler in this app: the source goes in, from the eager graph.
      expect(r.bundles).toEqual([{platform: 'android', file: path.join(root, 'assets', 'main.bundle'), kb: 0, kind: 'source', ms: expect.any(Number)}]);
      expect(asked).toEqual(['/index.bundle?platform=android&dev=true&lazy=false']);
      expect(r.build).toMatchObject({code: 0});
      expect(fs.readFileSync(path.join(root, 'built.txt'), 'utf8')).toBe('__d(function(){},0);\n__r(0);');
      // A bundler error stops before the build.
      failing = true;
      fs.rmSync(path.join(root, 'built.txt'));
      const bad = await dev.embed();
      expect(bad.bundles[0]!.error).toMatch(/the bundler answered 500/);
      expect(bad.build).toBeUndefined();
      expect(fs.existsSync(path.join(root, 'built.txt'))).toBe(false);
    } finally {
      bundler.close();
    }
  }, 60_000);

  it("puts React Native's Android bundle in the app's assets unless configured, and nowhere for a plain command", async () => {
    const {DevServer} = await import('./devserver/devserver.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-embed-'));
    expect(new DevServer({adapter: 'metro'}, root, path.join(root, '.pitbox')).embedOutputs()).toEqual({android: 'android/app/src/main/assets/index.android.bundle'});
    expect(new DevServer({adapter: 'command', start: 'x'}, root, path.join(root, '.pitbox')).embedOutputs()).toEqual({});
    await expect(new DevServer({adapter: 'command', start: 'x'}, root, path.join(root, '.pitbox')).embed()).rejects.toThrow(/devserver.embed.output/);
  });
});

describe('prewarm', () => {
  it('rebuilds the bundle of every platform a device asked for, not only android', async () => {
    const {DevServer} = await import('./devserver/devserver.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-prewarm-'));
    const internalPort = await freePort();
    const asked: string[] = [];
    const bundler = http.createServer((req, res) => {
      asked.push(req.url ?? '');
      res.end('__d(function(){},0);\n__r(0);');
    });
    await new Promise<void>(r => bundler.listen(internalPort, '127.0.0.1', () => r()));
    try {
      const dev = new DevServer({adapter: 'metro', internalPort, port: await freePort()}, root, path.join(root, '.pitbox'));
      dev.proxy.mainUrls.set('ios', '/index.bundle?platform=ios&dev=true');
      const r = await dev.prewarm();
      expect(r.map(x => [x.platform, x.ok])).toEqual([['android', false], ['ios', true]]);
      expect(asked).toContain('/index.bundle?platform=ios&dev=true');
    } finally {
      bundler.close();
    }
  }, 30_000);
});

describe('main bundle compression', () => {
  it('gzips the main bundle for a client that asks, and leaves it plain for one that does not', async () => {
    const upPort = await freePort();
    const port = await freePort();
    const bundle = `__d(function(){},0);\n${'var x = "padding padding padding";\n'.repeat(4000)}__r(0);`;
    const upstream = http.createServer((_q, s) => s.end(bundle));
    await new Promise<void>(r => upstream.listen(upPort, '127.0.0.1', () => r()));
    // With the in-app script on, the proxy answers the native request itself (it splices the script in).
    const proxy = new DevProxy({port, upstreamPort: upPort, inApp: true});
    await proxy.start();
    const get = (encoding?: string) =>
      new Promise<{headers: http.IncomingHttpHeaders; body: Buffer}>((resolve, reject) => {
        http
          .get({host: '127.0.0.1', port, path: '/index.bundle?platform=android', headers: {accept: 'multipart/mixed', ...(encoding ? {'accept-encoding': encoding} : {})}}, res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(c as Buffer));
            res.on('end', () => resolve({headers: res.headers, body: Buffer.concat(chunks)}));
          })
          .on('error', reject);
      });
    try {
      const {gunzipSync} = await import('node:zlib');
      const zipped = await get('gzip');
      expect(zipped.headers['content-encoding']).toBe('gzip');
      expect(Number(zipped.headers['content-length'])).toBe(zipped.body.length);
      const unpacked = gunzipSync(zipped.body).toString();
      expect(unpacked).toContain('__pitbox');
      expect(zipped.body.length).toBeLessThan(unpacked.length / 4);
      expect(proxy.stats.requests.at(-1)?.note).toMatch(/gzip of \d+ KB/);
      const plain = await get();
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.body.toString()).toBe(unpacked);
    } finally {
      await proxy.stop();
      upstream.close();
    }
  });
});

describe('port claim', () => {
  it('reports a device-facing port held by another process instead of serving behind it', async () => {
    const {DevServer} = await import('./devserver/devserver.ts');
    const root = fs.mkdtempSync(path.join(dir, 'claim-'));
    const other = net.createServer();
    const port = await freePort();
    await new Promise<void>(r => other.listen(port, '127.0.0.1', () => r()));
    try {
      const held = new DevServer({adapter: 'metro', port}, root, path.join(root, '.pitbox'));
      expect(await held.claim()).toMatch(new RegExp(`port ${port} is taken.*the bundler was not started`));
      expect(held.proxy.listening).toBe(false);
    } finally {
      other.close();
    }
  });

  it('takes a free port and keeps it on a second claim', async () => {
    const {DevServer} = await import('./devserver/devserver.ts');
    const root = fs.mkdtempSync(path.join(dir, 'claim-'));
    const dev = new DevServer({adapter: 'metro', port: await freePort()}, root, path.join(root, '.pitbox'));
    try {
      expect(await dev.claim()).toBeUndefined();
      expect(dev.proxy.listening).toBe(true);
      expect(await dev.claim()).toBeUndefined();
    } finally {
      await dev.stop();
    }
  });
});
