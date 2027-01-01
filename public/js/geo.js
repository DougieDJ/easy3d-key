// Mesh helpers: build from triangle soup, check, boolean (CSG) logos in/out, write binary STL.
import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { Brush, Evaluator, ADDITION, SUBTRACTION, INTERSECTION } from 'three-bvh-csg';
import { legoSolids } from './lego.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

/** Triangle soup (Float32Array, 9 floats per triangle) -> welded, indexed geometry with normals. */
export function geometryFromSoup(soup, extra = null) {
  let g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(soup, 3));
  if (extra) for (const [name, attr] of Object.entries(extra)) g.setAttribute(name, attr); // e.g. part id: vertices of different parts are never welded together
  g.computeBoundingBox();
  const diag = g.boundingBox.getSize(new THREE.Vector3()).length() || 1;
  g = mergeVertices(g, Math.max(diag * 1e-7, 1e-7));
  const idx = g.index.array;
  const out = new idx.constructor(idx.length);
  let k = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i], b = idx[i + 1], c = idx[i + 2];
    if (a !== b && b !== c && a !== c) { out[k++] = a; out[k++] = b; out[k++] = c; }
  }
  g.setIndex(new THREE.BufferAttribute(out.slice(0, k), 1));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

export function rebuildBvh(g) {
  g.disposeBoundsTree();
  g.computeBoundsTree();
}

/**
 * Triangle count, volume (mm³) and problem edges. Works on indexed geometry.
 * open = edge with one face, nonManifold = edge with 3+ faces, flipped = edge whose two faces disagree on direction
 * (some faces are turned the wrong way round).
 */
export function analyze(g) {
  const idx = g.index.array, pos = g.attributes.position.array, nv = g.attributes.position.count;
  const edges = new Map(); // key -> [count, direction balance]
  let vol = 0;
  const bump = (a, b) => {
    const fwd = a < b;
    const key = fwd ? a * nv + b : b * nv + a;
    const e = edges.get(key);
    if (e) { e[0]++; e[1] += fwd ? 1 : -1; } else edges.set(key, [1, fwd ? 1 : -1]);
  };
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i], b = idx[i + 1], c = idx[i + 2];
    bump(a, b); bump(b, c); bump(c, a);
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
    const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
    vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  let open = 0, nonManifold = 0, flipped = 0;
  for (const [n, bal] of edges.values()) { if (n === 1) open++; else if (n > 2) nonManifold++; else if (bal !== 0) flipped++; }
  return { tris: idx.length / 3, volume: Math.abs(vol / 6), open, nonManifold, flipped, watertight: open === 0 && nonManifold === 0 && flipped === 0 };
}

export function volumeOf(g) {
  const idx = g.index.array, pos = g.attributes.position.array;
  let vol = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    vol += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1])
      - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c])
      + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
  }
  return Math.abs(vol / 6);
}

/** Any BufferGeometry (indexed or not, honouring drawRange) -> triangle soup. */
export function soupFromGeometry(g) {
  const pos = g.attributes.position.array;
  const idx = g.index ? g.index.array : null;
  const total = idx ? idx.length : g.attributes.position.count;
  const start = Math.min(g.drawRange.start || 0, total);
  const count = Math.min(g.drawRange.count === Infinity ? total : g.drawRange.count, total - start);
  const tris = Math.floor(count / 3);
  const out = new Float32Array(tris * 9);
  for (let t = 0; t < tris * 3; t++) {
    const i = idx ? idx[start + t] : start + t;
    out[t * 3] = pos[i * 3]; out[t * 3 + 1] = pos[i * 3 + 1]; out[t * 3 + 2] = pos[i * 3 + 2];
  }
  return out;
}

export function soupBox(soup) {
  const b = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < soup.length; i += 3) b.expandByPoint(v.set(soup[i], soup[i + 1], soup[i + 2]));
  return b;
}

/** Welded, indexed geometry from a soup, for checking / previewing. */
export function previewGeometry(soup) {
  return geometryFromSoup(soup.slice());
}

function brushFromSoup(soup) {
  const g = geometryFromSoup(soup);
  g.deleteAttribute('uv');
  const b = new Brush(g);
  b.updateMatrixWorld();
  return b;
}

/**
 * Snap vertices that are (almost) the same point to bit-identical coordinates and drop collapsed triangles.
 * Boolean cuts produce shared points that differ by float noise; STL has no connectivity, so slicers need them identical.
 */
export function weldSoup(soup, tol) {
  const inv = 1 / tol, tol2 = tol * tol;
  const cells = new Map();
  const reps = new Float64Array(soup.length); // upper bound: one rep per vertex
  let nReps = 0;
  const key = (ix, iy, iz) => (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) >>> 0;
  const find = (x, y, z, ix, iy, iz) => {
    const list = cells.get(key(ix, iy, iz));
    if (!list) return -1;
    for (let k = 0; k < list.length; k++) {
      const r = list[k] * 3;
      const dx = reps[r] - x, dy = reps[r + 1] - y, dz = reps[r + 2] - z;
      if (dx * dx + dy * dy + dz * dz <= tol2) return list[k];
    }
    return -1;
  };
  const map = (x, y, z) => {
    const ix = Math.floor(x * inv), iy = Math.floor(y * inv), iz = Math.floor(z * inv);
    let r = find(x, y, z, ix, iy, iz);
    if (r < 0) {
      for (let a = -1; a <= 1 && r < 0; a++) for (let b = -1; b <= 1 && r < 0; b++) for (let c = -1; c <= 1 && r < 0; c++) {
        if (a || b || c) r = find(x, y, z, ix + a, iy + b, iz + c);
      }
    }
    if (r < 0) {
      r = nReps++;
      reps[r * 3] = x; reps[r * 3 + 1] = y; reps[r * 3 + 2] = z;
      const k = key(ix, iy, iz);
      const list = cells.get(k);
      if (list) list.push(r); else cells.set(k, [r]);
    }
    return r;
  };
  const out = new Float32Array(soup.length);
  let o = 0;
  for (let t = 0; t < soup.length; t += 9) {
    const a = map(soup[t], soup[t + 1], soup[t + 2]);
    const b = map(soup[t + 3], soup[t + 4], soup[t + 5]);
    const c = map(soup[t + 6], soup[t + 7], soup[t + 8]);
    if (a === b || b === c || a === c) continue;
    for (const r of [a, b, c]) { out[o++] = reps[r * 3]; out[o++] = reps[r * 3 + 1]; out[o++] = reps[r * 3 + 2]; }
  }
  return out.slice(0, o);
}

// ------------------------------------------------------------------ Manifold (robust booleans, watertight output)
let wasmPromise = null;
let wasmSync = null; // set once the wasm has loaded, for code that can't wait (live previews)
export function getManifold() {
  if (!wasmPromise) {
    wasmPromise = import(typeof window === 'undefined' ? 'manifold-3d/manifold.js' : '/vendor/manifold-3d/manifold.js') // (no window: the network worker)
      .then(async (m) => {
      const wasm = await m.default();
      wasm.setup();
      wasmSync = wasm;
      return wasm;
    });
  }
  return wasmPromise;
}
export const manifoldReady = () => !!wasmSync;

function signedVolume(pos, idx) {
  let v = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    v += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1])
      - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c])
      + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
  }
  return v / 6;
}

/** Triangle soup -> Manifold. Throws when the mesh isn't a closed solid. */
export function soupToManifold(wasm, soup) {
  const g = geometryFromSoup(soup.slice());
  const pos = new Float32Array(g.attributes.position.array);
  const idx = new Uint32Array(g.index.array);
  if (signedVolume(pos, idx) < 0) for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
  const mesh = new wasm.Mesh({ numProp: 3, vertProperties: pos, triVerts: idx });
  mesh.merge();
  const m = new wasm.Manifold(mesh);
  const st = m.status();
  if (st !== 'NoError') throw new Error('not a closed solid (' + st + ')');
  return m;
}

export function manifoldToSoup(m) {
  const mesh = m.getMesh();
  const np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts;
  const out = new Float32Array(tv.length * 3);
  for (let i = 0; i < tv.length; i++) {
    out[i * 3] = vp[tv[i] * np]; out[i * 3 + 1] = vp[tv[i] * np + 1]; out[i * 3 + 2] = vp[tv[i] * np + 2];
  }
  return out;
}

/** Fallback for models with open edges: less robust boolean, may leave small gaps. */
function cropSoupLoose(soup, min, max) {
  const ev = new Evaluator();
  ev.attributes = ['position', 'normal'];
  ev.useGroups = false;
  const size = new THREE.Vector3().subVectors(max, min);
  const bg = new THREE.BoxGeometry(size.x, size.y, size.z);
  bg.translate((min.x + max.x) / 2, (min.y + max.y) / 2, (min.z + max.z) / 2);
  const res = ev.evaluate(brushFromSoup(soup), brushFromSoup(soupFromGeometry(bg)), INTERSECTION);
  return weldSoup(soupFromGeometry(res.geometry), 1e-4);
}

/** Keep only the part of the model inside the box, with the cut faces capped. */
export async function cropSoup(soup, min, max) {
  const wasm = await getManifold();
  let m;
  try { m = soupToManifold(wasm, soup); }
  catch (e) {
    const out = cropSoupLoose(soup, min, max);
    if (out.length < 9) throw new Error('Nothing is left inside that crop box.');
    return { soup: out, loose: true };
  }
  const box = wasm.Manifold.cube([max.x - min.x, max.y - min.y, max.z - min.z], false).translate([min.x, min.y, min.z]);
  const res = m.intersect(box);
  const out = manifoldToSoup(res);
  m.delete(); box.delete(); res.delete();
  if (out.length < 9) throw new Error('Nothing is left inside that crop box.');
  return { soup: out, loose: false };
}

// ------------------------------------------------------------------ cut with keys
const AX = { x: 0, y: 1, z: 2 };
const PART_COLORS = [[1, 1, 1], [1, 0.84, 0.66], [0.78, 0.95, 0.8], [0.85, 0.8, 1], [1, 0.8, 0.82], [0.8, 0.93, 1]];

/** Geometry made of several separate parts (soups). Each vertex carries its part id, so parts touching each other are not welded. */
export function geometryFromParts(soups) {
  const total = soups.reduce((n, p) => n + p.length, 0);
  const all = new Float32Array(total), part = new Float32Array(total / 3), color = new Float32Array(total);
  let o = 0;
  soups.forEach((sp, id) => {
    all.set(sp, o);
    const c = PART_COLORS[id % PART_COLORS.length];
    for (let i = 0; i < sp.length / 3; i++) { part[o / 3 + i] = id; color.set(c, o + i * 3); }
    o += sp.length;
  });
  return geometryFromSoup(all, { part: new THREE.BufferAttribute(part, 1), color: new THREE.BufferAttribute(color, 3) });
}

/** Number of separate parts a geometry is made of (1 = ordinary model). */
export function partCount(g) {
  const a = g?.attributes?.part;
  if (!a) return 1;
  let max = 0;
  for (let i = 0; i < a.count; i++) if (a.array[i] > max) max = a.array[i];
  return max + 1;
}

/** One triangle soup per part. */
export function partSoups(g) {
  const n = partCount(g);
  const pos = g.attributes.position.array, idx = g.index.array, part = g.attributes.part?.array;
  const lists = Array.from({ length: n }, () => []);
  for (let i = 0; i < idx.length; i += 3) {
    const id = part ? part[idx[i]] : 0;
    const L = lists[id];
    for (let c = 0; c < 3; c++) L.push(pos[idx[i + c] * 3], pos[idx[i + c] * 3 + 1], pos[idx[i + c] * 3 + 2]);
  }
  return lists.map((l) => new Float32Array(l));
}

/** Move a soup by a matrix. A mirroring matrix flips triangle winding, so swap two corners to keep faces pointing outward. */
export function transformSoup(soup, M) {
  const v = new THREE.Vector3();
  const out = new Float32Array(soup.length);
  const flip = M.determinant() < 0;
  for (let i = 0; i < soup.length; i += 3) {
    v.set(soup[i], soup[i + 1], soup[i + 2]).applyMatrix4(M);
    out[i] = v.x; out[i + 1] = v.y; out[i + 2] = v.z;
  }
  if (flip) for (let t = 0; t < out.length; t += 9) for (let k = 0; k < 3; k++) { const x = out[t + 3 + k]; out[t + 3 + k] = out[t + 6 + k]; out[t + 6 + k] = x; }
  return out;
}

