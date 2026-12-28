// Hidden cuts: instead of a flat cut you can see, the parts come apart along a natural edge of the model (a sleeve, belt, glove,
// boot or chin). The part with the clothing keeps it as an outside skin with a pocket behind it; the other part drops into that
// pocket, so the join sits in a fold that is already there. The usual keys stand on the pocket's floor.
//
//   1. Around the cut plane, find the closed line round the limb that lies deepest in a fold (a minimum cut over the surface).
//   2. Cut the surface along that line and close both sides with the same cap: two solids that fit exactly.
//   3. Move a straight-sided core from the clothed part to the other one, never thinner-walled than asked.
// All work happens in the plane's frame: the plane is z = 0, the parts slide along z.
import { pullApartTouches } from './thin.js';
import { geometryFromSoup, getManifold, sectionIslands, keySolid, soupToManifold, manifoldToSoup } from './geo.js';

const err = (reason) => ({ ok: false, reason });
const next = (h) => (h % 3 === 2 ? h - 2 : h + 1);

/** For every half-edge (corner i -> next corner) the one running the other way, -1 when there is none. */
function twins(I, nv) {
  const n = I.length, T = new Int32Array(n).fill(-1), start = new Uint32Array(nv + 1), list = new Uint32Array(n);
  for (let h = 0; h < n; h++) start[Math.min(I[h], I[next(h)]) + 1]++;
  for (let i = 0; i < nv; i++) start[i + 1] += start[i];
  const at = start.slice();
  for (let h = 0; h < n; h++) list[at[Math.min(I[h], I[next(h)])]++] = h;
  for (let v = 0; v < nv; v++) for (let i = start[v]; i < start[v + 1]; i++) {
    const h = list[i]; if (T[h] >= 0) continue;
    for (let j = i + 1; j < start[v + 1]; j++) { const g = list[j]; if (T[g] < 0 && I[g] === I[next(h)] && I[next(g)] === I[h]) { T[h] = g; T[g] = h; break; } }
  }
  return T;
}

const JOINED = 'The two sides are still joined somewhere else (a hand on a hip, hair on a shoulder), so they can’t come apart along that edge. Cut that other spot first, or on the same plane.';

/** Welded, outward-facing mesh with its half-edge pairs. */
function meshOf(soup) {
  const g = geometryFromSoup(soup.slice()), P = Float64Array.from(g.attributes.position.array), I = Uint32Array.from(g.index.array);
  let vol = 0;
  for (let i = 0; i < I.length; i += 3) {
    const a = I[i] * 3, b = I[i + 1] * 3, c = I[i + 2] * 3;
    vol += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  if (vol < 0) for (let i = 0; i < I.length; i += 3) { const t = I[i + 1]; I[i + 1] = I[i + 2]; I[i + 2] = t; }
  const T = twins(I, P.length / 3);
  if (T.includes(-1)) throw new Error('Hiding a cut needs a closed (watertight) model. Press “Repair model” at the top first.');
  return { P, I, T };
}

/** Which connected piece of surface each face belongs to; the edges marked in `stop` are not crossed. */
function flood({ I, T }, stop = null) {
  const nf = I.length / 3, comp = new Int32Array(nf).fill(-1), st = new Uint32Array(nf); let n = 0;
  for (let s = 0; s < nf; s++) {
    if (comp[s] >= 0) continue;
    let t = 1; st[0] = s; comp[s] = n;
    while (t) { const f = st[--t]; for (let h = f * 3; h < f * 3 + 3; h++) { if (stop && stop[h]) continue; const g = (T[h] - (T[h] % 3)) / 3; if (comp[g] < 0) { comp[g] = n; st[t++] = g; } } }
    n++;
  }
  return { comp, n };
}

/** A part made ready for the search (keep it: this is the slow half). Overlapping pieces are joined first, so folds between them are real. */
export async function prepSeam(soup) {
  const wasm = await getManifold(), mesh = meshOf(soup);
  if (flood(mesh).n < 2) return mesh;
  const m = soupToManifold(wasm, soup), all = m.decompose();
  try {
    if (!all.every((x) => x.volume() > 0)) return mesh; // hollow spaces: leave them alone
    const u = wasm.Manifold.union(all), out = meshOf(manifoldToSoup(u)); u.delete();
    return out;
  } finally { all.forEach((x) => x.delete()); m.delete(); }
}

/** The mesh seen from the plane. M = column-major 4×4 (three.js order). With `flip` the model is turned over, so “lower” is always the clothed part. */
function toFrame(mesh, M) {
  const { P } = mesh, Q = new Float64Array(P.length);
  for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) Q[i + k] = M[k] * P[i] + M[4 + k] * P[i + 1] + M[8 + k] * P[i + 2] + M[12 + k];
  return { P: Q, I: mesh.I, T: mesh.T };
}

