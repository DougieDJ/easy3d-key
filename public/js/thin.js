// Printable check: find walls that are too thin to print, thicken only those, and list the separate pieces of a model.
// Everything here works in millimetres, on the model as it is at its current size.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { geometryFromSoup, splitSolids, splitComponents, soupBox, soupToManifold, getManifold } from './geo.js';

/** Settings of the thickening: grid size and merge tolerance, both as a share of the minimum wall. */
export const TUNE = { grid: 1.3, simp: 0.04, rmin: 0.35 };

/** How far (mm) a wall is measured: anything thicker than this just counts as "thick enough". */
export const REACH = 2;

/** Separate solid pieces of a soup, biggest first (an inner wall stays with the shell around it). */
export function solidsOf(soup) {
  return soup.length ? splitSolids(soup) : [];
}

/**
 * Wall thickness at the middle of every triangle: a ray goes from the triangle straight into the material and the distance to
 * the first surface it meets is the wall thickness there (Infinity = nothing within REACH).
 * Returns { g (welded geometry), tri: Float32Array thickness per triangle, area: Float32Array, total area, volume }.
 */
export function measureSolid(soup, reach = REACH) {
  const g = geometryFromSoup(soup.slice());
  const idx = g.index.array, pos = g.attributes.position.array;
  const nt = idx.length / 3;
  const tri = new Float32Array(nt).fill(Infinity), area = new Float32Array(nt);
  const cen = new Float32Array(nt * 3), nrm = new Float32Array(nt * 3);
  let vol = 0, total = 0;
  for (let t = 0; t < nt; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    area[t] = len / 2; total += len / 2;
    if (len > 1e-12) { nrm[t * 3] = nx / len; nrm[t * 3 + 1] = ny / len; nrm[t * 3 + 2] = nz / len; }
    cen[t * 3] = (pos[a] + pos[b] + pos[c]) / 3; cen[t * 3 + 1] = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3; cen[t * 3 + 2] = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3;
    vol += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1]) - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c]) + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
  }
  vol /= 6;
  // faces point outward, so "into the material" is the opposite way; a file with every face flipped is handled by the sign
  const s = vol >= 0 ? -1 : 1;
  const bvh = new MeshBVH(g, { indirect: true });
  const ray = new THREE.Ray(), eps = 2e-3;
  for (let t = 0; t < nt; t++) {
    if (area[t] < 1e-10) continue;
    const dx = nrm[t * 3] * s, dy = nrm[t * 3 + 1] * s, dz = nrm[t * 3 + 2] * s;
    ray.origin.set(cen[t * 3] + dx * eps, cen[t * 3 + 1] + dy * eps, cen[t * 3 + 2] + dz * eps);
    ray.direction.set(dx, dy, dz);
    // the far side of a wall faces the way the ray goes; a hit on a crease or a sideways face is skipped and the ray goes on
    let travelled = 0;
    for (let k = 0; k < 4; k++) {
      const hit = bvh.raycastFirst(ray, THREE.DoubleSide, 0, reach - travelled);
      if (!hit) break;
      const f = hit.face;
      if (f.normal.x * dx + f.normal.y * dy + f.normal.z * dz > 0.3) { tri[t] = travelled + hit.distance + eps; break; }
      travelled += hit.distance + 1e-3;
      ray.origin.set(ray.origin.x + dx * (hit.distance + 1e-3), ray.origin.y + dy * (hit.distance + 1e-3), ray.origin.z + dz * (hit.distance + 1e-3));
      if (travelled >= reach) break;
    }
  }
  return { g, tri, area, total, volume: Math.abs(vol), sign: s };
}

/** { thinArea, pct (0–100 of the surface), min (thinnest wall, mm) } for a measurement and a minimum wall. */
export function thinStats(m, minT) {
  let thinArea = 0, min = Infinity;
  for (let t = 0; t < m.tri.length; t++) {
    if (m.tri[t] < min) min = m.tri[t];
    if (m.tri[t] < minT) thinArea += m.area[t];
  }
  return { thinArea, pct: m.total > 0 ? (thinArea / m.total) * 100 : 0, min };
}

