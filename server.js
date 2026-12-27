// Easy3D Key – tiny local server (no dependencies).
// Serves the app and (optionally) converts files the browser can't read, via Blender.
process.noDeprecation = true; // library notices mean nothing to the person reading this window
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const net = require('./server-network.js');
const { runJob } = require('./server-jobs.js');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const MODULES = path.join(ROOT, 'node_modules');
const VENDOR = new Set(['three', 'three-mesh-bvh', 'three-bvh-csg', 'occt-import-js', 'manifold-3d']);
const START_PORT = Number(process.env.PORT) || 3333;
const OPEN = process.argv.includes('--open');
const NETWORK = process.argv.includes('--network'); // let other devices on the home network in

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.map': 'application/json', '.stl': 'model/stl', '.glb': 'model/gltf-binary',
};

function findBlender() {
  const candidates = [
    process.env.BLENDER,
    '/Applications/Blender.app/Contents/MacOS/Blender',
    '/opt/homebrew/bin/blender',
    '/usr/local/bin/blender',
    '/usr/bin/blender',
  ];
  if (process.platform === 'win32') {
    // Default Windows install: C:\Program Files\Blender Foundation\Blender <version>\blender.exe
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
      try {
        const root = path.join(base, 'Blender Foundation');
        const versions = fs.readdirSync(root).filter((d) => d.startsWith('Blender')).sort().reverse();
        for (const v of versions) candidates.push(path.join(root, v, 'blender.exe'));
      } catch {}
    }
  }
  for (const c of candidates.filter(Boolean)) { try { if (fs.existsSync(c)) return c; } catch {} }
  try {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    return execFileSync(finder, ['blender']).toString().split(/\r?\n/)[0].trim() || null;
  } catch { return null; }
}
const BLENDER = findBlender();

function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) ? p : null;
}

function serveFile(res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
}

function convertWithBlender(req, res, url) {
  if (!BLENDER) {
    res.writeHead(501, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Blender was not found on this computer, so this format can’t be converted.' }));
  }
  const ext = (url.searchParams.get('ext') || '').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy3dkey-'));
  const input = path.join(dir, 'input.' + ext);
  const output = path.join(dir, 'output.glb');
  const cleanup = () => fs.rm(dir, { recursive: true, force: true }, () => {});
  const out = fs.createWriteStream(input);
  req.pipe(out);
  req.on('close', () => { if (!req.complete) { out.destroy(); cleanup(); } }); // the other side went away halfway
  out.on('finish', () => {
    const args = ['-b', '--factory-startup', '--disable-autoexec', '-noaudio'];
    if (ext === 'blend') args.push(input);
    args.push('--python', path.join(ROOT, 'converters', 'to_glb.py'), '--', input, output);
    const proc = spawn(BLENDER, args);
    proc.on('error', (e) => {
      if (res.headersSent) return;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Could not start Blender: ' + e.message }));
      cleanup();
    });
    let log = '';
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));
    const timer = setTimeout(() => proc.kill('SIGKILL'), 5 * 60 * 1000);
    proc.on('close', () => {
      clearTimeout(timer);
      if (fs.existsSync(output)) {
        const size = fs.statSync(output).size;
        res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': size });
        fs.createReadStream(output).pipe(res).on('close', cleanup);
      } else {
        const tail = log.split('\n').filter((l) => /error|Error|ERROR|Traceback|EASY3DKEY/.test(l)).slice(-6).join('\n');
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Blender could not convert this file.\n' + tail }));
        cleanup();
      }
    });
  });
  out.on('error', () => { res.writeHead(500); res.end(); cleanup(); });
}

function refuse(res, code, msg) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(msg); }