const inPoly = (x, y, p) => { let r = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) r = !r; return r; };
const area2 = (p) => { let a = 0; for (let i = 0, n = p.length; i < n; i++) { const q = p[(i + 1) % n]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return a / 2; };

/** The faces the plane crosses on the outside of the piece at (u, v), and that outline. */
function outlineAt({ P, I, T }, u, v) {
  const up = (h) => P[I[h] * 3 + 2] >= 0, seen = new Uint8Array(I.length / 3), loops = [];
  for (let f = 0; f < seen.length; f++) {
    if (seen[f]) continue;
    const s = [up(f * 3), up(f * 3 + 1), up(f * 3 + 2)];
    if (s[0] === s[1] && s[1] === s[2]) { seen[f] = 1; continue; }
    let h = f * 3 + s.findIndex((x, i) => x && !s[(i + 1) % 3]); // the edge going down through the plane
    const faces = [], pts = [];
    while (h >= 0) {
      const g = (h - (h % 3)) / 3;
      if (seen[g]) break;
      seen[g] = 1; faces.push(g);
      const a = I[h] * 3, b = I[next(h)] * 3, t = P[a + 2] / (P[a + 2] - P[b + 2]);
      pts.push([P[a] + t * (P[b] - P[a]), P[a + 1] + t * (P[b + 1] - P[a + 1])]);
      let e = next(h); if (up(e) || !up(next(e))) e = next(e); // out over the edge going up again
      h = T[e];
    }
    if (pts.length > 2) loops.push({ faces, pts, area: area2(pts) });
  }
  if (!loops.length) return null;
  loops.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  const sign = Math.sign(loops[0].area);
  return loops.filter((l) => Math.sign(l.area) === sign && inPoly(u, v, l.pts)).pop() || null; // the smallest one around the point
}

/** How far every face is from the outline over the surface (up to R), and from which side it was reached: 1 above, -1 below. */
function spread({ P, I, T }, faces, R) {
  const nf = I.length / 3, D = new Map(), side = new Map(), done = new Set(), C = (f, k) => (P[I[f * 3] * 3 + k] + P[I[f * 3 + 1] * 3 + k] + P[I[f * 3 + 2] * 3 + k]) / 3;
  const hf = [], hd = [];
  const push = (f, d) => { let i = hf.length; hf.push(f); hd.push(d); while (i) { const p = (i - 1) >> 1; if (hd[p] <= d) break; hf[i] = hf[p]; hd[i] = hd[p]; i = p; } hf[i] = f; hd[i] = d; };
  const pop = () => { const r = hf[0], f = hf.pop(), d = hd.pop(), n = hf.length; if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && hd[c + 1] < hd[c]) c++; if (hd[c] >= d) break; hf[i] = hf[c]; hd[i] = hd[c]; i = c; } hf[i] = f; hd[i] = d; } return r; };
  for (const f of faces) { D.set(f, 0); side.set(f, 0); push(f, 0); }
  const order = [];
  while (hf.length) {
    const f = pop(); if (done.has(f)) continue;
    done.add(f); order.push(f);
    const d = D.get(f); if (d >= R) continue;
    const x = C(f, 0), y = C(f, 1), z = C(f, 2);
    for (let h = f * 3; h < f * 3 + 3; h++) {
      if (T[h] < 0) continue;
      const g = (T[h] - (T[h] % 3)) / 3; if (done.has(g)) continue;
      const gz = C(g, 2), nd = d + Math.hypot(C(g, 0) - x, C(g, 1) - y, gz - z);
      if (nd < (D.get(g) ?? Infinity)) { D.set(g, nd); side.set(g, side.get(f) || (gz >= 0 ? 1 : -1)); push(g, nd); }
    }
  }
  return { order, D, side, nf };
}

/** Split long edges of the given faces in half (shape unchanged), so a line over a coarse mesh runs smoothly. */
function refine({ P, I }, faces, maxLen, hold) {
  const nv = P.length / 3, mids = new Map(), V = [];
  const key = (a, b) => (a < b ? a * nv + b : b * nv + a);
  const kept = new Set((hold || []).map(([a, b]) => key(a, b)));
  const mark = (a, b) => {
    const k = key(a, b); if (mids.has(k) || kept.has(k)) return;
    mids.set(k, nv + V.length / 3); for (let c = 0; c < 3; c++) V.push((P[a * 3 + c] + P[b * 3 + c]) / 2);
  };
  const L = [0, 0, 0];
  for (const f of faces) { // long sides first: halving all three would keep a needle a needle
    for (let i = 0; i < 3; i++) { const a = I[f * 3 + i] * 3, b = I[f * 3 + (i + 1) % 3] * 3; L[i] = Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]); }
    const lim = Math.max(maxLen, Math.max(...L) * 0.55);
    for (let i = 0; i < 3; i++) if (L[i] > lim) mark(I[f * 3 + i], I[f * 3 + (i + 1) % 3]);
  }
  if (!mids.size) return null;
  const Q = new Float64Array(P.length + V.length); Q.set(P); Q.set(V, P.length);
  const O = [], gap = (a, b) => Math.hypot(Q[a * 3] - Q[b * 3], Q[a * 3 + 1] - Q[b * 3 + 1], Q[a * 3 + 2] - Q[b * 3 + 2]);
  for (let f = 0; f < I.length; f += 3) {
    let c = [I[f], I[f + 1], I[f + 2]], m = c.map((a, i) => mids.get(key(a, c[(i + 1) % 3])));
    const n = m.filter((x) => x !== undefined).length;
    if (!n) { O.push(...c); continue; }
    if (n === 3) { O.push(c[0], m[0], m[2], m[0], c[1], m[1], m[2], m[1], c[2], m[0], m[1], m[2]); continue; }
    while (n === 1 ? m[0] === undefined : m[2] !== undefined) { c = [c[1], c[2], c[0]]; m = [m[1], m[2], m[0]]; }
    if (n === 1) O.push(c[0], m[0], c[2], m[0], c[1], c[2]);
    else { // the shorter diagonal, so no needles build up
      O.push(m[0], c[1], m[1]);
      if (gap(c[0], m[1]) <= gap(m[0], c[2])) O.push(c[0], m[0], m[1], c[0], m[1], c[2]); else O.push(c[0], m[0], c[2], m[0], m[1], c[2]);
    }
  }
  const J = Uint32Array.from(O);
  return { P: Q, I: J, T: twins(J, Q.length / 3) };
}

