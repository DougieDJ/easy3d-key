// Hollow a piece: an empty space inside it that stays at least the chosen wall thickness away from every surface.
// The outside is never touched. The inside follows the shape on a grid; wherever that grid would come too close to a fine
// detail (a groove, a fold), the space is pulled back, and the finished wall is measured again before it is accepted.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { geometryFromSoup, splitComponents, splitSolids, soupToManifold, manifoldToSoup, getManifold, soupBox } from './geo.js';
import { pointTri, pullApartTouches } from './thin.js';

export const WALL = { min: 0.1, max: 2 };
const MAX_NODES = 6e6; // grid points: finer than this only makes it slower, the wall is safe either way

const soupVol = (s) => {
  let v = 0;
  for (let i = 0; i < s.length; i += 9) v += s[i] * (s[i + 4] * s[i + 8] - s[i + 5] * s[i + 7]) - s[i + 1] * (s[i + 3] * s[i + 8] - s[i + 5] * s[i + 6]) + s[i + 2] * (s[i + 3] * s[i + 7] - s[i + 4] * s[i + 6]);
  return v / 6;
};
const join = (list) => { const out = new Float32Array(list.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; };
const flipped = (s) => { const o = s.slice(); for (let i = 0; i < o.length; i += 9) for (let k = 0; k < 3; k++) { o[i + 3 + k] = s[i + 6 + k]; o[i + 6 + k] = s[i + 3 + k]; } return o; };

/** The hollow spaces made earlier in this piece, found by their triangle counts: { solid (the piece without them), spaces (soups) }. */
export function takeOut(soup, counts) {
  if (!counts?.length) return { solid: soup, spaces: [] };
  // (a minus count: a lump standing free in the space, which faces outward)
  const comps = splitComponents(soup), sign = Math.sign(soupVol(soup)) || 1, left = counts.slice(), keep = [], spaces = [];
  for (const c of comps) {
    const n0 = soupVol(c.soup) * sign < 0 ? c.tris : -c.tris;
    const k = left.findIndex((n) => Math.abs(n - n0) <= Math.max(2, Math.abs(n) * 0.01));
    if (k >= 0) { left.splice(k, 1); spaces.push(c.soup); } else keep.push(c.soup);
  }
  return spaces.length ? { solid: join(keep), spaces } : { solid: soup, spaces };
}

/** Which points of a regular grid (origin o, n points each way, h apart) are inside a closed surface: 1 or 0. */
export function insideGrid(soup, o, n, h) {
  const [nx, ny, nz] = n, N = nx * ny * nz, nt = soup.length / 9;
  // inside or outside: along every line of the grid, count the surfaces going in and out
  const inside = new Uint8Array(N), rows = new Map();
  for (let t = 0; t < nt; t++) {
    const q = t * 9;
    const ay = soup[q + 1], az = soup[q + 2], by = soup[q + 4], bz = soup[q + 5], cy = soup[q + 7], cz = soup[q + 8];
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - o[1]) / h - 0.01)), j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - o[1]) / h + 0.01));
    const k0 = Math.max(0, Math.ceil((Math.min(az, bz, cz) - o[2]) / h - 0.01)), k1 = Math.min(nz - 1, Math.floor((Math.max(az, bz, cz) - o[2]) / h + 0.01));
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) {
      const py = o[1] + j * h + h * 1.37e-4, pz = o[2] + k * h + h * 2.11e-4; // a hair off the grid, so it never runs along an edge
      const d1 = (ay - py) * (bz - pz) - (az - pz) * (by - py), d2 = (by - py) * (cz - pz) - (bz - pz) * (cy - py), d3 = (cy - py) * (az - pz) - (cz - pz) * (ay - py);
      const up = d1 > 0 && d2 > 0 && d3 > 0;
      if (!up && !(d1 < 0 && d2 < 0 && d3 < 0)) continue;
      const s = d1 + d2 + d3, x = (d2 * soup[q] + d3 * soup[q + 3] + d1 * soup[q + 6]) / s;
      const r = k * ny + j; let l = rows.get(r); if (!l) rows.set(r, l = []);
      l.push(x, up ? 1 : -1);
    }
  }
  for (const [r, l] of rows) {
    const hits = []; for (let i = 0; i < l.length; i += 2) hits.push([l[i], l[i + 1]]);
    hits.sort((a, b) => a[0] - b[0]);
    let w = 0;
    for (let i = 0; i < hits.length - 1; i++) {
      w += hits[i][1];
      if (!w) continue;
      const i0 = Math.max(0, Math.ceil((hits[i][0] - o[0]) / h)), i1 = Math.min(nx - 1, Math.floor((hits[i + 1][0] - o[0]) / h));
      if (i1 >= i0) inside.fill(1, r * nx + i0, r * nx + i1 + 1);
    }
  }
  return inside;
}

