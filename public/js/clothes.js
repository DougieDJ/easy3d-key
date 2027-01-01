// Clip-on clothes: turns a garment into thin shells (front and rear, say) with small pegs, and makes room for them on the body.
// The outside of the garment is not changed. The shell gets its thickness inwards: where the garment lies closer to the skin
// than that, the body gives way under it. The inside follows the shape on a grid, which nobody sees once it is on.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { getManifold, soupToManifold, manifoldToSoup, soupBox, geometryFromSoup, analyze } from './geo.js';
import { pullApartTouches } from './thin.js';
import { insideGrid, surfaceOf, cutUp } from './hollow.js';

/**
 * The usual peg (mm): how wide it is, how far it sticks out of the shell, and its edge. Short with a rounded edge holds in resin and
 * still comes off easily (tried in print); a long tapered one grips too hard. gap = how much wider its hole is on each side (and deeper, at least this much),
 * over = the widest space between shell and body a peg may cross.
 */
export const PEG = { width: 2.8, length: 0.5, edge: 'round', gap: 0.16, over: 4 };
/** How far a peg reaches into the body. */
export const pegGrip = (length, gap) => length - gap;

/** Outline of a peg from its foot to its tip, as [radius, height]: 'round' = flat with a rounded edge, 'dome' = round all over, 'taper' = straight sides leaning in, sharp edge. */
export function pegOutline(r, len, edge) {
  if (edge === 'taper') return [[r, 0], [Math.max(0.4 * r, r - 0.275 * len), len]];
  const rx = edge === 'dome' ? r : Math.min(0.5 * r, 0.4 * len), ry = Math.min(edge === 'dome' ? r : rx, len), pts = [[r, 0]];
  for (let i = len - ry > 1e-6 ? 0 : 1; i <= 10; i++) { const a = (i / 10) * Math.PI / 2; pts.push([i === 10 ? r - rx : r - rx + rx * Math.cos(a), len - ry + ry * Math.sin(a)]); }
  return pts;
}
const MAX_NODES = 5e6;
const NONE = 1e9;

/** Distance (in grid steps) from every grid point to the nearest marked one. */
function distanceTo(mark, [nx, ny, nz]) {
  const f = new Float32Array(mark.length);
  for (let i = 0; i < f.length; i++) f[i] = mark[i] ? 0 : NONE;
  const L = Math.max(nx, ny, nz), g = new Float64Array(L), v = new Int32Array(L), z = new Float64Array(L + 1);
  const line = (at, step, n) => {
    let k = -1;
    for (let q = 0; q < n; q++) {
      g[q] = f[at + q * step];
      if (g[q] >= NONE) continue;
      let s = -Infinity;
      while (k >= 0) { const p = v[k]; s = (g[q] + q * q - g[p] - p * p) / (2 * (q - p)); if (s > z[k]) break; k--; }
      if (k < 0) s = -Infinity;
      v[++k] = q; z[k] = s; z[k + 1] = Infinity;
    }
    if (k < 0) return;
    for (let q = 0, j = 0; q < n; q++) { while (z[j + 1] < q) j++; f[at + q * step] = (q - v[j]) ** 2 + g[v[j]]; }
  };
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) line((k * ny + j) * nx, 1, nx);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) line(k * ny * nx + i, nx, ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) line(j * nx + i, nx * ny, nz);
  for (let i = 0; i < f.length; i++) f[i] = Math.sqrt(f[i]);
  return f;
}

/** Grid points in open air that can be reached from outside the grid (`free` = 1 where there is room). */
function flood(free, [nx, ny, nz]) {
  const seen = new Uint8Array(free.length), sz = nx * ny, todo = [];
  const go = (i) => { if (free[i] && !seen[i]) { seen[i] = 1; todo.push(i); } };
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) go(k * sz + j * nx + i);
  while (todo.length) {
    const v = todo.pop(), i = v % nx, j = Math.floor(v / nx) % ny, k = Math.floor(v / sz);
    if (i) go(v - 1); if (i < nx - 1) go(v + 1); if (j) go(v - nx); if (j < ny - 1) go(v + nx); if (k) go(v - sz); if (k < nz - 1) go(v + sz);
  }
  return seen;
}