/** How deep in a fold the surface is at a point: the middle of the surface around it lies outside (+, fold) or inside (−, ridge). */
function foldMeter(mesh, faces, r) {
  const { P, I } = mesh, s = r / 2.5, cells = new Map(), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const f of faces) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) { const x = P[I[f * 3 + c] * 3 + k]; if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x; }
  const n = [0, 1, 2].map((k) => Math.floor((hi[k] - lo[k]) / s) + 1), S = [];
  const dense = n[0] * n[1] * n[2] < 3e7 ? new Int32Array(n[0] * n[1] * n[2]).fill(-1) : null;
  const get = (i) => (dense ? dense[i] : cells.get(i) ?? -1);
  const add = (x, y, z, a) => {
    const i = Math.floor((x - lo[0]) / s) + n[0] * (Math.floor((y - lo[1]) / s) + n[1] * Math.floor((z - lo[2]) / s));
    let c = get(i);
    if (c < 0) { c = S.length; S.push(0, 0, 0, 0); if (dense) dense[i] = c; else cells.set(i, c); }
    S[c] += x * a; S[c + 1] += y * a; S[c + 2] += z * a; S[c + 3] += a;
  };
  for (const f of faces) {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const ar = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    const k = Math.min(Math.ceil(Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz)) / (s * 0.8)), 60);
    for (let i = 0; i < k; i++) for (let j = 0; j < k - i; j++) for (let q = 0; q < (j < k - i - 1 ? 2 : 1); q++) {
      const p = (i + (q ? 2 : 1) / 3) / k, t = (j + (q ? 2 : 1) / 3) / k;
      add(P[a] + p * ux + t * vx, P[a + 1] + p * uy + t * vy, P[a + 2] + p * uz + t * vz, ar / (k * k));
    }
  }
  return (x, y, z, nx, ny, nz) => {
    const c = [Math.floor((x - lo[0]) / s), Math.floor((y - lo[1]) / s), Math.floor((z - lo[2]) / s)];
    let sx = 0, sy = 0, sz = 0, w = 0;
    for (let k = Math.max(c[2] - 3, 0); k <= Math.min(c[2] + 3, n[2] - 1); k++) for (let j = Math.max(c[1] - 3, 0); j <= Math.min(c[1] + 3, n[1] - 1); j++) for (let i = Math.max(c[0] - 3, 0); i <= Math.min(c[0] + 3, n[0] - 1); i++) {
      const q = get(i + n[0] * (j + n[1] * k)); if (q < 0) continue;
      const a = S[q + 3], dx = S[q] / a - x, dy = S[q + 1] / a - y, dz = S[q + 2] / a - z, d = 1 - (dx * dx + dy * dy + dz * dz) / (r * r);
      if (d <= 0) continue;
      sx += dx * a * d; sy += dy * a * d; sz += dz * a * d; w += a * d;
    }
    return w ? (sx * nx + sy * ny + sz * nz) / w / r : 0;
  };
}

/** Minimum cut (Dinic). eA/eB = nodes of each edge, cap = its cost both ways, term: 1 source, -1 sink. Returns 1 for nodes on the source side. */
function minCut(n, eA, eB, cap, term) {
  const m = eA.length, start = new Uint32Array(n + 1), arc = new Uint32Array(2 * m), res = new Float64Array(2 * m); // arc a: edge a>>1, odd = B->A
  for (let e = 0; e < m; e++) { start[eA[e] + 1]++; start[eB[e] + 1]++; res[2 * e] = res[2 * e + 1] = cap[e]; }
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const at = start.slice();
  for (let e = 0; e < m; e++) { arc[at[eA[e]]++] = 2 * e; arc[at[eB[e]]++] = 2 * e + 1; }
  const to = (a) => (a & 1 ? eA[a >> 1] : eB[a >> 1]);
  const lev = new Int32Array(n), cur = new Uint32Array(n), Q = new Uint32Array(n), path = [], EPS = 1e-9;
  const bfs = () => {
    lev.fill(-1); let q = 0, t = 0, hit = false;
    for (let i = 0; i < n; i++) if (term[i] === 1) { lev[i] = 0; Q[t++] = i; }
    while (q < t) { const x = Q[q++]; if (term[x] === -1) { hit = true; continue; } for (let i = start[x]; i < start[x + 1]; i++) { const y = to(arc[i]); if (lev[y] < 0 && res[arc[i]] > EPS) { lev[y] = lev[x] + 1; Q[t++] = y; } } }
    return hit;
  };
  while (bfs()) {
    for (let i = 0; i < n; i++) cur[i] = start[i];
    for (let s = 0; s < n; s++) {
      if (term[s] !== 1) continue;
      path.length = 0; let x = s;
      for (;;) {
        if (term[x] === -1) {
          let f = Infinity, k = 0;
          for (const a of path) if (res[a] < f) f = res[a];
          for (let i = path.length - 1; i >= 0; i--) { const a = path[i]; res[a] -= f; res[a ^ 1] += f; if (res[a] <= EPS) k = i; }
          x = to(path[k] ^ 1); path.length = k; continue; // back to the first full edge
        }
        let go = -1;
        for (; cur[x] < start[x + 1]; cur[x]++) { const a = arc[cur[x]], y = to(a); if (res[a] > EPS && lev[y] === lev[x] + 1) { go = a; break; } }
        if (go >= 0) { path.push(go); x = to(go); continue; }
        if (!path.length) break;
        x = to(path.pop() ^ 1); cur[x]++;
      }
    }
  }
  return lev.map((l) => (l >= 0 ? 1 : 0));
}

