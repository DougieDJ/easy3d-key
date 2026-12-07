// Model repair: make a mesh a closed, consistently oriented solid so cutting / boolean operations work.
// Stage 1 (repairGeometry) fixes topology: weld seams, drop duplicate / degenerate faces, make face directions
// consistent, flip inside-out shells, fill holes. Stage 2 (rebuildSolid) is a last resort: re-mesh the shape from scratch.
import * as THREE from 'three';
import { geometryFromSoup, analyze, rebuildBvh, getManifold, manifoldToSoup } from './geo.js';

/** Merge vertices closer than `tol` (looks in the 27 neighbouring grid cells, so pairs on a cell edge still meet). */
function weld(pos, idx, tol) {
  const nv = pos.length / 3;
  const mn = [Infinity, Infinity, Infinity];
  for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) { const q = Math.floor(pos[i * 3 + k] / tol); if (q < mn[k]) mn[k] = q; }
  const M = 131072; // cells per axis (the model is at most ~1e5 tolerances wide)
  const cellKey = (ix, iy, iz) => (ix - mn[0] + 1) + (iy - mn[1] + 1) * M + (iz - mn[2] + 1) * M * M;
  const cells = new Map(); // cell -> representative vertex ids
  const remap = new Uint32Array(nv), out = [];
  const tol2 = tol * tol;
  for (let i = 0; i < nv; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const ix = Math.floor(x / tol), iy = Math.floor(y / tol), iz = Math.floor(z / tol);
    let found = -1;
    search: for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const list = cells.get(cellKey(ix + dx, iy + dy, iz + dz));
      if (!list) continue;
      for (const r of list) {
        const ex = out[r * 3] - x, ey = out[r * 3 + 1] - y, ez = out[r * 3 + 2] - z;
        if (ex * ex + ey * ey + ez * ez <= tol2) { found = r; break search; }
      }
    }
    if (found < 0) {
      found = out.length / 3;
      out.push(x, y, z);
      const k = cellKey(ix, iy, iz);
      if (cells.has(k)) cells.get(k).push(found); else cells.set(k, [found]);
    }
    remap[i] = found;
  }
  return { pos: new Float32Array(out), idx: idx.map((v) => remap[v]) };
}

/** Drop degenerate faces, duplicates, and pairs of opposite duplicates (a double wall). */
function cleanFaces(idx) {
  const seen = new Map();
  const keep = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    if (a === b || b === c || a === c) continue;
    const s = [a, b, c].sort((x, y) => x - y);
    const key = `${s[0]},${s[1]},${s[2]}`;
    // winding relative to sorted order: even permutation of (a,b,c) = same as sorted
    const sign = (a === s[0] && b === s[1]) || (b === s[0] && c === s[1]) || (c === s[0] && a === s[1]) ? 1 : -1;
    const prev = seen.get(key);
    if (prev === undefined) { seen.set(key, { sign, at: keep.length }); keep.push([a, b, c]); }
    else if (prev.sign !== sign && prev.at >= 0) { keep[prev.at] = null; prev.at = -1; } // opposite pair: both go
  }
  const out = [];
  for (const t of keep) if (t) out.push(t[0], t[1], t[2]);
  return Uint32Array.from(out);
}

function edgeMap(idx, nv, alive = null) {
  const m = new Map();
  for (let t = 0; t < idx.length / 3; t++) {
    if (alive && !alive[t]) continue;
    for (let e = 0; e < 3; e++) {
      const a = idx[t * 3 + e], b = idx[t * 3 + (e + 1) % 3];
      const key = a < b ? a * nv + b : b * nv + a;
      const l = m.get(key);
      if (l) l.push(t * 3 + e); else m.set(key, [t * 3 + e]);
    }
  }
  return m;
}

const triArea = (pos, idx, t) => {
  const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
  const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
  const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
};

/** Edges shared by 3+ faces: keep the two biggest faces, drop the rest (holes get filled afterwards). */
function pruneNonManifold(pos, idx, nv) {
  const alive = new Uint8Array(idx.length / 3).fill(1);
  let removed = 0;
  for (const list of edgeMap(idx, nv).values()) {
    if (list.length <= 2) continue;
    const tris = list.map((h) => Math.floor(h / 3)).filter((t) => alive[t]).sort((a, b) => triArea(pos, idx, b) - triArea(pos, idx, a));
    for (const t of tris.slice(2)) { alive[t] = 0; removed++; }
  }
  if (!removed) return { idx, removed };
  const out = [];
  for (let t = 0; t < alive.length; t++) if (alive[t]) out.push(idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]);
  return { idx: Uint32Array.from(out), removed };
}