const join = (l) => { const o = new Float32Array(l.reduce((n, a) => n + a.length, 0)); let i = 0; for (const a of l) { o.set(a, i); i += a.length; } return o; };
const treeOf = (soup) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(soup, 3)); return new MeshBVH(g, { indirect: true }); };
const normalOf = (s, q, out) => {
  const ux = s[q + 3] - s[q], uy = s[q + 4] - s[q + 1], uz = s[q + 5] - s[q + 2], vx = s[q + 6] - s[q], vy = s[q + 7] - s[q + 1], vz = s[q + 8] - s[q + 2];
  return out.set(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx).normalize();
};

const triArea = (s, q) => { const ux = s[q + 3] - s[q], uy = s[q + 4] - s[q + 1], uz = s[q + 5] - s[q + 2], vx = s[q + 6] - s[q], vy = s[q + 7] - s[q + 1], vz = s[q + 8] - s[q + 2]; return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2; };
/** Closes each loop of loose edges [from, to] with a fan to its middle. */
function capHoles(loose, pos, idx) {
  const go = new Map(loose.map(([a, b]) => [a, b]));
  while (go.size) {
    const loop = []; let at = go.keys().next().value;
    while (go.has(at)) { loop.push(at); const b = go.get(at); go.delete(at); at = b; }
    const m = pos.length / 3, c = [0, 0, 0];
    for (const i of loop) for (let k = 0; k < 3; k++) c[k] += pos[i * 3 + k] / loop.length;
    pos.push(...c);
    loop.forEach((a, i) => idx.push(a, i + 1 < loop.length ? loop[i + 1] : at, m));
  }
}

/**
 * Clothes from games and modelling programs are often open sheets with no thickness, in several overlapping panels. Each panel
 * gets a back, `t` further in (towards `body`), and an edge all round, so it becomes a solid with the same outside.
 */