/** All closed runs of the edges between "above" and "below" faces, walking with the above faces on the left. */
function chains({ T }, edges) {
  const set = new Set(edges), out = [];
  for (const h0 of edges) {
    if (!set.has(h0)) continue;
    const run = []; let h = h0;
    while (set.has(h)) {
      set.delete(h); run.push(h);
      let g = next(h), guard = 0;
      while (!edges.has(g) && guard++ < 10000) g = next(T[g]);
      h = g;
    }
    if (run.length > 2) out.push(run);
  }
  return out;
}

/**
 * The hidden line for the piece of `mesh` around (u, v). o: reach = how far to look (0 = automatic).
 * Gives { ok, mesh (maybe refined), edges, main, along (0–1: how much of it lies in a fold), up (the part above the line is the one with the skin) }.
 */
function findLine(mesh, u, v, o, hold) {
  if (o.reach > 0) return lineWithin(mesh, u, v, o.reach, hold);
  const out = outlineAt(mesh, u, v); if (!out) return err('The key is not inside a solid piece here.');
  const req = Math.sqrt(Math.abs(out.area) / Math.PI), a = lineWithin(mesh, u, v, Math.max(req * 1.3, 1.5), hold);
  if (a.ok && a.along > 0.7) return a;
  const b = lineWithin(mesh, u, v, Math.max(req * 2.2, 3), hold); // look further
  return b.ok && (!a.ok || b.along > a.along + 0.15) ? b : a.ok ? a : b;
}
function lineWithin(mesh, u, v, reach, hold) {
  let out = outlineAt(mesh, u, v);
  if (!out) return err('The key is not inside a solid piece here.');
  const req = Math.sqrt(Math.abs(out.area) / Math.PI), R = reach, fine = Math.max(req * 0.07, 0.05);
  let sp = spread(mesh, out.faces, R);
  for (let i = 0; i < 16 && sp.order.length < 120000; i++) {
    const m = refine(mesh, sp.order, fine, hold); if (!m) break;
    mesh = m; out = outlineAt(mesh, u, v); sp = spread(mesh, out.faces, R);
  }
  const { P, I, T } = mesh, { order, D, side } = sp, n = order.length, id = new Map(order.map((f, i) => [f, i]));
  // the far end on each side; a limb that ends within reach uses its tip
  const term = new Int8Array(n);
  for (const s of [1, -1]) {
    const mine = order.filter((f) => side.get(f) === s); if (!mine.length) return err('The plane only touches the model here. Move it a little.');
    const far = D.get(mine[mine.length - 1]), lim = Math.min(R, far * 0.85);
    for (const f of mine) if (D.get(f) >= lim) term[id.get(f)] = s;
  }
  const N = new Float64Array(n * 3);
  order.forEach((f, i) => {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1;
    N[i * 3] = x / l; N[i * 3 + 1] = y / l; N[i * 3 + 2] = z / l;
  });
  const meters = [[0.025, 1], [0.05, 1], [0.12, 1], [0.28, 0.6]].map(([k, w]) => { const f = foldMeter(mesh, order, Math.max(req * k, 0.12)); return (...a) => f(...a) * w; }); // sharp folds first, soft ones (a jaw) count for less
  const VN = new Map(), deep = new Map(); // how deep in a fold every corner lies; an edge counts when both its ends do
  order.forEach((f, i) => { for (let k = 0; k < 3; k++) { const v = I[f * 3 + k]; let m = VN.get(v); if (!m) VN.set(v, m = [0, 0, 0]); for (let c = 0; c < 3; c++) m[c] += N[i * 3 + c]; } });
  for (const [v, m] of VN) { const l = Math.hypot(...m) || 1, x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2]; let c = -1; for (const f of meters) c = Math.max(c, f(x, y, z, m[0] / l, m[1] / l, m[2] / l)); deep.set(v, c); }
  const eA = [], eB = [], cap = [], half = [], fold = [];
  for (let i = 0; i < n; i++) for (let h = order[i] * 3; h < order[i] * 3 + 3; h++) {
    if (T[h] < h) continue;
    const g = (T[h] - (T[h] % 3)) / 3, j = id.get(g); if (j === undefined) continue;
    const a = I[h] * 3, b = I[next(h)] * 3, c = Math.min(deep.get(I[h]), deep.get(I[next(h)]));
    const d = Math.min(D.get(order[i]) / R, 1), len = Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
    eA.push(i); eB.push(j); half.push(h); fold.push(c);
    cap.push(len * (0.008 + 1 / (1 + (Math.max(c, 0) / 0.035) ** 3)) * (1 + 0.6 * d * d) + 1e-7);
  }
  const lab = minCut(n, eA, eB, cap, term);
  { // specks on the wrong side of the line join what is around them
    const grp = new Int32Array(n).fill(-1), size = [], st = [];
    for (let s = 0; s < n; s++) {
      if (grp[s] >= 0) continue;
      grp[s] = size.length; st.push(s); let a = 0;
      while (st.length) { const i = st.pop(); a++; for (let h = order[i] * 3; h < order[i] * 3 + 3; h++) { const j = id.get((T[h] - (T[h] % 3)) / 3); if (j !== undefined && grp[j] < 0 && lab[j] === lab[i]) { grp[j] = grp[i]; st.push(j); } } }
      size.push(a);
    }
    const big = [0, 0]; for (let i = 0; i < n; i++) big[lab[i]] = Math.max(big[lab[i]], size[grp[i]]);
    const was = lab.slice(); for (let i = 0; i < n; i++) if (size[grp[i]] < big[was[i]] * 0.03) lab[i] = 1 - was[i];
  }
  const edges = new Set(), depth = new Map();
  half.forEach((h, k) => { if (lab[eA[k]] === lab[eB[k]]) return; const e = lab[eA[k]] ? h : T[h]; edges.add(e); depth.set(e, fold[k]); });
  if (edges.size < 3) return err('No edge found here to hide the cut behind.');
  const len = (h) => { const a = I[h] * 3, b = I[next(h)] * 3; return Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]); };
  const runs = chains(mesh, edges).map((r) => ({ r, l: r.reduce((s, h) => s + len(h), 0) })).sort((a, b) => b.l - a.l);
  const main = runs[0].r;
  // usually the longest line is enough; the others are only needed when something else (a braid, a strap) also crosses here
  const need = [], stop = new Set(), parted = () => {
    const seen = new Uint8Array(n), st = []; for (let i = 0; i < n; i++) if (term[i] === 1) { seen[i] = 1; st.push(i); }
    while (st.length) { const i = st.pop(); if (term[i] === -1) return false; for (let h = order[i] * 3; h < order[i] * 3 + 3; h++) { const j = stop.has(h) ? undefined : id.get((T[h] - (T[h] % 3)) / 3); if (j !== undefined && !seen[j]) { seen[j] = 1; st.push(j); } } }
    return true;
  };
  for (const x of runs) { need.push(x.r); for (const h of x.r) { stop.add(h); stop.add(T[h]); } if (parted()) break; }
  const along = main.reduce((s, h) => s + (depth.get(h) > 0.03 ? len(h) : 0), 0) / runs[0].l;
  if (along < 0.35) return err(`No edge to hide behind within ${R.toFixed(1)} mm of the plane. Move the plane closer to a sleeve, belt, glove, boot or chin, or look further.`);
  // the clothed side is the one with a ledge at the fold: facing up when it is below the line, down when above
  const near = spread(mesh, main.flatMap((h) => [(h - (h % 3)) / 3, (T[h] - (T[h] % 3)) / 3]), req * 0.1);
  let ledge = 0;
  for (const f of near.order) {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    ledge += ((P[b] - P[a]) * (P[c + 1] - P[a + 1]) - (P[b + 1] - P[a + 1]) * (P[c] - P[a])) / 2;
  }

  return { ok: true, mesh, runs: need, along, up: ledge < 0, req };
}

