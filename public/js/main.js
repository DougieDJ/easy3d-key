import * as THREE from 'three';
import { createViewer } from './viewer.js';
import { loadAny, ACCEPTED } from './loaders.js';
import { Logos, FONTS } from './logos.js';
import * as geo from './geo.js';
import { makeZip } from './zip.js';
import * as repair from './repair.js';
import { createMeasure } from './measure.js';
import * as thin from './thin.js';

const $ = (id) => document.getElementById(id);
const viewer = createViewer();
const UNIT_MM = { mm: 1, cm: 10, m: 1000, in: 25.4 };
const IMAGE_EXT = ['png', 'svg', 'jpg', 'jpeg', 'webp', 'gif'];
const extOf = (n) => (n.split('.').pop() || '').toLowerCase();

const modelMat = new THREE.MeshStandardMaterial({ color: 0xaab4c2, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide, flatShading: true });

const S = {
  name: null, geometry: null, mesh: null, units: 'mm', analysis: null,
  previewMesh: null, previewing: false,
  hidden: [], // parts the user has put out of sight: { name, soup }. They are not in S.geometry, so cutting and keys never touch them.
  objects: null, // the file's own named objects, kept apart: { name, soup, part }. Null for files that are a single mesh.
  srcName: null, picked: false,
};

// Pick pieces: choose which of the file's own objects go together into each exported piece (the 3D view shows one mesh per object)
const Pk = { on: false, group: new THREE.Group(), meshes: [], sel: new Set(), parts: [], hover: -1, keepLeft: false, labels: [] };
viewer.world.add(Pk.group);

// Printable check (thin walls): results of the last check, the red / orange overlay, and whether we are busy
const Th = { minT: 0.4, shells: null, group: new THREE.Group(), working: false, note: '' };
viewer.world.add(Th.group);
Th.group.visible = false;

const logos = new Logos({
  world: viewer.world,
  getModelMesh: () => S.mesh,
  onChange: () => onLogosChanged(),
});

const measure = createMeasure({ viewer, getMesh: () => S.mesh, onChange: () => syncMeasureUI() });

// ------------------------------------------------------------------ small UI helpers
let toastTimer = null;
function toast(msg, isErr = false, ms = 6000) {
  const t = $('toast');
  t.textContent = msg;
  t.className = isErr ? 'err' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function busy(msg) {
  $('busy').hidden = !msg;
  if (msg) $('busyMsg').textContent = msg;
}
const paint = () => new Promise((r) => setTimeout(r, 30));

/** A proper in-page question. (The browser's own confirm() is blocked in some browsers and just answers "no" silently.) */
function askUser(text, yes = 'OK', no = 'Cancel') {
  return new Promise((resolve) => {
    $('dlgText').textContent = text;
    $('dlgYes').textContent = yes; $('dlgNo').textContent = no;
    $('dialog').hidden = false;
    $('dlgYes').focus();
    const done = (v) => { $('dialog').hidden = true; $('dlgYes').onclick = $('dlgNo').onclick = null; window.removeEventListener('keydown', key, true); resolve(v); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(false); } };
    window.addEventListener('keydown', key, true);
    $('dlgYes').onclick = () => done(true);
    $('dlgNo').onclick = () => done(false);
  });
}
// nothing should ever fail silently
window.addEventListener('error', (e) => { console.error(e.error || e.message); busy(false); toast('Something went wrong: ' + (e.message || e.error), true, 10000); });
window.addEventListener('unhandledrejection', (e) => { console.error(e.reason); busy(false); toast('Something went wrong: ' + (e.reason?.message || e.reason), true, 10000); });
const f1 = (n) => (Math.round(n * 100) / 100).toString();

// ------------------------------------------------------------------ model state
function bodyBox() { return S.geometry ? S.geometry.boundingBox : new THREE.Box3(); }
function bodyDims() { return bodyBox().getSize(new THREE.Vector3()); }

function totalBox() {
  const b = bodyBox().clone();
  const r = logos.raisedBox();
  if (!r.isEmpty()) b.union(r);
  return b;
}

function updateBounds() {
  if (!S.geometry) { viewer.setBounds(new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 50)), false); return; }
  const tb = totalBox();
  viewer.setBounds(tb, true);
  const s = tb.getSize(new THREE.Vector3());
  const d = bodyDims();
  for (const [k, v] of [['X', d.x], ['Y', d.y], ['Z', d.z]]) { const el = $('dim' + k); if (document.activeElement !== el) el.value = f1(v); }
  $('infoFinal').textContent = `${f1(s.x)} × ${f1(s.y)} × ${f1(s.z)} mm`;
  $('dimTop').textContent = `X ${f1(s.x)} × Y ${f1(s.y)}`;
  $('dimBottom').textContent = `X ${f1(s.x)} × Y ${f1(s.y)}`;
  updateSideDim(s);
}
function updateSideDim(s = totalBox().getSize(new THREE.Vector3())) {
  const side = $('sideSel').value;
  $('dimSide').textContent = (side === 'left' || side === 'right') ? `Y ${f1(s.y)} × Z ${f1(s.z)}` : `X ${f1(s.x)} × Z ${f1(s.z)}`;
}

function updateInfo(full = false) {
  if (!S.geometry) return;
  if (full || !S.analysis) S.analysis = geo.analyze(S.geometry);
  else S.analysis.volume = geo.volumeOf(S.geometry);
  const a = S.analysis;
  $('btnExport').textContent = (S.cut || S.hidden.length) ? `Export ${geo.partCount(S.geometry) + S.hidden.length} parts (.zip)` : 'Export STL';
  renderParts();
  $('infoTris').textContent = a.tris.toLocaleString();
  $('infoVol').textContent = (a.volume / 1000).toFixed(2) + ' cm³';
  const m = $('infoMesh');
  const probs = a.open + a.nonManifold + a.flipped;
  if (a.watertight) { m.textContent = 'Watertight ✓'; m.className = 'ok'; }
  else { m.textContent = `${probs} problem edges`; m.className = probs > 50 ? 'bad' : 'warn'; }
  m.title = a.watertight ? 'Closed, printable solid' : `${a.open} open edges (holes), ${a.nonManifold} edges shared by 3+ faces, ${a.flipped} edges where faces point opposite ways. Cutting with keys and logos need a watertight model: press “Repair model”.`;
  const rb = $('btnRepair');
  rb.disabled = false;
  rb.classList.toggle('warn', !a.watertight);
  rb.textContent = a.watertight ? 'Repair model' : `Repair model (${probs} problems)`;
  syncSplit();
  syncPick();
}

function installGeometry(g) {
  thInvalidate();
  if (S.mesh) { viewer.world.remove(S.mesh); S.mesh.geometry.dispose(); }
  S.geometry = g;
  S.cut = geo.partCount(g) > 1;
  modelMat.vertexColors = !!g.attributes.color; // cut parts are tinted differently
  modelMat.needsUpdate = true;
  geo.rebuildBvh(g);
  S.mesh = new THREE.Mesh(g, modelMat);
  S.mesh.userData.isModel = true;
  viewer.world.add(S.mesh);
}

/** Apply a matrix to the model AND its logos, then re-seat the part on the bed. */
function transformAll(M, bed = true) {
  const g = S.geometry;
  thInvalidate();
  g.applyMatrix4(M);
  logos.applyTransform(M);
  measure.applyTransform(M);
  const total = M.clone();
  if (bed) {
    g.computeBoundingBox();
    const b = g.boundingBox;
    const T = new THREE.Matrix4().makeTranslation(-(b.min.x + b.max.x) / 2, -(b.min.y + b.max.y) / 2, -b.min.z);
    g.applyMatrix4(T);
    logos.applyTransform(T);
    measure.applyTransform(T);
    total.premultiply(T);
  }
  // parts that are hidden stay in step with the rest (same scale, same move)
  if (S.hidden.length && !total.equals(new THREE.Matrix4())) S.hidden = S.hidden.map((h) => ({ name: h.name, soup: geo.transformSoup(h.soup, total) }));
  if (S.objects && !total.equals(new THREE.Matrix4())) { // the file's objects stay in step too, so “Pick pieces” still lines up after a resize or turn
    S.objects = S.objects.map((o) => ({ ...o, soup: geo.transformSoup(o.soup, total) }));
    if (Pk.on) pkBuild();
  }
  if (!total.equals(new THREE.Matrix4())) weaponTransform(total); // the marked grip line follows the model
  if (!total.equals(new THREE.Matrix4())) hwTransform(total); // and so do the dowel / nut holes
  g.computeBoundingBox();
  g.computeBoundingSphere();
  geo.rebuildBvh(g);
  logos.rebuildAll();
  invalidatePreview();
  updateInfo(false);
  updateBounds();
  resetCrop();
  syncMeasureUI();
  viewer.requestRender();
}

async function loadFile(file, sidecars = []) {
  busy(`Reading ${file.name}…`);
  await paint();
  try {
    const r = await loadAny(file, sidecars);
    busy('Preparing mesh…');
    await paint();
    setModel(file.name, r);
    const hint = S.objects ? `This file holds ${S.objects.length} separate objects. To export them as a few pieces (the person, each weapon…) instead of one lump or hundreds of loose bits, press “Pick pieces” in the top bar.` : '';
    const msg = [r.note, hint].filter(Boolean).join('\n');
    if (msg) toast(msg, false, hint ? 10000 : 3000);
  } catch (e) {
    console.error(e);
    toast(e.message || String(e), true, 9000);
  } finally {
    busy(false);
  }
}

/** Several files dropped together: each becomes its own part, left where the file put it. */
async function loadGroup(files, sidecars = []) {
  busy(`Reading ${files.length} files…`);
  await paint();
  try {
    const soups = [], names = [], notes = [];
    for (let i = 0; i < files.length; i++) {
      busy(`Reading ${files[i].name} (${i + 1} of ${files.length})…`);
      await paint();
      const r = await loadAny(files[i], sidecars);
      const k = UNIT_MM[r.units];
      let soup = r.soup;
      if (k !== 1) for (let j = 0; j < soup.length; j++) soup[j] *= k;
      if (r.yUp) soup = geo.transformSoup(soup, new THREE.Matrix4().makeRotationX(Math.PI / 2));
      if (soup.length < 9) throw new Error(`No usable triangles in ${files[i].name}.`);
      let base = files[i].name.replace(/\.[^.]+$/, ''), n = base, c = 2;
      while (names.includes(n)) n = `${base}_${c++}`;
      soups.push(soup); names.push(n);
      if (r.note) notes.push(r.note);
    }
    busy('Preparing meshes…');
    await paint();
    invalidatePreview();
    measure.clear(); measure.setOn(false);
    logos.clear();
    cropUndo.length = 0; refreshUndo();
    if (Pk.on) pkClose();
    S.objects = null; S.picked = false;
    S.name = 'group'; S.units = 'mm'; $('units').value = 'mm';
    installGeometry(geo.geometryFromParts(soups));
    S.partNames = names; S.group = true; S.hidden = []; partSel = 0;
    weaponReset(); hwReset();
    transformAll(new THREE.Matrix4(), true);
    updateInfo(true);
    $('fileName').textContent = `${files.length} files: ${names.join(', ')}`;
    $('fileName').classList.remove('muted');
    $('btnExport').disabled = false;
    renderLogoList(); renderLogoProps();
    viewer.frame([-1, -1.2, 0.9]);
    const open = geo.partSoups(S.geometry).map((sp, i) => ({ i, an: geo.analyze(geo.previewGeometry(sp)) })).filter((x) => !x.an.watertight);
    toast(`Loaded ${files.length} files as separate parts, each where its file put it. Use the Parts box to move one against the others, then cut with keys.${open.length ? `\n⚠ ${open.map((x) => names[x.i]).join(', ')} ${open.length === 1 ? 'isn’t' : 'aren’t'} watertight. Press “Repair model” at the top to fix ${open.length === 1 ? 'it' : 'them'}, since cutting needs closed parts.` : ''}`, open.length > 0, 9000);
  } catch (e) {
    console.error(e);
    toast(e.message || String(e), true, 9000);
  } finally { busy(false); }
}

// ---- the Parts box: move one part against the others (only shown when the model has several parts)
let partSel = 0;
function partBoxes() { return geo.partSoups(S.geometry).map((sp) => geo.soupBox(sp)); }
const visNames = () => Array.from({ length: S.geometry ? geo.partCount(S.geometry) : 0 }, (_, i) => (S.partNames || [])[i] || partName(i + 1));
/** Numbered part name: Part_01 … Part_99, Part_100 … */
const partName = (k, total = 0) => `Part_${String(k).padStart(Math.max(2, String(total).length), '0')}`;
/** Names the app made up itself (part1, Part_3, part1_back_west…) as opposed to ones the user typed. */
const isAutoName = (n) => !n || /^part[_ ]?\d+(?:_[a-z]+)*$/i.test(n);
/** The model's own name: no extension, and no leftover “_fixed”, “_part…” or side words from earlier exports. */
const cleanBase = (n) => {
  const b = String(n || 'model').replace(/\.[^.]+$/, '').replace(/(?:^|[_\-\s])(?:fixed|parts?(?:[_\-\s]?\d+)?)(?=$|[_\-\s]).*$/i, '').replace(/[_\-\s]+$/, '');
  return b || 'model';
};
function renderParts() {
  const n = S.geometry ? geo.partCount(S.geometry) : 1;
  renderPartsDD();
  $('pParts').hidden = n < 2;
  if (n < 2) return;
  partSel = Math.min(partSel, n - 1);
  const names = visNames();
  const boxes = partBoxes();
  $('partMoveName').textContent = names[partSel];
  const c = boxes[partSel].getCenter(new THREE.Vector3());
  for (const [id, v] of [['partX', c.x], ['partY', c.y], ['partZ', c.z]]) if (document.activeElement !== $(id)) $(id).value = f1(v);
}
function selectPart(i) {
  partSel = i;
  renderParts();
}

// ---- Parts drop-down (top right, above the Top/Side/Bottom views): a picture and a name for every part, rename, hide / show
const thumbCache = new Map();
let thumbRenderer = null;
function partThumb(soup) {
  const bb = geo.soupBox(soup), sz = bb.getSize(new THREE.Vector3());
  const key = `${soup.length}|${f1(sz.x)}|${f1(sz.y)}|${f1(sz.z)}`;
  if (thumbCache.has(key)) return thumbCache.get(key);
  let url = '';
  try {
    if (!thumbRenderer) {
      thumbRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
      thumbRenderer.setPixelRatio(1);
      thumbRenderer.setSize(112, 112, false);
    }
    const sc = new THREE.Scene();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(soup, 3));
    sc.add(new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xaab4c2, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide, flatShading: true })));
    sc.add(new THREE.AmbientLight(0xffffff, 1.1));
    const dl = new THREE.DirectionalLight(0xffffff, 2.2); dl.position.set(-1, -2, 3); sc.add(dl);
    const ctr = bb.getCenter(new THREE.Vector3()), r = Math.max(sz.length() / 2, 1e-3);
    const cam = new THREE.PerspectiveCamera(30, 1, r * 0.1, r * 20);
    cam.up.set(0, 0, 1);
    cam.position.copy(ctr).addScaledVector(new THREE.Vector3(-1, -1.2, 0.9).normalize(), r / Math.sin(THREE.MathUtils.degToRad(15)) * 1.05);
    cam.lookAt(ctr);
    thumbRenderer.render(sc, cam);
    url = thumbRenderer.domElement.toDataURL('image/png');
    g.dispose();
  } catch (e) { console.warn('thumbnail failed', e); }
  if (thumbCache.size > 60) thumbCache.delete(thumbCache.keys().next().value);
  thumbCache.set(key, url);
  return url;
}

let ddOpen = false;
function setDD(open) { ddOpen = open; $('partsPop').hidden = !open; $('partsBtn').classList.toggle('open', open); }
function renderPartsDD() {
  const vis = visNames(), nH = S.hidden.length, total = vis.length + nH;
  $('partsDD').hidden = !S.geometry || total < 2;
  if (total < 2 || !S.geometry) { setDD(false); return; }
  const soups = geo.partSoups(S.geometry);
  partSel = Math.min(partSel, vis.length - 1);
  $('pdThumb').src = partThumb(soups[partSel]);
  $('pdName').textContent = vis[partSel];
  $('pdCount').textContent = nH ? `${vis.length} shown · ${nH} hidden` : `${total} parts`;
  const ul = $('partsPopList');
  ul.innerHTML = '';
  const row = (name, soup, hidden, i) => {
    const li = document.createElement('li');
    li.className = (hidden ? 'hid' : '') + (!hidden && i === partSel ? ' sel' : '');
    const im = document.createElement('img'); im.src = partThumb(soup); im.alt = '';
    const inp = document.createElement('input'); inp.type = 'text'; inp.value = name; inp.className = 'pn'; inp.title = 'Click to rename'; inp.spellcheck = false;
    inp.addEventListener('change', () => renamePart(hidden, i, inp.value));
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); });
    const btn = document.createElement('button'); btn.className = 'btn sm eye';
    btn.textContent = hidden ? 'Show' : 'Hide';
    btn.title = hidden ? 'Bring this part back into the view' : 'Hide this part: it stays in the model and the export, but is out of the way (not shown, not cut)';
    btn.disabled = !hidden && vis.length < 2;
    if (btn.disabled) btn.title = 'At least one part has to stay visible';
    btn.addEventListener('click', (e) => { e.stopPropagation(); hidden ? showPart(i) : hidePart(i); });
    li.append(im, inp, btn);
    if (!hidden) li.addEventListener('click', (e) => { if (e.target === inp || e.target === btn) return; selectPart(i); });
    ul.appendChild(li);
  };
  vis.forEach((nm, i) => row(nm, soups[i], false, i));
  S.hidden.forEach((h, i) => row(h.name, h.soup, true, i));
  $('partsShowAll').hidden = !nH;
}
function renamePart(hidden, i, raw) {
  const name = raw.trim().replace(/[\\/:*?"<>|]+/g, '_');
  const taken = new Set([...visNames(), ...S.hidden.map((h) => h.name)]);
  const cur = hidden ? S.hidden[i].name : visNames()[i];
  taken.delete(cur);
  if (!name || taken.has(name)) { toast(!name ? 'A part needs a name.' : `There is already a part called “${name}”.`, true); renderParts(); return; }
  if (hidden) S.hidden = S.hidden.map((h, k) => (k === i ? { ...h, name } : h));
  else { const names = visNames(); names[i] = name; S.partNames = names; }
  renderParts();
}
function rebuildFromParts(soups, names) {
  installGeometry(geo.geometryFromParts(soups));
  S.partNames = names;
  transformAll(new THREE.Matrix4(), false); // nothing moves
  updateInfo(true);
  viewer.requestRender();
}
function hidePart(i) {
  if (geo.partCount(S.geometry) < 2) { toast('At least one part has to stay visible.', true); return; }
  const snap = snapshot();
  const soups = geo.partSoups(S.geometry), names = visNames();
  const [soup] = soups.splice(i, 1), [name] = names.splice(i, 1);
  pushUndo(snap);
  S.hidden = [...S.hidden, { name, soup }];
  partSel = Math.min(partSel, soups.length - 1);
  rebuildFromParts(soups, names);
}
function showPart(i) {
  const snap = snapshot();
  const soups = geo.partSoups(S.geometry), names = visNames();
  const h = S.hidden[i];
  pushUndo(snap);
  soups.push(h.soup); names.push(h.name);
  S.hidden = S.hidden.filter((_, k) => k !== i);
  partSel = soups.length - 1;
  rebuildFromParts(soups, names);
}
$('partsBtn').addEventListener('click', () => setDD(!ddOpen));
$('partsShowAll').addEventListener('click', () => {
  if (!S.hidden.length) return;
  const snap = snapshot();
  const soups = geo.partSoups(S.geometry), names = visNames();
  pushUndo(snap);
  for (const h of S.hidden) { soups.push(h.soup); names.push(h.name); }
  S.hidden = [];
  rebuildFromParts(soups, names);
});
document.addEventListener('mousedown', (e) => { if (ddOpen && !$('partsDD').contains(e.target)) setDD(false); });

function movePart(d) {
  if (!S.geometry || !(Math.abs(d.x) + Math.abs(d.y) + Math.abs(d.z) > 1e-9)) return;
  const snap = snapshot();
  const soups = geo.partSoups(S.geometry);
  soups[partSel] = geo.transformSoup(soups[partSel], new THREE.Matrix4().makeTranslation(d.x, d.y, d.z));
  pushUndo(snap);
  installGeometry(geo.geometryFromParts(soups));
  transformAll(new THREE.Matrix4(), false); // everything else stays where it is
  updateInfo(true);
  viewer.requestRender();
}
for (const ax of ['x', 'y', 'z']) {
  $('part' + ax.toUpperCase()).addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (!Number.isFinite(v) || !S.geometry) { renderParts(); return; }
    const cur = partBoxes()[partSel].getCenter(new THREE.Vector3());
    movePart({ x: 0, y: 0, z: 0, [ax]: v - cur[ax] });
  });
}
$('partAlign').addEventListener('click', () => {
  const boxes = partBoxes();
  const others = new THREE.Box3();
  boxes.forEach((b, i) => { if (i !== partSel) others.union(b); });
  if (others.isEmpty()) return;
  const a = others.getCenter(new THREE.Vector3()), c = boxes[partSel].getCenter(new THREE.Vector3());
  movePart({ x: a.x - c.x, y: a.y - c.y, z: 0 });
});
$('partUndo').addEventListener('click', () => undo());

function setModel(name, { soup, units, yUp, objects }) {
  invalidatePreview();
  if (Pk.on) pkClose();
  S.objects = null; S.picked = false; S.srcName = name;
  measure.clear(); measure.setOn(false);
  logos.clear();
  cropUndo.length = 0;
  S.partNames = null;
  S.hidden = [];
  S.group = false;
  weaponReset(); hwReset();
  S.name = name;
  S.units = units;
  $('units').value = units;
  const k = UNIT_MM[units];
  if (k !== 1) for (let i = 0; i < soup.length; i++) soup[i] *= k;
  const g = geo.geometryFromSoup(soup);
  if (!g.index.count) throw new Error('No usable triangles in this file.');
  installGeometry(g);
  if (yUp) { g.applyMatrix4(new THREE.Matrix4().makeRotationX(Math.PI / 2)); }
  if (objects && objects.length > 1) { // same scale and turn as the merged model; transformAll below seats them on the bed with it
    const rotX = new THREE.Matrix4().makeRotationX(Math.PI / 2);
    S.objects = objects.map((o) => {
      if (k !== 1) for (let i = 0; i < o.soup.length; i++) o.soup[i] *= k;
      return { name: o.name, soup: yUp ? geo.transformSoup(o.soup, rotX) : o.soup, part: -1 };
    });
  }
  transformAll(new THREE.Matrix4(), true);
  updateInfo(true);
  // Sanity-check the size: many formats (glTF, USD, FBX) store metres/centimetres and models are often authored in other units.
  const md = Math.max(...bodyDims().toArray());
  if (units === 'm' && md > 5000) {
    S.units = 'mm'; $('units').value = 'mm';
    transformAll(new THREE.Matrix4().makeScale(0.001, 0.001, 0.001));
    toast(`The file says metres, which would make it ${Math.round(md)} mm, so I treated its units as millimetres. Change “File units” or type the size you want if that’s wrong.`, false, 8000);
  } else if (md > 2000 || md < 1) {
    toast(`This model is ${f1(md)} mm in its longest direction. If that’s not right, change “File units” or type the size you want.`, false, 8000);
  }
  $('fileName').textContent = name;
  $('fileName').classList.remove('muted');
  $('btnExport').disabled = false;
  renderLogoList();
  renderLogoProps();
  viewer.frame([-1, -1.2, 0.9]);
}


// ------------------------------------------------------------------ Pick pieces (the file's own objects -> exported pieces)
const PK_ON = 0x4c9aff, PK_OFF = 0x59616f;
const PK_COL = [0xffc58a, 0x9be3a8, 0xc3b2ff, 0xff9fb0, 0x8fd6ff, 0xffe27a, 0xdba0ff, 0x7fe8cf];
const hexCss = (h) => '#' + h.toString(16).padStart(6, '0');
const catSoups = (list) => { const out = new Float32Array(list.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; };
const fileSafe = (n) => String(n || '').replace(/[\\/:*?"<>|]+/g, '_').trim().replace(/\s+/g, '_');
const triCount = (o) => o.soup.length / 9;

/** Drop the start the names share (13016_GongBenWuZang_ …) so the list is readable; the full name stays in the tooltip. */
function shortNames(names) {
  const tok = names.map((n) => n.split('_'));
  let best = 0;
  for (let k = Math.max(...tok.map((t) => t.length)) - 1; k >= 1; k--) {
    const cnt = new Map();
    for (const t of tok) if (t.length > k) { const key = t.slice(0, k).join('_'); cnt.set(key, (cnt.get(key) || 0) + 1); }
    const top = Math.max(0, ...cnt.values());
    if (top >= 2 && top >= names.length * 0.6) { best = k; break; }
  }
  if (!best) return names.slice();
  const cnt = new Map();
  for (const t of tok) if (t.length > best) { const key = t.slice(0, best).join('_'); cnt.set(key, (cnt.get(key) || 0) + 1); }
  const common = [...cnt].sort((a, b) => b[1] - a[1])[0][0];
  return names.map((n) => (n.startsWith(common + '_') && n.length > common.length + 1 ? n.slice(common.length + 1) : n));
}

function pkColor(i) {
  const o = S.objects[i];
  if (o.part >= 0) return PK_COL[o.part % PK_COL.length];
  return Pk.sel.has(i) ? PK_ON : PK_OFF;
}
function pkPaint() {
  Pk.meshes.forEach((m, i) => {
    m.material.color.setHex(pkColor(i));
    m.material.emissive.setHex(i === Pk.hover ? 0x3a4660 : 0x000000);
  });
  viewer.requestRender();
}
/** One mesh per object, so each can be coloured and clicked on its own. */
function pkBuild() {
  for (const m of Pk.meshes) { Pk.group.remove(m); m.geometry.disposeBoundsTree?.(); m.geometry.dispose(); m.material.dispose(); }
  Pk.meshes = S.objects.map((o) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(o.soup, 3));
    try { g.computeBoundsTree(); } catch (e) { console.warn('pick BVH failed', e); }
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide, flatShading: true }));
    Pk.group.add(m);
    return m;
  });
  pkPaint();
}
const pkFree = () => S.objects.map((o, i) => (o.part < 0 ? i : -1)).filter((i) => i >= 0);