/** The thin triangles of a measurement as a soup, for painting them red. */
export function thinSoup(m, minT) {
  const idx = m.g.index.array, pos = m.g.attributes.position.array;
  const out = [];
  for (let t = 0; t < m.tri.length; t++) {
    if (!(m.tri[t] < minT)) continue;
    for (let c = 0; c < 3; c++) { const v = idx[t * 3 + c] * 3; out.push(pos[v], pos[v + 1], pos[v + 2]); }
  }
  return new Float32Array(out);
}

// ---- thickening
// Around every thin spot a "skin" is built: the points that are closer to the thin surface than (minT - wall) / 2. Where the wall
// is hairline that skin is exactly as much thicker as is missing, on both sides, so the wall ends up minT thick. The skin is then
// merged into the solid with a boolean union, so thick areas are never touched and nothing can fold or pass through itself.

/** Distance from point (px,py,pz) to triangle (ax..cz), after Ericson, Real-Time Collision Detection. */
export function pointTri(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let qx, qy, qz;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); qx = ax + abx * v; qy = ay + aby * v; qz = az + abz * v; }
      else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); qx = ax + acx * w; qy = ay + acy * w; qz = az + acz * w; }
          else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); qx = bx + (cx - bx) * w; qy = by + (cy - by) * w; qz = bz + (cz - bz) * w; }
            else { const den = 1 / (va + vb + vc), v = vb * den, w = vc * den; qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w; }
          }
        }
      }
    }
  }
  return Math.hypot(px - qx, py - qy, pz - qz);
}

/** Signed volume of a closed triangle soup (positive when the faces point outward). */
function soupVolume(s) {
  let v = 0;
  for (let i = 0; i < s.length; i += 9) {
    v += s[i] * (s[i + 4] * s[i + 8] - s[i + 5] * s[i + 7]) - s[i + 1] * (s[i + 3] * s[i + 8] - s[i + 5] * s[i + 6]) + s[i + 2] * (s[i + 3] * s[i + 7] - s[i + 4] * s[i + 6]);
  }
  return v / 6;
}

/**
 * The union can leave two separate bits of surface touching at (almost) the same point: valid in the boolean's own mesh, but the
 * app welds points that close together, which would turn the touch into an edge shared by 4 faces. Where two bits that are not
 * neighbours sit on the same spot, one of them is moved a few thousandths of a millimetre along its own surface direction.
 */
