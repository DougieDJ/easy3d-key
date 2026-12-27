// Runs the heavy work for other devices, in its own thread so the server keeps answering. Started by server-jobs.js.
import { parentPort } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { JOBS } from './public/js/jobs.js';
import { pack, unpack } from './public/js/wire.js';
import { cadSoup } from './public/js/cad.js';

const warn = console.warn;
console.warn = (...a) => { if (!String(a[0]).startsWith('BVH:')) warn(...a); }; // a library notice, not a problem

let occt = null;
JOBS.readCad = async (say, bytes, ext) => {
  occt ||= createRequire(import.meta.url)('occt-import-js')();
  return cadSoup(await occt, bytes, ext);
};

parentPort.on('message', async ({ job, data }) => {
  try {
    if (!Object.hasOwn(JOBS, job)) throw new Error('Unknown job. Reload the page: the app was updated.');
    const { value: args, arrays } = unpack(new Uint8Array(data));
    const say = async (m) => { parentPort.postMessage({ say: m }); };
    const out = await JOBS[job](say, ...args);
    const { bytes } = pack(out, new Map(arrays.map((a, i) => [a, i]))); // untouched parts aren't sent back
    parentPort.postMessage({ done: bytes.buffer }, [bytes.buffer]);
  } catch (e) {
    parentPort.postMessage({ error: e?.message || String(e) });
  }
});
