// Reads VRML (.wrl / .wrz): VRML97 ("#VRML V2.0") and the older VRML 1.0 ("#VRML V1.0").
// Only the shapes are used (colours, materials and textures are ignored on purpose).
// Returns one merged triangle soup (Float32Array of xyz triples) in file coordinates.
import * as THREE from 'three';

// ---------------------------------------------------------------- tokenizer
class Lex {
  constructor(s) {
    this.s = s;
    this.pos = 0;
    this.re = /(?:\s|,|#[^\n\r]*)*(?:("(?:[^"\\]|\\.)*")|([{}[\]])|([^\s,{}[\]"#]+))/y;
    this.buf = [];
  }
  fill(n) {
    while (this.buf.length <= n) {
      this.re.lastIndex = this.pos;
      const m = this.re.exec(this.s);
      if (!m) { this.buf.push(null); this.pos = this.s.length; continue; }
      this.pos = this.re.lastIndex;
      this.buf.push(m[1] ?? m[2] ?? m[3]);
    }
  }
  peek(n = 0) { this.fill(n); return this.buf[n]; }
  next() { this.fill(0); return this.buf.shift(); }
}
const isNum = (t) => t != null && /^[-+]?(?:\d|\.\d)/.test(t);

// ---------------------------------------------------------------- parser → node tree
function parseNode(lx, defs) {
  let t = lx.next();
  let def = null;
  if (t === 'DEF') { def = lx.next(); t = lx.next(); }
  if (t === 'USE') return defs.get(lx.next()) || null;
  if (t === 'NULL') return null;
  const node = { type: t, fields: {}, children: [] };
  if (def) defs.set(def, node);
  if (lx.peek() === '{') { lx.next(); parseBody(lx, node, defs); }
  return node;
}

const looksLikeNode = (lx) => { const t = lx.peek(); return t === 'DEF' || t === 'USE' || t === 'NULL' || lx.peek(1) === '{'; };

function parseBody(lx, node, defs) {
  for (;;) {
    const t = lx.peek();
    if (t === null) return;
    if (t === '}') { lx.next(); return; }
    if (looksLikeNode(lx)) { const c = parseNode(lx, defs); if (c) node.children.push(c); continue; }
    if (t === 'ROUTE') { for (let i = 0; i < 4; i++) lx.next(); continue; }
    lx.next();
    node.fields[t] = parseValue(lx, defs);
  }
}

function parseValue(lx, defs) {
  const t = lx.peek();
  if (t === '[') {
    lx.next();
    const arr = [];
    for (;;) {
      const p = lx.peek();
      if (p === null) break;
      if (p === ']') { lx.next(); break; }
      if (looksLikeNode(lx)) { const n = parseNode(lx, defs); if (n) arr.push(n); }
      else { const v = lx.next(); arr.push(isNum(v) ? parseFloat(v) : v); }
    }
    return arr;
  }
  if (t === '}' || t === null) return null;
  if (looksLikeNode(lx)) return parseNode(lx, defs);
  const vals = [];
  while (isNum(lx.peek())) vals.push(parseFloat(lx.next()));
  if (vals.length) return vals;
  return lx.next();
}

function skipBlock(lx) { // skip one [...] or {...} group
  const open = lx.peek();
  if (open !== '[' && open !== '{') return;
  let depth = 0;
  do {
    const t = lx.next();
    if (t === '[' || t === '{') depth++;
    else if (t === ']' || t === '}') depth--;
  } while (depth > 0 && lx.peek() !== null);
}

function parseFile(text) {
  const lx = new Lex(text);
  const defs = new Map();
  const roots = [];
  while (lx.peek() !== null) {
    const t = lx.peek();
    if (t === 'PROTO') { lx.next(); lx.next(); skipBlock(lx); skipBlock(lx); }
    else if (t === 'EXTERNPROTO') { lx.next(); lx.next(); skipBlock(lx); if (lx.peek() === '[') skipBlock(lx); else lx.next(); }
    else if (t === 'ROUTE') { for (let i = 0; i < 4; i++) lx.next(); }
    else if (looksLikeNode(lx)) { const n = parseNode(lx, defs); if (n) roots.push(n); }
    else lx.next();
  }
  return roots;
}

// ---------------------------------------------------------------- geometry
const asNodes = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && x.type) : v && typeof v === 'object' && v.type ? [v] : []);
const nums = (v) => (Array.isArray(v) ? v : []);

function rotation(r) {
  if (!r || r.length < 4) return new THREE.Matrix4();
  const a = new THREE.Vector3(r[0], r[1], r[2]);
  if (a.lengthSq() < 1e-12) return new THREE.Matrix4();
  return new THREE.Matrix4().makeRotationAxis(a.normalize(), r[3]);
}
const vec = (v, d) => (Array.isArray(v) && v.length >= 3 ? v : d);

