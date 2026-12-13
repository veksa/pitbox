import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {contextOptions, describeEmulation, fileType, keepsIndexedDb, presetName, WebError, WebRunner, webKey} from './drivers/web/runner.ts';
import {webTouch} from './doctor/rules.ts';
import {DeviceUi} from './ui/device.ts';
import {resolveTarget} from './ui/snapshot.ts';
import {formatResult} from './format.ts';
import {freePort} from './util/net.ts';

// A small app: a sign-in form that answers after a request, a list taller than the window, a link to a second page.
const page = `<!doctype html><html><head><title>Example</title><style>
body{font-family:sans-serif;margin:0} .row{height:120px;border-bottom:1px solid #ccc}
#fab{position:fixed;right:10px;top:10px;width:60px;height:60px;z-index:9;background:#888}
</style></head><body>
<div id="fab" aria-label="Tools" onclick="document.title='fab'"></div>
<h1>Welcome</h1>
<form data-testid="sign-in" onsubmit="event.preventDefault();go()">
  <input data-testid="email" placeholder="Email">
  <input data-testid="password" type="password" placeholder="Password">
  <button data-testid="submit">Sign in</button>
</form>
<p data-testid="status"></p>
<label>Country <select data-testid="country"><option value="ca">Canada</option><option value="de">Germany</option><option value="dk">Denmark</option></select></label>
<button data-testid="later" onclick="fetch('/later').then(r => r.text()).then(t => { document.querySelector('[data-testid=status]').textContent = t; })">Load later</button>
<div data-testid="carousel" style="display:flex;overflow-x:auto;width:600px">${Array.from({length: 8}, (_, i) => `<div style="flex:0 0 250px;height:60px">Card ${i + 1}</div>`).join('')}</div>
<a href="/second" data-testid="next">Next page</a>
<a href="/second" data-testid="tab" target="_blank">Second in a tab</a>
${Array.from({length: 20}, (_, i) => `<div class="row">Row ${i + 1}</div>`).join('')}
<script>
async function go(){
  const r = await fetch('/hello?name=' + encodeURIComponent(document.querySelector('[data-testid=email]').value));
  document.querySelector('[data-testid=status]').textContent = await r.text();
}
</script></body></html>`;

