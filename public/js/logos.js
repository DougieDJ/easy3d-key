// Logos & text: PNG / SVG / typed text -> extruded geometry that sits on (or is cut into) the model surface.
import * as THREE from 'three';
import { rasterize, renderText, buildField, traceToShapes, simplifyClosed } from './trace.js';
import cdt2d from './cdt2d.bundle.js';

export const FONTS = [
  'Helvetica Neue', 'Arial', 'Arial Black', 'Impact', 'Futura', 'Avenir Next', 'Gill Sans', 'Optima',
  'Georgia', 'Times New Roman', 'Didot', 'Baskerville', 'Courier New', 'Menlo', 'Verdana', 'Trebuchet MS',
  'Brush Script MT', 'Marker Felt', 'Chalkboard', 'system-ui',
];

const FACE_NORMALS = {
  top: [0, 0, 1], bottom: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0], left: [-1, 0, 0], right: [1, 0, 0],
};

/** u axis ("text right") for a surface normal: text reads upright when the surface is seen from outside. */
export function frameU(n) {
  const up = Math.abs(n.z) > 0.9 ? new THREE.Vector3(0, n.z > 0 ? 1 : -1, 0) : new THREE.Vector3(0, 0, 1);
  return up.cross(n).normalize();
}

async function fileToRaster(file) {
  const isSvg = /svg/i.test(file.type) || /\.svg$/i.test(file.name);
  if (!isSvg) {
    const bmp = await createImageBitmap(file);
    const r = rasterize(bmp, bmp.width, bmp.height);
    return r;
  }
  const doc = new DOMParser().parseFromString(await file.text(), 'image/svg+xml');
  const svg = doc.documentElement;
  if (svg.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) throw new Error('That doesn’t look like a valid SVG.');
  const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const num = (a) => { const s = svg.getAttribute(a) || ''; return /%/.test(s) ? NaN : parseFloat(s); };
  let w, h;
  if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) { w = vb[2]; h = vb[3]; }
  else if (Number.isFinite(num('width')) && Number.isFinite(num('height'))) { w = num('width'); h = num('height'); }
  else { w = h = 1000; }
  const k = 1600 / Math.max(w, h);
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('width', String(w * k));
  svg.setAttribute('height', String(h * k));
  const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error('The SVG could not be drawn.')); i.src = url; });
    return rasterize(img, w * k, h * k);
  } finally { URL.revokeObjectURL(url); }
}

/**
 * Constrained Delaunay triangulation of the logo outlines (outer loops + holes, even-odd).
 * With `spacing` > 0 the outline is subdivided and evenly spaced interior points are added, giving
 * well-shaped triangles that can bend over a curved surface. spacing = 0: outline points only (flat faces).
 */
function triangulateLoops(loops, spacing) {
  const xs = [], ys = [], edges = [], seen = new Map();
  const add = (x, y) => {
    const k = Math.round(x * 2000) + ',' + Math.round(y * 2000);
    let i = seen.get(k);
    if (i === undefined) { i = xs.length; xs.push(x); ys.push(y); seen.set(k, i); }
    return i;
  };
  const boundaryPts = [];
  for (const loop of loops) {
    const ids = [];
    for (let i = 0; i < loop.length; i++) {
      const [ax, ay] = loop[i], [bx, by] = loop[(i + 1) % loop.length];
      const n = spacing ? Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / spacing)) : 1;
      for (let k = 0; k < n; k++) { const id = add(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n); if (ids[ids.length - 1] !== id) ids.push(id); }
    }
    if (ids[0] === ids[ids.length - 1]) ids.pop();
    for (let i = 0; i < ids.length; i++) { const a = ids[i], b = ids[(i + 1) % ids.length]; if (a !== b) edges.push([a, b]); }
    boundaryPts.push(...ids);
  }
  if (spacing) {
    // even-odd inside test over all loops
    const inside = (x, y) => {
      let c = false;
      for (const loop of loops) {
        for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
          const [xi, yi] = loop[i], [xj, yj] = loop[j];
          if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
        }
      }
      return c;
    };
    // spatial hash of boundary points to keep interior points away from the outline
    const cell = spacing, grid = new Map();
    for (const id of boundaryPts) { const k = Math.floor(xs[id] / cell) + ',' + Math.floor(ys[id] / cell); (grid.get(k) || grid.set(k, []).get(k)).push(id); }
    const minD2 = (0.75 * spacing) ** 2;
    const nearBoundary = (x, y) => {
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const l = grid.get(cx + a + ',' + (cy + b));
        if (l) for (const id of l) { const dx = xs[id] - x, dy = ys[id] - y; if (dx * dx + dy * dy < minD2) return true; }
      }
      return false;
    };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const l of loops) for (const [x, y] of l) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    const rowH = spacing * 0.866;
    for (let r = 0, y = minY + rowH / 2; y < maxY; r++, y += rowH) {
      for (let x = minX + (r % 2 ? spacing / 2 : 0) + spacing / 4; x < maxX; x += spacing) {
        if (inside(x, y) && !nearBoundary(x, y)) add(x, y);
      }
    }
  }
  const points = xs.map((x, i) => [x, ys[i]]);
  const tris = cdt2d(points, edges, { exterior: false });
  return { xs, ys, tris };
}