function sheetSolids(wasm, soup, body, t, keep) {
  const g = geometryFromSoup(soup.slice()), P = g.attributes.position.array, I = g.index.array, nt = I.length / 3, nv = P.length / 3;
  const edges = new Map();
  for (let f = 0; f < nt; f++) for (let c = 0; c < 3; c++) { const a = I[f * 3 + c], b = I[f * 3 + (c + 1) % 3], k = a < b ? a * nv + b : b * nv + a; const l = edges.get(k); if (l) l.push(f * 3 + c); else edges.set(k, [f * 3 + c]); }
  // corners belong together only across an ordinary edge (two faces, same way round); anywhere else the sheet ends
  const link = Int32Array.from({ length: nt * 3 }, (_, i) => i), top = (i) => { while (link[i] !== i) i = link[i] = link[link[i]]; return i; };
  const face = Int32Array.from({ length: nt }, (_, i) => i), topF = (i) => { while (face[i] !== i) i = face[i] = face[face[i]]; return i; };
  const next = (e) => (e % 3 === 2 ? e - 2 : e + 1), rim = [];
  for (const l of edges.values()) {
    if (l.length === 2 && I[l[0]] === I[next(l[1])]) { link[top(l[0])] = top(next(l[1])); link[top(next(l[0]))] = top(l[1]); face[topF(l[0] / 3 | 0)] = topF(l[1] / 3 | 0); } else rim.push(...l);
  }
  const N = new Float32Array(nt * 9), v = new THREE.Vector3(), flat = new Float32Array(nt * 9);
  for (let i = 0; i < nt * 3; i++) for (let k = 0; k < 3; k++) flat[i * 3 + k] = P[I[i] * 3 + k];
  for (let f = 0; f < nt; f++) { normalOf(flat, f * 9, v); for (let c = 0; c < 3; c++) { const r = top(f * 3 + c) * 3; N[r] += v.x; N[r + 1] += v.y; N[r + 2] += v.z; } }
  const panels = new Map();
  for (let f = 0; f < nt; f++) { const r = topF(f); let l = panels.get(r); if (!l) panels.set(r, l = { faces: [], rim: [] }); l.faces.push(f); }
  for (const e of rim) panels.get(topF(e / 3 | 0)).rim.push(e);
  const tree = treeOf(body), self = treeOf(flat.slice()), ray = new THREE.Ray(), far = (o, d) => { ray.origin.copy(o); ray.direction.copy(d); return Math.min(tree.raycastFirst(ray, THREE.DoubleSide)?.distance ?? 30, 30); };
  const done = [];
  let lost = 0;
  for (const { faces, rim: ends } of panels.values()) {
    if (faces.length < 2) { lost++; continue; }
    const id = new Map(), pos = [], idx = [], of = (c) => { const r = top(c); let i = id.get(r); if (i === undefined) { i = id.size; id.set(r, i); pos.push(...flat.subarray(r * 3, r * 3 + 3)); } return i; };
    let inward = 0; // which way is the body?
    for (let q = 0, step = Math.max(1, Math.floor(faces.length / 200)); q < faces.length; q += step) {
      const s = faces[q] * 9; normalOf(flat, s, v);
      const o = new THREE.Vector3((flat[s] + flat[s + 3] + flat[s + 6]) / 3, (flat[s + 1] + flat[s + 4] + flat[s + 7]) / 3, (flat[s + 2] + flat[s + 5] + flat[s + 8]) / 3);
      inward += Math.sign(far(o, v) - far(o, v.clone().negate()));
    }
    for (const f of faces) idx.push(of(f * 3), of(f * 3 + 1), of(f * 3 + 2));
    let edge = 0, area = 0;
    for (const e of ends) { const a = e * 3, b = next(e) * 3; edge += Math.hypot(flat[a] - flat[b], flat[a + 1] - flat[b + 1], flat[a + 2] - flat[b + 2]); }
    for (const f of faces) { const q = f * 9; area += triArea(flat, q); }
    if (ends.length && edge * edge < area) capHoles(ends.map((e) => [of(next(e)), of(e)]), pos, idx); // piping and trim that is a solid but for a small hole
    else if (ends.length) {
      const n = id.size, dir = inward >= 0 ? -t : t, front = idx.slice();
      for (const r of id.keys()) { v.set(N[r * 3], N[r * 3 + 1], N[r * 3 + 2]); if (v.lengthSq() < 1e-12) v.set(0, 0, 1); v.normalize().multiplyScalar(Math.sign(dir));
        const p = new THREE.Vector3().fromArray(flat, r * 3), w = v.clone().negate();
        let d = t;
        if (far(p, v) > far(p, w)) { // a folded-over hem: its back must not come out through the front
          ray.origin.copy(p).addScaledVector(v, 0.01); ray.direction.copy(v);
          d = Math.min(t, Math.max(0.02, (self.raycastFirst(ray, THREE.DoubleSide)?.distance ?? 30) * 0.9));
        }
        pos.push(p.x + v.x * d, p.y + v.y * d, p.z + v.z * d);
      }
      for (let i = 0; i < front.length; i += 3) idx.push(front[i] + n, front[i + 2] + n, front[i + 1] + n);
      for (const e of ends) { const a = of(e), b = of(next(e)); idx.push(b, a, a + n, b, a + n, b + n); }
      if (dir > 0) for (let i = 0; i < idx.length; i += 3) { const x = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = x; }
    }
    try {
      const m = keep(new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: new Float32Array(pos), triVerts: new Uint32Array(idx) })));
      if (m.status() !== 'NoError' || !(m.volume() > 0)) throw 0;
      done.push(m);
    } catch { lost += faces.length; }
  }
  return { list: done, lost: lost / nt };
}