/** Turn faces so neighbours agree on direction; flip whole shells that are inside out. Also drops tiny stray fragments. */
function orient(pos, idx, nv) {
  const T = idx.length / 3;
  const edges = edgeMap(idx, nv);
  const flip = new Uint8Array(T), comp = new Int32Array(T).fill(-1);
  let flippedFaces = 0, nc = 0;
  const dirOf = (h) => { const t = Math.floor(h / 3), e = h % 3; const a = idx[t * 3 + e], b = idx[t * 3 + (e + 1) % 3]; return flip[t] ? [b, a] : [a, b]; };
  for (let s = 0; s < T; s++) {
    if (comp[s] >= 0) continue;
    comp[s] = nc;
    const stack = [s];
    while (stack.length) {
      const t = stack.pop();
      for (let e = 0; e < 3; e++) {
        const a = idx[t * 3 + e], b = idx[t * 3 + (e + 1) % 3];
        const list = edges.get(a < b ? a * nv + b : b * nv + a);
        if (list.length !== 2) continue;
        const other = list[0] === t * 3 + e ? list[1] : list[0];
        const n = Math.floor(other / 3);
        if (comp[n] >= 0) continue;
        comp[n] = nc;
        const [ca, cb] = dirOf(t * 3 + e), [da, db] = dirOf(other);
        if (ca === da && cb === db) { flip[n] = 1; flippedFaces++; }
        stack.push(n);
      }
    }
    nc++;
  }
  // inside-out shells have negative volume
  const vol = new Float64Array(nc), count = new Int32Array(nc);
  for (let t = 0; t < T; t++) {
    let a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    if (flip[t]) [b, c] = [c, b];
    vol[comp[t]] += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1]) - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c]) + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
    count[comp[t]]++;
  }
  let flippedShells = 0;
  const flipComp = new Uint8Array(nc);
  for (let c = 0; c < nc; c++) if (vol[c] < 0) { flipComp[c] = 1; flippedShells++; }
  const out = [];
  let strays = 0;
  for (let t = 0; t < T; t++) {
    if (count[comp[t]] < 8) { strays++; continue; } // a few loose triangles: not a shape
    let [a, b, c] = [idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]];
    if (flip[t] ^ flipComp[comp[t]]) [b, c] = [c, b];
    out.push(a, b, c);
  }
  return { idx: Uint32Array.from(out), flippedFaces, flippedShells, strays };
}

/** Close every hole with new faces (ear clipping in the hole's own plane; a fan to the middle if that fails). */
function fillHoles(pos, idx, nv) {
  const edges = edgeMap(idx, nv);
  const need = new Map(); // start vertex -> [edge b->a]
  const needed = [];
  for (const list of edges.values()) {
    if (list.length !== 1) continue;
    const t = Math.floor(list[0] / 3), e = list[0] % 3;
    const a = idx[t * 3 + e], b = idx[t * 3 + (e + 1) % 3];
    const ed = { from: b, to: a, used: false };
    needed.push(ed);
    if (!need.has(b)) need.set(b, []);
    need.get(b).push(ed);
  }
  const loops = [];
  for (const e0 of needed) {
    if (e0.used) continue;
    const loop = [e0.from];
    let cur = e0;
    cur.used = true;
    let closed = false;
    for (let guard = 0; guard < needed.length + 2; guard++) {
      if (cur.to === e0.from) { closed = true; break; }
      const next = (need.get(cur.to) || []).find((x) => !x.used);
      if (!next) break;
      loop.push(next.from);
      next.used = true;
      cur = next;
    }
    if (closed && loop.length >= 3) loops.push(loop);
  }
  const extraPos = [], extraIdx = [];
  let filled = 0, fans = 0;
  let vcount = nv;
  for (const loop of loops) {
    const n = loop.length;
    // plane of the loop (Newell)
    const nrm = new THREE.Vector3(), cen = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const a = loop[i] * 3, b = loop[(i + 1) % n] * 3;
      nrm.x += (pos[a + 1] - pos[b + 1]) * (pos[a + 2] + pos[b + 2]);
      nrm.y += (pos[a + 2] - pos[b + 2]) * (pos[a] + pos[b]);
      nrm.z += (pos[a] - pos[b]) * (pos[a + 1] + pos[b + 1]);
      cen.x += pos[a] / n; cen.y += pos[a + 1] / n; cen.z += pos[a + 2] / n;
    }
    let done = false;
    if (nrm.lengthSq() > 1e-18 && n <= 20000) {
      nrm.normalize();
      const ref = Math.abs(nrm.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const ex = new THREE.Vector3().crossVectors(nrm, ref).normalize(), ey = new THREE.Vector3().crossVectors(nrm, ex);
      const pts2 = loop.map((v) => { const d = new THREE.Vector3(pos[v * 3] - cen.x, pos[v * 3 + 1] - cen.y, pos[v * 3 + 2] - cen.z); return new THREE.Vector2(d.dot(ex), d.dot(ey)); });
      try {
        const tris = THREE.ShapeUtils.triangulateShape(pts2, []);
        if (tris.length === n - 2) {
          // sorted corner order = the loop's direction, which is the direction the new faces need
          for (const t of tris) { const s = t.slice().sort((a, b) => a - b); extraIdx.push(loop[s[0]], loop[s[1]], loop[s[2]]); }
          done = true;
        }
      } catch { /* fall through to the fan */ }
    }
    if (!done) {
      const c = vcount++;
      extraPos.push(cen.x, cen.y, cen.z);
      for (let i = 0; i < n; i++) extraIdx.push(loop[i], loop[(i + 1) % n], c);
      fans++;
    }
    filled++;
  }
  const newPos = new Float32Array(pos.length + extraPos.length);
  newPos.set(pos); newPos.set(extraPos, pos.length);
  const newIdx = new Uint32Array(idx.length + extraIdx.length);
  newIdx.set(idx); newIdx.set(extraIdx, idx.length);
  return { pos: newPos, idx: newIdx, filled, fans };
}