/**
 * A cap over a closed line, stretched like a soap film (the harmonic surface through the line, so it doesn't fold where the line is
 * steep or crooked). Adds its vertices to V; returns triangles facing the “above” part's outside.
 */
function capFor({ P, I }, run, V, base) {
  let ring = run.map((h) => I[h]);
  const n = ring.length, pts = ring.map((v) => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]]), out = [];
  const mid = [0, 1, 2].map((k) => pts.reduce((s, p) => s + p[k], 0) / n), add = (p) => { V.push(p[0], p[1], p[2]); return base + V.length / 3 - 1; };
  const at = [0]; for (let i = 0; i < n; i++) { const q = pts[(i + 1) % n]; at.push(at[i] + Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1], q[2] - pts[i][2])); }
  const w = pts.map((_, i) => (at[i + 1] - at[i] + (i ? at[i] - at[i - 1] : at[n] - at[n - 1])) / 2 / at[n] * 2), ang = pts.map((_, i) => (at[i] / at[n]) * 2 * Math.PI);
  const waves = []; // the line as a sum of waves: each fades towards the middle, the short ones first
  for (let k = 1; k <= Math.min(n >> 1, 90); k++) {
    const c = [0, 0, 0], d = [0, 0, 0];
    for (let i = 0; i < n; i++) { const a = w[i] * Math.cos(k * ang[i]), b = w[i] * Math.sin(k * ang[i]); for (let q = 0; q < 3; q++) { c[q] += (pts[i][q] - mid[q]) * a; d[q] += (pts[i][q] - mid[q]) * b; } }
    waves.push([c, d]);
  }
  const base0 = [0, 1, 2].map((q) => mid[q] + pts.reduce((s, p, i) => s + (p[q] - mid[q]) * w[i] / 2, 0));
  for (const r of [0.96, 0.9, 0.8, 0.66, 0.48, 0.26]) {
    const q = pts.map((_, i) => {
      const p = base0.slice(); let f = 1;
      for (let k = 1; k <= waves.length; k++) { f *= r; if (f < 1e-6) break; const [c, d] = waves[k - 1], a = f * Math.cos(k * ang[i]), b = f * Math.sin(k * ang[i]); p[0] += c[0] * a + d[0] * b; p[1] += c[1] * a + d[1] * b; p[2] += c[2] * a + d[2] * b; }
      return add(p);
    });
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; out.push(ring[j], ring[i], q[i], ring[j], q[i], q[j]); }
    ring = q;
  }
  const c = add(base0);
  for (let i = 0; i < n; i++) out.push(ring[(i + 1) % n], ring[i], c);
  return out;
}