/**
 * @param {Float32Array} cloth  the garment: a closed solid, or open sheets
 * @param {Float32Array[]} bodies  everything it sits on
 * @param {{wall: number, gap: number, fill: boolean, split: {n: number[], pos: number, names?: string[]}|null, pegs: number, peg?: {width: number, length: number, edge: string, gap?: number}}} o
 *   wall = thickness, gap = room between shell and body, fill = the body is missing under the garment: use the garment's own inside,
 *   split = the plane (n · p = pos) that parts the shell; pegs = pegs per shell, peg = their size and edge (see PEG)
 * @returns {{pieces: {side: string, soup: Float32Array, pegs: number}[], bodies: (Float32Array|null)[], notes: string[]}} null = that body part is as it was
 */
export async function makeClothes(cloth, bodies, o, say = async () => {}) {
  const wasm = await getManifold(), own = new Set(), keep = (m) => { own.add(m); return m; };
  const T = o.wall, gap = o.gap, notes = [];
  const peg = { ...PEG, ...o.peg }, R = peg.width / 2, grip = pegGrip(peg.length, gap);
  if (o.pegs > 0 && grip < 0.05) throw new Error(`Pegs of ${peg.length} mm don’t reach the body across a ${gap} mm gap. Make them longer, or the gap smaller.`);
  try {
    await say('Joining the clothes and the body');
    const solid = (s, what) => { try { return keep(soupToManifold(wasm, s)); } catch { throw new Error(`${what} isn’t a closed solid. Press “Repair model” first.`); } };
    if (!bodies.length) throw new Error('There is no body under the clothes. Leave at least one part unticked.');
    const parts = bodies.map((s) => solid(s, 'The body'));
    let C;
    const sheet = !analyze(geometryFromSoup(cloth.slice())).watertight;
    if (!sheet) C = solid(cloth, 'The garment');
    else {
      const r = sheetSolids(wasm, cloth, join(bodies), T, keep);
      if (!r.list.length || r.lost > 0.2) throw new Error('This garment’s surface is too damaged to use. Press “Repair model” first.');
      if (r.lost > 0.01) notes.push(`${Math.round(r.lost * 100)}% of the garment’s surface was damaged and is left out.`);
      C = keep(wasm.Manifold.union(r.list));
    }
    C = keep(C.asOriginal());
    const id = C.originalID();
    const B = parts.length > 1 ? keep(wasm.Manifold.union(parts)) : parts[0], U = keep(B.add(C));

    // which bits of the joined surface are garment, which are skin
    const mesh = U.getMesh(), np = mesh.numProp, tagged = { cloth: [], skin: [] };
    for (let r = 0; r < mesh.runOriginalID.length; r++) {
      const list = mesh.runOriginalID[r] === id ? tagged.cloth : tagged.skin;
      for (let i = mesh.runIndex[r]; i < mesh.runIndex[r + 1]; i++) { const v = mesh.triVerts[i] * np; list.push(mesh.vertProperties[v], mesh.vertProperties[v + 1], mesh.vertProperties[v + 2]); }
    }
    if (!tagged.cloth.length) throw new Error('This garment is completely inside the body, so there is nothing to see of it.');

    // the grid
    const bb = soupBox(cloth), size = bb.getSize(new THREE.Vector3()), close = 0.8; // gaps under 2 × this count as “against the skin”
    const pad = T + gap + 2 * close + 1.5;
    const h = Math.max(T / 3, 0.12, Math.cbrt(((size.x + 2 * pad) * (size.y + 2 * pad) * (size.z + 2 * pad)) / MAX_NODES));
    if (h > T / 1.6) throw new Error(`A ${T} mm wall is too thin for a garment this big. Use at least ${(Math.ceil(h * 1.6 * 10) / 10).toFixed(1)} mm.`);
    const org = [bb.min.x - pad, bb.min.y - pad, bb.min.z - pad], n = [size.x, size.y, size.z].map((s) => Math.ceil((s + 2 * pad) / h) + 1);
    const [nx, ny, nz] = n, N = nx * ny * nz, sz = nx * ny;
    await say('Finding the outside of the clothes');
    const inside = insideGrid(manifoldToSoup(U), org, n, h);
    const off = distanceTo(inside, n), free = new Uint8Array(N), c = close / h; // (in grid steps)
    for (let i = 0; i < N; i++) free[i] = off[i] > c ? 1 : 0;
    const open = distanceTo(flood(free, n), n);
    const at = (x, y, z) => { const i = Math.round((x - org[0]) / h), j = Math.round((y - org[1]) / h), k = Math.round((z - org[2]) / h); return i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? -1 : k * sz + j * nx + i; };
    // the lining and other surfaces that can't be seen from outside don't count
    const V = new THREE.Vector3(), seen = (list) => {
      const s = cutUp(new Float32Array(list), 1.5), out = [];
      for (let q = 0; q < s.length; q += 9) {
        normalOf(s, q, V);
        const v = at((s[q] + s[q + 3] + s[q + 6]) / 3 + V.x * h, (s[q + 1] + s[q + 4] + s[q + 7]) / 3 + V.y * h, (s[q + 2] + s[q + 5] + s[q + 8]) / 3 + V.z * h);
        if (v < 0 || open[v] <= 1.8 * c + 1) for (let k = 0; k < 9; k++) out.push(s[q + k]);
      }
      return new Float32Array(out);
    };
    const clothOut = seen(tagged.cloth), skinOut = seen(tagged.skin);
    if (!clothOut.length) throw new Error('Nothing of this garment can be seen from outside.');

    // how deep every point lies under the garment, and whether the garment or bare skin is closer
    const Ct = treeOf(clothOut), St = skinOut.length ? treeOf(skinOut) : null, lim = T + gap + 2 * h, P = new THREE.Vector3(), hit = {};
    const shellV = new Float32Array(N).fill(-h), fillV = sheet ? null : new Float32Array(N).fill(-h), inC = sheet ? null : insideGrid(manifoldToSoup(C), org, n, h);
    let thinN = 0, allN = 0;
    for (let k = 0; k < nz; k++) {
      if (k % 12 === 0) await say(`Making the shell: ${Math.round((k / nz) * 100)}%`);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const v = k * sz + j * nx + i;
        if ((!inside[v] && off[v] * h > (fillV ? T : 0) + 3 * h) || open[v] * h > lim + 1.8 * close + 2 * h) continue; // out in the open, or too deep to matter
        P.set(org[0] + i * h, org[1] + j * h, org[2] + k * h);
        const a = Ct.closestPointToPoint(P, hit, 0, lim); if (!a) continue;
        const dc = a.distance, f = a.faceIndex * 9, side = fillV && !inside[v] ? normalOf(clothOut, f, V).dot(P) - V.x * a.point.x - V.y * a.point.y - V.z * a.point.z : 0;
        let near = lim; // how much closer the garment is than bare skin
        if (St) { const b = St.closestPointToPoint(P, hit, 0, dc + lim); if (b) near = b.distance - dc; }
        // open sheets already have their thickness: only what is hidden under the skin comes off
        shellV[v] = sheet ? Math.min(T + h - dc, near + T) : T - dc;
        if (!fillV) continue;
        // what is behind a garment that is thinner than the wall (air or body), kept clear of the hems so those stay as they were made
        fillV[v] = inside[v] || side < 0 ? Math.min(shellV[v], dc - 0.3 * h, near - h) : -dc - 0.3 * h;
        if (fillV[v] > 0) { allN++; if (!inC[v]) thinN++; }
      }
    }
    await say('Fitting the shell');
    const G = (d) => ({ d, o: org, n, h });
    let shell = keep(C.intersect(keep(surfaceOf(wasm, G(shellV), 0))));
    if (thinN > 50 && thinN > 0.02 * allN) shell = keep(shell.add(keep(surfaceOf(wasm, G(fillV), 0)))); // fill the narrow gap behind a garment that is thinner than the wall
    shell = clean(wasm, shell, keep, 0.005);
    if (!shell) throw new Error('No shell could be made of this garment.');

    // room on the body
    const room = around(wasm, manifoldToSoup(shell), gap, keep);
    let main = 0;
    if (o.fill) { let best = -1; parts.forEach((p, i) => { const v = keep(p.intersect(C)).volume() * 1e3 + p.volume(); if (v > best) { best = v; main = i; } }); }
    const cut = parts.map((p, i) => {
      let m = p;
      if (o.fill && i === main) { const others = parts.filter((_, j) => j !== i); m = keep(p.add(others.length ? keep(C.subtract(keep(wasm.Manifold.union(others)))) : C)); }
      const r = clean(wasm, keep(keep(m.subtract(shell)).subtract(room)), keep, 0.0005);
      return r || p;
    });

    // part it
    let halves = [{ side: '', m: shell }];
    const pull = o.split ? new THREE.Vector3(...o.split.n).normalize() : null;
    if (pull) {
      const pos = o.split.pos, a = pull.toArray(), b = a.map((x) => -x);
      halves = [{ side: o.split.names?.[0] || 'front', m: keep(shell.trimByPlane(a, pos + 0.05)) }, { side: o.split.names?.[1] || 'rear', m: keep(shell.trimByPlane(b, -pos + 0.05)) }];
      if (halves.some((x) => x.m.isEmpty())) throw new Error('The split plane misses this garment. Move it so it runs through the side seams.');
    }

    // pegs: at the sides, near the seam, pointing into the body, so a shell springs over the body and stays
    const pieces = [], holes = [], taken = [];
    for (const half of halves) {
      let m = clean(wasm, half.m, keep, 0.005), got = [];
      if (o.pegs > 0) {
        await say(`Placing the pegs${half.side ? ` (${half.side})` : ''}`);
        got = pegSpots(manifoldToSoup(m), manifoldToSoup(keep(wasm.Manifold.union(cut))), { T, gap, h, pull, pos: o.split?.pos ?? 0, count: o.pegs, taken, R, grip });
        const post = (s, r, len) => { // a foot inside the wall, straight across any space, then the peg itself
          const from = -0.5 * T, z = s.space - gap - from, M = new THREE.Matrix4().compose(s.p.clone().addScaledVector(s.n, from), new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), s.n), new THREE.Vector3(1, 1, 1));
          const line = [[0, 0], [r, 0], ...pegOutline(r, len, peg.edge).map(([x, y]) => [x, y + z])];
          if (line.at(-1)[0] > 1e-6) line.push([0, z + len]);
          return keep(keep(wasm.Manifold.revolve([line], 48)).transform(M.elements.slice()));
        };
        if (got.length) {
          m = keep(m.add(keep(wasm.Manifold.union(got.map((s) => post(s, R, peg.length))))));
          for (const s of got) { holes.push(post(s, R + peg.gap, peg.length + Math.max(peg.gap, PEG.gap))); taken.push(s.p); }
        }
        if (got.length < o.pegs) notes.push(`${half.side ? `The ${half.side}` : 'The shell'} has room for ${got.length || 'no'} peg${got.length === 1 ? '' : 's'}, not ${o.pegs}.${got.length ? '' : ' Make the pegs smaller, use a bigger model, or glue it.'}`);
      }
      m = clean(wasm, m, keep, 0.005); // (no closed-off pockets between the layers either)
      const loose = m.decompose().map(keep).length;
      if (loose > 1) notes.push(`${half.side ? `The ${half.side}` : 'The shell'} is in ${loose} loose pieces (straps or trim that don’t touch).`);
      if (pull) { // can it come off without bending?
        const d = pull.clone().multiplyScalar(half === halves[0] ? 2 : -2), v = keep(keep(half.m.translate(d.toArray())).intersect(keep(wasm.Manifold.union(cut)))).volume();
        if (v > half.m.volume() * 0.12) notes.push(`The ${half.side} wraps far round the body: it has to bend a lot to go on. Move or tilt the split plane, or use a softer filament.`);
      }
      pieces.push({ side: half.side, soup: out(wasm, m, keep), pegs: got.length });
    }
    const H = holes.length ? keep(wasm.Manifold.union(holes)) : null;
    const bodiesOut = cut.map((m, i) => {
      const r = H ? clean(wasm, keep(m.subtract(H)), keep, 0.0005) : m;
      return Math.abs(r.volume() - parts[i].volume()) < 1e-4 ? null : out(wasm, r, keep);
    });
    return { pieces, bodies: bodiesOut, notes };
  } finally { for (const m of own) { try { m.delete(); } catch { /* already gone */ } } }
}

