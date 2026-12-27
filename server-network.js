// Network mode: which devices may connect, and which address they type.
const http = require('http');
const os = require('os');
const { connect } = require('net');

const plain = (ip) => String(ip || '').replace(/^::ffff:/i, '');
const isLoopback = (ip) => plain(ip) === '::1' || plain(ip).startsWith('127.');

/** Home and office network addresses. Anything else is the internet. */
function isPrivate(ip) {
  ip = plain(ip);
  if (isLoopback(ip)) return true;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Was the app opened by an address of this computer? (A website can point its own name at your network; this stops that.) */
function isOurName(host) {
  let name;
  try { name = new URL('http://' + host).hostname.toLowerCase(); } catch { return false; }
  return name === 'localhost' || name.endsWith('.localhost') || name === '[::1]' || isPrivate(name) && /^[\d.]+$/.test(name)
    || !name.includes('.') || name.endsWith('.local') || name === os.hostname().toLowerCase();
}

/** Did a request that changes or runs something come from the app's own page? */
function sameSite(req) {
  const from = req.headers.origin;
  if (!from) return true; // not a browser page
  try { return new URL(from).host === req.headers.host; } catch { return false; }
}

/** This computer's addresses on the network, the likeliest first. */
function addresses(port) {
  const virtual = /docker|veth|vethernet|virtual|vmnet|vmware|vbox|bridge|br-|wsl|utun|tun|tap|zt|tailscale|awdl|llw/i;
  const real = /^(en|eth|wl)|wi-?fi|ethernet|wlan/i;
  const list = [];
  for (const [name, nets] of Object.entries(os.networkInterfaces())) {
    for (const n of nets || []) {
      if (n.internal || !(n.family === 'IPv4' || n.family === 4) || !isPrivate(n.address)) continue;
      const rank = (virtual.test(name) ? 4 : real.test(name) ? 0 : 2) + (n.address.startsWith('169.254.') ? 8 : 0) + (n.address.startsWith('192.168.') ? 0 : 0.5);
      list.push({ rank, url: `http://${n.address}:${port}` });
    }
  }
  return list.sort((a, b) => a.rank - b.rank).map((x) => x.url);
}

function printAddresses(port) {
  const [first, ...others] = addresses(port);
  if (!first) { console.log('\n  This computer isn’t on a network right now. Connect to your Wi-Fi or cable and start again.\n'); return; }
  console.log('\n  OPEN THIS ON THE OTHER DEVICES (same Wi-Fi or network):\n');
  console.log(`      ${first}\n`);
  if (others.length) console.log(`  If that doesn’t open, try: ${others.join('  or  ')}`);
  console.log('  The first time, this computer may ask to allow incoming connections: allow it (Windows: private networks).');
  console.log('  Anyone on your network can use it while this window is open. Keep this computer awake.\n');
}

/** Is any program answering on this port of this computer? */
function isTaken(port) {
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port });
    const end = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(1000, () => end(true));
    s.on('connect', () => end(true));
    s.on('error', () => end(false));
  });
}

/** Ask the copy that runs for this computer only to stop, and wait until its port is free. False when it is too old to do that. */
async function handOver(port) {
  const ok = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/hand-over', method: 'POST', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
  for (let i = 0; ok && i < 40 && await isTaken(port); i++) await new Promise((r) => setTimeout(r, 100));
  return ok;
}

module.exports = { isLoopback, isPrivate, isOurName, sameSite, addresses, printAddresses, isTaken, handOver };