/** Distance to the surface (minus = outside) on a regular grid, exact up to `reach` inside. */
function distanceGrid(soup, h, reach) {
  const bb = soupBox(soup), pad = 2;
  const o = [bb.min.x - pad * h, bb.min.y - pad * h, bb.min.z - pad * h];
  const n = [bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z].map((s) => Math.ceil(s / h) + 2 * pad + 1);
  const [nx, ny, nz] = n, sy = nx, sz = nx * ny, N = nx * ny * nz, nt = soup.length / 9;
  const inside = insideGrid(soup, o, n, h);
  // exact distance next to the surface, then outward to the neighbours, nearest first
  const d = new Float32Array(N).fill(reach), near = new Int32Array(N).fill(-1), seen = new Int32Array(N).fill(-1);
  const step = h / 4, buckets = Array.from({ length: Math.ceil(reach / step) + 2 }, () => []);
  let now = 0;
  const offer = (i, j, k, t) => {
    const v = k * sz + j * sy + i, q = t * 9;
    const e = pointTri(o[0] + i * h, o[1] + j * h, o[2] + k * h, soup[q], soup[q + 1], soup[q + 2], soup[q + 3], soup[q + 4], soup[q + 5], soup[q + 6], soup[q + 7], soup[q + 8]);
    if (e < d[v] - 1e-6 && (inside[v] || e < 2 * h)) { d[v] = e; near[v] = t; buckets[Math.max(now, Math.floor(e / step))].push(v); }
  };
  for (let t = 0; t < nt; t++) {
    const q = t * 9, lo = [0, 0, 0], hi = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      const u = soup[q + a], v = soup[q + 3 + a], w = soup[q + 6 + a];
      lo[a] = Math.max(0, Math.floor((Math.min(u, v, w) - o[a]) / h)); hi[a] = Math.min(n[a] - 1, Math.ceil((Math.max(u, v, w) - o[a]) / h));
    }
    // a big sloping face has a big box around it: only the points close to its plane matter
    let px = 0, py = 0, pz = 0, pd = 0;
    const big = (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]) > 100;
    if (big) {
      const ux = soup[q + 3] - soup[q], uy = soup[q + 4] - soup[q + 1], uz = soup[q + 5] - soup[q + 2], vx = soup[q + 6] - soup[q], vy = soup[q + 7] - soup[q + 1], vz = soup[q + 8] - soup[q + 2];
      px = uy * vz - uz * vy; py = uz * vx - ux * vz; pz = ux * vy - uy * vx;
      const l = Math.hypot(px, py, pz) || 1; px /= l; py /= l; pz /= l;
      pd = px * soup[q] + py * soup[q + 1] + pz * soup[q + 2];
    }
    for (let k = lo[2]; k <= hi[2]; k++) for (let j = lo[1]; j <= hi[1]; j++) for (let i = lo[0]; i <= hi[0]; i++) {
      if (big && Math.abs(px * (o[0] + i * h) + py * (o[1] + j * h) + pz * (o[2] + k * h) - pd) > 1.8 * h) continue;
      offer(i, j, k, t);
    }
  }
  for (let b = 0; b < buckets.length; b++) {
    const l = buckets[now = b];
    for (let a = 0; a < l.length; a++) {
      const v = l[a], t = near[v];
      if (seen[v] === t) continue;
      seen[v] = t;
      const i = v % nx, j = Math.floor(v / sy) % ny, k = Math.floor(v / sz);
      for (let c = -1; c <= 1; c++) for (let e = -1; e <= 1; e++) for (let f = -1; f <= 1; f++) {
        if (!c && !e && !f) continue;
        const x = i + f, y = j + e, z = k + c;
        if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) continue;
        const w = z * sz + y * sy + x;
        if (near[w] !== t && d[w] > d[v] - 1.8 * h) offer(x, y, z, t);
      }
    }
    buckets[b] = null;
  }
  for (let v = 0; v < N; v++) if (!inside[v]) d[v] = -d[v];
  return { d, o, n, h, near };
}