const inPlaneAxes = (axis) => [0, 1, 2].filter((k) => k !== AX[axis]);

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const loopArea = (p) => { let a = 0; for (let i = 0, n = p.length; i < n; i++) { const q = p[(i + 1) % n]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return a / 2; };

/**
 * Where the plane axis=pos cuts an (indexed) mesh: the separate pieces of the cross-section.
 * Coordinates are [u, v] = the two in-plane axes in x<y<z order.
 * With `partArr` (per-vertex part ids) every part is sliced on its own, and each piece remembers its `part`.
 * @returns {{islands: {outer:number[][], holes:number[][][], area:number, box:number[], part:number}[], box:number[]}|null}
 */
export function sectionIslands(positions, index, axis, pos, partArr = null) {
  let ids = [0];
  if (partArr) { const set = new Set(); for (let i = 0; i < index.length; i++) set.add(partArr[index[i]]); ids = [...set].sort((x, y) => x - y); }
  const islands = [];
  for (const pid of ids) for (const isl of sliceIslands(positions, index, axis, pos, partArr, pid)) { isl.part = pid; islands.push(isl); }
  if (!islands.length) return null;
  const box = islands.reduce((b, i) => [Math.min(b[0], i.box[0]), Math.min(b[1], i.box[1]), Math.max(b[2], i.box[2]), Math.max(b[3], i.box[3])], [Infinity, Infinity, -Infinity, -Infinity]);
  return { islands, box };
}

function sliceIslands(positions, index, axis, pos, partArr, pid) {
  const a = AX[axis];
  const [pi, qi] = inPlaneAxes(axis);
  const nv = positions.length / 3;
  const ids = new Map();
  const P = [];
  const adj = [];
  const pointFor = (i0, i1) => {
    const lo = Math.min(i0, i1), hi = Math.max(i0, i1);
    const key = lo * nv + hi;
    let id = ids.get(key);
    if (id === undefined) {
      const d0 = positions[lo * 3 + a], d1 = positions[hi * 3 + a];
      const t = (pos - d0) / (d1 - d0);
      id = P.length;
      P.push([positions[lo * 3 + pi] + t * (positions[hi * 3 + pi] - positions[lo * 3 + pi]), positions[lo * 3 + qi] + t * (positions[hi * 3 + qi] - positions[lo * 3 + qi])]);
      adj.push([]);
      ids.set(key, id);
    }
    return id;
  };
  for (let i = 0; i < index.length; i += 3) {
    if (partArr && partArr[index[i]] !== pid) continue;
    const v = [index[i], index[i + 1], index[i + 2]];
    const sd = v.map((vi) => (positions[vi * 3 + a] >= pos ? 1 : 0));
    if (sd[0] === sd[1] && sd[1] === sd[2]) continue;
    const cross = [];
    for (let e = 0; e < 3; e++) if (sd[e] !== sd[(e + 1) % 3]) cross.push(pointFor(v[e], v[(e + 1) % 3]));
    if (cross.length === 2) { adj[cross[0]].push(cross[1]); adj[cross[1]].push(cross[0]); }
  }
  if (!P.length) return [];
  // walk the segments into closed loops
  const seen = new Uint8Array(P.length);
  let loops = [];
  for (let s = 0; s < P.length; s++) {
    if (seen[s] || !adj[s].length) continue;
    const loop = [];
    let cur = s;
    while (cur !== -1 && !seen[cur]) {
      seen[cur] = 1; loop.push(P[cur]);
      const nx = adj[cur].find((n) => !seen[n]);
      cur = nx === undefined ? -1 : nx;
    }
    if (loop.length >= 3) loops.push({ pts: loop, area: Math.abs(loopArea(loop)) });
  }
  loops.sort((x, y) => y.area - x.area);
  loops = loops.slice(0, 300);
  const biggest = loops[0]?.area || 0;
  loops = loops.filter((l) => l.area > biggest * 1e-6);
  if (!loops.length) return [];
  // nesting: even depth = a piece, odd depth = a hole in the piece that directly contains it
  const info = loops.map((l, i) => {
    let depth = 0, parent = -1;
    for (let j = 0; j < loops.length; j++) {
      if (j === i || loops[j].area <= l.area) continue;
      if (pointInPoly(l.pts[0][0], l.pts[0][1], loops[j].pts)) { depth++; if (parent === -1 || loops[j].area < loops[parent].area) parent = j; }
    }
    return { depth, parent };
  });
  const islands = [];
  const islandOf = new Map();
  loops.forEach((l, i) => { if (info[i].depth % 2 === 0) { const isl = { outer: l.pts, holes: [], area: l.area }; islands.push(isl); islandOf.set(i, isl); } });
  loops.forEach((l, i) => { if (info[i].depth % 2 === 1) { const isl = islandOf.get(info[i].parent); if (isl) { isl.holes.push(l.pts); isl.area -= l.area; } } });
  const bbox = (pts) => pts.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  for (const isl of islands) isl.box = bbox(isl.outer);
  return islands;
}

/** The same piece with its holes filled in: for keys that follow the whole outside edge (a glove's cuff is a ring, but its outline is solid). */
export function outerOnly(isl) {
  return isl._outer || (isl._outer = { outer: isl.outer, holes: [], area: isl.area, box: isl.box, part: isl.part, source: isl });
}

export const inIsland = (isl, u, v) => pointInPoly(u, v, isl.outer) && !isl.holes.some((h) => pointInPoly(u, v, h));

function islandSegments(isl) {
  if (isl._segs) return isl._segs;
  const segs = [];
  for (const loop of [isl.outer, ...isl.holes]) {
    const stride = Math.max(1, Math.ceil(loop.length / 1500));
    const pts = stride === 1 ? loop : loop.filter((_, i) => i % stride === 0);
    for (let i = 0; i < pts.length; i++) { const q = pts[(i + 1) % pts.length]; segs.push([pts[i][0], pts[i][1], q[0], q[1]]); }
  }
  isl._segs = segs;
  return segs;
}
export const edgeDistance = (isl, u, v) => distToSegs(islandSegments(isl), u, v);
function distToSegs(segs, x, y) {
  let best = Infinity;
  for (const [x1, y1, x2, y2] of segs) {
    const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
    let t = l2 ? ((x - x1) * dx + (y - y1) * dy) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d = (x - x1 - t * dx) ** 2 + (y - y1 - t * dy) ** 2;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

/**
 * The roomiest spots inside one piece of the cross-section, for `count` keys.
 * @returns {{u:number, v:number, r:number}[]} r = distance to the nearest edge.
 */
export function placeInIsland(isl, count) {
  const segs = islandSegments(isl);
  const [x0, y0, x1, y1] = isl.box;
  const N = 44, step = Math.max(x1 - x0, y1 - y0) / N || 1;
  const cells = [];
  for (let x = x0 + step / 2; x < x1; x += step) for (let y = y0 + step / 2; y < y1; y += step) {
    if (inIsland(isl, x, y)) cells.push({ x, y, d: distToSegs(segs, x, y) });
  }
  if (!cells.length) return [];
  const placed = [];
  const score = (x, y, d) => (placed.length ? Math.min(d, 0.55 * Math.min(...placed.map((p) => Math.hypot(p.u - x, p.v - y)))) : d);
  for (let k = 0; k < count; k++) {
    let best = null, bs = -1;
    for (const c of cells) { const sc = score(c.x, c.y, c.d); if (sc > bs) { bs = sc; best = c; } }
    if (!best || bs <= 0) break;
    // hill-climb on a finer grid
    let { x, y } = best, d = best.d, cur = bs, st = step / 2;
    for (let it = 0; it < 14; it++) {
      let moved = false;
      for (const [ax, ay] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const nx = x + ax * st, ny = y + ay * st;
        if (!inIsland(isl, nx, ny)) continue;
        const nd = distToSegs(segs, nx, ny), ns = score(nx, ny, nd);
        if (ns > cur) { x = nx; y = ny; d = nd; cur = ns; moved = true; }
      }
      if (!moved) st /= 2;
    }
    placed.push({ u: x, v: y, r: d });
  }
  return placed;
}

/** The best two spots together: both well inside, and well apart. (placeInIsland takes the roomiest spot first, which leaves the second one lopsided.) */
export function placePair(isl) {
  const segs = islandSegments(isl), [x0, y0, x1, y1] = isl.box, step = Math.max(x1 - x0, y1 - y0) / 27 || 1, cells = [];
  for (let x = (x0 + x1) / 2 - 13 * step; x < x1; x += step) for (let y = (y0 + y1) / 2 - 13 * step; y < y1; y += step) if (inIsland(isl, x, y)) cells.push({ u: x, v: y, r: distToSegs(segs, x, y) });
  let best = null, bs = 0;
  for (let i = 0; i < cells.length; i++) for (let j = i + 1; j < cells.length; j++) {
    const A = cells[i], B = cells[j], sc = Math.min(A.r, B.r, 0.35 * Math.hypot(A.u - B.u, A.v - B.v)) + 0.01 * (A.r + B.r);
    if (sc > bs) { bs = sc; best = [A, B]; }
  }
  return best || [];
}

/** Distance from (u,v) along the slide direction to where the piece's outline is first crossed beyond `from`. */
export function exitDistance(isl, u, v, slideAxis, axis, sign, from) {
  const [pi, qi] = inPlaneAxes(axis);
  const sIsU = AX[slideAxis] === pi;
  const sc = sIsU ? u : v, tc = sIsU ? v : u;
  let best = Infinity;
  for (const loop of [isl.outer, ...isl.holes]) {
    for (let i = 0; i < loop.length; i++) {
      const A = loop[i], B = loop[(i + 1) % loop.length];
      const as = sIsU ? A[0] : A[1], at = sIsU ? A[1] : A[0], bs = sIsU ? B[0] : B[1], bt = sIsU ? B[1] : B[0];
      if ((at > tc) === (bt > tc)) continue;
      const sx = as + ((tc - at) / (bt - at)) * (bs - as);
      const dist = (sx - sc) * sign;
      if (dist > from && dist < best) best = dist;
    }
  }
  return best;
}

/**
 * The footprint of a "cone" key: a polygon with `sides` corners that follows the outline of one piece of the cross-section,
 * keeping `wall` mm of material around it (and never reaching further than `maxR` from the centre). Corners are found by shooting rays from (u, v), with one corner along the piece's
 * long axis, then pulled in wherever the straight edge between two corners would come too close to the outline.
 * @returns {{poly:number[][], rmax:number, rmin:number}}
 */
export function conePolygon(isl, u, v, sides, wall, maxR = Infinity) {
  const n = Math.min(Math.max(Math.round(sides) || 6, 3), 16);
  const segs = islandSegments(isl);
  // long axis of the piece
  let mx = 0, my = 0;
  for (const [x, y] of isl.outer) { mx += x; my += y; }
  mx /= isl.outer.length; my /= isl.outer.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of isl.outer) { const dx = x - mx, dy = y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const elong = Math.hypot(sxx - syy, 2 * sxy) / (sxx + syy || 1);
  const phase = elong > 0.15 ? 0.5 * Math.atan2(2 * sxy, sxx - syy) : 0; // nearly round: any orientation will do
  const room = distToSegs(segs, u, v);
  const w = Math.max(Math.min(wall, room * 0.8), 0.2);
  const hit = (ang) => {
    const dx = Math.cos(ang), dy = Math.sin(ang);
    let best = Infinity;
    for (const [x1, y1, x2, y2] of segs) {
      const ex = x2 - x1, ey = y2 - y1;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-12) continue;
      const t = ((x1 - u) * ey - (y1 - v) * ex) / den;
      const s = ((x1 - u) * dy - (y1 - v) * dx) / den;
      if (t > 1e-6 && s >= 0 && s <= 1 && t < best) best = t;
    }
    return Number.isFinite(best) ? best : room;
  };
  const dirs = [];
  const r = [];
  for (let i = 0; i < n; i++) { const ang = phase + (i * 2 * Math.PI) / n; dirs.push([Math.cos(ang), Math.sin(ang)]); r.push(Math.max(Math.min(hit(ang) - w, maxR), 0.8)); }
  const vert = (i) => [u + dirs[i][0] * r[i], v + dirs[i][1] * r[i]];
  const deficit = (x, y) => (inIsland(isl, x, y) ? Math.max(0, w * 0.97 - distToSegs(segs, x, y)) : w + distToSegs(segs, x, y));
  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, A = vert(i), B = vert(j);
      const d = Math.max(deficit(A[0], A[1]), deficit(B[0], B[1]), ...[0.25, 0.5, 0.75].map((t) => deficit(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t)));
      if (d > 0.02) { r[i] = Math.max(0.8, r[i] - d * 1.1); r[j] = Math.max(0.8, r[j] - d * 1.1); moved = true; }
    }
    if (!moved) break;
  }
  return { poly: r.map((_, i) => vert(i)), rmax: Math.max(...r), rmin: Math.min(...r) };
}

/** Key dimensions (mm). Dovetail: narrow at the part, wide (`width`) at its tip. Peg: `width` at the part, narrowing to the tip. */
export function keyDims(o, k) {
  if (k.fit) o = { ...o, ...k.fit };
  const tan = Math.tan((o.angle * Math.PI) / 180);
  const dove = o.style !== 'peg';
  const base = dove ? Math.max(k.width - 2 * k.depth * tan, 2) : k.width;
  const tip = dove ? base + 2 * k.depth * tan : Math.max(k.width - 2 * k.depth * tan, 2);
  return { base, tip, tan: dove ? tan : -tan, wb: base / 2 };
}