function pkRender() {
  const n = S.objects.length, free = pkFree();
  $('pkCount').textContent = `${Pk.sel.size} of ${free.length} ticked`;
  const ul = $('pkList');
  ul.textContent = '';
  S.objects.forEach((o, i) => {
    const li = document.createElement('li');
    const used = o.part >= 0;
    li.className = (used ? 'used ' : '') + (i === Pk.hover ? 'hov' : '');
    li.title = used ? `${o.name}: already in the piece “${Pk.parts[o.part].name}”` : o.name;
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !used && Pk.sel.has(i); cb.disabled = used;
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = hexCss(pkColor(i));
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = Pk.labels[i];
    const tr = document.createElement('span'); tr.className = 'tri'; tr.textContent = used ? Pk.parts[o.part].name : `${triCount(o).toLocaleString()} tris`;
    li.append(cb, sw, nm, tr);
    li.addEventListener('click', (e) => { if (e.target === cb) e.preventDefault(); pkToggle(i); });
    li.addEventListener('mouseenter', () => { Pk.hover = i; pkPaint(); li.classList.add('hov'); });
    li.addEventListener('mouseleave', () => { Pk.hover = -1; pkPaint(); li.classList.remove('hov'); });
    ul.appendChild(li);
  });
  const pl = $('pkParts');
  pl.textContent = '';
  Pk.parts.forEach((p, pi) => {
    const cnt = S.objects.filter((o) => o.part === pi).length;
    const li = document.createElement('li');
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = hexCss(PK_COL[pi % PK_COL.length]);
    const inp = document.createElement('input'); inp.type = 'text'; inp.value = p.name; inp.spellcheck = false;
    inp.addEventListener('change', () => { p.name = pkUniqueName(inp.value, pi); inp.value = p.name; pkRender(); });
    const tr = document.createElement('span'); tr.className = 'tri'; tr.textContent = `${cnt} object${cnt === 1 ? '' : 's'}`;
    const x = document.createElement('button'); x.className = 'btn sm'; x.textContent = '×'; x.title = 'Take this piece apart again: its objects go back to the list, ticked';
    x.addEventListener('click', () => pkRemovePart(pi));
    li.append(sw, inp, tr, x);
    pl.appendChild(li);
  });
  $('pkNone2').hidden = Pk.parts.length > 0;
  const left = free.length;
  $('pkLeftRow').hidden = !(Pk.parts.length && left);
  if (Pk.parts.length && left) {
    const names = free.slice(0, 4).map((i) => Pk.labels[i]).join(', ') + (left > 4 ? ` … +${left - 4}` : '');
    $('pkLeftTxt').textContent = `Also export the ${left} left-over object${left === 1 ? '' : 's'} together as one piece “Leftovers”. (Otherwise they are left out: ${names}.)`;
  }
  $('pkLeft').checked = Pk.keepLeft;
  $('pkMake').disabled = Pk.sel.size === 0;
  $('pkUse').disabled = Pk.parts.length === 0;
  $('pkUse').textContent = Pk.parts.length ? `Use ${Pk.parts.length} piece${Pk.parts.length === 1 ? '' : 's'}${Pk.keepLeft && left ? ' + leftovers' : ''}` : 'Use these pieces';
  const nameBox = $('pkName');
  if (document.activeElement !== nameBox) nameBox.placeholder = Pk.sel.size === 1 ? Pk.labels[[...Pk.sel][0]] : partName(Pk.parts.length + 1);
  pkPaint();
}

function pkUniqueName(raw, skip = -1) {
  const base = fileSafe(raw) || partName(Pk.parts.length + 1);
  const taken = new Set(Pk.parts.filter((_, i) => i !== skip).map((p) => p.name.toLowerCase()));
  taken.add('leftovers_reserved');
  let n = base, k = 2;
  while (taken.has(n.toLowerCase())) n = `${base}_${k++}`;
  return n;
}
function pkToggle(i) {
  const o = S.objects[i];
  if (o.part >= 0) { toast(`“${Pk.labels[i]}” is already in the piece “${Pk.parts[o.part].name}”. Press × next to that piece to take it apart again.`, false, 3500); return; }
  if (Pk.sel.has(i)) Pk.sel.delete(i); else Pk.sel.add(i);
  pkRender();
}
function pkSetSel(fn) {
  S.objects.forEach((o, i) => { if (o.part < 0) { const v = fn(i, Pk.sel.has(i)); if (v) Pk.sel.add(i); else Pk.sel.delete(i); } });
  pkRender();
}
function pkMake() {
  const idx = [...Pk.sel].filter((i) => S.objects[i].part < 0);
  if (!idx.length) { toast('Tick at least one object first (click it in the 3D view or in the list).', true, 4000); return; }
  const typed = $('pkName').value.trim();
  const name = pkUniqueName(typed || (idx.length === 1 ? Pk.labels[idx[0]] : partName(Pk.parts.length + 1)));
  const pi = Pk.parts.length;
  Pk.parts.push({ name });
  for (const i of idx) S.objects[i].part = pi;
  Pk.sel.clear();
  $('pkName').value = '';
  pkRender();
}
function pkRemovePart(pi) {
  S.objects.forEach((o, i) => { if (o.part === pi) { o.part = -1; Pk.sel.add(i); } else if (o.part > pi) o.part--; });
  Pk.parts.splice(pi, 1);
  pkRender();
}

function pkOpen() {
  if (!S.objects) return;
  invalidatePreview();
  measure.clear(); measure.setOn(false);
  Pk.on = true;
  Pk.labels = shortNames(S.objects.map((o) => o.name));
  S.objects.forEach((o) => { o.part = -1; });
  Pk.sel = new Set(S.objects.map((_, i) => i)); // the whole model starts highlighted
  Pk.parts = []; Pk.keepLeft = false; Pk.hover = -1;
  if (S.mesh) S.mesh.visible = false;
  logos.setVisible(false);
  document.body.classList.add('picking');
  $('pPick').hidden = false; $('pickBanner').hidden = false;
  $('pkName').value = ''; $('pkFind').value = '';
  $('left').scrollTop = 0;
  pkBuild(); pkRender(); syncPick();
}
function pkClose() {
  Pk.on = false; Pk.hover = -1;
  for (const m of Pk.meshes) { Pk.group.remove(m); m.geometry.disposeBoundsTree?.(); m.geometry.dispose(); m.material.dispose(); }
  Pk.meshes = [];
  if (S.objects) S.objects.forEach((o) => { o.part = -1; });
  if (S.mesh) S.mesh.visible = true;
  logos.setVisible(true);
  document.body.classList.remove('picking');
  $('pPick').hidden = true; $('pickBanner').hidden = true; $('pickTip').hidden = true;
  viewer.el.main.style.cursor = '';
  syncPick();
  viewer.requestRender();
}
function syncPick() {
  const b = $('btnPick');
  b.hidden = !S.objects;
  if (!S.objects) return;
  b.textContent = S.picked ? 'Pick pieces again' : `Pick pieces (${S.objects.length} objects)`;
  b.classList.toggle('accent', !S.picked);
}

/** Back to the whole file as one merged model (used when picking again after pieces were already made). */
function pkShowWhole() {
  invalidatePreview();
  measure.clear(); measure.setOn(false);
  logos.clear();
  cropUndo.length = 0; refreshUndo();
  S.partNames = null; S.hidden = []; S.group = false; S.name = S.srcName; partSel = 0;
  weaponReset(); hwReset();
  installGeometry(geo.geometryFromSoup(catSoups(S.objects.map((o) => o.soup))));
  transformAll(new THREE.Matrix4(), false);
  updateInfo(true);
  renderLogoList(); renderLogoProps();
}

async function pkApply() {
  if (!Pk.parts.length) return;
  const soups = [], names = [];
  Pk.parts.forEach((p, pi) => { soups.push(catSoups(S.objects.filter((o) => o.part === pi).map((o) => o.soup))); names.push(p.name); });
  const free = pkFree();
  let kept = 0;
  if (Pk.keepLeft && free.length) {
    kept = free.length;
    soups.push(catSoups(free.map((i) => S.objects[i].soup)));
    let n = 'Leftovers', k = 2;
    while (names.some((x) => x.toLowerCase() === n.toLowerCase())) n = `Leftovers_${k++}`;
    names.push(n);
  }
  const leftOut = Pk.keepLeft ? [] : free.map((i) => Pk.labels[i]);
  const snap = snapshot();
  pushUndo(snap);
  pkClose();
  installGeometry(geo.geometryFromParts(soups));
  S.partNames = names; S.group = false; S.hidden = []; S.picked = true; partSel = 0;
  S.name = names.length === 1 ? names[0] : S.srcName;
  weaponReset(); hwReset();
  transformAll(new THREE.Matrix4(), true); // re-seat the chosen pieces on the bed together
  updateInfo(true);
  renderLogoList(); renderLogoProps();
  viewer.frame([-1, -1.2, 0.9]);
  toast(`Made ${names.length} piece${names.length === 1 ? '' : 's'}: ${names.join(', ')}.${kept ? ` The ${kept} left-over objects are in “${names[names.length - 1]}”.` : ''}${leftOut.length ? `\nLeft out of the export: ${leftOut.slice(0, 6).join(', ')}${leftOut.length > 6 ? ` … +${leftOut.length - 6} more` : ''}.` : ''}\nNothing was repaired or changed. Export gives one STL per piece in a ZIP. “Pick pieces again” (top bar) starts over, Undo goes back to the whole file.`, false, 14000);
}

$('btnPick').addEventListener('click', async () => {
  if (!S.objects) return;
  if (S.picked && !(await askUser('Start picking again from the file’s original objects? The pieces you have now (and anything done to them since: repair, cuts, logos…) are dropped.', 'Start again', 'Keep what I have'))) return;
  if (S.picked || S.cut || S.hidden.length) pkShowWhole();
  pkOpen();
});
$('pkAll').addEventListener('click', () => pkSetSel(() => true));
$('pkNone').addEventListener('click', () => pkSetSel(() => false));
$('pkInv').addEventListener('click', () => pkSetSel((i, on) => !on));
const pkFind = (v) => { const q = $('pkFind').value.trim().toLowerCase(); if (!q) { toast('Type part of a name first, e.g. Hair.', true, 3000); return; } let n = 0; pkSetSel((i, on) => (S.objects[i].name.toLowerCase().includes(q) ? (n++, v) : on)); if (!n) toast(`No object has “${q}” in its name.`, true, 3000); };
$('pkFindOn').addEventListener('click', () => pkFind(true));
$('pkFindOff').addEventListener('click', () => pkFind(false));
$('pkFind').addEventListener('keydown', (e) => { if (e.key === 'Enter') pkFind(true); });
$('pkMake').addEventListener('click', pkMake);
$('pkName').addEventListener('keydown', (e) => { if (e.key === 'Enter') pkMake(); });
$('pkLeft').addEventListener('change', (e) => { Pk.keepLeft = e.target.checked; pkRender(); });
$('pkUse').addEventListener('click', () => pkApply());
$('pkCancel').addEventListener('click', () => { pkClose(); });

// click an object in the 3D view to tick / untick it; hovering names it
function pkObjectAt(e) {
  const rc = viewer.pickRay(e.clientX, e.clientY);
  rc.firstHitOnly = true;
  const hit = rc.intersectObjects(Pk.meshes, false)[0];
  return hit ? Pk.meshes.indexOf(hit.object) : -1;
}
{
  const w = $('mainWrap');
  let pd = null, hoverRaf = 0, last = null;
  w.addEventListener('pointerdown', (e) => { if (Pk.on && e.button === 0 && !e.target.closest('#mainTools')) pd = { x: e.clientX, y: e.clientY, moved: false }; });
  w.addEventListener('pointermove', (e) => {
    if (!Pk.on) return;
    if (pd) { if (Math.hypot(e.clientX - pd.x, e.clientY - pd.y) > 4) pd.moved = true; $('pickTip').hidden = true; return; }
    last = { x: e.clientX, y: e.clientY };
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (!Pk.on || !last) return;
      const i = pkObjectAt({ clientX: last.x, clientY: last.y });
      const tip = $('pickTip');
      viewer.el.main.style.cursor = i >= 0 ? 'pointer' : '';
      if (i !== Pk.hover) {
        Pk.hover = i; pkPaint();
        document.querySelectorAll('#pkList li').forEach((li, k) => li.classList.toggle('hov', k === i));
        if (i >= 0) document.querySelectorAll('#pkList li')[i]?.scrollIntoView({ block: 'nearest' });
      }
      if (i >= 0) {
        const r = w.getBoundingClientRect(), o = S.objects[i];
        tip.textContent = o.part >= 0 ? `${Pk.labels[i]} · in “${Pk.parts[o.part].name}”` : `${Pk.labels[i]} · ${Pk.sel.has(i) ? 'ticked' : 'not ticked'}`;
        tip.style.left = Math.min(last.x - r.left + 14, r.width - 220) + 'px'; tip.style.top = (last.y - r.top + 16) + 'px';
        tip.hidden = false;
      } else tip.hidden = true;
    });
  });
  w.addEventListener('pointerleave', () => { if (Pk.on) { $('pickTip').hidden = true; if (Pk.hover >= 0) { Pk.hover = -1; pkPaint(); } } });
  window.addEventListener('pointerup', (e) => {
    if (!pd) return;
    const click = !pd.moved; pd = null;
    if (!Pk.on || !click || !w.contains(e.target)) return;
    const i = pkObjectAt(e);
    if (i >= 0) pkToggle(i);
  });
}

// ------------------------------------------------------------------ size controls
for (const axis of ['X', 'Y', 'Z']) {
  $('dim' + axis).addEventListener('change', (e) => {
    if (!S.geometry) return;
    const cur = bodyDims();
    const key = axis.toLowerCase();
    const val = parseFloat(e.target.value);
    if (!(val > 0) || !cur[key]) { updateBounds(); return; }
    const f = val / cur[key];
    const s = $('lockProp').checked ? [f, f, f] : [key === 'x' ? f : 1, key === 'y' ? f : 1, key === 'z' ? f : 1];
    transformAll(new THREE.Matrix4().makeScale(...s));
  });
}
$('units').addEventListener('change', (e) => {
  if (!S.geometry) return;
  const f = UNIT_MM[e.target.value] / UNIT_MM[S.units];
  S.units = e.target.value;
  transformAll(new THREE.Matrix4().makeScale(f, f, f));
});
document.querySelectorAll('[data-rot]').forEach((b) => b.addEventListener('click', () => {
  if (!S.geometry) return;
  const a = Math.PI / 2;
  const m = new THREE.Matrix4();
  ({ x: () => m.makeRotationX(a), y: () => m.makeRotationY(a), z: () => m.makeRotationZ(a) })[b.dataset.rot]();
  transformAll(m);
  viewer.frame();
}));
$('btnYup').addEventListener('click', () => { if (S.geometry) { transformAll(new THREE.Matrix4().makeRotationX(Math.PI / 2)); viewer.frame(); } });
$('btnBed').addEventListener('click', () => { if (S.geometry) transformAll(new THREE.Matrix4()); });
document.querySelectorAll('[data-cam]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.cam === 'iso') viewer.frame([-1, -1.2, 0.9]); else viewer.frame();
}));
$('sideSel').addEventListener('change', (e) => { viewer.setSide(e.target.value); updateSideDim(); });
$('optSmooth').addEventListener('change', (e) => { modelMat.flatShading = !e.target.checked; modelMat.needsUpdate = true; viewer.requestRender(); });

// ------------------------------------------------------------------ measuring
function syncMeasureUI() {
  const on = measure.on, n = measure.pts.length;
  $('btnMeasure').textContent = on ? 'Stop measuring' : 'Measure along the model';
  $('btnMeasure').classList.toggle('active', on);
  $('measureBanner').hidden = !on;
  $('mBody').hidden = !(on || n);
  $('mClear').hidden = !n;
  viewer.el.main.style.cursor = on ? 'crosshair' : '';
  const ul = $('mList');
  ul.innerHTML = '';
  const segs = measure.segments();
  const tot = measure.total();
  measure.pts.forEach((p, i) => {
    const li = document.createElement('li');
    const len = i < segs.length ? `${i + 1} → ${i + 2}` : `${i + 1}`;
    li.innerHTML = i < segs.length
      ? `<span class="nm">${len}</span><span class="sz">${f1(segs[i])} mm · ${Math.round((segs[i] / tot) * 100)}%</span><button title="Remove point ${i + 1}">×</button>`
      : `<span class="nm">${len} <small class="hint">end</small></span><span class="sz"></span><button title="Remove point ${i + 1}">×</button>`;
    li.querySelector('button').addEventListener('click', () => measure.remove(i));
    ul.appendChild(li);
  });
  $('mTotal').textContent = n > 1 ? `${f1(tot)} mm` : '–';
  const target = parseFloat($('mTarget').value);
  const ok = n > 1 && tot > 0 && target > 0 && S.geometry;
  $('mApply').disabled = !ok;
  if (ok) {
    const f = target / tot, d = bodyDims();
    $('mResult').textContent = Math.abs(f - 1) < 1e-4 ? 'Already that size.' : `Scales the whole model by ×${f.toFixed(3)}, so it ends up ${f1(d.x * f)} × ${f1(d.y * f)} × ${f1(d.z * f)} mm.`;
  } else $('mResult').textContent = n < 2 ? 'Click at least two points.' : '';
}
$('btnMeasure').addEventListener('click', () => {
  if (!S.geometry) { toast('Load a model first.', true, 3000); return; }
  if (!measure.on) setPlacing(false);
  measure.setOn(!measure.on);
});
$('mClear').addEventListener('click', () => measure.clear());
$('mTarget').addEventListener('input', syncMeasureUI);
$('mApply').addEventListener('click', () => {
  const tot = measure.total(), target = parseFloat($('mTarget').value);
  if (!S.geometry || !(tot > 0) || !(target > 0)) return;
  const f = target / tot;
  transformAll(new THREE.Matrix4().makeScale(f, f, f));
  viewer.frame();
  toast(`Scaled by ×${f.toFixed(3)}. The measured pieces now add up to ${f1(measure.total())} mm.`, false, 5000);
});

// ------------------------------------------------------------------ crop
const crop = { min: new THREE.Vector3(), max: new THREE.Vector3() };
const cropUndo = [];
const AXES = ['x', 'y', 'z'];
const cropRow = (a) => document.querySelector(`.crop[data-axis="${a}"]`);
const cropActive = () => {
  const b = bodyBox();
  return AXES.some((a) => crop.min[a] > b.min[a] + 1e-6 || crop.max[a] < b.max[a] - 1e-6);
};

function syncCropUI() {
  const b = bodyBox();
  for (const a of AXES) {
    const row = cropRow(a);
    const lo = b.min[a], hi = b.max[a];
    const step = Math.max((hi - lo) / 2000, 1e-4);
    for (const [cls, val] of [['rmin', crop.min[a]], ['rmax', crop.max[a]]]) {
      const r = row.querySelector('.' + cls);
      r.min = lo; r.max = hi; r.step = step; r.value = val;
    }
    row.querySelector('.cmin').value = f1(crop.min[a]);
    row.querySelector('.cmax').value = f1(crop.max[a]);
  }
}

function applyCropPreview() {
  const active = S.geometry && cropActive();
  if (active) {
    // Only add a plane for a side that is really being cut: a plane lying exactly on the model's own face would flicker.
    const b = bodyBox();
    const planes = [];
    for (const a of AXES) {
      const n = new THREE.Vector3();
      if (crop.min[a] > b.min[a] + 1e-6) { n.set(0, 0, 0)[a] = 1; planes.push(new THREE.Plane(n.clone(), -crop.min[a])); }
      if (crop.max[a] < b.max[a] - 1e-6) { n.set(0, 0, 0)[a] = -1; planes.push(new THREE.Plane(n.clone(), crop.max[a])); }
    }
    modelMat.clippingPlanes = planes;
    const s = new THREE.Vector3().subVectors(crop.max, crop.min);
    $('cropInfo').textContent = `${f1(s.x)} × ${f1(s.y)} × ${f1(s.z)} mm`;
    viewer.setCropBox(new THREE.Box3(crop.min.clone(), crop.max.clone()));
  } else {
    modelMat.clippingPlanes = null;
    $('cropInfo').textContent = 'no crop';
    viewer.setCropBox(null);
  }
  modelMat.needsUpdate = true;
  $('btnCropApply').disabled = !active;
  refreshUndo();
  viewer.requestRender();
}

function resetCrop() {
  if (S.geometry) { crop.min.copy(bodyBox().min); crop.max.copy(bodyBox().max); }
  syncCropUI();
  applyCropPreview();
  keysGeometryChanged();
}

const MIN_GAP = 0.1;
function setCrop(a, which, v) {
  const b = bodyBox();
  if (!Number.isFinite(v)) return;
  if (which === 'min') crop.min[a] = Math.min(Math.max(v, b.min[a]), crop.max[a] - MIN_GAP);
  else crop.max[a] = Math.max(Math.min(v, b.max[a]), crop.min[a] + MIN_GAP);
  invalidatePreview();
  syncCropUI();
  applyCropPreview();
}
for (const a of AXES) {
  const row = cropRow(a);
  row.querySelector('.rmin').addEventListener('input', (e) => setCrop(a, 'min', parseFloat(e.target.value)));
  row.querySelector('.rmax').addEventListener('input', (e) => setCrop(a, 'max', parseFloat(e.target.value)));
  row.querySelector('.cmin').addEventListener('change', (e) => setCrop(a, 'min', parseFloat(e.target.value)));
  row.querySelector('.cmax').addEventListener('change', (e) => setCrop(a, 'max', parseFloat(e.target.value)));
}
$('btnCropReset').addEventListener('click', resetCrop);

/** Crop and logos only make sense on a model that is still one piece. */
function partLocked() {
  if (S.hidden.length) { toast('Some parts are hidden. Show them again (Parts box, top right) before adding logos or cropping.', true, 7000); return true; }
  if (S.cut) { toast('This model is already cut into parts. Undo the cut first (Cut with keys tab → Undo), then add logos or crop.', true, 7000); return true; }
  return false;
}
function snapshot() {
  return {
    geometry: S.geometry.clone(),
    partNames: S.partNames,
    hidden: S.hidden.slice(),
    items: logos.items.slice(),
    frames: logos.items.map((it) => ({ it, pos: it.frame.pos.clone(), n: it.frame.n.clone(), u: it.frame.u.clone() })),
  };
}
function pushUndo(snap) {
  cropUndo.push(snap);
  if (cropUndo.length > 10) cropUndo.shift();
  refreshUndo();
}
function refreshUndo() {
  $('btnCropUndo').disabled = cropUndo.length === 0;
  $('btnLogoUndo').disabled = cropUndo.length === 0;
  $('btnKeysUndo').disabled = cropUndo.length === 0;
  $('wUndo').disabled = cropUndo.length === 0;
  $('hwUndo').disabled = cropUndo.length === 0;
  $('pUndo').disabled = cropUndo.length === 0;
}

$('btnCropApply').addEventListener('click', async () => {
  if (!S.geometry || !cropActive()) return;
  if (partLocked()) return;
  busy('Cropping…');
  await paint();
  try {
    const snap = snapshot();
    const { soup, loose } = await geo.cropSoup(geo.soupFromGeometry(S.geometry), crop.min.clone(), crop.max.clone());
    pushUndo(snap);
    installGeometry(geo.geometryFromSoup(soup));
    transformAll(new THREE.Matrix4(), true); // re-seat on the bed (logos follow)
    updateInfo(true);
    toast(loose ? 'Cropped. This model has open edges, so the cut may have small gaps. Check the Mesh check line.' : 'Cropped. The cut face is closed so the model stays solid.', loose, 5000);
  } catch (e) {
    console.error(e);
    toast('Crop failed: ' + (e.message || e), true, 8000);
  } finally { busy(false); }
});

function undo() {
  const snap = cropUndo.pop();
  if (!snap) return;
  invalidatePreview();
  installGeometry(snap.geometry);
  S.partNames = snap.partNames;
  S.hidden = (snap.hidden || []).slice();
  logos.items = snap.items.slice();
  for (const f of snap.frames) { f.it.frame.pos.copy(f.pos); f.it.frame.n.copy(f.n); f.it.frame.u.copy(f.u); }
  if (!logos.items.includes(logos.selected)) logos.selected = logos.items[logos.items.length - 1] || null;
  S.geometry.computeBoundingBox();
  S.geometry.computeBoundingSphere();
  logos.rebuildAll();
  updateInfo(true);
  updateBounds();
  resetCrop();
  refreshUndo();
  renderLogoList();
  renderLogoProps();
}
$('btnCropUndo').addEventListener('click', undo);
$('btnLogoUndo').addEventListener('click', undo);