/** Corners of the grid cell a point is in, and how much each one counts: calls fn(index, share). */
function around(G, x, y, z, fn) {
  const [nx, ny, nz] = G.n;
  let u = (x - G.o[0]) / G.h, v = (y - G.o[1]) / G.h, w = (z - G.o[2]) / G.h;
  const i = Math.min(nx - 2, Math.max(0, Math.floor(u))), j = Math.min(ny - 2, Math.max(0, Math.floor(v))), k = Math.min(nz - 2, Math.max(0, Math.floor(w)));
  u -= i; v -= j; w -= k;
  const b = (k * ny + j) * nx + i, sz = nx * ny;
  fn(b, (1 - u) * (1 - v) * (1 - w)); fn(b + 1, u * (1 - v) * (1 - w)); fn(b + nx, (1 - u) * v * (1 - w)); fn(b + nx + 1, u * v * (1 - w));
  fn(b + sz, (1 - u) * (1 - v) * w); fn(b + sz + 1, u * (1 - v) * w); fn(b + sz + nx, (1 - u) * v * w); fn(b + sz + nx + 1, u * v * w);
}
/** The grid's value at a point, between its corners. */
function valueAt(G, x, y, z) {
  const [nx, ny, nz] = G.n, d = G.d;
  let u = (x - G.o[0]) / G.h, v = (y - G.o[1]) / G.h, w = (z - G.o[2]) / G.h;
  const i = Math.min(nx - 2, Math.max(0, Math.floor(u))), j = Math.min(ny - 2, Math.max(0, Math.floor(v))), k = Math.min(nz - 2, Math.max(0, Math.floor(w)));
  u -= i; v -= j; w -= k;
  const b = (k * ny + j) * nx + i, sz = nx * ny;
  const a0 = d[b] + (d[b + 1] - d[b]) * u, a1 = d[b + nx] + (d[b + nx + 1] - d[b + nx]) * u;
  const c0 = d[b + sz] + (d[b + sz + 1] - d[b + sz]) * u, c1 = d[b + sz + nx] + (d[b + sz + nx + 1] - d[b + sz + nx]) * u;
  const e0 = a0 + (a1 - a0) * v, e1 = c0 + (c1 - c0) * v;
  return e0 + (e1 - e0) * w;
}