/** Convex 6-faced solid (as a triangle soup) from 8 corner points indexed i*4 + j*2 + k. */
function hexSoup(pts) {
  const quads = [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]];
  const c = [0, 0, 0];
  for (const p of pts) for (let k = 0; k < 3; k++) c[k] += p[k] / 8;
  const out = [];
  for (const q of quads) {
    let [a, b, d, e] = q.map((i) => pts[i]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const mid = [(a[0] + d[0]) / 2 - c[0], (a[1] + d[1]) / 2 - c[1], (a[2] + d[2]) / 2 - c[2]];
    if (n[0] * mid[0] + n[1] * mid[1] + n[2] * mid[2] < 0) [b, e] = [e, b];
    out.push(...a, ...b, ...d, ...a, ...d, ...e);
  }
  return new Float32Array(out);
}

/** Closed solid through stacked polygon rings (all around the same centre), flat caps at both ends. rings: [{n, pts}] */
function ringSolid(o, dir, centre, rings) {
  const a = AX[o.axis];
  const [pi, qi] = inPlaneAxes(o.axis);
  const P = ([u, v], n) => { const p = [0, 0, 0]; p[a] = o.pos + dir * n; p[pi] = u; p[qi] = v; return p; };
  const out = [];
  const tri = (A, B, C, want) => {
    const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const nrm = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (nrm[0] * want[0] + nrm[1] * want[1] + nrm[2] * want[2] < 0) out.push(...A, ...C, ...B); else out.push(...A, ...B, ...C);
  };
  const ax = [0, 0, 0]; ax[a] = dir;
  const nax = ax.map((x) => -x);
  const n = rings[0].pts.length;
  for (let r = 0; r + 1 < rings.length; r++) {
    for (let j = 0; j < n; j++) {
      const k = (j + 1) % n;
      const A = P(rings[r].pts[j], rings[r].n), B = P(rings[r].pts[k], rings[r].n);
      const C = P(rings[r + 1].pts[k], rings[r + 1].n), D = P(rings[r + 1].pts[j], rings[r + 1].n);
      const want = [0, 0, 0]; want[pi] = (rings[r].pts[j][0] + rings[r].pts[k][0]) / 2 - centre[0]; want[qi] = (rings[r].pts[j][1] + rings[r].pts[k][1]) / 2 - centre[1];
      tri(A, B, C, want); tri(A, C, D, want);
    }
  }
  const cap = (ring, want) => {
    const c = P(centre, ring.n);
    for (let j = 0; j < n; j++) tri(c, P(ring.pts[j], ring.n), P(ring.pts[(j + 1) % n], ring.n), want);
  };
  cap(rings[0], nax);
  cap(rings[rings.length - 1], ax);
  return new Float32Array(out);
}

/**
 * A "cone" key: the outline of the piece, as a polygon with `o.sides` corners, narrowing to a flat stub (`o.stub` × its size)
 * over `k.depth` mm. The socket is the same shape grown by half the clearance, and deeper by half of it.
 */
function coneSolid(o, k) {
  const dir = k.side === 'lower' ? 1 : -1;
  const sides = Math.min(Math.max(Math.round(o.sides) || 6, 3), 16);
  let poly = k.poly;
  if (!poly) { // key outside every piece: just a regular polygon so it can still be drawn
    const R = Math.max(k.width, k.length, 2) / 2;
    poly = Array.from({ length: sides }, (_, i) => [k.u + R * Math.cos((i * 2 * Math.PI) / sides), k.v + R * Math.sin((i * 2 * Math.PI) / sides)]);
  }
  const centre = [k.u, k.v];
  const stub = Math.min(Math.max(o.stub ?? 0.4, 0.05), 0.95);
  const back = 0.5, c = o.clearance;
  const ring = (n, s, grow) => ({
    n,
    pts: poly.map(([x, y]) => {
      const dx = x - centre[0], dy = y - centre[1], l = Math.hypot(dx, dy) || 1;
      const e = Math.max(l * s + grow, 0.3);
      return [centre[0] + (dx / l) * e, centre[1] + (dy / l) * e];
    }),
  });
  const grow = c / 2 / Math.cos(Math.PI / poly.length);
  const small = ringSolid(o, dir, centre, [ring(-back, 1, 0), ring(0, 1, 0), ring(k.depth, stub, 0)]);
  const big = ringSolid(o, dir, centre, [ring(-back, 1, grow), ring(0, 1, grow), ring(k.depth + c / 2, stub, grow)]);
  return { small, big, dir };
}


/**
 * A "plug & socket" key: the piece's whole outline, pulled in by `o.wall` (the skin that stays around it), straight for the
 * first `o.straight` of the depth so it slides in, then narrowing to a flat tip (`o.stub` × its size) like a cone.
 * The socket is the same shape grown by half the clearance. Needs the Manifold wasm to be loaded (see `manifoldReady`).
 * `thin` is set when the plug would be narrower than 3 mm everywhere, which makes a fragile joint.
 */
function plugSolid(o, k) {
  const dir = k.side === 'lower' ? 1 : -1;
  const empty = new Float32Array(0);
  const wasm = wasmSync;
  if (!wasm || !k.shape) return { small: empty, big: empty, dir, thin: false, empty: true };
  const wall = Math.max(o.wall ?? 3, 0.2), c = o.clearance ?? 0;
  const D = Math.max(k.depth, 1);
  const straight = Math.min(Math.max(o.straight ?? 0.5, 0.1), 1);
  const stub = Math.min(Math.max(o.stub ?? 0.4, 0.1), 0.95);
  const back = 0.5;
  const eps = Math.max(Math.max(k.shape.box[2] - k.shape.box[0], k.shape.box[3] - k.shape.box[1]) * 0.0004, 0.01);
  const own = [];
  const t = (x) => { own.push(x); return x; }; // everything made here is freed at the end
  try {
    const outline = t(t(new wasm.CrossSection([k.shape.outer, ...k.shape.holes], 'EvenOdd')).simplify(eps));
    const core = t(t(outline.offset(-wall, 'Round', 2, 24)).simplify(eps));
    if (core.isEmpty() || core.area() < 1) return { small: empty, big: empty, dir, thin: true, empty: true };
    const thin = t(core.offset(-1.5, 'Round', 2, 16)).isEmpty(); // narrower than 3 mm everywhere
    const build = (cs, depth, straightLen) => {
      const r = cs.bounds(), cx = (r.min[0] + r.max[0]) / 2, cy = (r.min[1] + r.max[1]) / 2;
      const lower = t(t(cs.extrude(straightLen + back)).translate([0, 0, -back]));
      let solid = lower;
      if (depth - straightLen > 0.2) {
        const prism = t(cs.extrude(depth));
        const cone = t(t(t(cs.translate([-cx, -cy])).extrude(depth - straightLen, 0, 0, [stub, stub])).translate([cx, cy, straightLen]));
        solid = t(lower.add(t(cone.intersect(prism))));
      }
      if (dir < 0) solid = t(solid.mirror([0, 0, 1]));
      return o.pos ? t(solid.translate([0, 0, o.pos])) : solid; // (a hidden cut's keys stand on the pocket's floor)
    };
    const smallM = build(core, D, D * straight);
    const grown = t(t(core.offset(c / 2, 'Round', 2, 24)).simplify(eps));
    const bigM = build(grown, D + c / 2, D * straight + c / 4);
    return { small: manifoldToSoup(smallM), big: manifoldToSoup(bigM), dir, thin, empty: false };
  } finally {
    for (const x of own) { try { x.delete(); } catch {} }
  }
}

/**
 * A "rod" key: a round pin of diameter `k.width` and length `k.depth`, straight, with a small chamfer on its tip so it
 * slides in easily. `o.rodMode`: 'pin' = printed pin on one part and a round hole in the other; 'hole2' = a round hole in
 * both parts (`k.depth` deep each) and nothing printed, for your own rod; 'hole1' = a hole in one part only (the part named
 * by `k.side`: lower = the lower part). The holes are `clearance` wider than the rod.
 */
function rodSolid(o, k) {
  const dir = k.side === 'lower' ? 1 : -1;
  const empty = new Float32Array(0);
  const mode = o.rodMode || 'pin';
  const R = Math.max(k.width, 1) / 2, c = o.clearance ?? 0, D = Math.max(k.depth, 0.5);
  const centre = [k.u, k.v];
  const N = 32, back = 0.5;
  const circ = (r) => Array.from({ length: N }, (_, i) => [k.u + r * Math.cos((i * 2 * Math.PI) / N), k.v + r * Math.sin((i * 2 * Math.PI) / N)]);
  const tube = (r, depth, d, chamfer = 0) => {
    const rings = [{ n: -back, pts: circ(r) }];
    if (chamfer > 0.05) rings.push({ n: depth - chamfer, pts: circ(r) }, { n: depth, pts: circ(Math.max(r - chamfer, 0.3)) });
    else rings.push({ n: depth, pts: circ(r) });
    return ringSolid(o, d, centre, rings);
  };
  if (mode === 'pin') {
    const ch = Math.min(R * 0.3, 1.2, D / 3);
    return { small: tube(R, D, dir, ch), big: tube(R + c / 2, D + c / 2, dir), dir };
  }
  const hole = (d) => tube(R + c / 2, D, d);
  if (mode === 'hole2') return { small: empty, big: empty, dir, holeLo: hole(-1), holeHi: hole(1) };
  return { small: empty, big: empty, dir, ...(k.side === 'lower' ? { holeLo: hole(-1) } : { holeHi: hole(1) }) };
}

/**
 * The solids for one key. `small` is the key; `big` is the socket: wider by `clearance`, deeper by half of it, and for
 * a dovetail also open toward the entry side (`k.slotLen` = distance from the key centre to the edge of the piece).
 */
export function keySolid(o, k) {
  if (k.fit) o = { ...o, ...k.fit }; // each key can carry its own shape, sides, angle, slide direction…
  if (o.style === 'cone') return coneSolid(o, k);
  if (o.style === 'plug') return plugSolid(o, k);
  if (o.style === 'rod') return rodSolid(o, k);
  if (o.style === 'clip') return clipSolid(o, k);
  if (o.style === 'flat') return { small: new Float32Array(0), big: new Float32Array(0), dir: k.side === 'lower' ? 1 : -1 }; // a clean cut: no key at all
  const a = AX[o.axis], s = AX[o.slide];
  const [pi, qi] = inPlaneAxes(o.axis);
  const t = 3 - a - s;
  const dir = k.side === 'lower' ? 1 : -1;
  const { tan, wb } = keyDims(o, k);
  const back = 0.5, c = o.clearance;
  const centre = [0, 0, 0]; centre[pi] = k.u; centre[qi] = k.v;
  const sc = centre[s], tc = centre[t];
  const sign = o.slideSign || 1;
  const prism = (extra, n1, sNeg, sPos) => {
    const pts = [];
    for (const sv of [sc - sNeg, sc + sPos]) for (const nv of [-back, n1]) for (const sg of [-1, 1]) {
      const p = [0, 0, 0];
      p[a] = o.pos + dir * nv; p[s] = sv; p[t] = tc + sg * Math.max(wb + nv * tan + extra, 0.3);
      pts.push(p);
    }
    return hexSoup(pts);
  };
  const half = k.length / 2;
  const small = prism(0, k.depth, half, half);
  const reach = o.style === 'peg' ? 0 : Math.max((k.slotLen ?? 0) + 1.5, half + c / 2);
  const ext = Math.max(reach, half + c / 2);
  const big = prism(c / 2, k.depth + c / 2, sign > 0 ? half + c / 2 : ext, sign > 0 ? ext : half + c / 2);
  return { small, big, dir };
}

/** Closed solid (triangle soup) over a piece of the cross-section, between plane offsets nLo and nHi. */
function islandPrismSoup(axis, isl, nLo, nHi) {
  const a = AX[axis];
  const [pi, qi] = inPlaneAxes(axis);
  const P = (u, v, n) => { const p = [0, 0, 0]; p[a] = n; p[pi] = u; p[qi] = v; return p; };
  const out = [];
  // a triangle, flipped if needed so its normal points the way `want` says
  const tri = (A, B, C, want) => {
    const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (n[0] * want[0] + n[1] * want[1] + n[2] * want[2] < 0) out.push(...A, ...C, ...B); else out.push(...A, ...B, ...C);
  };
  const up = [0, 0, 0], dn = [0, 0, 0]; up[a] = 1; dn[a] = -1;
  const all = [...isl.outer, ...isl.holes.flat()];
  const tris = THREE.ShapeUtils.triangulateShape(isl.outer.map(([u, v]) => new THREE.Vector2(u, v)), isl.holes.map((h) => h.map(([u, v]) => new THREE.Vector2(u, v))));
  for (const [i, j, k] of tris) {
    tri(P(all[i][0], all[i][1], nHi), P(all[j][0], all[j][1], nHi), P(all[k][0], all[k][1], nHi), up);
    tri(P(all[i][0], all[i][1], nLo), P(all[j][0], all[j][1], nLo), P(all[k][0], all[k][1], nLo), dn);
  }
  const walls = (loop, isOuter) => {
    const right = isOuter === loopArea(loop) > 0; // which side of the edge is away from the solid
    for (let i = 0; i < loop.length; i++) {
      const A = loop[i], B = loop[(i + 1) % loop.length];
      const du = B[0] - A[0], dv = B[1] - A[1];
      const want = [0, 0, 0]; want[pi] = right ? dv : -dv; want[qi] = right ? -du : du;
      tri(P(A[0], A[1], nLo), P(B[0], B[1], nLo), P(B[0], B[1], nHi), want);
      tri(P(A[0], A[1], nLo), P(B[0], B[1], nHi), P(A[0], A[1], nHi), want);
    }
  };
  walls(isl.outer, true);
  isl.holes.forEach((h) => walls(h, false));
  return new Float32Array(out);
}