/** The surface cut along every line, each piece closed: { P, pieces: index lists, of: line -> [above, below] piece numbers }. */
function cutSurface(mesh, lines, loose = false) {
  const { P, I, T } = mesh, nf = I.length / 3, stop = new Uint8Array(I.length);
  for (const l of lines) for (const r of l) for (const h of r) stop[h] = stop[T[h]] = 1;
  const { comp, n: nc } = flood(mesh, stop);
  const at = (h) => comp[(h - (h % 3)) / 3], V = [], base = P.length / 3, caps = [], of = [];
  for (const l of lines) {
    const pair = [at(l[0][0]), at(T[l[0][0]])];
    if (pair[0] === pair[1] && loose) { of.push(null); continue; }
    if (pair[0] === pair[1] || l.some((r) => at(r[0]) !== pair[0] || at(T[r[0]]) !== pair[1])) return null;
    of.push(pair);
    for (const r of l) caps.push({ tris: capFor(mesh, r, V, base), pair });
  }
  const count = new Uint32Array(nc);
  for (let f = 0; f < nf; f++) count[comp[f]] += 3;
  for (const c of caps) for (const p of c.pair) count[p] += c.tris.length;
  const pieces = Array.from(count, (n) => new Uint32Array(n)), o = new Uint32Array(nc);
  for (let f = 0; f < nf; f++) { const c = comp[f]; for (let k = 0; k < 3; k++) pieces[c][o[c]++] = I[f * 3 + k]; }
  for (const { tris, pair: [a, b] } of caps) for (let i = 0; i < tris.length; i += 3) {
    pieces[a].set([tris[i], tris[i + 1], tris[i + 2]], o[a]); o[a] += 3;
    pieces[b].set([tris[i], tris[i + 2], tris[i + 1]], o[b]); o[b] += 3;
  }
  const Q = new Float64Array(P.length + V.length); Q.set(P); Q.set(V, P.length);
  return { P: Q, pieces, of };
}

/**
 * The core that moves from the clothed part (below) to the other part (above): a stack of outlines, never wider lower down, so it slides
 * out. It keeps `wall` mm to the outside of the clothed part. Returns { floor, slabs: [{z0, z1, cs}], cs } or { reason }.
 */
function corePlan(wasm, cut, pair, run, mesh, o, own) {
  const keep = (x) => { own.push(x); return x; }, { CrossSection } = wasm;
  const pts = run.map((h) => { const v = mesh.I[h] * 3; return [mesh.P[v], mesh.P[v + 1], mesh.P[v + 2]]; });
  let zlo = Infinity, zhi = -Infinity; for (const p of pts) { zlo = Math.min(zlo, p[2]); zhi = Math.max(zhi, p[2]); }
  const flat = pts.map((p) => [p[0], p[1]]); if (area2(flat) < 0) flat.reverse();
  const eps = Math.max(o.req * 0.002, 0.004);
  const line = keep(keep(new CrossSection([flat], 'Positive')).simplify(eps));
  const L = keep(keep(line.offset(-Math.max(o.req * 0.01, 0.03), 'Round', 2, 24)).simplify(eps)); // just inside the line: the visible edge itself touches with no gap
  const full = L.area(); if (!(full > 0)) return { reason: 'The edge found here is too crooked to slide the parts together. Tilt the plane so it follows the edge.' };
  const deep = o.depth > 0 ? o.depth : Math.min(Math.max(o.req * 0.45, 1), 8), bottom = zlo - deep, P32 = Float32Array.from((cut || mesh).P);
  const b = L.bounds(), pad = o.wall + 1;
  const pick = (ids) => { // only the triangles that matter for the slices
    const r = []; for (let i = 0; i < ids.length; i += 3) { const z = [0, 1, 2].map((k) => P32[ids[i + k] * 3 + 2]); if (Math.max(...z) >= bottom && Math.min(...z) <= zhi) r.push(ids[i], ids[i + 1], ids[i + 2]); } return Uint32Array.from(r); };
  const lower = pair ? pick(cut.pieces[pair[1]]) : pick(mesh.I), upper = pair ? pick(cut.pieces[pair[0]]) : null; // still joined elsewhere: judge by the whole
  const slice = (ids, z) => {
    const s = sectionIslands(P32, ids, 'z', z); if (!s) return null;
    const loops = s.islands.filter((i) => i.box[0] < b.max[0] + pad && i.box[2] > b.min[0] - pad && i.box[1] < b.max[1] + pad && i.box[3] > b.min[1] - pad).flatMap((i) => [i.outer, ...i.holes]);
    return loops.length ? keep(keep(new CrossSection(loops, 'EvenOdd')).simplify(eps)) : null;
  };
  const room = (z) => { // where the core may be at this height
    const lo = slice(lower, z), hi = z > zlo - 1e-6 ? (upper ? slice(upper, z) : L) : null;
    const inner = hi ? keep(keep(hi.intersect(L)).offset(o.wall + eps, 'Round', 2, 16)) : null;
    const s = lo && inner ? keep(lo.add(inner)) : lo || inner;
    return s ? keep(s.offset(-o.wall, 'Round', 2, 16)) : null;
  };
  const n = Math.min(Math.max(Math.ceil((zhi - bottom) / Math.max(deep / 8, 0.2)), 8), 24), h = (zhi - bottom) / n;
  const slabs = [{ z0: zhi, z1: zhi + Math.max(o.req * 0.2, 0.5), cs: L }];
  let cs = L, floor = zlo, best = null;
  let r0 = room(zhi - h * 0.02);
  for (let i = 1; i <= n; i++) {
    const z = zhi - h * i, r1 = room(z + h * 0.01);
    if (!r1 || !r0) break;
    let c = keep(keep(cs.intersect(r0)).intersect(r1)); r0 = r1;
    if (cs.area() - c.area() < full * 0.002) c = cs; // nothing worth a step
    else c = keep(c.simplify(eps));
    const bits = keep(c).decompose(); bits.forEach(keep); // one solid core, no crumbs
    if (bits.length > 1) c = bits.reduce((x, y) => (y.area() > x.area() ? y : x));
    if (c.area() < full * 0.25) break;
    cs = c; floor = z; best = c;
    const last = slabs[slabs.length - 1];
    if (last.cs === c) last.z0 = z; else slabs.push({ z0: z, z1: z + h, cs: c });
  }
  if (!best || zlo - floor < Math.min(deep * 0.3, 0.6)) return { reason: `There is no room behind that edge for a pocket with ${o.wall} mm walls. Make the wall thinner, or let the other part slide in.` };
  return { floor, slabs, cs: best, sunk: zlo - floor, short: zlo - floor < deep * 0.9 };
}