/**
 * Conforming refinement: split every edge longer than `target` at its midpoint and re-triangulate each triangle
 * consistently (shared edges split the same way, so there are no T-junctions). Repeats until all edges are short.
 */
function refine2d(xs, ys, tris, target, maxTris = 60000) {
  const t2 = target * target, K = 1e7;
  const key = (u, v) => (u < v ? u * K + v : v * K + u);
  for (let pass = 0; pass < 8; pass++) {
    const split = new Map();
    for (const [a, b, c] of tris) {
      for (const [u, v] of [[a, b], [b, c], [c, a]]) {
        const k = key(u, v);
        if (split.has(k)) continue;
        const dx = xs[u] - xs[v], dy = ys[u] - ys[v];
        if (dx * dx + dy * dy > t2) {
          xs.push((xs[u] + xs[v]) / 2); ys.push((ys[u] + ys[v]) / 2);
          split.set(k, xs.length - 1);
        }
      }
    }
    if (!split.size) break;
    const out = [];
    const emit = (a, b, c) => {
      for (const [u, v, w] of [[a, b, c], [b, c, a], [c, a, b]]) {
        const m = split.get(key(u, v));
        if (m !== undefined) { emit(u, m, w); emit(m, v, w); return; }
      }
      out.push([a, b, c]);
    };
    for (const [a, b, c] of tris) emit(a, b, c);
    tris = out;
    if (tris.length > maxTris) break;
  }
  return tris;
}

export class Logos {
  constructor({ world, getModelMesh, onChange }) {
    this.group = new THREE.Group();
    world.add(this.group);
    this.getModelMesh = getModelMesh;
    this.onChange = onChange || (() => {});
    this.items = [];
    this.selected = null;
    this.uid = 0;
  }

  // ------------------------------------------------------------ creation
  _make(kind, name) {
    return {
      id: ++this.uid, kind, name, raster: null, field: null, shapes: null, source: 'auto', threshold: 0.5,
      text: { content: 'Your text', font: 'Helvetica Neue', bold: true, italic: false },
      width: 20, height: 20, lock: true, mirror: false, mode: 'raised', depth: 1, spin: 0,
      frame: { pos: new THREE.Vector3(), n: new THREE.Vector3(0, 0, 1), u: new THREE.Vector3(1, 0, 0) },
      mesh: null,
    };
  }

  async addImage(file, defaultWidth) {
    const it = this._make('image', file.name.replace(/\.[^.]+$/, ''));
    it.raster = await fileToRaster(file);
    this._retrace(it);
    if (!it.shapes) {
      // auto mode found nothing – try the other interpretations before giving up
      for (const s of ['dark', 'light', 'alpha']) { it.source = s; this._retrace(it); if (it.shapes) break; }
    }
    if (!it.shapes) throw new Error('No shapes were found in that image.');
    return this._finishAdd(it, defaultWidth);
  }

  addText(defaultWidth) {
    const it = this._make('text', 'Text');
    this.refreshText(it);
    return this._finishAdd(it, defaultWidth);
  }

  _finishAdd(it, defaultWidth) {
    it.width = defaultWidth;
    it.height = defaultWidth * it.shapes.aspect;
    this.items.push(it);
    this.selected = it;
    return it;
  }

  refreshText(it) {
    const t = it.text;
    it.name = (t.content || '').split('\n')[0].slice(0, 24) || 'Text';
    const fam = t.font.includes(' ') ? `"${t.font}"` : t.font;
    it.raster = renderText(t.content, `${fam}, sans-serif`, t.bold, t.italic);
    it.source = 'alpha';
    const prevAspect = it.shapes ? it.shapes.aspect : null;
    this._retrace(it);
    if (it.shapes && prevAspect && it.lock) it.height = it.width * it.shapes.aspect;
  }

  _retrace(it) {
    it.field = buildField(it.raster, it.source);
    it.shapes = traceToShapes(it.field, it.threshold);
    return !!it.shapes;
  }