/**
 * FDM clips: a loose, double-ended snap clip with a socket in both parts. Each end has two springy arms with a barb; the socket
 * has a neck the barbs squeeze through. Sizes: w = across the arms, t = thickness, l = how far it goes into each part (mm).
 */
export const CLIP_SIZES = {
  large: { w: 9, t: 6, l: 16 }, long: { w: 6, t: 4, l: 12.8 }, standard: { w: 6, t: 4, l: 10.8 }, short: { w: 6, t: 4, l: 8.8 },
  small: { w: 4.5, t: 3.2, l: 9.8 }, mini: { w: 3.6, t: 2.6, l: 6.5 },
};
/** What a clip is printed in: `grip` = how far each arm bends going in, as a share of the clip's width. Rigid resin snaps if it bends as far. */
export const CLIP_FOR = { fdm: { grip: 0.1 }, flex: { grip: 0.1 }, rigid: { grip: 0.055 } };

/** All the numbers of a clip key: `k.width` × `k.length` (thickness) × `k.depth` (into each part), and its fit. */
export function clipDims(o, k) {
  if (k.fit) o = { ...o, ...k.fit };
  const w = Math.max(k.width, 3), s = w / 6, t = Math.max(k.length, 1.5), l = Math.max(k.depth, 7 * s + 0.5);
  const gap = Math.min(Math.max(o.clipGap ?? 0.2, 0), 1);
  const grip = Math.min(o.clipGrip > 0 ? o.clipGrip : w * (CLIP_FOR[o.clipFor] || CLIP_FOR.fdm).grip, 0.12 * w);
  // the arms are pinched in behind the barbs by `rec`; the middle always keeps room for them to bend into
  const rec = Math.min(grip + gap, w / 2 - 1.3 * s - 0.2 * s);
  return { w, s, t, l, gap, grip: Math.max(rec - gap, 0), rec, arm: 1.3 * s, sw: w + 2 * gap, st: t + 2 * gap, sl: l + gap };
}
/** Outline of the clip, [across, along], with a window in the middle when there is room for one. */
function clipOutline(D) {
  const { s, l, rec, arm } = D, h = D.w / 2;
  const q = [[h, l - 6 * s], [h - rec, l - 4.5 * s], [h - rec, l - 3.5 * s], [h, l - 2.35 * s], [h, l - 1.35 * s], [h - 0.92 * s, l],
    [h - 2 * s, l - 0.72 * s], [h - arm, l - 1.71 * s], [h - arm, l - 1.96 * s], [h - rec - arm, l - 3.1 * s], [h - rec - arm, l - 4.83 * s], [h - arm, l - 6.33 * s]];
  const top = [...q, ...q.slice().reverse().map(([x, y]) => [-x, y])];
  const win = l - 7.57 * s, x = h - arm;
  return { outer: [...top, ...top.map(([a, b]) => [-a, -b])], holes: win > 0.6 * s ? [[[-x, -win], [-x, win], [x, win], [x, -win]]] : [] };
}
/** Outline of one socket. It is the clip grown by the gap, with the neck a touch nearer the cut so the clip pulls the parts together. */
function socketOutline(D, back = 0.5) {
  const { s, l, rec, gap } = D, h = D.w / 2 + gap, z = l - 0.75 * gap;
  const q = [[h, -back], [h, z - 6 * s], [h - rec, z - 4.5 * s], [h - rec, z - 3.5 * s], [h, z - 2.35 * s], [h, l - 1.35 * s], [h - 0.92 * s, l + gap]];
  return { outer: [...q, ...q.slice().reverse().map(([x, y]) => [-x, y])], holes: [] };
}
function clipSolid(o, k) {
  const D = clipDims(o, k), a = AX[o.axis], [pi, qi] = inPlaneAxes(o.axis), n0 = o.pos || 0;
  const ang = ((o.turn || 0) * Math.PI) / 180, c = Math.cos(ang), s = Math.sin(ang);
  const put = (outline, thick, flip) => {
    const f = islandPrismSoup('z', outline, -thick / 2, thick / 2);
    for (let i = 0; i < f.length; i += 3) {
      const x = f[i] * flip, n = f[i + 1] * flip, y = -f[i + 2];
      f[i + pi] = k.u + x * c - y * s; f[i + qi] = k.v + x * s + y * c; f[i + a] = n0 + n;
    }
    return f;
  };
  const none = new Float32Array(0), sock = socketOutline(D);
  return { small: none, big: none, dir: k.side === 'lower' ? 1 : -1, holeHi: put(sock, D.st, 1), holeLo: put(sock, D.st, -1), clip: put(clipOutline(D), D.t, 1) };
}

/** Lay clips flat (they snap along the layers when printed standing up), side by side on one small plate. */
export function layClips(soups) {
  const flat = soups.map((soup) => {
    const N = [], v = (i) => new THREE.Vector3(soup[i], soup[i + 1], soup[i + 2]);
    const P = [];
    for (let i = 0; i < soup.length; i += 9) {
      const A = v(i), B = v(i + 3), C = v(i + 6), n = B.clone().sub(A).cross(C.clone().sub(A)), area = n.length();
      P.push(A, B, C);
      if (area < 1e-9) continue;
      n.divideScalar(area);
      const same = N.find((x) => x.n.dot(n) > 0.9999);
      if (same) same.area += area; else N.push({ n, area });
    }
    // a clip is one outline with a thickness: the way through it is the only direction every other face is parallel or square to
    const skew = (d) => N.reduce((sum, x) => { const c = Math.abs(d.dot(x.n)); return sum + x.area * Math.min(c, 1 - c); }, 0);
    const down = N.map((x) => ({ n: x.n, skew: skew(x.n) })).sort((x, y) => x.skew - y.skew)[0].n;
    const turn = new THREE.Quaternion().setFromUnitVectors(down, new THREE.Vector3(0, 0, -1));
    for (const p of P) p.applyQuaternion(turn);
    let best = null; // turned so it takes the least room, long side along Y
    for (let i = 0; i < P.length; i++) {
      const j = i % 3 === 2 ? i - 2 : i + 1, dx = P[j].x - P[i].x, dy = P[j].y - P[i].y, d = Math.hypot(dx, dy);
      if (d < 0.5) continue;
      const c = dx / d, s = dy / d;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of P) { const x = p.x * c + p.y * s, y = p.y * c - p.x * s; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const w = x1 - x0, h = y1 - y0;
      if (!best || w * h < best.area - 1e-6) best = { area: w * h, a: Math.atan2(s, c) + (w > h ? Math.PI / 2 : 0) };
    }
    const m = new THREE.Matrix4().makeRotationZ(-(best?.a || 0)), box = new THREE.Box3();
    for (const p of P) box.expandByPoint(p.applyMatrix4(m));
    return { P, box, size: box.getSize(new THREE.Vector3()) };
  }).sort((x, y) => y.size.y - x.size.y);
  const wide = Math.max(60, Math.sqrt(flat.reduce((n, f) => n + (f.size.x + 3) * (f.size.y + 3), 0)) * 1.3), out = [];
  let x = 0, y = 0, row = 0;
  for (const f of flat) {
    if (x > 0 && x + f.size.x > wide) { x = 0; y += row + 3; row = 0; }
    for (const p of f.P) out.push(p.x - f.box.min.x + x, p.y - f.box.min.y + y, p.z - f.box.min.z);
    x += f.size.x + 3; row = Math.max(row, f.size.y);
  }
  return new Float32Array(out);
}

export const CLIP_TEST_GAPS = [0.1, 0.2, 0.3, 0.4];
/** A small fit test: two equal blocks with one socket per gap (marked with 1 to 4 dimples) and a clip for each. */
export async function clipTest(o, k) {
  const wasm = await getManifold(), D = clipDims(o, k), own = [], keep = (m) => { own.push(m); return m; };
  try {
    const pitch = D.w + 0.8 + 5, deep = D.t + 0.8 + 5, high = D.l + 3.5, wide = pitch * CLIP_TEST_GAPS.length, clips = [];
    let block = keep(keep(wasm.Manifold.cube([wide, deep, high], false)).translate([0, -deep / 2, 0]));
    CLIP_TEST_GAPS.forEach((gap, i) => {
      const u = pitch * (i + 0.5), key = { ...k, u, v: 0, fit: { ...k.fit, clipGap: gap, clipGrip: D.grip, turn: 0, pos: 0 } };
      // the same clip goes in every socket: only the socket's gap changes, and its neck with it
      const mine = clipSolid({ ...o, axis: 'z', pos: 0 }, { ...key, fit: { ...key.fit, clipGap: D.gap } });
      const G = clipDims({ ...o }, key), sock = socketOutline({ ...G, rec: D.rec });
      const f = islandPrismSoup('z', sock, -G.st / 2, G.st / 2);
      for (let j = 0; j < f.length; j += 3) { const n = f[j + 1], y = -f[j + 2]; f[j] += u; f[j + 1] = y; f[j + 2] = n; }
      block = keep(block.subtract(keep(soupToManifold(wasm, f))));
      for (let d = 0; d <= i; d++) block = keep(block.subtract(keep(keep(wasm.Manifold.sphere(0.8, 24)).translate([u + (d - i / 2) * 2.1, -deep / 2, high - 3]))));
      clips.push(mine.clip);
    });
    const up = keep(keep(block.rotate([180, 0, 0])).translate([0, 0, high])); // sockets face up, so no supports end up in them
    const two = keep(up.translate([0, deep + 4, 0]));
    return { blocks: manifoldToSoup(keep(wasm.Manifold.compose([up, two]))), clips };
  } finally { for (const m of own) { try { m.delete(); } catch { /* already gone */ } } }
}

/**
 * After a full cut at the plane: pieces joined through a section that has no key are glued back together, and pieces
 * on opposite sides of a section that has a key go to different parts. Consumes `lowerPart` and `upperPart`.
 * @returns {[Manifold, Manifold]} the two resulting parts (lower, upper)
 */
