// A config loaded in a worker thread whose process.env is a caller's (loadConfigIn): a config is code that reads the
// environment when it loads, and the daemon's own environment is that of whichever session started it.

import {parentPort, workerData} from 'node:worker_threads';
import {loadConfig} from './load.ts';

const {file} = workerData as {file: string};
loadConfig({file}).then(
  loaded => parentPort!.postMessage({loaded}),
  (e: unknown) => parentPort!.postMessage({error: e instanceof Error ? e.message : String(e)}),
);