/** The surface where the grid reads `level`, around everything above it. Six tetrahedra per cell, so it always closes. */
const TETS = [[1, 2, 4], [1, 4, 2], [2, 1, 4], [2, 4, 1], [4, 1, 2], [4, 2, 1]].map(([a, b, c], i) => ({ c: [0, a, a + b, a + b + c], even: [true, false, false, true, true, false][i] }));
export function surfaceOf(wasm, G, level) {
  const { d, o, h, n: [nx, ny, nz] } = G, sz = nx * ny;
  const off = [0, 1, nx, nx + 1, sz, sz + 1, sz + nx, sz + nx + 1];
  const made = new Map(), pos = [], tri = [], base = new Int32Array(4);
  const point = (p, q) => { // on the grid edge between two points
    if (p > q) { const t = p; p = q; q = t; }
    const key = p * 8 + off.indexOf(q - p);
    let v = made.get(key);
    if (v === undefined) {
      const t = Math.min(0.98, Math.max(0.02, (level - d[p]) / (d[q] - d[p])));
      const at = (i) => [i % nx, Math.floor(i / nx) % ny, Math.floor(i / sz)], a = at(p), b = at(q);
      v = pos.length / 3; made.set(key, v);
      for (let k = 0; k < 3; k++) pos.push(o[k] + (a[k] + (b[k] - a[k]) * t) * h);
    }
    return v;
  };
  const put = (a, b, c, even) => (even ? tri.push(a, b, c) : tri.push(a, c, b));
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) {
    let i0 = (k * ny + j) * nx;
    for (let i = 0; i < nx - 1; i++, i0++) {
      let up = 0;
      for (let c = 0; c < 8; c++) if (d[i0 + off[c]] > level) up++;
      if (!up || up === 8) continue;
      for (const T of TETS) {
        const yes = [], no = [];
        for (let c = 0; c < 4; c++) { base[c] = i0 + off[T.c[c]]; (d[base[c]] > level ? yes : no).push(c); }
        if (!yes.length || !no.length) continue;
        const e = (a, b) => point(base[a], base[b]);
        if (yes.length === 1) put(e(yes[0], no[0]), e(yes[0], no[1]), e(yes[0], no[2]), (yes[0] % 2 === 0) === T.even);
        else if (no.length === 1) put(e(no[0], yes[0]), e(no[0], yes[1]), e(no[0], yes[2]), (no[0] % 2 === 0) !== T.even);
        else {
          const [a, b] = yes, [c, f] = no, order = [a, b, c, f];
          let swaps = 0;
          for (let x = 0; x < 4; x++) for (let y = x + 1; y < 4; y++) if (order[x] > order[y]) swaps++;
          const even = (swaps % 2 === 0) === T.even, p1 = e(a, c), p2 = e(a, f), p3 = e(b, f), p4 = e(b, c);
          put(p1, p2, p3, even); put(p1, p3, p4, even);
        }
      }
    }
  }
  const m = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: new Float32Array(pos), triVerts: new Uint32Array(tri) }));
  if (m.status() !== 'NoError') throw new Error('The space inside could not be made (' + m.status() + ').');
  return m;
}

/** Calls fn(x, y, z) for points spread over the triangles, no more than about `gap` apart. */
export function spread(soup, gap, fn) {
  for (let q = 0; q < soup.length; q += 9) {
    const ax = soup[q], ay = soup[q + 1], az = soup[q + 2], ux = soup[q + 3] - ax, uy = soup[q + 4] - ay, uz = soup[q + 5] - az, vx = soup[q + 6] - ax, vy = soup[q + 7] - ay, vz = soup[q + 8] - az;
    const m = Math.max(1, Math.ceil(Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz)) / gap));
    if (m === 1) { fn(ax, ay, az); fn(ax + (ux + vx) / 3, ay + (uy + vy) / 3, az + (uz + vz) / 3); continue; } // its other corners belong to its neighbours too
    for (let i = 0; i <= m; i++) for (let j = 0; j <= m - i; j++) fn(ax + (ux * i + vx * j) / m, ay + (uy * i + vy * j) / m, az + (uz * i + vz * j) / m);
  }
}

/** Search tree over a soup. Long thin triangles make it very slow, so they are cut up first (same surface). */
function bvhOf(soup, edge) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(cutUp(soup, edge), 3));
  return new MeshBVH(g);
}
/** The same surface with no triangle edge longer than `edge`. */
export function cutUp(soup, edge) {
  const out = [], lim = edge * edge, todo = [];
  for (let q = 0; q < soup.length; q += 9) {
    todo.push(soup.subarray(q, q + 9));
    while (todo.length) {
      const t = todo.pop();
      let far = 0, at = 0;
      for (let k = 0; k < 3; k++) { const a = k * 3, b = ((k + 1) % 3) * 3, l = (t[a] - t[b]) ** 2 + (t[a + 1] - t[b + 1]) ** 2 + (t[a + 2] - t[b + 2]) ** 2; if (l > far) { far = l; at = k; } }
      if (far <= lim) { for (let k = 0; k < 9; k++) out.push(t[k]); continue; }
      const a = at * 3, b = ((at + 1) % 3) * 3, c = ((at + 2) % 3) * 3, m = [(t[a] + t[b]) / 2, (t[a + 1] + t[b + 1]) / 2, (t[a + 2] + t[b + 2]) / 2];
      todo.push([t[a], t[a + 1], t[a + 2], ...m, t[c], t[c + 1], t[c + 2]], [...m, t[b], t[b + 1], t[b + 2], t[c], t[c + 1], t[c + 2]]);
    }
  }
  return new Float32Array(out);
}
/** Points spread over a soup, one per small cell, so a very detailed model isn't checked a hundred times in one place. */
function pointsOn(soup, gap) {
  const out = [], b = soupBox(soup), c = gap / 3, nx = Math.ceil((b.max.x - b.min.x) / c) + 1, ny = Math.ceil((b.max.y - b.min.y) / c) + 1, seen = new Set();
  spread(soup, gap, (x, y, z) => {
    const k = (Math.floor((z - b.min.z) / c) * ny + Math.floor((y - b.min.y) / c)) * nx + Math.floor((x - b.min.x) / c);
    if (!seen.has(k)) { seen.add(k); out.push(x, y, z); }
  });
  return out;
}