/**
 * Stage 1. Works on an indexed geometry and returns a repaired copy plus a short report.
 * @returns {{geometry: THREE.BufferGeometry, report: object}}
 */
export function repairGeometry(g) {
  const before = analyze(g);
  g.computeBoundingBox();
  const diag = g.boundingBox.getSize(new THREE.Vector3()).length() || 1;
  let pos = new Float32Array(g.attributes.position.array), idx = new Uint32Array(g.index.array);
  const report = { before, welded: 0, removedFaces: 0, flippedFaces: 0, flippedShells: 0, strays: 0, holes: 0 };

  const w = weld(pos, idx, diag * 1e-5);
  report.welded = pos.length / 3 - w.pos.length / 3;
  pos = w.pos; idx = w.idx;
  const c0 = idx.length / 3;
  idx = cleanFaces(idx);
  report.removedFaces += c0 - idx.length / 3;

  const nm = pruneNonManifold(pos, idx, pos.length / 3);
  idx = nm.idx; report.removedFaces += nm.removed;

  const o = orient(pos, idx, pos.length / 3);
  idx = o.idx; report.flippedFaces = o.flippedFaces; report.flippedShells = o.flippedShells; report.strays = o.strays;

  const f = fillHoles(pos, idx, pos.length / 3);
  pos = f.pos; idx = f.idx; report.holes = f.filled;

  // new faces next to old ones can still disagree: one more orientation pass
  const o2 = orient(pos, idx, pos.length / 3);
  idx = o2.idx;
  report.flippedFaces += o2.flippedFaces;

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.computeVertexNormals();
  out.computeBoundingBox();
  out.computeBoundingSphere();
  report.after = analyze(out);
  return { geometry: out, report };
}

/**
 * Stage 2, last resort: rebuild the shape from scratch as a clean solid (marching tetrahedra on a distance field).
 * Slow-ish and anything finer than ~1% of the model size is smoothed away.
 */
export async function rebuildSolid(g, progress = () => {}) {
  const wasm = await getManifold();
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', g.attributes.position.clone());
  geom.setIndex(g.index.clone());
  geom.computeVertexNormals();
  rebuildBvh(geom);
  g.computeBoundingBox();
  const size = g.boundingBox.getSize(new THREE.Vector3());
  const edge = Math.max(size.x, size.y, size.z) / 90;
  const pos = geom.attributes.position.array, idx = geom.index.array;
  const target = { point: new THREE.Vector3() };
  const p = new THREE.Vector3(), n = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  let calls = 0;
  const sdf = (q) => {
    if ((++calls & 0x3fff) === 0) progress(calls);
    p.set(q[0], q[1], q[2]);
    const r = geom.boundsTree.closestPointToPoint(p, target);
    const t = r.faceIndex * 3;
    a.fromArray(pos, idx[t] * 3); b.fromArray(pos, idx[t + 1] * 3); c.fromArray(pos, idx[t + 2] * 3);
    n.crossVectors(b.sub(a), c.sub(a)).normalize();
    const outside = p.clone().sub(r.point).dot(n) > 0;
    return outside ? -r.distance : r.distance; // positive = inside
  };
  const min = g.boundingBox.min.toArray().map((v) => v - 2 * edge), max = g.boundingBox.max.toArray().map((v) => v + 2 * edge);
  const m = wasm.Manifold.levelSet(sdf, { min, max }, edge, 0, -1);
  const soup = manifoldToSoup(m);
  m.delete();
  if (soup.length < 9) throw new Error('Rebuilding produced nothing. The model may be too thin or open to rebuild.');
  const out = geometryFromSoup(soup);
  const vOld = analyze(g).volume, vNew = analyze(out).volume;
  if (vOld > 0 && (vNew < vOld * 0.5 || vNew > vOld * 1.6)) throw new Error('The rebuilt shape doesn’t match the original (the model is too open to tell inside from outside), so I kept your model as it was.');
  return out;
}