// ------------------------------------------------------------------ repair
/** Make the model a closed solid. Returns true when it ends up watertight. */
/** Repair a model made of several parts (a group of files, or a cut): every part on its own, so they never get joined to each other. */
async function repairParts() {
  if (S.analysis.watertight) { toast('Every part is already watertight: nothing to repair.'); return true; }
  busy('Repairing the parts…');
  await paint();
  try {
    const snap = snapshot();
    const names = S.partNames || [];
    const soups = geo.partSoups(S.geometry);
    const out = [], fixed = [], rebuilt = [], stuck = [];
    let rebuild = null;
    for (let i = 0; i < soups.length; i++) {
      const nm = names[i] || partName(i + 1);
      busy(`Repairing ${nm} (${i + 1} of ${soups.length})…`);
      await paint();
      let g = geo.geometryFromSoup(soups[i].slice());
      let an = geo.analyze(g);
      if (!an.watertight) {
        const r = repair.repairGeometry(g);
        g = r.geometry; an = r.report.after;
        if (an.watertight) fixed.push(nm);
        else {
          if (rebuild === null) {
            busy(false);
            rebuild = await askUser(`${nm} still has ${an.open + an.nonManifold + an.flipped} problem edges after the standard repair.\n\nRebuild the parts that need it as fresh solids?\n(Takes a little while, and details finer than about 1% of a part’s size get smoothed away.)`, 'Rebuild as solid', 'Keep partial repair');
            busy('Repairing the parts…');
            await paint();
          }
          if (rebuild) {
            try { g = await repair.rebuildSolid(g, (n) => busy(`Rebuilding ${nm} as a solid… (${Math.round(n / 1000)}k samples)`)); rebuilt.push(nm); }
            catch (err) { console.warn(err); stuck.push(nm); }
          } else stuck.push(nm);
        }
      }
      out.push(geo.soupFromGeometry(g));
    }
    pushUndo(snap);
    installGeometry(geo.geometryFromParts(out));
    transformAll(new THREE.Matrix4(), false);
    updateInfo(true);
    const bits = [];
    if (fixed.length) bits.push(`repaired: ${fixed.join(', ')}`);
    if (rebuilt.length) bits.push(`rebuilt as new solids: ${rebuilt.join(', ')}`);
    if (stuck.length) bits.push(`still not watertight: ${stuck.join(', ')}`);
    toast(`${stuck.length ? 'Repaired as far as possible' : 'Every part is watertight now'} (${bits.join('; ')}). Undo is available.`, stuck.length > 0, 9000);
    return !stuck.length;
  } catch (e) {
    console.error(e);
    toast('Repair failed: ' + (e.message || e), true, 9000);
    return false;
  } finally { busy(false); }
}

async function repairModel({ keepKeys = false } = {}) {
  if (!S.geometry) return false;
  if (S.cut || S.hidden.length) return repairParts();
  if (S.analysis.watertight) { toast('This model is already watertight: nothing to repair.'); return true; }
  busy('Repairing model…');
  await paint();
  try {
    const snap = snapshot();
    const { geometry, report } = repair.repairGeometry(S.geometry);
    let g = geometry, an = report.after, rebuilt = false;
    if (!an.watertight) {
      busy(false);
      const left = an.open + an.nonManifold + an.flipped;
      const ok = await askUser(`Standard repair fixed ${Math.max(0, report.before.open + report.before.nonManifold + report.before.flipped - left)} problem edges but ${left} remain.\n\nRebuild the model as a fresh solid instead?\n(Takes a little while, and details finer than about 1% of the model’s size get smoothed away.)`, 'Rebuild as solid', 'Keep partial repair');
      if (!ok) {
        // keep the partial fix: it is still closer to a solid
        pushUndo(snap); installGeometry(g); keepKeysOnce = keepKeys; transformAll(new THREE.Matrix4(), false); updateInfo(true);
        toast(`Partly repaired: ${left} problem edges remain.`, true, 7000);
        return false;
      }
      busy('Rebuilding the model as a solid…');
      await paint();
      try {
        g = await repair.rebuildSolid(g, (n) => busy(`Rebuilding the model as a solid… (${Math.round(n / 1000)}k samples)`));
        an = geo.analyze(g);
        rebuilt = true;
      } catch (err) {
        console.warn(err);
        pushUndo(snap); installGeometry(g); keepKeysOnce = keepKeys; transformAll(new THREE.Matrix4(), false); updateInfo(true);
        toast(`${err.message}\nThe partial repair was kept (${left} problem edges remain).`, true, 11000);
        return false;
      }
    }
    pushUndo(snap);
    installGeometry(g);
    keepKeysOnce = keepKeys;
    transformAll(new THREE.Matrix4(), false); // logos follow; the shape is unchanged (or rebuilt in place)
    updateInfo(true);
    const bits = [];
    if (rebuilt) bits.push('rebuilt as a new solid');
    else {
      if (report.holes) bits.push(`${report.holes} hole${report.holes === 1 ? '' : 's'} filled`);
      if (report.welded) bits.push(`${report.welded} loose vertices joined`);
      if (report.flippedFaces || report.flippedShells) bits.push('face directions fixed');
      if (report.removedFaces) bits.push(`${report.removedFaces} duplicate / bad faces removed`);
      if (report.strays) bits.push(`${report.strays} stray faces removed`);
    }
    toast(`${an.watertight ? 'Repaired: the model is watertight now' : `Repaired as far as possible: ${an.open + an.nonManifold + an.flipped} problem edges remain`} (${bits.join(', ') || 'cleaned up'}). Undo is available.`, !an.watertight, 9000);
    return an.watertight;
  } catch (e) {
    console.error(e);
    toast('Repair failed: ' + (e.message || e), true, 9000);
    return false;
  } finally { busy(false); }
}
$('btnRepair').addEventListener('click', () => repairModel());

// ------------------------------------------------------------------ split into parts
// A file often holds several objects that don't touch (a doll's limbs, a kit of pieces). Count them, and split them into
// parts in one go, the same kind of parts a cut makes: own colour, own name, own STL in the export ZIP, still cuttable.
let splitPlan = null; // { g, pieces: soups per visible part }
function planSplit() {
  if (splitPlan && splitPlan.g === S.geometry) return splitPlan;
  splitPlan = { g: S.geometry, pieces: geo.partSoups(S.geometry).map((sp) => geo.splitSolids(sp)) };
  return splitPlan;
}
function syncSplit() {
  const b = $('btnSplit');
  if (!S.geometry) { b.hidden = true; return; }
  let p;
  try { p = planSplit(); } catch (e) { console.warn('split count failed', e); b.hidden = true; return; }
  const extra = p.pieces.reduce((n, l) => n + l.length - 1, 0);
  b.hidden = extra < 1;
  if (extra < 1) return;
  const now = p.pieces.length, after = now + extra;
  b.textContent = now > 1 ? `Split parts (${now} → ${after})` : `Split into ${after} parts`;
  b.classList.add('accent');
}
$('btnSplit').addEventListener('click', async () => {
  if (!S.geometry) return;
  busy('Splitting into parts…');
  await paint();
  try {
    const p = planSplit();
    const names = visNames();
    const single = p.pieces.length === 1 && !S.partNames;
    const soups = [], outNames = [];
    const taken = new Set(S.hidden.map((h) => h.name));
    const uniq = (n) => { let m = n, k = 2; while (taken.has(m)) m = `${n}_${k++}`; taken.add(m); return m; };
    let partNo = 0;
    const soupTotal = p.pieces.reduce((n, l) => n + l.length, 0);
    p.pieces.forEach((list, i) => {
      const stem = single ? 'part' : names[i];
      const auto = isAutoName(stem);
      const w = String(list.length).length;
      list.forEach((sp, j) => { soups.push(sp); outNames.push(uniq(auto ? partName(++partNo, soupTotal) : list.length === 1 ? stem : `${stem}_${String(j + 1).padStart(Math.max(2, w), '0')}`)); });
    });
    const before = p.pieces.length;
    const snap = snapshot();
    pushUndo(snap);
    partSel = 0;
    rebuildFromParts(soups, outNames);
    toast(`Split into ${soups.length} parts${before > 1 ? ` (was ${before})` : ''}. Each has its own colour and its own STL in the export ZIP; use the Parts list (top right) to rename or hide them, and Cut with keys still works on them. Undo is available.`, false, 9000);
  } catch (e) {
    console.error(e);
    toast('Split failed: ' + (e.message || e), true, 9000);
  } finally { busy(false); }
});

// ------------------------------------------------------------------ cut with keys (dovetail)
// The cut plane crosses the model in one or more separate pieces (e.g. left arm, torso, right arm). Each key is its own
// object sitting on that plane; keys can be auto-placed per piece, added, dragged, resized, flipped and deleted.
// The plane can be tilted: all key work happens in a local frame where the plane is z = 0 (x/y run across it), and results
// are rotated back. `axis` + two tilt angles give the plane's normal; `pos` is its distance from the origin along it.
const K = { off: new Set(), axis: 'z', tp: 0, tq: 0, pos: 0, style: 'cone', edge: 'inside', size: 0, sides: 6, stub: 40, straight: 50, rodMode: 'pin', wall: 2, angle: 15, clear: 1, slide: 'x', slideSign: 1, per: 1, manual: false, sel: null, frame: null, picking: false };
let keys = [];
let keySeq = 0;
let sec = null; // cross-section pieces at the plane
let cutTab = 'crop';
let keysStale = true;
const keysGroup = new THREE.Group();
keysGroup.matrixAutoUpdate = false;
viewer.scene.add(keysGroup);
let keyDrag = null;
// Several cut planes can be set up before cutting. The plane being edited lives in K / keys; the others are stored here.
let planes = [];
let activeP = null;
let planeSeq = 0;
const PLANE_PROPS = ['off', 'axis', 'tp', 'tq', 'pos', 'manual', 'sel', 'slide', 'slideSign'];
const newPlane = () => ({ id: ++planeSeq, keys: [], box: null, off: new Set() });
/** Copy what is being edited into its plane object. */
function savePlane() {
  const P = activeP; if (!P) return;
  for (const p of PLANE_PROPS) P[p] = K[p];
  P.keys = keys;
  P.box = sec ? sec.box.slice() : P.box;
}
function loadPlane(P) {
  activeP = P;
  for (const p of PLANE_PROPS) K[p] = P[p];
  keys = P.keys;
}
const planesGroup = new THREE.Group(); // the other planes, drawn dim
viewer.scene.add(planesGroup);

const inPlane = (axis) => AXES.filter((a) => a !== axis);
const AXIS_NAME = { x: 'X (left–right)', y: 'Y (front–back)', z: 'Z (up–down)' };
const ENTRY_NAME = { x: ['the left', 'the right'], y: ['the front', 'the back'], z: ['below', 'above'] };
const inCut = () => cutTab === 'keys' || cutTab === 'planes';
const keysActive = () => inCut() && !!S.geometry;
const selKey = () => keys.find((k) => k.id === K.sel) || null;
/** A key that will be used: it sits in a piece, and that piece is ticked under “Pieces to cut”. */
const keyLive = (k, off = K.off) => k.isl >= 0 && !off.has(k.part);

const E = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
const rad = (d) => (d * Math.PI) / 180;
/** The slide direction in the plane's own frame: 'x' runs along the first in-plane axis, 'y' along the second. */
const localSlide = (k = K) => (k.slide === inPlane(K.axis)[0] ? 'x' : 'y');
function planeNormal(P = K) {
  const [p, q] = inPlane(P.axis);
  return E[P.axis].clone().addScaledVector(E[p], Math.tan(rad(P.tp))).addScaledVector(E[q], Math.tan(rad(P.tq))).normalize();
}
/** World -> plane frame (M) and back (Minv), plus the plane normal. */
function planeFrame(P = K) {
  const [p, q] = inPlane(P.axis);
  const n = planeNormal(P);
  const ex = E[p].clone().addScaledVector(n, -E[p].dot(n)).normalize();
  const ey = E[q].clone().addScaledVector(n, -E[q].dot(n)); ey.addScaledVector(ex, -ey.dot(ex)).normalize();
  const M = new THREE.Matrix4().set(ex.x, ex.y, ex.z, 0, ey.x, ey.y, ey.z, 0, n.x, n.y, n.z, -P.pos, 0, 0, 0, 1);
  return { n, ex, ey, M, Minv: M.clone().invert() };
}
/** How far the model reaches along the plane normal. */
function projRange() {
  const n = planeNormal(), a = S.geometry.attributes.position.array;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < a.length; i += 3) { const d = a[i] * n.x + a[i + 1] * n.y + a[i + 2] * n.z; if (d < lo) lo = d; if (d > hi) hi = d; }
  return [lo, hi];
}
function keyOpts() {
  return { axis: 'z', pos: 0, slide: localSlide(), slideSign: K.slideSign, style: K.style, sides: K.sides, stub: K.stub / 100, angle: K.angle, clearance: K.clear };
}
const toWorld = (u, v) => new THREE.Vector3(u, v, 0); // plane-frame point (the key group carries the frame's transform)

const fillsPiece = (k) => k.style === 'plug' || k.style === 'flat' || (k.style === 'cone' && !k.size); // one per piece: it follows the whole outline
function keySizeFor(r, style = K.style) {
  if (style === 'rod') { const d = Math.round(Math.min(Math.max(r * 0.6, 3), 10) * 2) / 2; return { width: d, length: d, depth: Math.round(Math.min(Math.max(d * 1.5, 5), 15) * 2) / 2 }; }
  if (style === 'plug') { const d = Math.round(Math.min(Math.max(r * 1.2, 6), 25) * 2) / 2; return { width: d, length: d, depth: d }; }
  const width = Math.round(Math.min(Math.max(r * 0.9, 4), 30) * 2) / 2;
  const depth = style === 'cone' ? Math.round(Math.min(Math.max(r * 0.8, 4), 14) * 2) / 2 : Math.round(Math.min(Math.max(width * 0.4, 1.5), 10) * 2) / 2;
  return { width, length: Math.round(width * 1.25 * 2) / 2, depth };
}
/** The settings that belong to one key (it starts with the defaults, or a copy of the key it was added next to). */
const FIT = ['style', 'edge', 'size', 'sides', 'stub', 'straight', 'rodMode', 'wall', 'angle', 'slide', 'slideSign'];
const fitOf = (src) => Object.fromEntries(FIT.map((p) => [p, src[p]]));
function makeKey(u, v, r, side = 'lower', from = K) {
  return { id: ++keySeq, u, v, side, ...keySizeFor(from.style === 'cone' && from.size ? from.size / 2 : r, from.style), ...fitOf(from) };
}

/** The outline a cone key follows: the piece itself, or with its holes filled in when the key should reach the whole outside edge. */
const keyShape = (isl, k = K) => (k.style === 'cone' && k.edge === 'outer' ? geo.outerOnly(isl) : isl);
const coneWall = (k) => (k.edge === 'outer' ? K.clear / 2 + 0.1 : k.wall);

/** Keys for one piece of the cut, in its roomiest spot (null when it has no room). A flat cut has no key to fit, so any spot will do. */
function placeKeysIn(isl) {
  const pts = geo.placeInIsland(keyShape(isl), fillsPiece(K) ? 1 : K.per); // a cone with no size set fills its whole piece: one per piece
  if (!pts.length || (K.style !== 'flat' && pts[0].r < 2.5)) return null;
  return pts.map((p) => {
    // several keys share the piece: keep each one's footprint (about 0.72 × r) clear of its neighbours
    let r = p.r;
    for (const q of pts) if (q !== p) r = Math.min(r, (Math.hypot(p.u - q.u, p.v - q.v) / 2 - 1) / 0.72);
    return makeKey(p.u, p.v, Math.max(r, 1));
  });
}
/** Put keys in the roomiest spot of every piece of the cut (except pieces unticked under “Pieces to cut”). */
function autoPlace() {
  keys = [];
  K.sel = null;
  if (!sec) return;
  let skipped = 0;
  for (const isl of sec.islands) {
    if (K.off.has(isl.part)) continue;
    const ks = placeKeysIn(isl);
    if (!ks) { skipped++; continue; }
    keys.push(...ks);
  }
  K.sel = keys[0]?.id ?? null;
  K.skipped = skipped;
  K.manual = false;
}

/** A flat cut needs no key, but the cutter works from "a key in each piece": give every ticked piece the plane crosses that has none a marker-only flat key. */
function addFlatMarkers(list, section, off) {
  if (!section) return 0;
  let n = 0;
  section.islands.forEach((isl, i) => {
    if (off.has(isl.part) || list.some((k) => k.isl === i)) return;
    const p = geo.placeInIsland(isl, 1)[0];
    const [u, v] = p ? [p.u, p.v] : [(isl.box[0] + isl.box[2]) / 2, (isl.box[1] + isl.box[3]) / 2];
    const k = makeKey(u, v, Math.max(p ? p.r : 1, 1));
    k.style = 'flat'; k.isl = i; k.part = isl.part; k.marker = true;
    list.push(k); n++;
  });
  return n;
}
/** How many pieces a flat-style plane would cut with no keys placed at all. */
const flatReady = (list, section, off) => (!section ? 0 : section.islands.filter((isl, i) => !off.has(isl.part) && !list.some((k) => k.isl === i && keyLive(k, off))).length);

function chooseSlide() {
  const b = bodyBox().getSize(new THREE.Vector3());
  const [p, q] = inPlane(K.axis);
  K.slide = b[p] >= b[q] ? p : q;
  K.slideSign = 1;
}

/** The pieces a plane cuts through in geometry g, in the plane's own frame. */
function sectionFor(g, frame) {
  const src = g.attributes.position.array, local = new Float32Array(src.length);
  const e = frame.M.elements;
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i], y = src[i + 1], z = src[i + 2];
    local[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
    local[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    local[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  return geo.sectionIslands(local, g.index.array, 'z', 0, g.attributes.part?.array);
}

function computeSection() {
  const g = S.geometry;
  K.frame = g ? planeFrame() : null;
  sec = g ? sectionFor(g, K.frame) : null;
  if (!sec) $('kPieces').textContent = 'plane misses the model';
  if (!K.manual) autoPlace();
}

/** Which piece a key sits in, how far its socket must open to reach the edge, and whether it fits there. */
function deriveKey(k) {
  k.isl = sec ? sec.islands.findIndex((i) => geo.inIsland(keyShape(i, k), k.u, k.v)) : -1;
  k.part = k.isl >= 0 ? sec.islands[k.isl].part : 0;
  k.slotLen = k.length / 2;
  k.tight = false;
  k.poly = null;
  k.reach = Math.hypot(k.width, k.length) / 2;
  k.fit = { style: k.style, sides: k.sides, stub: k.stub / 100, straight: (k.straight ?? 50) / 100, rodMode: k.rodMode || 'pin', wall: k.wall, angle: k.angle, slide: localSlide(k), slideSign: k.slideSign };
  k.shape = null;
  if (k.isl >= 0 && k.style === 'plug') {
    k.shape = sec.islands[k.isl];
    k.reach = Math.sqrt(k.shape.area / Math.PI);
  } else if (k.isl >= 0 && k.style === 'cone') {
    const c = geo.conePolygon(keyShape(sec.islands[k.isl], k), k.u, k.v, k.sides, coneWall(k), k.size ? k.size / 2 : Infinity);
    k.poly = c.poly; k.reach = c.rmax; k.tight = c.rmax < 3;
  } else if (k.isl >= 0 && k.style === 'rod') {
    k.length = k.width; k.reach = k.width / 2;
    k.tight = geo.edgeDistance(sec.islands[k.isl], k.u, k.v) < k.width / 2 + K.clear / 2 + 1; // under 1 mm of material left beside the hole
  } else if (k.isl >= 0 && k.style === 'flat') {
    k.reach = Math.sqrt(sec.islands[k.isl].area / Math.PI);
  } else if (k.isl >= 0) {
    const isl = sec.islands[k.isl];
    if (k.style === 'dovetail') {
      const d = geo.exitDistance(isl, k.u, k.v, localSlide(k), 'z', k.slideSign, k.length / 2);
      if (Number.isFinite(d)) k.slotLen = d;
    }
    k.tight = geo.edgeDistance(isl, k.u, k.v) < Math.hypot(k.width, k.length) / 2 * 0.95;
  }
}

/** Two keys whose footprints overlap would cut into each other. */
function markClashes() {
  for (const k of keys) {
    k.clash = keys.some((o) => {
      if (o === k) return false;
      if ((fillsPiece(k) || fillsPiece(o)) && k.isl >= 0 && o.isl === k.isl) return true; // a cone with no size, or a plug, fills its whole piece
      if ((k.style === 'plug' || o.style === 'plug') && k.isl >= 0 && o.isl >= 0) return false; // different pieces never touch
      const d = Math.hypot(k.u - o.u, k.v - o.v);
      if (k.style === 'rod' && o.style === 'rod') return d < k.reach + o.reach + K.clear + 1;
      return k.style === 'cone' && o.style === 'cone' ? d < k.reach + o.reach + K.clear : d < (k.reach + o.reach) * 0.8 + K.clear;
    });
  }
}

function setSeeThrough(on) {
  if (modelMat.transparent === on) return;
  modelMat.transparent = on; modelMat.opacity = on ? 0.28 : 1; modelMat.depthWrite = !on;
  modelMat.needsUpdate = true;
}

function clearKeysGroup() {
  for (const grp of [keysGroup, planesGroup]) for (const c of grp.children.slice()) { grp.remove(c); c.geometry?.dispose(); c.material?.dispose(); }
}

function drawKeys() {
  clearKeysGroup();
  const on = keysActive();
  setSeeThrough(on);
  if (!on || !sec) { viewer.requestRender(); return; }
  const pt = (u, v) => [u, v, 0];
  keysGroup.matrix.copy(K.frame.Minv); keysGroup.matrixWorldNeedsUpdate = true; keysGroup.updateMatrixWorld(true);
  // the cut plane + the pieces it cuts through
  const mu = (sec.box[2] - sec.box[0]) * 0.08 + 2, mv = (sec.box[3] - sec.box[1]) * 0.08 + 2;
  const cs = [pt(sec.box[0] - mu, sec.box[1] - mv), pt(sec.box[2] + mu, sec.box[1] - mv), pt(sec.box[2] + mu, sec.box[3] + mv), pt(sec.box[0] - mu, sec.box[3] + mv)];
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.Float32BufferAttribute(cs.flat(), 3));
  pg.setIndex([0, 1, 2, 0, 2, 3]);
  const plane = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ color: 0x39d0ff, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false }));
  plane.userData.isPlane = true;
  keysGroup.add(plane);
  keys.forEach(deriveKey);
  const keyedIsl = new Set(keys.filter((k) => keyLive(k)).map((k) => k.isl));
  sec.islands.forEach((isl, i) => {
    for (const loop of [isl.outer, ...isl.holes]) {
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.Float32BufferAttribute(loop.flatMap(([u, v]) => pt(u, v)), 3));
      // pieces without a key are not cut: shown dim
      keysGroup.add(new THREE.LineLoop(lg, new THREE.LineBasicMaterial({ color: keyedIsl.has(i) ? 0x39d0ff : 0x5b6676 })));
    }
  });
  $('kPieces').textContent = `${keyedIsl.size} of ${sec.islands.length} piece${sec.islands.length === 1 ? '' : 's'} will be cut`;
  // keys
  markClashes();
  for (const k of keys) {
    if (k.isl >= 0 && K.off.has(k.part)) continue; // its piece is unticked: nothing to show
    const selected = k.id === K.sel;
    const bad = k.isl < 0 || k.clash;
    const colour = bad ? 0xff4d4d : selected ? 0xffd166 : k.tight ? 0xffa94d : 0x3fdc7a;
    const sol = geo.keySolid(keyOpts(), k);
    if (k.style === 'plug') { k.thin = !!sol.thin; k.wallThin = k.wall < 1.5; k.tight = k.thin; }
    if (k.style === 'plug' && !sol.small.length) { // nothing to show: the wasm is still loading, or the piece is too thin
      if (!geo.manifoldReady() && !drawKeys.waiting) { drawKeys.waiting = true; geo.getManifold().then(() => { drawKeys.waiting = false; keysChanged(); }); }
      const pr = Math.max(0.8, k.reach * 0.14);
      const pin = new THREE.Mesh(new THREE.SphereGeometry(pr, 14, 10), new THREE.MeshBasicMaterial({ color: 0xff4d4d, depthTest: false }));
      pin.position.copy(toWorld(k.u, k.v)); pin.renderOrder = 10; pin.userData.keyId = k.id;
      keysGroup.add(pin);
      continue;
    }
    if (k.style === 'flat' && k.isl >= 0) { // a clean cut: tint the whole piece, there is nothing to draw for a key
      const isl = sec.islands[k.isl];
      const shape = new THREE.Shape(isl.outer.map(([u, v]) => new THREE.Vector2(u, v)));
      for (const h of isl.holes) shape.holes.push(new THREE.Path(h.map(([u, v]) => new THREE.Vector2(u, v))));
      keysGroup.add(new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: selected ? 0.35 : 0.22, side: THREE.DoubleSide, depthWrite: false })));
    }
    if (sol.small.length) {
      const kg = geo.previewGeometry(sol.small);
      const body = new THREE.Mesh(kg, new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: selected ? 0.8 : 0.6, depthWrite: false }));
      body.userData.keyId = k.id;
      keysGroup.add(body);
      keysGroup.add(new THREE.LineSegments(new THREE.EdgesGeometry(kg), new THREE.LineBasicMaterial({ color: selected ? 0xffffff : 0xc8ffd9 })));
    }
    if (sol.big.length) keysGroup.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo.previewGeometry(sol.big)), new THREE.LineBasicMaterial({ color: 0xff6b6b })));
    for (const h of [sol.holeLo, sol.holeHi]) { // holes with nothing in them: shown in red, as a socket is
      if (!h || !h.length) continue;
      const hg = geo.previewGeometry(h);
      const hb = new THREE.Mesh(hg, new THREE.MeshBasicMaterial({ color: bad ? 0xff4d4d : selected ? 0xffd166 : 0xff6b6b, transparent: true, opacity: selected ? 0.55 : 0.4, depthWrite: false }));
      hb.userData.keyId = k.id;
      keysGroup.add(hb);
      keysGroup.add(new THREE.LineSegments(new THREE.EdgesGeometry(hg), new THREE.LineBasicMaterial({ color: 0xff9b9b })));
    }
    // pin marking the exact spot
    const r = Math.max(0.8, k.style === 'cone' || k.style === 'flat' ? (k.reach || 6) * 0.14 : Math.min(k.width, k.length) * 0.12);
    const pin = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), new THREE.MeshBasicMaterial({ color: selected ? 0xffffff : colour, depthTest: false }));
    pin.position.copy(toWorld(k.u, k.v));
    pin.renderOrder = 10;
    pin.userData.keyId = k.id;
    keysGroup.add(pin);
  }
  // the other planes: a dim sheet and a pin for each of their keys
  planes.forEach((P, pi) => {
    if (P === activeP || !P.box) return;
    const fr = planeFrame(P), b = P.box;
    const mu2 = (b[2] - b[0]) * 0.08 + 2, mv2 = (b[3] - b[1]) * 0.08 + 2;
    const w = (u, v) => new THREE.Vector3(u, v, 0).applyMatrix4(fr.Minv);
    const quad = [w(b[0] - mu2, b[1] - mv2), w(b[2] + mu2, b[1] - mv2), w(b[2] + mu2, b[3] + mv2), w(b[0] - mu2, b[3] + mv2)];
    const qg = new THREE.BufferGeometry().setFromPoints(quad);
    qg.setIndex([0, 1, 2, 0, 2, 3]);
    planesGroup.add(new THREE.Mesh(qg, new THREE.MeshBasicMaterial({ color: 0xb48cff, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false })));
    planesGroup.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(quad), new THREE.LineBasicMaterial({ color: 0xb48cff })));
    for (const k of P.keys) {
      const r = Math.max(0.8, k.style === 'cone' ? (k.reach || 6) * 0.14 : Math.min(k.width, k.length) * 0.12);
      const pin = new THREE.Mesh(new THREE.SphereGeometry(r, 12, 8), new THREE.MeshBasicMaterial({ color: 0xb48cff, depthTest: false }));
      pin.position.copy(w(k.u, k.v));
      pin.renderOrder = 9;
      planesGroup.add(pin);
    }
  });
  keysGroup.traverse((o) => o.layers.set(1)); // helper layer: main view only
  planesGroup.traverse((o) => o.layers.set(1));
  viewer.requestRender();
}

