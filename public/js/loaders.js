// Turns any supported 3D file into ONE merged triangle soup (Float32Array of xyz triples).
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { AMFLoader } from 'three/addons/loaders/AMFLoader.js';
import { USDLoader } from 'three/addons/loaders/USDLoader.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { parseVrml, vrmlText } from './vrml.js';

export const ACCEPTED = ['stl', '3mf', 'amf', 'ply', 'step', 'stp', 'iges', 'igs', 'dxf', 'dwg', 'fbx', 'obj',
  'blend', 'usd', 'usdc', 'usda', 'usdz', 'gltf', 'glb', 'wrl', 'wrz', 'dae', 'abc'];

const extOf = (name) => (name.split('.').pop() || '').toLowerCase();

/** One mesh as a world-space triangle array (or null when it has no triangles). */
function meshSoup(o) {
  if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return null;
  const g = o.geometry;
  const pos = g.attributes.position;
  const idx = g.index;
  const triCount = idx ? idx.count / 3 : pos.count / 3;
  if (!triCount) return null;
  const out = new Float32Array(triCount * 9);
  const m = o.matrixWorld;
  const v = new THREE.Vector3();
  for (let t = 0; t < triCount * 3; t++) {
    const i = idx ? idx.getX(t) : t;
    v.fromBufferAttribute(pos, i).applyMatrix4(m);
    out[t * 3] = v.x; out[t * 3 + 1] = v.y; out[t * 3 + 2] = v.z;
  }
  return out;
}

/** Collect every mesh in an Object3D tree into one world-space triangle array. */
function soupFromObject(root) {
  root.updateMatrixWorld(true);
  const chunks = [];
  let total = 0;
  root.traverse((o) => {
    const out = meshSoup(o);
    if (!out) return;
    chunks.push(out);
    total += out.length;
  });
  return concat(chunks, total);
}

/**
 * The same meshes, but kept apart: one { name, soup } per named object of the file (a glTF mesh made of several
 * primitives, or several meshes sharing one name, count as one object). Returns null unless there are two or more.
 */
function objectsFromRoot(root) {
  root.updateMatrixWorld(true);
  const byName = new Map();
  let n = 0;
  root.traverse((o) => {
    const out = meshSoup(o);
    if (!out) return;
    n++;
    const name = (o.name || (o.parent && o.parent !== root && o.parent.name) || `Object_${n}`).trim() || `Object_${n}`;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(out);
  });
  if (byName.size < 2) return null;
  return [...byName].map(([name, chunks]) => ({ name, soup: concat(chunks, chunks.reduce((t, c) => t + c.length, 0)) }));
}

function soupFromGeometry(g) {
  const o = new THREE.Mesh(g);
  return soupFromObject(o);
}

function concat(chunks, total) {
  const soup = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { soup.set(c, off); off += c.length; }
  return soup;
}

// ---------------------------------------------------------------- STEP / IGES
let occtPromise = null;
function loadOcct() {
  if (occtPromise) return occtPromise;
  occtPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/occt-import-js/dist/occt-import-js.js';
    s.onload = () => {
      /* global occtimportjs */
      occtimportjs({ locateFile: (n) => '/vendor/occt-import-js/dist/' + n }).then(resolve, reject);
    };
    s.onerror = () => reject(new Error('Could not load the STEP/IGES reader.'));
    document.head.appendChild(s);
  });
  return occtPromise;
}

async function loadCad(buffer, ext) {
  const occt = await loadOcct();
  const bytes = new Uint8Array(buffer);
  const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0005, angularDeflection: 0.3 };
  const res = (ext === 'iges' || ext === 'igs') ? occt.ReadIgesFile(bytes, params) : occt.ReadStepFile(bytes, params);
  if (!res || !res.success) throw new Error('The STEP/IGES file could not be read (it may be empty or use unsupported geometry).');
  const chunks = []; let total = 0;
  for (const m of res.meshes) {
    const pos = m.attributes.position.array;
    const idx = m.index.array;
    const out = new Float32Array(idx.length * 3);
    for (let i = 0; i < idx.length; i++) {
      out[i * 3] = pos[idx[i] * 3]; out[i * 3 + 1] = pos[idx[i] * 3 + 1]; out[i * 3 + 2] = pos[idx[i] * 3 + 2];
    }
    chunks.push(out); total += out.length;
  }
  return concat(chunks, total);
}

