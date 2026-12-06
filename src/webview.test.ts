import {describe, expect, it} from 'vitest';
import {attachIds, pickTarget, webviewSockets, WebViewIds} from './drivers/android/webview.ts';

const tree = () => ({
  windows: [{pkg: 'com.example.app'}],
  nodes: [
    {p: -1, w: 0, c: 'android.widget.FrameLayout', b: [0, 0, 1080, 2400] as [number, number, number, number]},
    {p: 0, w: 0, c: 'android.webkit.WebView', b: [0, 200, 1080, 2400] as [number, number, number, number]},
    {p: 1, w: 0, c: 'android.widget.Button', b: [40, 440, 400, 560] as [number, number, number, number]},
    {p: 1, w: 0, c: 'android.widget.TextView', b: [40, 600, 300, 660] as [number, number, number, number]},
    {p: 0, w: 0, c: 'android.widget.Button', b: [40, 100, 400, 180] as [number, number, number, number]},
  ],
});

describe('webview ids', () => {
  it('finds the WebView DevTools sockets and not the browser one', () => {
    const unix = '0000: 00000002 00000000 00010000 0001 01 1234 @webview_devtools_remote_4242\n0000: 00000002 00000000 00010000 0001 01 99 @chrome_devtools_remote\n0000: 00 01 @webview_devtools_remote_4242\n';
    expect(webviewSockets(unix)).toEqual([4242]);
  });

  it('picks the attached, visible page nearest the WebView on the screen', () => {
    const t = (id: string, d: object) => ({id, type: 'page', webSocketDebuggerUrl: `ws://x/${id}`, description: JSON.stringify(d)});
    const targets = [t('hidden', {attached: true, visible: false, screenX: 0, screenY: 200}), t('far', {attached: true, visible: true, screenX: 0, screenY: 1500}), t('here', {attached: true, visible: true, screenX: 0, screenY: 210})];
    expect(pickTarget(targets, [0, 200, 1080, 2400])?.id).toBe('here');
  });

  it('gives a node inside the WebView the id of the element on its line, not a container, and leaves the rest', () => {
    const tr = tree();
    // A page 360 CSS px wide in a 1080 px WebView: scale 3, top at 200.
    const given = attachIds(tr, 1, {w: 360, els: [
      {k: 'page', b: [0, 0, 360, 700]},
      {k: 'press', b: [13, 80, 133, 120]},
      {k: 'result', b: [13, 133, 347, 153]},
    ]});
    expect(given).toBe(2);
    expect(tr.nodes.map(n => (n as {id?: string}).id)).toEqual([undefined, undefined, 'press', 'result', undefined]);
  });

  it('answers within its budget when adb is slow to list the sockets', async () => {
    const ids = new WebViewIds({shell: () => new Promise(r => setTimeout(() => r(''), 5000)), forward: async () => 1, unforward: async () => undefined});
    const t0 = Date.now();
    expect(await ids.enrich(tree(), 300)).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('asks nothing more of a device without a debuggable WebView', async () => {
    const asked: string[] = [];
    const ids = new WebViewIds({shell: async c => (asked.push(c), ''), forward: async () => 1, unforward: async () => undefined});
    expect(await ids.enrich(tree())).toBe(0);
    expect(asked).toEqual(['cat /proc/net/unix']);
    expect(await ids.enrich({nodes: [tree().nodes[0]!]})).toBe(0);
    expect(asked).toHaveLength(1);
  });
});