const RODTXT = { pin: 'pin &amp; hole', hole2: 'hole in both', hole1: 'hole in one part' };
const keyWarnHTML = (k) => k.style === 'plug' && k.thin ? '<span class="warn" title="This piece is too thin for a plug after the skin is kept: the joint would be fragile. Make the skin smaller, move the plane to a thicker spot, or use another key shape.">⚠ too thin</span>'
  : k.style === 'plug' && k.wallThin ? '<span class="warn" title="Less than 1.5 mm of skin is left around the plug: the wall of the other part will be fragile.">⚠ thin skin</span>'
  : k.clash ? '<span class="warn" title="Too close to another key: they would cut into each other">⚠ overlaps</span>' : k.isl < 0 ? '<span class="warn" title="Outside the model: this key will be skipped">⚠ outside</span>' : k.tight ? '<span class="warn" title="Close to the edge of its piece: the key may be cut off">⚠ near edge</span>' : '';
const keySizeTxt = (k) => k.style === 'flat' ? 'no key' : k.style === 'rod' ? `⌀${f1(k.width)} × ${f1(k.depth)}` : k.style === 'plug' ? `${f1(k.depth)} deep` : k.style === 'cone' ? `⌀${f1(k.reach * 2)} × ${f1(k.depth)}` : `${f1(k.width)}×${f1(k.length)}×${f1(k.depth)}`;
const keyTagTxt = (k) => k.style === 'flat' ? 'flat cut' : k.style === 'rod' ? `rod, ${RODTXT[k.rodMode || 'pin']}` : k.style === 'plug' ? 'plug &amp; socket' : k.style === 'cone' ? `${k.sides}-side cone${k.edge === 'outer' ? ', outer' : ', inner'}` : k.style;
/** One row of a key list: click to pick it, × to delete it. */
function keyRow(k, i, selected, onSelect, onDelete) {
  const li = document.createElement('li');
  li.className = 'krow' + (selected ? ' sel' : '');
  li.innerHTML = `<span class="car">${selected ? '▾' : '▸'}</span><span class="nm">Key ${i + 1} <small>${keyTagTxt(k)}</small></span><span class="sz">${keySizeTxt(k)}</span>${keyWarnHTML(k)}`;
  const x = document.createElement('button');
  x.className = 'x'; x.textContent = '×'; x.title = 'Delete this key';
  x.addEventListener('click', (e) => { e.stopPropagation(); onDelete(); });
  li.appendChild(x);
  li.addEventListener('click', onSelect);
  return li;
}
function deleteKey(k, P = activeP) {
  if (!k) return;
  if (P === activeP) {
    keys = keys.filter((x) => x !== k);
    if (K.sel === k.id) K.sel = null;
    K.manual = true;
    refreshKeys();
  } else {
    P.keys = P.keys.filter((x) => x !== k);
    if (P.sel === k.id) P.sel = null;
    P.manual = true;
    drawKeys(); renderPlaneList();
  }
}
// the selected key's settings open right under its row (the row list is rebuilt around them, so a box being typed in keeps focus)
const propsLi = document.createElement('li');
propsLi.className = 'kprops';
{ const kp = $('keyProps'); kp.hidden = false; propsLi.appendChild(kp); $('keyList').appendChild(propsLi); }
function renderKeyList() {
  const ul = $('keyList');
  for (const c of [...ul.children]) if (c !== propsLi) c.remove();
  if (!propsLi.parentNode) ul.appendChild(propsLi);
  const si = keys.findIndex((k) => k.id === K.sel);
  keys.forEach((k, i) => {
    const li = keyRow(k, i, i === si, () => selectKey(k.id === K.sel ? null : k.id), () => deleteKey(k));
    if (si >= 0 && i <= si) ul.insertBefore(li, propsLi); else ul.appendChild(li);
  });
  if (!keys.length) {
    const li = document.createElement('li'); li.className = 'empty';
    li.textContent = sec ? (K.style === 'flat' ? 'No keys needed for a flat cut: just press the Cut button.' : 'No keys on this plane yet: press + Add key or Auto-place.') : 'The plane doesn’t pass through the model: move it first.';
    ul.appendChild(li);
  }
  propsLi.hidden = si < 0;
  const k = selKey();
  if (k) {
    const [p, q] = inPlane(K.axis);
    $('kULabel').textContent = p.toUpperCase(); $('kVLabel').textContent = q.toUpperCase();
    for (const [id, val] of [['kWidth', k.width], ['kLength', k.length], ['kDepth', k.depth], ['kU', k.u], ['kV', k.v]]) {
      if (document.activeElement !== $(id)) $(id).value = id === 'kU' || id === 'kV' ? f1(val) : val;
    }
    $('kSide').value = k.side;
    $('kSize').placeholder = k.style === 'cone' && !k.size ? `fills the piece (${f1(k.reach * 2)})` : 'fills the piece';
    const d = geo.keyDims(keyOpts(), k);
    if (k.style === 'flat') {
      $('keysInfo').textContent = 'a clean flat cut: no key, no socket';
      $('keysInfo2').textContent = '–';
    } else if (k.style === 'rod') {
      const m = k.rodMode || 'pin', hw = f1(k.width + K.clear);
      const [a, b] = m === 'pin' ? [`⌀${f1(k.width)} round pin, ${f1(k.depth)} long, chamfered tip`, `⌀${hw} round hole, ${f1(k.depth + K.clear / 2)} deep`]
        : m === 'hole2' ? [`⌀${hw} hole, ${f1(k.depth)} deep in each part (a rod ${f1(k.depth * 2)} long fits)`, 'nothing is printed for the rod']
        : [`⌀${hw} hole, ${f1(k.depth)} deep in the ${k.side} part only`, 'nothing on the other part'];
      $('keysInfo').textContent = a; $('keysInfo2').textContent = b;
    } else if (k.style === 'plug') {
      $('keysInfo').textContent = `${f1(k.depth)} deep: ${f1(k.depth * k.straight / 100)} straight, then narrowing to ${k.stub}% at the flat tip. ${f1(k.wall)} skin stays around it`;
      $('keysInfo2').textContent = `plug grown by ${f1(K.clear / 2)} on every side, ${f1(k.depth + K.clear / 2)} deep`;
    } else if (k.style === 'cone') {
      const across = k.reach * 2;
      $('keysInfo').textContent = `${k.sides}-sided, about ${f1(across)} across at the base → ${f1(across * k.stub / 100)} at the flat tip, ${f1(k.depth)} deep`;
      $('keysInfo2').textContent = `${f1(across + K.clear)} across, ${f1(k.depth + K.clear / 2)} deep`;
    } else
    $('keysInfo').textContent = k.style === 'peg'
      ? `${f1(d.base)} at base → ${f1(d.tip)} at tip, ${f1(k.length)} long, ${f1(k.depth)} deep`
      : `${f1(d.tip)} at tip, ${f1(d.base)} at base, ${f1(k.length)} long, ${f1(k.depth)} deep`;
    if (!['cone', 'plug', 'rod', 'flat'].includes(k.style)) $('keysInfo2').textContent = `${f1((k.style === 'peg' ? d.base : d.tip) + K.clear)} wide, ${f1(k.length + K.clear)} long, ${f1(k.depth + K.clear / 2)} deep`;
  } else { $('keysInfo').textContent = '–'; $('keysInfo2').textContent = '–'; }
  const ok = (P, k) => k.isl == null || keyLive(k, P === activeP ? K.off : P.off);
  const planeKeys = (P) => (P === activeP ? keys : P.keys).filter((k) => ok(P, k));
  activeP.flatN = K.style === 'flat' ? flatReady(keys, sec, K.off) : 0; // flat cuts need no key: every ticked piece the plane crosses counts
  const flatN = (P) => P.flatN || 0;
  const usable = planes.reduce((n, P) => n + planeKeys(P).length + flatN(P), 0);
  const used = planes.filter((P) => planeKeys(P).length + flatN(P)).length;
  const allFlat = usable > 0 && planes.every((P) => planeKeys(P).every((k) => k.style === 'flat'));
  const flatPieces = planes.reduce((n, P) => n + new Set(planeKeys(P).map((k) => k.isl)).size + flatN(P), 0);
  $('btnKeysApply').disabled = !usable;
  $('btnKeysApply').textContent = !usable ? (K.style === 'flat' ? 'Cut flat (no key)' : 'Cut & add keys')
    : allFlat ? (used > 1 ? `Cut with ${used} planes (flat, no keys)` : `Cut ${flatPieces} piece${flatPieces === 1 ? '' : 's'} flat (no key)`)
    : used > 1 ? `Cut with ${used} planes & add ${usable} keys` : `Cut & add ${usable} key${usable === 1 ? '' : 's'}`;
  // say why the button is grey
  $('cutWhy').textContent = usable || !S.geometry ? ''
    : !sec ? 'The plane misses the model. Move it so it crosses a piece.'
    : sec.islands.length && sec.islands.every((i) => K.off.has(i.part)) ? 'Every piece is unticked under “Pieces to cut”. Tick the ones to cut.'
    : K.style === 'flat' ? 'No piece here to cut flat. Move the plane so it crosses the model.'
    : 'Add a key inside a piece first (+ Add key or Auto-place).';
  renderScope();
}

/** “Pieces to cut”: which of the pieces (objects) this plane crosses it should cut. Shown only when it crosses more than one. */
function renderScope() {
  const ids = sec ? [...new Set(sec.islands.map((i) => i.part))] : [];
  $('scopeBox').hidden = ids.length < 2;
  if (ids.length < 2) return;
  const ul = $('scopeList');
  ul.innerHTML = '';
  const names = S.partNames || [];
  for (const id of ids) {
    const n = sec.islands.filter((i) => i.part === id).length;
    const li = document.createElement('li');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !K.off.has(id);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = names[id] || partName(id + 1);
    li.append(cb, nm);
    if (n > 1) { const sz = document.createElement('span'); sz.className = 'sz'; sz.textContent = `${n} sections`; li.appendChild(sz); }
    li.addEventListener('click', (e) => { if (e.target !== cb) cb.checked = !cb.checked; setScope([id], cb.checked); });
    ul.appendChild(li);
  }
}
function setScope(ids, on) {
  for (const id of ids) on ? K.off.delete(id) : K.off.add(id);
  if (!K.manual) { refreshKeys(true); return; } // auto-placed keys follow the ticks
  for (const [i, isl] of sec.islands.entries()) { // placed by hand: only give a newly ticked piece its key
    if (K.off.has(isl.part) || keys.some((k) => k.isl === i)) continue;
    const ks = placeKeysIn(isl); if (ks) keys.push(...ks);
  }
  refreshKeys();
}
$('scAll').addEventListener('click', () => setScope(sec ? sec.islands.map((i) => i.part) : [], true));
$('scNone').addEventListener('click', () => setScope(sec ? sec.islands.map((i) => i.part) : [], false));

const planeLabel = (P) => {
  const t = (P.tp || P.tq) ? `, tilted ${f1(P.tp)}°/${f1(P.tq)}°` : '';
  return `${P.axis.toUpperCase()} = ${f1(P.pos)} mm${t}`;
};
const planeOpen = new Map(); // plane id -> its key list is shown (default: only the plane being worked on)
function renderPlaneList() {
  savePlane();
  const ul = $('planeList');
  ul.innerHTML = '';
  planes.forEach((P, i) => {
    const n = P.keys.filter((k) => k.isl == null || k.isl >= 0).length;
    const li = document.createElement('li');
    li.className = P === activeP ? 'sel' : '';
    const open = planeOpen.get(P.id) ?? (P === activeP);
    li.innerHTML = `<button class="car" title="Show / hide this plane's keys">${open ? '▾' : '▸'}</button><span class="nm">Plane ${i + 1} <small>${planeLabel(P)}</small></span><span class="sz">${n} key${n === 1 ? '' : 's'}</span>`;
    li.querySelector('.car').addEventListener('click', (e) => { e.stopPropagation(); planeOpen.set(P.id, !open); renderPlaneList(); });
    if (planes.length > 1) {
      const x = document.createElement('button');
      x.className = 'x'; x.textContent = '×'; x.title = 'Delete this plane';
      x.addEventListener('click', (e) => { e.stopPropagation(); deletePlane(P); });
      li.appendChild(x);
    }
    li.addEventListener('click', () => { if (P !== activeP) selectPlane(P); });
    ul.appendChild(li);
    if (!open) return;
    const sub = document.createElement('li');
    sub.className = 'subkeys';
    const sul = document.createElement('ul');
    sul.className = 'klist';
    const list = P === activeP ? keys : P.keys;
    list.forEach((k, j) => sul.appendChild(keyRow(k, j, P === activeP && k.id === K.sel,
      () => { const was = P === activeP && k.id === K.sel; if (P !== activeP) selectPlane(P); selectKey(was ? null : keys[j]?.id ?? null); }, // switching planes can re-place auto keys (new ids): pick by position
      () => deleteKey(k, P))));
    if (!list.length) { const e = document.createElement('li'); e.className = 'empty'; e.textContent = 'No keys on this plane yet.'; sul.appendChild(e); }
    sub.appendChild(sul);
    const bar = document.createElement('div');
    bar.className = 'row wrap';
    bar.innerHTML = '<button class="btn sm">+ Add key</button><button class="btn sm">Edit keys →</button>';
    bar.children[0].addEventListener('click', () => { if (P !== activeP) selectPlane(P); $('kAdd').click(); });
    bar.children[1].addEventListener('click', () => { if (P !== activeP) selectPlane(P); setCutTab('keys'); });
    sub.appendChild(bar);
    ul.appendChild(sub);
  });
  $('pName').textContent = String(Math.max(planes.indexOf(activeP), 0) + 1);
  const chips = $('planeChips');
  chips.innerHTML = '';
  planes.forEach((P, i) => {
    const n = P.keys.filter((k) => k.isl == null || k.isl >= 0).length;
    const b = document.createElement('button');
    b.className = 'btn sm' + (P === activeP ? ' active' : '');
    b.textContent = `Plane ${i + 1} · ${n} key${n === 1 ? '' : 's'}`;
    b.addEventListener('click', () => { if (P !== activeP) selectPlane(P); });
    chips.appendChild(b);
  });
}

function syncKeysUI() {
  syncPlaneInputs();
  document.querySelectorAll('#kAxis button').forEach((x) => x.classList.toggle('on', x.dataset.axis === K.axis));
  const sl = $('kSlide');
  sl.innerHTML = '';
  for (const ax of inPlane(K.axis)) {
    ['-', '+'].forEach((sg, i) => { const o = document.createElement('option'); o.value = sg + ax; o.textContent = `${ENTRY_NAME[ax][i]} (${sg}${ax.toUpperCase()})`; sl.appendChild(o); });
  }
  const F = selKey() || K; // the Fit boxes show (and edit) the selected key
  sl.value = (F.slideSign > 0 ? '+' : '-') + F.slide;
  const cone = F.style === 'cone', plug = F.style === 'plug', rod = F.style === 'rod', flat = F.style === 'flat';
  $('kSlideRow').hidden = F.style !== 'dovetail';
  $('coneRows').hidden = !cone; $('plugRows').hidden = !plug; $('rodRows').hidden = !rod; $('flatRows').hidden = !flat;
  $('kSizeRow').hidden = cone || plug || flat; $('kAngleLbl').hidden = cone || plug || rod || flat;
  $('kLengthLbl').hidden = rod; $('kWidthTxt').textContent = rod ? 'Diameter (mm)' : 'Width (mm)';
  $('kDepthRow').hidden = flat; $('kClearLbl').hidden = flat;
  $('kRodMode').value = F.rodMode || 'pin';
  const holeOnly = rod && F.rodMode === 'hole1';
  $('kDepthTxt').textContent = rod ? (F.rodMode === 'hole2' ? 'Hole depth in each part (mm)' : F.rodMode === 'hole1' ? 'Hole depth (mm)' : 'Pin length (mm)') : 'Depth (mm)';
  $('kSideTxt').textContent = holeOnly ? 'Hole in' : rod && F.rodMode === 'hole2' ? 'Hole in' : 'Key on';
  $('kSide').parentElement.hidden = rod && F.rodMode === 'hole2';
  $('kClearTxt').textContent = rod ? 'Hole wider than the rod by (mm)' : 'Socket wider by (mm)';
  $('kPer').disabled = fillsPiece(F); $('kPer').title = flat ? 'A flat cut has no key: it just cuts every piece the plane crosses' : plug ? 'A plug follows the whole outline of its piece, so there is one per piece' : cone && !F.size ? 'A cone with no size set fills its whole piece, so there is one per piece. Give it a size to put several in one piece' : 'Keys per piece when auto-placing';
  $('kPStraight').value = F.straight; $('kPTip').value = F.stub; $('kPWall').value = F.wall;
  $('kReach').value = F.edge; $('kWallRow').hidden = F.edge === 'outer'; $('kSides').value = F.sides; $('kStub').value = F.stub; $('kWall').value = F.wall; if (document.activeElement !== $('kSize')) $('kSize').value = F.size || '';
  $('kFitFor').textContent = selKey() ? `Key ${keys.indexOf(selKey()) + 1}` : 'new keys';
  $('kStyle').value = F.style; $('kClear').value = K.clear; $('kAngle').value = F.angle; $('kPer').value = K.per;
}

function refreshKeys(recompute = false) {
  if (recompute) computeSection();
  savePlane();
  drawKeys();       // also derives per-key info
  renderKeyList();
  renderPlaneList();
}

function selectPlane(P) {
  savePlane();
  loadPlane(P);
  syncKeysUI();
  refreshKeys(true);
}
/** A new plane next to the current one (same direction), with its own keys. */
function addPlane() {
  if (!S.geometry) return false;
  savePlane();
  const [lo, hi] = projRange();
  let pos = K.pos + (hi - lo) * 0.15;
  if (pos > hi - (hi - lo) * 0.03) pos = K.pos - (hi - lo) * 0.15;
  const P = newPlane();
  planes.push(P);
  activeP = P;
  K.pos = Math.min(Math.max(pos, lo), hi); K.manual = false; K.sel = null; K.off = new Set(); keys = [];
  savePlane();
  syncKeysUI();
  refreshKeys(true);
  return true;
}
function deletePlane(P) {
  if (planes.length < 2) return;
  const i = planes.indexOf(P);
  planes.splice(i, 1);
  if (P === activeP) { loadPlane(planes[Math.min(i, planes.length - 1)]); syncKeysUI(); refreshKeys(true); }
  else { drawKeys(); renderKeyList(); renderPlaneList(); }
}
$('pAdd').addEventListener('click', () => { if (!addPlane()) toast('Load a 3D model first.', true); });
$('pAddLimb').addEventListener('click', () => { if (!S.geometry) return; K.pickNew = true; setPicking(true); });

function resetKeys(all = true) {
  keysStale = false;
  if (!S.geometry) { keys = []; sec = null; planes = []; activeP = null; clearKeysGroup(); renderPlaneList(); return; }
  if (all || !activeP) { activeP = newPlane(); planes = [activeP]; keys = []; K.off = activeP.off; } // a new model: start again with one plane
  const [lo, hi] = projRange();
  K.pos = (lo + hi) / 2;
  K.manual = false;
  chooseSlide();
  syncKeysUI();
  refreshKeys(true);
}

let keepKeysOnce = false;
function keysGeometryChanged() {
  if (keepKeysOnce) { keepKeysOnce = false; if (inCut()) { syncKeysUI(); refreshKeys(true); } return; } // same shape, just cleaned up: keep the keys
  keysStale = true;
  if (inCut()) resetKeys(); else { sec = null; keys = []; planes = []; activeP = null; clearKeysGroup(); setSeeThrough(false); }
  if (cutTab === 'print' && S.geometry) thCheck();
}