// ---------------------------------------------------------------- PLY (ascii + binary, any polygon size)
function loadPly(buffer) {
  const bytes = new Uint8Array(buffer);
  let hdrEnd = -1;
  const probe = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 20000)));
  const m = /end_header\r?\n/.exec(probe);
  if (!m) throw new Error('Not a valid PLY file.');
  hdrEnd = m.index + m[0].length;
  const header = probe.slice(0, m.index).split(/\r?\n/);
  let format = 'ascii';
  const elements = [];
  for (const line of header) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'format') format = t[1];
    else if (t[0] === 'element') elements.push({ name: t[1], count: parseInt(t[2], 10), props: [] });
    else if (t[0] === 'property' && elements.length) {
      if (t[1] === 'list') elements[elements.length - 1].props.push({ list: true, cType: t[2], iType: t[3], name: t[4] });
      else elements[elements.length - 1].props.push({ list: false, type: t[1], name: t[2] });
    }
  }
  const SIZE = { char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2, int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
  const dv = new DataView(buffer);
  const little = format === 'binary_little_endian';
  let off = hdrEnd;
  let tokens = null, ti = 0;
  if (format === 'ascii') tokens = new TextDecoder().decode(bytes.subarray(hdrEnd)).split(/\s+/).filter(Boolean);
  const read = (type) => {
    if (tokens) return parseFloat(tokens[ti++]);
    let v;
    switch (type) {
      case 'char': case 'int8': v = dv.getInt8(off); break;
      case 'uchar': case 'uint8': v = dv.getUint8(off); break;
      case 'short': case 'int16': v = dv.getInt16(off, little); break;
      case 'ushort': case 'uint16': v = dv.getUint16(off, little); break;
      case 'int': case 'int32': v = dv.getInt32(off, little); break;
      case 'uint': case 'uint32': v = dv.getUint32(off, little); break;
      case 'float': case 'float32': v = dv.getFloat32(off, little); break;
      default: v = dv.getFloat64(off, little);
    }
    off += SIZE[type];
    return v;
  };
  let verts = null;
  const tris = [];
  for (const el of elements) {
    if (el.name === 'vertex') {
      verts = new Float32Array(el.count * 3);
      for (let i = 0; i < el.count; i++) {
        for (const p of el.props) {
          if (p.list) { const n = read(p.cType); for (let k = 0; k < n; k++) read(p.iType); continue; }
          const v = read(p.type);
          if (p.name === 'x') verts[i * 3] = v; else if (p.name === 'y') verts[i * 3 + 1] = v; else if (p.name === 'z') verts[i * 3 + 2] = v;
        }
      }
    } else if (el.name === 'face') {
      for (let i = 0; i < el.count; i++) {
        for (const p of el.props) {
          if (!p.list) { read(p.type); continue; }
          const n = read(p.cType);
          const ids = [];
          for (let k = 0; k < n; k++) ids.push(read(p.iType));
          if (p.name === 'vertex_indices' || p.name === 'vertex_index') for (let k = 1; k + 1 < ids.length; k++) tris.push(ids[0], ids[k], ids[k + 1]);
        }
      }
    } else {
      for (let i = 0; i < el.count; i++) for (const p of el.props) { if (p.list) { const n = read(p.cType); for (let k = 0; k < n; k++) read(p.iType); } else read(p.type); }
    }
  }
  if (!verts || !tris.length) throw new Error('This PLY has no faces (it may be a point cloud).');
  const out = new Float32Array(tris.length * 3);
  for (let i = 0; i < tris.length; i++) { out[i * 3] = verts[tris[i] * 3]; out[i * 3 + 1] = verts[tris[i] * 3 + 1]; out[i * 3 + 2] = verts[tris[i] * 3 + 2]; }
  return out;
}