// Touch events and clicks as the page sees them, a tall page to scroll, links that download.
const touchPage = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Touch</title><style>
body{margin:0;font-family:sans-serif} #pad{height:300px;background:#ddd} .row{height:200px;border-bottom:1px solid #ccc}
</style></head><body>
<div id="pad" data-testid="pad">Pad</div>
<a data-testid="get" href="/report.pdf">Get report</a>
<a data-testid="slow" href="/slow.zip">Get archive</a>
<a data-testid="pop" href="/report.pdf" target="_blank">Report in a new tab</a>
<a data-testid="blob" href="#" onclick="event.preventDefault();const a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['a,b\\n1,2'],{type:'text/csv'}));a.download='table.csv';a.click()">Export</a>
${Array.from({length: 20}, (_, i) => `<div class="row">Row ${i + 1}</div>`).join('')}
<script>
window.seen = [];
for (const t of ['touchstart','touchmove','touchend','click','contextmenu','mousedown']) document.getElementById('pad').addEventListener(t, e => { if (seen[seen.length-1] !== t) seen.push(t); });
</script></body></html>`;

// Targets only partly in sight: a button half scrolled out of its list under a fade drawn over the list's foot, one
// half below the window's edge under a fixed bar, a link cut by a carousel's right edge. None of the covers is a
// control, so a tap on what shows of a target lands on the cover.
const clipPage = `<!doctype html><html><head><title>Clip</title><style>
body{margin:0;font-family:sans-serif} .item{height:120px;border-bottom:1px solid #ccc}
#list{height:300px;overflow-y:auto} #fade{position:sticky;bottom:0;height:70px;background:linear-gradient(transparent,#fff)}
#strip{display:flex;overflow-x:hidden;width:500px} #strip > *{flex:0 0 200px;height:40px}
#bar{position:fixed;left:0;right:0;bottom:0;height:90px;background:#eee}
</style></head><body>
<div id="list" data-testid="list"><div class="item">Item 1</div><div class="item">Item 2</div>
<button data-testid="inner" style="display:block;height:100px;width:200px" onclick="said('inner')">Inner target</button>
${Array.from({length: 6}, (_, i) => `<div class="item">Item ${i + 3}</div>`).join('')}<div id="fade"></div></div>
<div id="strip"><div>Card A</div><div>Card B</div><button data-testid="edge" onclick="said('edge')">Card C</button><div>Card D</div></div>
<p data-testid="said">-</p>
<div style="height:150px"></div>
<button data-testid="outer" style="display:block;height:100px;width:200px" onclick="said('outer')">Outer target</button>
${Array.from({length: 8}, (_, i) => `<div class="item">Below ${i + 1}</div>`).join('')}
<div id="bar"></div>
<script>function said(w){document.querySelector('[data-testid=said]').textContent = 'pressed ' + w}</script></body></html>`;

// A sign-out button drawn before the app behind it has booted.
const bootPage = `<!doctype html><title>Boot</title><button data-testid="out">Sign out</button><p data-testid="who">signed in</p>
<script>const s = document.createElement('script'); s.src = '/boot.js'; document.head.appendChild(s);</script>`;
const bootScript = `fetch('/session').then(() => { document.querySelector('[data-testid=out]').onclick = () => { document.querySelector('[data-testid=who]').textContent = 'signed out'; }; });`;

let port = 0;
let server: http.Server;
let dir = '';

beforeAll(async () => {
  port = await freePort();
  server = http.createServer((req, res) => {
    if (req.url === '/framed')
      res.setHeader('content-type', 'text/html').end(`<!doctype html><title>Pay</title><h1>Checkout</h1><div style="margin-top:40px"><iframe data-testid="card-frame" title="Card" src="http://localhost:${port}/card" style="width:400px;height:200px;border:5px solid #000;padding:3px"></iframe></div>`);
    else if (req.url === '/card')
      res.setHeader('content-type', 'text/html').end('<!doctype html><body style="margin:0"><input data-testid="card" placeholder="Card number"><button onclick="document.getElementById(\'ok\').textContent = \'card \' + document.querySelector(\'input\').value">Check</button><p id="ok"></p></body>');
    else if (req.url === '/later') setTimeout(() => res.end('Loaded later'), 1100);
    else if (req.url?.startsWith('/hello')) {
      const name = new URL(req.url, 'http://x').searchParams.get('name');
      setTimeout(() => res.end(`Signed in as ${name}`), 200);
    } else if (req.url === '/noisy')
      res.end(`<!doctype html><title>Noisy</title><script>console.log('booting'); console.warn('old api'); console.error('bad config'); Promise.reject(new Error('no token')); setTimeout(() => { throw new TypeError('x is undefined'); }, 10);</script>`);
    else if (req.url === '/touch') res.setHeader('content-type', 'text/html').end(touchPage);
    else if (req.url === '/clip') res.setHeader('content-type', 'text/html').end(clipPage);
    else if (req.url === '/slow.zip') {
      res.setHeader('content-type', 'application/zip').setHeader('content-disposition', 'attachment; filename="slow.zip"').write('PK\x03\x04');
      setTimeout(() => res.end('rest'), 1500);
    } else if (req.url === '/report.pdf') res.setHeader('content-type', 'application/pdf').setHeader('content-disposition', 'attachment; filename="report.pdf"').end('%PDF-1.4\n% a tiny file\n');
    else if (req.url === '/ask')
      res.end(`<!doctype html><title>Ask</title><button onclick="document.getElementById('out').textContent = 'said ' + confirm('Delete it?')">Delete</button><button onclick="document.getElementById('out').textContent = 'named ' + prompt('Name?')">Rename</button><p id="out" data-testid="out">-</p>`);
    else if (req.url === '/boot')
      // An app that draws its sign-out at once and makes it work only once its script has loaded and its session
      // request answered, as a single-page app restoring a session does.
      res.setHeader('content-type', 'text/html').end(bootPage);
    else if (req.url === '/boot.js') setTimeout(() => res.setHeader('content-type', 'text/javascript').end(bootScript), 400);
    else if (req.url === '/session') setTimeout(() => res.end('ok'), 300);
    else if (req.url === '/second') res.end('<!doctype html><title>Second</title><h2 data-testid="second">Second page</h2><button onclick="boom()">Break</button><button onclick="setTimeout(() => location.reload(), 30)">Reload</button><button onclick="window.close()">Close tab</button>');
    else res.setHeader('content-type', 'text/html').end(page);
  });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', () => r()));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-web-'));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
});

describe('keys in a browser', () => {
  it('names the keys DeviceUi sends as Playwright keys', () => {
    expect(webKey(66)).toBe('Enter');
    expect(webKey(4)).toBe('GoBack');
    expect(webKey(29 + 2, 0x3000)).toBe('Control+c');
    expect(() => webKey(264)).toThrow(/no browser key/);
  });
});

describe('a web app as a device', () => {
  let runner: WebRunner;
  let ui: DeviceUi;

  beforeAll(async () => {
    runner = new WebRunner('demo', {url: `http://127.0.0.1:${port}/`, viewport: '800x600'}, dir);
    ui = new DeviceUi(runner, {}, {start: () => undefined, stop: () => undefined, since: t => runner.events.filter(e => e.at >= t)});
    await runner.goto();
  }, 60_000);

  afterAll(async () => {
    await ui.stop();
  });

  it('is a snapshot of lines with test ids, labels, hints and a scroller', async () => {
    const snap = await ui.snapshot();
    expect(snap.lines[0]).toMatch(/^@e1 list \[\d pages 0%\]$/);
    expect(snap.lines).toContain('@e2 button "Tools" #fab');
    expect(snap.lines.some(l => /field hint "Email" #email/.test(l))).toBe(true);
    expect(snap.lines.some(l => /button "Sign in" #submit/.test(l))).toBe(true);
    expect(snap.lines.some(l => /Row 20/.test(l))).toBe(false);
  });

  it('fills, presses and waits for what the request brings, as on a phone', {timeout: 30_000}, async () => {
    await ui.fill('id=email', 'ann@example.test');
    await ui.fill('id=password', 'secret');
    expect((await ui.snapshot()).lines.some(l => /field "••••••" #password/.test(l))).toBe(true);
    const r = await ui.press('id=submit');
    expect(r.action).toBe('tap');
    await ui.wait('text=Signed in as ann@example.test', {timeoutMs: 5000});
  });

  it("answers a press with what its request brought, though the request outlasts the watch for a late change", {timeout: 30_000}, async () => {
    const r = await ui.press('id=later');
    expect(r.diff.lines.some(l => /Loaded later/.test(l))).toBe(true);
  });

  it('shows a select with its choice and fills it by what an option says', {timeout: 30_000}, async () => {
    expect((await ui.snapshot()).lines.some(l => /select "Canada" \(Country\) #country$/.test(l))).toBe(true);
    await ui.fill('id=country', 'germany');
    expect((await ui.snapshot()).lines.some(l => /select "Germany" \(Country\) #country \[focused\]$/.test(l))).toBe(true);
    await ui.fill('id=country', 'dk');
    expect((await ui.snapshot()).lines.some(l => /select "Denmark"/.test(l))).toBe(true);
    await expect(ui.fill('id=country', 'Spain')).rejects.toThrow(/no option says "Spain": "Canada", "Germany", "Denmark"/);
    await expect(ui.fill('id=country', 'e')).rejects.toThrow(/more than one option says "e"/);
  });

  it("gives the page's geolocation a simulated point", {timeout: 30_000}, async () => {
    await runner.geolocation({lat: 52.52, lon: 13.405});
    const r = await runner.evaluate('new Promise(ok => navigator.geolocation.getCurrentPosition(p => ok(p.coords.latitude + "," + p.coords.longitude), e => ok("error " + e.code)))');
    expect(r.value).toBe('"52.52,13.405"');
    await runner.geolocation();
  });

  it('turns prefers-reduced-motion on and off in place, the page kept', {timeout: 30_000}, async () => {
    const reduced = async () => (await runner.evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches')).value;
    await runner.page();
    expect(await reduced()).toBe('false');
    expect(await runner.emulate({reduceMotion: true})).toEqual(['800x600 mouse · reduced motion']);
    expect(await reduced()).toBe('true');
    expect(await runner.emulate({reduceMotion: false})).toEqual(['800x600 mouse']);
    expect(await reduced()).toBe('false');
    // After a locale (a new context), a colour scheme set for the first time still changes in place.
    expect(await runner.emulate({locale: 'fr-FR'})).toHaveLength(2);
    expect(await runner.emulate({dark: true})).toEqual(['800x600 mouse · dark · fr-FR']);
    expect(await runner.emulate({reset: true})).toHaveLength(2);
  });

  it('follows a tab the page opened, and comes back when it closes', {timeout: 30_000}, async () => {
    const r = await ui.press('id=tab');
    expect(r.note).toMatch(/opened a new tab/);
    await ui.wait('id=second', {timeoutMs: 5000});
    const back = await ui.press('text=Close tab');
    expect(back.note).toMatch(/the tab closed: back on/);
    await ui.wait('id=submit', {timeoutMs: 5000});
  });

  it('scrolls and swipes inside the list a selector names, not the page', {timeout: 30_000}, async () => {
    const r = await ui.scrollUntil('right', 'text=Card 8', 25, 'id=carousel');
    expect(r.diff.lines.some(l => /Card 8/.test(l))).toBe(true);
    const back = await ui.swipe('right', 300, {within: 'text=Card 8'});
    expect(back.diff.lines.some(l => /\+ .*Card [1-5]/.test(l))).toBe(true);
    await expect(ui.swipe('left', 300, {within: '10,10'})).rejects.toThrow(/is a point/);
  });

  it('scrolls to a target and reads the screen as a grid for visual checks', {timeout: 60_000}, async () => {
    await ui.scrollUntil('down', 'text=Row 20');
    const v = await ui.visual('end', path.join(dir, 'visual'));
    expect(v.status).toBe('saved');
    expect((await ui.visual('end', path.join(dir, 'visual'))).status).toBe('match');
    // One node alone: matched wherever it is after a scroll, told apart when its own pixels change.
    expect((await ui.visual('row', path.join(dir, 'visual'), {target: 'text=Row 20'})).status).toBe('saved');
    await ui.scrollUntil('down', 'text=Row 19');
    expect((await ui.visual('row', path.join(dir, 'visual'), {target: 'text=Row 20'})).status).toBe('match');
    await runner.evaluate('[...document.querySelectorAll(".row")].find(r => r.textContent === "Row 20").style.background = "#000"');
    const changed = await ui.visual('row', path.join(dir, 'visual'), {target: 'text=Row 20'});
    expect(changed).toMatchObject({status: 'changed', target: 'text=Row 20'});
    await expect(ui.visual('row', path.join(dir, 'visual'))).rejects.toThrow(/is of text=Row 20 alone/);
    await runner.evaluate('[...document.querySelectorAll(".row")].find(r => r.textContent === "Row 20").style.background = ""');
    const marked = await ui.screenshot(path.join(dir, 'marked.jpg'), undefined, 70, {marks: true});
    expect(marked.marks).toBeGreaterThan(0);
    const shot = await ui.screenshot(path.join(dir, 'shot.jpg'));
    expect(fs.readFileSync(path.join(dir, 'marked.jpg')).equals(fs.readFileSync(path.join(dir, 'shot.jpg')))).toBe(false);
    // Downscaled as on a phone: 0.4 of the 800 px window.
    expect(shot.width).toBe(320);
  });

  it('evaluates in the page for js eval: values, statements, promises, a top-level await, errors', {timeout: 30_000}, async () => {
    expect(await runner.evaluate('document.title')).toEqual({value: '"Example"'});
    expect(await runner.evaluate('const n = document.querySelectorAll(".row").length; n * 2')).toEqual({value: '40'});
    expect(await runner.evaluate('fetch("/hello?name=a").then(r => r.text())')).toEqual({value: '"Signed in as a"'});
    expect(await runner.evaluate('(await fetch("/hello?name=b")).status')).toEqual({value: '200'});
    expect((await runner.evaluate('nope.x')).error).toMatch(/^ReferenceError: nope is not defined/);
  });

  it('presses a control that reloads the page (a sign-out) and reads the page that comes back', {timeout: 30_000}, async () => {
    await runner.goto('/second');
    for (let i = 0; i < 5; i++) {
      const r = await ui.press('text=Reload');
      expect(r.action).toBe('tap');
      await ui.wait('id=second', {timeoutMs: 5000});
    }
  });

  it('follows a link, goes back with the back key, and reports a page error with the action', {timeout: 30_000}, async () => {
    await runner.goto('/second');
    const r = await ui.press('text=Break');
    expect(r.crashes?.[0]?.summary).toMatch(/boom is not defined/);
    await ui.key(['back']);
    expect((await runner.page()).url()).toBe(`http://127.0.0.1:${port}/`);
    // Back where it was: scrolled to the end of the list.
    await ui.wait('text=Row 20');
  });

  it('answers confirm() and prompt() as the config or settings say, and tells the dialog in the note', {timeout: 30_000}, async () => {
    await runner.goto('/ask');
    const dismissed = await ui.press('text=Delete');
    await ui.wait('text=said false', {timeoutMs: 5000});
    expect(dismissed.note).toMatch(/confirm "Delete it\?" dismissed \(settings dialogs=accept/);
    runner.dialogs = 'accept';
    const accepted = await ui.press('text=Delete');
    await ui.wait('text=said true', {timeoutMs: 5000});
    expect(accepted.note).toMatch(/confirm "Delete it\?" accepted/);
    runner.dialogs = 'accept Bo';
    await ui.press('text=Rename');
    await ui.wait('text=named Bo', {timeoutMs: 5000});
    expect(() => (runner.dialogs = 'maybe' as never)).toThrow(/not a dialog answer/);
    runner.dialogs = 'dismiss';
  });

  it("saves the browser's storage as a state's side and brings it back, or empties it for a state without one", {timeout: 60_000}, async () => {
    const {browserStorage} = await import('./stand/states.ts');
    const snap = browserStorage(runner, 'web:demo', path.join(dir, 'states-web'));
    const read = async () => (await runner.evaluate('localStorage.getItem("step")')).value;
    await runner.goto();
    await runner.evaluate('localStorage.setItem("step", "saved")');
    await snap.save('pitbox-one');
    await runner.evaluate('localStorage.setItem("step", "later")');
    await snap.load('pitbox-one');
    expect(await read()).toBe('"saved"');
    await snap.reset?.();
    expect(await read()).toBe('null');
    // A browser not started yet takes the storage when it starts.
    const cold = new WebRunner('demo', {url: `http://127.0.0.1:${port}/`, viewport: '800x600'}, dir);
    await browserStorage(cold, 'web:demo', path.join(dir, 'states-web')).load('pitbox-one');
    await cold.goto();
    expect((await cold.evaluate('localStorage.getItem("step")')).value).toBe('"saved"');
    await cold.stop();
  });
});

describe('a web app\'s console', () => {
  it('is kept from the first load: logs, warnings, errors, uncaught errors and rejected promises', {timeout: 60_000}, async () => {
    const r = new WebRunner('noisy', {url: `http://127.0.0.1:${port}/noisy`, viewport: '800x600'}, dir);
    try {
      await r.goto();
      const end = Date.now() + 5000;
      while (r.console.length < 5 && Date.now() < end) await new Promise(res => setTimeout(res, 50));
      const got = r.console.map(e => `${e.l} ${e.m}`);
      expect(got).toEqual(expect.arrayContaining(['log booting', 'warn old api', 'error bad config', 'error Uncaught Error: no token', 'error Uncaught TypeError: x is undefined']));
      expect(r.console.find(e => e.m === 'old api')?.from).toMatch(/\/noisy:1:\d+$/);
      // Errors go to app-errors too.
      expect(r.events.map(e => e.summary)).toEqual(expect.arrayContaining(['Error: no token', 'TypeError: x is undefined']));
    } finally {
      await r.stop();
    }
  });
});

describe('a web flow', () => {
  it('runs in the daemon with one verdict, from a config with a web app, as a phone flow does', {timeout: 90_000}, async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-webflow-'));
    fs.writeFileSync(path.join(project, 'pitbox.config.json'), JSON.stringify({web: {demo: {url: `http://127.0.0.1:${port}/`, viewport: '800x600'}}, routes: {second: '/second'}}));
    fs.mkdirSync(path.join(project, 'flows'));
    fs.writeFileSync(
      path.join(project, 'flows', 'sign-in.flow'),
      ['open!', 'wait id=email', 'fill id=email "${user}"', 'press id=submit', 'expect text~=Signed in as ${user}', 'goto second', 'expect id=second'].join('\n'),
    );
    // No Android SDK and no simulators: a web flow needs neither, and on a fresh Mac the first `simctl list` alone can
    // take a minute while CoreSimulator starts, which is not what this test is about.
    const e = await Engine.create(path.join(project, 'pitbox.config.json'), undefined, {android: null, apple: null});
    try {
      const ok = (await e.methods.run({flow: 'sign-in', params: {user: 'bo@example.test'}, device: 'web:demo'})) as {ok: boolean; steps: number};
      expect(ok).toMatchObject({ok: true});
      // A state on a web app keeps the browser's side under the app's name, and a flow restores it there.
      expect(await e.methods.stateSave({name: 'signed', device: 'web:demo'})).toMatchObject({device: 'web:demo', kind: 'app-data'});
      expect(fs.existsSync(path.join(project, '.pitbox', 'states', 'web', 'demo', 'pitbox-signed.json'))).toBe(true);
      expect((await e.methods.run({steps: 'device web:demo\nstate signed\nexpect id=second'})) as {ok: boolean}).toMatchObject({ok: true});
      // A flow that moves to the web app itself, and a fresh browser that lands on the app before any open.
      await e.stopAll();
      const moved = (await e.methods.run({steps: 'device web:demo\nexpect id=email'})) as {ok: boolean};
      expect(moved).toMatchObject({ok: true});
      const failed = (await e.methods.run({steps: 'open\nexpect id=nowhere', device: 'web:demo'})) as {ok: boolean; failed?: {line: number; screen?: string[]}};
      expect(failed).toMatchObject({ok: false, failed: {line: 2}});
      expect(failed.failed?.screen?.some(l => /#email/.test(l))).toBe(true);
      expect((await e.methods.devices({})) as {web?: unknown[]}).toEqual({devices: [], avds: [], web: [{name: 'web:demo', url: `http://127.0.0.1:${port}/`}]});
      // Settings on a web app emulate a phone; a phone's settings say what a web app takes instead.
      const set = await e.methods.settings({device: 'web:demo', emulate: 'iPhone 15', dark: 'true'});
      expect(formatResult('settings', set)).toMatch(/393x659 @3x mobile touch · iPhone 15 · dark/);
      await expect(e.methods.settings({device: 'web:demo', fontScale: 1.3})).rejects.toThrow(/fontScale: not for a web app\nhint: a web app takes emulate=/);
      expect(await e.methods.settings({device: 'web:demo', dialogs: 'accept'})).toEqual({serial: 'web:demo', applied: ['dialogs accept']});
      await expect(e.methods.settings({device: 'web:demo', dialogs: 'sometimes'})).rejects.toThrow(/not a dialog answer/);
      const none = await e.methods.downloads({device: 'web:demo'});
      expect(formatResult('downloads', none)).toBe('no downloads on web:demo yet (they are saved to .pitbox/downloads/demo)');
      expect(formatResult('downloads', {serial: 'web:demo', root: '/p', dir: '/p/.pitbox/downloads/demo', waited: 1200, downloads: [{n: 1, name: 'a.pdf', url: 'http://x/a.pdf', at: 0, state: 'done', size: 2048, type: 'application/pdf', file: '/p/.pitbox/downloads/demo/a.pdf'}]})).toBe(
        'new download after 1.2s:\n✓ a.pdf · 2.0 KB · application/pdf · .pitbox/downloads/demo/a.pdf',
      );
    } finally {
      await e.stopAll();
    }
  });
});

describe('a press right after a page load', () => {
  it('waits for the app on the page to boot, for press? as for press, and only skips a target that never shows', {timeout: 90_000}, async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-webboot-'));
    fs.writeFileSync(path.join(project, 'pitbox.config.json'), JSON.stringify({web: {demo: {url: `http://127.0.0.1:${port}/boot`, viewport: '800x600'}}}));
    const e = await Engine.create(path.join(project, 'pitbox.config.json'), undefined, {android: null, apple: null});
    try {
      for (const press of ['press?', 'press']) {
        const r = (await e.methods.run({steps: `open!\n${press} text="Sign out"\nexpect text="signed out"`, device: 'web:demo'})) as {ok: boolean; failed?: unknown};
        expect(r, press).toMatchObject({ok: true});
      }
      // An optional press whose target never shows passes without a tap.
      const skipped = (await e.methods.run({steps: 'open!\npress? text="Delete account" 1\nexpect text="signed in"', device: 'web:demo'})) as {ok: boolean};
      expect(skipped).toMatchObject({ok: true});
    } finally {
      await e.stopAll();
    }
  });
});

describe('web errors', () => {
  it('carry the hint in the message, which is all a flow prints', () => {
    expect(new WebError('Playwright is not installed', 'yarn add -D playwright-core').message).toBe('Playwright is not installed\nhint: yarn add -D playwright-core');
    expect(new WebError('no page').message).toBe('no page');
  });
});

describe('web emulation', () => {
  it('resolves presets by loose names and layers explicit fields over them', async () => {
    const devices = {'iPhone 15': {viewport: {width: 393, height: 659}, screen: {width: 393, height: 852}, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: 'UA'}, 'iPhone 15 landscape': {}, 'Pixel 7': {}};
    expect(presetName('iphone-15', devices)).toBe('iPhone 15');
    expect(() => presetName('iPhone 99', devices)).toThrow(/no device preset "iPhone 99"\nhint: Playwright has: iPhone 15$/);
    const o = contextOptions([{viewport: '800x600'}, {device: 'iPhone 15'}, {touch: false, dark: true}], devices);
    expect(o).toMatchObject({viewport: {width: 393, height: 659}, deviceScaleFactor: 3, isMobile: true, hasTouch: false, userAgent: 'UA', colorScheme: 'dark', preset: 'iPhone 15'});
    expect(describeEmulation(o)).toBe('393x659 @3x mobile mouse · iPhone 15 · dark');
    // Reduced motion is set only once asked for, and a later layer takes it back.
    expect(contextOptions([{device: 'iPhone 15'}], devices).reducedMotion).toBeUndefined();
    expect(describeEmulation(contextOptions([{device: 'iPhone 15', dark: true}, {reduceMotion: true}], devices))).toBe('393x659 @3x mobile touch · iPhone 15 · dark · reduced motion');
    expect(contextOptions([{reduceMotion: true}, {reduceMotion: false}], devices).reducedMotion).toBe('no-preference');
    expect(contextOptions([{device: 'iPhone 15'}, {viewport: '390x844'}], devices)).toMatchObject({viewport: {width: 390, height: 844}, screen: undefined, deviceScaleFactor: 3});
    expect(() => contextOptions([{viewport: 'wide'}], devices)).toThrow(/not a size/);
  });

  it('knows which Playwright keeps IndexedDB in the storage state', () => {
    expect(keepsIndexedDb('1.50.1')).toBe(false);
    expect(keepsIndexedDb('1.51.0')).toBe(true);
    expect(keepsIndexedDb('2.0.0')).toBe(true);
    expect(keepsIndexedDb(undefined)).toBe(false);
  });

  it('warns in doctor about touch asked of a browser that takes only the mouse', async () => {
    const config = {web: {a: {url: 'http://a.test', browser: 'webkit', device: 'iPhone 15'}, b: {url: 'http://b.test', touch: true}, c: {url: 'http://c.test', browser: 'firefox', touch: true}, d: {url: 'http://d.test', browser: 'firefox', device: 'Pixel 7', touch: false}}};
    const found = await webTouch.check({config} as never);
    expect(found.map(f => f.message)).toEqual([
      "web:a asks for touch (device iPhone 15) in webkit: press, swipe and touch stay the mouse's there",
      "web:c asks for touch in firefox: press, swipe and touch stay the mouse's there",
    ]);
  });

  it("tells a downloaded file's type by its first bytes, then its extension", () => {
    expect(fileType(Buffer.from('89504e470d0a1a0a', 'hex'), 'x.bin')).toBe('image/png');
    expect(fileType(Buffer.from('%PDF-1.7'), 'x')).toBe('application/pdf');
    expect(fileType(Buffer.from('\0\0\0\x18ftypmp42'), 'v')).toBe('video/mp4');
    expect(fileType(Buffer.from('a,b'), 'table.csv')).toBe('text/csv');
    expect(fileType(Buffer.from('??'), 'x.weird')).toBeUndefined();
  });

  let runner: WebRunner;
  let ui: DeviceUi;
  const state = () => path.join(dir, 'state');

  beforeAll(async () => {
    runner = new WebRunner('touchy', {url: `http://127.0.0.1:${port}/touch`, viewport: '800x600'}, dir, state());
    ui = new DeviceUi(runner, {}, {start: () => undefined, stop: () => undefined, since: t => runner.events.filter(e => e.at >= t)});
    await runner.goto();
  }, 60_000);

  afterAll(async () => {
    await ui.stop();
  });

  const inPage = async (expr: string) => (await runner.evaluate(expr)).value;

  it('switches to a phone at run time and back, keeping cookies and storage', {timeout: 60_000}, async () => {
    await inPage('localStorage.setItem("token", "t1"); document.cookie = "sid=s1"; 1');
    await inPage('await new Promise(r => { const q = indexedDB.open("db", 1); q.onupgradeneeded = () => q.result.createObjectStore("kv"); q.onsuccess = () => { const t = q.result.transaction("kv", "readwrite"); t.objectStore("kv").put("v1", "k"); t.oncomplete = () => { q.result.close(); r(1); }; }; })');
    const applied = await runner.emulate({device: 'Pixel 7'});
    expect(await inPage('await new Promise(r => { const q = indexedDB.open("db", 1); q.onsuccess = () => { const g = q.result.transaction("kv").objectStore("kv").get("k"); g.onsuccess = () => r(g.result); }; })')).toBe('"v1"');
    expect(applied[0]).toBe('412x839 @2.625x mobile touch · Pixel 7');
    expect(applied[1]).toMatch(/cookies and storage kept, \/touch reloaded/);
    expect(await inPage('[innerWidth, navigator.maxTouchPoints > 0, localStorage.getItem("token"), document.cookie, /Android/.test(navigator.userAgent)]')).toBe('[412, true, "t1", "sid=s1", true]');
    expect((await ui.snapshot()).lines.some(l => /#pad/.test(l))).toBe(true);
    // Dark alone changes in place: no new context, nothing reloaded.
    expect(await runner.emulate({dark: true})).toEqual(['412x839 @2.625x mobile touch · Pixel 7 · dark']);
    expect(await runner.emulate({viewport: '360x640'})).toHaveLength(2);
    expect(await inPage('[innerWidth, matchMedia("(prefers-color-scheme: dark)").matches]')).toBe('[360, true]');
    await runner.emulate({reset: true});
    expect(await inPage('[innerWidth, navigator.maxTouchPoints, localStorage.getItem("token")]')).toBe('[800, 0, "t1"]');
    await expect(runner.emulate({})).rejects.toThrow(/nothing to change/);
    await expect(runner.emulate({scale: Number('abc')})).rejects.toThrow(/not a scale: NaN/);
    // density=reset alone: the scale goes back to the config's, the size set at run time stays.
    await runner.emulate({viewport: '360x640', scale: 2});
    expect(await runner.emulate({unset: ['scale']})).toContain('360x640 mouse');
    await runner.emulate({reset: true});
  });

  it('taps, long-presses and swipes with touch events when the page has touch', {timeout: 60_000}, async () => {
    await runner.emulate({device: 'iPhone 15'});
    await inPage('seen.length = 0');
    await ui.press('id=pad');
    expect(await inPage('seen.join(" ")')).toBe('"touchstart touchend mousedown click"');
    await inPage('seen.length = 0');
    const held = Date.now();
    await ui.press('id=pad', 'longpress');
    expect(Date.now() - held).toBeGreaterThanOrEqual(800);
    // Chromium makes a long-press gesture (contextmenu, text selection) of a synthesized touch on macOS only; on
    // Linux and Windows the page gets the held finger and no gesture.
    if (process.platform === 'darwin') expect(await inPage('seen.join(" ")')).toMatch(/^"touchstart contextmenu touchend/);
    else expect(await inPage('seen.join(" ")')).toBe('"touchstart touchend"');
    await ui.swipe('up');
    expect(Number(await inPage('scrollY'))).toBeGreaterThan(100);
    await inPage('scrollTo(0, 0); seen.length = 0');
    await ui.touch('down', 'id=pad');
    expect(await inPage('seen.join(" ")')).toBe('"touchstart"');
    await ui.touch('up');
    // Without touch, the same calls are the mouse's.
    await runner.emulate({reset: true});
    await inPage('seen.length = 0');
    await ui.press('id=pad');
    expect(await inPage('seen.join(" ")')).toBe('"mousedown click"');
  });

  it('saves downloads into the state folder, lists them, and waits for a new one', {timeout: 60_000}, async () => {
    expect((await runner.downloads()).downloads).toEqual([]);
    await ui.press('id=get');
    const got = await runner.downloads({waitMs: 10_000});
    expect(got.downloads[0]).toMatchObject({name: 'report.pdf', state: 'done', type: 'application/pdf', size: 23, file: path.join(state(), 'downloads', 'touchy', 'report.pdf')});
    expect(fs.readFileSync(got.downloads[0]!.file!, 'utf8')).toMatch(/^%PDF/);
    // Shown already: a wait needs a new one.
    await expect(runner.downloads({waitMs: 300})).rejects.toThrow(/no new download in 0s \(the last one, "report.pdf", was already shown\)/);
    await ui.press('id=get');
    await ui.press('id=blob');
    expect((await runner.downloads({waitMs: 10_000, grep: 'csv'})).downloads[0]).toMatchObject({name: 'table.csv', type: 'text/csv', size: 7});
    const all = await runner.downloads();
    expect(all.downloads.map(d => path.basename(d.file!))).toEqual(['report.pdf', 'report-2.pdf', 'table.csv']);
  });

  it('reads, presses and types into a frame from another site, as part of the page', {timeout: 60_000}, async () => {
    const framed = new WebRunner('framed', {url: `http://127.0.0.1:${port}/framed`, viewport: '800x600'}, dir, state());
    const fui = new DeviceUi(framed, {}, {start: () => undefined, stop: () => undefined, since: () => []});
    try {
      await framed.goto();
      await fui.wait('id=card', {timeoutMs: 10_000});
      const snap = await fui.snapshot();
      const card = snap.nodes[resolveTarget(snap, 'id=card').index!]!;
      const frame = snap.nodes[resolveTarget(snap, 'id=card-frame').index!]!;
      // Inside the frame's border and padding, in the page's coordinates.
      expect(card.b[0]).toBe(frame.b[0] + 8);
      expect(card.b[1]).toBe(frame.b[1] + 8);
      await fui.fill('id=card', '4242 4242');
      await fui.press('text=Check');
      await fui.wait('text="card 4242 4242"', {timeoutMs: 5000});
    } finally {
      await fui.stop();
    }
  });

  it('saves a popup\'s download, and never over a file an earlier browser left', {timeout: 60_000}, async () => {
    // Another runner on the same state folder: a daemon started again, its list empty, the files still there.
    const again = new WebRunner('touchy', {url: `http://127.0.0.1:${port}/touch`, viewport: '800x600'}, dir, state());
    try {
      const page = await again.page();
      await page.click('[data-testid=pop]');
      const got = await again.downloads({waitMs: 10_000});
      expect(path.basename(got.downloads[0]!.file!)).toBe('report-3.pdf');
    } finally {
      await again.stop();
    }
  });

  it('waits for a download a listing showed while it was still saving', {timeout: 60_000}, async () => {
    await ui.press('id=slow');
    const t0 = Date.now();
    while (!(await runner.downloads()).downloads.some(d => d.name === 'slow.zip') && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 50));
    expect((await runner.downloads({grep: 'slow'})).downloads.at(-1)).toMatchObject({name: 'slow.zip', state: 'saving'});
    expect((await runner.downloads({waitMs: 10_000})).downloads[0]).toMatchObject({name: 'slow.zip', state: 'done'});
    await expect(runner.downloads({waitMs: Number('slow.zip') * 1000})).rejects.toThrow(/the wait is not a number of seconds/);
  });

  it('keeps the profile on a relaunch and starts clean when asked', {timeout: 60_000}, async () => {
    await inPage('localStorage.setItem("token", "t2"); sessionStorage.setItem("tab", "1"); 1');
    await runner.goto(undefined, 'relaunch');
    expect(await inPage('[localStorage.getItem("token"), sessionStorage.getItem("tab")]')).toBe('["t2", null]');
    await runner.goto(undefined, 'fresh');
    expect(await inPage('localStorage.getItem("token")')).toBe('null');
  });
});

describe('a target only partly in sight', () => {
  let runner: WebRunner;
  let ui: DeviceUi;
  const inPage = async (expr: string) => (await runner.evaluate(expr)).value;
  // How much of a target shows, top and bottom edges against its list's and the window's.
  const rectOf = async (id: string) => {
    const [top, bottom, listTop, listBottom, vh] = String(await inPage(`(() => { const r = document.querySelector('[data-testid=${id}]').getBoundingClientRect(); const l = document.getElementById('list').getBoundingClientRect(); return [r.top, r.bottom, l.top, l.bottom, innerHeight].join(' '); })()`)).replace(/"/g, '').split(' ').map(Number);
    return {top: top!, bottom: bottom!, listTop: listTop!, listBottom: listBottom!, vh: vh!};
  };

  beforeAll(async () => {
    runner = new WebRunner('clip', {url: `http://127.0.0.1:${port}/clip`, viewport: '800x600'}, dir);
    ui = new DeviceUi(runner, {}, {start: () => undefined, stop: () => undefined, since: () => []});
    await runner.goto();
  }, 60_000);

  afterAll(async () => {
    await ui.stop();
  });

  it('is marked cut in the tree, its list cut, the window cut, or a scroller that hides its overflow', async () => {
    const snap = await ui.snapshot();
    const cut = (sel: string) => !!snap.nodes[resolveTarget(snap, sel).index!]!.cut;
    expect([cut('id=inner'), cut('id=outer'), cut('id=edge'), cut('text=Item 1'), cut('text=Card A')]).toEqual([true, true, true, false, false]);
  });

  it('is scrolled into view in its list before a press, and the press lands on it, not on what is drawn over its foot', {timeout: 30_000}, async () => {
    await ui.press('id=inner');
    expect(await inPage('document.querySelector("[data-testid=said]").textContent')).toBe('"pressed inner"');
    const r = await rectOf('inner');
    expect(r.top).toBeGreaterThanOrEqual(r.listTop);
    expect(r.bottom).toBeLessThanOrEqual(r.listBottom);
  });

  it('is scrolled into the window before a press when its lower half is below the edge, under a fixed bar', {timeout: 30_000}, async () => {
    await inPage('scrollTo(0, 0); 1');
    await ui.press('id=outer');
    expect(await inPage('document.querySelector("[data-testid=said]").textContent')).toBe('"pressed outer"');
    const r = await rectOf('outer');
    expect(r.bottom).toBeLessThanOrEqual(r.vh - 90);
  });

  it('is scrolled into view in a strip that hides its overflow, cut at its right edge', {timeout: 30_000}, async () => {
    await inPage('scrollTo(0, 0); 1');
    await ui.press('id=edge');
    expect(await inPage('document.querySelector("[data-testid=said]").textContent')).toBe('"pressed edge"');
    expect(Number(await inPage('document.getElementById("strip").scrollLeft'))).toBeGreaterThan(0);
  });

  it('is scrolled to until all of it is in sight, not only its centre', {timeout: 30_000}, async () => {
    await inPage('scrollTo(0, 0); document.getElementById("list").scrollTop = 0; 1');
    const r0 = await rectOf('outer');
    expect(r0.bottom).toBeGreaterThan(r0.vh);
    const r = await ui.scrollUntil('down', 'id=outer');
    expect(r.note ?? '').not.toMatch(/partly/);
    expect((await rectOf('outer')).bottom).toBeLessThanOrEqual(600);
    await inPage('scrollTo(0, 0); 1');
    expect((await ui.snapshot()).nodes.find(n => n.id === 'inner')?.cut).toBe(true);
    await ui.scrollUntil('down', 'id=inner', 25, 'id=list');
    const inner = await rectOf('inner');
    expect(inner.bottom).toBeLessThanOrEqual(inner.listBottom);
  });
});

describe('a config edit', () => {
  it('drops the cached UI built from the part that changed, and keeps the others', {timeout: 30_000}, async () => {
    const {Engine} = await import('./daemon/engine.ts');
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-uiedit-'));
    const file = path.join(project, 'pitbox.config.json');
    const write = (one: string) => fs.writeFileSync(file, JSON.stringify({web: {one: {url: one}, two: {url: 'http://127.0.0.1:9/two'}}}));
    write('http://127.0.0.1:9/a');
    const e = await Engine.create(file, undefined, {android: null, apple: null});
    try {
      const one = await e.ui('web:one');
      const two = await e.ui('web:two');
      write('http://127.0.0.1:9/b');
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
      expect(await e.refresh()).toBe(true);
      expect(await e.ui('web:one')).not.toBe(one);
      expect(await e.ui('web:two')).toBe(two);
    } finally {
      await e.stopAll();
      fs.rmSync(project, {recursive: true, force: true});
    }
  });
});