export function pullApartTouches(mesh) {
  const np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts;
  const nv = vp.length / np;
  const P = (v, k) => vp[v * np + k];
  const L = 1.5e-4, near2 = 8e-5 * 8e-5;
  const cells = new Map();
  const ck = (x, y, z) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0;
  const cell = new Int32Array(nv * 3);
  for (let v = 0; v < nv; v++) {
    const ix = Math.floor(P(v, 0) / L), iy = Math.floor(P(v, 1) / L), iz = Math.floor(P(v, 2) / L);
    cell[v * 3] = ix; cell[v * 3 + 1] = iy; cell[v * 3 + 2] = iz;
    const k = ck(ix, iy, iz), l = cells.get(k);
    if (l) l.push(v); else cells.set(k, [v]);
  }
  // topological neighbours (share a triangle)
  const nb = Array.from({ length: nv }, () => null);
  for (let t = 0; t < tv.length; t += 3) for (let c = 0; c < 3; c++) {
    const a = tv[t + c], b = tv[t + (c + 1) % 3], d = tv[t + (c + 2) % 3];
    (nb[a] || (nb[a] = new Set())).add(b).add(d);
  }
  // vertex normals (area weighted) for the push direction
  const nrm = new Float64Array(nv * 3);
  for (let t = 0; t < tv.length; t += 3) {
    const a = tv[t], b = tv[t + 1], c = tv[t + 2];
    const ux = P(b, 0) - P(a, 0), uy = P(b, 1) - P(a, 1), uz = P(b, 2) - P(a, 2), wx = P(c, 0) - P(a, 0), wy = P(c, 1) - P(a, 1), wz = P(c, 2) - P(a, 2);
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    for (const v of [a, b, c]) { nrm[v * 3] += nx; nrm[v * 3 + 1] += ny; nrm[v * 3 + 2] += nz; }
  }
  const moved = new Uint8Array(nv);
  const out = new Float32Array(vp.length);
  out.set(vp);
  let pulled = 0;
  for (let v = 0; v < nv; v++) {
    if (moved[v]) continue;
    // other vertices on the same spot that are not connected to this one
    const clash = [];
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      const l = cells.get(ck(cell[v * 3] + a, cell[v * 3 + 1] + b, cell[v * 3 + 2] + c));
      if (!l) continue;
      for (const w of l) {
        if (w <= v || moved[w]) continue;
        const dx = P(w, 0) - P(v, 0), dy = P(w, 1) - P(v, 1), dz = P(w, 2) - P(v, 2);
        if (dx * dx + dy * dy + dz * dz <= near2 && !(nb[v] && nb[v].has(w))) clash.push(w);
      }
    }
    for (let k = 0; k < clash.length; k++) {
      const w = clash[k];
      const len = Math.hypot(nrm[w * 3], nrm[w * 3 + 1], nrm[w * 3 + 2]) || 1;
      const d = 3e-4 * (k + 1);
      out[w * np] += (nrm[w * 3] / len) * d; out[w * np + 1] += (nrm[w * 3 + 1] / len) * d; out[w * np + 2] += (nrm[w * 3 + 2] / len) * d;
      moved[w] = 1; pulled++;
    }
  }
  const soup = new Float32Array(tv.length * 3);
  for (let i = 0; i < tv.length; i++) { soup[i * 3] = out[tv[i] * np]; soup[i * 3 + 1] = out[tv[i] * np + 1]; soup[i * 3 + 2] = out[tv[i] * np + 2]; }
  return { soup, pulled };
}

/** The union leaves a few specks and microscopic air pockets next to the skin; drop them, then pull touching bits apart. */
function tidy(manifold, minT) {
  const { soup } = pullApartTouches(manifold.getMesh());
  const comps = splitComponents(soup);
  const limit = minT * minT * minT * 0.05;
  const keep = comps.filter((c) => Math.abs(soupVolume(c.soup)) >= limit || c.tris > 5000).map((c) => c.soup);
  const joined = new Float32Array(keep.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of keep) { joined.set(a, o); o += a.length; }
  return joined;
}

/**
 * Thicken only the thin walls of one solid so they are at least `minT` mm thick.
 * `m` is its measurement (measureSolid). Returns { soup, thinTris } or { error } when the piece is not a closed solid.
 */