// ---------------------------------------------------------------- DXF (3D mesh entities)
function loadDxf(text) {
  const lines = text.split(/\r?\n/);
  const pairs = [];
  for (let i = 0; i + 1 < lines.length; i += 2) pairs.push([parseInt(lines[i].trim(), 10), lines[i + 1].trim()]);
  const tris = [];
  const P = (e, a) => [parseFloat(e[10 + a] ?? 0), parseFloat(e[20 + a] ?? 0), parseFloat(e[30 + a] ?? 0)];
  // group pairs into entities
  const ents = [];
  let cur = null;
  let inEntities = false;
  for (const [code, val] of pairs) {
    if (code === 0) {
      if (val === 'SECTION') { cur = null; continue; }
      if (val === 'ENDSEC') { inEntities = false; cur = null; continue; }
      cur = { type: val, data: {}, list: [] };
      if (inEntities) ents.push(cur);
      continue;
    }
    if (code === 2 && cur === null && val === 'ENTITIES') { inEntities = true; continue; }
    if (cur) { cur.list.push([code, val]); if (!(code in cur.data)) cur.data[code] = val; }
  }
  const pushTri = (a, b, c) => tris.push(...a, ...b, ...c);
  let poly = null;
  for (const e of ents) {
    if (e.type === '3DFACE') {
      const p = [P(e.data, 0), P(e.data, 1), P(e.data, 2), P(e.data, 3)];
      pushTri(p[0], p[1], p[2]);
      if (e.data[13] !== undefined && (p[3][0] !== p[2][0] || p[3][1] !== p[2][1] || p[3][2] !== p[2][2])) pushTri(p[0], p[2], p[3]);
    } else if (e.type === 'POLYLINE') {
      poly = { verts: [], faces: [], flags: parseInt(e.data[70] || 0, 10) };
    } else if (e.type === 'VERTEX' && poly) {
      const flags = parseInt(e.data[70] || 0, 10);
      if (flags & 128 && !(flags & 64)) {
        poly.faces.push([e.data[71], e.data[72], e.data[73], e.data[74]].map((n) => parseInt(n || 0, 10)));
      } else {
        poly.verts.push(P(e.data, 0));
      }
    } else if (e.type === 'SEQEND' && poly) {
      if (poly.flags & 64) {
        for (const f of poly.faces) {
          const ids = f.filter((n) => n !== 0).map((n) => Math.abs(n) - 1);
          for (let i = 1; i + 1 < ids.length; i++) {
            const a = poly.verts[ids[0]], b = poly.verts[ids[i]], c = poly.verts[ids[i + 1]];
            if (a && b && c) pushTri(a, b, c);
          }
        }
      }
      poly = null;
    } else if (e.type === 'MESH') {
      // R13+ MESH: vertices follow group 92 count (10/20/30), faces after 93 as [n, i1..in]
      const l = e.list;
      let verts = [], faces = [], i = 0;
      const nums = [];
      for (i = 0; i < l.length; i++) if (l[i][0] === 92) break;
      const nv = parseInt(l[i]?.[1] || 0, 10);
      i++;
      for (let v = 0; v < nv && i < l.length; ) {
        if (l[i][0] === 10) { verts.push([parseFloat(l[i][1]), parseFloat(l[i + 1][1]), parseFloat(l[i + 2][1])]); i += 3; v++; } else i++;
      }
      for (; i < l.length; i++) if (l[i][0] === 93) break;
      i++;
      while (i < l.length && l[i][0] === 90) nums.push(parseInt(l[i++][1], 10));
      for (let k = 0; k < nums.length; ) { const n = nums[k++]; faces.push(nums.slice(k, k + n)); k += n; }
      for (const f of faces) for (let t = 1; t + 1 < f.length; t++) if (verts[f[0]] && verts[f[t]] && verts[f[t + 1]]) pushTri(verts[f[0]], verts[f[t]], verts[f[t + 1]]);
    }
  }
  if (!tris.length) throw new Error('This DXF has no 3D mesh faces (only lines/curves or 2D shapes), so there is nothing to print. Export it from your CAD as STEP or STL.');
  return new Float32Array(tris);
}