// turned over (x, -y, -z): then the clothed part is always the lower one
const FLIP = [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];
const flipMesh = (m) => ({ P: turned(m.P), I: m.I, T: m.T });

const hideOf = (k) => ({ reach: k.hide.reach || 0, depth: k.hide.depth || 0, wall: Math.max(k.hide.wall || 0.8, 0.1), side: k.hide.side || 'auto' });

/** Every line of one plane, found one after the other on the same (refined) mesh. list: [{u, v, o}] */
async function findAll(m, list, say = async () => {}) {
  const res = [], pairs = [];
  for (const [i, { u, v, o }] of list.entries()) {
    await say(list.length > 1 ? `Finding the hidden edge ${i + 1} of ${list.length}…` : 'Finding the hidden edge…');
    const s = findLine(m, u, v, o, pairs.flat());
    if (s.ok) { m = s.mesh; s.pairs = s.runs.map((r) => r.map((h) => [m.I[h], m.I[next(h)]])); pairs.push(...s.pairs); }
    res.push(s);
  }
  const half = new Map(), nv = m.P.length / 3, want = new Set(pairs.flat().map(([a, b]) => a * nv + b));
  for (let h = 0; h < m.I.length; h++) { const q = m.I[h] * nv + m.I[next(h)]; if (want.has(q)) half.set(q, h); }
  for (const s of res) if (s.ok) s.runs = s.pairs.map((r) => r.map(([a, b]) => half.get(a * nv + b)));
  return { m, res };
}
const turned = (P) => P.map((x, i) => (i % 3 ? -x : x));

/**
 * What the hidden cuts of one plane would look like, for the preview and for placing keys. list: [{u, v, hide}], one per piece of the cut.
 * Each answer: the line, the pocket's floor and outline and the clothed side, or { ok: false, reason }.
 */
export async function planSeams(mesh, M, list) {
  const wasm = await getManifold(), own = [];
  try {
    const { m, res } = await findAll(toFrame(mesh, M), list.map((x) => ({ ...x, o: hideOf(x) }))), good = res.filter((s) => s.ok);
    const cut = good.length ? cutSurface(m, good.map((s) => s.runs), true) || { of: [] } : null;
    return res.map((s, i) => {
      if (!s.ok) return s;
      const o = hideOf(list[i]), up = o.side === 'auto' ? s.up : o.side === 'upper', pair = cut.of[good.indexOf(s)] || null;
      const c = pair && { ...cut, P: up ? turned(cut.P) : cut.P };
      const plan = corePlan(wasm, c, pair && (up ? [pair[1], pair[0]] : pair), s.runs[0], up ? flipMesh(m) : m, { ...o, req: s.req }, own);
      if (plan.reason) return err(plan.reason);
      const polys = plan.cs.toPolygons().map((p) => p.map(([x, y]) => [x, up ? -y : y])).sort((a, b) => Math.abs(area2(b)) - Math.abs(area2(a)));
      const outer = polys[0], box = outer.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
      return {
        ok: true, along: s.along, skin: up ? 'upper' : 'lower', floor: up ? -plan.floor : plan.floor, sunk: plan.sunk, short: plan.short, joined: !pair,
        isl: { outer, holes: polys.slice(1).filter((p) => Math.abs(area2(p)) > 0.01), area: Math.abs(area2(outer)), box },
        line: s.runs.map((r) => r.map((h) => { const a = m.I[h] * 3; return [m.P[a], m.P[a + 1], m.P[a + 2]]; })),
      };
    });
  } finally { for (const x of new Set(own)) { try { x.delete(); } catch {} } }
}

/**
 * Cut one part along the hidden line of every key in `keys` (each has u, v, hide, its own shape, and `from` = a point of its piece on the plane; one line per piece of the cut).
 * @returns {{pieces: {soup: Float32Array, side: 'lower'|'upper'}[], stuck: boolean}} in the plane's frame
 */