// ------------------------------------------------------------------ printable check (thin walls)
// Measures wall thickness at the model's current size, shows the hairline areas in red, lists the separate pieces
// (so sparks and embers can be ticked and deleted) and thickens only the thin areas, never the solid parts.
const thMatRed = new THREE.MeshBasicMaterial({ color: 0xff3b30, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
const thMatSel = new THREE.MeshBasicMaterial({ color: 0xff9f1c, side: THREE.DoubleSide, transparent: true, opacity: 0.55, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
const soupJoin = (list) => { const out = new Float32Array(list.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; };

function thClearOverlay() {
  for (const c of Th.group.children.slice()) { Th.group.remove(c); c.geometry.dispose(); }
}
function thInvalidate() {
  if (Th.working || !Th.shells) return;
  Th.shells = null; Th.note = '';
  thClearOverlay();
  viewer.requestRender();
  if (!$('tabPrint').hidden) thRender();
}
function thOverlay() {
  thClearOverlay();
  if (!Th.shells) return;
  const add = (soup, mat) => {
    if (!soup.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(soup, 3));
    const m = new THREE.Mesh(g, mat);
    m.raycast = () => {};
    Th.group.add(m);
  };
  add(soupJoin(Th.shells.map((sh) => thin.thinSoup(sh.m, Th.minT))), thMatRed);
  add(soupJoin(Th.shells.filter((sh) => sh.sel).map((sh) => sh.soup)), thMatSel);
  viewer.requestRender();
}
function thButtons() {
  const sh = Th.shells || [];
  const ticked = sh.filter((s) => s.sel).length;
  const withThin = sh.filter((s) => s.st && s.st.thinArea > 0).length;
  $('pCheck').disabled = !S.geometry || Th.working;
  const b = $('pThicken');
  b.textContent = ticked ? `Thicken thin areas (${ticked} ticked)` : 'Thicken thin areas';
  b.disabled = Th.working || !withThin;
  $('pDelete').textContent = ticked ? `Delete ticked (${ticked})` : 'Delete ticked';
  $('pDelete').disabled = Th.working || !ticked;
}
function thRender() {
  const sum = $('pSummary');
  $('pCheck').disabled = !S.geometry || Th.working;
  if (!S.geometry) { sum.textContent = 'Open a model first.'; $('pResults').hidden = true; return; }
  const sz = S.geometry.boundingBox.getSize(new THREE.Vector3());
  const sizeTxt = `${f1(sz.x)} × ${f1(sz.y)} × ${f1(sz.z)} mm`;
  if (!Th.shells) {
    sum.textContent = `${Th.note ? Th.note + '\n' : ''}The model is ${sizeTxt} now. Click the button to measure it.`;
    sum.style.whiteSpace = 'pre-line';
    $('pResults').hidden = true;
    return;
  }
  const sh = Th.shells;
  let total = 0, thinA = 0, nThin = 0;
  for (const s of sh) { s.st = thin.thinStats(s.m, Th.minT); total += s.m.total; thinA += s.st.thinArea; if (s.st.thinArea > 0) nThin++; }
  const pct = total ? (thinA / total) * 100 : 0;
  const lim = Th.minT.toFixed(2);
  let msg;
  if (!nThin) msg = `✓ No hairline areas: every wall is at least ${lim} mm thick at ${sizeTxt}.`;
  else msg = `${nThin} of ${sh.length} piece${sh.length === 1 ? '' : 's'} ha${nThin === 1 ? 's' : 've'} walls thinner than ${lim} mm (${pct < 0.1 ? '<0.1' : pct.toFixed(1)}% of the surface) at ${sizeTxt}.`;
  sum.textContent = (Th.note ? Th.note + '\n' : '') + msg;
  sum.style.whiteSpace = 'pre-line';
  $('pResults').hidden = false;
  // list: pieces with the most thin surface first
  const only = $('pOnlyThin').checked;
  const rows = sh.filter((s) => !only || s.st.thinArea > 0).sort((a, b) => b.st.thinArea - a.st.thinArea || a.n - b.n);
  const ul = $('pList');
  ul.innerHTML = '';
  const names = visNames();
  const multi = names.length > 1;
  for (const s of rows.slice(0, 300)) {
    const li = document.createElement('li');
    li.className = s.sel ? 'sel' : '';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = s.sel;
    const nm = document.createElement('span'); nm.className = 'nm';
    nm.textContent = `Piece ${s.n}${multi ? ' · ' + names[s.part] : ''}`;
    const sm = document.createElement('small');
    sm.textContent = `${f1(s.size.x)} × ${f1(s.size.y)} × ${f1(s.size.z)} mm · ${s.soup.length / 9} triangles${s.st.min < Infinity && s.st.thinArea > 0 ? ` · thinnest ${s.st.min < 0.01 ? '<0.01' : s.st.min.toFixed(2)} mm` : ''}`;
    nm.appendChild(sm);
    const pc = document.createElement('span');
    const p = s.st.pct;
    pc.className = 'pc ' + (s.st.thinArea === 0 ? 'ok' : p >= 5 ? 'bad' : 'warn');
    pc.textContent = s.st.thinArea === 0 ? 'ok' : p < 1 ? '<1% thin' : `${p.toFixed(0)}% thin`;
    li.append(cb, nm, pc);
    li.addEventListener('click', (e) => {
      s.sel = e.target === cb ? cb.checked : !s.sel;
      cb.checked = s.sel;
      li.classList.toggle('sel', s.sel);
      thOverlay(); thButtons();
    });
    ul.appendChild(li);
  }
  if (rows.length > 300) { const li = document.createElement('li'); li.className = 'more'; li.textContent = `+ ${rows.length - 300} more (use the tick buttons above)`; ul.appendChild(li); }
  thOverlay();
  thButtons();
}

async function thCheck() {
  if (!S.geometry || Th.working) return;
  Th.working = true; thButtons();
  busy('Measuring wall thickness…');
  await paint();
  try {
    const list = [];
    geo.partSoups(S.geometry).forEach((sp, pi) => thin.solidsOf(sp).forEach((so) => list.push({ part: pi, soup: so })));
    let t0 = performance.now();
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      sh.n = i + 1; sh.sel = false;
      sh.m = thin.measureSolid(sh.soup);
      sh.size = geo.soupBox(sh.soup).getSize(new THREE.Vector3());
      if (performance.now() - t0 > 150) { busy(`Measuring wall thickness… ${i + 1} / ${list.length} pieces`); await paint(); t0 = performance.now(); }
    }
    Th.shells = list;
  } catch (e) {
    console.error(e);
    toast('Check failed: ' + (e.message || e), true, 8000);
  } finally { Th.working = false; busy(false); }
  thRender();
}

/** Rebuild the model from these pieces (new soups after thickening, or fewer after deleting). */
function thApply(keep, bed) {
  const snap = snapshot();
  const names = visNames();
  const soups = [], outNames = [];
  for (let i = 0; i < names.length; i++) {
    const mine = keep.filter((s) => s.part === i);
    if (!mine.length) continue;
    soups.push(soupJoin(mine.map((s) => s.soup))); outNames.push(names[i]);
  }
  const tris = soups.reduce((n, a) => n + a.length / 9, 0);
  if (tris > 4e6) throw new Error(`The result would have ${(tris / 1e6).toFixed(1)} million triangles, more than this app can hold. Thicken fewer pieces (tick the ones that matter), or delete the ones you don't need first.`);
  Th.working = true;
  try {
    if (!S.partNames && names.length === 1) {
      const g = geo.geometryFromSoup(soups[0]); // can fail on a huge result: nothing has changed yet
      pushUndo(snap);
      installGeometry(g);
      transformAll(new THREE.Matrix4(), bed);
      updateInfo(true);
    } else {
      pushUndo(snap);
      try { rebuildFromParts(soups, outNames); } catch (e) { cropUndo.pop(); refreshUndo(); throw e; }
    }
  } finally { Th.working = false; }
  Th.shells = null;
}

$('pMin').addEventListener('input', () => {
  Th.minT = parseFloat($('pMin').value);
  $('pMinV').textContent = Th.minT.toFixed(2) + ' mm';
  if (Th.shells) { cancelAnimationFrame(thRaf); thRaf = requestAnimationFrame(thRender); }
});
let thRaf = 0;
$('pOnlyThin').addEventListener('change', () => { if (Th.shells) thRender(); });
$('pCheck').addEventListener('click', () => { Th.note = ''; thCheck(); });
const thTick = (fn) => { if (!Th.shells) return; Th.shells.forEach((s) => { s.sel = fn(s); }); thRender(); };
$('pSelThin').addEventListener('click', () => thTick((s) => s.st.thinArea > 0));
$('pSelNone').addEventListener('click', () => thTick(() => false));
$('pSelSmall').addEventListener('click', () => {
  if (!Th.shells) return;
  const lim = parseFloat($('pSmall').value) || 0;
  const biggest = Th.shells.reduce((b, s) => (s.m.total > b.m.total ? s : b), Th.shells[0]);
  thTick((s) => s !== biggest && Math.max(s.size.x, s.size.y, s.size.z) < lim);
  const n = Th.shells.filter((s) => s.sel).length;
  toast(n ? `Ticked ${n} piece${n === 1 ? '' : 's'} smaller than ${lim} mm. Look at them in orange on the model, then Delete ticked.` : `No pieces are smaller than ${lim} mm.`, !n, 5000);
});
$('pDelete').addEventListener('click', async () => {
  if (!Th.shells || Th.working) return;
  const del = Th.shells.filter((s) => s.sel), keep = Th.shells.filter((s) => !s.sel);
  if (!del.length) return;
  if (!keep.length) { toast('That would delete the whole model. Untick at least one piece.', true); return; }
  if (!(await askUser(`Delete ${del.length} piece${del.length === 1 ? '' : 's'} from the model?\n\nUndo brings ${del.length === 1 ? 'it' : 'them'} back.`, 'Delete', 'Cancel'))) return;
  try { thApply(keep, true); } catch (e) { console.error(e); toast('Delete failed: ' + (e.message || e), true, 9000); thButtons(); return; }
  Th.note = `Deleted ${del.length} piece${del.length === 1 ? '' : 's'}.`;
  await thCheck();
});
$('pThicken').addEventListener('click', async () => {
  if (!Th.shells || Th.working) return;
  const ticked = Th.shells.filter((s) => s.sel);
  const targets = (ticked.length ? ticked : Th.shells).filter((s) => s.st.thinArea > 0);
  if (!targets.length) { toast('Nothing to thicken: no thin areas in ' + (ticked.length ? 'the ticked pieces.' : 'the model.'), true); return; }
  if (targets.length > 40 && !(await askUser(`${targets.length} pieces have thin areas and thickening all of them can take a minute or two.\n\nSparks and embers are usually better deleted first (use “Tick loose bits smaller than”). Thicken anyway?`, 'Thicken anyway', 'Cancel'))) return;
  const before = targets.reduce((n, s) => n + s.st.thinArea, 0), total = targets.reduce((n, s) => n + s.m.total, 0);
  let after = 0, afterTotal = 0;
  Th.working = true; thButtons();
  let done = 0, skipped = 0, why = '';
  const results = new Map();
  const minT = Th.minT;
  try {
    busy('Loading the geometry engine…'); await paint();
    const wasm = await geo.getManifold();
    let t0 = 0;
    for (let i = 0; i < targets.length; i++) {
      if (performance.now() - t0 > 150 || i === 0) { busy(`Thickening thin areas… piece ${i + 1} of ${targets.length}`); await paint(); t0 = performance.now(); }
      const r = thin.thickenSolid(wasm, targets[i].soup, targets[i].m, minT);
      if (r.error) { skipped++; why = r.error; continue; }
      results.set(targets[i], r.soup); done++;
      const m2 = thin.measureSolid(r.soup); // how thin is it now?
      const st2 = thin.thinStats(m2, minT);
      after += st2.thinArea; afterTotal += m2.total;
    }
  } catch (e) {
    console.error(e);
    toast('Thickening failed: ' + (e.message || e), true, 9000);
    Th.working = false; busy(false); thButtons();
    return;
  }
  Th.working = false; busy(false);
  if (!done) { toast(why || 'Nothing was changed.', true, 8000); thButtons(); return; }
  try { thApply(Th.shells.map((s) => (results.has(s) ? { ...s, soup: results.get(s) } : s)), false); }
  catch (e) { console.error(e); toast(e.message || String(e), true, 12000); thButtons(); return; }
  const pc = (a, t) => (t ? (a / t) * 100 : 0).toFixed(1);
  const tris = S.geometry ? S.geometry.index.count / 3 : 0;
  Th.note = `Thickened the thin areas of ${done} piece${done === 1 ? '' : 's'} to ${minT.toFixed(2)} mm${skipped ? ` (${skipped} skipped: not closed solids, try “Repair model”)` : ''}. Thin surface in ${done === 1 ? 'it' : 'them'}: ${pc(before, total)}% → ${pc(after, afterTotal)}%. Pointed tips and sharp edges can stay a little thin; they print fine. The model now has ${tris.toLocaleString('en-US')} triangles.`;
  await thCheck();
});

function setCutTab(tab) {
  cutTab = tab;
  document.querySelectorAll('#cutTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('tabCrop').hidden = tab !== 'crop';
  $('tabKeys').hidden = tab !== 'keys';
  $('tabPlanes').hidden = tab !== 'planes';
  $('tabWeapons').hidden = tab !== 'weapons';
  $('tabHardware').hidden = tab !== 'hardware';
  $('tabPrint').hidden = tab !== 'print';
  $('cutActions').hidden = $('cutLegend').hidden = tab === 'crop' || tab === 'weapons' || tab === 'hardware' || tab === 'print';
  Th.group.visible = tab === 'print';
  if (tab === 'print') thRender();
  wGroup.visible = tab === 'weapons';
  hwGroup.visible = tab === 'hardware';
  if (tab !== 'hardware' && Hw.picking) setHwPick(null);
  if (tab !== 'weapons' && Wp.picking) setWeaponPick(null);
  if (tab === 'weapons') { drawWeapon(); syncWeaponUI(); }
  if (tab === 'hardware') { geo.getManifold(); hwChanged(); }
  if (tab === 'keys' || tab === 'planes') {
    if (S.geometry) { crop.min.copy(bodyBox().min); crop.max.copy(bodyBox().max); syncCropUI(); applyCropPreview(); }
    if (keysStale) resetKeys(); else { syncKeysUI(); refreshKeys(true); }
  } else { clearKeysGroup(); setSeeThrough(tab === 'hardware'); viewer.requestRender(); }
}
document.querySelectorAll('#cutTabs button').forEach((b) => b.addEventListener('click', () => setCutTab(b.dataset.tab)));

function selectKey(id) { K.sel = id; syncKeysUI(); drawKeys(); renderKeyList(); renderPlaneList(); }

let keysRaf = 0;
function keysChanged(recompute = false) {
  if (recompute) keysChanged.recompute = true;
  if (keysRaf) return;
  keysRaf = requestAnimationFrame(() => { keysRaf = 0; const r = keysChanged.recompute; keysChanged.recompute = false; refreshKeys(r); });
}

// plane
/** Every plane position / tilt box (Planes tab and the quick box on the Keys tab) shows the plane being worked on. */
function syncPlaneInputs() {
  const [lo, hi] = projRange();
  for (const id of ['kPosR', 'qPosR']) { const r = $(id); r.min = lo; r.max = hi; r.step = Math.max((hi - lo) / 2000, 1e-4); r.value = K.pos; }
  const [pn, qn] = inPlane(K.axis).map((x) => x.toUpperCase());
  $('kTALabel').textContent = `Tilt toward ${pn} (°)`; $('kTBLabel').textContent = `Tilt toward ${qn} (°)`;
  $('qTALabel').textContent = `Tilt toward ${pn} (°)`; $('qTBLabel').textContent = `Tilt toward ${qn} (°)`;
  for (const [id, v] of [['kPos', K.pos], ['qPos', K.pos], ['kTA', K.tp], ['kTB', K.tq], ['qTA', K.tp], ['qTB', K.tq]]) if (document.activeElement !== $(id)) $(id).value = f1(v);
  const nn = planeNormal();
  $('kNormal').textContent = `(${nn.x.toFixed(2)}, ${nn.y.toFixed(2)}, ${nn.z.toFixed(2)})`;
  $('pqSum').textContent = activeP ? `· Plane ${planes.indexOf(activeP) + 1}: ${planeLabel(K)}` : '';
}
function setPlanePos(v) {
  if (!S.geometry || !Number.isFinite(v)) return;
  const [lo, hi] = projRange();
  K.pos = Math.min(Math.max(v, lo), hi);
  syncPlaneInputs();
  keysChanged(true);
}
function setPlaneTilt(prop, v) {
  if (!S.geometry || !Number.isFinite(v)) return;
  K[prop] = Math.min(Math.max(v, -75), 75);
  const [lo, hi] = projRange();
  K.pos = Math.min(Math.max(K.pos, lo), hi);
  syncPlaneInputs();
  keysChanged(true);
}
for (const id of ['kPos', 'qPos']) {
  $(id).addEventListener('input', (e) => setPlanePos(parseFloat(e.target.value)));
  $(id).addEventListener('change', () => syncPlaneInputs());
}
for (const id of ['kPosR', 'qPosR']) $(id).addEventListener('input', (e) => setPlanePos(parseFloat(e.target.value)));
// − / + buttons: one press moves one step, holding keeps moving
const NUDGE = { fine: [0.2, 0.5], normal: [1, 2], coarse: [5, 10] };
let nudgeStep = 'normal';
function nudge(prop, dir) {
  const [mm, deg] = NUDGE[nudgeStep];
  if (prop === 'pos') setPlanePos(K.pos + dir * mm); else setPlaneTilt(prop, K[prop] + dir * deg);
}
document.querySelectorAll('[data-n]').forEach((b) => {
  let t = 0;
  const stop = () => { clearTimeout(t); clearInterval(t); t = 0; };
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    nudge(b.dataset.n, +b.dataset.d);
    stop();
    t = setTimeout(() => { t = setInterval(() => nudge(b.dataset.n, +b.dataset.d), 70); }, 380);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
  b.addEventListener('click', (e) => { if (e.detail === 0) nudge(b.dataset.n, +b.dataset.d); }); // keyboard
});
document.querySelectorAll('.qStep button').forEach((b) => b.addEventListener('click', () => {
  nudgeStep = b.dataset.s;
  document.querySelectorAll('.qStep button').forEach((x) => x.classList.toggle('on', x.dataset.s === nudgeStep));
}));
document.querySelectorAll('[data-tilt-reset]').forEach((b) => b.addEventListener('click', () => $('kTiltReset').click()));
document.querySelectorAll('#kAxis button').forEach((b) => b.addEventListener('click', () => {
  if (!S.geometry) return;
  K.axis = b.dataset.axis; K.tp = 0; K.tq = 0;
  resetKeys(false); // only this plane starts again: the other planes stay
}));

// keys
$('kAdd').addEventListener('click', () => {
  if (!sec) { toast('The plane doesn’t pass through the model. Move it first.', true); return; }
  // the piece with the fewest keys (largest first), at its roomiest free spot
  const counts = sec.islands.map((_, i) => keys.filter((k) => k.isl === i).length);
  const base = selKey() || K; // the new key starts as a copy of the selected one's settings
  const cone = fillsPiece(base); // only a key that fills its piece needs a piece of its own
  if (cone && counts.every((c) => c > 0)) { toast('Every piece already has its key. Drag one to move it, or delete one first.', true); return; }
  let best = cone ? counts.findIndex((c) => c === 0) : 0;
  sec.islands.forEach((isl, i) => { if (cone ? counts[i] === 0 && isl.area > sec.islands[best].area : counts[i] < counts[best] || (counts[i] === counts[best] && isl.area > sec.islands[best].area)) best = i; });
  const pts = geo.placeInIsland(keyShape(sec.islands[best], base), counts[best] + 1);
  const p = pts[pts.length - 1];
  if (!p) { toast('No room for another key there.', true); return; }
  const prev = selKey();
  const k = makeKey(p.u, p.v, p.r, prev?.side || 'lower', base);
  keys.push(k);
  K.sel = k.id; K.manual = true;
  refreshKeys();
});
$('kAuto').addEventListener('click', () => { K.manual = false; refreshKeys(true); });
$('kPer').addEventListener('change', (e) => { const v = Math.round(parseFloat(e.target.value)); K.per = Math.min(Math.max(v || 1, 1), 4); $('kPer').value = K.per; K.manual = false; refreshKeys(true); });
$('kDel').addEventListener('click', () => deleteKey(selKey()));
window.addEventListener('keydown', (e) => {
  if ((e.key === 'Delete' || e.key === 'Backspace') && keysActive() && selKey() && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
    e.preventDefault(); e.stopImmediatePropagation();
    deleteKey(selKey());
  }
});
const keyField = (id, prop, lo, hi) => $(id).addEventListener('input', (e) => {
  const k = selKey(), v = parseFloat(e.target.value);
  if (!k || !Number.isFinite(v)) return;
  k[prop] = Math.min(Math.max(v, lo), hi); K.manual = true;
  keysChanged();
});
keyField('kWidth', 'width', 2, 500); keyField('kLength', 'length', 2, 500); keyField('kDepth', 'depth', 0.5, 500);
keyField('kU', 'u', -1e5, 1e5); keyField('kV', 'v', -1e5, 1e5);
$('kSide').addEventListener('change', (e) => { const k = selKey(); if (k) { k.side = e.target.value; K.manual = true; refreshKeys(); } });
$('kSizeAll').addEventListener('click', () => {
  const s = selKey(); if (!s) return;
  for (const k of keys) { Object.assign(k, fitOf(s)); if (s.style !== 'cone') { k.width = s.width; k.length = s.length; } k.depth = s.depth; }
  K.manual = true; refreshKeys();
});

// fit
/** Change fit settings on the selected key only (or on every key while “change all keys together” is ticked). They also become the defaults for new keys. */
function setFit(props, reshape = false) {
  const k = selKey();
  const targets = $('kTogether').checked ? keys : k ? [k] : [];
  for (const t of targets) {
    Object.assign(t, props);
    if (reshape) { // a new shape gets a depth that suits it
      const isl = t.isl >= 0 ? sec.islands[t.isl] : null;
      const sz = keySizeFor(isl ? geo.edgeDistance(keyShape(isl, t), t.u, t.v) : Math.min(t.width, t.length) / 2, t.style);
      t.depth = sz.depth;
      if (t.style !== 'cone' && t.style !== 'plug' && t.style !== 'flat') { t.width = sz.width; t.length = sz.length; } // rod, peg and dovetail each have their own size
    }
  }
  Object.assign(K, props);
  if (keys.length > 1 && !$('kTogether').checked) K.manual = true; // keys now differ: don't regenerate them when the plane moves
  keysChanged();
  syncKeysUI();
}
const numFit = (id, prop, lo, hi) => $(id).addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) setFit({ [prop]: Math.min(Math.max(v, lo), hi) }); });
$('kSize').addEventListener('input', (e) => { const v = parseFloat(e.target.value); setFit({ size: Number.isFinite(v) && v > 0 ? Math.min(v, 500) : 0 }); });
$('kStyle').addEventListener('change', (e) => {
  const auto = !K.manual || !keys.length; // keys the app placed (or none at all) are placed again for the new shape, so a flat cut always has its pieces
  setFit(e.target.value === 'plug' ? { style: 'plug', wall: Math.max(K.wall, 3) } : { style: e.target.value }, true);
  if (auto) { K.manual = false; keysChanged(true); }
});
$('kRodMode').addEventListener('change', (e) => setFit({ rodMode: e.target.value }));
$('kReach').addEventListener('change', (e) => setFit({ edge: e.target.value }, true));
$('kSides').addEventListener('change', (e) => setFit({ sides: Math.min(Math.max(parseInt(e.target.value, 10) || 6, 3), 16) }));
numFit('kStub', 'stub', 10, 90); numFit('kWall', 'wall', 0.5, 20); numFit('kAngle', 'angle', 3, 30);
numFit('kPStraight', 'straight', 10, 100); numFit('kPTip', 'stub', 10, 90); numFit('kPWall', 'wall', 0.5, 50);
$('kClear').addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) { K.clear = Math.min(Math.max(v, 0), 10); keysChanged(); } });
$('kSlide').addEventListener('change', (e) => setFit({ slideSign: e.target.value[0] === '+' ? 1 : -1, slide: e.target.value.slice(1) }));

// pointing at the plane: drag a key, or click the plane to move the selected key there
function planePoint(e) {
  if (!K.frame) return null;
  const ray = viewer.pickRay(e.clientX, e.clientY).ray.clone().applyMatrix4(K.frame.M);
  const hit = ray.intersectPlane(new THREE.Plane(E.z, 0), new THREE.Vector3());
  if (!hit || !sec) return null;
  const u = hit.x, v = hit.y;
  const mu = (sec.box[2] - sec.box[0]) * 0.08 + 2, mv = (sec.box[3] - sec.box[1]) * 0.08 + 2;
  return { u, v, inside: u >= sec.box[0] - mu && u <= sec.box[2] + mu && v >= sec.box[1] - mv && v <= sec.box[3] + mv };
}
function keyPointerDown(e) {
  if (!keysActive() || K.picking) return;
  const rc = viewer.pickRay(e.clientX, e.clientY);
  rc.layers.enable(1);
  const pickables = keysGroup.children.filter((c) => c.userData.keyId);
  const hit = rc.intersectObjects(pickables, false)[0];
  if (!hit) return;
  if (hit.object.userData.keyId !== K.sel) selectKey(hit.object.userData.keyId);
  keyDrag = { id: hit.object.userData.keyId };
  viewer.controls.enabled = false;
  try { $('mainWrap').setPointerCapture(e.pointerId); } catch {}
}
function keyPointerMove(e) {
  const k = keys.find((x) => x.id === keyDrag.id);
  const p = planePoint(e);
  if (!k || !p || !p.inside) return;
  k.u = p.u; k.v = p.v; K.manual = true;
  keysChanged();
}
function keyPointerUp(e, wasClick) {
  if (K.picking) { if (wasClick && e.target instanceof Node && $('mainWrap').contains(e.target)) pickLimbAt(e); return; }
  if (keyDrag) { viewer.controls.enabled = true; keyDrag = null; refreshKeys(); return; }
  const k = selKey();
  if (wasClick && k && keysActive() && e.target instanceof Node && $('mainWrap').contains(e.target)) {
    const p = planePoint(e);
    if (p && p.inside) { k.u = p.u; k.v = p.v; K.manual = true; refreshKeys(); }
  }
}

// ---- tilting the plane, and picking a limb to cut across
for (const [id, prop] of [['kTA', 'tp'], ['kTB', 'tq'], ['qTA', 'tp'], ['qTB', 'tq']]) {
  $(id).addEventListener('input', (e) => setPlaneTilt(prop, parseFloat(e.target.value)));
  $(id).addEventListener('change', () => syncPlaneInputs());
}
$('kTiltReset').addEventListener('click', () => { K.tp = 0; K.tq = 0; syncKeysUI(); refreshKeys(true); });

function eigenSym3(m) { // Jacobi: symmetric 3x3 (array of 3 arrays) -> {vals, vecs (columns)}
  const A = m.map((r) => r.slice());
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    const off = Math.abs(A[0][1]) + Math.abs(A[0][2]) + Math.abs(A[1][2]);
    if (off < 1e-12) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(A[p][q]) < 1e-14) continue;
      const th = (A[q][q] - A[p][p]) / (2 * A[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), sn = t * c;
      for (let k = 0; k < 3; k++) { const akp = A[k][p], akq = A[k][q]; A[k][p] = c * akp - sn * akq; A[k][q] = sn * akp + c * akq; }
      for (let k = 0; k < 3; k++) { const apk = A[p][k], aqk = A[q][k]; A[p][k] = c * apk - sn * aqk; A[q][k] = sn * apk + c * aqk; }
      for (let k = 0; k < 3; k++) { const vkp = V[k][p], vkq = V[k][q]; V[k][p] = c * vkp - sn * vkq; V[k][q] = sn * vkp + c * vkq; }
    }
  }
  const order = [0, 1, 2].sort((i, j) => A[i][i] - A[j][j]);
  return { vals: order.map((i) => A[i][i]), vecs: order.map((i) => new THREE.Vector3(V[0][i], V[1][i], V[2][i])) };
}

/**
 * Which way a limb points near P. The surface normals around a tube all lie in the plane across it, so the direction
 * they never point in is the tube's axis. Tries several neighbourhood sizes and keeps the most tube-like one.
 */