async function regroup(wasm, o, lowerPart, upperPart, cutIslands, uncutIslands, say) {
  const nodes = [];
  for (const m of lowerPart.decompose()) nodes.push({ m, side: 'lower' });
  for (const m of upperPart.decompose()) nodes.push({ m, side: 'upper' });
  lowerPart.delete(); upperPart.delete();
  const a = AX[o.axis];
  const [pi, qi] = inPlaneAxes(o.axis);
  for (const nd of nodes) nd.box = nd.m.boundingBox();
  const parent = nodes.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const eps = 0.2;
  // which pieces touch a section from below / above
  const probe = (isl) => {
    // cheap test first: only pieces whose bounding box can reach this section need the real intersection
    const cand = [];
    nodes.forEach((nd, i) => {
      const b = nd.box;
      if (b.max[pi] < isl.box[0] - 0.01 || b.min[pi] > isl.box[2] + 0.01 || b.max[qi] < isl.box[1] - 0.01 || b.min[qi] > isl.box[3] + 0.01) return;
      if (nd.side === 'lower' ? b.max[a] < o.pos - eps : b.min[a] > o.pos + eps) return;
      cand.push(i);
    });
    const L = [], U = [];
    if (!cand.length) return { L, U };
    const slab = (lo, hi) => {
      if (o.axis !== 'z') return soupToManifold(wasm, islandPrismSoup(o.axis, isl, lo, hi));
      const cs = new wasm.CrossSection([isl.outer, ...isl.holes], 'EvenOdd'), up = cs.extrude(hi - lo), m = up.translate([0, 0, lo]); // copes with points that nearly touch
      cs.delete(); up.delete();
      return m;
    };
    const below = slab(o.pos - eps, o.pos), above = slab(o.pos, o.pos + eps);
    for (const i of cand) {
      const nd = nodes[i];
      const x = nd.m.intersect(nd.side === 'lower' ? below : above);
      if (x.volume() > 1e-6) (nd.side === 'lower' ? L : U).push(i);
      x.delete();
    }
    below.delete(); above.delete();
    return { L, U };
  };
  const total = uncutIslands.length + cutIslands.length;
  let doneN = 0;
  const bad = (msg) => { nodes.forEach((n) => n.m.delete()); throw new Error(msg); };
  for (const isl of uncutIslands) {
    await say(`Keeping uncut sections whole (${++doneN}/${total})…`);
    const { L, U } = probe(isl);
    const all = [...L, ...U];
    for (const i of all.slice(1)) parent[find(i)] = find(all[0]);
  }
  const edges = new Map();
  const link = (a, b) => { (edges.get(a) || edges.set(a, new Set()).get(a)).add(b); (edges.get(b) || edges.set(b, new Set()).get(b)).add(a); };
  for (const isl of cutIslands) {
    await say(`Keeping uncut sections whole (${++doneN}/${total})…`);
    const { L, U } = probe(isl);
    const gl = new Set(L.map(find)), gu = new Set(U.map(find));
    for (const x of gl) for (const y of gu) {
      if (x === y) bad('A section without a key keeps the two sides of a keyed section joined, so they can’t separate. Add a key to that section too, or move the plane.');
      link(x, y);
    }
  }
  // volume on the lower side minus volume on the upper side, per glued lump
  const lean = new Map();
  nodes.forEach((nd, i) => { const r = find(i); lean.set(r, (lean.get(r) || 0) + (nd.side === 'lower' ? 1 : -1) * nd.m.volume()); });
  const colour = new Map();
  for (const r of lean.keys()) {
    if (colour.has(r)) continue;
    colour.set(r, 0);
    const comp = [], stack = [r];
    while (stack.length) {
      const x = stack.pop();
      comp.push(x);
      for (const y of edges.get(x) || []) {
        if (!colour.has(y)) { colour.set(y, 1 - colour.get(x)); stack.push(y); }
        else if (colour.get(y) === colour.get(x)) bad('The sections can’t be split into two clean parts, because uncut sections tie the pieces together in a loop. Add keys to those sections too.');
      }
    }
    if (comp.reduce((sum, x) => sum + (colour.get(x) === 0 ? 1 : -1) * lean.get(x), 0) < 0) comp.forEach((x) => colour.set(x, 1 - colour.get(x)));
  }
  const lowerList = [], upperList = [];
  nodes.forEach((nd, i) => (colour.get(find(i)) === 0 ? lowerList : upperList).push(nd.m));
  if (!lowerList.length || !upperList.length) {
    [...lowerList, ...upperList].forEach((m) => m.delete());
    throw new Error('Nothing would separate with those keys. Move the plane or add keys.');
  }
  return [joinManifolds(lowerList), joinManifolds(upperList)];
}

const joinManifolds = (list) => {
  let acc = null;
  for (const m of list) {
    if (!acc) { acc = m; continue; }
    const n = acc.add(m); acc.delete(); m.delete(); acc = n;
  }
  return acc;
};

/**
 * Cut every part the plane axis=pos passes through into two, adding the keys (each key belongs to one part: `k.part`).
 * Each key sticks out of one half into the other, which gets a matching socket that is `clearance` mm wider.
 * Parts the plane doesn't touch are returned as they are. Everything stays in place, so the result still fits together.
 * @param {Float32Array[]} partSoups one soup per existing part
 * @returns {{soup: Float32Array, from: number, side: 'lower'|'upper'|null}[]} new parts in order
 */
export async function splitPartsWithKeys(partSoups, o, keys) {
  const wasm = await getManifold();
  const a = AX[o.axis];
  const out = [];
  // update the progress message and let the browser repaint, at most ~6 times a second
  let lastYield = 0;
  const say = async (msg) => {
    if (!o.progress) return;
    const now = performance.now();
    if (now - lastYield < 150) return;
    lastYield = now;
    o.progress(msg);
    await new Promise((r) => setTimeout(r, 16));
  };
  for (let pi = 0; pi < partSoups.length; pi++) {
    const soup = partSoups[pi];
    const mine = keys.filter((k) => (k.part ?? 0) === pi);
    if (!mine.length) { out.push({ soup, from: pi, side: null }); continue; } // no key in this part: it isn't cut at all
    lastYield = 0;
    await say(partSoups.length > 1 ? `Cutting part ${pi + 1} of ${partSoups.length}…` : 'Cutting…');
    let m;
    try { m = soupToManifold(wasm, soup); }
    catch (e) { throw new Error('Cutting with keys needs a closed (watertight) model. Press “Repair model” at the top, then cut again.'); }
    const bb = soupBox(soup);
    if (bb.min.getComponent(a) >= o.pos || bb.max.getComponent(a) <= o.pos) { m.delete(); out.push({ soup, from: pi, side: null }); continue; }
    const lo = bb.min.toArray().map((v) => v - 20), hi = bb.max.toArray().map((v) => v + 20);
    const half = (upper) => {
      const size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
      const org = lo.slice();
      if (upper) { size[a] = hi[a] - o.pos; org[a] = o.pos; } else size[a] = o.pos - lo[a];
      return wasm.Manifold.cube(size, false).translate(org);
    };
    const lowerH = half(false), upperH = half(true);
    const lowerBase = m.intersect(lowerH), upperBase = m.intersect(upperH);
    const dispose = (...xs) => new Set(xs).forEach((x) => x && x.delete());
    if (lowerBase.isEmpty() || upperBase.isEmpty()) {
      dispose(m, lowerH, upperH, lowerBase, upperBase);
      out.push({ soup, from: pi, side: null });
      continue;
    }
    const smallL = [], bigL = [], smallU = [], bigU = [], holeLo = [], holeHi = [];
    const mk = (soup) => (soup && soup.length >= 9 ? soupToManifold(wasm, soup) : null); // flat cuts and hole-only keys have nothing to add
    for (const k of mine) {
      const sol = keySolid(o, k);
      const sm = mk(sol.small), bg = mk(sol.big), hl = mk(sol.holeLo), hh = mk(sol.holeHi);
      if (sm) (sol.dir > 0 ? smallL : smallU).push(sm);
      if (bg) (sol.dir > 0 ? bigL : bigU).push(bg);
      if (hl) holeLo.push(hl);
      if (hh) holeHi.push(hh);
    }
    // the key is made of the part's own material on the far side of the cut, so nothing sticks out of the original shape
    const build = (base, keyList, socketList) => {
      let part = base;
      if (socketList.length) { const sk = joinManifolds(socketList); const n = part.subtract(sk); sk.delete(); if (part !== base) part.delete(); part = n; }
      if (keyList.length) {
        const kk = joinManifolds(keyList); const piece = m.intersect(kk); kk.delete();
        const n = part.add(piece); piece.delete(); if (part !== base) part.delete(); part = n;
      }
      return part;
    };
    let lowerPart = build(lowerBase, smallL, [...bigU, ...holeLo]);
    let upperPart = build(upperBase, smallU, [...bigL, ...holeHi]);
    if (lowerPart.status() !== 'NoError' || upperPart.status() !== 'NoError') throw new Error('The cut failed. Try a different key size or position.');
    const unc = (o.uncut || []).filter((i) => i.part === pi);
    let keepers = [];
    if (unc.length) {
      try { [lowerPart, upperPart] = await regroup(wasm, o, lowerPart, upperPart, (o.cutIslands || []).filter((i) => i.part === pi), unc, say); keepers = [lowerPart, upperPart]; }
      catch (e) { dispose(m, lowerH, upperH, lowerBase, upperBase); throw e; }
    }
    const lower = manifoldToSoup(lowerPart), upper = manifoldToSoup(upperPart);
    dispose(m, lowerH, upperH, lowerBase, upperBase, lowerPart, upperPart, ...keepers);
    if (lower.length < 9 || upper.length < 9) throw new Error('Nothing is left on one side of the cut.');
    out.push({ soup: lower, from: pi, side: 'lower' }, { soup: upper, from: pi, side: 'upper' });
  }
  return out;
}

async function buildWithManifold(baseSoup, ordered, logos, progress, warnings) {
  const wasm = await getManifold();
  let cur = soupToManifold(wasm, baseSoup);
  const loose = [];
  for (let n = 0; n < ordered.length; n++) {
    const it = ordered[n];
    progress(`Applying ${it.mode} “${it.name}” (${n + 1}/${ordered.length})…`);
    await tick();
    const toolSoup = soupFromGeometry(logos.toolGeometry(it));
    try {
      const tool = soupToManifold(wasm, toolSoup);
      const next = it.mode === 'raised' ? cur.add(tool) : cur.subtract(tool);
      if (next.status() !== 'NoError') throw new Error(next.status());
      cur.delete(); tool.delete();
      cur = next;
    } catch (err) {
      console.warn('Manifold op failed', err);
      if (it.mode === 'raised') { loose.push(toolSoup); warnings.push(`“${it.name}” couldn’t be merged cleanly; it was added as an overlapping shell.`); }
      else warnings.push(`“${it.name}” couldn’t be engraved (its outline is too tangled). Try a different threshold or a simpler logo.`);
    }
  }
  let soup = manifoldToSoup(cur);
  cur.delete();
  if (loose.length) {
    const merged = new Float32Array(soup.length + loose.reduce((s, e) => s + e.length, 0));
    merged.set(soup, 0);
    let off = soup.length;
    for (const e of loose) { merged.set(e, off); off += e.length; }
    soup = merged;
  }
  return { soup, warnings, usedBoolean: true };
}

const tick = () => new Promise((r) => setTimeout(r, 16));

/**
 * Combine the model with its logos. Raised logos are unioned, engraved logos are subtracted.
 * Falls back to simply merging shells when a boolean isn't possible.
 */
export async function buildFinal(baseGeometry, baseWatertight, logos, progress = () => {}) {
  const items = logos.items.filter((i) => i.mesh);
  const warnings = [];
  const baseSoup = soupFromGeometry(baseGeometry);
  if (!items.length) return { soup: baseSoup, warnings, usedBoolean: false };

  const ordered = [...items.filter((i) => i.mode === 'raised'), ...items.filter((i) => i.mode === 'engraved')];
  if (baseWatertight) {
    try { return await buildWithManifold(baseSoup, ordered, logos, progress, warnings); }
    catch (err) { console.warn('Manifold path failed, using fallback', err); }
  }

  const evaluator = new Evaluator();
  evaluator.attributes = ['position', 'normal'];
  evaluator.useGroups = false;

  let current = baseSoup;
  let usedBoolean = false;
  const extra = []; // tool shells merged without boolean
  if (!baseWatertight) warnings.push('This model has open edges, so logos can’t be cleanly merged into it. Raised logos are added as separate overlapping shells; engraved ones are cut as best as possible.');

  for (let n = 0; n < ordered.length; n++) {
    const it = ordered[n];
    progress(`Applying ${it.mode} “${it.name}” (${n + 1}/${ordered.length})…`);
    await tick();
    const toolSoup = soupFromGeometry(logos.toolGeometry(it));
    const raised = it.mode === 'raised';
    if (raised && !baseWatertight) { extra.push(toolSoup); continue; }
    try {
      const a = brushFromSoup(current);
      const b = brushFromSoup(toolSoup);
      const res = evaluator.evaluate(a, b, raised ? ADDITION : SUBTRACTION);
      const soup = soupFromGeometry(res.geometry);
      if (soup.length < 9) throw new Error('empty result');
      current = soup;
      usedBoolean = true;
    } catch (err) {
      console.warn('CSG failed', err);
      if (raised) { extra.push(toolSoup); warnings.push(`“${it.name}” couldn’t be merged cleanly; it was added as an overlapping shell.`); }
      else warnings.push(`“${it.name}” couldn’t be engraved (the boolean cut failed). Try a slightly different position or depth.`);
    }
  }
  if (extra.length) {
    const total = current.length + extra.reduce((s, e) => s + e.length, 0);
    const merged = new Float32Array(total);
    merged.set(current, 0);
    let off = current.length;
    for (const e of extra) { merged.set(e, off); off += e.length; }
    current = merged;
  }
  if (usedBoolean) {
    const diag = soupBox(current).getSize(new THREE.Vector3()).length() || 1;
    current = weldSoup(current, Math.max(diag * 1e-5, 1e-4));
  }
  return { soup: current, warnings, usedBoolean };
}

export function writeBinaryStl(soup, label = 'Easy3D Key') {
  const n = soup.length / 9;
  const buf = new ArrayBuffer(84 + n * 50);
  const dv = new DataView(buf);
  const head = new TextEncoder().encode(label.slice(0, 79));
  new Uint8Array(buf, 0, 80).set(head);
  dv.setUint32(80, n, true);
  let o = 84;
  for (let t = 0; t < n; t++) {
    const i = t * 9;
    const ux = soup[i + 3] - soup[i], uy = soup[i + 4] - soup[i + 1], uz = soup[i + 5] - soup[i + 2];
    const vx = soup[i + 6] - soup[i], vy = soup[i + 7] - soup[i + 1], vz = soup[i + 8] - soup[i + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / l, true); dv.setFloat32(o + 4, ny / l, true); dv.setFloat32(o + 8, nz / l, true);
    for (let k = 0; k < 9; k++) dv.setFloat32(o + 12 + k * 4, soup[i + k], true);
    dv.setUint16(o + 48, 0, true);
    o += 50;
  }
  return new Blob([buf], { type: 'model/stl' });
}