function out(wasm, m, keep) {
  let best = null, bad = Infinity;
  for (const tol of [0.01, 0.006, 0.015, 0.003, 0.02, 0.001]) { // now and then two corners end up touching: another tolerance avoids it
    let soup = pullApartTouches(keep(m.simplify(tol)).getMesh()).soup, specks = 0;
    try { // simplifying can pinch off specks
      const whole = keep(soupToManifold(wasm, soup)), tidy = clean(wasm, whole, keep, 0.0005);
      if (tidy !== whole) {
        soup = manifoldToSoup(tidy);
        const again = keep(soupToManifold(wasm, soup)); if (clean(wasm, again, keep, 0.0005) !== again) specks = 1; // rounding pinched off another
      }
    } catch { /* keep it as it is */ }
    const a = analyze(geometryFromSoup(soup.slice())), n = a.open + a.nonManifold + a.flipped + specks;
    if (n < bad) { best = soup; bad = n; }
    if (!n) break;
  }
  return best;
}

/** Everything within `gap` of a solid, the solid included. On a grid of its own, as fine as it can be. */
function around(wasm, soup, gap, keep) {
  const b = soupBox(soup), s = b.getSize(new THREE.Vector3()), pad = gap + 0.8, h = Math.max(0.12, Math.cbrt((s.x + 2 * pad) * (s.y + 2 * pad) * (s.z + 2 * pad) / MAX_NODES));
  const o = [b.min.x - pad, b.min.y - pad, b.min.z - pad], n = [s.x, s.y, s.z].map((x) => Math.ceil((x + 2 * pad) / h) + 1), [nx, ny, nz] = n;
  const inn = insideGrid(soup, o, n, h), off = distanceTo(inn, n), tree = treeOf(soup), d = new Float32Array(inn.length).fill(-h), P = new THREE.Vector3(), hit = {};
  for (let v = 0; v < d.length; v++) {
    if (off[v] * h > gap + 3 * h) continue;
    P.set(o[0] + (v % nx) * h, o[1] + (Math.floor(v / nx) % ny) * h, o[2] + Math.floor(v / (nx * ny)) * h);
    const a = tree.closestPointToPoint(P, hit, 0, gap + 4 * h)?.distance ?? 4 * h;
    d[v] = inn[v] ? gap + a : gap - a;
  }
  return keep(surfaceOf(wasm, { d, o, n, h }, 0));
}