function limbAxis(P) {
  const g = S.geometry, pos = g.attributes.position.array, idx = g.index.array;
  const diag = bodyDims().length();
  const radii = [0.03, 0.05, 0.08, 0.12, 0.18, 0.26].map((f) => f * diag);
  const C = radii.map(() => [[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
  const cnt = radii.map(() => 0);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3(), cen = new THREE.Vector3();
  const rMax = radii[radii.length - 1];
  for (let i = 0; i < idx.length; i += 3) {
    a.fromArray(pos, idx[i] * 3); b.fromArray(pos, idx[i + 1] * 3); c.fromArray(pos, idx[i + 2] * 3);
    cen.copy(a).add(b).add(c).multiplyScalar(1 / 3);
    const d = Math.min(cen.distanceTo(P), a.distanceTo(P), b.distanceTo(P), c.distanceTo(P)); // coarse meshes: nearest corner counts too
    if (d > rMax) continue;
    n.crossVectors(b.clone().sub(a), c.clone().sub(a));
    const area = n.length() / 2;
    if (area < 1e-12) continue;
    n.normalize();
    for (let k = 0; k < radii.length; k++) {
      if (d > radii[k]) continue;
      cnt[k]++;
      const nv = [n.x, n.y, n.z];
      for (let r = 0; r < 3; r++) for (let q = 0; q < 3; q++) C[k][r][q] += area * nv[r] * nv[q];
    }
  }
  let best = null;
  for (let k = 0; k < radii.length; k++) {
    if (cnt[k] < 10) continue;
    const { vals, vecs } = eigenSym3(C[k]);
    const sum = vals[0] + vals[1] + vals[2];
    if (sum <= 0 || vals[1] < 0.2 * sum) continue; // normals don't wrap around anything: not a tube
    const score = vals[0] / vals[1];
    if (!best || score < best.score) best = { score, axis: vecs[0] };
  }
  return best && best.score < 0.35 ? best.axis : null;
}

function setPicking(on) {
  K.picking = on;
  if (!on) K.pickNew = false;
  const banner = $('placeBanner');
  if (on) { banner.dataset.old = banner.textContent; banner.textContent = 'Click on the limb you want to cut across · Esc to cancel'; }
  else if (banner.dataset.old) banner.textContent = banner.dataset.old;
  banner.hidden = !on;
  $('kPick').classList.toggle('active', on && !K.pickNew);
  $('pAddLimb').classList.toggle('active', on && !!K.pickNew);
  viewer.el.main.style.cursor = on ? 'crosshair' : '';
}
$('kPick').addEventListener('click', () => { if (S.geometry) setPicking(!K.picking); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && K.picking) setPicking(false); });

/** Click on a limb: put the plane across it (through the clicked point), and a key in that one piece only. */
function pickLimbAt(e) {
  const rc = viewer.pickRay(e.clientX, e.clientY);
  rc.firstHitOnly = true;
  const hit = rc.intersectObject(S.mesh, false)[0];
  if (!hit) return;
  const wasNew = K.pickNew;
  setPicking(false);
  if (wasNew) { savePlane(); const NP = newPlane(); planes.push(NP); activeP = NP; K.off = NP.off; } // a new plane for this limb
  const P = hit.point;
  let n = limbAxis(P);
  if (!n) { n = hit.face.normal.clone(); toast('I couldn’t tell which way that limb points, so the plane follows the surface there. Use the tilt boxes to adjust it.', false, 7000); }
  // describe the normal as base axis + tilt: tan(tilt) = in-plane part / main part
  const comps = [n.x, n.y, n.z];
  const ai = comps.reduce((best, v, i) => (Math.abs(v) > Math.abs(comps[best]) ? i : best), 0);
  if (comps[ai] < 0) n.negate();
  K.axis = AXES[ai];
  const [p, q] = inPlane(K.axis);
  const nc = [n.x, n.y, n.z];
  K.tp = (Math.atan(nc[AXES.indexOf(p)] / nc[ai]) * 180) / Math.PI;
  K.tq = (Math.atan(nc[AXES.indexOf(q)] / nc[ai]) * 180) / Math.PI;
  K.pos = planeNormal().dot(P);
  chooseSlide();
  K.manual = true; keys = []; K.sel = null;
  computeSection();
  if (sec) {
    const lp = P.clone().applyMatrix4(K.frame.M);
    let bi = 0, bd = Infinity;
    sec.islands.forEach((isl, i) => { const d = geo.edgeDistance(isl, lp.x, lp.y); if (d < bd) { bd = d; bi = i; } });
    const pt = geo.placeInIsland(keyShape(sec.islands[bi]), 1)[0];
    if (pt) { const k = makeKey(pt.u, pt.v, pt.r); keys.push(k); K.sel = k.id; }
  }
  syncKeysUI();
  refreshKeys();
  toast(`Plane ${planes.indexOf(activeP) + 1} set across that limb with one key. Only the piece with a key gets cut. Tilt, move the plane or drag the key to adjust, or add another plane for the next limb.`, false, 7000);
}

$('btnKeysApply').addEventListener('click', async () => {
  if (!S.geometry) return;
  if (logos.items.length) { toast('Apply or delete your logos first (Apply logo), then cut with keys.', true); return; }
  if (!S.analysis.watertight && !S.cut) {
    const probs = S.analysis.open + S.analysis.nonManifold + S.analysis.flipped;
    if (!(await askUser(`Cutting needs a closed (watertight) model, and this one has ${probs} problem edges.\n\nRepair it now and then cut?`, 'Repair and cut', 'Cancel'))) { toast('Not cut. The “Repair model” button at the top fixes the model whenever you’re ready.'); return; }
    const ok = await repairModel({ keepKeys: true });
    if (!ok) { toast('The model is still not watertight, so I can’t cut it yet. Check “Repair model” at the top.', true, 8000); return; }
    refreshKeys(true);
  }
  savePlane();
  busy('Cutting and adding keys…');
  await paint();
  const mine = { P: activeP, planes: planes.slice() };
  try {
    const snap = snapshot();
    const oldNames = S.partNames || [];
    const f0 = S.geometry;
    // Every plane works on the pieces the one before left, all in memory: the model only changes if every plane succeeds.
    let parts = geo.partSoups(f0).map((soup, i) => ({ soup, name: oldNames[i] || partName(i + 1), split: false, orig: i }));
    let gNow = f0, keyCount = 0, skipped = 0, uncutN = 0, planesUsed = 0, realKeys = 0;
    for (let pi = 0; pi < planes.length; pi++) {
      const P = planes[pi];
      loadPlane(P);
      const tag = planes.length > 1 ? `Plane ${pi + 1}: ` : '';
      busy(planes.length > 1 ? `Cutting plane ${pi + 1} of ${planes.length}…` : 'Cutting and adding keys…');
      await paint();
      if (!gNow) gNow = geo.geometryFromParts(parts.map((p) => p.soup));
      const frame = planeFrame(P);
      sec = sectionFor(gNow, frame);
      if (!sec) { skipped += keys.length; continue; }
      keys.forEach(deriveKey); // make sure every key's own settings are up to date
      markClashes();
      const applyKeys = keys.slice();
      if (K.style === 'flat') addFlatMarkers(applyKeys, sec, new Set(sec.islands.filter((isl) => K.off.has(parts[isl.part]?.orig)).map((isl) => isl.part))); // flat cut: no key needed
      const inModel = applyKeys.filter((k) => k.isl >= 0);
      const use = inModel.filter((k) => !K.off.has(parts[sec.islands[k.isl].part]?.orig)); // pieces unticked under “Pieces to cut” are left alone
      if (!use.length) { skipped += applyKeys.length - inModel.length; continue; }
      if (use.some((k) => k.clash)) throw new Error(`${tag}some keys overlap each other. Move or shrink them first.`);
      if (use.some((k) => k.style === 'plug')) {
        await geo.getManifold();
        if (use.some((k) => k.style === 'plug' && geo.keySolid(keyOpts(), k).thin)) throw new Error(`${tag}a plug & socket piece is too thin once ${f1(K.wall)} mm of skin is kept around it, so the joint would be fragile. Make the skin smaller, move the plane to a thicker spot, or pick another key shape for that piece.`);
      }
      skipped += applyKeys.length - inModel.length;
      const keyedIdx = new Set(use.map((k) => k.isl));
      const o0 = keyOpts();
      const o = { ...o0, progress: busy, cutIslands: sec.islands.filter((_, i) => keyedIdx.has(i)), uncut: sec.islands.filter((_, i) => !keyedIdx.has(i)) };
      const local = await geo.splitPartsWithKeys(parts.map((p) => geo.transformSoup(p.soup, frame.M)), o, use);
      const res = local.map((r) => ({ ...r, soup: r.side ? geo.transformSoup(r.soup, frame.Minv) : parts[r.from].soup }));
      parts = res.map((r) => ({ soup: r.soup, name: parts[r.from].name, split: !!r.side || parts[r.from].split, orig: parts[r.from].orig }));
      gNow = null;
      keyCount += use.length; realKeys += use.filter((k) => k.style !== 'flat').length; planesUsed++; uncutN += sec.islands.length - keyedIdx.size;
    }
    if (!keyCount) { loadPlane(mine.P); refreshKeys(true); toast(K.off.size ? 'Nothing to cut: tick a piece the plane crosses (under “Pieces to cut”).' : (K.style === 'flat' ? 'Nothing to cut: the plane has to cross the model.' : 'Nothing to cut: the plane has to cross the model (and have a key in the piece).'), true); return; }
    pushUndo(snap);
    // Short names: every piece the app named itself (or that was just cut) becomes Part_<number>; names you typed stay.
    const used = new Set(parts.filter((p) => !p.split && !isAutoName(p.name)).map((p) => p.name));
    const names = parts.map((p, i) => {
      if (!p.split && !isAutoName(p.name)) return p.name;
      let k = i + 1, nm = partName(k, parts.length);
      while (used.has(nm)) nm = partName(++k, parts.length);
      used.add(nm);
      return nm;
    });
    installGeometry(geo.geometryFromParts(parts.map((p) => p.soup)));
    S.partNames = names;
    transformAll(new THREE.Matrix4(), true); // re-seat on the bed; all parts move together
    updateInfo(true);
    viewer.frame();
    toast(`Cut done${planesUsed > 1 ? ` with ${planesUsed} planes` : ''}: the model is now ${names.length} parts (${names.join(', ')}) ${realKeys ? `with ${realKeys} key${realKeys === 1 ? '' : 's'}` : 'with flat cuts, no keys'}${skipped ? ` (${skipped} outside the model skipped)` : ''}${uncutN ? `. ${uncutN} section${uncutN === 1 ? '' : 's'} left uncut (unticked, or no key)` : ''}. You can keep cutting: move the plane, place more keys and cut again.`, false, 10000);
  } catch (e) {
    console.error(e);
    planes = mine.planes; loadPlane(mine.P); refreshKeys(true); // put the planes back as they were
    toast('Cut failed: ' + (e.message || e), true, 9000);
  } finally { busy(false); }
});
$('btnKeysUndo').addEventListener('click', undo);

// ------------------------------------------------------------------ logos
FONTS.forEach((f) => { const o = document.createElement('option'); o.value = f; o.textContent = f; o.style.fontFamily = f; $('txtFont').appendChild(o); });

const sel = () => logos.selected;

function defaultLogoWidth() {
  const d = bodyDims();
  const arr = [d.x, d.y, d.z].sort((a, b) => a - b);
  return Math.max(3, Math.min(arr[1] * 0.3, 300));
}

function placeDefault(it) {
  const r = viewer.el.main.getBoundingClientRect();
  const rc = viewer.pickRay(r.left + r.width / 2, r.top + r.height / 2);
  rc.firstHitOnly = true;
  const hit = rc.intersectObject(S.mesh, false)[0];
  if (hit) logos.setFrame(it, hit.point, hit.face.normal);
  else logos.snapToFace(it, 'top', bodyBox());
}

async function addLogoFile(file) {
  if (!S.mesh) { toast('Load a 3D model first, then add a logo.', true); return; }
  if (partLocked()) return;
  busy('Tracing logo…');
  await paint();
  try {
    const it = await logos.addImage(file, defaultLogoWidth());
    placeDefault(it);
    logos.rebuild(it);
    afterLogoAdded();
  } catch (e) { toast(e.message || String(e), true); }
  finally { busy(false); }
}

function addText() {
  if (!S.mesh) { toast('Load a 3D model first, then add text.', true); return; }
  if (partLocked()) return;
  const it = logos.addText(defaultLogoWidth());
  placeDefault(it);
  logos.rebuild(it);
  afterLogoAdded();
}

function afterLogoAdded() {
  logos.select(logos.selected);
  onLogosChanged();
  renderLogoProps();
}

function onLogosChanged() {
  invalidatePreview();
  updateBounds();
  renderLogoList();
  viewer.requestRender();
}

function renderLogoList() {
  const ul = $('logoList');
  ul.innerHTML = '';
  for (const it of logos.items) {
    const li = document.createElement('li');
    if (it === logos.selected) li.classList.add('sel');
    li.innerHTML = `<span class="nm"></span><span class="tag">${it.kind === 'text' ? 'text' : 'logo'}</span><span class="tag">${it.mode}</span>`;
    li.querySelector('.nm').textContent = it.name;
    li.addEventListener('click', () => selectLogo(it));
    ul.appendChild(li);
  }
}

function selectLogo(it) {
  logos.select(it);
  renderLogoList();
  renderLogoProps();
  viewer.requestRender();
}

function renderLogoProps() {
  const it = sel();
  $('logoProps').hidden = !it;
  if (!it) return;
  $('textProps').hidden = it.kind !== 'text';
  $('imgProps').hidden = it.kind !== 'image';
  if (it.kind === 'text') {
    $('txtContent').value = it.text.content;
    $('txtFont').value = it.text.font;
    $('txtBold').checked = it.text.bold;
    $('txtItalic').checked = it.text.italic;
  } else {
    $('lgSource').value = it.source;
    $('lgThresh').value = Math.round(it.threshold * 100);
  }
  $('lgW').value = f1(it.width);
  $('lgH').value = f1(it.height);
  $('lgLock').checked = it.lock;
  $('lgMirror').checked = it.mirror;
  $('lgDepth').value = it.depth;
  $('lgDepthLabel').textContent = it.mode === 'raised' ? 'Height above surface (mm)' : 'Cut depth into surface (mm)';
  $('btnApplyAll').hidden = logos.items.length < 2;
  $('lgSpin').value = Math.round(it.spin);
  $('lgSpinRange').value = Math.round(it.spin);
  document.querySelectorAll('#lgMode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === it.mode));
}

function commitLogo(it, { retrace = false } = {}) {
  if (retrace && !logos.retrace(it)) toast('No shapes found with these settings.', true, 3000);
  logos.rebuild(it);
  $('lgH').value = f1(it.height);
  $('lgW').value = f1(it.width);
  onLogosChanged();
}

const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

$('btnAddLogo').addEventListener('click', () => $('logoInput').click());
$('logoInput').addEventListener('change', async (e) => { for (const f of e.target.files) await addLogoFile(f); e.target.value = ''; });
$('btnAddText').addEventListener('click', addText);
/** Bake logos into the model (union for raised, cut for engraved) so more logos can be added on top. */
async function applyLogos(list) {
  if (!S.geometry || !list.length) return;
  if (cropActive()) { toast('You have a crop that isn’t applied yet. Click “Apply crop” (or Reset) first.', true); return; }
  busy('Applying…');
  await paint();
  try {
    const snap = snapshot();
    const { soup, warnings } = await geo.buildFinal(S.geometry, S.analysis.watertight, { items: list, toolGeometry: (i) => logos.toolGeometry(i) }, busy);
    pushUndo(snap);
    for (const it of list) logos.remove(it);
    installGeometry(geo.geometryFromSoup(soup));
    transformAll(new THREE.Matrix4(), false); // refresh BVH, remaining logos, sizes
    updateInfo(true);
    renderLogoList();
    renderLogoProps();
    toast(warnings.length ? '⚠ ' + warnings.join('\n⚠ ') : `Applied ${list.length} logo${list.length > 1 ? 's' : ''} to the model. Add the next one when you’re ready.`, warnings.length > 0, 6000);
  } catch (e) {
    console.error(e);
    toast('Apply failed: ' + (e.message || e), true, 8000);
  } finally { busy(false); }
}
$('btnApplyLogo').addEventListener('click', () => { if (sel()) applyLogos([sel()]); });
$('btnApplyAll').addEventListener('click', () => applyLogos(logos.items.slice()));

$('btnDelLogo').addEventListener('click', () => { if (sel()) { logos.remove(sel()); renderLogoList(); renderLogoProps(); } });

$('lgW').addEventListener('change', (e) => {
  const it = sel(); if (!it) return;
  const v = parseFloat(e.target.value); if (!(v > 0)) return renderLogoProps();
  it.width = v;
  if ($('lgLock').checked) it.height = v * it.shapes.aspect;
  commitLogo(it);
});
$('lgH').addEventListener('change', (e) => {
  const it = sel(); if (!it) return;
  const v = parseFloat(e.target.value); if (!(v > 0)) return renderLogoProps();
  it.height = v;
  if ($('lgLock').checked) it.width = v / it.shapes.aspect;
  commitLogo(it);
});
$('lgLock').addEventListener('change', (e) => { const it = sel(); if (it) { it.lock = e.target.checked; if (it.lock) { it.height = it.width * it.shapes.aspect; commitLogo(it); } } });
$('lgMirror').addEventListener('change', (e) => { const it = sel(); if (it) { it.mirror = e.target.checked; commitLogo(it); } });
$('lgDepth').addEventListener('change', (e) => { const it = sel(); const v = parseFloat(e.target.value); if (it && v > 0) { it.depth = v; commitLogo(it); } });
$('lgSpin').addEventListener('change', (e) => { const it = sel(); const v = parseFloat(e.target.value); if (it && Number.isFinite(v)) { it.spin = v; $('lgSpinRange').value = v; commitLogo(it); } });
$('lgSpinRange').addEventListener('input', (e) => {
  const it = sel(); if (!it) return;
  it.spin = parseFloat(e.target.value); $('lgSpin').value = it.spin;
  logos.updateMatrix(it); viewer.requestRender(); settleSpin(it);
});
const settleSpin = debounce((it) => commitLogo(it), 160);
document.querySelectorAll('#lgMode button').forEach((b) => b.addEventListener('click', () => {
  const it = sel(); if (!it) return;
  it.mode = b.dataset.mode;
  it.depth = it.mode === 'raised' ? 1 : 0.8;
  renderLogoProps();
  commitLogo(it);
}));
$('lgSource').addEventListener('change', (e) => { const it = sel(); if (it) { it.source = e.target.value; commitLogo(it, { retrace: true }); } });
$('lgThresh').addEventListener('input', (e) => { const it = sel(); if (it) { it.threshold = e.target.value / 100; slowRetrace(it); } });
const slowRetrace = debounce((it) => commitLogo(it, { retrace: true }), 140);

const slowText = debounce((it) => { logos.refreshText(it); commitLogo(it); renderLogoList(); }, 250);
$('txtContent').addEventListener('input', (e) => { const it = sel(); if (it) { it.text.content = e.target.value; slowText(it); } });
$('txtFont').addEventListener('change', (e) => { const it = sel(); if (it) { it.text.font = e.target.value; slowText(it); } });
$('txtBold').addEventListener('change', (e) => { const it = sel(); if (it) { it.text.bold = e.target.checked; slowText(it); } });
$('txtItalic').addEventListener('change', (e) => { const it = sel(); if (it) { it.text.italic = e.target.checked; slowText(it); } });

document.querySelectorAll('[data-face]').forEach((b) => b.addEventListener('click', () => {
  const it = sel(); if (!it || !S.mesh) return;
  logos.snapToFace(it, b.dataset.face, bodyBox());
  commitLogo(it);
}));

// click-to-place + drag-to-move on the model
let placing = false;
function setPlacing(on) {
  if (on && measure.on) measure.setOn(false);
  placing = on;
  $('placeBanner').hidden = !on;
  $('btnPlace').classList.toggle('active', on);
  viewer.el.main.style.cursor = on ? 'crosshair' : measure.on ? 'crosshair' : '';
}
$('btnPlace').addEventListener('click', () => { if (sel()) setPlacing(!placing); });
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { setPlacing(false); if (measure.on) measure.setOn(false); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && sel() && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
    logos.remove(sel()); renderLogoList(); renderLogoProps();
  }
});

// ------------------------------------------------------------------ weapons: take a held weapon out of the hand(s)
// Two clicks mark the grip (the line runs through the middle of the fist). Then a perfectly round hole is bored along it, the
// weapon pieces that come free go to the hidden parts (Parts box, top right; exported in the same ZIP), each with a round pin.
const Wp = { A: null, B: null, axis: null, dia: 8, fit: 0.3, free: 0, mode: 'one', lock: 50, picking: null, part: 0, spots: [], spotR: 1.5 };
const wGroup = new THREE.Group();
wGroup.visible = false;
viewer.scene.add(wGroup);
const wOk = () => !!(S.geometry && Wp.A && Wp.B && Wp.A.distanceTo(Wp.B) > 1);

function drawWeapon() {
  for (const ch of [...wGroup.children]) { wGroup.remove(ch); ch.geometry?.dispose(); ch.material?.dispose(); }
  if (S.geometry) {
    const diag = bodyDims().length();
    const mat = (c, o) => new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: o, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
    const dot = (p, color) => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(Math.max(diag * 0.005, Wp.dia * 0.3), 16, 12), mat(color, 0.95));
      m.position.copy(p); m.renderOrder = 30; wGroup.add(m);
    };
    if (Wp.A) dot(Wp.A, 0x3ddc84);
    if (Wp.B) dot(Wp.B, 0xff9f1c);
    for (const s of Wp.spots) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(s.r, 20, 14), mat(0xffd166, 0.7));
      m.position.copy(s.p); m.renderOrder = 25; wGroup.add(m);
    }
    if (wOk()) {
      const L = Wp.A.distanceTo(Wp.B);
      const dir = new THREE.Vector3().subVectors(Wp.B, Wp.A).normalize();
      const cyl = (r, h, color, op, at) => {
        const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 48), mat(color, op));
        m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        m.position.copy(at); m.renderOrder = 20; wGroup.add(m);
      };
      cyl(Wp.dia / 2, L, 0xff4fd8, 0.4, Wp.A.clone().add(Wp.B).multiplyScalar(0.5));
      if (Wp.free > 0) {
        const gp = Math.max(Wp.fit, 0.4);
        cyl(Wp.free / 2, gp, 0xffd166, 0.8, Wp.A.clone().addScaledVector(dir, -gp / 2));
        cyl(Wp.free / 2, gp, 0xffd166, 0.8, Wp.B.clone().addScaledVector(dir, gp / 2));
      }
    }
  }
  viewer.requestRender();
}

function syncWeaponUI() {
  const set = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = v; };
  const r2 = (v) => Math.round(v * 100) / 100;
  for (const [k, P] of [['A', Wp.A], ['B', Wp.B]]) for (const ax of ['x', 'y', 'z']) set('w' + k + ax, P ? r2(P[ax]) : '');
  set('wDia', Wp.dia); set('wFit', Wp.fit); set('wFree', Wp.free || ''); set('wLock', Wp.lock);
  $('wMode').value = Wp.mode;
  $('wLockRow').hidden = Wp.mode !== 'two';
  $('wLen').textContent = wOk() ? `${Wp.A.distanceTo(Wp.B).toFixed(1)} mm long, ${Wp.dia} mm across` : '–';
  $('wTake').disabled = !wOk();
  set('wSpotR', Wp.spotR);
  $('wSpot').classList.toggle('active', Wp.picking === 'spot');
  const sl = $('wSpotList');
  sl.innerHTML = '';
  Wp.spots.forEach((s, i) => {
    const b = document.createElement('button');
    b.className = 'btn sm'; b.textContent = `Spot ${i + 1} ✕`; b.title = 'Remove this cut-apart spot';
    b.addEventListener('click', () => { Wp.spots.splice(i, 1); drawWeapon(); syncWeaponUI(); });
    sl.appendChild(b);
  });
  $('wPickA').classList.toggle('active', Wp.picking === 'A');
  $('wPickB').classList.toggle('active', Wp.picking === 'B');
}

function weaponReset() { Wp.A = Wp.B = Wp.axis = null; Wp.picking = null; Wp.spots = []; drawWeapon(); syncWeaponUI(); }
function weaponTransform(M) {
  if (Wp.A) Wp.A.applyMatrix4(M);
  if (Wp.B) Wp.B.applyMatrix4(M);
  if (Wp.axis) Wp.axis.transformDirection(M);
  const sc = Math.cbrt(Math.abs(M.determinant()));
  for (const s of Wp.spots) { s.p.applyMatrix4(M); s.r *= sc; }
  drawWeapon(); syncWeaponUI();
}

function setWeaponPick(which) {
  Wp.picking = which;
  const banner = $('placeBanner');
  if (which) {
    if (banner.dataset.oldW === undefined) banner.dataset.oldW = banner.textContent;
    banner.textContent = which === 'spot' ? 'Click the spot where the weapon touches the figure · Esc to cancel' : which === 'A' ? 'Click the weapon on one side of the hand (end A) · Esc to cancel' : 'Click the weapon on the other side of the hand (end B) · Esc to cancel';
  } else if (banner.dataset.oldW !== undefined) { banner.textContent = banner.dataset.oldW; delete banner.dataset.oldW; }
  banner.hidden = !which;
  viewer.el.main.style.cursor = which ? 'crosshair' : '';
  syncWeaponUI();
}
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && Wp.picking) setWeaponPick(null); });
$('wPickA').addEventListener('click', () => { if (S.geometry) setWeaponPick(Wp.picking === 'A' ? null : 'A'); });
$('wPickB').addEventListener('click', () => { if (S.geometry) setWeaponPick(Wp.picking === 'B' ? null : 'B'); });
$('wSpot').addEventListener('click', () => { if (S.geometry) setWeaponPick(Wp.picking === 'spot' ? null : 'spot'); });
$('wSpotR').addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v) && v > 0) { Wp.spotR = Math.min(v, 20); } });
$('wSpotR').addEventListener('change', () => { for (const s of Wp.spots) s.r = Wp.spotR; drawWeapon(); syncWeaponUI(); });
$('wSwap').addEventListener('click', () => { [Wp.A, Wp.B] = [Wp.B, Wp.A]; drawWeapon(); syncWeaponUI(); });
$('wClear').addEventListener('click', () => weaponReset());
for (const k of ['A', 'B']) {
  for (const ax of ['x', 'y', 'z']) {
    $('w' + k + ax).addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      if (!Number.isFinite(v)) return;
      if (!Wp[k]) Wp[k] = new THREE.Vector3();
      Wp[k][ax] = v;
      Wp.axis = wOk() ? new THREE.Vector3().subVectors(Wp.B, Wp.A).normalize() : null;
      drawWeapon(); syncWeaponUI();
    });
  }
}
for (const [id, prop, lo, hi] of [['wDia', 'dia', 1, 80], ['wFit', 'fit', 0, 3], ['wFree', 'free', 0, 300], ['wLock', 'lock', 15, 85]]) {
  $(id).addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    Wp[prop] = Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : (prop === 'free' ? 0 : Wp[prop]);
    drawWeapon(); syncWeaponUI();
  });
}
$('wMode').addEventListener('change', (e) => { Wp.mode = e.target.value; syncWeaponUI(); });
$('wUndo').addEventListener('click', () => undo());

/**
 * The outline of the shaft where the plane through P (across direction u) cuts it: the cut segments are chained from the
 * one nearest P into a closed loop, and a circle is fitted to the loop (trimming the roughest 15% of points, so carved or
 * wrapped grips still give their middle and thickness). near = triangles close to P.
 */