// ------------------------------------------------------------------ held weapons
// A weapon held in the fist is cut free: a perfectly round hole is bored through the hand(s) along the grip, the weapon
// pieces left outside the hand are found (they are no longer joined to the figure), and each gets a smooth round pin that
// slides through the hole. A weapon with something big at both ends (guard and pommel) comes out in two pieces that
// lock together inside the hand with a twist-lock (bayonet).

const soupConcat = (list) => {
  const out = new Float32Array(list.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of list) { out.set(a, o); o += a.length; }
  return out;
};

/** Separate pieces of a soup: triangles that share a corner point belong together. Biggest first: [{ soup, tris }]. */
export function splitComponents(soup) {
  const nv = soup.length / 3, nt = nv / 3;
  const bits = new Uint32Array(soup.buffer, soup.byteOffset, soup.length);
  let size = 1;
  while (size < nv * 2) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const rep = new Int32Array(nv);
  const NEG0 = 0x80000000;
  for (let i = 0; i < nv; i++) {
    let a = bits[i * 3], b = bits[i * 3 + 1], c = bits[i * 3 + 2];
    if (a === NEG0) a = 0; if (b === NEG0) b = 0; if (c === NEG0) c = 0; // -0 and 0 are the same point
    let h = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791)) & mask;
    for (;;) {
      const r = table[h];
      if (r < 0) { table[h] = i; rep[i] = i; break; }
      let ra = bits[r * 3], rb = bits[r * 3 + 1], rc = bits[r * 3 + 2];
      if (ra === NEG0) ra = 0; if (rb === NEG0) rb = 0; if (rc === NEG0) rc = 0;
      if (ra === a && rb === b && rc === c) { rep[i] = r; break; }
      h = (h + 1) & mask;
    }
  }
  const parent = new Int32Array(nv);
  for (let i = 0; i < nv; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let t = 0; t < nt; t++) {
    const a = find(rep[t * 3]), b = find(rep[t * 3 + 1]), c = find(rep[t * 3 + 2]);
    if (b !== a) parent[b] = a;
    const a2 = find(a);
    if (c !== a2) parent[c] = a2;
  }
  const compOf = new Int32Array(nv).fill(-1);
  const triComp = new Int32Array(nt);
  const counts = [];
  for (let t = 0; t < nt; t++) {
    const r = find(rep[t * 3]);
    let c = compOf[r];
    if (c < 0) { c = compOf[r] = counts.length; counts.push(0); }
    triComp[t] = c; counts[c]++;
  }
  const outs = counts.map((n) => new Float32Array(n * 9));
  const fill = new Int32Array(counts.length);
  for (let t = 0; t < nt; t++) {
    const c = triComp[t];
    outs[c].set(soup.subarray(t * 9, t * 9 + 9), fill[c] * 9);
    fill[c]++;
  }
  return counts.map((n, c) => ({ soup: outs[c], tris: n })).sort((x, y) => y.tris - x.tris);
}

/**
 * Separate objects inside one soup, for "Split into parts". Like splitComponents, but an inner wall (a shell facing inward,
 * e.g. the inside of a hollow part) stays with the shell around it instead of becoming an object of its own.
 * Returns soups, biggest first.
 */