/** Without the crumbs a cut can leave: pieces under `share` of the biggest one. */
function clean(wasm, m, keep, share) {
  const all = m.decompose().map(keep); if (!all.length) return null;
  const big = Math.max(...all.map((x) => x.volume())), use = all.filter((x) => x.volume() > big * share);
  if (use.length === all.length) return m;
  return keep(wasm.Manifold.compose(use));
}

/** Where pegs can go: spots on the inside of the shell with solid body behind them, spread out and close to the seam. */
function pegSpots(shell, body, { T, gap, h, pull, pos, count, taken, R, grip }) {
  const Bt = treeOf(body), Sh = treeOf(shell), ray = new THREE.Ray(), nrm = new THREE.Vector3(), list = [];
  const cast = (tree, p, d) => { ray.origin.copy(p); ray.direction.copy(d); return tree.raycastFirst(ray, THREE.DoubleSide)?.distance ?? Infinity; };
  const cell = new Map(), fine = cutUp(shell, 1.2);
  for (let q = 0; q < fine.length; q += 9) { // one averaged spot per small cell
    normalOf(fine, q, nrm);
    if (!(nrm.lengthSq() > 0.5)) continue;
    const p = new THREE.Vector3((fine[q] + fine[q + 3] + fine[q + 6]) / 3, (fine[q + 1] + fine[q + 4] + fine[q + 7]) / 3, (fine[q + 2] + fine[q + 5] + fine[q + 8]) / 3);
    const key = [p.x, p.y, p.z].map((x) => Math.floor(x / 1.2)).join();
    let e = cell.get(key); if (!e) cell.set(key, e = { p: new THREE.Vector3(), n: new THREE.Vector3(), k: 0 });
    if (e.k && e.n.dot(nrm) < 0) continue;
    e.p.add(p); e.n.add(nrm); e.k++;
  }
  const o0 = new THREE.Vector3();
  for (const e of cell.values()) {
    const p = e.p.divideScalar(e.k), n = e.n.normalize();
    if (!(n.lengthSq() > 0.5)) continue;
    const seam = pull ? Math.abs(p.dot(pull) - pos) : 0;
    if (pull && (Math.abs(n.dot(pull)) > 0.6 || seam < R + 0.5)) continue;
    const space = cast(Bt, p, n);
    if (space > PEG.over || cast(Sh, o0.copy(p).addScaledVector(n, 0.05), n) < space) continue; // not the inside, or no body behind it
    list.push({ p, n, seam, space: Math.max(space, gap) });
  }
  const [X, Y] = [new THREE.Vector3(), new THREE.Vector3()], d = new THREE.Vector3(), o = new THREE.Vector3();
  const clear = (tree, s, depth, r) => { // material all round the axis at this depth
    X.set(Math.abs(s.n.x) < 0.8 ? 1 : 0, Math.abs(s.n.x) < 0.8 ? 0 : 1, 0).cross(s.n).normalize(); Y.crossVectors(s.n, X);
    o.copy(s.p).addScaledVector(s.n, depth);
    for (let i = 0; i < 8; i++) { d.copy(X).multiplyScalar(Math.cos(i * Math.PI / 4)).addScaledVector(Y, Math.sin(i * Math.PI / 4)); if (cast(tree, o, d) < r) return false; }
    return true;
  };
  const good = (s) => {
    const deep = Math.max(grip + PEG.gap, 1); // (a short peg still wants a millimetre of body behind it)
    o.copy(s.p).addScaledVector(s.n, s.space + 0.1);
    if (cast(Bt, o, s.n) < grip + PEG.gap + 0.6) return false;
    return clear(Bt, s, s.space + Math.max(grip * 0.6, 0.8), R + 0.6) && clear(Bt, s, s.space + deep, 0.62 * R + 0.8) && clear(Sh, s, -0.4 * T, R);
  };
  // a short peg slips out where the skin slopes towards the pull, so there it matters more that the spot faces sideways
  const got = [], apart = 2 * R + 1.5, reach = Math.max(...list.map((s) => s.seam), 1);
  while (got.length < count && list.length) {
    let bi = -1, bs = -Infinity;
    list.forEach((s, i) => {
      const near = Math.min(...got.map((g) => g.p.distanceTo(s.p)), 60), any = Math.min(...taken.map((t) => t.distanceTo(s.p)), Infinity);
      if (near < apart || any < apart) return;
      const score = near - (pull ? 25 * (s.seam / reach) + (grip < 1 ? 40 : 12) * Math.abs(s.n.dot(pull)) : 0);
      if (score > bs) { bs = score; bi = i; }
    });
    if (bi < 0) break;
    const [s] = list.splice(bi, 1);
    if (good(s)) got.push(s);
  }
  return got;
}