/** Quick look: thinnest wall as far as the grid knows. Every spot under `wall` is passed to fn(point on the space, distance). */
function quickWall(outside, G, space, gap, wall, fn) {
  let min = Infinity;
  const tris = new Int32Array(8);
  spread(space, gap, (x, y, z) => {
    let best = Infinity, n = 0;
    around(G, x, y, z, (i) => {
      const t = G.near[i];
      if (t < 0) return;
      for (let k = 0; k < n; k++) if (tris[k] === t) return;
      tris[n++] = t;
      const q = t * 9, e = pointTri(x, y, z, outside[q], outside[q + 1], outside[q + 2], outside[q + 3], outside[q + 4], outside[q + 5], outside[q + 6], outside[q + 7], outside[q + 8]);
      if (e < best) best = e;
    });
    if (best < min) min = best;
    if (best < wall) fn(x, y, z, best);
  });
  return min;
}
/**
 * Exact look, from the space outward and from the outside inward. Slower, so it comes last. Between rounds the space only gets
 * smaller, and only where it was pulled back, so after the first time just those places (`C.moved`) are looked at again.
 */
function exactWall(C, G, space, wall, fn) {
  let min = Infinity;
  const p = new THREE.Vector3(), hit = {}, far = wall * 1.05, inBvh = bvhOf(space, C.edge);
  spread(space, C.gap, (x, y, z) => {
    if (C.moved) { let m = false; around(G, x, y, z, (i) => { if (C.moved.has(i)) m = true; }); if (!m) return; }
    const r = C.outBvh.closestPointToPoint(p.set(x, y, z), hit, 0, far);
    if (r) { if (r.distance < min) min = r.distance; if (r.distance < wall) fn(x, y, z, r.distance); }
  });
  const close = [];
  for (let i = 0; i < C.points.length; i += 3) {
    const x = C.points[i], y = C.points[i + 1], z = C.points[i + 2], r = inBvh.closestPointToPoint(p.set(x, y, z), hit, 0, far);
    if (!r) continue;
    close.push(x, y, z);
    if (r.distance < min) min = r.distance; if (r.distance < wall) fn(r.point.x, r.point.y, r.point.z, r.distance);
  }
  C.points = close;
  return Math.min(min, far);
}

/**
 * Hollow one piece. `counts` are the spaces an earlier hollowing left in it: they are filled first, so a piece can be done again
 * with another wall. wall = 0 only fills them.
 * Returns { soup, spaces: [triangle counts], rooms (separate hollow spaces), loose (a lump inside is not attached), min (thinnest wall measured), before, after (volume, mm³) } or { error }.
 */