  retrace(it) {
    const ok = this._retrace(it);
    if (ok && it.lock) it.height = it.width * it.shapes.aspect;
    return ok;
  }

  remove(it) {
    this._dispose(it);
    this.items = this.items.filter((x) => x !== it);
    if (this.selected === it) this.selected = this.items[this.items.length - 1] || null;
    this.onChange();
  }

  clear() {
    this.items.forEach((i) => this._dispose(i));
    this.items = [];
    this.selected = null;
  }

  _dispose(it) {
    if (it.mesh) { this.group.remove(it.mesh); it.mesh.geometry.dispose(); it.mesh.material.dispose(); it.mesh = null; }
  }

  // ------------------------------------------------------------ placement
  setFrame(it, point, normal) {
    it.frame.pos.copy(point);
    it.frame.n.copy(normal).normalize();
    it.frame.u.copy(frameU(it.frame.n));
  }

  snapToFace(it, face, bounds) {
    const n = new THREE.Vector3(...FACE_NORMALS[face]);
    const c = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const model = this.getModelMesh();
    let pos = null;
    if (model) {
      const far = size.length();
      const rc = new THREE.Raycaster();
      rc.firstHitOnly = true;
      rc.set(c.clone().addScaledVector(n, far), n.clone().negate());
      const hit = rc.intersectObject(model, false)[0];
      if (hit) pos = hit.point.clone();
    }
    if (!pos) {
      pos = c.clone();
      const ax = Math.abs(n.x) ? 'x' : Math.abs(n.y) ? 'y' : 'z';
      pos[ax] = n[ax] > 0 ? bounds.max[ax] : bounds.min[ax];
    }
    it.frame.pos.copy(pos);
    it.frame.n.copy(n);
    it.frame.u.copy(frameU(n));
  }

  /** The model was rotated/scaled: carry every logo along with it. */
  applyTransform(M) {
    const nm = new THREE.Matrix3().getNormalMatrix(M);
    for (const it of this.items) {
      const f = it.frame;
      f.pos.applyMatrix4(M);
      f.n.applyMatrix3(nm).normalize();
      f.u.transformDirection(M);
      f.u.addScaledVector(f.n, -f.u.dot(f.n)).normalize();
    }
  }

  // ------------------------------------------------------------ geometry
  _basis(it) {
    const { n, u } = it.frame;
    const v = new THREE.Vector3().crossVectors(n, u);
    const a = (it.spin * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const u2 = u.clone().multiplyScalar(c).addScaledVector(v, s);
    const v2 = v.clone().multiplyScalar(c).addScaledVector(u, -s);
    return { u2, v2, n };
  }

  /** Cheap refresh while dragging / spinning: re-project the cached outline onto the surface. */
  updateMatrix(it) { this.rebuild(it, true); }

  /** How far the real surface is above/below the logo plane, sampled across the logo's footprint. */
  _surfaceRange(it, basis) {
    const model = this.getModelMesh();
    if (!model) return [0, 0];
    const W = it.width, H = it.height, big = Math.max(W, H);
    // Only follow gentle curvature: ignore anything further than this from the logo plane,
    // so a neighbouring wall or step can't stretch the logo into a huge block.
    const lim = Math.max(2, 0.2 * big), off = lim + 1;
    const rc = new THREE.Raycaster();
    rc.firstHitOnly = true;
    rc.far = off + lim;
    const ds = [];
    const N = 7;
    const o = new THREE.Vector3(), dir = basis.n.clone().negate();
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      const x = (i / (N - 1) - 0.5) * W, y = (j / (N - 1) - 0.5) * H;
      o.copy(it.frame.pos).addScaledVector(basis.u2, x).addScaledVector(basis.v2, y).addScaledVector(basis.n, off);
      rc.set(o, dir);
      const hit = rc.intersectObject(model, false)[0];
      if (hit) { const d = off - hit.distance; if (Math.abs(d) <= lim) ds.push(d); }
    }
    if (!ds.length) return [0, 0];
    return [Math.min(...ds), Math.max(...ds)];
  }