/** Matrix of a VRML Transform (v2) / Transform (v1, with scaleFactor). */
function localMatrix(f) {
  const T = vec(f.translation, [0, 0, 0]);
  const C = vec(f.center, [0, 0, 0]);
  const Sc = vec(f.scale ?? f.scaleFactor, [1, 1, 1]);
  const m = new THREE.Matrix4().makeTranslation(T[0], T[1], T[2]);
  m.multiply(new THREE.Matrix4().makeTranslation(C[0], C[1], C[2]));
  m.multiply(rotation(f.rotation));
  const so = rotation(f.scaleOrientation);
  m.multiply(so).multiply(new THREE.Matrix4().makeScale(Sc[0], Sc[1], Sc[2])).multiply(so.clone().invert());
  m.multiply(new THREE.Matrix4().makeTranslation(-C[0], -C[1], -C[2]));
  return m;
}

function Out() { return { chunks: [], total: 0 }; }
function pushChunk(out, arr, n) { if (n) { out.chunks.push(arr.subarray(0, n)); out.total += n; } }

/** Triangles from a point list + index list ("-1" ends a face). */
function addFaces(out, pts, idx, M, ccw) {
  const np = Math.floor(pts.length / 3);
  if (!np || !idx.length) return;
  const P = new Float32Array(np * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < np; i++) {
    v.set(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]).applyMatrix4(M);
    P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z;
  }
  const flip = (M.determinant() < 0) !== (ccw === false);
  const buf = new Float32Array(idx.length * 9);
  let n = 0;
  const tri = (a, b, c) => {
    if (flip) [b, c] = [c, b];
    for (const i of [a, b, c]) { buf[n++] = P[i * 3]; buf[n++] = P[i * 3 + 1]; buf[n++] = P[i * 3 + 2]; }
  };
  const face = [];
  const flush = () => {
    const k = face.length;
    if (k === 3) tri(face[0], face[1], face[2]);
    else if (k === 4) { tri(face[0], face[1], face[2]); tri(face[0], face[2], face[3]); }
    else if (k > 4) {
      // polygon: flatten along its own normal and let three.js cut it up (handles concave faces)
      let nx = 0, ny = 0, nz = 0;
      for (let i = 0; i < k; i++) {
        const a = face[i] * 3, b = face[(i + 1) % k] * 3;
        nx += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
        ny += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
        nz += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
      }
      const N = new THREE.Vector3(nx, ny, nz);
      let ok = false;
      if (N.lengthSq() > 1e-18) {
        N.normalize();
        const U = Math.abs(N.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
        U.cross(N).normalize();
        const V = N.clone().cross(U);
        const contour = face.map((i) => new THREE.Vector2(P[i * 3] * U.x + P[i * 3 + 1] * U.y + P[i * 3 + 2] * U.z, P[i * 3] * V.x + P[i * 3 + 1] * V.y + P[i * 3 + 2] * V.z));
        let tris = [];
        try { tris = THREE.ShapeUtils.triangulateShape(contour, []); } catch { tris = []; }
        if (tris.length) {
          ok = true;
          for (const [a, b, c] of tris) {
            // keep the face's original winding
            const pa = face[a] * 3, pb = face[b] * 3, pc = face[c] * 3;
            const e1x = P[pb] - P[pa], e1y = P[pb + 1] - P[pa + 1], e1z = P[pb + 2] - P[pa + 2];
            const e2x = P[pc] - P[pa], e2y = P[pc + 1] - P[pa + 1], e2z = P[pc + 2] - P[pa + 2];
            const d = (e1y * e2z - e1z * e2y) * N.x + (e1z * e2x - e1x * e2z) * N.y + (e1x * e2y - e1y * e2x) * N.z;
            if (d >= 0) tri(face[a], face[b], face[c]); else tri(face[a], face[c], face[b]);
          }
        }
      }
      if (!ok) for (let i = 1; i + 1 < k; i++) tri(face[0], face[i], face[i + 1]);
    }
    face.length = 0;
  };
  let bad = false;
  for (let i = 0; i <= idx.length; i++) {
    const x = i < idx.length ? idx[i] : -1;
    if (x < 0) { if (!bad) flush(); face.length = 0; bad = false; }
    else if (x >= np || !Number.isInteger(x)) bad = true;
    else face.push(x);
  }
  pushChunk(out, buf, n);
}

function addMeshGeometry(out, g, M) {
  const pts = Array.from(g.attributes.position.array);
  const idx = [];
  if (g.index) { for (let i = 0; i < g.index.count; i += 3) idx.push(g.index.getX(i), g.index.getX(i + 1), g.index.getX(i + 2), -1); }
  else for (let i = 0; i < pts.length / 3; i += 3) idx.push(i, i + 1, i + 2, -1);
  addFaces(out, pts, idx, M, true);
}