export function splitSolids(soup) {
  const comps = splitComponents(soup);
  if (comps.length < 2) return comps.map((c) => c.soup);
  const info = comps.map((c) => {
    const s = c.soup;
    let vol = 0;
    for (let i = 0; i < s.length; i += 9) {
      vol += (s[i] * (s[i + 4] * s[i + 8] - s[i + 5] * s[i + 7]) - s[i + 1] * (s[i + 3] * s[i + 8] - s[i + 5] * s[i + 6]) + s[i + 2] * (s[i + 3] * s[i + 7] - s[i + 4] * s[i + 6])) / 6;
    }
    return { soup: s, vol, box: soupBox(s), with: [] };
  });
  // the biggest shell sets which sign means "outside" (a file with every face flipped still splits correctly)
  const sign = Math.sign(info.reduce((n, c) => n + c.vol, 0)) || 1;
  const outer = info.filter((c) => c.vol * sign >= 0), inner = info.filter((c) => c.vol * sign < 0);
  if (!outer.length) return comps.map((c) => c.soup);
  // ray along +X from p: an odd number of crossings means p is inside the shell
  const inside = (s, px, py, pz) => {
    let n = 0;
    for (let i = 0; i < s.length; i += 9) {
      const ay = s[i + 1] - py, az = s[i + 2] - pz, by = s[i + 4] - py, bz = s[i + 5] - pz, cy = s[i + 7] - py, cz = s[i + 8] - pz;
      const d1 = ay * bz - az * by, d2 = by * cz - bz * cy, d3 = cy * az - cz * ay;
      if (!((d1 > 0 && d2 > 0 && d3 > 0) || (d1 < 0 && d2 < 0 && d3 < 0))) continue;
      const t = d1 + d2 + d3; // barycentric x of the hit on the line through p
      const x = (d2 * s[i] + d3 * s[i + 3] + d1 * s[i + 6]) / t;
      if (x > px) n++;
    }
    return (n & 1) === 1;
  };
  const loose = [];
  for (const c of inner) {
    // spread-out corners of the inner wall; its host is the shell that holds the most of them (its real host holds all of
    // them; a ball joint poking into a hollow limb holds only some), the smaller one on a tie
    const nt = c.soup.length / 9, pts = [];
    for (let k = 0; k < 12; k++) { const t = Math.floor(((k + 0.5) / 12) * nt) * 9 + (k % 3) * 3; pts.push(new THREE.Vector3(c.soup[t] + 1e-4, c.soup[t + 1] + 1.3e-4, c.soup[t + 2] + 0.7e-4)); }
    let host = null, best = 6; // at least half
    for (const o of outer) {
      if (!(Math.abs(o.vol) > Math.abs(c.vol)) || !o.box.intersectsBox(c.box)) continue;
      let n = 0;
      for (const p of pts) if (o.box.containsPoint(p) && inside(o.soup, p.x, p.y, p.z)) n++;
      if (n > best || (n === best && host && Math.abs(o.vol) < Math.abs(host.vol))) { best = n; host = o; }
    }
    if (host) host.with.push(c.soup); else loose.push(c);
  }
  const join = (list) => { const out = new Float32Array(list.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; };
  return [...outer.map((o) => ({ soup: o.with.length ? join([o.soup, ...o.with]) : o.soup })), ...loose]
    .sort((a, b) => b.soup.length - a.soup.length).map((c) => c.soup);
}

/** Frame along the grip: local z runs from A to B, local x / y across it. M takes local points to the model. */
export function gripFrame(A, B) {
  const u = new THREE.Vector3().subVectors(B, A);
  const L = u.length();
  u.divideScalar(L || 1);
  const t = Math.abs(u.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const e1 = new THREE.Vector3().crossVectors(t, u).normalize();
  const e2 = new THREE.Vector3().crossVectors(u, e1);
  const M = new THREE.Matrix4().makeBasis(e1, e2, u).setPosition(A);
  return { A: A.clone(), u, e1, e2, L, M };
}

/** The triangles that lie on a flat end face (plane z = z0, within radius rad of the grip line), per piece: set of piece ids. */
function pieceIdsOnFace(pieces, F, z0, rad, eps) {
  const ids = new Set();
  const { A, u, e1, e2 } = F;
  pieces.forEach((p, id) => {
    const s = p.soup;
    outer: for (let t = 0; t < s.length; t += 9) {
      for (let k = 0; k < 3; k++) {
        const x = s[t + k * 3] - A.x, y = s[t + k * 3 + 1] - A.y, z = s[t + k * 3 + 2] - A.z;
        const dz = x * u.x + y * u.y + z * u.z - z0;
        if (dz > eps || dz < -eps) continue outer;
        const px = x * e1.x + y * e1.y + z * e1.z, py = x * e2.x + y * e2.y + z * e2.z;
        if (Math.hypot(px, py) > rad + eps) continue outer;
      }
      ids.add(id);
      break;
    }
  });
  return ids;
}

/** Fallback for models that aren't a clean closed solid: CSG on just the triangles around the cutter. */
function subtractLoose(soup, cutterSoup, cbox, pad, tol) {
  const lo = cbox.min, hi = cbox.max;
  const near = [], far = [];
  for (let t = 0; t < soup.length; t += 9) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < 3; k++) {
      const x = soup[t + k * 3], y = soup[t + k * 3 + 1], z = soup[t + k * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    const hit = x1 >= lo.x - pad && x0 <= hi.x + pad && y1 >= lo.y - pad && y0 <= hi.y + pad && z1 >= lo.z - pad && z0 <= hi.z + pad;
    const dst = hit ? near : far;
    for (let k = 0; k < 9; k++) dst.push(soup[t + k]);
  }
  const ev = new Evaluator();
  ev.attributes = ['position', 'normal'];
  ev.useGroups = false;
  const res = ev.evaluate(brushFromSoup(new Float32Array(near)), brushFromSoup(cutterSoup), SUBTRACTION);
  const nearOut = weldSoup(soupFromGeometry(res.geometry), tol);
  return soupConcat([new Float32Array(far), nearOut]);
}

/** A flat sector of ring (angles a0..a1, radii r0..r1), extruded to height h. */
function ringSector(wasm, r0, r1, a0, a1, h) {
  const pts = [];
  const N = 14;
  for (let i = 0; i <= N; i++) { const a = a0 + ((a1 - a0) * i) / N; pts.push([r1 * Math.cos(a), r1 * Math.sin(a)]); }
  for (let i = N; i >= 0; i--) { const a = a0 + ((a1 - a0) * i) / N; pts.push([r0 * Math.cos(a), r0 * Math.sin(a)]); }
  const cs = wasm.CrossSection.ofPolygons([pts]);
  const m = wasm.Manifold.extrude(cs, h);
  cs.delete();
  return m;
}

/**
 * Take a held weapon out of a part.
 *  o: { A, B (Vector3: the two ends of the hole along the grip), dia (hole diameter), fit (weapon is this much thinner than the hole),
 *       freeR (radius of a thin gap cut around each end, 0 = none), mode ('one' | 'two'), lockAt (0..1: where along the hole the two pieces meet) }
 * Returns { body, pieces: [{ suffix, soup }], notes: [], loose, error }.
 */
export async function takeWeaponOut(soup, o, say = async () => {}) {
  const wasm = await getManifold();
  const F = gripFrame(o.A, o.B);
  const { L, M } = F;
  const R = o.dia / 2, rp = Math.max((o.dia - o.fit) / 2, 0.3);
  const gap = o.freeR > 0 ? Math.max(o.fit, 0.4) : 0;
  const notes = [], tips = [];
  const del = [];
  const keep = (m) => { del.push(m); return m; };
  const box = soupBox(soup);
  const diag = box.getSize(new THREE.Vector3()).length();
  const eps = Math.max(diag * 3e-5, 1e-4);
  try {
    // ---- 1. the cutter: the round hole, plus (optionally) a thin gap around each end so the weapon is clear of the hand
    await say('Cutting the round hole through the hand…');
    const parts = [keep(wasm.Manifold.cylinder(L, R, R, 96))];
    if (gap) {
      parts.push(keep(wasm.Manifold.cylinder(gap, o.freeR, o.freeR, 96).translate([0, 0, -gap])));
      parts.push(keep(wasm.Manifold.cylinder(gap, o.freeR, o.freeR, 96).translate([0, 0, L])));
    }
    const cutterLocal = keep(parts.length > 1 ? wasm.Manifold.union(parts) : parts[0].translate([0, 0, 0]));
    const cutter = keep(cutterLocal.transform(M.elements));
    // small balls cut where the weapon touches the figure, to part the two
    const balls = (o.spots || []).map((s) => keep(wasm.Manifold.sphere(s.r, 32).translate([s.p.x, s.p.y, s.p.z])));
    const cutters = [{ m: cutter, pad: Math.max(R, o.freeR) * 3 + L * 0.15 }, ...balls.map((m, i) => ({ m, pad: o.spots[i].r * 3 }))];
    let out, loose = false;
    try {
      const bm = keep(soupToManifold(wasm, soup));
      const all = balls.length ? keep(wasm.Manifold.union([cutter, ...balls])) : cutter;
      const res = keep(bm.subtract(all));
      out = manifoldToSoup(res);
    } catch (e) {
      console.warn('hole cut: not a closed solid, using the looser method', e);
      loose = true;
      notes.push('This model has open or doubled edges, so the hole was cut with the looser method. Look at the hand closely before printing.');
      out = soup;
      for (const c of cutters) {
        const cs = manifoldToSoup(c.m);
        out = subtractLoose(out, cs, soupBox(cs), c.pad, diag * 1e-6);
      }
    }

    // ---- 2. which pieces got free?
    await say('Finding the weapon…');
    const comps = splitComponents(out);
    const body = comps[0]; // the figure is by far the biggest piece
    const radA = (gap ? o.freeR : R), zA = gap ? -gap : 0, zB = gap ? L + gap : L;
    const onA = pieceIdsOnFace(comps, F, zA, radA, eps);
    const onB = pieceIdsOnFace(comps, F, zB, radA, eps);
    const free = (ids) => [...ids].filter((i) => i !== 0);
    const fa = free(onA), fb = free(onB);
    const joinedA = onA.has(0), joinedB = onB.has(0);
    if (!fa.length && !fb.length) {
      const why = (joinedA || joinedB)
        ? 'The cut did not free a weapon: it is still joined to the figure on the ' + (joinedA && joinedB ? 'two ends' : joinedA ? 'A end' : 'B end') + ' (for example a guard resting on the fist, or the tip touching the base). Put a “cut-free width” in the box (try about 3 times the hole diameter) so a thin gap is cut around each end, or click “Cut apart where it touches” on the spot where it touches, or move that end further out along the weapon.'
        : 'No weapon was found at either end of the hole. Both ends of the line should be on the weapon, just outside the hand.';
      return { error: why };
    }
    const sameOne = fa.length && fb.length && fa.some((i) => fb.includes(i));
    const take = new Set([...fa, ...fb]);
    const pieceA = fa.length ? soupConcat(fa.map((i) => comps[i].soup)) : null;
    const pieceB = fb.length && !sameOne ? soupConcat(fb.map((i) => comps[i].soup)) : null;
    if (joinedA && !fa.length) notes.push('End A is still joined to the figure (the weapon touches it further along), so only the B side came out. To take that part too: move end A to the very tip of the weapon so the hole runs the whole way, or click “Cut apart where it touches” on the spot where the weapon touches the figure.');
    if (joinedB && !fb.length) notes.push('End B is still joined to the figure (the weapon touches it further along), so only the A side came out. To take that part too: move end B to the very tip of the weapon so the hole runs the whole way, or click “Cut apart where it touches” on the spot where the weapon touches the figure.');
    if (joinedA && fa.length) notes.push('Part of end A is still touching the figure (the weapon came free, but check the hand).');
    if (joinedB && fb.length) notes.push('Part of end B is still touching the figure (the weapon came free, but check the hand).');
    // everything else stays with the figure
    const rest = comps.filter((c, i) => !take.has(i)).map((c) => c.soup);

    const fragments = rest.slice(1).map((s) => { const bb = soupBox(s); return { tris: s.length / 9, center: bb.getCenter(new THREE.Vector3()).toArray(), size: bb.getSize(new THREE.Vector3()).toArray() }; });
    const nearHole = (f) => { // only loose bits the cut itself made (around the hole); specks under a millimetre are not worth a warning
      const d = new THREE.Vector3(...f.center).sub(F.A), z = d.dot(F.u), rad = Math.sqrt(Math.max(d.lengthSq() - z * z, 0));
      return Math.max(...f.size) > 0.8 && z > -gap - 3 && z < L + gap + 3 && rad < Math.max(R * 3, o.freeR * 1.3) + 3;
    };
    const bigFrags = fragments.filter(nearHole).length;
    if (bigFrags) notes.push(`${bigFrags} small loose fragment${bigFrags === 1 ? '' : 's'} (over 1 mm) were left floating in the figure. Check the hand.`);
    const bodyOut = rest.length > 1 ? soupConcat(rest) : rest[0];

    // ---- 3. pins (and the twist-lock) in the hole's own frame, then moved to where the hole is
    await say('Adding the round pin…');
    const ov = 0.3;
    const place = (m) => keep(m.transform(M.elements));
    const cyl = (r, z0, z1) => keep(wasm.Manifold.cylinder(Math.max(z1 - z0, 0.01), r, r, 64).translate([0, 0, z0]));
    const join = (list, tools) => {
      // the piece(s) and the tool solids as one solid; if a piece isn't a clean solid they stay as overlapping shells
      const toolSoups = tools.map((t) => manifoldToSoup(place(t)));
      try {
        let cur = null;
        for (const s of list) { const m = keep(soupToManifold(wasm, s)); cur = cur ? keep(cur.add(m)) : m; }
        for (const t of tools) cur = keep(cur.add(place(t)));
        return manifoldToSoup(cur);
      } catch (e) {
        console.warn('weapon piece is not a clean solid: pin added as an overlapping shell', e);
        notes.push('A weapon piece isn’t a clean closed solid, so its pin was added as an overlapping shell (slicers merge it).');
        return soupConcat([...list, ...toolSoups]);
      }
    };
    const pieces = [];
    const hasA = fa.length > 0, hasB = fb.length > 0;
    const twoPieces = o.mode === 'two' && pieceA && pieceB;
    const zs = hasA ? zA - ov : 0, ze = hasB ? zB + ov : L;
    if (!twoPieces) {
      if (o.mode === 'two') notes.push('The weapon came out as a single piece, so it gets a plain pin (no twist-lock needed).');
      pieces.push({ suffix: '', soup: join([pieceA, pieceB].filter(Boolean), [cyl(rp, zs, ze)]) });
    } else {
      // ---- twist-lock (bayonet): a rod with two little lugs on piece A, a socket with an L-shaped slot on piece B
      const zl = Math.min(Math.max(o.lockAt, 0.15), 0.85) * L;
      const Lsock = Math.min(L - zl - 1.5, Math.max(8, 1.8 * o.dia));
      if (Lsock < 4) return { error: 'The hole is too short for a twist-lock. Move the lock position towards end A, or lengthen the hole.' };
      if (o.dia < 5) notes.push('The hole is narrower than 5 mm, so the twist-lock is very small. Check it before printing.');
      const rs = Math.max(1.0, rp * 0.45);
      const pl = Math.max(0.5, (rp - rs) * 0.4);
      const rl = Math.max(0.5, Math.min(rs * 0.35, 1.1));
      const rb = rs + o.fit / 2;
      const ws = 2 * rl + o.fit;
      const zg = zl + Math.min(Lsock * 0.6, Lsock - 2 * rl - 1);
      const lugR = rs + pl;
      const slotR = lugR + o.fit;
      // piece A: pin, rod, two lugs
      const lug = keep(wasm.Manifold.cylinder(2 * lugR, rl, rl, 24).translate([0, 0, -lugR]).transform(new THREE.Matrix4().makeTranslation(0, 0, zg).multiply(new THREE.Matrix4().makeRotationY(Math.PI / 2)).elements));
      const male = keep(wasm.Manifold.union([cyl(rp, zs, zl), cyl(rs, zl - ov, zl + Lsock - 0.6), lug]));
      // piece B: tube with a blind bore, an entry slot from the open end, and a sideways groove the lugs turn into
      let fem = cyl(rp, zl, zB + ov);
      fem = keep(fem.subtract(cyl(rb, zl - 1, zl + Lsock)));
      const slotBox = (sx) => keep(wasm.Manifold.cube([slotR, ws, zg + ws / 2 - (zl - 1)], false).translate([sx > 0 ? 0 : -slotR, -ws / 2, zl - 1]));
      fem = keep(fem.subtract(slotBox(1)));
      fem = keep(fem.subtract(slotBox(-1)));
      const g1 = keep(ringSector(wasm, rb * 0.8, slotR, 0, (80 * Math.PI) / 180, ws).translate([0, 0, zg - ws / 2]));
      const g2 = keep(g1.rotate([0, 0, 180]));
      fem = keep(fem.subtract(g1));
      fem = keep(fem.subtract(g2));
      pieces.push({ suffix: '_A', soup: join([pieceA], [male]) });
      pieces.push({ suffix: '_B', soup: join([pieceB], [fem]) });
      tips.push(`Twist-lock: push the two pieces together inside the hand, then twist one against the other until it stops (a bit under a quarter turn). It only turns one way, and once turned it can’t be pulled apart. The lock sits ${zl.toFixed(1)} mm from end A.`);
    }
    return { body: bodyOut, pieces, notes, tips, loose, fragments };
  } finally {
    for (const m of del) { try { m.delete(); } catch { /* already gone */ } }
  }
}

// ------------------------------------------------------------------ your own hardware: dowel rods and nuts
/** Standard dowel rod sizes (mm across). */
export const DOWELS = [3, 4, 5, 6, 8, 10, 12, 15, 16, 18, 20, 22, 25, 30];
/** Metric hex nuts (ISO 4032): s = across the flats, m = thickness, clr = bolt clearance hole (all mm). */
export const NUTS = {
  M2: { s: 4, m: 1.6, clr: 2.4 }, 'M2.5': { s: 5, m: 2, clr: 2.9 }, M3: { s: 5.5, m: 2.4, clr: 3.4 }, M4: { s: 7, m: 3.2, clr: 4.5 },
  M5: { s: 8, m: 4.7, clr: 5.5 }, M6: { s: 10, m: 5.2, clr: 6.6 }, M8: { s: 13, m: 6.8, clr: 9 }, M10: { s: 16, m: 8.4, clr: 11 },
  M12: { s: 18, m: 10.8, clr: 13.5 }, M14: { s: 21, m: 12.8, clr: 15.5 }, M16: { s: 24, m: 14.8, clr: 17.5 },
};

/**
 * Frame of one hardware hole: local z runs into the model along h.dir from the clicked point h.P, local x is h.side
 * (the way a nut's slot opens). M takes local points to the model.
 */
export function hardwareFrame(h) {
  const z = new THREE.Vector3(...h.dir).normalize();
  let x = h.side ? new THREE.Vector3(...h.side) : new THREE.Vector3(Math.abs(z.x) < 0.9 ? 1 : 0, Math.abs(z.x) < 0.9 ? 0 : 1, 0);
  x.addScaledVector(z, -x.dot(z)).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(new THREE.Vector3(...h.P));
}

/**
 * The simple solids that make one hardware hole, in its own frame (see hardwareFrame).
 *  role 'cut' = removed from the model, 'slot' = removed too (the side slot a nut slides in by),
 *  'plug' = the slot piece kept as its own part, to glue back in once the nut is in.
 *  shape: { k: 'cyl', r, z0, z1 } | { k: 'hex', r (to a corner), z0, z1 } | { k: 'box', x0, x1, y0, y1, z0, z1 }
 */
export function hardwarePrims(h) {
  const g = Math.max(h.gap || 0, 0);
  const reach = h.reach || 1000;
  const out = [];
  if (h.type === 'dowel') {
    const R = h.d / 2 + g;
    out.push({ role: 'cut', k: 'cyl', r: R, z0: -(Math.min(R, 10) + 2), z1: h.through ? reach : Math.max(h.depth, 1) });
    return out;
  }
  if (h.type === 'box') {
    const x = h.w / 2, y = h.l / 2, top = -(Math.min(Math.hypot(x, y) + g, 10) + 2), z1 = h.through ? reach : Math.max(h.depth, 0.1);
    out.push({ role: 'cut', k: 'box', x0: -x - g, x1: x + g, y0: -y - g, y1: y + g, z0: top, z1 });
    if (h.keep) out.push({ role: 'plug', k: 'box', x0: -x, x1: x, y0: -y, y1: y, z0: top, z1 });
    return out;
  }
  const n = NUTS[h.nut] || NUTS.M5;
  const s = n.s + 2 * g, rc = s / Math.sqrt(3), m = n.m + 2 * g;
  const z0 = Math.max(h.nutDepth, 0), z1 = z0 + m;
  out.push({ role: 'cut', k: 'hex', r: rc, z0: h.insert === 'straight' ? -(rc + 2) : z0, z1 });
  if (h.insert === 'side') {
    const L = h.slotLen || reach;
    out.push({ role: 'slot', k: 'box', x0: 0, x1: L, y0: -s / 2, y1: s / 2, z0, z1 });
    if (h.plug) out.push({ role: 'plug', k: 'box', x0: 0, x1: L, y0: -s / 2 + g, y1: s / 2 - g, z0: z0 + g, z1: z1 - g });
  }
  const rb = n.clr / 2 + g / 2;
  if (h.bolt === 'in') out.push({ role: 'cut', k: 'cyl', r: rb, z0: -(rb + 2), z1: z1 + Math.max(h.past || 0, 0) });
  else if (h.bolt === 'through') out.push({ role: 'cut', k: 'cyl', r: rb, z0: -(rb + 2), z1: reach });
  return out;
}

function primManifold(wasm, p, M) {
  let m;
  if (p.k === 'box') m = wasm.Manifold.cube([p.x1 - p.x0, p.y1 - p.y0, p.z1 - p.z0], false).translate([p.x0, p.y0, p.z0]);
  else m = wasm.Manifold.cylinder(Math.max(p.z1 - p.z0, 0.01), p.r, p.r, p.k === 'hex' ? 6 : Math.max(24, Math.min(96, Math.round(p.r * 12))), false).translate([0, 0, p.z0]);
  const t = m.transform(M.elements);
  m.delete();
  return t;
}
// ---- a cut-out in the shape of the user's own file (a stand, a badge, a magnet holder…)
/**
 * Triangle soup -> { man, size }: one solid centred on its middle, ready to cut with. Loose shells are joined first, so
 * overlapping pieces count as one and a closed hollow inside is filled in (the hole must fit the outside of the object).
 * Throws when the mesh isn't closed.
 */
export async function shapeFromSoup(soup) {
  const wasm = await getManifold();
  const comps = splitComponents(soup);
  let man;
  if (comps.length > 1 && comps.length <= 400) {
    const ms = [];
    try {
      for (const c of comps) ms.push(soupToManifold(wasm, c.soup));
      man = wasm.Manifold.union(ms);
    } finally { for (const m of ms) m.delete(); }
  } else man = soupToManifold(wasm, soup);
  const b = man.boundingBox(), size = [0, 1, 2].map((i) => b.max[i] - b.min[i]);
  if (man.isEmpty() || Math.min(...size) < 1e-4) { man.delete(); throw new Error('not a closed solid (it is flat)'); }
  const c = man.translate([0, 1, 2].map((i) => -(b.max[i] + b.min[i]) / 2));
  man.delete();
  return { man: c, size };
}

/** A solid made g bigger on every side (by joining copies shifted g every way). The caller deletes it; m is left alone. */
function growSolid(wasm, m, g) {
  const base = m.simplify(Math.min(0.02, g / 8));
  const few = base.numTri() > 12000; // a very fine mesh: fewer copies, so it doesn't take ages
  const list = [base];
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
    const n = Math.abs(x) + Math.abs(y) + Math.abs(z);
    if (!n || (few && n === 2)) continue;
    const k = g / Math.sqrt(n);
    list.push(base.translate([x * k, y * k, z * k]));
  }
  const u = wasm.Manifold.union(list);
  for (const t of list) t.delete();
  return u;
}

/** Local frame of a shape that goes in with its side `lead` (a unit axis of the file) first: that side is +z. */
function leadFrame(lead) {
  const z = new THREE.Vector3(...lead);
  const x = new THREE.Vector3(Math.abs(z.x) < 0.8 ? 1 : 0, Math.abs(z.x) < 0.8 ? 0 : 1, 0);
  return new THREE.Matrix4().makeBasis(x, new THREE.Vector3().crossVectors(z, x), z);
}
/** The shape's size along its own way in. */
export const shapeHeight = (h) => Math.abs(h.size[0] * h.lead[0]) + Math.abs(h.size[1] * h.lead[1]) + Math.abs(h.size[2] * h.lead[2]);

/**
 * The user's shape in the hole's frame, scaled to h.size, its leading side h.sink below the surface (z = 0), grown by gap.
 * h.straight: everything under the surface gets the outline of the part that goes in, all the way up, so it can slide in.
 */
function shapeLocal(wasm, h, gap) {
  const del = [], keep = (m) => { del.push(m); return m; };
  try {
    const s = keep(h.shape.man.scale(h.size.map((v, i) => v / h.shape.size[i])));
    let m = keep(s.transform(leadFrame(h.lead).invert().setPosition(0, 0, h.sink - shapeHeight(h) / 2).elements));
    if (h.straight) {
      const under = keep(m.trimByPlane([0, 0, 1], 0));
      if (!under.isEmpty()) {
        let out = keep(under.project());
        const b = out.bounds(), top = -(Math.min(Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1]) / 2, 10) + 2);
        if (gap > 0) out = keep(out.offset(gap, 'Round', 2, 32));
        const core = keep(keep(out.extrude(h.sink + gap - top)).translate([0, 0, top]));
        if (gap > 0) m = keep(growSolid(wasm, m, gap));
        return m.add(core);
      }
    }
    return gap > 0 ? growSolid(wasm, m, gap) : m.translate([0, 0, 0]);
  } finally { for (const m of del) m.delete(); }
}