export async function hollowPiece(soup, wall, counts = [], say = async () => {}) {
  const wasm = await getManifold();
  const { solid, spaces: old } = takeOut(soup, counts);
  if (!wall) return { soup: solid, spaces: [], before: Math.abs(soupVol(solid)), after: Math.abs(soupVol(solid)) };
  if (counts.length && old.length < counts.length) return { error: 'is already hollow and has a hole into the space, so it can’t be done again. Undo to before that hole first' };
  const del = [], keep = (m) => { del.push(m); return m; };
  try {
    let outside = solid;
    try {
      const parts = splitSolids(solid).map((s) => keep(soupToManifold(wasm, s)));
      if (parts.length > 1) {
        const one = keep(wasm.Manifold.union(parts)), sum = parts.reduce((n, m) => n + m.volume(), 0);
        if (sum - one.volume() > sum * 1e-5) outside = pullApartTouches(one.getMesh()).soup; // shells that run through each other become one
      }
    } catch { return { error: 'is not a closed solid. Press “Repair model” first' }; }
    const sign = Math.sign(soupVol(outside)) || 1, before = Math.abs(soupVol(outside));
    const joined = outside !== solid ? outside : null; // otherwise the outside stays exactly as it was
    if (sign < 0) outside = flipped(outside);

    const size = soupBox(outside).getSize(new THREE.Vector3());
    let h = Math.min(0.5, Math.max(0.2, wall * 0.6));
    h = Math.min(h, Math.max(0.1, Math.min(size.x, size.y, size.z) / 12)); // a small piece needs a finer grid
    h = Math.max(h, Math.cbrt((size.x * size.y * size.z) / MAX_NODES));
    const slack = Math.min(0.02, wall * 0.08); // smoothing the inside may move it this much, so aim that much over
    const aim = wall + slack * 1.5;
    await say('measuring the shape');
    const G = distanceGrid(outside, h, aim + 3 * h);
    // the surface itself has to read as 0: where the grid is too coarse to see a detail, pull the space back there
    spread(outside, h, (x, y, z) => {
      const e = valueAt(G, x, y, z);
      if (e > 0) around(G, x, y, z, (i, s) => { if (s > 0.01) G.d[i] -= e; });
    });

    const back = new Map(); // grid points to pull back this round, and how far
    let exact = null; // the exact check starts once the quick one is happy
    let space = null, min = 0, rooms = 0, loose = false;
    for (let round = 0; round < 16; round++) {
      await say(round ? 'checking the wall' : 'making the space');
      const raw = keep(surfaceOf(wasm, G, aim));
      const simple = keep(raw.simplify(slack));
      // specks and slivers of space only trap resin
      const all = splitComponents(manifoldToSoup(simple)).map((c) => ({ soup: c.soup, vol: soupVol(c.soup) }));
      const total = all.reduce((n, c) => n + Math.max(0, c.vol), 0);
      const least = Math.max(before * 0.002, total * 0.01, 0.5);
      const good = all.filter((c) => c.vol >= least);
      if (!good.length) return { error: `is too thin to hollow with a ${wall.toFixed(2)} mm wall` };
      // the wall around a closed pocket inside the piece (a buried nut) ends up standing free in the space
      const lumps = all.filter((c) => c.vol < 0 && good.some((g) => soupBox(g.soup).containsBox(soupBox(c.soup))));
      loose = lumps.length > 0;
      space = [...good, ...lumps].map((c) => c.soup);
      rooms = good.length;
      const inner = join(space), thin = (x, y, z, e) => around(G, x, y, z, (i, s) => {
        const by = (wall - e) * 1.5 + slack;
        if (s > 0.01 && !(back.get(i) >= by)) back.set(i, by);
      });
      if (!exact) {
        min = quickWall(outside, G, inner, h, wall, thin); if (min >= wall * 0.995 || round > 6) {
          const gap = Math.min(h, Math.max(wall, 0.15));
          exact = { gap, edge: 4 * h, outBvh: bvhOf(outside, 4 * h), points: pointsOn(outside, gap), moved: null };
          back.clear();
          await say('checking the wall');
        }
      }
      if (exact) {
        min = exactWall(exact, G, inner, wall, thin);
        exact.moved = new Set(back.keys());
        if (min >= wall * 0.995) break;
      }
      if (round === 15) {
        if (min < wall * 0.9) return { error: `couldn’t be hollowed safely (the wall came out at ${min.toFixed(2)} mm). Try a thicker wall` };
        break;
      }
      for (const [i, by] of back) G.d[i] -= by;
      back.clear();
    }
    const inner = join(space), after = before - soupVol(inner);
    if (!(after > 0)) return { error: 'couldn’t be hollowed. Press “Repair model” first' };
    return { soup: join([joined || solid, sign < 0 ? inner : flipped(inner)]), spaces: space.map((s) => (s.length / 9) * (soupVol(s) > 0 ? 1 : -1)), rooms, loose, min, before, after };
  } finally { for (const m of del) { try { m.delete(); } catch { /* already gone */ } } }
}