function addGeometryNode(out, g, M) {
  if (!g) return;
  const f = g.fields;
  switch (g.type) {
    case 'IndexedFaceSet': {
      const c = f.coord && f.coord.fields ? f.coord.fields.point : null;
      addFaces(out, nums(c), nums(f.coordIndex), M, f.ccw !== 'FALSE');
      break;
    }
    case 'IndexedTriangleSet': case 'IndexedTriangleFanSet': case 'IndexedTriangleStripSet': {
      const pts = nums(f.coord?.fields?.point);
      const ix = nums(f.index);
      const idx = [];
      if (g.type === 'IndexedTriangleSet') for (let i = 0; i + 2 < ix.length; i += 3) idx.push(ix[i], ix[i + 1], ix[i + 2], -1);
      addFaces(out, pts, idx, M, f.ccw !== 'FALSE');
      break;
    }
    case 'TriangleSet': {
      const pts = nums(f.coord?.fields?.point);
      const idx = [];
      for (let i = 0; i + 2 < pts.length / 3; i += 3) idx.push(i, i + 1, i + 2, -1);
      addFaces(out, pts, idx, M, f.ccw !== 'FALSE');
      break;
    }
    case 'Box': { const s = vec(f.size, [2, 2, 2]); addMeshGeometry(out, new THREE.BoxGeometry(s[0], s[1], s[2]), M); break; }
    case 'Sphere': addMeshGeometry(out, new THREE.SphereGeometry(nums(f.radius)[0] ?? (typeof f.radius === 'number' ? f.radius : 1), 32, 16), M); break;
    case 'Cylinder': addMeshGeometry(out, new THREE.CylinderGeometry(nums(f.radius)[0] ?? 1, nums(f.radius)[0] ?? 1, nums(f.height)[0] ?? 2, 32), M); break;
    case 'Cone': addMeshGeometry(out, new THREE.CylinderGeometry(0, nums(f.bottomRadius)[0] ?? 1, nums(f.height)[0] ?? 2, 32), M); break;
    default: break;
  }
}

// ---- VRML97: scene graph with transforms
const GROUPS = new Set(['Group', 'Transform', 'Anchor', 'Billboard', 'Collision', 'Switch', 'LOD', 'Inline']);
function walk2(n, M, out, depth) {
  if (!n || depth > 200) return;
  if (n.type === 'Shape') { addGeometryNode(out, n.fields.geometry, M); return; }
  if (!GROUPS.has(n.type)) {
    if (n.type.startsWith('Indexed') || n.type.endsWith('Set')) addGeometryNode(out, n, M);
    return;
  }
  let m = M;
  if (n.type === 'Transform') m = M.clone().multiply(localMatrix(n.fields));
  let kids = asNodes(n.fields.children);
  if (n.type === 'Switch') {
    const w = nums(n.fields.whichChoice)[0] ?? -1;
    const choices = asNodes(n.fields.choice);
    kids = w >= 0 && choices[w] ? [choices[w]] : [];
  } else if (n.type === 'LOD') {
    kids = asNodes(n.fields.level).slice(0, 1);
  }
  for (const k of kids) walk2(k, m, out, depth + 1);
  for (const k of n.children) walk2(k, m, out, depth + 1);
}

// ---- VRML 1.0: states flow through the node list
function walk1(list, st, out, depth) {
  if (depth > 200) return;
  for (const n of list) {
    const f = n.fields;
    switch (n.type) {
      case 'Separator': case 'TransformSeparator': walk1(n.children, { M: st.M.clone(), pts: st.pts }, out, depth + 1); break;
      case 'Group': case 'WWWAnchor': case 'Switch': walk1(n.children, st, out, depth + 1); break;
      case 'Coordinate3': st.pts = nums(f.point); break;
      case 'Translation': { const t = vec(f.translation, [0, 0, 0]); st.M.multiply(new THREE.Matrix4().makeTranslation(t[0], t[1], t[2])); break; }
      case 'Rotation': st.M.multiply(rotation(f.rotation)); break;
      case 'Scale': { const s = vec(f.scaleFactor, [1, 1, 1]); st.M.multiply(new THREE.Matrix4().makeScale(s[0], s[1], s[2])); break; }
      case 'Transform': st.M.multiply(localMatrix(f)); break;
      case 'MatrixTransform': { const a = nums(f.matrix); if (a.length >= 16) st.M.multiply(new THREE.Matrix4().fromArray(a)); break; }
      case 'IndexedFaceSet': addFaces(out, st.pts || [], nums(f.coordIndex), st.M, true); break;
      default: break;
    }
  }
}

/** @returns {Float32Array} triangle soup, or an empty array if there was nothing usable */
export function parseVrml(text) {
  const head = text.slice(0, 200);
  const roots = parseFile(text);
  const out = Out();
  const v1 = /#VRML\s+V1/i.test(head) || (!/#VRML\s+V2|#VRML\s+V3/i.test(head) && roots.some((r) => r.type === 'Separator'));
  if (v1) walk1(roots, { M: new THREE.Matrix4(), pts: null }, out, 0);
  else for (const r of roots) walk2(r, new THREE.Matrix4(), out, 0);
  const soup = new Float32Array(out.total);
  let off = 0;
  for (const c of out.chunks) { soup.set(c, off); off += c.length; }
  return soup;
}

/** Bytes of a .wrl or gzipped .wrz → text */
export async function vrmlText(buffer) {
  let bytes = new Uint8Array(buffer);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return new TextDecoder().decode(bytes);
}
