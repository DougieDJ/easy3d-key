// Heavy work for other devices: each job runs in its own thread, so several people can work at once and the server keeps
// answering. A thread that has had nothing to do for a minute is closed, which gives all its memory back.
const os = require('os');
const path = require('path');
const { constants } = require('buffer');
const { Worker } = require('worker_threads');

const IDLE_MS = 60 * 1000;
const MAX = Math.max(2, os.cpus().length - 1); // more jobs than this at the same moment wait their turn
const idle = [], waiting = [];
let running = 0;

// (by name: removing every listener would also cut off Node's own, and the thread would never answer again)
const quiet = (w) => { w.removeAllListeners('message'); w.removeAllListeners('error'); };

function takeWorker() {
  const free = idle.pop();
  if (free) { clearTimeout(free.timer); quiet(free.w); return free.w; }
  // no memory limit of our own: a thread may use whatever this computer has
  return new Worker(path.join(__dirname, 'server-worker.mjs'), { execArgv: ['--no-deprecation'], resourceLimits: { maxOldGenerationSizeMb: Math.floor(os.totalmem() / 1048576) } });
}
function giveBack(w) {
  const me = { w };
  const drop = () => { const i = idle.indexOf(me); if (i >= 0) idle.splice(i, 1); w.terminate(); };
  quiet(w);
  w.on('error', drop);
  me.timer = setTimeout(drop, IDLE_MS);
  me.timer.unref();
  idle.push(me);
}

/** The whole request body as one block that can be handed to a thread. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const size = Number(req.headers['content-length']);
    if (!Number.isInteger(size) || size < 4) return reject(Object.assign(new Error('Nothing was sent.'), { code: 400 }));
    if (size > constants.MAX_LENGTH) return reject(Object.assign(new Error('This model is too big to send.'), { code: 413 }));
    let data;
    try { data = new Uint8Array(new ArrayBuffer(size)); } catch { return reject(Object.assign(new Error('This model is too big for the memory of the computer that runs Easy3D Key.'), { code: 413 })); }
    let n = 0;
    req.on('data', (c) => { data.set(c, n); n += c.length; });
    req.on('end', () => (n === size ? resolve(data.buffer) : reject(new Error('cut off'))));
    req.on('error', reject);
    req.on('close', () => { if (n < size) reject(new Error('cut off')); });
  });
}

async function runJob(req, res, job) {
  let data;
  try { data = await readBody(req); } catch (e) {
    if (!res.destroyed) { res.writeHead(e.code || 400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }); res.end(e.message); }
    return;
  }
  let gone = false;
  const onGone = [];
  res.on('close', () => { if (!res.writableFinished) { gone = true; onGone.forEach((f) => f()); } });
  if (running >= MAX) await new Promise((go) => { waiting.push(go); });
  running++;
  const t0 = Date.now();
  try {
    if (gone) return;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
    const frame = (type, buf) => { // type 1 = progress, 2 = result, 3 = error; then the length; then the data
      const head = Buffer.alloc(9);
      head[0] = type; head.writeDoubleBE(buf.length, 1);
      res.write(head); res.write(buf);
    };
    await new Promise((done) => {
      const w = takeWorker();
      const end = (keep) => { if (keep) giveBack(w); else { quiet(w); w.on('error', () => {}); w.terminate(); } done(); };
      onGone.push(() => end(false)); // nobody is waiting for the answer any more: stop the work
      w.on('message', (m) => {
        if ('say' in m) return frame(1, Buffer.from(JSON.stringify(m.say ?? '')));
        if (m.done) frame(2, Buffer.from(m.done)); else frame(3, Buffer.from(m.error || 'Something went wrong.'));
        onGone.length = 0;
        res.end();
        end(true);
      });
      w.on('error', (e) => {
        console.error('Job stopped:', job, e.message);
        frame(3, Buffer.from(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'The computer that runs Easy3D Key ran out of memory for this model.' : 'The work stopped unexpectedly: ' + e.message));
        onGone.length = 0;
        res.end();
        end(false);
      });
      w.postMessage({ job, data }, [data]);
    });
    if (!gone) console.log(`  ${String(req.socket.remoteAddress).replace('::ffff:', '')}: ${job.replace(/[^\w]/g, '')} done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    running--;
    waiting.shift()?.();
  }
}

module.exports = { runJob };