// ---------------------------------------------------------------- Blender fallback
async function viaBlender(file, ext) {
  let res;
  try {
    res = await fetch('/api/convert?ext=' + encodeURIComponent(ext), { method: 'POST', body: file });
  } catch {
    throw new Error('Can’t reach the Easy3D Key server. Is its Terminal window (start.command) still open?\nIf you closed it, double-click start.command again, then reload this page (the window must stay open while you work).');
  }
  if (!res.ok) {
    let msg = 'Conversion failed.';
    try { msg = (await res.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  const buf = await res.arrayBuffer();
  const gltf = await new Promise((ok, no) => new GLTFLoader().parse(buf, '', ok, no));
  return { soup: soupFromObject(gltf.scene), objects: objectsFromRoot(gltf.scene) };
}

// ---------------------------------------------------------------- glTF with its own files
const BLANK_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const baseName = (u) => { let n = String(u).split(/[\\/]/).pop().split(/[?#]/)[0]; try { n = decodeURIComponent(n); } catch {} return n.toLowerCase(); };
/**
 * A .gltf is only the description: its geometry sits in a separate .bin file (named inside it) that must be opened with it.
 * This hands the loader the .bin the user picked, and a blank image for textures (only the shape matters here).
 * Throws a plain-English error when the .bin is missing.
 */
function gltfManager(text, sidecars) {
  let def; try { def = JSON.parse(text); } catch { return undefined; }
  const have = new Map(sidecars.map((f) => [baseName(f.name), f]));
  const missing = (def.buffers || []).map((b) => b.uri).filter((u) => u && !/^data:/i.test(u) && !have.has(baseName(u))).map((u) => { try { return decodeURIComponent(u); } catch { return u; } });
  if (missing.length) {
    const e = new Error(`This .gltf keeps its shape in a separate file: “${missing[0]}”.\nOpen them together: in the Open window select the .gltf AND the .bin at once (hold Cmd or Ctrl), or drop both onto the page at the same time.`);
    e.sidecar = true;
    throw e;
  }
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    if (/^(data|blob):/i.test(url)) return url;
    const f = have.get(baseName(url));
    if (f && /\.bin$/i.test(f.name)) return URL.createObjectURL(f);
    return BLANK_PNG; // textures: not needed for printing
  });
  return manager;
}

// ---------------------------------------------------------------- main entry
/**
 * @returns {{soup: Float32Array, units: 'mm'|'m', yUp: boolean, note?: string, objects?: {name: string, soup: Float32Array}[]|null}}
 * `objects` is the same geometry kept apart per named object of the file (null for single-object files and STL etc.).
 */
export async function loadAny(file, sidecars = []) {
  const ext = extOf(file.name);
  if (!ACCEPTED.includes(ext)) throw new Error(`.${ext || '?'} isn’t a supported 3D format.`);
  if (ext === 'dwg') {
    throw new Error('DWG is Autodesk’s closed format and can’t be read here.\nIn your CAD program use “Export / Save as” → STEP (.step) or DXF, then drop that file in.');
  }
  if (ext === 'blend') { const b = await viaBlender(file, 'blend'); return { soup: b.soup, objects: b.objects, units: 'mm', yUp: false, note: 'Converted with Blender (1 Blender unit = 1 mm). Change “File units” if the size is off.' }; }
  // Alembic (.abc) has no JavaScript reader, so Blender converts it. Its files carry no units; centimetres suits the usual character/prop exports.
  if (ext === 'abc') { const b = await viaBlender(file, 'abc'); return { soup: b.soup, objects: b.objects, units: 'cm', yUp: false, note: 'Alembic converted with Blender, read as centimetres (first frame if animated). Change “File units” if the size is off.' }; }

  const buffer = await file.arrayBuffer();
  const text = () => new TextDecoder().decode(buffer);
  let soup, units = 'mm', yUp = false, note, objects = null;
  // keep the file's own objects apart as well (the merged soup is still what the app works on)
  const scene = (root) => { objects = objectsFromRoot(root); return soupFromObject(root); };

  try {
    switch (ext) {
      case 'stl': soup = soupFromGeometry(new STLLoader().parse(buffer)); break;
      case 'ply': soup = loadPly(buffer); break;
      case 'obj': soup = scene(new OBJLoader().parse(text())); yUp = false; break;
      case '3mf': soup = scene(new ThreeMFLoader().parse(buffer)); break;
      case 'amf': soup = scene(new AMFLoader().parse(buffer)); break;
      case 'fbx': soup = scene(new FBXLoader().parse(buffer, '')); yUp = true; break;
      case 'glb': case 'gltf': {
        const data = ext === 'gltf' ? text() : buffer;
        const loader = new GLTFLoader(ext === 'gltf' ? gltfManager(data, sidecars) : undefined);
        const gltf = await new Promise((ok, no) => loader.parse(data, '', ok, no));
        soup = scene(gltf.scene); yUp = true; units = 'm';
        break;
      }
      case 'usd': case 'usdc': case 'usda': case 'usdz': {
        const group = new USDLoader().parse(buffer);
        soup = scene(group); yUp = true; units = 'm';
        break;
      }
      case 'step': case 'stp': case 'iges': case 'igs': soup = await loadCad(buffer, ext); break;
      case 'dxf': soup = loadDxf(text()); break;
      case 'dae': { // COLLADA: the loader already turns the file's own units into metres and its up axis into Y-up
        const dae = new ColladaLoader().parse(text(), '');
        soup = scene(dae.scene); yUp = true; units = 'm';
        note = 'Read as COLLADA (colours and textures ignored). If the size or direction is off, change “File units” or use the Rotate buttons.';
        break;
      }
      case 'wrl': case 'wrz': // VRML: shapes only, colours are ignored; the standard says metres and Y-up
        soup = parseVrml(await vrmlText(buffer)); units = 'm'; yUp = true;
        note = 'Read as VRML (Y-up, colours ignored). If it lies on its side, use the Rotate buttons.';
        break;
    }
    if (!soup || soup.length < 9) throw new Error('No triangles found in this file.');
  } catch (err) {
    // Last resort for the formats Blender understands well
    if (!err.sidecar && ['usd', 'usdc', 'usda', 'usdz', 'fbx', 'obj', 'ply', 'glb', 'gltf'].includes(ext)) {
      try {
        const b = await viaBlender(file, ext);
        return { soup: b.soup, objects: b.objects, units: ['usd', 'usdc', 'usda', 'usdz'].includes(ext) ? 'm' : 'mm', yUp: false, note: 'Converted with Blender' };
      } catch (e2) { /* fall through to original error */ }
    }
    throw err;
  }
  return { soup, units, yUp, note, objects };
}