  /** 2D outline mesh of the logo (in mm, centred), refined so it can bend over a curved surface. Cached. */
  _mesh2d(it, curved) {
    const key = [it.width, it.height, it.mirror, curved].join('|');
    if (it.m2d && it.m2d.shapes === it.shapes && it.m2d.key === key) return it.m2d;
    const sx = it.width, sy = it.height / it.shapes.aspect;
    // outlines come from a ~1200px trace: thin them out to 0.04 mm, far below printer resolution
    const eps = 0.04 / it.width;
    const mkPts = (arr) => simplifyClosed(arr, eps).map(([x, y]) => [(it.mirror ? -x : x) * sx, y * sy]);
    const loops = [];
    for (const s of it.shapes.shapes) { loops.push(mkPts(s.outer)); for (const h of s.holes) loops.push(mkPts(h)); }
    let xs = [], ys = [], tris = null;
    try {
      ({ xs, ys, tris } = triangulateLoops(loops, curved ? Math.max(0.4, Math.max(it.width, it.height) / 45) : 0));
    } catch (err) {
      console.warn('CDT failed, falling back to ear clipping', err);
      tris = null;
    }
    if (!tris || !tris.length) {
      // fallback: plain ear-clipping of the outline (then split long edges so it can still bend)
      const shapes = it.shapes.shapes.map((s) => {
        const sh = new THREE.Shape(mkPts(s.outer).map(([x, y]) => new THREE.Vector2(x, y)));
        for (const h of s.holes) sh.holes.push(new THREE.Path(mkPts(h).map(([x, y]) => new THREE.Vector2(x, y))));
        return sh;
      });
      const sg = new THREE.ShapeGeometry(shapes, 1);
      const p = sg.attributes.position;
      xs = []; ys = [];
      for (let i = 0; i < p.count; i++) { xs.push(p.getX(i)); ys.push(p.getY(i)); }
      tris = [];
      const ix = sg.index.array;
      for (let i = 0; i < ix.length; i += 3) tris.push([ix[i], ix[i + 1], ix[i + 2]]);
      sg.dispose();
      if (curved) tris = refine2d(xs, ys, tris, Math.max(0.5, Math.max(it.width, it.height) / 40));
    }
    // make every triangle counter-clockwise (mirroring flips them)
    tris = tris.map(([a, b, c]) => ((xs[b] - xs[a]) * (ys[c] - ys[a]) - (xs[c] - xs[a]) * (ys[b] - ys[a]) < 0 ? [a, c, b] : [a, b, c]));
    // boundary = directed edges that have no opposite edge
    const K = 1e7, dir = new Set();
    for (const [a, b, c] of tris) { dir.add(a * K + b); dir.add(b * K + c); dir.add(c * K + a); }
    const boundary = [];
    for (const [a, b, c] of tris) for (const [u, v] of [[a, b], [b, c], [c, a]]) if (!dir.has(v * K + u)) boundary.push([u, v]);
    it.m2d = { shapes: it.shapes, key, xs, ys, tris, boundary };
    return it.m2d;
  }