function sectionLoop(P, u, near, pos, idx, nv) {
  const segs = [], byEdge = new Map();
  for (let q = 0; q < near.length; q += 2) {
    const i = near[q];
    const vi = [idx[i], idx[i + 1], idx[i + 2]];
    const d = vi.map((v) => (pos[v * 3] - P.x) * u.x + (pos[v * 3 + 1] - P.y) * u.y + (pos[v * 3 + 2] - P.z) * u.z);
    const pts = [], ek = [];
    for (const [e0, e1] of [[0, 1], [1, 2], [2, 0]]) {
      if ((d[e0] < 0) === (d[e1] < 0)) continue;
      const tt = d[e0] / (d[e0] - d[e1]);
      const a = vi[e0] * 3, b = vi[e1] * 3;
      pts.push([pos[a] + (pos[b] - pos[a]) * tt, pos[a + 1] + (pos[b + 1] - pos[a + 1]) * tt, pos[a + 2] + (pos[b + 2] - pos[a + 2]) * tt]);
      ek.push(vi[e0] < vi[e1] ? vi[e0] * nv + vi[e1] : vi[e1] * nv + vi[e0]);
    }
    if (pts.length !== 2) continue;
    const id = segs.length;
    const ax = (pos[vi[1] * 3] - pos[vi[0] * 3]), ay = (pos[vi[1] * 3 + 1] - pos[vi[0] * 3 + 1]), az = (pos[vi[1] * 3 + 2] - pos[vi[0] * 3 + 2]);
    const bx = (pos[vi[2] * 3] - pos[vi[0] * 3]), by = (pos[vi[2] * 3 + 1] - pos[vi[0] * 3 + 1]), bz = (pos[vi[2] * 3 + 2] - pos[vi[0] * 3 + 2]);
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    segs.push({ p: pts, k: ek, al: Math.abs((nx * u.x + ny * u.y + nz * u.z) / nl) }); // how far the surface here turns towards the axis

    for (const k of ek) { const l = byEdge.get(k); if (l) l.push(id); else byEdge.set(k, [id]); }
  }
  if (segs.length < 8) return null;
  let start = -1, best = Infinity;
  segs.forEach((s, id) => {
    const mx = (s.p[0][0] + s.p[1][0]) / 2 - P.x, my = (s.p[0][1] + s.p[1][1]) / 2 - P.y, mz = (s.p[0][2] + s.p[1][2]) / 2 - P.z;
    const d = mx * mx + my * my + mz * mz;
    if (d < best) { best = d; start = id; }
  });
  const seen = new Set([start]), stack = [start], pts = [];
  while (stack.length && pts.length < 40000) {
    const s = segs[stack.pop()];
    pts.push(s.p[0]);
    for (const k of s.k) for (const nb of byEdge.get(k)) if (!seen.has(nb)) { seen.add(nb); stack.push(nb); }
  }
  if (pts.length < 8) return null;
  let open = 0, axial = 0;
  const cnt = new Map();
  for (const id of seen) { axial += segs[id].al; for (const k of segs[id].k) cnt.set(k, (cnt.get(k) || 0) + 1); }
  axial /= seen.size;
  for (const c of cnt.values()) if (c === 1) open++;
  const e1 = new THREE.Vector3().crossVectors(Math.abs(u.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0), u).normalize();
  const e2 = new THREE.Vector3().crossVectors(u, e1);
  const xs = pts.map((q) => (q[0] - P.x) * e1.x + (q[1] - P.y) * e1.y + (q[2] - P.z) * e1.z);
  const ys = pts.map((q) => (q[0] - P.x) * e2.x + (q[1] - P.y) * e2.y + (q[2] - P.z) * e2.z);
  const circle = (ids) => {
    const m = ids.length;
    let mx = 0, my = 0;
    for (const i of ids) { mx += xs[i]; my += ys[i]; }
    mx /= m; my /= m;
    let Suu = 0, Svv = 0, Suv = 0, Suuu = 0, Svvv = 0, Suvv = 0, Svuu = 0;
    for (const i of ids) {
      const uu = xs[i] - mx, vv = ys[i] - my;
      Suu += uu * uu; Svv += vv * vv; Suv += uu * vv; Suuu += uu * uu * uu; Svvv += vv * vv * vv; Suvv += uu * vv * vv; Svuu += vv * uu * uu;
    }
    const det = Suu * Svv - Suv * Suv;
    if (!(Math.abs(det) > 1e-18)) return null;
    const B1 = 0.5 * (Suuu + Suvv), B2 = 0.5 * (Svvv + Svuu);
    const uc = (B1 * Svv - B2 * Suv) / det, vc = (B2 * Suu - B1 * Suv) / det;
    return { cx: mx + uc, cy: my + vc, r: Math.sqrt(uc * uc + vc * vc + (Suu + Svv) / m) };
  };
  // the outline of a carved or wrapped grip is bumpy, but its outer envelope (convex hull) is round: fit that
  const order = pts.map((_, i) => i).sort((i, j) => xs[i] - xs[j] || ys[i] - ys[j]);
  const cross = (o, p1, p2) => (xs[p1] - xs[o]) * (ys[p2] - ys[o]) - (ys[p1] - ys[o]) * (xs[p2] - xs[o]);
  const lower = [], upper = [];
  for (const i of order) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop(); lower.push(i); }
  for (const i of [...order].reverse()) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop(); upper.push(i); }
  let ids = lower.slice(0, -1).concat(upper.slice(0, -1));
  if (ids.length < 6) return null;
  let c = circle(ids);
  if (!c) return null;
  for (let pass = 0; pass < 2; pass++) {
    const dist = ids.map((i) => [Math.abs(Math.hypot(xs[i] - c.cx, ys[i] - c.cy) - c.r), i]).sort((x, y) => x[0] - y[0]);
    ids = dist.slice(0, Math.ceil(dist.length * 0.85)).map((x) => x[1]);
    const c2 = circle(ids);
    if (!c2) break;
    c = c2;
  }
  let err = 0;
  const radial = [];
  for (let i = 0; i < pts.length; i++) radial.push(Math.hypot(xs[i] - c.cx, ys[i] - c.cy));
  for (const i of ids) err += (radial[i] - c.r) ** 2;
  radial.sort((x, y) => x - y);
  return {
    C: P.clone().addScaledVector(e1, c.cx).addScaledVector(e2, c.cy), r: c.r,
    ratio: Math.sqrt(err / ids.length) / c.r, outer: Math.max(c.r, radial[Math.floor(radial.length * 0.98)]),
    closed: open <= 2, n: pts.length, axial, score: Math.sqrt(err / ids.length) / c.r + 0.5 * axial,
  };
}

/**
 * A round shaft at P (the handle, the pole). The surface normals around a tube all lie across it, so the direction they
 * never point in is a first guess for its axis; the outline of the shaft cut across that guess gives the middle and the
 * thickness; cutting a little to each side then straightens the axis. Works on carved or wrapped grips too.
 * Returns { u, C, r, outer } or null.
 */
function shaftFit(P) {
  const g = S.geometry, pos = g.attributes.position.array, idx = g.index.array, nv = g.attributes.position.count;
  const diag = bodyDims().length();
  const rho = [0.006, 0.01, 0.016, 0.025, 0.04, 0.06].map((f) => f * diag);
  const rMax2 = rho[rho.length - 1] ** 2;
  const near = []; // triangle start, squared distance of its nearest corner
  for (let i = 0; i < idx.length; i += 3) {
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const j = idx[i + k] * 3;
      const dx = pos[j] - P.x, dy = pos[j + 1] - P.y, dz = pos[j + 2] - P.z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < best) best = d;
    }
    if (best <= rMax2) near.push(i, best);
  }
  // find the direction in which the cut across the shaft is roundest (and the surface runs along it): a coarse look all
  // round, then a finer look around the best
  const log = shaftFit.log = [];
  const rMin = Math.max(0.25, 0.002 * diag), rBig = 0.08 * diag;
  const nearS = [];
  for (let q = 0; q < near.length; q += 2) if (near[q + 1] <= (0.035 * diag) ** 2) nearS.push(near[q], near[q + 1]);
  const trial = (u, set) => {
    const s = sectionLoop(P, u, set, pos, idx, nv);
    return s && s.closed && s.r >= rMin && s.r <= rBig && s.ratio < 0.3 ? s : null;
  };
  let top = null;
  const consider = (u, set) => { const s = trial(u, set); if (s && (!top || s.score < top.s.score - 0.02 || (s.score < top.s.score + 0.02 && s.r > top.s.r * 1.15))) top = { u: u.clone(), s }; };
  const N = 90;
  for (let i = 0; i < N; i++) {
    const z = 1 - (i + 0.5) / N, rr = Math.sqrt(1 - z * z), ph = i * 2.399963;
    consider(new THREE.Vector3(rr * Math.cos(ph), rr * Math.sin(ph), z), nearS);
  }
  if (!top) return null;
  for (const deg of [8, 4, 2]) {
    const u0 = top.u.clone();
    const f1 = new THREE.Vector3().crossVectors(Math.abs(u0.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0), u0).normalize();
    const f2 = new THREE.Vector3().crossVectors(u0, f1);
    for (let k = 0; k < 8; k++) {
      const an = (k * Math.PI) / 4, tilt = (deg * Math.PI) / 180;
      const u = u0.clone().addScaledVector(f1, Math.sin(tilt) * Math.cos(an)).addScaledVector(f2, Math.sin(tilt) * Math.sin(an)).normalize();
      consider(u, nearS);
    }
  }
  log.push(['axis', top.u.toArray().map((v) => +v.toFixed(3)), +top.s.r.toFixed(2), +top.s.ratio.toFixed(3), +top.s.axial.toFixed(3)]);
  if (top.s.axial > 0.45) return null; // the surface here is not running along any line: not a shaft
  // straighten the axis: where is the middle a little to each side?
  let { u, s } = top;
  for (let round = 0; round < 2; round++) {
    const step = Math.min(Math.max(4 * s.r, 2), 10);
    const up = sectionLoop(P.clone().addScaledVector(u, step), u, near, pos, idx, nv);
    const dn = sectionLoop(P.clone().addScaledVector(u, -step), u, near, pos, idx, nv);
    const okp = up && up.closed && up.ratio < 0.25 && Math.abs(up.r - s.r) < 0.5 * s.r;
    const okd = dn && dn.closed && dn.ratio < 0.25 && Math.abs(dn.r - s.r) < 0.5 * s.r;
    let dir = null;
    if (okp && okd) dir = new THREE.Vector3().subVectors(up.C, dn.C);
    else if (okp) dir = new THREE.Vector3().subVectors(up.C, s.C);
    else if (okd) dir = new THREE.Vector3().subVectors(s.C, dn.C);
    if (!dir || dir.length() < step * 0.5) break;
    dir.normalize();
    const s2 = sectionLoop(P, dir, near, pos, idx, nv);
    if (!s2 || !s2.closed || s2.ratio > 0.25) break;
    log.push(['refined', dir.toArray().map((v) => +v.toFixed(3)), +s2.r.toFixed(2), +s2.ratio.toFixed(3)]);
    u = dir; s = s2;
  }
  return { u, C: s.C, r: s.r, outer: s.outer, ratio: s.ratio };
}

function pickWeaponAt(e) {
  // a thin pole is hard to hit exactly: if the click misses, look a few pixels around it
  let hit = null;
  for (const rad of [0, 4, 8]) {
    for (let k = 0; k < (rad ? 8 : 1) && !hit; k++) {
      const ang = (k * Math.PI) / 4;
      const rc = viewer.pickRay(e.clientX + rad * Math.cos(ang), e.clientY + rad * Math.sin(ang));
      rc.firstHitOnly = true;
      hit = rc.intersectObject(S.mesh, false)[0] || null;
    }
    if (hit) break;
  }
  if (!hit) { toast('Click on the model itself.', false, 2500); return; }
  const which = Wp.picking;
  if (which === 'spot') {
    Wp.spots.push({ p: hit.point.clone(), r: Wp.spotR });
    setWeaponPick(null); drawWeapon(); syncWeaponUI();
    toast(`Spot ${Wp.spots.length} added: a ball ${(Wp.spotR * 2).toFixed(1)} mm across will be cut there when you take the weapon out, to part the weapon from the figure. Click “Spot” again to add more, or change the ball size.`, false, 6000);
    return;
  }
  const other = which === 'A' ? Wp.B : Wp.A;
  const P = hit.point.clone();
  const partAttr = S.geometry.attributes.part;
  Wp.part = partAttr ? partAttr.array[hit.face.a] : 0;
  const fit = shaftFit(P);
  let pt, how;
  if (!other) {
    if (fit) {
      pt = fit.C; Wp.axis = fit.u.clone();
      Wp.dia = Math.ceil((2 * fit.outer + Wp.fit) * 10) / 10;
      how = `Found a round shaft about ${(2 * fit.outer).toFixed(1)} mm across (counting its roughest bumps). The hole is set to ${Wp.dia} mm so it clears the whole shaft. Make it bigger if you want a thicker handle.`;
    }
    else { pt = P.clone().addScaledVector(hit.face.normal, -Wp.dia / 2); Wp.axis = null; how = 'That isn’t a round shaft, so I put the point just inside the surface where you clicked. Check the pink line in the 3D view and adjust the numbers if needed.'; }
  } else {
    const dir = Wp.axis || new THREE.Vector3().subVectors(P, other).normalize();
    const toP = new THREE.Vector3().subVectors(P, other);
    if (fit && Math.abs(fit.u.dot(dir)) > 0.9) { pt = fit.C; how = ''; } // the same shaft again: use its own centre, which keeps the line true
    else { pt = other.clone().addScaledVector(dir, toP.dot(dir)); how = ''; } // not a shaft (a guard, a pommel): take its place along the line
  }
  if (which === 'A') Wp.A = pt; else Wp.B = pt;
  if (wOk()) Wp.axis = new THREE.Vector3().subVectors(Wp.B, Wp.A).normalize();
  setWeaponPick(null);
  drawWeapon();
  if (which === 'A' && !Wp.B) { setWeaponPick('B'); }
  syncWeaponUI();
  if (how) toast(how, false, 7000);
  else if (wOk()) toast('The pink line is the hole. It should run through the middle of the hand(s). Move the ends with the numbers if it doesn’t, then press “Take the weapon out”.', false, 7000);
}

async function takeWeaponOut() {
  if (!S.geometry || !wOk()) { toast('Mark the grip first: click the weapon on both sides of the hand.', true); return; }
  if (bodyDims().length() < 30) { toast('This model is only a few millimetres across. Set its real size first (Size boxes at the top), then mark the grip.', true, 8000); return; }
  const parts = geo.partSoups(S.geometry);
  let names = visNames();
  const pi = Math.min(Wp.part, parts.length - 1);
  busy('Cutting the round hole through the hand…');
  await paint();
  try {
    const snap = snapshot();
    const res = await geo.takeWeaponOut(parts[pi], {
      A: Wp.A.clone(), B: Wp.B.clone(), dia: Wp.dia, fit: Wp.fit, freeR: Wp.free / 2, mode: Wp.mode, lockAt: Wp.lock / 100,
      spots: Wp.spots.map((s) => ({ p: s.p.clone(), r: s.r })),
    }, async (m) => { busy(m); await paint(); });
    if (res.error) { toast(res.error, true, 14000); return; }
    const taken = new Set([...names, ...S.hidden.map((h) => h.name)]);
    let num = 1;
    while ([...taken].some((t) => t === 'weapon' + num || t.startsWith(`weapon${num}_`))) num++;
    pushUndo(snap);
    const added = res.pieces.map((p) => ({ name: 'weapon' + num + p.suffix, soup: p.soup }));
    S.hidden = [...S.hidden, ...added];
    parts[pi] = res.body;
    if (!S.partNames && parts.length === 1) names = [(S.name || 'figure').replace(/\.[^.]+$/, '')];
    busy('Building the model…');
    await paint();
    rebuildFromParts(parts, names);
    Wp.A = Wp.B = Wp.axis = null; Wp.spots = [];
    drawWeapon(); syncWeaponUI();
    toast(`Weapon taken out. ${added.map((a) => a.name).join(' and ')} ${added.length === 1 ? 'is' : 'are'} in the Parts box (top right), hidden so you can keep working on the figure; they are in the export ZIP too. The hand now has a round ${Wp.dia} mm hole, and the pin on the weapon is ${(Wp.dia - Wp.fit).toFixed(2)} mm across.${(res.tips || []).length ? '\n' + res.tips.join('\n') : ''}${res.notes.length ? '\n⚠ ' + res.notes.join('\n⚠ ') : ''}`, res.notes.length > 0, 16000);
  } catch (e) {
    console.error(e);
    toast('Taking the weapon out failed: ' + (e.message || e), true, 10000);
  } finally { busy(false); }
}
$('wTake').addEventListener('click', takeWeaponOut);


// ------------------------------------------------------------------ dowels & nuts: holes for your own hardware
// Click the model to place a dowel hole (stand it on a rod) or a nut (hang it from a bolt or hook). Pink previews show what
// gets cut; a nut slid in from the side also gives back its slot piece (green) as a part to glue in after the nut.
const Hw = {
  items: [], sel: null, seq: 0, picking: null,
  dowel: { d: 8, gap: 1, depth: 30, through: false },
  nut: { nut: 'M5', gap: 0.2, nutDepth: 5, insert: 'side', plug: true, bolt: 'in', past: 6 },
};
const hwGroup = new THREE.Group();
hwGroup.visible = false;
viewer.scene.add(hwGroup);
const HW_DIRS = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
const HW_SIDE = { '+x': 'the right', '-x': 'the left', '+y': 'the back', '-y': 'the front', '+z': 'the top', '-z': 'the bottom' };
const hwSel = () => Hw.items.find((h) => h.id === Hw.sel) || null;
const hwDir = (h) => (h.dirMode === 'normal' ? h.n.clone() : new THREE.Vector3(...HW_DIRS[h.dirMode])).normalize();
const hwNut = (h) => geo.NUTS[h.nut] || geo.NUTS.M5;
const hwTxt = (h) => h.type === 'dowel' ? `${f1(h.d)} mm rod` : `${h.nut} nut`;
const hwHoleTxt = (h) => {
  if (h.type === 'dowel') return `⌀${f1(h.d + 2 * h.gap)} mm, ${h.through ? 'all the way through' : f1(h.depth) + ' mm deep'}`;
  const n = hwNut(h);
  return `${f1(n.s + 2 * h.gap)} mm across the flats, ${f1(n.m + 2 * h.gap)} mm thick, ${f1(h.nutDepth)} mm down`;
};

/** First surface along a ray: { dist, inside (the ray started inside the model) } or null. */
const hwRay = new THREE.Raycaster();
hwRay.firstHitOnly = true;
function castFrom(o, d) {
  hwRay.set(o, d); hwRay.near = 0; hwRay.far = Infinity;
  const hit = hwRay.intersectObject(S.mesh, false)[0];
  if (!hit) return null;
  return { dist: hit.distance, point: hit.point, inside: hit.face.normal.dot(d) > 0 };
}
/** Two unit vectors across the direction d. */
function across(d) {
  const t = Math.abs(d.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const a = new THREE.Vector3().crossVectors(t, d).normalize();
  return [a, new THREE.Vector3().crossVectors(d, a)];
}
/** Distance from c to the model's surface, all round (rays across d), when c is inside; null when it isn't. */
function roomAround(c, d, n = 16) {
  const [a, b] = across(d);
  let min = Infinity, ins = 0, tot = 0;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const ang = (i / n) * Math.PI * 2;
    const r = castFrom(c, a.clone().multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang)));
    tot++;
    if (!r) continue;
    if (r.inside) ins++;
    min = Math.min(min, r.dist);
    pts.push(r.point);
  }
  return ins > tot * 0.6 ? { min, pts } : null;
}
const reachOf = (P) => P.distanceTo(bodyBox().getCenter(new THREE.Vector3())) + bodyDims().length() / 2 + 5;

/** Slot directions offered for a nut: world axes across the hole, as { key, v }. */
function sideOptions(h) {
  const d = hwDir(h);
  return Object.entries(HW_DIRS).map(([key, a]) => ({ key, v: new THREE.Vector3(...a) }))
    .filter((o) => Math.abs(o.v.dot(d)) < 0.7)
    .map((o) => ({ key: o.key, v: o.v.addScaledVector(d, -o.v.dot(d)).normalize() }));
}
const nutCentre = (h) => h.P.clone().addScaledVector(hwDir(h), h.nutDepth + hwNut(h).m / 2 + h.gap);
/** How far the slot must run from the nut to get out of the model, along v (the furthest of its four edges). */
function slotLength(h, v) {
  const d = hwDir(h), c = nutCentre(h);
  const w = new THREE.Vector3().crossVectors(d, v);
  const n = hwNut(h), hs = n.s / 2 + h.gap, hm = n.m / 2 + h.gap;
  let L = 0;
  for (const [sy, sz] of [[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const o = c.clone().addScaledVector(w, sy * hs * 0.98).addScaledVector(d, sz * hm * 0.98);
    const r = castFrom(o, v);
    if (r) L = Math.max(L, r.inside ? r.dist : 0);
  }
  return L;
}
function bestSide(h) {
  let best = null;
  for (const o of sideOptions(h)) { const L = slotLength(h, o.v); if (L > 0 && (!best || L < best.L)) best = { key: o.key, L }; }
  return best ? best.key : (sideOptions(h)[0] || {}).key;
}

/** The plain description geo.cutHardware works from. */
function hwSpec(h) {
  const d = hwDir(h);
  const sp = { type: h.type, P: h.P.toArray(), dir: d.toArray(), gap: h.gap, part: h.part, reach: reachOf(h.P) };
  if (h.type === 'dowel') Object.assign(sp, { d: h.d, depth: h.depth, through: h.through });
  else {
    const opt = sideOptions(h).find((o) => o.key === h.sideKey) || sideOptions(h)[0];
    Object.assign(sp, { nut: h.nut, nutDepth: h.nutDepth, insert: h.insert, plug: h.plug, bolt: h.bolt, past: h.past, side: opt ? opt.v.toArray() : null });
    if (h.insert === 'side' && opt) sp.slotLen = slotLength(h, opt.v) + 1.5;
  }
  return sp;
}

/** Wall left around the hole, and the biggest rod / nut that would fit there. */
function hwCheck(h) {
  const d = hwDir(h);
  let t0, t1, R;
  if (h.type === 'dowel') { R = h.d / 2 + h.gap; t0 = 0.5; t1 = h.through ? reachOf(h.P) : h.depth; }
  else { const n = hwNut(h); R = (n.s / 2 + h.gap) * 2 / Math.sqrt(3); t0 = h.nutDepth; t1 = h.nutDepth + n.m + 2 * h.gap; }
  const steps = Math.min(40, Math.max(3, Math.ceil((t1 - t0) / 1.5)));
  let room = Infinity, seenIn = false, lastIn = false;
  for (let i = 0; i <= steps; i++) {
    const t = t0 + ((t1 - t0) * i) / steps;
    const r = roomAround(h.P.clone().addScaledVector(d, t), d);
    lastIn = !!r;
    if (r) { seenIn = true; room = Math.min(room, r.min); }
  }
  if (!seenIn) return { wall: null, outside: true };
  const res = { wall: room - R, room, outFar: h.type === 'dowel' && !h.through && !lastIn };
  if (h.type === 'dowel') res.fit = [...geo.DOWELS].reverse().find((s) => s / 2 + h.gap + 1.5 <= room) || null;
  else res.fit = Object.keys(geo.NUTS).reverse().find((k) => (geo.NUTS[k].s / 2 + h.gap) * 2 / Math.sqrt(3) + 1.5 <= room) || null;
  return res;
}

function drawHardware() {
  for (const ch of [...hwGroup.children]) { hwGroup.remove(ch); ch.geometry?.dispose(); ch.material?.dispose(); }
  if (cutTab === 'hardware' && S.geometry) setSeeThrough(true);
  if (!S.geometry || !Hw.items.length) { viewer.requestRender(); return; }
  if (!geo.manifoldReady()) { geo.getManifold().then(() => drawHardware()); return; }
  const mat = (c, o) => new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: o, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
  for (const h of Hw.items) {
    const pv = geo.hardwarePreview(hwSpec(h));
    if (!pv) continue;
    const on = h.id === Hw.sel;
    const add = (soup, color, op, order) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(soup, 3));
      const m = new THREE.Mesh(g, mat(color, op));
      m.renderOrder = order; hwGroup.add(m);
      const e = new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), new THREE.LineBasicMaterial({ color, transparent: true, opacity: on ? 0.9 : 0.5, depthTest: false }));
      e.renderOrder = order + 1; hwGroup.add(e);
    };
    add(pv.cut, on ? 0xff4fd8 : 0xb04a9c, on ? 0.35 : 0.2, 20);
    if (pv.plug) add(pv.plug, 0x3ddc84, on ? 0.5 : 0.3, 22);
    const dot = new THREE.Mesh(new THREE.SphereGeometry(Math.max(bodyDims().length() * 0.004, 0.6), 12, 8), mat(on ? 0xffd166 : 0xffffff, 0.95));
    dot.position.copy(h.P); dot.renderOrder = 30; hwGroup.add(dot);
  }
  viewer.requestRender();
}

