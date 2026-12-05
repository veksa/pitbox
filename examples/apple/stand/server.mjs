// The example's stand: one HTTP service the app asks, counting what it answered.

import http from 'node:http';

const port = Number(process.env.PORT ?? 4100);
let hits = 0;

http
  .createServer((req, res) => {
    if (req.url === '/health') return void res.end('ok');
    if (req.url === '/hits') return void res.end(String(hits));
    // A named state brings the counter back: `state restore` sets it to what `state save` read.
    const set = /^\/set\?n=(\d+)$/.exec(req.url ?? '');
    if (set) {
      hits = Number(set[1]);
      return void res.end(String(hits));
    }
    if (req.url === '/reset') {
      hits = 0;
      return void res.end('0');
    }
    if (req.url === '/hello') {
      hits++;
      return void res.end(`hello from the stand #${hits}`);
    }
    // A page for the in-app browser: drawn by another process from iOS 26 on.
    if (req.url === '/page') return void res.setHeader('content-type', 'text/html').end('<!doctype html><title>Stand page</title><meta name="viewport" content="width=device-width"><h1>Stand page</h1><button onclick="this.textContent=\'Pressed in the page\'">Press in the page</button>');
    res.writeHead(404).end();
  })
  .listen(port, '127.0.0.1', () => console.log(`stand on :${port}`));