  /**
   * Build the logo as a solid that hugs the model's surface: every point of the outline is projected onto the
   * surface, then pushed out (raised: +height) or in (engraved: -depth) along the local surface normal.
   * `fast` re-uses the cached outline (used while dragging).
   */
  _buildGeometry(it, fast) {
    const model = this.getModelMesh();
    const basis = this._basis(it);
    if (!fast || it.curved === undefined) {
      const [dMin, dMax] = this._surfaceRange(it, basis);
      it.curved = dMax - dMin > 0.05;
    }
    const m = this._mesh2d(it, it.curved);
    const nv = m.xs.length;
    const big = Math.max(it.width, it.height);
    const lim = Math.max(2, 0.2 * big), off = lim + 1;
    const rc = new THREE.Raycaster();
    rc.firstHitOnly = true;
    rc.far = off + lim;
    const dir = basis.n.clone().negate();
    const geom = model.geometry;
    const nrmAttr = geom.attributes.normal, posAttr = geom.attributes.position;
    const pts = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), hit = new Uint8Array(nv);
    const o = new THREE.Vector3(), q = new THREE.Vector3(), N = new THREE.Vector3(), tmp = new THREE.Vector3();
    const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), bary = new THREE.Vector3();
    let dSum = 0, dCount = 0;
    const cosSharp = Math.cos((20 * Math.PI) / 180);
    for (let i = 0; i < nv; i++) {
      q.copy(it.frame.pos).addScaledVector(basis.u2, m.xs[i]).addScaledVector(basis.v2, m.ys[i]);
      o.copy(q).addScaledVector(basis.n, off);
      rc.set(o, dir);
      const h = rc.intersectObject(model, false)[0];
      if (h && Math.abs(off - h.distance) <= lim) {
        hit[i] = 1;
        dSum += off - h.distance; dCount++;
        pts[i * 3] = h.point.x; pts[i * 3 + 1] = h.point.y; pts[i * 3 + 2] = h.point.z;
        // smooth surface normal (interpolated across the facets) unless we're on a sharp edge
        const f = h.face;
        N.copy(f.normal);
        if (nrmAttr) {
          A.fromBufferAttribute(posAttr, f.a); B.fromBufferAttribute(posAttr, f.b); C.fromBufferAttribute(posAttr, f.c);
          THREE.Triangle.getBarycoord(h.point, A, B, C, bary);
          tmp.set(0, 0, 0);
          for (const [k, idx] of [[bary.x, f.a], [bary.y, f.b], [bary.z, f.c]]) {
            tmp.x += k * nrmAttr.getX(idx); tmp.y += k * nrmAttr.getY(idx); tmp.z += k * nrmAttr.getZ(idx);
          }
          if (tmp.lengthSq() > 1e-9) { tmp.normalize(); if (tmp.dot(f.normal) > cosSharp) N.copy(tmp); }
        }
        if (N.dot(basis.n) < 0.15) N.lerp(basis.n, 0.5).normalize(); // very steep: don't shoot sideways
        nrm[i * 3] = N.x; nrm[i * 3 + 1] = N.y; nrm[i * 3 + 2] = N.z;
      }
    }
    // points that missed the model (logo hangs over an edge) stay on the average logo plane
    const dFall = dCount ? dSum / dCount : 0;
    for (let i = 0; i < nv; i++) {
      if (hit[i]) continue;
      q.copy(it.frame.pos).addScaledVector(basis.u2, m.xs[i]).addScaledVector(basis.v2, m.ys[i]).addScaledVector(basis.n, dFall);
      pts[i * 3] = q.x; pts[i * 3 + 1] = q.y; pts[i * 3 + 2] = q.z;
      nrm[i * 3] = basis.n.x; nrm[i * 3 + 1] = basis.n.y; nrm[i * 3 + 2] = basis.n.z;
    }

    const raised = it.mode === 'raised';
    const up = raised ? it.depth : 0.4;      // above the surface
    const down = raised ? 0.3 : it.depth;    // below the surface (raised: small overlap so it fuses; engraved: cut depth)
    const pos = new Float32Array(nv * 6);
    for (let i = 0; i < nv; i++) {
      for (let k = 0; k < 3; k++) {
        pos[i * 3 + k] = pts[i * 3 + k] + nrm[i * 3 + k] * up;
        pos[(nv + i) * 3 + k] = pts[i * 3 + k] - nrm[i * 3 + k] * down;
      }
    }
    const idx = [];
    for (const [a, b, c] of m.tris) { idx.push(a, b, c); idx.push(nv + a, nv + c, nv + b); }
    for (const [u, v] of m.boundary) { idx.push(nv + u, nv + v, v); idx.push(nv + u, v, u); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    g.computeBoundingBox();
    return g;
  }

  rebuild(it, fast = false) {
    if (!it.shapes || !this.getModelMesh()) { this._dispose(it); return; }
    const g = this._buildGeometry(it, fast && !!it.mesh);
    if (it.mesh) {
      it.mesh.geometry.dispose();
      it.mesh.geometry = g;
      const col = it.mode === 'raised' ? 0xf2a03d : 0xd94f4f;
      if (it.mesh.material.color.getHex() !== col) it.mesh.material.color.setHex(col);
    } else {
      const mat = new THREE.MeshStandardMaterial({
        color: it.mode === 'raised' ? 0xf2a03d : 0xd94f4f, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide,
        flatShading: true, emissive: 0x000000,
      });
      it.mesh = new THREE.Mesh(g, mat);
      it.mesh.userData.logo = it;
      this.group.add(it.mesh);
    }
    this._paintSelection();
  }

  rebuildAll() { this.items.forEach((i) => this.rebuild(i)); }

  _paintSelection() {
    for (const it of this.items) if (it.mesh) it.mesh.material.emissive.setHex(it === this.selected ? 0x553311 : 0x000000);
  }

  select(it) { this.selected = it; this._paintSelection(); }

  setVisible(v) { this.group.visible = v; }

  /** Box around the raised logos only (engraved ones don't add to the outer size). */
  raisedBox() {
    const box = new THREE.Box3();
    for (const it of this.items) {
      if (it.mode !== 'raised' || !it.mesh) continue;
      it.mesh.updateMatrixWorld(true);
      box.union(new THREE.Box3().setFromObject(it.mesh));
    }
    return box;
  }

  /** Logo shape in world space, ready for CSG / merging. */
  toolGeometry(it) { return it.mesh.geometry.clone(); } // already in world space

  meshes() { return this.items.map((i) => i.mesh).filter(Boolean); }
}