// the selected hole's settings open right under its row; the rows are rebuilt around them, so a box being typed in keeps focus
const hwPropsLi = document.createElement('li');
hwPropsLi.className = 'kprops';
hwPropsLi.appendChild($('hwProps'));
$('hwList').appendChild(hwPropsLi);
function renderHwList() {
  const ul = $('hwList');
  for (const c of [...ul.children]) if (c !== hwPropsLi) c.remove();
  hwPropsLi.hidden = !hwSel();
  if (!Hw.items.length) {
    const li = document.createElement('li'); li.className = 'empty';
    li.textContent = 'No holes yet. Press a button above, then click the model.';
    ul.insertBefore(li, hwPropsLi);
  }
  const selIdx = Hw.items.findIndex((h) => h.id === Hw.sel);
  Hw.items.forEach((h, i) => {
    const li = document.createElement('li');
    const on = h.id === Hw.sel;
    li.className = 'krow' + (on ? ' sel' : '');
    li.innerHTML = `<span class="car">${on ? '▾' : '▸'}</span><span class="nm">${h.type === 'dowel' ? 'Dowel' : 'Nut'} ${i + 1} <small>${hwTxt(h)}</small></span><span class="sz">${h.type === 'dowel' ? (h.through ? 'through' : f1(h.depth) + ' deep') : (h.insert === 'side' ? 'side slot' : 'straight')}</span>${h.warn ? `<span class="warn" title="${h.warn}">⚠</span>` : ''}`;
    const x = document.createElement('button');
    x.className = 'x'; x.textContent = '×'; x.title = 'Delete this hole';
    x.addEventListener('click', (e) => { e.stopPropagation(); hwDelete(h); });
    li.appendChild(x);
    li.addEventListener('click', () => { Hw.sel = on ? null : h.id; hwChanged(); });
    if (i <= selIdx) ul.insertBefore(li, hwPropsLi); else ul.appendChild(li);
  });
}

function syncHwUI() {
  const h = hwSel();
  const set = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = v; };
  if (h) {
    h.warn = '';
    const ck = S.mesh ? hwCheck(h) : null;
    $('hwDowelRows').hidden = h.type !== 'dowel';
    $('hwNutRows').hidden = h.type !== 'nut';
    if (h.type === 'dowel') {
      set('hwD', h.d); set('hwDGap', h.gap); set('hwDepth', h.depth);
      $('hwDSel').value = geo.DOWELS.includes(h.d) ? String(h.d) : 'other';
      $('hwThrough').checked = h.through;
      $('hwDepth').disabled = h.through;
    } else {
      $('hwNut').value = h.nut; set('hwNGap', h.gap); set('hwNDepth', h.nutDepth); set('hwPast', h.past);
      $('hwInsert').value = h.insert; $('hwBolt').value = h.bolt; $('hwPlug').checked = h.plug;
      $('hwSideRows').hidden = h.insert !== 'side';
      $('hwPastLbl').hidden = h.bolt !== 'in';
      const opts = sideOptions(h);
      if (!opts.some((o) => o.key === h.sideKey)) h.sideKey = bestSide(h);
      $('hwSide').innerHTML = opts.map((o) => `<option value="${o.key}">${HW_SIDE[o.key] || o.key}</option>`).join('');
      $('hwSide').value = h.sideKey;
    }
    $('hwDir').value = h.dirMode;
    set('hwPx', f1(h.P.x)); set('hwPy', f1(h.P.y)); set('hwPz', f1(h.P.z));
    $('hwSize').textContent = hwHoleTxt(h);
    const w = $('hwWall');
    if (!ck || ck.outside) { w.textContent = 'not inside the model: move it'; h.warn = 'This hole isn’t inside the model.'; }
    else {
      const thin = ck.wall < 1.2;
      w.textContent = `${f1(Math.max(ck.wall, 0))} mm${ck.wall <= 0 ? ' · breaks through the side' : thin ? ' · too thin' : ''}`;
      if (ck.wall <= 0) h.warn = 'The hole breaks out through the side of the model here.';
      else if (thin) h.warn = 'The wall around this hole is very thin.';
      if (ck.outFar) h.warn = (h.warn ? h.warn + ' ' : '') + 'The hole comes out the far side: make it shorter, or tick “all the way through”.';
      if (ck.outFar) w.textContent += ' · comes out the far side';
    }
    w.style.color = h.warn ? 'var(--warn)' : '';
    const cur = h.type === 'dowel' ? h.d : h.nut;
    const better = ck && !ck.outside && ck.fit != null && ck.fit !== cur;
    $('hwFitRow').hidden = !better;
    if (better) {
      $('hwFit').textContent = h.type === 'dowel' ? `Biggest rod that fits here: ${ck.fit} mm (use it)` : `Biggest nut that fits here: ${ck.fit} (use it)`;
      $('hwFit').dataset.fit = ck.fit;
    }
    $('hwCentre').disabled = !ck || ck.outside;
  }
  $('hwProps').hidden = !h;
  $('hwAddDowel').classList.toggle('active', Hw.picking === 'dowel');
  $('hwAddNut').classList.toggle('active', Hw.picking === 'nut');
  $('hwMove').classList.toggle('active', Hw.picking === 'move');
  $('hwCut').disabled = !S.geometry || !Hw.items.length;
  $('hwCut').textContent = Hw.items.length > 1 ? `Cut the ${Hw.items.length} holes` : 'Cut the hole';
  renderHwList();
}
const hwChanged = () => { syncHwUI(); drawHardware(); };

function hwReset() { Hw.items = []; Hw.sel = null; if (Hw.picking) setHwPick(null); hwChanged(); }
function hwTransform(M) {
  for (const h of Hw.items) { h.P.applyMatrix4(M); h.n.transformDirection(M); }
  hwChanged();
}
function hwDelete(h) { Hw.items = Hw.items.filter((x) => x !== h); if (Hw.sel === h.id) Hw.sel = null; hwChanged(); }

function setHwPick(which) {
  Hw.picking = which;
  const banner = $('placeBanner');
  if (which) {
    if (banner.dataset.oldH === undefined) banner.dataset.oldH = banner.textContent;
    banner.textContent = which === 'dowel' ? 'Click the model where the rod goes in · Esc to cancel' : which === 'nut' ? 'Click the model where the bolt goes in · Esc to cancel' : 'Click the model to move the hole there · Esc to cancel';
  } else if (banner.dataset.oldH !== undefined) { banner.textContent = banner.dataset.oldH; delete banner.dataset.oldH; }
  banner.hidden = !which;
  viewer.el.main.style.cursor = which ? 'crosshair' : '';
  syncHwUI();
}
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && Hw.picking) setHwPick(null); });

/** The world axis closest to going straight into the surface. */
function nearestAxis(n) {
  let best = '+z', bd = -2;
  for (const [k, a] of Object.entries(HW_DIRS)) { const d = n.x * a[0] + n.y * a[1] + n.z * a[2]; if (d > bd) { bd = d; best = k; } }
  return best;
}

function pickHwAt(e) {
  const rc = viewer.pickRay(e.clientX, e.clientY);
  rc.firstHitOnly = true;
  const hit = rc.intersectObject(S.mesh, false)[0];
  if (!hit) { toast('Click on the model itself.', false, 2500); return; }
  const n = hit.face.normal.clone().negate().normalize(); // into the model
  const partAttr = S.geometry.attributes.part;
  const part = partAttr ? partAttr.array[hit.face.a] : 0;
  const which = Hw.picking;
  if (which === 'move') {
    const h = hwSel();
    if (h) { h.P = hit.point.clone(); h.n = n; h.part = part; if (h.dirMode !== 'normal') h.dirMode = nearestAxis(n); h.sideKey = null; }
    setHwPick(null); hwChanged();
    return;
  }
  const h = { id: ++Hw.seq, type: which, P: hit.point.clone(), n, part, dirMode: nearestAxis(n), sideKey: null, ...structuredClone(Hw[which]) };
  Hw.items.push(h);
  Hw.sel = h.id;
  setHwPick(null);
  if (h.type === 'nut') h.sideKey = bestSide(h);
  hwChanged();
  const ck = hwCheck(h);
  if (ck.outside) toast('That spot doesn’t lead into the model in this direction. Pick another direction, or click somewhere else.', true, 6000);
  else if (ck.wall < 1.2 && ck.fit != null) toast(`Only ${f1(Math.max(ck.wall, 0))} mm of wall is left around it here. ${h.type === 'dowel' ? `A ${ck.fit} mm rod would fit.` : `An ${ck.fit} nut would fit.`} Press “Centre it” to move it into the middle, or use the smaller size.`, true, 8000);
}

/** Move the hole sideways to the middle of that bit of the model (where it is a few mm in). */
function hwCentre(h) {
  const d = hwDir(h);
  const depth = h.type === 'dowel' ? Math.min(h.through ? 10 : h.depth / 2, 10) : h.nutDepth + hwNut(h).m / 2;
  let c = h.P.clone().addScaledVector(d, Math.max(depth, 1));
  for (let it = 0; it < 8; it++) {
    const r = roomAround(c, d, 24);
    if (!r || !r.pts.length) break;
    const m = r.pts.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(r.pts.length);
    const shift = m.sub(c);
    shift.addScaledVector(d, -shift.dot(d));
    c.add(shift);
    if (shift.length() < 0.05) break;
  }
  const back = castFrom(c, d.clone().negate());
  if (!back || !back.inside) { toast('Couldn’t find the middle here.', true, 3000); return; }
  h.P = back.point.clone();
  hwChanged();
}

$('hwAddDowel').addEventListener('click', () => { if (S.geometry) setHwPick(Hw.picking === 'dowel' ? null : 'dowel'); });
$('hwAddNut').addEventListener('click', () => { if (S.geometry) setHwPick(Hw.picking === 'nut' ? null : 'nut'); });
$('hwMove').addEventListener('click', () => { if (hwSel()) setHwPick(Hw.picking === 'move' ? null : 'move'); });
$('hwCentre').addEventListener('click', () => { const h = hwSel(); if (h) hwCentre(h); });
$('hwDel').addEventListener('click', () => { const h = hwSel(); if (h) hwDelete(h); });
$('hwDSel').innerHTML = geo.DOWELS.map((s) => `<option value="${s}">${s} mm</option>`).join('') + '<option value="other">Other size</option>';
$('hwNut').innerHTML = Object.entries(geo.NUTS).map(([k, n]) => `<option value="${k}">${k} (${n.s} mm across the flats)</option>`).join('');
/** Change the selected hole, and keep the setting for the next one of its kind. */
function hwSet(props) {
  const h = hwSel();
  if (!h) return;
  Object.assign(h, props);
  for (const k of Object.keys(props)) if (k in Hw[h.type]) Hw[h.type][k] = props[k];
  hwChanged();
}
const hwNum = (id, prop, lo, hi) => $(id).addEventListener('input', (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v)) hwSet({ [prop]: Math.min(Math.max(v, lo), hi) });
});
hwNum('hwD', 'd', 1, 60); hwNum('hwDGap', 'gap', 0, 5); hwNum('hwDepth', 'depth', 1, 2000);
hwNum('hwNGap', 'gap', 0, 2); hwNum('hwNDepth', 'nutDepth', 0, 500); hwNum('hwPast', 'past', 0, 500);
$('hwDSel').addEventListener('change', (e) => { if (e.target.value !== 'other') hwSet({ d: parseFloat(e.target.value) }); else $('hwD').focus(); });
$('hwThrough').addEventListener('change', (e) => hwSet({ through: e.target.checked }));
$('hwNut').addEventListener('change', (e) => hwSet({ nut: e.target.value }));
$('hwInsert').addEventListener('change', (e) => hwSet({ insert: e.target.value }));
$('hwBolt').addEventListener('change', (e) => hwSet({ bolt: e.target.value }));
$('hwPlug').addEventListener('change', (e) => hwSet({ plug: e.target.checked }));
$('hwSide').addEventListener('change', (e) => { const h = hwSel(); if (h) { h.sideKey = e.target.value; hwChanged(); } });
$('hwDir').addEventListener('change', (e) => { const h = hwSel(); if (h) { h.dirMode = e.target.value; h.sideKey = null; hwChanged(); } });
for (const ax of ['x', 'y', 'z']) {
  $('hwP' + ax).addEventListener('input', (e) => {
    const v = parseFloat(e.target.value), h = hwSel();
    if (h && Number.isFinite(v)) { h.P[ax] = v; hwChanged(); }
  });
}
$('hwFit').addEventListener('click', (e) => {
  const h = hwSel(), f = e.currentTarget.dataset.fit;
  if (h) hwSet(h.type === 'dowel' ? { d: parseFloat(f) } : { nut: f });
});
$('hwUndo').addEventListener('click', () => undo());

async function cutHardwareHoles() {
  if (!S.geometry || !Hw.items.length) return;
  if (bodyDims().length() < 15) { toast('This model is only a few millimetres across. Set its real size first (Size boxes at the top): the rods and nuts are real millimetres.', true, 8000); return; }
  const bad = Hw.items.filter((h) => { const ck = hwCheck(h); return ck.outside || ck.wall <= 0; });
  if (bad.length) {
    const go = await askUser(`${bad.length === 1 ? 'One hole breaks' : bad.length + ' holes break'} out through the side of the model, or ${bad.length === 1 ? 'isn’t' : 'aren’t'} inside it (marked ⚠). Cut anyway?`, 'Cut anyway', 'Cancel');
    if (!go) return;
  }
  const parts = geo.partSoups(S.geometry);
  let names = visNames();
  busy('Cutting the holes…');
  await paint();
  try {
    const snap = snapshot();
    const specs = Hw.items.map(hwSpec);
    const res = await geo.cutHardware(parts, specs, async (m) => { busy(m); await paint(); });
    if (!S.partNames && parts.length === 1) names = [(S.name || 'model').replace(/\.[^.]+$/, '')];
    const taken = new Set([...names, ...S.hidden.map((h) => h.name)]);
    const plugNames = res.plugs.map(() => { let i = 1; while (taken.has('slot_piece_' + String(i).padStart(2, '0'))) i++; const nm = 'slot_piece_' + String(i).padStart(2, '0'); taken.add(nm); return nm; });
    pushUndo(snap);
    busy('Building the model…');
    await paint();
    rebuildFromParts([...res.parts, ...res.plugs.map((p) => p.soup)], [...names, ...plugNames]);
    const nD = specs.filter((s) => s.type === 'dowel').length, nN = specs.length - nD;
    const what = [nD ? `${nD} dowel hole${nD === 1 ? '' : 's'}` : '', nN ? `${nN} nut pocket${nN === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
    Hw.items = []; Hw.sel = null;
    hwChanged();
    toast(`Cut ${what}.${plugNames.length ? ` The slot piece${plugNames.length === 1 ? ' is' : 's are'} now ${plugNames.length === 1 ? 'a part' : 'parts'} of ${plugNames.length === 1 ? 'its' : 'their'} own (${plugNames.join(', ')}): slide the nut in, then the piece, and glue it.` : ''}${res.notes.length ? '\n⚠ ' + res.notes.join('\n⚠ ') : ''}`, res.notes.length > 0, 12000);
  } catch (e) {
    console.error(e);
    toast('Cutting the holes failed: ' + (e.message || e), true, 10000);
  } finally { busy(false); }
}
$('hwCut').addEventListener('click', cutHardwareHoles);

const wrap = $('mainWrap');
let down = null, drag = null, mdrag = null;
wrap.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('#mainTools') || Pk.on) return; // while picking pieces the click only ticks objects (see pkPointer…)
  down = { x: e.clientX, y: e.clientY, moved: false };
  if (measure.on) {
    const i = measure.markerAt(e);
    if (i >= 0) { mdrag = { i }; viewer.controls.enabled = false; try { wrap.setPointerCapture(e.pointerId); } catch {} }
    return;
  }
  if (keysActive()) { keyPointerDown(e); return; }
  if (placing || !S.mesh) return;
  const hits = viewer.pickRay(e.clientX, e.clientY).intersectObjects(logos.meshes(), false);
  if (hits.length) {
    const it = hits[0].object.userData.logo;
    if (it !== sel()) selectLogo(it);
    drag = { it };
    viewer.controls.enabled = false;
    try { wrap.setPointerCapture(e.pointerId); } catch {}
  }
}, true);
wrap.addEventListener('pointermove', (e) => {
  if (!down) return;
  if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) down.moved = true;
  if (mdrag) { if (down.moved) { const p = measure.pick(e, $('mMid').checked); if (p) measure.move(mdrag.i, p); } return; }
  if (keyDrag) { if (down.moved) keyPointerMove(e); return; }
  if (!drag || !down.moved) return;
  drag.last = { x: e.clientX, y: e.clientY };
  if (drag.raf) return; // at most one re-projection per frame
  drag.raf = requestAnimationFrame(() => {
    if (!drag) return;
    drag.raf = 0;
    const rc = viewer.pickRay(drag.last.x, drag.last.y);
    rc.firstHitOnly = true;
    const hit = rc.intersectObject(S.mesh, false)[0];
    if (hit) { logos.setFrame(drag.it, hit.point, hit.face.normal); logos.rebuild(drag.it, true); viewer.requestRender(); }
  });
});
window.addEventListener('pointerup', (e) => {
  if (!down) return;
  const wasClick = !down.moved;
  if (mdrag) { viewer.controls.enabled = true; mdrag = null; down = null; return; }
  if (Wp.picking) { if (wasClick && wrap.contains(e.target)) pickWeaponAt(e); down = null; return; }
  if (Hw.picking) { if (wasClick && wrap.contains(e.target)) pickHwAt(e); down = null; return; }
  if (measure.on) {
    if (wasClick && wrap.contains(e.target)) {
      const p = measure.pick(e, $('mMid').checked);
      if (p) measure.add(p); else toast('Click on the model itself.', false, 1800);
    }
    down = null; return;
  }
  if (keyDrag || keysActive()) { keyPointerUp(e, wasClick); down = null; return; }
  if (drag) {
    viewer.controls.enabled = true;
    const it = drag.it; drag = null;
    if (!wasClick) commitLogo(it);
  } else if (wasClick && placing && S.mesh && sel() && wrap.contains(e.target)) {
    const rc = viewer.pickRay(e.clientX, e.clientY);
    rc.firstHitOnly = true;
    const hit = rc.intersectObject(S.mesh, false)[0];
    if (hit) { logos.setFrame(sel(), hit.point, hit.face.normal); commitLogo(sel()); setPlacing(false); }
  }
  down = null;
});

// ------------------------------------------------------------------ preview / export
function invalidatePreview() {
  if (S.previewing) { $('optPreview').checked = false; setPreview(false); }
}

async function setPreview(on) {
  if (!on) {
    S.previewing = false;
    if (S.previewMesh) { viewer.world.remove(S.previewMesh); S.previewMesh.geometry.dispose(); S.previewMesh = null; }
    if (S.mesh) S.mesh.visible = true;
    logos.setVisible(true);
    viewer.requestRender();
    return;
  }
  if (!S.geometry) { $('optPreview').checked = false; return; }
  if (S.cut || S.hidden.length) { $('optPreview').checked = false; toast('The model is already cut: what you see is what gets exported.'); return; }
  if (cropActive()) { $('optPreview').checked = false; toast('You have a crop that isn’t applied yet. Click “Apply crop” (or Reset) first.', true); return; }
  busy('Building final result…');
  await paint();
  try {
    const { soup, warnings } = await geo.buildFinal(S.geometry, S.analysis.watertight, logos, busy);
    const g = geo.previewGeometry(soup);
    S.previewMesh = new THREE.Mesh(g, modelMat);
    viewer.world.add(S.previewMesh);
    S.mesh.visible = false;
    logos.setVisible(false);
    S.previewing = true;
    if (warnings.length) toast(warnings.join('\n'), true, 9000);
  } catch (e) {
    console.error(e);
    $('optPreview').checked = false;
    toast('Could not build the preview: ' + e.message, true);
  } finally { busy(false); viewer.requestRender(); }
}
$('optPreview').addEventListener('change', (e) => setPreview(e.target.checked));

/** Write to the file the user picked; if the browser refuses (protected folder, permission), download it instead. */
async function writeOrDownload(handle, blob, name) {
  if (handle) {
    try { const w = await handle.createWritable(); await w.write(blob); await w.close(); return { saved: handle.name, fellBack: false }; }
    catch (err) { console.warn('Could not write to the chosen file, downloading instead:', err); }
  }
  saveBlob(blob, name);
  return { saved: name, fellBack: !!handle };
}

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/** A model that was cut with keys: each part becomes its own STL, still positioned as it was, all packed in one ZIP. */
async function exportParts() {
  const base = cleanBase(S.name);
  const suggested = `${base}_parts.zip`;
  let handle = null;
  if (window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: suggested, types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }] }); }
    catch (e) { if (e.name === 'AbortError') return; handle = null; }
  }
  busy('Building STL files…');
  await paint();
  try {
    const soups = geo.partSoups(S.geometry);
    const names = visNames();
    for (const h of S.hidden) { soups.push(h.soup); names.push(h.name); } // hidden parts are still part of the model
    const files = [], lines = [];
    for (let i = 0; i < soups.length; i++) {
      const file = S.group ? `${names[i]}.stl` : `${base}_${names[i]}.stl`;
      files.push({ name: file, data: new Uint8Array(await geo.writeBinaryStl(soups[i], 'Easy3D Key export').arrayBuffer()) });
      const sz = geo.soupBox(soups[i]).getSize(new THREE.Vector3());
      const chk = geo.analyze(geo.previewGeometry(soups[i]));
      lines.push(`${file}: ${f1(sz.x)} × ${f1(sz.y)} × ${f1(sz.z)} mm · ${chk.watertight ? 'watertight ✓' : (chk.open + chk.nonManifold) + ' problem edges'}`);
    }
    busy('Zipping…');
    const zip = makeZip(files);
    const r = await writeOrDownload(handle, zip, suggested);
    toast(`Exported ${r.saved} with ${soups.length} STL files${r.fellBack ? '\n(The browser wouldn’t let me save to the folder you picked, so it went to your Downloads folder instead.)' : ''}\n${lines.join('\n')}`, false, 12000);
  } catch (e) {
    console.error(e);
    toast('Export failed: ' + (e.message || e), true, 9000);
  } finally { busy(false); }
}

async function exportStl() {
  if (!S.geometry) return;
  if (Pk.on) { toast('You are picking pieces. Press “Use these pieces” (left) first, or Cancel to export the whole model.', true, 6000); return; }
  if (cropActive()) { toast('You have a crop that isn’t applied yet. Click “Apply crop” (or Reset) before exporting.', true); return; }
  if (S.cut || S.hidden.length) { await exportParts(); return; }
  const suggested = cleanBase(S.name) + '.stl';
  let handle = null;
  if (window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: suggested, types: [{ description: 'STL model', accept: { 'model/stl': ['.stl'] } }] }); }
    catch (e) { if (e.name === 'AbortError') return; handle = null; }
  }
  busy('Building STL…');
  await paint();
  try {
    const { soup, warnings, usedBoolean } = await geo.buildFinal(S.geometry, S.analysis.watertight, logos, busy);
    busy('Writing file…');
    const blob = geo.writeBinaryStl(soup, 'Easy3D Key export');
    const saved = await writeOrDownload(handle, blob, suggested);
    const box = geo.soupBox(soup).getSize(new THREE.Vector3());
    const chk = geo.analyze(geo.previewGeometry(soup));
    toast(`Exported ${saved.saved}${saved.fellBack ? ' (the browser wouldn’t let me save to the folder you picked, so it went to your Downloads folder)' : ''}\n${f1(box.x)} × ${f1(box.y)} × ${f1(box.z)} mm · ${(soup.length / 9).toLocaleString()} triangles · ${chk.watertight ? 'watertight ✓' : (chk.open + chk.nonManifold) + ' problem edges'}${usedBoolean ? '' : ''}${warnings.length ? '\n⚠ ' + warnings.join('\n⚠ ') : ''}`, warnings.length > 0, 9000);
  } catch (e) {
    console.error(e);
    toast('Export failed: ' + (e.message || e), true, 9000);
  } finally { busy(false); }
}
$('btnExport').addEventListener('click', exportStl);

// ------------------------------------------------------------------ file open / drag & drop
$('btnOpen').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => { if (e.target.files[0]) handleFiles(e.target.files); e.target.value = ''; });

async function handleFiles(files) {
  const list = [...files];
  const models = list.filter((f) => ACCEPTED.includes(extOf(f.name)));
  const model = models[0];
  const sidecars = list.filter((f) => !models.includes(f)); // a .gltf's .bin (and textures) come along with it
  const hasGltf = models.some((f) => extOf(f.name) === 'gltf');
  if (models.length > 1) await loadGroup(models, sidecars);
  else if (model) await loadFile(model, sidecars);
  if (!hasGltf) for (const f of list) if (IMAGE_EXT.includes(extOf(f.name))) await addLogoFile(f); // beside a .gltf, pictures are its textures, not logos
  if (!model && list.length && list.every((f) => extOf(f.name) === 'bin')) { toast('A .bin file is the shape data of a .gltf. Open the .gltf and the .bin together: select both at once (hold Cmd or Ctrl), or drop both on the page.', true, 9000); return; }
  if (!model && !list.some((f) => IMAGE_EXT.includes(extOf(f.name)))) toast(`Can’t open “${list[0].name}”. Supported: STL, 3MF, AMF, PLY, STEP, IGES, DXF, FBX, OBJ, BLEND, USD/USDC/USDZ, glTF/GLB, WRL, DAE, ABC.`, true);
}

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('dropOverlay').hidden = false; });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dropOverlay').hidden = true; });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; $('dropOverlay').hidden = true;
  handleFiles(e.dataTransfer.files);
});

// ------------------------------------------------------------------ the three small views (top right corner)
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
function setRightMini(mini, save = true) {
  $('right').classList.toggle('mini', mini);
  $('rightToggle').textContent = mini ? '⤢' : '⤡';
  if (save) store.set('easy3dkey.rightMini', mini ? '1' : '0');
  viewer.requestRender();
  requestAnimationFrame(() => viewer.requestRender());
}
$('rightToggle').addEventListener('click', () => setRightMini(!$('right').classList.contains('mini')));
setRightMini(store.get('easy3dkey.rightMini') !== '0', false);
window.addEventListener('resize', () => viewer.requestRender());

// ------------------------------------------------------------------ boot
updateBounds();
renderLogoProps();
window.app = { S, logos, measure, viewer, geo, loadFile, handleFiles, exportStl, setPreview, transformAll, THREE, K, planes: () => planes, Wp, shaftFit, takeWeaponOut };