export async function hideCut(mesh, M, o, keys, say = async () => {}) {
  const wasm = await getManifold(), own = new Set(), keep = (x) => { own.add(x); return x; };
  const solid = (P, ids) => {
    const m = keep(new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: P, triVerts: ids })));
    if (m.status() !== 'NoError') throw new Error('The model’s surface is damaged near that edge. Press “Repair model” first, or cut without hiding.');
    return m;
  };
  try {
    const groups = [];
    for (const k of keys) { const g = groups.find((x) => x.isl === k.isl); if (g) g.keys.push(k); else groups.push({ isl: k.isl, keys: [k], o: hideOf(k) }); }
    const { m, res } = await findAll(toFrame(mesh, M), groups.map((g) => ({ u: g.keys[0].from[0], v: g.keys[0].from[1], o: g.o })), say);
    groups.forEach((g, i) => { g.s = res[i]; if (!g.s.ok) throw new Error(g.s.reason); g.runs = g.s.runs; });
    await say('Cutting along the hidden edge…');
    const cut = cutSurface(m, groups.map((g) => g.runs));
    if (!cut) throw new Error(JOINED);
    const P32 = Float32Array.from(cut.P), whole = solid(Float32Array.from(m.P), m.I), parts = cut.pieces.map((ids) => solid(P32, ids));
    let stuck = false;
    for (const [a, b] of cut.of) { // where the line is steep the cap can stick out through the surface: trim both sides to the model
      if (Math.abs(keep(parts[a].intersect(parts[b])).volume()) < 1e-4) continue;
      for (const i of [a, b]) parts[i] = keep(parts[i].intersect(whole));
    }
    const sides = new Array(parts.length).fill(0);
    for (const [i, g] of groups.entries()) {
      const [a, b] = cut.of[i], skinUp = g.o.side === 'auto' ? g.s.up : g.o.side === 'upper', turn = (x) => (skinUp ? keep(x.transform(FLIP)) : x);
      if (sides[a] < 0 || sides[b] > 0) sides[a] = sides[b] = NaN; else { sides[a] = 1; sides[b] = -1; }
      const v = skinUp ? { m: flipMesh(m), c: { ...cut, P: turned(cut.P) }, pair: [b, a] } : { m, c: cut, pair: [a, b] };
      const plan = corePlan(wasm, v.c, v.pair, g.runs[0], v.m, { ...g.o, req: g.s.req }, { push: keep });
      if (plan.reason) throw new Error(plan.reason);
      const c = o.clearance || 0, gap = Math.min(c / 2, 0.3), stack = (shrink, low) => keep(wasm.Manifold.union(plan.slabs.map((s, j) => {
        const cs = shrink > 0 ? keep(s.cs.offset(-shrink, 'Round', 2, 24)) : s.cs, z0 = j === plan.slabs.length - 1 ? low : s.z0 - 0.01; // tiny overlap so the stack is one solid
        return keep(keep(cs.extrude(Math.max(s.z1 - z0, 0.01))).translate([0, 0, z0]));
      })));
      // 0.01 mm of overlap must not make a lower, narrower outline wider: stacks only grow into the slab below, which `room` already left clear
      const pocket = turn(stack(0, plan.floor)), core = keep(turn(stack(c / 2, plan.floor + gap)).intersect(whole));
      const [ins, skin] = skinUp ? [b, a] : [a, b];
      parts[ins] = keep(parts[ins].add(core)); parts[skin] = keep(parts[skin].subtract(pocket));
      g.at = skinUp ? -plan.floor : plan.floor;
      // slide test: does anything of the two parts collide on the way out?
      const tol = Math.max(core.volume() * 0.02, 0.01), dir = skinUp ? -1 : 1, hit = (d) => { const x = keep(keep(parts[ins].translate([0, 0, dir * d])).intersect(parts[skin])); return x.volume(); };
      if ([0.25, 0.6, 1].some((t) => hit(plan.sunk * t) > tol)) stuck = true;
      await say('Adding the keys…');
      for (const k of g.keys) {
        const ks = keySolid(o, { ...k, fit: { ...k.fit, pos: g.at } }), mk = (x) => (x && x.length >= 9 ? keep(soupToManifold(wasm, x)) : null);
        const small = mk(ks.small), big = mk(ks.big), lo = mk(ks.holeLo), hi = mk(ks.holeHi), [on, into] = ks.dir > 0 ? [b, a] : [a, b];
        if (big) parts[into] = keep(parts[into].subtract(big));
        if (small) parts[on] = keep(parts[on].add(keep(small.intersect(whole))));
        if (lo) parts[b] = keep(parts[b].subtract(lo));
        if (hi) parts[a] = keep(parts[a].subtract(hi));
      }
    }
    // everything above the lines is one part and everything below another; loose pieces stay with the side they are on
    const lower = [], upper = [], solo = [];
    parts.forEach((p, i) => {
      if (Number.isNaN(sides[i])) solo.push(p);
      else if (sides[i] === 0) { const b = p.boundingBox(); (b.min[2] + b.max[2] > 0 ? upper : lower).push(p); }
      else (sides[i] > 0 ? upper : lower).push(p);
    });
    const pieces = [];
    for (const [list, side] of [[lower, 'lower'], [upper, 'upper'], ...solo.map((p) => [[p], 'upper'])]) if (list.length) {
      const soup = tidy(wasm, list, keep);
      if (soup.length) pieces.push({ soup, side });
    }
    if (pieces.length < 2) throw new Error('Nothing is left on one side of the cut.');
    return { pieces, stuck };
  } finally { for (const x of own) { try { x.delete(); } catch {} } }
}

/** One soup from these solids, without the dust a cut along a surface can leave. */
function tidy(wasm, list, keep) {
  const all = list.flatMap((m) => m.decompose()).map(keep), big = Math.max(...all.map((m) => m.volume()));
  const use = all.filter((m) => m.volume() > big * 1e-6), soups = use.map((m) => pullApartTouches(keep(m.simplify(1e-4)).getMesh()).soup); // the extra points added for the search go again
  const out = new Float32Array(soups.reduce((n, s) => n + s.length, 0)); let i = 0;
  for (const s of soups) { out.set(s, i); i += s.length; }
  return out;
}