export function thickenSolid(wasm, soup, m, minT, say = () => {}) {
  const idx = m.g.index.array, pos = m.g.attributes.position.array;
  const target = minT * 1.12; // aim a little over, because the check counts anything under minT as thin
  const edge = Math.max(minT * TUNE.grid, 0.08);
  const rmin = edge * TUNE.rmin; // a skin thinner than the grid can show would come out as a hairline fin
  const tris = [], rad = [];
  for (let t = 0; t < m.tri.length; t++) {
    if (!(m.tri[t] < minT) || m.area[t] < 1e-10) continue;
    const r = Math.max(rmin, (target - m.tri[t]) / 2);
    for (let c = 0; c < 3; c++) { const v = idx[t * 3 + c] * 3; tris.push(pos[v], pos[v + 1], pos[v + 2]); }
    rad.push(r);
  }
  const nT = rad.length;
  if (!nT) return { soup, thinTris: 0 };
  let solid;
  try { solid = soupToManifold(wasm, soup); } catch (e) { return { error: 'This piece is not a closed solid, so it can’t be thickened safely. Use “Repair model” first.' }; }
  const pad = 0.2 + 3 * edge;
  const cs = Math.max(minT, 0.3);
  // which triangles are near which cell of a coarse grid, so a point only has to look at a few
  const cells = new Map();
  const key = (i, j, k) => (i * 73856093) ^ (j * 19349663) ^ (k * 83492791);
  let rmax = 0;
  for (let t = 0; t < nT; t++) {
    const o = t * 9, r = rad[t] + edge;
    if (rad[t] > rmax) rmax = rad[t];
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let c = 0; c < 3; c++) {
      const x = tris[o + c * 3], y = tris[o + c * 3 + 1], z = tris[o + c * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    for (let i = Math.floor((x0 - r) / cs); i <= Math.floor((x1 + r) / cs); i++)
      for (let j = Math.floor((y0 - r) / cs); j <= Math.floor((y1 + r) / cs); j++)
        for (let k = Math.floor((z0 - r) / cs); k <= Math.floor((z1 + r) / cs); k++) {
          const h = key(i, j, k);
          let l = cells.get(h);
          if (!l) { l = []; cells.set(h, l); }
          l.push(t);
        }
  }
  const sdf = (p) => {
    const x = p[0], y = p[1], z = p[2];
    const l = cells.get(key(Math.floor(x / cs), Math.floor(y / cs), Math.floor(z / cs)));
    if (!l) return -1;
    let best = -1;
    for (let q = 0; q < l.length; q++) {
      const t = l[q], o = t * 9;
      const v = rad[t] - pointTri(x, y, z, tris[o], tris[o + 1], tris[o + 2], tris[o + 3], tris[o + 4], tris[o + 5], tris[o + 6], tris[o + 7], tris[o + 8]);
      if (v > best) best = v;
    }
    return best;
  };
  // one level-set box per ~16 mm tile of thin triangles, each only as big as its triangles
  const TILE = 16, tiles = new Map();
  for (let t = 0; t < nT; t++) {
    const o = t * 9;
    const cx = (tris[o] + tris[o + 3] + tris[o + 6]) / 3, cy = (tris[o + 1] + tris[o + 4] + tris[o + 7]) / 3, cz = (tris[o + 2] + tris[o + 5] + tris[o + 8]) / 3;
    const k = key(Math.floor(cx / TILE), Math.floor(cy / TILE), Math.floor(cz / TILE));
    let b = tiles.get(k);
    if (!b) { b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }; tiles.set(k, b); }
    for (let c = 0; c < 3; c++) for (let d = 0; d < 3; d++) {
      const v = tris[o + c * 3 + d];
      if (v < b.min[d]) b.min[d] = v; if (v > b.max[d]) b.max[d] = v;
    }
  }
  const skins = [];
  for (const b of tiles.values()) {
    const e = rmax + pad;
    const sk = wasm.Manifold.levelSet(sdf, { min: b.min.map((v) => v - e), max: b.max.map((v) => v + e) }, edge);
    if (sk.isEmpty()) sk.delete(); else skins.push(sk);
  }
  if (!skins.length) { solid.delete(); return { soup, thinTris: nT }; }
  const merged = wasm.Manifold.union([solid, ...skins]);
  const simple = merged.simplify(minT * TUNE.simp);
  const out = tidy(simple, minT);
  simple.delete();
  merged.delete(); solid.delete(); skins.forEach((s2) => s2.delete());
  return { soup: out, thinTris: nT };
}

/** Thicken one solid and measure it again: { soup, thinArea, total } or { error }. m (its measurement) may be left out. */
export async function thickenAndMeasure(soup, m, minT) {
  const r = thickenSolid(await getManifold(), soup, m || measureSolid(soup), minT);
  if (r.error) return r;
  const m2 = measureSolid(r.soup);
  return { soup: r.soup, thinArea: thinStats(m2, minT).thinArea, total: m2.total };
}

export { soupBox };