const server = http.createServer((req, res) => {
  // The home network only: never the internet, and never a website that tries to talk to this app through your browser.
  if (!net.isPrivate(req.socket.remoteAddress)) return req.socket.destroy();
  if (!net.isOurName(req.headers.host) || (req.method !== 'GET' && !net.sameSite(req))) return refuse(res, 403, 'Not allowed.');
  let url, pathname;
  try { url = new URL(req.url, 'http://localhost'); pathname = decodeURIComponent(url.pathname); }
  catch { return refuse(res, 400, 'Bad address.'); }
  const here = net.isLoopback(req.socket.remoteAddress);

  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ blender: !!BLENDER, network: NETWORK, ...(here ? { dir: ROOT, addresses: NETWORK ? net.addresses(port) : [] } : {}) }));
  }
  if (pathname === '/api/convert' && req.method === 'POST') return convertWithBlender(req, res, url);
  if (pathname.startsWith('/api/job/') && req.method === 'POST') return runJob(req, res, pathname.slice('/api/job/'.length));
  if (pathname === '/api/hand-over' && req.method === 'POST') { // the network version takes this one's place (see start)
    if (!here || NETWORK) return refuse(res, 403, 'Not allowed.');
    res.writeHead(200, { Connection: 'close' });
    res.end();
    console.log('  The network version was started and takes over. Open pages keep working. You can close this window.\n');
    server.close(() => process.exit(0)); // work that is still running is finished first
    server.closeIdleConnections?.();
    return;
  }
  if (pathname.startsWith('/api/')) return refuse(res, 404, 'Not found');

  if (pathname.startsWith('/vendor/')) {
    const rel = pathname.slice('/vendor/'.length);
    if (!VENDOR.has(rel.split('/')[0])) { res.writeHead(404); return res.end(); }
    const file = safeJoin(MODULES, rel);
    return file ? serveFile(res, file) : (res.writeHead(403), res.end());
  }

  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = safeJoin(PUBLIC, rel);
  if (!file) { res.writeHead(403); return res.end(); }
  serveFile(res, file);
});
server.requestTimeout = 0; // a big model over slow Wi-Fi may take its time

function openBrowser(url) {
  // On Windows "start" is a cmd.exe built-in, not a program, so it has to go through cmd.
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  try {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => console.log(`  Could not open a browser. Open ${url} yourself.`));
    p.unref();
  } catch {}
}

/** Is this same app (from this folder) already answering on a port? Gives its info, or null. */
function whoIsOn(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/info', timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; if (body.length > 5000) req.destroy(); });
      res.on('end', () => {
        try {
          const o = JSON.parse(body);
          // copies started before "dir" was added only say whether Blender is there
          resolve(typeof o.blender === 'boolean' && (o.dir === undefined || o.dir === ROOT) ? o : null);
        } catch { resolve(null); }
      });
      res.on('close', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

let port = START_PORT;
const LAST_PORT = START_PORT + 20;
const HOST = NETWORK ? '0.0.0.0' : '127.0.0.1'; // without --network the app is private to this computer

/** Take the next port that nothing else is using. */
async function listen() {
  // some systems let two programs share a port when one of them listens to the whole network, so look first
  while (NETWORK && port < LAST_PORT && await net.isTaken(port)) port++;
  server.listen(port, HOST);
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && port < LAST_PORT) { port++; listen(); } // another program has it
  else { console.error(e); process.exit(1); }
});
server.on('listening', () => {
  const url = `http://localhost:${port}`;
  console.log(`\n  Easy3D Key is running at ${url}`);
  if (NETWORK) net.printAddresses(port);
  console.log(`  Blender fallback converter: ${BLENDER ? 'available' : 'not found (.blend / USD fallback disabled)'}`);
  console.log('  Press Ctrl+C to quit.\n');
  if (OPEN) openBrowser(url);
});

async function start() {
  if (OPEN) { // started by the user: one copy is enough, so use the one that is already running
    const ports = Array.from({ length: LAST_PORT - START_PORT + 1 }, (_, i) => START_PORT + i);
    const found = await Promise.all(ports.map(whoIsOn));
    const at = found.findIndex(Boolean), shared = found.findIndex((o) => o?.network);
    const use = NETWORK ? shared : at;
    if (use >= 0) {
      const url = `http://localhost:${ports[use]}`;
      console.log(`\n  Easy3D Key is already running at ${url}, so that one was opened.`);
      if (found[use].network) {
        net.printAddresses(ports[use]);
        if (!NETWORK) console.log('  To keep it to this computer only: press Ctrl+C in its window, then start it here again.');
      }
      console.log('  No second copy was started. You can close this window.\n');
      openBrowser(url);
      return;
    }
    if (at >= 0) { // it runs for this computer only: take its place, on the same port, so pages that are open carry on
      port = ports[at];
      if (await net.handOver(port)) console.log('\n  Easy3D Key was running for this computer only. It is now open to your network too.');
      else console.log(`\n  An older copy is still running at http://localhost:${port}. You can close its window once you have saved your work there.`);
    }
  }
  listen();
}
// Never let one bad request take the whole app down.
process.on('uncaughtException', (e) => console.error('Unexpected error (server keeps running):', e));
process.on('unhandledRejection', (e) => console.error('Unexpected error (server keeps running):', e));
start();