/** Is some of the part that goes in wider further down than nearer the surface? Then it can't slide straight in. */
export function shapeUndercut(h) {
  if (!wasmSync || h.sink <= 0) return false;
  const m = shapeLocal(wasmSync, { ...h, straight: false }, 0);
  const n = 12, top = Math.max(0, h.sink - shapeHeight(h));
  let below = null, bad = top > 0.05; // buried: closed over at the top
  try {
    for (let i = 0; i < n && !bad; i++) {
      const c = m.slice(h.sink - ((h.sink - top) * (i + 0.5)) / n);
      if (below) {
        const over = below.subtract(c);
        bad = over.area() > Math.max(0.05, below.area() * 0.01);
        over.delete();
        const u = below.add(c); below.delete(); c.delete(); below = u;
      } else below = c;
    }
  } finally { below?.delete(); m.delete(); }
  return bad;
}

const unionAll = (wasm, list) => (list.length === 1 ? list[0] : wasm.Manifold.union(list));

/** The solids of one hole in model space: { cut, holes (cut without the slot), plug | null }. The caller deletes them. */
export function hardwareSolids(wasm, h, draft = false) {
  const M = hardwareFrame(h);
  if (h.type === 'lego') { const l = legoSolids(wasm, h, M.elements); return { ...l, holes: null, plug: null }; }
  if (h.type === 'shape') { // a draft (the live preview) leaves the gap out: too slow while dragging
    const put = (gap) => { const l = shapeLocal(wasm, h, gap), t = l.transform(M.elements); l.delete(); return t; };
    const g = draft ? 0 : Math.max(h.gap || 0, 0);
    return { cut: put(g), holes: put(g), plug: h.keep && !draft ? put(0) : null };
  }
  const prims = hardwarePrims(h);
  const build = (roles) => {
    const ms = prims.filter((p) => roles.includes(p.role)).map((p) => primManifold(wasm, p, M));
    if (!ms.length) return null;
    const u = unionAll(wasm, ms);
    if (ms.length > 1) for (const m of ms) m.delete();
    return u;
  };
  return { cut: build(['cut', 'slot']), holes: build(['cut']), plug: build(['plug']) };
}

/** Preview of one hole (triangle soups in model space), or null while the boolean engine is still loading. */
export function hardwarePreview(h) {
  if (!wasmSync) return null;
  const sol = hardwareSolids(wasmSync, h, true);
  const res = { cut: sol.cut ? manifoldToSoup(sol.cut) : null, plug: sol.plug && h.type === 'nut' ? manifoldToSoup(sol.plug) : null, add: sol.add ? manifoldToSoup(sol.add) : null };
  for (const m of Object.values(sol)) m?.delete();
  return res;
}

/**
 * Cut dowel, nut, square and own-shape holes into the parts. Each hole is cut into every part it reaches; a nut slid in from
 * the side also gives back the slot piece (from the part it sits in) as a plug, and so does a cut-out set to keep its piece.
 * Returns { parts (same order), plugs: [{ item, soup }], notes, loose }.
 */
export async function cutHardware(parts, items, say = async () => {}) {
  const wasm = await getManifold();
  const del = [];
  const keep = (m) => { if (m) del.push(m); return m; };
  const notes = [];
  let loose = false;
  try {
    await say('Cutting the holes…');
    const sols = items.map((h) => { const s = hardwareSolids(wasm, h); for (const m of Object.values(s)) keep(m); return s; });
    const boxOf = (s) => { // everything a hole touches: what it cuts and (Lego) what it adds
      const bs = [s.trim, s.add, s.cut].filter(Boolean).map((m) => m.boundingBox());
      return { min: [0, 1, 2].map((k) => Math.min(...bs.map((b) => b.min[k]))), max: [0, 1, 2].map((k) => Math.max(...bs.map((b) => b.max[k]))) };
    };
    const cutBoxes = sols.map(boxOf);
    const solids = (m) => { const ps = m.decompose(); let n = 0; for (const q of ps) { if (q.volume() > 1e-3) n++; q.delete(); } return n; };
    const overlaps = (bb, b) => bb.min.x <= b.max[0] && bb.max.x >= b.min[0] && bb.min.y <= b.max[1] && bb.max.y >= b.min[1] && bb.min.z <= b.max[2] && bb.max.z >= b.min[2];
    const out = parts.slice();
    let touched = 0;
    for (let i = 0; i < parts.length; i++) {
      const bb = soupBox(parts[i]);
      const hit = sols.map((s, j) => j).filter((j) => overlaps(bb, cutBoxes[j]) || (sols[j].add && items[j].part === i));
      if (!hit.length) continue;
      await say(`Cutting the holes… (part ${i + 1} of ${parts.length})`);
      const before = parts[i].length;
      try {
        const pm = keep(soupToManifold(wasm, parts[i]));
        const all = (l) => (l.length ? keep(unionAll(wasm, l.map((m) => keep(m.translate([0, 0, 0]))))) : null);
        const trims = all(hit.map((j) => sols[j].trim).filter(Boolean)), cutter = all(hit.map((j) => sols[j].cut).filter(Boolean));
        const adds = hit.filter((j) => sols[j].add && items[j].part === i);
        let res = trims ? keep(pm.subtract(trims)) : pm;
        const n0 = adds.length ? solids(res) : 0;
        if (adds.length) res = keep(res.add(all(adds.map((j) => sols[j].add))));
        if (adds.length && solids(res) > n0) notes.push('A Lego piece doesn’t touch the model, so it is loose. Undo and move it in until it does.');
        if (cutter) res = keep(res.subtract(cutter));
        const vb = pm.volume(), va = res.volume();
        if (adds.length || va < vb - 1e-6) touched++;
        if (hit.some((j) => items[j].type === 'box' || items[j].type === 'shape' || (items[j].type === 'lego' && items[j].kind === 'block' && items[j].way === 'in'))) { // a big cut-out can slice a part in two
          const more = solids(res) - solids(pm);
          if (more > 0) notes.push(`${parts.length > 1 ? `Part ${i + 1}` : 'The model'} is now in ${more + 1} loose pieces: the cut-out went right across it. Undo and make it smaller or less deep if you didn’t want that.`);
        }
        out[i] = manifoldToSoup(res);
      } catch (e) {
        console.warn('hardware cut: part is not a closed solid, using the looser method', e);
        loose = true;
        let s = parts[i];
        const less = (m) => { if (!m) return; const cs = manifoldToSoup(m), cb = soupBox(cs); s = subtractLoose(s, cs, cb, cb.getSize(new THREE.Vector3()).length() * 0.1, 1e-6); };
        for (const j of hit) less(sols[j].trim);
        const cuts = hit.map((j) => sols[j].cut).filter(Boolean);
        for (const m of cuts) less(m);
        for (const j of hit) if (sols[j].add && items[j].part === i) { // laid over the part (slicers join them), with its own holes already out of it
          s = soupConcat([s, manifoldToSoup(cuts.length ? keep(sols[j].add.subtract(keep(unionAll(wasm, cuts.map((m) => keep(m.translate([0, 0, 0]))))))) : sols[j].add)]);
        }
        if (s.length !== before) touched++;
        out[i] = s;
      }
    }
    if (loose) notes.push('A part has open or doubled edges, so its holes were cut with the looser method. Look at them closely before printing (Repair model first gives a cleaner cut).');
    if (!touched) notes.push('None of the holes reached the model. Check where they are.');

    // the slot pieces, kept to glue back in once the nut is in
    const plugs = [];
    for (let j = 0; j < items.length; j++) {
      if (!sols[j].plug) continue;
      const src = parts[items[j].part] || parts[0];
      try {
        const pm = keep(soupToManifold(wasm, src));
        // a slot piece leaves room for its own nut and bolt; a kept cut-out only for the other holes
        const holes = sols.filter((s, k) => k !== j || items[j].type === 'nut').map((s) => s.holes).filter(Boolean);
        let piece = keep(pm.intersect(sols[j].plug));
        for (const o of holes) piece = keep(piece.subtract(o));
        if (items[j].type !== 'nut' && piece.volume() < 0.01) { notes.push(`Cut-out ${j + 1}: nothing was left to keep as a piece.`); continue; }
        if (items[j].type === 'nut' && piece.volume() < 0.5) { notes.push(`Nut ${j + 1}: the slot runs out of the model straight away, so there is no piece to glue back.`); continue; }
        plugs.push({ item: j, soup: manifoldToSoup(piece) });
      } catch (e) {
        console.warn('plug: part is not a closed solid', e);
        notes.push(items[j].type === 'nut' ? `Nut ${j + 1}: the part isn’t a clean closed solid, so the slot piece couldn’t be kept. Glue the slot shut instead, or Repair model and cut again.` : `Cut-out ${j + 1}: the part isn’t a clean closed solid, so the piece couldn’t be kept. Undo, press Repair model and cut again.`);
      }
    }
    return { parts: out, plugs, notes, loose };
  } finally {
    for (const m of del) { try { m.delete(); } catch { /* already gone */ } }
  }
}
