// Easy3D Key – tiny local server (no dependencies).
// Serves the app and (optionally) converts files the browser can't read, via Blender.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const MODULES = path.join(ROOT, 'node_modules');
const VENDOR = new Set(['three', 'three-mesh-bvh', 'three-bvh-csg', 'occt-import-js', 'manifold-3d']);
const START_PORT = Number(process.env.PORT) || 3333;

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
  return p.startsWith(base) ? p : null;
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
  out.on('finish', () => {
    const args = ['-b', '--factory-startup', '-noaudio'];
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ blender: !!BLENDER }));
  }
  if (pathname === '/api/convert' && req.method === 'POST') return convertWithBlender(req, res, url);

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

function listen(port, tries = 0) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && tries < 20) listen(port + 1, tries + 1);
    else { console.error(e); process.exit(1); }
  });
  // Bind to loopback only: the app is private to this computer.
  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log(`\n  Easy3D Key is running at ${url}`);
    console.log(`  Blender fallback converter: ${BLENDER ? 'available' : 'not found (.blend / USD fallback disabled)'}`);
    console.log('  Press Ctrl+C to quit.\n');
    if (process.argv.includes('--open')) {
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
  });
}
// Never let one bad request take the whole app down.
process.on('uncaughtException', (e) => console.error('Unexpected error (server keeps running):', e));
process.on('unhandledRejection', (e) => console.error('Unexpected error (server keeps running):', e));
listen(START_PORT);
