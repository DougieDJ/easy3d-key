import * as THREE from 'three';
import { createViewer } from './viewer.js';
import { loadAny, ACCEPTED } from './loaders.js';
import { Logos, FONTS } from './logos.js';
import * as geo from './geo.js';
import * as heavy from './heavy.js';
import { makeZip } from './zip.js';
import { createMeasure } from './measure.js';
import * as thin from './thin.js';
import * as joint from './joint.js';
import * as lego from './lego.js';
import * as hollow from './hollow.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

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

// Hollow: which pieces are ticked, and what was hollowed so far: part name -> { wall (mm), spaces (triangle counts of its hollow spaces) }
const Ho = { wall: 1, sel: new Set(), made: new Map(), group: new THREE.Group(), working: false, note: '' };
viewer.world.add(Ho.group);
Ho.group.visible = false;
// Clothes: which parts are ticked as clothes, and how their shells are made
const Cl = { wall: 1.2, gap: 0.2, pegs: 4, pegWidth: 2.8, pegLength: 0.5, pegEdge: 'round', pegGap: 0.16, split: 'fr', move: 0, tilt: 0, turn: 0, fill: false, sel: new Set(), group: new THREE.Group(), working: false, note: '' };
viewer.world.add(Cl.group);
Cl.group.visible = false;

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
  renderBed();
}
function updateSideDim(s = totalBox().getSize(new THREE.Vector3())) {
  const side = $('sideSel').value;
  $('dimSide').textContent = (side === 'left' || side === 'right') ? `Y ${f1(s.y)} × Z ${f1(s.z)}` : `X ${f1(s.x)} × Z ${f1(s.z)}`;
}

function updateInfo(full = false) {
  if (!S.geometry) return;
  const known = S.geometry.userData.check; // already checked by the computer that runs the app (network mode)
  if (full || !S.analysis) S.analysis = known ? { ...known, volume: geo.volumeOf(S.geometry) } : geo.analyze(S.geometry);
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
  const grow = Math.min(...new THREE.Vector3().setFromMatrixScale(total).toArray());
  if (Math.abs(grow - 1) > 1e-6) for (const [n, m] of Ho.made) Ho.made.set(n, { ...m, wall: m.wall * grow }); // hollow walls scale along
  if (!total.equals(new THREE.Matrix4())) weaponTransform(total); // the marked grip line follows the model
  if (!total.equals(new THREE.Matrix4())) jtTransform(total); // and the ball joints
  g.computeBoundingBox();
  g.computeBoundingSphere();
  geo.rebuildBvh(g);
  if (!total.equals(new THREE.Matrix4())) { // and so do the dowel / nut / Lego holes (after the BVH: they measure the model again)
    if (Lg.done?.geometry === g) Lg.done = { ...Lg.done, M: total.clone().multiply(Lg.done.M) };
    hwTransform(total);
  }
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
    await setModel(file.name, r);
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
    const g = await heavy.weldParts(soups);
    S.objects = null; S.picked = false;
    S.name = 'group'; S.units = 'mm'; $('units').value = 'mm';
    installGeometry(g);
    S.partNames = names; S.group = true; S.hidden = []; partSel = 0;
    weaponReset(); hwReset(); jtReset();
    transformAll(new THREE.Matrix4(), true);
    updateInfo(true);
    $('fileName').textContent = `${files.length} files: ${names.join(', ')}`;
    $('fileName').classList.remove('muted');
    $('btnExport').disabled = false;
    renderLogoList(); renderLogoProps();
    viewer.frame([-1, -1.2, 0.9]);
    const open = (await heavy.checkParts(geo.partSoups(S.geometry))).map((an, i) => ({ i, an })).filter((x) => !x.an.watertight);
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
  hoRender(); clRender();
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
  renderBed();
}

// ---- Print bed: a faint cage the size of the printer's build volume, and whether each part fits on it
const BED_KEY = 'easy3dkey.bed';
const B = (() => {
  const d = { x: 220, y: 220, z: 250, show: false, follow: 'model', cx: 0, cy: 0, z0: 0 };
  try { return { ...d, ...JSON.parse(localStorage.getItem(BED_KEY) || '{}') }; } catch { return d; }
})();
function saveBed() { try { localStorage.setItem(BED_KEY, JSON.stringify(B)); } catch { /* private mode: just don't remember */ } }
const EPS = 0.05;
/** How a box of size s fits the bed: 'yes' as it stands, 'turn' turned 90° on the bed, 'side' only lying another way, or 'no'. */
function bedFit(s) {
  const le = (a, b, c) => a <= B.x + EPS && b <= B.y + EPS && c <= B.z + EPS;
  if (le(s.x, s.y, s.z)) return { how: 'yes' };
  if (le(s.y, s.x, s.z)) return { how: 'turn' };
  const perms = [[s.x, s.z, s.y], [s.z, s.y, s.x], [s.y, s.z, s.x], [s.z, s.x, s.y]];
  if (perms.some((p) => le(...p))) return { how: 'side' };
  const need = (a, b, c) => Math.ceil((a - EPS) / B.x) * Math.ceil((b - EPS) / B.y) * Math.ceil((c - EPS) / B.z);
  const upright = Math.min(need(s.x, s.y, s.z), need(s.y, s.x, s.z));
  const over = [];
  if (Math.min(s.x, s.y) > Math.min(B.x, B.y) + EPS || Math.max(s.x, s.y) > Math.max(B.x, B.y) + EPS) over.push('too wide');
  if (s.z > B.z + EPS) over.push(`${f1(s.z - B.z)} mm too tall`);
  return { how: 'no', upright, over };
}
const fitsUpright = (s) => { const h = bedFit(s).how; return h === 'yes' || h === 'turn'; };

/** Greedy guess at how few prints the parts could have been: join touching parts while the joined box still fits upright. */
function joinGroups(boxes) {
  if (boxes.length < 2 || boxes.length > 150) return null;
  const pad = 0.6;
  let cl = boxes.map((b, i) => ({ ids: [i], box: b.clone() }));
  const touch = (a, b) => a.ids.some((i) => b.ids.some((j) => boxes[i].clone().expandByScalar(pad).intersectsBox(boxes[j])));
  for (;;) {
    // join the pair that wastes least space (their own boxes fill the joined box best), the bigger one on a tie,
    // so a stack of short pieces grows into tall prints instead of many medium ones
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < cl.length; i++) for (let j = i + 1; j < cl.length; j++) {
      const u = cl[i].box.clone().union(cl[j].box), s = u.getSize(new THREE.Vector3());
      if (!fitsUpright(s)) continue;
      const v = Math.max(s.x * s.y * s.z, 1e-9);
      const own = [...cl[i].ids, ...cl[j].ids].reduce((a, k) => { const t = boxes[k].getSize(new THREE.Vector3()); return a + t.x * t.y * t.z; }, 0);
      const score = Math.round(Math.min(own / v, 1) * 20) * 1e12 + v;
      if (score > bestScore && touch(cl[i], cl[j])) { bestScore = score; best = [i, j, u]; }
    }
    if (!best) break;
    const [i, j, u] = best;
    cl[i] = { ids: [...cl[i].ids, ...cl[j].ids], box: u };
    cl.splice(j, 1);
  }
  return cl;
}

const pct = (v, of) => Math.round((v / of) * 100);
/** Size, height bar and fit text for one part, for its row in the Parts list (empty while the cage is off). */
function fillBedFit(el, box) {
  el.innerHTML = '';
  if (!B.show || !box) return '';
  const s = box.getSize(new THREE.Vector3()), f = bedFit(s);
  const size = `${f1(s.x)} × ${f1(s.y)} × ${f1(s.z)} mm`;
  const tall = `${pct(s.z, B.z)}% of the bed height (${f1(s.z)} of ${f1(B.z)} mm)`;
  const wideBy = Math.max(Math.max(s.x, s.y) - Math.max(B.x, B.y), Math.min(s.x, s.y) - Math.min(B.x, B.y), 0);
  const tallBy = Math.max(s.z - B.z, 0);
  const info = {
    yes: `Fits standing up. Uses ${tall}.`,
    turn: `Fits standing up if you turn it 90° on the bed. Uses ${tall}.`,
    side: `Too ${tallBy > EPS ? `tall by ${f1(tallBy)} mm` : `wide by ${f1(wideBy)} mm`} standing up, but fits lying on its side.`,
    no: `Doesn’t fit: ${[wideBy > EPS ? `too wide by ${f1(wideBy)} mm` : '', tallBy > EPS ? `too tall by ${f1(tallBy)} mm` : ''].filter(Boolean).join(', ')}. Needs at least ${f.upright} pieces standing up.`,
  }[f.how];
  const mark = document.createElement('span');
  mark.className = 'fit ' + (f.how === 'no' ? 'bad' : f.how === 'side' ? 'warn' : 'ok');
  mark.textContent = f.how === 'no' ? '✗' : '✓';
  const tip = `${size}\n${info}`;
  const ib = document.createElement('span'); ib.className = 'info'; ib.textContent = 'i';
  mark.title = ib.title = tip;
  el.append(mark, ib);
  return mark.textContent;
}
let bedPopOpen = false;
function setBedPop(open) { bedPopOpen = open && B.show; $('bedPop').hidden = !bedPopOpen; $('bedMore').classList.toggle('open', bedPopOpen); if (bedPopOpen) renderBed(); }

function renderBed() {
  for (const [id, k] of [['bedX', 'x'], ['bedY', 'y'], ['bedZ', 'z']]) if (document.activeElement !== $(id)) $(id).value = B[k];
  $('bedShow').checked = B.show;
  $('bedBar').classList.toggle('on', B.show);
  $('bedShow').title = B.show ? 'Untick to hide the print bed cage' : '';
  $('bedFollow').value = B.follow;
  const sum = $('bedSummary'), join = $('bedJoin'), dot = $('bedFitDot');
  join.textContent = ''; dot.textContent = ''; dot.className = '';
  // the fit line in each row of the Parts list
  const rows = [...document.querySelectorAll('#partsPopList .bedfit[data-i]')];
  const boxes = S.geometry ? partBoxes() : [];
  let selFit = '';
  for (const el of rows) { const t = fillBedFit(el, boxes[+el.dataset.i]); if (+el.dataset.i === partSel) selFit = t; }
  if (S.geometry && boxes.length > 1) {
    const vis = visNames().length, nH = S.hidden.length;
    $('pdCount').textContent = (nH ? `${vis} shown · ${nH} hidden` : `${vis} parts`) + (B.show && selFit ? ` · ${selFit}` : '');
  }
  if (!B.show) { viewer.setBedCage(null); setBedPop(false); return; }
  if (!S.geometry) {
    sum.textContent = 'Load a model to see whether it fits.';
    viewer.setBedCage({ x: B.x, y: B.y, z: B.z, cx: B.cx, cy: B.cy, z0: B.z0 });
    return;
  }
  const names = visNames();
  const model = totalBox(), ms = model.getSize(new THREE.Vector3());
  const multi = boxes.length > 1;
  // where the cage goes
  const target = B.follow === 'part' && multi ? boxes[Math.min(partSel, boxes.length - 1)] : model;
  const ts = target.getSize(new THREE.Vector3()), tf = bedFit(ts);
  let cage = { x: B.x, y: B.y, z: B.z, cx: B.cx, cy: B.cy, z0: B.z0, bad: false };
  if (B.follow !== 'manual') {
    const c = target.getCenter(new THREE.Vector3());
    cage = { ...cage, cx: c.x, cy: c.y, z0: target.min.z, bad: !(tf.how === 'yes' || tf.how === 'turn') };
    if (tf.how === 'turn') { cage.x = B.y; cage.y = B.x; } // show it turned so the part sits inside
    B.cx = Math.round(c.x * 10) / 10; B.cy = Math.round(c.y * 10) / 10; B.z0 = Math.round(target.min.z * 10) / 10;
  }
  for (const [id, k] of [['bedCX', 'cx'], ['bedCY', 'cy'], ['bedZ0', 'z0']]) if (document.activeElement !== $(id)) $(id).value = f1(B[k]);
  viewer.setBedCage(cage);

  // the whole model (or the part the cage is on): a small mark in the bar, the full sentence in the pop-up
  const mf = bedFit(ms);
  const shown = B.follow === 'part' && multi ? tf : mf;
  dot.className = shown.how === 'no' ? 'bad' : shown.how === 'side' ? 'warn' : 'ok';
  dot.textContent = shown.how === 'no' ? '✗' : '✓';
  dot.title = (B.follow === 'part' && multi ? 'The selected part ' : 'The whole model ') +
    ({ yes: 'fits', turn: 'fits turned 90°', side: 'fits lying on its side', no: 'doesn’t fit' })[shown.how] + '. ⚙ for more.';
  if (!bedPopOpen) return;
  const say = {
    yes: `<b class="ok">fits in one print ✓</b> (uses ${pct(ms.z, B.z)}% of the height)`,
    turn: '<b class="ok">fits in one print ✓</b> turned 90° on the bed',
    side: '<b class="warn">fits in one print lying on its side</b>',
    no: `<b class="bad">doesn’t fit in one print</b> (${(mf.over || []).join(', ')}): at least <b>${mf.upright}</b> pieces standing up`,
  };
  sum.innerHTML = `Whole model, ${f1(ms.x)} × ${f1(ms.y)} × ${f1(ms.z)} mm: ${say[mf.how]}.` +
    (multi ? ' Each part’s size and fit is in the Parts list.' : '');
  if (!multi) return;
  const nBad = boxes.filter((b) => bedFit(b.getSize(new THREE.Vector3())).how === 'no').length;
  const lines = [];
  if (nBad) lines.push(`⚠ ${nBad} part${nBad === 1 ? '' : 's'} won’t fit standing up.`);
  const groups = joinGroups(boxes);
  if (groups && groups.length < boxes.length) {
    const joined = groups.filter((g) => g.ids.length > 1);
    lines.push(`These ${boxes.length} parts could have been about ${groups.length} print${groups.length === 1 ? '' : 's'} (touching parts joined while they still fit standing up; a rough guess from their boxes):`);
    for (const g of joined.slice(0, 6)) {
      const s = g.box.getSize(new THREE.Vector3());
      lines.push(`• ${g.ids.map((i) => names[i]).join(' + ')} → ${Math.round(s.x)}×${Math.round(s.y)}×${Math.round(s.z)} mm`);
    }
    if (joined.length > 6) lines.push(`…and ${joined.length - 6} more groups.`);
    lines.push('To print fewer pieces: undo the cut and cut again with fewer planes, with the cage showing.');
  }
  join.textContent = lines.join('\n');
}
for (const [id, k] of [['bedX', 'x'], ['bedY', 'y'], ['bedZ', 'z']]) {
  $(id).addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (v >= 10) { B[k] = v; saveBed(); }
    renderBed();
  });
}
for (const [id, k] of [['bedCX', 'cx'], ['bedCY', 'cy'], ['bedZ0', 'z0']]) {
  $(id).addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    if (Number.isFinite(v)) { B[k] = v; B.follow = 'manual'; saveBed(); }
    renderBed();
  });
}
$('bedShow').addEventListener('change', (e) => { B.show = e.target.checked; saveBed(); renderBed(); });
$('bedFollow').addEventListener('change', (e) => { B.follow = e.target.value; saveBed(); renderBed(); });
$('bedMore').addEventListener('click', () => setBedPop(!bedPopOpen));
document.addEventListener('mousedown', (e) => { if (bedPopOpen && !$('bedBar').contains(e.target)) setBedPop(false); });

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

const EYE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.2 3.1M6.6 6.6C3.8 8.3 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M2 2l20 20"/></svg>';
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
    const btn = document.createElement('button'); btn.className = 'eye' + (hidden ? ' off' : '');
    btn.innerHTML = hidden ? EYE_OFF : EYE;
    btn.setAttribute('aria-label', hidden ? 'Show part' : 'Hide part');
    btn.title = hidden ? 'Bring this part back into the view' : 'Hide this part: it stays in the model and the export, but is out of the way (not shown, not cut)';
    btn.disabled = !hidden && vis.length < 2;
    if (btn.disabled) btn.title = 'At least one part has to stay visible';
    btn.addEventListener('click', (e) => { e.stopPropagation(); hidden ? showPart(i) : hidePart(i); });
    const mid = document.createElement('span'); mid.className = 'pmid';
    const bf = document.createElement('span'); bf.className = 'bedfit';
    if (!hidden) bf.dataset.i = i;
    mid.append(inp, bf);
    li.append(im, mid, btn);
    if (!hidden) li.addEventListener('click', (e) => { if (e.target === inp || e.target === btn) return; selectPart(i); });
    ul.appendChild(li);
  };
  vis.forEach((nm, i) => row(nm, soups[i], false, i));
  S.hidden.forEach((h, i) => row(h.name, h.soup, true, i));
  $('partsShowAll').hidden = !nH;
  renderBed();
}
function renamePart(hidden, i, raw) {
  const name = raw.trim().replace(/[\\/:*?"<>|]+/g, '_');
  const taken = new Set([...visNames(), ...S.hidden.map((h) => h.name)]);
  const cur = hidden ? S.hidden[i].name : visNames()[i];
  taken.delete(cur);
  if (!name || taken.has(name)) { toast(!name ? 'A part needs a name.' : `There is already a part called “${name}”.`, true); renderParts(); return; }
  if (Ho.made.has(cur)) { Ho.made.set(name, Ho.made.get(cur)); if (name !== cur) Ho.made.delete(cur); }
  if (Ho.sel.delete(cur)) Ho.sel.add(name);
  if (hidden) S.hidden = S.hidden.map((h, k) => (k === i ? { ...h, name } : h));
  else { const names = visNames(); names[i] = name; S.partNames = names; }
  renderParts();
  renderBed();
}
async function rebuildFromParts(soups, names) {
  installGeometry(await partsMesh(soups));
  S.partNames = names;
  transformAll(new THREE.Matrix4(), false); // nothing moves
  updateInfo(true);
  viewer.requestRender();
}
/** Several soups (one part each), or one soup -> the shown mesh. In network mode that takes a moment, so say so (unless a message is already up). */
async function partsMesh(soups) {
  const weld = Array.isArray(soups) ? heavy.weldParts : heavy.weldModel;
  if (!heavy.REMOTE || !$('busy').hidden) return weld(soups);
  busy('Building the model…');
  try { return await weld(soups); } finally { busy(false); }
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

async function movePart(d) {
  if (!S.geometry || !(Math.abs(d.x) + Math.abs(d.y) + Math.abs(d.z) > 1e-9)) return;
  const snap = snapshot();
  const soups = geo.partSoups(S.geometry);
  soups[partSel] = geo.transformSoup(soups[partSel], new THREE.Matrix4().makeTranslation(d.x, d.y, d.z));
  const g = await partsMesh(soups);
  pushUndo(snap);
  installGeometry(g);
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

async function setModel(name, { soup, units, yUp, objects }) {
  invalidatePreview();
  if (Pk.on) pkClose();
  S.objects = null; S.picked = false; S.srcName = name;
  measure.clear(); measure.setOn(false);
  logos.clear();
  cropUndo.length = 0;
  S.partNames = null;
  S.hidden = [];
  S.group = false;
  weaponReset(); hwReset(); jtReset(); hoReset(); clReset();
  S.name = name;
  S.units = units;
  $('units').value = units;
  const k = UNIT_MM[units];
  if (k !== 1) for (let i = 0; i < soup.length; i++) soup[i] *= k;
  const g = await heavy.weldModel(soup);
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
async function pkShowWhole() {
  const g = await partsMesh(catSoups(S.objects.map((o) => o.soup)));
  invalidatePreview();
  measure.clear(); measure.setOn(false);
  logos.clear();
  cropUndo.length = 0; refreshUndo();
  S.partNames = null; S.hidden = []; S.group = false; S.name = S.srcName; partSel = 0;
  weaponReset(); hwReset(); jtReset();
  installGeometry(g);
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
  const g = await partsMesh(soups);
  const snap = snapshot();
  pushUndo(snap);
  pkClose();
  installGeometry(g);
  S.partNames = names; S.group = false; S.hidden = []; S.picked = true; partSel = 0;
  S.name = names.length === 1 ? names[0] : S.srcName;
  weaponReset(); hwReset(); jtReset();
  transformAll(new THREE.Matrix4(), true); // re-seat the chosen pieces on the bed together
  updateInfo(true);
  renderLogoList(); renderLogoProps();
  viewer.frame([-1, -1.2, 0.9]);
  toast(`Made ${names.length} piece${names.length === 1 ? '' : 's'}: ${names.join(', ')}.${kept ? ` The ${kept} left-over objects are in “${names[names.length - 1]}”.` : ''}${leftOut.length ? `\nLeft out of the export: ${leftOut.slice(0, 6).join(', ')}${leftOut.length > 6 ? ` … +${leftOut.length - 6} more` : ''}.` : ''}\nNothing was repaired or changed. Export gives one STL per piece in a ZIP. “Pick pieces again” (top bar) starts over, Undo goes back to the whole file.`, false, 14000);
}

$('btnPick').addEventListener('click', async () => {
  if (!S.objects) return;
  if (S.picked && !(await askUser('Start picking again from the file’s original objects? The pieces you have now (and anything done to them since: repair, cuts, logos…) are dropped.', 'Start again', 'Keep what I have'))) return;
  if (S.picked || S.cut || S.hidden.length) await pkShowWhole();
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
    scaleModel(new THREE.Matrix4().makeScale(...s));
  });
}
$('units').addEventListener('change', (e) => {
  if (!S.geometry) return;
  const f = UNIT_MM[e.target.value] / UNIT_MM[S.units];
  S.units = e.target.value;
  scaleModel(new THREE.Matrix4().makeScale(f, f, f));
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
  scaleModel(new THREE.Matrix4().makeScale(f, f, f)).then((said) => {
    viewer.frame();
    if (!said) toast(`Scaled by ×${f.toFixed(3)}. The measured pieces now add up to ${f1(measure.total())} mm.`, false, 5000);
  });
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
    hollow: new Map(Ho.made),
    lego: Lg.done && { ...Lg.done, live: Lg.done.geometry === S.geometry },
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
  $('jtUndo').disabled = cropUndo.length === 0;
  $('pUndo').disabled = cropUndo.length === 0;
  $('hoUndo').disabled = $('clUndo').disabled = cropUndo.length === 0;
}

$('btnCropApply').addEventListener('click', async () => {
  if (!S.geometry || !cropActive()) return;
  if (partLocked()) return;
  busy('Cropping…');
  await paint();
  try {
    const snap = snapshot();
    const { soup, loose } = await heavy.cropSoup(geo.soupFromGeometry(S.geometry), crop.min.clone(), crop.max.clone());
    const g = await heavy.weldModel(soup);
    pushUndo(snap);
    installGeometry(g);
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
  Ho.made = new Map(snap.hollow); Ho.note = '';
  Lg.done = snap.lego ? { ...snap.lego, geometry: snap.lego.live ? S.geometry : null } : null;
  if (snap.holes) Hw.items = snap.holes; // undoing a cut puts its holes back, to change and cut again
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
  if (snap.holes) hwChanged();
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
        const r = await heavy.repairGeometry(g);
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
            try { g = await heavy.rebuildSolid(g, (n) => busy(`Rebuilding ${nm} as a solid… (${Math.round(n / 1000)}k samples)`)); rebuilt.push(nm); }
            catch (err) { console.warn(err); stuck.push(nm); }
          } else stuck.push(nm);
        }
      }
      out.push(geo.soupFromGeometry(g));
    }
    const g = await heavy.weldParts(out);
    pushUndo(snap);
    installGeometry(g);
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
    const { geometry, report } = await heavy.repairGeometry(S.geometry);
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
        g = await heavy.rebuildSolid(g, (n) => busy(`Rebuilding the model as a solid… (${Math.round(n / 1000)}k samples)`));
        an = g.userData.check || geo.analyze(g);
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
let splitPlan = null; // { g, counts: loose pieces per visible part, pieces: their soups (left out when only the counts are known) }
function planSplit() {
  if (splitPlan && splitPlan.g === S.geometry) return splitPlan;
  const known = S.geometry.userData.pieces; // already counted by the computer that runs the app (network mode)
  const pieces = known ? null : geo.partSoups(S.geometry).map((sp) => geo.splitSolids(sp));
  splitPlan = { g: S.geometry, pieces, counts: known || pieces.map((l) => l.length) };
  return splitPlan;
}
function syncSplit() {
  const b = $('btnSplit');
  if (!S.geometry) { b.hidden = true; return; }
  let p;
  try { p = planSplit(); } catch (e) { console.warn('split count failed', e); b.hidden = true; return; }
  const extra = p.counts.reduce((n, c) => n + c - 1, 0);
  b.hidden = extra < 1;
  if (extra < 1) return;
  const now = p.counts.length, after = now + extra;
  b.textContent = now > 1 ? `Split parts (${now} → ${after})` : `Split into ${after} parts`;
  b.classList.add('accent');
}
$('btnSplit').addEventListener('click', async () => {
  if (!S.geometry) return;
  busy('Splitting into parts…');
  await paint();
  try {
    const p = planSplit();
    p.pieces ||= await heavy.splitAll(geo.partSoups(S.geometry));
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
    await rebuildFromParts(soups, outNames);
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
const K = { off: new Set(), axis: 'z', tp: 0, tq: 0, pos: 0, style: 'cone', edge: 'inside', size: 0, sides: 6, stub: 40, straight: 50, rodMode: 'pin', wall: 2, angle: 15, clear: 1, slide: 'x', slideSign: 1, per: 1, hide: false, hDepth: 0, hReach: 0, hSide: 'auto', hWall: 0.8, clipSize: 'auto', clipFor: 'fdm', clipGap: 0.2, clipGrip: 0, turn: null, manual: false, sel: null, frame: null, picking: false };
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
const keyZ = (k) => k.fit?.pos || 0; // a hidden cut's keys stand on the pocket's floor, not on the plane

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
const toWorld = (u, v, z = 0) => new THREE.Vector3(u, v, z); // plane-frame point (the key group carries the frame's transform)

const fillsPiece = (k) => k.style === 'plug' || k.style === 'flat' || (k.style === 'cone' && !k.size); // one per piece: it follows the whole outline
function keySizeFor(r, style = K.style) {
  if (style === 'clip') { const z = geo.CLIP_SIZES.standard; return { width: z.w, length: z.t, depth: z.l }; } // fitClip picks the real size
  if (style === 'rod') { const d = Math.round(Math.min(Math.max(r * 0.6, 3), 10) * 2) / 2; return { width: d, length: d, depth: Math.round(Math.min(Math.max(d * 1.5, 5), 15) * 2) / 2 }; }
  if (style === 'plug') { const d = Math.round(Math.min(Math.max(r * 1.2, 6), 25) * 2) / 2; return { width: d, length: d, depth: d }; }
  const width = Math.round(Math.min(Math.max(r * 0.9, 4), 30) * 2) / 2;
  const depth = style === 'cone' ? Math.round(Math.min(Math.max(r * 0.8, 4), 14) * 2) / 2 : Math.round(Math.min(Math.max(width * 0.4, 1.5), 10) * 2) / 2;
  return { width, length: Math.round(width * 1.25 * 2) / 2, depth };
}
/** The settings that belong to one key (it starts with the defaults, or a copy of the key it was added next to). */
const FIT = ['style', 'edge', 'size', 'sides', 'stub', 'straight', 'rodMode', 'wall', 'angle', 'slide', 'slideSign', 'hide', 'hDepth', 'hReach', 'hSide', 'hWall', 'clipSize', 'clipFor', 'clipGap', 'clipGrip', 'turn'];
const fitOf = (src) => Object.fromEntries(FIT.map((p) => [p, src[p]]));
function makeKey(u, v, r, side = 'lower', from = K) {
  return { id: ++keySeq, u, v, side, ...keySizeFor(from.style === 'cone' && from.size ? from.size / 2 : r, from.style), ...fitOf(from) };
}

/** The outline a cone key follows: the piece itself, or with its holes filled in when the key should reach the whole outside edge. */
const keyShape = (isl, k = K) => (k.style === 'cone' && k.edge === 'outer' ? geo.outerOnly(isl) : isl);
const coneWall = (k) => (k.edge === 'outer' ? K.clear / 2 + 0.1 : k.wall);

/** Keys for one piece of the cut, in its roomiest spot (null when it has no room). A flat cut has no key to fit, so any spot will do. */
function placeKeysIn(isl) {
  // two clips where there is plenty of room, so the parts can't turn on one
  const pair = K.style === 'clip' && (K.per === 2 || (K.per === 1 && (geo.placeInIsland(isl, 1)[0]?.r ?? 0) >= 12)) ? geo.placePair(isl) : [];
  const pts = pair.length ? pair : geo.placeInIsland(keyShape(isl), fillsPiece(K) ? 1 : K.per); // a cone with no size set fills its whole piece: one per piece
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
  for (const [i, isl] of sec.islands.entries()) {
    if (K.off.has(isl.part)) continue;
    const hid = canHide(K) ? K.plan?.get(i) : null;
    const ks = placeKeysIn(hid?.ok ? hid.isl : isl);
    ks?.forEach((k) => { k.home = i; });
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

// Hidden cuts ("Hide the cut" under Key shape & fit): seam.js looks near the plane for an edge of the model to come apart along. That takes a
// moment, so it runs once the plane has been still for a bit; the answers are kept per model and plane. K.plan = the answers for what is shown now.
const canHide = (k) => !!k.hide && k.style !== 'dovetail'; // a dovetail slides in sideways: it could never leave the pocket
const hideOpts = (k) => ({ depth: k.hDepth, reach: k.hReach, side: k.hSide, wall: k.hWall });
const seamStore = new WeakMap(); // geometry -> { parts, plans }
const homePoint = (isl) => { if (!isl._home) { const p = geo.placeInIsland(isl, 1)[0]; isl._home = p ? [p.u, p.v] : [(isl.box[0] + isl.box[2]) / 2, (isl.box[1] + isl.box[3]) / 2]; } return isl._home; };
/** Which pieces of the cut should be hidden, and how: piece number -> settings. */
function hideWants(section, list, off, auto = false) {
  const want = new Map();
  if (!section) return want;
  for (const k of list) if (canHide(k) && k.home >= 0 && !off.has(section.islands[k.home].part)) want.set(k.home, hideOpts(k));
  if ((auto || K.style === 'flat') && canHide(K)) section.islands.forEach((isl, i) => { if (!off.has(isl.part) && !want.has(i) && (auto || !list.some((k) => k.home === i))) want.set(i, hideOpts(K)); });
  return new Map([...want].sort((a, b) => a[0] - b[0]));
}
const planId = (frame, want) => JSON.stringify([frame.M.elements.map((x) => +x.toFixed(5)), ...want]);
const storeOf = (g) => { let s = seamStore.get(g); if (!s) seamStore.set(g, s = { parts: new Map(), plans: new Map() }); return s; };
/** The hidden cuts for these pieces: piece number -> what was found (or why not). */
async function planHidden(g, frame, section, want, soupOf) {
  const st = storeOf(g), id = planId(frame, want);
  if (st.plans.has(id)) return st.plans.get(id);
  const out = new Map();
  for (const part of new Set([...want.keys()].map((i) => section.islands[i].part))) {
    const at = [...want.keys()].filter((i) => section.islands[i].part === part);
    const list = at.map((i) => { const [u, v] = homePoint(section.islands[i]); return { u, v, hide: want.get(i) }; });
    let res;
    try {
      if (!st.parts.has(part)) st.parts.set(part, await heavy.prepSeam(soupOf(part)));
      res = await heavy.planSeams(st.parts.get(part), frame.M.elements.slice(), list);
    } catch (e) { res = list.map(() => ({ ok: false, reason: e.message || String(e) })); }
    at.forEach((i, j) => out.set(i, res[j]));
  }
  if (st.plans.size > 60) st.plans.clear();
  st.plans.set(id, out);
  return out;
}
let seamTimer = 0, seamBusy = false;
/** Fetch the plan for what is on screen: at once when it is known, otherwise look for it as soon as the plane is left alone. */
function currentPlan() {
  clearTimeout(seamTimer);
  K.plan = null;
  const g = S.geometry; if (!g || !sec || !K.frame) return;
  const want = hideWants(sec, keys, K.off, !K.manual);
  if (!want.size) return;
  K.plan = storeOf(g).plans.get(planId(K.frame, want)) || null;
  if (K.plan || !keysActive()) return;
  seamTimer = setTimeout(lookForEdge, 600);
}
async function lookForEdge() {
  if (seamBusy || keyDrag || !keysActive() || !$('busy').hidden) { clearTimeout(seamTimer); seamTimer = setTimeout(lookForEdge, 400); return; }
  const g = S.geometry, want = hideWants(sec, keys, K.off, !K.manual); if (!want.size) return;
  seamBusy = true;
  busy('Looking for an edge to hide the cut behind…');
  await paint();
  try { K.plan = await planHidden(g, K.frame, sec, want, (part) => geo.partSoups(g)[part]); }
  finally { seamBusy = false; busy(false); }
  if (S.geometry !== g) return;
  if (!K.manual) autoPlace(); // the keys stand on the floor of the pocket, which has its own outline
  else for (const k of keys) {
    const s = canHide(k) && K.plan.get(k.home); if (!s?.ok || geo.inIsland(s.isl, k.u, k.v)) continue;
    const p = geo.placeInIsland(s.isl, 1)[0]; if (p) { k.u = p.u; k.v = p.v; }
  }
  refreshKeys();
}
/** What to say under the tick box about the selected key's hidden cut (or the first one). */
function hideNote() {
  const F = selKey() || K;
  if (F.style === 'dovetail') return 'A dovetail slides in from the side, so it can’t sit in a pocket. Pick another key shape to hide the cut.';
  if (!F.hide) return '';
  const s = K.plan?.get(selKey()?.home ?? [...(K.plan?.keys() || [])][0]);
  if (!s) return !sec ? 'The plane misses the model.' : K.plan === null && hideWants(sec, keys, K.off, !K.manual).size ? 'Looking for an edge…' : '';
  if (!s.ok) return '⚠ ' + s.reason;
  const pct = Math.round(s.along * 100);
  return `✓ Follows an edge for ${pct >= 97 ? 'the whole' : pct + '% of the'} way round (orange line). The ${s.skin} part keeps the outside skin; the other part drops ${f1(s.sunk)} mm into it.`
    + (pct < 80 ? ' The rest of the line may show: move or tilt the plane to follow the edge better.' : '') + (s.short ? ' There was no room to go deeper.' : '')
    + (s.joined ? '\n⚠ These two sides also touch somewhere else (a hand on a hip, two feet on one base), so this cut alone can’t free them. Cut that spot first, or on this same plane.' : '');
}

function computeSection() {
  const g = S.geometry;
  K.frame = g ? planeFrame() : null;
  sec = g ? sectionFor(g, K.frame) : null;
  if (!sec) $('kPieces').textContent = 'plane misses the model';
  if (!K.manual) { currentPlan(); autoPlace(); }
}

// FDM clips: the biggest one that fits is found by measuring the model round the spot, on both sides of the cut.
const CLIP_WALL = 1; // material wanted round a socket (mm)
const CLIP_DIRS = 36, CLIP_STEP = 1.5;
/** How far it is to the model's surface around the clip's axis, at every depth on both sides of the plane; 0 = already outside. */
function clipRoom(k, z0) {
  const key = [S.geometry.uuid, k.u, k.v, z0, ...K.frame.Minv.elements].join();
  if (k.roomKey === key) return k.room;
  const at = (u, v, z) => new THREE.Vector3(u, v, z).applyMatrix4(K.frame.Minv), rows = [];
  const { ex, ey, n } = K.frame, tips = [];
  for (const side of [-1, 1]) {
    const up = castFrom(at(k.u, k.v, z0 + side * 0.05), n.clone().multiplyScalar(side));
    tips.push(up?.inside ? up.dist : 0); // material straight ahead
    for (let z = 0.25; z < 19; z += CLIP_STEP) {
      const o = at(k.u, k.v, z0 + side * z), d = [];
      for (let i = 0; i < CLIP_DIRS; i++) {
        const a = (i / CLIP_DIRS) * Math.PI * 2, r = castFrom(o, ex.clone().multiplyScalar(Math.cos(a)).addScaledVector(ey, Math.sin(a)));
        d.push(r?.inside ? r.dist : 0);
      }
      rows.push({ z, d });
    }
  }
  k.roomKey = key;
  return (k.room = { rows, tip: Math.min(...tips) });
}
/** The thinnest wall a clip's socket would have there (below 0: it breaks through the surface). */
function clipWall(room, D, turn) {
  let wall = room.tip - D.sl;
  for (const { z, d } of room.rows) {
    if (z > D.sl + CLIP_STEP) continue;
    d.forEach((r, i) => {
      const a = (i / CLIP_DIRS) * Math.PI * 2 - rad(turn), c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
      wall = Math.min(wall, r - Math.min(c > 1e-6 ? D.sw / 2 / c : Infinity, s > 1e-6 ? D.st / 2 / s : Infinity));
    });
  }
  return wall;
}
/** Give a clip its size, turn and wall. Whatever isn't set by hand is chosen here. */
function fitClip(k) {
  const room = clipRoom(k, keyZ(k)), turns = k.turn == null ? Array.from({ length: 12 }, (_, i) => i * 15) : [k.turn];
  const best = (z) => {
    const D = geo.clipDims(keyOpts(), { width: z.w, length: z.t, depth: z.l, fit: k.fit });
    return turns.reduce((b, t) => { const wall = clipWall(room, D, t); return !b || (b.wall < 3 && wall > b.wall + 0.05) ? { wall, t } : b; }, null); // square to the plane's axes unless turning it gains needed wall
  };
  const Z = geo.CLIP_SIZES;
  let z = k.clipSize === 'custom' ? { w: k.width, t: k.length, l: k.depth } : Z[k.clipSize], got;
  if (!z) { // automatic
    for (const id of ['large', 'standard', 'short', 'small', 'mini']) {
      z = Z[id]; got = best(z);
      if (got.wall >= (id === 'large' ? 8 : CLIP_WALL)) break; // the large one is for big statues only
    }
  } else got = best(z);
  k.width = z.w; k.length = z.t; k.depth = z.l;
  k.clipWall = got.wall; k.fit.turn = got.t;
  k.tight = got.wall < CLIP_WALL;
  k.reach = Math.hypot(k.width, k.length) / 2;
}

/** Which piece a key sits in, how far its socket must open to reach the edge, and whether it fits there. */
function deriveKey(k) {
  k.isl = sec ? sec.islands.findIndex((i) => geo.inIsland(keyShape(i, k), k.u, k.v)) : -1;
  if (k.isl >= 0) k.home = k.isl;
  else if (canHide(k) && k.anchor && sec) k.home = sec.islands.findIndex((i) => geo.inIsland(i, ...k.anchor)); // a pocket's floor can lie beside the piece on the plane
  else k.home = -1;
  const hid = canHide(k) && k.home >= 0 ? K.plan?.get(k.home) : null;
  k.seam = hid || null;
  if (canHide(k) && k.home >= 0) { k.anchor = homePoint(sec.islands[k.home]); k.isl = !hid?.ok || geo.inIsland(hid.isl, k.u, k.v) ? k.home : -1; }
  k.part = k.home >= 0 ? sec.islands[k.home].part : 0;
  const shape = hid?.ok ? hid.isl : sec?.islands[k.isl]; // what the key has to fit in: the pocket's floor, or the piece on the plane
  k.slotLen = k.length / 2;
  k.tight = false;
  k.poly = null;
  k.reach = Math.hypot(k.width, k.length) / 2;
  k.fit = { style: k.style, sides: k.sides, stub: k.stub / 100, straight: (k.straight ?? 50) / 100, rodMode: k.rodMode || 'pin', wall: k.wall, angle: k.angle, slide: localSlide(k), slideSign: k.slideSign,
    clipFor: k.clipFor, clipGap: k.clipGap, clipGrip: k.clipGrip, turn: k.turn || 0 };
  if (hid?.ok) k.fit.pos = hid.floor;
  k.shape = null;
  if (k.isl >= 0 && k.style === 'plug') {
    k.shape = shape;
    k.reach = Math.sqrt(k.shape.area / Math.PI);
  } else if (k.isl >= 0 && k.style === 'cone') {
    const c = geo.conePolygon(keyShape(shape, k), k.u, k.v, k.sides, coneWall(k), k.size ? k.size / 2 : Infinity);
    k.poly = c.poly; k.reach = c.rmax; k.tight = c.rmax < 3;
  } else if (k.isl >= 0 && k.style === 'rod') {
    k.length = k.width; k.reach = k.width / 2;
    k.tight = geo.edgeDistance(shape, k.u, k.v) < k.width / 2 + K.clear / 2 + 1; // under 1 mm of material left beside the hole
  } else if (k.isl >= 0 && k.style === 'clip') {
    fitClip(k);
  } else if (k.isl >= 0 && k.style === 'flat') {
    k.reach = Math.sqrt(shape.area / Math.PI);
  } else if (k.isl >= 0) {
    const isl = shape;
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
      if (k.style === 'clip' || o.style === 'clip') return d < k.reach + o.reach + 1;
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
  currentPlan();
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
  // hidden cuts: the edge the parts come apart along, and the floor of the pocket
  for (const s of K.plan?.values() || []) {
    if (!s.ok) continue;
    const loops = [...s.line.map((l) => [l, 0xff9f1c]), [s.isl.outer.map(([u, v]) => [u, v, s.floor]), 0xffd166]];
    for (const [pts, color] of loops) {
      const line = new THREE.LineLoop(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts.flat(), 3)), new THREE.LineBasicMaterial({ color, depthTest: false }));
      line.renderOrder = 8;
      keysGroup.add(line);
    }
  }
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
      pin.position.copy(toWorld(k.u, k.v, keyZ(k))); pin.renderOrder = 10; pin.userData.keyId = k.id;
      keysGroup.add(pin);
      continue;
    }
    if (k.style === 'flat' && k.isl >= 0) { // a clean cut: tint the whole piece, there is nothing to draw for a key
      const isl = k.seam?.ok ? k.seam.isl : sec.islands[k.isl];
      const shape = new THREE.Shape(isl.outer.map(([u, v]) => new THREE.Vector2(u, v)));
      for (const h of isl.holes) shape.holes.push(new THREE.Path(h.map(([u, v]) => new THREE.Vector2(u, v))));
      const sheet = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: selected ? 0.35 : 0.22, side: THREE.DoubleSide, depthWrite: false }));
      sheet.position.z = keyZ(k);
      keysGroup.add(sheet);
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
    if (sol.clip) { // the loose clip itself
      const cg = geo.previewGeometry(sol.clip);
      const body = new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: selected ? 0.9 : 0.7, depthWrite: false }));
      body.userData.keyId = k.id;
      keysGroup.add(body, new THREE.LineSegments(new THREE.EdgesGeometry(cg), new THREE.LineBasicMaterial({ color: selected ? 0xffffff : 0xc8ffd9 })));
    }
    // pin marking the exact spot
    const r = Math.max(0.8, k.style === 'cone' || k.style === 'flat' ? (k.reach || 6) * 0.14 : Math.min(k.width, k.length) * 0.12);
    const pin = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), new THREE.MeshBasicMaterial({ color: selected ? 0xffffff : colour, depthTest: false }));
    pin.position.copy(toWorld(k.u, k.v, keyZ(k)));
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
  : k.style === 'clip' && k.isl >= 0 && !k.clash && k.tight ? `<span class="warn" title="${k.clipWall < 0.3 ? 'The socket would break through the surface' : `Only ${f1(k.clipWall)} mm of material is left around the socket`}. Use a smaller clip, or move it to a thicker spot.">⚠ ${k.clipWall < 0.3 ? 'breaks through' : 'thin wall'}</span>`
  : canHide(k) && k.seam && !k.seam.ok ? '<span class="warn" title="No edge found to hide this cut behind: see Hide the cut, below">⚠ can’t hide</span>'
  : k.clash ? '<span class="warn" title="Too close to another key: they would cut into each other">⚠ overlaps</span>' : k.isl < 0 ? '<span class="warn" title="Outside the model: this key will be skipped">⚠ outside</span>' : k.tight ? '<span class="warn" title="Close to the edge of its piece: the key may be cut off">⚠ near edge</span>' : '';
const keySizeTxt = (k) => k.style === 'flat' ? 'no key' : k.style === 'clip' ? `${f1(k.width)}×${f1(k.length)}×${f1(k.depth * 2)}` : k.style === 'rod' ? `⌀${f1(k.width)} × ${f1(k.depth)}` : k.style === 'plug' ? `${f1(k.depth)} deep` : k.style === 'cone' ? `⌀${f1(k.reach * 2)} × ${f1(k.depth)}` : `${f1(k.width)}×${f1(k.length)}×${f1(k.depth)}`;
const CLIPTXT = { fdm: 'FDM clip', flex: 'flexible resin clip', rigid: 'rigid resin clip' };
const keyTagTxt = (k) => k.style === 'flat' ? 'flat cut' : k.style === 'clip' ? CLIPTXT[k.clipFor] : k.style === 'rod' ? `rod, ${RODTXT[k.rodMode || 'pin']}` : k.style === 'plug' ? 'plug &amp; socket' : k.style === 'cone' ? `${k.sides}-side cone${k.edge === 'outer' ? ', outer' : ', inner'}` : k.style;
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
    } else if (k.style === 'clip') {
      const D = geo.clipDims(keyOpts(), k);
      $('keysInfo').textContent = `loose clip ${f1(D.w)} × ${f1(D.t)}, ${f1(D.l * 2)} long, arms ${f1(D.arm)} thick`;
      $('keysInfo2').textContent = `${f1(D.sw)} × ${f1(D.st)}, ${f1(D.sl)} deep in each part`;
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
    if (!['cone', 'plug', 'rod', 'flat', 'clip'].includes(k.style)) $('keysInfo2').textContent = `${f1((k.style === 'peg' ? d.base : d.tip) + K.clear)} wide, ${f1(k.length + K.clear)} long, ${f1(k.depth + K.clear / 2)} deep`;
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

function syncClip(F) {
  $('kClipSize').value = F.clipSize; $('kClipFor').value = F.clipFor;
  for (const [id, v] of [['kClipGap', F.clipGap], ['kClipGrip', F.clipGrip || ''], ['kClipTurn', F.turn ?? '']]) if (document.activeElement !== $(id)) $(id).value = v;
  const k = selKey(), sz = k || { ...keySizeFor(0, 'clip'), fit: fitOf(K) }, D = geo.clipDims(keyOpts(), { ...sz, fit: { ...sz.fit, clipGrip: 0 } });
  $('kClipGrip').placeholder = `auto (${D.grip.toFixed(2)})`;
  $('kClipTurn').placeholder = k?.fit ? `auto (${Math.round(k.fit.turn)})` : 'auto';
  const thin = F.clipFor === 'fdm' && D.arm < 0.8;
  const w = k && k.isl >= 0 && k.style === 'clip' ? k.clipWall : null;
  $('kClipNote').textContent = [w == null ? '' : w < 0.3 ? '⚠ The socket breaks through the surface here. Pick a smaller clip or a thicker spot.' : w < CLIP_WALL ? `⚠ Only ${f1(w)} mm is left around the socket.` : `✓ At least ${f1(w)} mm of material around the socket.`,
    thin ? `⚠ The arms are ${D.arm.toFixed(2)} mm thick: print them with a nozzle of 0.4 mm or smaller.` : ''].filter(Boolean).join(' ');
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
  const cone = F.style === 'cone', plug = F.style === 'plug', rod = F.style === 'rod', flat = F.style === 'flat', clip = F.style === 'clip';
  $('kSlideRow').hidden = F.style !== 'dovetail';
  $('coneRows').hidden = !cone; $('plugRows').hidden = !plug; $('rodRows').hidden = !rod; $('flatRows').hidden = !flat; $('clipRows').hidden = !clip;
  $('kSizeRow').hidden = cone || plug || flat; $('kAngleLbl').hidden = cone || plug || rod || flat || clip;
  $('kLengthLbl').hidden = rod; $('kLengthLbl').firstChild.textContent = clip ? 'Thickness (mm) ' : 'Length (mm) '; $('kWidthTxt').textContent = rod ? 'Diameter (mm)' : 'Width (mm)';
  $('kDepthRow').hidden = flat; $('kClearLbl').hidden = flat || clip;
  $('kRodMode').value = F.rodMode || 'pin';
  const holeOnly = rod && F.rodMode === 'hole1';
  $('kDepthTxt').textContent = rod ? (F.rodMode === 'hole2' ? 'Hole depth in each part (mm)' : F.rodMode === 'hole1' ? 'Hole depth (mm)' : 'Pin length (mm)') : clip ? 'Into each part (mm)' : 'Depth (mm)';
  $('kSideTxt').textContent = holeOnly ? 'Hole in' : rod && F.rodMode === 'hole2' ? 'Hole in' : 'Key on';
  $('kSide').parentElement.hidden = clip || (rod && F.rodMode === 'hole2');
  if (clip) syncClip(F);
  $('kClearTxt').textContent = rod ? 'Hole wider than the rod by (mm)' : 'Socket wider by (mm)';
  $('kPer').disabled = fillsPiece(F); $('kPer').title = flat ? 'A flat cut has no key: it just cuts every piece the plane crosses' : plug ? 'A plug follows the whole outline of its piece, so there is one per piece' : cone && !F.size ? 'A cone with no size set fills its whole piece, so there is one per piece. Give it a size to put several in one piece' : 'Keys per piece when auto-placing';
  $('kPStraight').value = F.straight; $('kPTip').value = F.stub; $('kPWall').value = F.wall;
  $('kReach').value = F.edge; $('kWallRow').hidden = F.edge === 'outer'; $('kSides').value = F.sides; $('kStub').value = F.stub; $('kWall').value = F.wall; if (document.activeElement !== $('kSize')) $('kSize').value = F.size || '';
  const dove = F.style === 'dovetail';
  $('kHide').checked = !!F.hide && !dove; $('kHide').disabled = dove; $('hideRows').hidden = !canHide(F);
  $('hideSum').textContent = canHide(F) ? 'on' : 'off';
  $('kHSide').value = F.hSide;
  for (const [id, v] of [['kHDepth', F.hDepth], ['kHReach', F.hReach], ['kHWall', F.hWall]]) if (document.activeElement !== $(id)) $(id).value = v || '';
  $('kHNote').textContent = hideNote();
  $('kFitFor').textContent = selKey() ? `Key ${keys.indexOf(selKey()) + 1}` : 'new keys';
  $('kStyle').value = F.style; $('kClear').value = K.clear; $('kAngle').value = F.angle; $('kPer').value = K.per;
}

function refreshKeys(recompute = false) {
  if (recompute) computeSection();
  savePlane();
  drawKeys();       // also derives per-key info
  $('kHNote').textContent = hideNote();
  if ((selKey() || K).style === 'clip') syncClip(selKey() || K);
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
  if (inCut()) resetKeys(); else { sec = null; keys = []; planes = []; activeP = null; clearKeysGroup(); setSeeThrough((cutTab === 'hollow' || cutTab === 'clothes') && !!S.geometry); }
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
  Ho.soups = null;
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
    const list = heavy.REMOTE ? await heavy.measureAll(geo.partSoups(S.geometry), busy) : [];
    if (!heavy.REMOTE) geo.partSoups(S.geometry).forEach((sp, pi) => thin.solidsOf(sp).forEach((so) => list.push({ part: pi, soup: so })));
    let t0 = performance.now();
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      sh.n = i + 1; sh.sel = false;
      sh.m ||= thin.measureSolid(sh.soup);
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
async function thApply(keep, bed) {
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
      const g = await heavy.weldModel(soups[0]); // can fail on a huge result: nothing has changed yet
      pushUndo(snap);
      installGeometry(g);
      transformAll(new THREE.Matrix4(), bed);
      updateInfo(true);
    } else {
      pushUndo(snap);
      try { await rebuildFromParts(soups, outNames); } catch (e) { cropUndo.pop(); refreshUndo(); throw e; }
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
  try { await thApply(keep, true); } catch (e) { console.error(e); toast('Delete failed: ' + (e.message || e), true, 9000); thButtons(); return; }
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
    if (!heavy.REMOTE) await geo.getManifold();
    let t0 = 0;
    for (let i = 0; i < targets.length; i++) {
      if (performance.now() - t0 > 150 || i === 0) { busy(`Thickening thin areas… piece ${i + 1} of ${targets.length}`); await paint(); t0 = performance.now(); }
      const r = await heavy.thicken(targets[i].soup, targets[i].m, minT);
      if (r.error) { skipped++; why = r.error; continue; }
      results.set(targets[i], r.soup); done++;
      after += r.thinArea; afterTotal += r.total; // how thin is it now?
    }
  } catch (e) {
    console.error(e);
    toast('Thickening failed: ' + (e.message || e), true, 9000);
    Th.working = false; busy(false); thButtons();
    return;
  }
  Th.working = false; busy(false);
  if (!done) { toast(why || 'Nothing was changed.', true, 8000); thButtons(); return; }
  try { await thApply(Th.shells.map((s) => (results.has(s) ? { ...s, soup: results.get(s) } : s)), false); }
  catch (e) { console.error(e); toast(e.message || String(e), true, 12000); thButtons(); return; }
  const pc = (a, t) => (t ? (a / t) * 100 : 0).toFixed(1);
  const tris = S.geometry ? S.geometry.index.count / 3 : 0;
  Th.note = `Thickened the thin areas of ${done} piece${done === 1 ? '' : 's'} to ${minT.toFixed(2)} mm${skipped ? ` (${skipped} skipped: not closed solids, try “Repair model”)` : ''}. Thin surface in ${done === 1 ? 'it' : 'them'}: ${pc(before, total)}% → ${pc(after, afterTotal)}%. Pointed tips and sharp edges can stay a little thin; they print fine. The model now has ${tris.toLocaleString('en-US')} triangles.`;
  await thCheck();
});

// ------------------------------------------------------------------ hollow (one piece or a group at a time, each with its own wall)
const hoMat = new THREE.MeshBasicMaterial({ color: 0x4aa3ff, side: THREE.DoubleSide, transparent: true, opacity: 0.16, depthWrite: false });
function hoReset() { Ho.sel.clear(); Ho.made.clear(); Ho.note = ''; }
function hoRender() {
  const on = cutTab === 'hollow' && !!S.geometry;
  Ho.group.visible = on;
  if (!on) return;
  setSeeThrough(true);
  const names = visNames(), soups = Ho.soups ||= geo.partSoups(S.geometry);
  for (const n of Ho.sel) if (!names.includes(n)) Ho.sel.delete(n);
  const ul = $('hoList');
  ul.innerHTML = '';
  names.forEach((name, i) => {
    const li = document.createElement('li');
    li.className = Ho.sel.has(name) ? 'sel' : '';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = Ho.sel.has(name); cb.setAttribute('aria-label', name);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = name;
    const s = geo.soupBox(soups[i]).getSize(new THREE.Vector3()), sm = document.createElement('small');
    sm.textContent = `${f1(s.x)} × ${f1(s.y)} × ${f1(s.z)} mm`;
    nm.appendChild(sm);
    const pc = document.createElement('span'), m = Ho.made.get(name);
    pc.className = 'pc' + (m ? ' ok' : '');
    pc.textContent = m ? `hollow, ${m.wall.toFixed(2)} mm` : '';
    li.append(cb, nm, pc);
    li.addEventListener('click', () => hoTick(name));
    ul.appendChild(li);
  });
  // on the model: ticked pieces orange, hollow spaces blue
  for (const c of Ho.group.children.slice()) { Ho.group.remove(c); c.geometry.dispose(); }
  const add = (soup, mat) => {
    if (!soup.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(soup, 3));
    const m = new THREE.Mesh(g, mat); m.raycast = () => {};
    Ho.group.add(m);
  };
  add(soupJoin(soups.filter((_, i) => Ho.sel.has(names[i]))), thMatSel);
  add(soupJoin(names.flatMap((n, i) => hollow.takeOut(soups[i], Ho.made.get(n)?.spaces).spaces)), hoMat);
  hoButtons();
  viewer.requestRender();
}
function hoButtons() {
  const n = Ho.sel.size, multi = S.geometry ? visNames().length > 1 : false;
  $('hoWallV').textContent = Ho.wall.toFixed(2) + ' mm';
  $('hoGo').textContent = n ? `Hollow ${n === 1 ? '1 piece' : n + ' pieces'} at ${Ho.wall.toFixed(2)} mm` : 'Hollow ticked';
  $('hoGo').disabled = Ho.working || !n;
  $('hoFill').disabled = Ho.working || ![...Ho.sel].some((k) => Ho.made.has(k));
  $('hoNote').textContent = [Ho.note, S.geometry && !multi && !Ho.note ? 'This model is one piece. Cut it first if only some of it should be hollow.' : '', S.hidden.length ? 'Hidden parts are not in this list.' : ''].filter(Boolean).join('\n');
}
function hoTick(name) { if (!Ho.sel.delete(name)) Ho.sel.add(name); hoRender(); }
function hoClick(e) {
  if (!S.mesh) return;
  const rc = viewer.pickRay(e.clientX, e.clientY); rc.firstHitOnly = true;
  const hit = rc.intersectObject(S.mesh, false)[0];
  if (hit) hoTick(visNames()[S.geometry.attributes.part?.array[hit.face.a] ?? 0]);
}
/** Hollow the ticked pieces (wall in mm), or fill them again (wall 0). */
async function hoRun(wall) {
  if (!S.geometry || Ho.working) return;
  const names = visNames(), todo = names.map((n, i) => i).filter((i) => Ho.sel.has(names[i]) && (wall || Ho.made.has(names[i])));
  if (!todo.length) return;
  Ho.working = true; hoButtons();
  const what = wall ? 'Hollowing' : 'Filling';
  busy(`${what}…`);
  await paint();
  try {
    const snap = snapshot(), soups = geo.partSoups(S.geometry), bad = [], tips = [], made = new Map(Ho.made), done = [];
    let before = 0, after = 0;
    for (const [k, i] of todo.entries()) {
      const say = async (m) => { busy(`${what} ${names[i]}${todo.length > 1 ? ` (${k + 1} of ${todo.length})` : ''}${m ? ': ' + m : ''}…`); await paint(); };
      await say('');
      const r = await heavy.hollowPiece(soups[i], wall, made.get(names[i])?.spaces || [], say);
      if (r.error) { bad.push(`${names[i]} ${r.error}.`); continue; }
      soups[i] = r.soup; before += r.before; after += r.after; done.push(names[i]);
      if (wall) made.set(names[i], { wall, spaces: r.spaces }); else made.delete(names[i]);
      if (r.rooms > 1) tips.push(`${names[i]} has ${r.rooms} separate hollow spaces: each needs its own drain hole.`);
      if (r.loose) tips.push(`${names[i]} has a closed pocket inside, and the wall around it is loose in the hollow space.`);
    }
    if (done.length) {
      const tris = soups.reduce((n, a) => n + a.length / 9, 0);
      if (tris > 6e6) throw new Error(`the result would have ${(tris / 1e6).toFixed(1)} million triangles, more than this app can hold. Hollow fewer pieces`);
      const old = Ho.made, partNames = S.partNames;
      pushUndo(snap);
      try { Ho.made = made; await rebuildFromParts(names.length > 1 ? soups : soups[0], names.length > 1 ? names : partNames); }
      catch (e) { cropUndo.pop(); refreshUndo(); Ho.made = old; throw e; }
      for (const n of done) Ho.sel.delete(n); // ready to tick the next group
      const cc = (v) => (v / 1000).toFixed(2);
      Ho.note = [wall ? `Hollowed ${done.join(', ')} with a ${wall.toFixed(2)} mm wall: ${cc(before)} → ${cc(after)} cm³ (${Math.round((1 - after / before) * 100)}% less).` : `${done.join(', ')} ${done.length === 1 ? 'is' : 'are'} solid again.`, ...tips, ...bad].join('\n');
    } else Ho.note = bad.join('\n');
    if (bad.length) toast(bad.join('\n'), true, 9000);
  } catch (e) {
    console.error(e);
    toast(`${what} failed: ` + (e.message || e), true, 9000);
  } finally { Ho.working = false; busy(false); hoRender(); }
}
$('hoWall').addEventListener('input', () => { Ho.wall = parseFloat($('hoWall').value); hoButtons(); });
$('hoAll').addEventListener('click', () => { if (S.geometry) { Ho.sel = new Set(visNames()); hoRender(); } });
$('hoNone').addEventListener('click', () => { Ho.sel.clear(); hoRender(); });
$('hoGo').addEventListener('click', () => hoRun(Ho.wall));
$('hoFill').addEventListener('click', () => hoRun(0));
$('hoUndo').addEventListener('click', () => undo());

// ------------------------------------------------------------------ clip-on clothes (thin shells for the FDM printer)
const CL_SIDES = { fr: ['front', 'rear'], lr: ['left', 'right'] };
const clMat = new THREE.MeshBasicMaterial({ color: 0x4aa3ff, side: THREE.DoubleSide, transparent: true, opacity: 0.3, depthWrite: false });
const isClothes = (name) => /_fdm\d*$/.test(name);
function clReset() { Cl.sel.clear(); Cl.note = ''; }
/** The plane that parts a garment: n points to the front (or left) half. */
function clSplit(soup) {
  if (Cl.split === 'none') return null;
  const b = geo.soupBox(soup), lr = Cl.split === 'lr';
  const n = new THREE.Vector3(lr ? -1 : 0, lr ? 0 : -1, 0).applyAxisAngle(new THREE.Vector3(lr ? 0 : 1, lr ? 1 : 0, 0), rad(Cl.tilt)).applyAxisAngle(new THREE.Vector3(0, 0, 1), rad(Cl.turn));
  const c = b.getCenter(new THREE.Vector3()), size = b.getSize(new THREE.Vector3());
  c.addScaledVector(n, (Cl.move / 100) * (lr ? size.x : size.y));
  return { n: n.toArray(), pos: n.dot(c), names: CL_SIDES[Cl.split], c, r: size.length() * 0.55 };
}
function clRender() {
  const on = cutTab === 'clothes' && !!S.geometry;
  Cl.group.visible = on;
  if (Cl.soups && Cl.from !== S.geometry) Cl.soups = null;
  if (!on) return;
  setSeeThrough(true);
  const names = visNames(), soups = Cl.soups ||= geo.partSoups(S.geometry);
  Cl.from = S.geometry;
  for (const n of Cl.sel) if (!names.includes(n)) Cl.sel.delete(n);
  const ul = $('clList');
  ul.innerHTML = '';
  names.forEach((name, i) => {
    const li = document.createElement('li'), made = isClothes(name);
    li.className = Cl.sel.has(name) ? 'sel' : '';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = Cl.sel.has(name); cb.disabled = made; cb.setAttribute('aria-label', name);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = name;
    const s = geo.soupBox(soups[i]).getSize(new THREE.Vector3()), sm = document.createElement('small');
    sm.textContent = `${f1(s.x)} × ${f1(s.y)} × ${f1(s.z)} mm`;
    nm.appendChild(sm);
    const pc = document.createElement('span');
    pc.className = 'pc' + (made ? ' ok' : ''); pc.textContent = made ? 'ready' : '';
    li.append(cb, nm, pc);
    if (!made) li.addEventListener('click', () => clTick(name));
    ul.appendChild(li);
  });
  clDraw();
}
function clDraw() {
  for (const c of Cl.group.children.slice()) { Cl.group.remove(c); c.geometry.dispose(); }
  if (Cl.soups && S.geometry) visNames().forEach((name, i) => {
    if (!Cl.sel.has(name)) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(Cl.soups[i], 3));
    const m = new THREE.Mesh(g, thMatSel); m.raycast = () => {};
    Cl.group.add(m);
    const s = clSplit(Cl.soups[i]);
    if (!s) return;
    const p = new THREE.Mesh(new THREE.PlaneGeometry(2 * s.r, 2 * s.r), clMat); p.raycast = () => {};
    p.position.copy(s.c); p.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...s.n));
    Cl.group.add(p);
  });
  clButtons();
  viewer.requestRender();
}
function clButtons() {
  const n = Cl.sel.size, count = S.geometry ? visNames().length : 0;
  $('clWallV').textContent = Cl.wall.toFixed(1) + ' mm';
  $('clGapV').textContent = Cl.gap.toFixed(2) + ' mm';
  $('clMoveV').textContent = Cl.move + '%'; $('clTiltV').textContent = Cl.tilt + '°'; $('clTurnV').textContent = Cl.turn + '°';
  $('clPegsV').textContent = Cl.pegs || 'none';
  $('clPegWV').textContent = Cl.pegWidth.toFixed(1) + ' mm'; $('clPegLV').textContent = Cl.pegLength.toFixed(1) + ' mm'; $('clPegGV').textContent = Cl.pegGap.toFixed(2) + ' mm';
  $('clPegBox').hidden = !Cl.pegs;
  const grip = Cl.pegLength - Cl.gap, short = Cl.pegs > 0 && grip < 0.05;
  $('clPegNote').textContent = short ? 'Too short: these pegs don’t reach the body across the gap. Make them longer, or the gap smaller.'
    : `Each peg goes ${grip.toFixed(2)} mm into the body.${grip < 0.15 ? ' That is very little: the clothes may fall off.' : Cl.pegEdge === 'dome' && Cl.pegLength < Cl.pegWidth * 0.35 ? ' Short, wide and round all over hardly holds: make them narrower or longer, or use the rounded edge.' : Cl.pegLength > 1.2 ? ' That grips hard in rigid resin: hard to take off, and pegs can snap.' : ''}`;
  $('clPlane').hidden = Cl.split === 'none';
  $('clGo').disabled = Cl.working || !n || n >= count || short;
  $('clNote').textContent = [Cl.note,
    count === 1 && !Cl.note ? 'This model is one part. The clothes have to be a part of their own: use Pick pieces when you open the file. Clothes that are melted into the body can’t be taken off here.' : '',
    n && n >= count ? 'Leave the body unticked.' : '',
    S.hidden.length ? 'Hidden parts are left alone. If the body is hidden, show it first.' : ''].filter(Boolean).join('\n');
}
function clTick(name) { if (!Cl.sel.delete(name)) Cl.sel.add(name); Cl.note = ''; clRender(); }
function clClick(e) {
  if (!S.mesh) return;
  const rc = viewer.pickRay(e.clientX, e.clientY); rc.firstHitOnly = true;
  const hit = rc.intersectObject(S.mesh, false)[0], name = hit && visNames()[S.geometry.attributes.part?.array[hit.face.a] ?? 0];
  if (name && !isClothes(name)) clTick(name);
}
async function clRun() {
  if (!S.geometry || Cl.working) return;
  const todo = visNames().filter((n) => Cl.sel.has(n));
  if (!todo.length) return;
  Cl.working = true; clButtons();
  busy('Making the clothes…');
  await paint();
  try {
    const snap = snapshot(), tips = [], done = [];
    let parts = geo.partSoups(S.geometry).map((soup, i) => ({ name: visNames()[i], soup }));
    const isBody = (p) => !Cl.sel.has(p.name) && !isClothes(p.name);
    for (const p of parts.filter(isBody)) { // the body has to be a closed solid
      const g = geo.geometryFromSoup(p.soup.slice());
      if (geo.analyze(g).watertight) continue;
      busy(`Repairing ${p.name}…`); await paint();
      const r = await heavy.repairGeometry(g);
      if (!r.report.after.watertight) throw new Error(`${p.name} isn’t a closed solid. Press “Repair model” first`);
      p.soup = geo.soupFromGeometry(r.geometry); tips.push(`${p.name} had small holes: repaired.`);
    }
    if (!parts.some(isBody)) throw new Error('leave the body unticked');
    for (const name of todo) {
      const say = async (m) => { busy(`${name}: ${m}…`); await paint(); };
      const i = parts.findIndex((p) => p.name === name), split = clSplit(parts[i].soup), body = parts.filter(isBody);
      let r;
      try { r = await heavy.makeClothes(parts[i].soup, body.map((p) => p.soup), { wall: Cl.wall, gap: Cl.gap, fill: Cl.fill, split: split && { n: split.n, pos: split.pos, names: split.names }, pegs: Cl.pegs, peg: { width: Cl.pegWidth, length: Cl.pegLength, edge: Cl.pegEdge, gap: Cl.pegGap } }, say); }
      catch (e) { throw new Error(`${name}: ${e.message || e}`); }
      body.forEach((p, k) => { if (r.bodies[k]) p.soup = r.bodies[k]; });
      const used = new Set(parts.map((p) => p.name).concat(S.hidden.map((h) => h.name)));
      parts.splice(i, 1, ...r.pieces.map((p) => {
        const base = `${name}${p.side ? '_' + p.side : ''}_fdm`; let nm = base;
        for (let k = 2; used.has(nm); k++) nm = base + k;
        used.add(nm); return { name: nm, soup: p.soup };
      }));
      done.push(`${name}: ${r.pieces.map((p) => `${p.side || 'one shell'}${p.pegs ? ` (${p.pegs} pegs)` : ''}`).join(' and ')}.`);
      tips.push(...r.notes.map((t) => `${name}: ${t}`));
    }
    const tris = parts.reduce((n, p) => n + p.soup.length / 9, 0);
    if (tris > 6e6) throw new Error(`the result would have ${(tris / 1e6).toFixed(1)} million triangles, more than this app can hold`);
    pushUndo(snap);
    try { await rebuildFromParts(parts.map((p) => p.soup), parts.map((p) => p.name)); }
    catch (e) { cropUndo.pop(); refreshUndo(); throw e; }
    S.cut = true;
    Cl.sel.clear();
    Cl.note = [`Done. ${done.join(' ')}`, ...tips, 'Export puts the clothes in the “fdm” folder. Hide a shell in the parts list to look at the body under it.'].join('\n');
  } catch (e) {
    console.error(e);
    Cl.note = 'Not made: ' + (e.message || e);
    toast(Cl.note, true, 9000);
  } finally { Cl.working = false; busy(false); clRender(); }
}
for (const [id, key] of [['clWall', 'wall'], ['clGap', 'gap'], ['clMove', 'move'], ['clTilt', 'tilt'], ['clTurn', 'turn'], ['clPegs', 'pegs'], ['clPegW', 'pegWidth'], ['clPegL', 'pegLength'], ['clPegG', 'pegGap']]) $(id).addEventListener('input', () => { Cl[key] = parseFloat($(id).value); clDraw(); });
$('clSplit').addEventListener('change', () => { Cl.split = $('clSplit').value; clDraw(); });
$('clPegEdge').addEventListener('change', () => { Cl.pegEdge = $('clPegEdge').value; clButtons(); });
$('clFill').addEventListener('change', () => { Cl.fill = $('clFill').checked; });
$('clGo').addEventListener('click', clRun);
$('clUndo').addEventListener('click', () => undo());

function setCutTab(tab) {
  cutTab = tab;
  document.querySelectorAll('#cutTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('tabCrop').hidden = tab !== 'crop';
  $('tabKeys').hidden = tab !== 'keys';
  $('tabPlanes').hidden = tab !== 'planes';
  $('tabWeapons').hidden = tab !== 'weapons';
  $('tabHardware').hidden = !hwOn();
  if (hwOn()) Hw.mode = tab;
  $('hwIntro').hidden = $('hwFoot').hidden = Hw.mode === 'lego'; $('lgIntro').hidden = $('lgFoot').hidden = Hw.mode !== 'lego';
  $('tabJoints').hidden = tab !== 'joints';
  $('tabHollow').hidden = tab !== 'hollow';
  $('tabClothes').hidden = tab !== 'clothes';
  $('tabPrint').hidden = tab !== 'print';
  $('cutActions').hidden = $('cutLegend').hidden = tab === 'crop' || tab === 'weapons' || hwOn() || tab === 'joints' || tab === 'hollow' || tab === 'clothes' || tab === 'print';
  Th.group.visible = tab === 'print';
  if (tab === 'print') thRender();
  wGroup.visible = tab === 'weapons';
  hwGroup.visible = hwOn();
  if (Hw.picking && (!hwOn() || (Hw.picking === 'lego') !== (tab === 'lego'))) setHwPick(null);
  jtGroup.visible = tab === 'joints';
  if (tab !== 'joints' && Jt.picking) setJtPick(null);
  if (tab !== 'weapons' && Wp.picking) setWeaponPick(null);
  if (tab === 'weapons') { drawWeapon(); syncWeaponUI(); }
  if (hwOn()) { geo.getManifold(); hwChanged(); } else hwGizSync();
  if (tab === 'joints') jtChanged(); else jtGizSync();
  if (tab === 'keys' || tab === 'planes') {
    if (S.geometry) { crop.min.copy(bodyBox().min); crop.max.copy(bodyBox().max); syncCropUI(); applyCropPreview(); }
    if (keysStale) resetKeys(); else { syncKeysUI(); refreshKeys(true); }
  } else { clearKeysGroup(); setSeeThrough(hwOn() || tab === 'joints' || tab === 'hollow' || tab === 'clothes'); viewer.requestRender(); }
  hoRender(); clRender();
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
document.querySelectorAll('.qStep button[data-s]').forEach((b) => b.addEventListener('click', () => {
  nudgeStep = b.dataset.s;
  document.querySelectorAll('.qStep button[data-s]').forEach((x) => x.classList.toggle('on', x.dataset.s === nudgeStep));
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
  const hid = canHide(base) ? K.plan?.get(best) : null;
  const pts = geo.placeInIsland(hid?.ok ? hid.isl : keyShape(sec.islands[best], base), counts[best] + 1);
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
  if (k.style === 'clip' && prop !== 'u' && prop !== 'v') k.clipSize = 'custom';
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
  const targets = $('kTogether').checked ? keys.slice() : k ? [k] : [];
  if (k && 'hide' in fitOf(k) && Object.keys(props)[0][0] === 'h') for (const x of keys) if (x.home === k.home && !targets.includes(x)) targets.push(x); // one piece comes apart in one way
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
$('kClipSize').addEventListener('change', (e) => setFit({ clipSize: e.target.value }));
$('kClipFor').addEventListener('change', (e) => setFit({ clipFor: e.target.value }));
$('kClipGap').addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) setFit({ clipGap: Math.min(Math.max(v, 0), 1) }); });
$('kClipGrip').addEventListener('input', (e) => { const v = parseFloat(e.target.value); setFit({ clipGrip: v > 0 ? v : 0 }); }); // empty = automatic
$('kClipTurn').addEventListener('input', (e) => { const v = parseFloat(e.target.value); setFit({ turn: Number.isFinite(v) ? v : null }); });
$('kClipTest').addEventListener('click', async () => {
  const F = selKey()?.style === 'clip' ? selKey() : { ...keySizeFor(0, 'clip'), side: 'lower', fit: fitOf(K) };
  busy('Making the fit test…');
  await paint();
  try {
    const T = await geo.clipTest(keyOpts(), F), stl = async (s) => new Uint8Array(await geo.writeBinaryStl(s, 'Easy3D Key fit test').arrayBuffer());
    const mat = F.fit.clipFor || 'fdm';
    saveBlob(makeZip([{ name: 'resin/fit_test_blocks.stl', data: await stl(T.blocks) }, { name: `${CLIP_DIR[mat]}/fit_test_clips.stl`, data: await stl(geo.layClips(T.clips)) }]), 'clip_fit_test.zip');
    toast(`Saved clip_fit_test.zip: two blocks and four clips. The dimples on the side count the gap: ${geo.CLIP_TEST_GAPS.map((g, i) => `${i + 1} = ${g} mm`).join(', ')}. Type the one that fits best in “Gap on each side”.`, false, 14000);
  } catch (e) { console.error(e); toast('Could not make the fit test: ' + (e.message || e), true); }
  finally { busy(false); }
});
$('kRodMode').addEventListener('change', (e) => setFit({ rodMode: e.target.value }));
$('kReach').addEventListener('change', (e) => setFit({ edge: e.target.value }, true));
$('kSides').addEventListener('change', (e) => setFit({ sides: Math.min(Math.max(parseInt(e.target.value, 10) || 6, 3), 16) }));
numFit('kStub', 'stub', 10, 90); numFit('kWall', 'wall', 0.5, 20); numFit('kAngle', 'angle', 3, 30);
numFit('kPStraight', 'straight', 10, 100); numFit('kPTip', 'stub', 10, 90); numFit('kPWall', 'wall', 0.5, 50);
$('kHide').addEventListener('change', (e) => { setFit({ hide: e.target.checked }); keysChanged(true); syncKeysUI(); });
$('kHSide').addEventListener('change', (e) => setFit({ hSide: e.target.value }));
for (const [id, prop, hi] of [['kHDepth', 'hDepth', 200], ['kHReach', 'hReach', 200], ['kHWall', 'hWall', 20]]) $(id).addEventListener('input', (e) => { const v = parseFloat(e.target.value); setFit({ [prop]: v > 0 ? Math.min(v, hi) : prop === 'hWall' ? 0.8 : 0 }); }); // empty = automatic
$('kClear').addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) { K.clear = Math.min(Math.max(v, 0), 10); keysChanged(); } });
$('kSlide').addEventListener('change', (e) => setFit({ slideSign: e.target.value[0] === '+' ? 1 : -1, slide: e.target.value.slice(1) }));

// pointing at the plane: drag a key, or click the plane to move the selected key there
function planePoint(e, z = 0) {
  if (!K.frame) return null;
  const ray = viewer.pickRay(e.clientX, e.clientY).ray.clone().applyMatrix4(K.frame.M);
  const hit = ray.intersectPlane(new THREE.Plane(E.z, -z), new THREE.Vector3());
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
  const p = planePoint(e, k && keyZ(k));
  if (!k || !p || !p.inside) return;
  k.u = p.u; k.v = p.v; K.manual = true;
  keysChanged();
}
function keyPointerUp(e, wasClick) {
  if (K.picking) { if (wasClick && e.target instanceof Node && $('mainWrap').contains(e.target)) pickLimbAt(e); return; }
  if (keyDrag) { viewer.controls.enabled = true; keyDrag = null; refreshKeys(); return; }
  const k = selKey();
  if (wasClick && k && keysActive() && e.target instanceof Node && $('mainWrap').contains(e.target)) {
    const p = planePoint(e, keyZ(k));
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
  clearTimeout(seamTimer);
  const mine = { P: activeP, planes: planes.slice() };
  try {
    const snap = snapshot();
    const oldNames = S.partNames || [];
    const f0 = S.geometry;
    // Every plane works on the pieces the one before left, all in memory: the model only changes if every plane succeeds.
    let parts = geo.partSoups(f0).map((soup, i) => ({ soup, name: oldNames[i] || partName(i + 1), split: false, orig: i }));
    let gNow = f0, keyCount = 0, skipped = 0, uncutN = 0, planesUsed = 0, realKeys = 0, stuck = false;
    const clips = [];
    for (let pi = 0; pi < planes.length; pi++) {
      const P = planes[pi];
      loadPlane(P);
      const tag = planes.length > 1 ? `Plane ${pi + 1}: ` : '';
      busy(planes.length > 1 ? `Cutting plane ${pi + 1} of ${planes.length}…` : 'Cutting and adding keys…');
      await paint();
      if (!gNow) gNow = geo.geometryFromParts(parts.map((p) => p.soup));
      const frame = planeFrame(P);
      sec = sectionFor(gNow, frame); K.plan = null; K.frame = frame;
      if (!sec) { skipped += keys.length; continue; }
      const offNow = new Set(sec.islands.filter((isl) => K.off.has(parts[isl.part]?.orig)).map((isl) => isl.part));
      const planNow = async () => { keys.forEach(deriveKey); const want = hideWants(sec, keys, offNow); if (want.size) { busy(`${tag}Looking for the edge to hide the cut behind…`); await paint(); K.plan = await planHidden(gNow, frame, sec, want, (i) => parts[i].soup); } };
      await planNow();
      keys.forEach(deriveKey); // make sure every key's own settings are up to date
      markClashes();
      const applyKeys = keys.slice();
      if (K.style === 'flat') addFlatMarkers(applyKeys, sec, new Set(sec.islands.filter((isl) => K.off.has(parts[isl.part]?.orig)).map((isl) => isl.part))); // flat cut: no key needed
      const inModel = applyKeys.filter((k) => k.isl >= 0);
      let use = inModel.filter((k) => !K.off.has(parts[sec.islands[k.isl].part]?.orig)); // pieces unticked under “Pieces to cut” are left alone
      if (!use.length) { skipped += applyKeys.length - inModel.length; continue; }
      for (const k of use) if (canHide(k)) { k.home ??= k.isl; const why = K.plan?.get(k.home); if (why && !why.ok) throw new Error(`${tag}${why.reason} (Or untick “Hide the cut” for that piece.)`); }
      if (use.some((k) => k.clash)) throw new Error(`${tag}some keys overlap each other. Move or shrink them first.`);
      if (use.some((k) => k.style === 'plug')) {
        await geo.getManifold();
        if (use.some((k) => k.style === 'plug' && geo.keySolid(keyOpts(), k).thin)) throw new Error(`${tag}a plug & socket piece is too thin once ${f1(K.wall)} mm of skin is kept around it, so the joint would be fragile. Make the skin smaller, move the plane to a thicker spot, or pick another key shape for that piece.`);
      }
      if (use.some((k) => k.style === 'clip' && k.clipWall < 0.3)) throw new Error(`${tag}a clip’s socket would break through the surface. Pick a smaller clip, or move it to a thicker spot.`);
      for (const k of use) if (k.style === 'clip') clips.push({ mat: k.clipFor, soup: geo.transformSoup(geo.keySolid(keyOpts(), k).clip, frame.Minv) });
      skipped += applyKeys.length - inModel.length;
      const o0 = keyOpts(), nUse = use.length, nIsl = sec.islands.length, nKeyed = new Set(use.map((k) => k.home ?? k.isl)).size, nReal = use.filter((k) => k.style !== 'flat').length;
      const count = () => { keyCount += nUse; realKeys += nReal; planesUsed++; uncutN += nIsl - nKeyed; };
      const hidden = use.filter(canHide);
      if (hidden.length) { // pieces with a hidden cut first; the plain ones on this plane follow on what that leaves
        const next = [];
        for (const [i, p] of parts.entries()) {
          const ks = hidden.filter((k) => sec.islands[k.home].part === i);
          if (!ks.length) { next.push(p); continue; }
          const st = storeOf(gNow);
          const r = await heavy.hideCut(st.parts.get(i), frame.M.elements.slice(), o0, ks.map((k) => ({ ...k, seam: null, isl: k.home, from: homePoint(sec.islands[k.home]), hide: hideOpts(k) })), async (m) => { busy(tag + m); await paint(); });
          stuck ||= r.stuck;
          for (const x of r.pieces) next.push({ soup: geo.transformSoup(x.soup, frame.Minv), name: p.name, split: true, orig: p.orig });
        }
        parts = next; gNow = null; K.plan = null;
        use = use.filter((k) => !canHide(k));
        if (!use.length) { count(); continue; }
        gNow = geo.geometryFromParts(parts.map((p) => p.soup));
        sec = sectionFor(gNow, frame);
        use.forEach(deriveKey);
        use = use.filter((k) => k.isl >= 0);
      }
      const keyedIdx = new Set(use.map((k) => k.isl));
      const o = { ...o0, progress: busy, cutIslands: sec.islands.filter((_, i) => keyedIdx.has(i)), uncut: sec.islands.filter((_, i) => !keyedIdx.has(i)) };
      const local = await heavy.splitPartsWithKeys(parts.map((p) => geo.transformSoup(p.soup, frame.M)), o, use);
      const res = local.map((r) => ({ ...r, soup: r.side ? geo.transformSoup(r.soup, frame.Minv) : parts[r.from].soup }));
      parts = res.map((r) => ({ soup: r.soup, name: parts[r.from].name, split: !!r.side || parts[r.from].split, orig: parts[r.from].orig }));
      gNow = null;
      count();
    }
    if (!keyCount) { loadPlane(mine.P); refreshKeys(true); toast(K.off.size ? 'Nothing to cut: tick a piece the plane crosses (under “Pieces to cut”).' : (K.style === 'flat' ? 'Nothing to cut: the plane has to cross the model.' : 'Nothing to cut: the plane has to cross the model (and have a key in the piece).'), true); return; }
    const cutMesh = await heavy.weldParts(parts.map((p) => p.soup));
    pushUndo(snap);
    // Short names: every piece the app named itself (or that was just cut) becomes Part_<number>; names you typed stay.
    // Hidden parts keep their names, so those numbers are taken too.
    const used = new Set([...parts.filter((p) => !p.split && !isAutoName(p.name)).map((p) => p.name), ...S.hidden.map((h) => h.name)]);
    const names = parts.map((p, i) => {
      if (!p.split && !isAutoName(p.name)) return p.name;
      let k = i + 1, nm = partName(k, parts.length);
      while (used.has(nm)) nm = partName(++k, parts.length);
      used.add(nm);
      return nm;
    });
    const taken = new Set([...names, ...S.hidden.map((h) => h.name)]);
    S.hidden = [...S.hidden, ...clips.map((c) => { let i = 1, nm; while (taken.has(nm = `clip_${c.mat}_${String(i).padStart(2, '0')}`)) i++; taken.add(nm); return { name: nm, soup: c.soup }; })]; // hidden, so later cuts leave them alone
    installGeometry(cutMesh);
    S.partNames = names;
    transformAll(new THREE.Matrix4(), true); // re-seat on the bed; all parts move together
    updateInfo(true);
    viewer.frame();
    toast(`Cut done${planesUsed > 1 ? ` with ${planesUsed} planes` : ''}: the model is now ${names.length} parts (${names.join(', ')}) ${realKeys ? `with ${realKeys} key${realKeys === 1 ? '' : 's'}` : 'with flat cuts, no keys'}${skipped ? ` (${skipped} outside the model skipped)` : ''}${uncutN ? `. ${uncutN} section${uncutN === 1 ? '' : 's'} left uncut (unticked, or no key)` : ''}. ${clips.length ? `The ${clips.length === 1 ? 'clip is' : `${clips.length} clips are`} in the Parts box, hidden, and in the export. ` : ''}You can keep cutting: move the plane, place more keys and cut again.${stuck ? ' ⚠ A hidden joint seems to catch on the way out, so check that it slides in before you print: tilt the plane towards the direction it should slide, or make the pocket less deep.' : ''}`, stuck, 10000);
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
    const { soup, warnings } = await heavy.buildFinal(S.geometry, S.analysis.watertight, { items: list, toolGeometry: (i) => logos.toolGeometry(i) }, busy);
    const g = await heavy.weldModel(soup);
    pushUndo(snap);
    for (const it of list) logos.remove(it);
    installGeometry(g);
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
    const res = await heavy.takeWeaponOut(parts[pi], {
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
    await rebuildFromParts(parts, names);
    Wp.A = Wp.B = Wp.axis = null; Wp.spots = [];
    drawWeapon(); syncWeaponUI();
    toast(`Weapon taken out. ${added.map((a) => a.name).join(' and ')} ${added.length === 1 ? 'is' : 'are'} in the Parts box (top right), hidden so you can keep working on the figure; they are in the export ZIP too. The hand now has a round ${Wp.dia} mm hole, and the pin on the weapon is ${(Wp.dia - Wp.fit).toFixed(2)} mm across.${(res.tips || []).length ? '\n' + res.tips.join('\n') : ''}${res.notes.length ? '\n⚠ ' + res.notes.join('\n⚠ ') : ''}`, res.notes.length > 0, 16000);
  } catch (e) {
    console.error(e);
    toast('Taking the weapon out failed: ' + (e.message || e), true, 10000);
  } finally { busy(false); }
}
$('wTake').addEventListener('click', takeWeaponOut);


// ------------------------------------------------------------------ dowels & nuts: holes for your own hardware, and cut-outs
// Click the model to place a dowel hole (stand it on a rod) or a nut (hang it from a bolt or hook). Pink previews show what
// gets cut; a nut slid in from the side also gives back its slot piece (green) as a part to glue in after the nut.
// A 'box' is a square / rectangular hole; a 'shape' is a second file (a display stand, say) used as the cutter.
const Hw = {
  items: [], sel: null, seq: 0, picking: null,
  mode: 'hardware', // which tab the list shows: 'hardware' (dowels & nuts) or 'lego'
  lego: {},
  dowel: { d: 8, gap: 1, depth: 30, through: false },
  nut: { nut: 'M5', gap: 0.2, nutDepth: 5, insert: 'side', plug: true, bolt: 'in', past: 6 },
  box: { w: 10, l: 10, gap: 0.2, depth: 10, through: false, keep: false },
  shape: { gap: 0.2, straight: false, lock: true, keep: false },
  next: null, // the shape waiting for a click: { shape: { name, man, size }, and settings to copy }
};
const HW_NAME = { dowel: 'Dowel', nut: 'Nut', box: 'Square', shape: 'Shape' };
const hwCutout = (h) => h.type === 'box' || h.type === 'shape';
const HW_SPAN = 10; // the position sliders reach this far (mm) either side of the clicked spot
const hwGroup = new THREE.Group();
hwGroup.visible = false;
viewer.scene.add(hwGroup);
const HW_DIRS = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
const HW_SIDE = { '+x': 'the right', '-x': 'the left', '+y': 'the back', '-y': 'the front', '+z': 'the top', '-z': 'the bottom' };
/** The Dowels & nuts tab and the Lego tab share this list, its settings box and its handles; each shows only its own. */
const hwOn = () => cutTab === 'hardware' || cutTab === 'lego';
const hwHere = () => Hw.items.filter((h) => (h.type === 'lego') === (Hw.mode === 'lego'));
const hwSel = () => hwHere().find((h) => h.id === Hw.sel) || null;
/** The direction picked in the list (or straight into the clicked surface), before any tilt. */
const hwBaseDir = (h) => (h.dirMode === 'normal' ? h.n.clone() : new THREE.Vector3(...HW_DIRS[h.dirMode])).normalize();
/** Tilt: the picked direction leaned by tp and tq degrees, towards the two directions across it (as for the joints). */
function hwTiltBasis(h) {
  const w = hwBaseDir(h), u = jtBaseX(w), v = new THREE.Vector3().crossVectors(w, u);
  return { u, v, w };
}
function hwDir(h) {
  if (h.fix) return h.fix.d.clone();
  const { u, v, w } = hwTiltBasis(h), r = Math.PI / 180;
  if (!h.tp && !h.tq) return w;
  return w.addScaledVector(u, Math.tan(h.tp * r)).addScaledVector(v, Math.tan(h.tq * r)).normalize();
}
/** tp/tq from a direction d (picking the nearest list direction again if it has leaned over 80°). */
function hwReadTilt(h, d) {
  let { u, v, w } = hwTiltBasis(h);
  if (d.dot(w) < Math.cos((80 * Math.PI) / 180) * 0.99) {
    h.dirMode = h.dirMode === 'normal' ? 'normal' : nearestAxis(d);
    if (h.dirMode === 'normal') h.n = d.clone();
    ({ u, v, w } = hwTiltBasis(h));
  }
  const k = 180 / Math.PI, dw = d.dot(w);
  h.tp = Math.round(Math.atan2(d.dot(u), dw) * k * 10) / 10;
  h.tq = Math.round(Math.atan2(d.dot(v), dw) * k * 10) / 10;
}
/** The hole's local x before turning: a nut's slot side, or just a direction across a dowel. */
function hwBaseX(h) {
  const d = hwDir(h);
  if (h.type === 'nut') { const o = sideOptions(h).find((o) => o.key === h.sideKey) || sideOptions(h)[0]; if (o) return o.v; }
  return jtBaseX(d);
}
/** Which side of the user's shape goes in first; 'auto' keeps it the way up it is in its file. */
const hwLeadKey = (h) => (h.lead !== 'auto' ? h.lead : h.dirMode === 'normal' ? nearestAxis(h.n) : h.dirMode);
/** The slot side (local x) with the nut turned by h.spin about the bolt. */
const hwSideVec = (h) => h.fix ? h.fix.x.clone() : hwBaseX(h).applyAxisAngle(hwDir(h), ((h.spin || 0) * Math.PI) / 180);
const hwNut = (h) => geo.NUTS[h.nut] || geo.NUTS.M5;
const hwTxt = (h) => h.type === 'lego' ? lgTxt(h) : h.type === 'box' ? `${f1(h.w)} × ${f1(h.l)} mm` : h.type === 'shape' ? hwEsc(h.shape.name) : h.type === 'dowel' ? `${f1(h.d)} mm rod` : `${h.nut} nut`;
const hwEsc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hwHoleTxt = (h) => {
  if (h.type === 'lego') return lgHoleTxt(h);
  if (h.type === 'box') return `${f1(h.w + 2 * h.gap)} × ${f1(h.l + 2 * h.gap)} mm, ${h.through ? 'all the way through' : f1(h.depth) + ' mm deep'}`;
  if (h.type === 'shape') return `${h.size.map((v) => f1(v + 2 * h.gap)).join(' × ')} mm, ${f1(h.sink)} mm in`;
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
  if (h.type === 'lego') Object.assign(sp, lgSpec(h));
  else if (h.type === 'dowel') Object.assign(sp, { d: h.d, depth: h.depth, through: h.through });
  else if (h.type === 'box') Object.assign(sp, { w: h.w, l: h.l, depth: h.depth, through: h.through, keep: h.keep, side: hwSideVec(h).toArray() });
  else if (h.type === 'shape') Object.assign(sp, { shape: h.shape, size: h.size, sink: h.sink, straight: h.straight, keep: h.keep, lead: HW_DIRS[hwLeadKey(h)], side: hwSideVec(h).toArray() });
  else {
    const side = sideOptions(h).length ? hwSideVec(h) : null;
    Object.assign(sp, { nut: h.nut, nutDepth: h.nutDepth, insert: h.insert, plug: h.plug, bolt: h.bolt, past: h.past, side: side ? side.toArray() : null });
    if (h.insert === 'side' && side) sp.slotLen = slotLength(h, side) + 1.5;
  }
  return sp;
}

/**
 * Wall left around a square or own-shape hole: rays straight out from points spread over its sides. A point that is already
 * outside the model means the hole is open there.
 */
function hwCheckCutout(h) {
  const pv = geo.hardwarePreview(hwSpec(h));
  if (!pv) return null; // the boolean engine is still loading; drawHardware calls again when it is there
  const s = pv.cut, d = hwDir(h), deep = h.type === 'box' ? h.depth : h.type === 'lego' ? h.len : h.sink, zMin = Math.min(1, deep * 0.3);
  const grow = h.type === 'shape' ? h.gap : 0; // the preview has no gap
  const nt = s.length / 9, A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), p = new THREE.Vector3();
  const areas = new Float64Array(nt);
  let total = 0;
  const tri = (t) => { A.fromArray(s, t * 9); B.fromArray(s, t * 9 + 3); C.fromArray(s, t * 9 + 6); };
  const normal = () => B.clone().sub(A).cross(C.clone().sub(A));
  for (let t = 0; t < nt; t++) { tri(t); areas[t] = normal().length(); total += areas[t]; }
  let wall = Infinity, ins = 0, open = 0, far = 0, end = 0;
  const probe = (a, b, c, n) => {
    p.set(0, 0, 0).addScaledVector(A, a).addScaledVector(B, b).addScaledVector(C, c);
    if (p.clone().sub(h.P).dot(d) < zMin) return;
    const isEnd = n.dot(d) > 0.9;
    if (isEnd && h.through) return;
    const r = castFrom(p.addScaledVector(n, 1e-3), n);
    if (isEnd) end++;
    if (r && r.inside) { ins++; wall = Math.min(wall, r.dist - grow); } else { open++; if (isEnd) far++; }
  };
  const N = 500, step = total / N;
  let next = step / 2, acc = 0, k = 0;
  for (let t = 0; t < nt; t++) {
    if (areas[t] < 1e-9) continue;
    acc += areas[t];
    if (acc < next && nt > 200) continue;
    tri(t);
    const n = normal().normalize();
    if (nt <= 200) for (const [a, b, c] of [[0.98, 0.01, 0.01], [0.01, 0.98, 0.01], [0.01, 0.01, 0.98]]) probe(a, b, c, n); // near the corners
    for (; next <= acc; next += step, k++) {
      let u = (k * 0.7548776662) % 1, v = (k * 0.5698402910) % 1; // evenly spread over the triangle
      if (u + v > 1) { u = 1 - u; v = 1 - v; }
      probe(1 - u - v, u, v, n);
    }
  }
  if (!ins) return { wall: null, outside: true };
  return { wall: open ? Math.min(0, wall) : wall, outFar: !h.through && end > 0 && far > end * 0.5, fit: null };
}

/** Wall left around the hole, and the biggest rod / nut that would fit there. */
function hwCheck(h) {
  if (h.type === 'lego') return lgCheck(h);
  if (hwCutout(h)) return hwCheckCutout(h);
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
  if (hwOn() && S.geometry) setSeeThrough(true);
  if (!S.geometry || !Hw.items.length) { viewer.requestRender(); return; }
  if (!geo.manifoldReady()) { geo.getManifold().then(() => hwChanged()); return; }
  const mat = (c, o) => new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: o, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
  for (const h of hwHere()) {
    const pv = geo.hardwarePreview(hwSpec(h));
    if (!pv) continue;
    const on = h.id === Hw.sel;
    const add = (soup, color, op, order) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(soup, 3));
      const m = new THREE.Mesh(g, mat(color, op));
      m.renderOrder = order; hwGroup.add(m);
      if (soup.length > 9 * 40000) return; // a very fine shape: finding its edges would make dragging slow
      const e = new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), new THREE.LineBasicMaterial({ color, transparent: true, opacity: on ? 0.9 : 0.5, depthTest: false }));
      e.renderOrder = order + 1; hwGroup.add(e);
    };
    if (pv.add) add(pv.add, 0x4da3ff, on ? 0.5 : 0.3, 18);
    if (pv.cut) add(pv.cut, on ? 0xff4fd8 : 0xb04a9c, on ? 0.35 : 0.2, 20);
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
  const ul = $('hwList'), items = hwHere();
  for (const c of [...ul.children]) if (c !== hwPropsLi) c.remove();
  hwPropsLi.hidden = !hwSel();
  if (!items.length) {
    const li = document.createElement('li'); li.className = 'empty';
    li.textContent = Hw.mode === 'lego' ? 'No Lego yet. Press a button above, then click the model.' : 'No holes yet. Press a button above, then click the model.';
    ul.insertBefore(li, hwPropsLi);
  }
  const selIdx = items.findIndex((h) => h.id === Hw.sel);
  items.forEach((h, i) => {
    const li = document.createElement('li');
    const on = h.id === Hw.sel;
    li.className = 'krow' + (on ? ' sel' : '');
    li.innerHTML = `<span class="car">${on ? '▾' : '▸'}</span><span class="nm">${h.type === 'lego' ? lgName(h) : h.type === 'box' && h.w !== h.l ? 'Rectangle' : HW_NAME[h.type]} ${i + 1} <small>${hwTxt(h)}</small></span><span class="sz">${h.type === 'lego' ? lgShort(h) : h.type === 'shape' ? f1(h.sink) + ' in' : h.type !== 'nut' ? (h.through ? 'through' : f1(h.depth) + ' deep') : (h.insert === 'side' ? 'side slot' : 'straight')}</span>${h.warn ? `<span class="warn" title="${h.warn}">⚠</span>` : ''}`;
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
    $('hwBoxRows').hidden = h.type !== 'box';
    $('hwShapeRows').hidden = h.type !== 'shape';
    $('hwKeepRow').hidden = !hwCutout(h);
    $('lgRows').hidden = h.type !== 'lego';
    if (hwCutout(h)) $('hwKeep').checked = h.keep;
    if (h.type === 'lego') lgSync(h, set);
    else if (h.type === 'dowel') {
      set('hwD', h.d); set('hwDGap', h.gap); set('hwDepth', h.depth);
      $('hwDSel').value = geo.DOWELS.includes(h.d) ? String(h.d) : 'other';
      $('hwThrough').checked = h.through;
      $('hwDepth').disabled = h.through;
    } else if (h.type === 'box') {
      set('hwBW', h.w); set('hwBL', h.l); set('hwBGap', h.gap); set('hwBDepth', h.depth);
      $('hwBThrough').checked = h.through;
      $('hwBDepth').disabled = h.through;
    } else if (h.type === 'shape') {
      $('hwShName').textContent = h.shape.name;
      ['hwSX', 'hwSY', 'hwSZ'].forEach((id, i) => set(id, +h.size[i].toFixed(2)));
      set('hwSink', h.sink); set('hwSGap', h.gap);
      $('hwSLock').checked = h.lock; $('hwLead').value = h.lead; $('hwStraight').value = h.straight ? '1' : '0';
      $('hwSFile').disabled = h.size.every((v, i) => Math.abs(v - h.shape.size[i]) < 0.005);
      $('hwUnder').hidden = h.straight || !geo.shapeUndercut(hwSpec(h));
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
    for (const o of $('hwDir').options) { o.dataset.in ??= o.textContent; o.textContent = h.way === 'out' && o.value !== 'normal' ? `Sticks out ${LG_OUT[o.value]}` : o.dataset.in; }
    $('hwDir').value = h.dirMode;
    hwEnsure(h);
    for (const ax of ['x', 'y', 'z']) {
      const id = 'hwP' + ax, r = $(id + 'R');
      set(id, h.P[ax].toFixed(2));
      r.min = (h.P0[ax] - HW_SPAN).toFixed(2); r.max = (h.P0[ax] + HW_SPAN).toFixed(2);
      if (document.activeElement !== r) r.value = h.P[ax];
    }
    for (const [id, v] of [['hwTP', h.tp], ['hwTQ', h.tq], ['hwSpin', h.spin]]) {
      set(id, +(+v).toFixed(1));
      if (document.activeElement !== $(id + 'R')) $(id + 'R').value = v;
    }
    const tb = hwTiltBasis(h);
    $('hwTPLabel').textContent = `Tilt towards ${jtAxisName(tb.u)} (°)`;
    $('hwTQLabel').textContent = `Tilt towards ${jtAxisName(tb.v)} (°)`;
    $('hwSpinRows').hidden = h.type === 'dowel' || h.kind === 'pin' || h.kind === 'bar';
    $('hwSpinLabel').textContent = h.type === 'nut' ? 'Nut turned (°)' : 'Turned (°)';
    const off = h.P.distanceTo(h.P0), lean = Math.hypot(h.tp, h.tq);
    $('hwPosSum').textContent = (off < 0.005 ? 'where you clicked' : `${off.toFixed(2)} mm from the click`) + (lean > 0.05 ? ' · tilted' : '') + (h.type !== 'dowel' && Math.abs(h.spin) > 0.05 ? ' · turned' : '');
    $('hwSize').textContent = hwHoleTxt(h);
    const w = $('hwWall');
    $('hwWallLbl').textContent = 'Thinnest wall around it';
    if (h.type === 'lego' && lgResult(h, ck, w)) { /* told there */ }
    else if (!ck && hwCutout(h)) w.textContent = '–';
    else if (!ck || ck.outside) { w.textContent = 'not inside the model: move it'; h.warn = 'This hole isn’t inside the model.'; }
    else {
      const thin = ck.wall < 1.2;
      w.textContent = `${f1(Math.max(ck.wall, 0))} mm${ck.wall <= 0 ? (hwCutout(h) ? ' · open at the side' : ' · breaks through the side') : thin ? ' · too thin' : ''}`;
      if (ck.wall <= 0) h.warn = 'The hole breaks out through the side of the model here.';
      else if (thin) h.warn = 'The wall around this hole is very thin.';
      if (ck.outFar) h.warn = (h.warn ? h.warn + ' ' : '') + 'The hole comes out the far side: make it shorter' + (h.type === 'shape' ? '.' : ', or tick “all the way through”.');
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
  document.querySelectorAll('[data-lg]').forEach((b) => b.classList.toggle('active', Hw.picking === 'lego' && Hw.next?.kind === b.dataset.lg));
  $('hwAddDowel').classList.toggle('active', Hw.picking === 'dowel');
  $('hwAddNut').classList.toggle('active', Hw.picking === 'nut');
  $('hwAddBox').classList.toggle('active', Hw.picking === 'box');
  $('hwAddShape').classList.toggle('active', Hw.picking === 'shape');
  $('hwMove').classList.toggle('active', Hw.picking === 'move');
  const n = hwHere().length;
  $('hwCut').disabled = !S.geometry || !n;
  $('hwCut').textContent = Hw.mode === 'lego' ? (n > 1 ? `Make the ${n} Lego connections` : 'Make the Lego connection') : n > 1 ? `Cut the ${n} holes` : 'Cut the hole';
  renderHwList();
}
const hwChanged = () => { syncHwUI(); drawHardware(); hwGizSync(); };
/** Holes made before fine-tuning existed get its fields. */
function hwEnsure(h) {
  if (!h.P0) h.P0 = h.P.clone();
  h.tp ??= 0; h.tq ??= 0; h.spin ??= 0;
}

function hwReset() { Hw.items = []; Hw.sel = null; Lg.done = null; if (Hw.picking) setHwPick(null); hwChanged(); }
function hwTransform(M) {
  for (const h of Hw.items) { h.P.applyMatrix4(M); h.P0?.applyMatrix4(M); h.n.transformDirection(M); h.fix?.d.transformDirection(M); h.fix?.x.transformDirection(M); if (h.auto) lgFit(h); }
  hwChanged();
}
function hwDelete(h) { Hw.items = Hw.items.filter((x) => x !== h); if (Hw.sel === h.id) Hw.sel = null; hwChanged(); }

function setHwPick(which) {
  Hw.picking = which;
  const banner = $('placeBanner');
  if (which) {
    if (banner.dataset.oldH === undefined) banner.dataset.oldH = banner.textContent;
    banner.textContent = which === 'lego' ? `Click the model where the ${lgName(Hw.next).toLowerCase()} ${Hw.next.kind === 'stud' && Hw.next.way === 'in' ? 'go' : 'goes'} · Esc to cancel` : which === 'dowel' ? 'Click the model where the rod goes in · Esc to cancel' : which === 'nut' ? 'Click the model where the bolt goes in · Esc to cancel' : which === 'box' ? 'Click the model where the square hole goes in · Esc to cancel' : which === 'shape' ? `Click the model where ${Hw.next.shape.name} goes in · Esc to cancel` : 'Click the model to move the hole there · Esc to cancel';
  } else if (banner.dataset.oldH !== undefined) { banner.textContent = banner.dataset.oldH; delete banner.dataset.oldH; }
  banner.hidden = !which;
  viewer.el.main.style.cursor = which ? 'crosshair' : '';
  syncHwUI();
  hwGizSync();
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
    if (h) { h.P = hit.point.clone(); h.P0 = h.P.clone(); h.n = n; h.part = part; if (h.dirMode !== 'normal') h.dirMode = nearestAxis(n); h.tp = 0; h.tq = 0; h.sideKey = null; if (h.type === 'lego') lgPlace(h, false); }
    setHwPick(null); hwChanged();
    return;
  }
  const h = { id: ++Hw.seq, type: which, P: hit.point.clone(), P0: hit.point.clone(), n, part, dirMode: nearestAxis(n), tp: 0, tq: 0, spin: 0, sideKey: null, ...structuredClone(Hw[which]) };
  if (which === 'shape') {
    const { shape, like } = Hw.next;
    Object.assign(h, { shape, size: like ? like.size.slice() : shape.size.slice(), lead: like ? like.lead : 'auto', sink: 1 });
    // to begin with: as deep as the shape is tall, but no deeper than the middle of the model there
    const d = hwDir(h), far = castFrom(h.P.clone().addScaledVector(d, 0.01), d);
    h.sink = like ? like.sink : Math.max(0.5, Math.round(Math.min(geo.shapeHeight({ size: h.size, lead: HW_DIRS[hwLeadKey(h)] }), far?.inside ? far.dist / 2 : Infinity) * 10) / 10);
  }
  if (which === 'lego') { Object.assign(h, structuredClone(Hw.next)); lgPlace(h, true); }
  Hw.items.push(h);
  Hw.sel = h.id;
  setHwPick(null);
  if (h.type === 'nut') h.sideKey = bestSide(h);
  hwChanged();
  const ck = hwCheck(h);
  if (!ck) return;
  if (h.type === 'lego') { const say = lgAdvice(h, ck); if (say) toast(say, true, 9000); return; }
  if (ck.outside) toast('That spot doesn’t lead into the model in this direction. Pick another direction, or click somewhere else.', true, 6000);
  else if (ck.wall < 1.2 && ck.fit != null) toast(`Only ${f1(Math.max(ck.wall, 0))} mm of wall is left around it here. ${h.type === 'dowel' ? `A ${ck.fit} mm rod would fit.` : `An ${ck.fit} nut would fit.`} Press “Centre it” to move it into the middle, or use the smaller size.`, true, 8000);
}

/** Move the hole sideways to the middle of that bit of the model (where it is a few mm in). */
function hwCentre(h) {
  if (h.cover === 'base') { h.auto = true; lgFit(h); hwChanged(); return; }
  const d = hwDir(h);
  const depth = h.type === 'dowel' ? Math.min(h.through ? 10 : h.depth / 2, 10) : h.type === 'box' ? Math.min(h.through ? 10 : h.depth / 2, 10) : h.type === 'lego' ? (h.way === 'in' && h.kind !== 'stud' ? Math.min(h.len / 2, 10) : 1) : h.type === 'shape' ? Math.min(h.sink / 2, 10) : h.nutDepth + hwNut(h).m / 2;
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
$('hwAddBox').addEventListener('click', () => { if (S.geometry) setHwPick(Hw.picking === 'box' ? null : 'box'); });
$('hwAddShape').addEventListener('click', () => {
  if (!S.geometry) return;
  if (Hw.picking === 'shape') setHwPick(null); else $('hwShapeInput').click();
});
$('hwShapeInput').addEventListener('change', async (e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) await hwLoadShape(fs); });
$('hwShapeAgain').addEventListener('click', () => { const h = hwSel(); if (h?.type === 'shape') { Hw.next = { shape: h.shape, like: h }; setHwPick('shape'); } });
/** Read a second file as a cutter. The open model is left alone. */
async function hwLoadShape(files) {
  const file = files.find((f) => ACCEPTED.includes(extOf(f.name)));
  if (!file) { toast(`Can’t open “${files[0].name}” as a shape. Use a 3D file such as STL, STEP, 3MF or OBJ.`, true); return; }
  setHwPick(null);
  busy(`Reading ${file.name}…`);
  await paint();
  try {
    const r = await loadAny(file, files.filter((f) => f !== file));
    const k = UNIT_MM[r.units];
    let soup = r.soup, note = '';
    if (k !== 1) for (let i = 0; i < soup.length; i++) soup[i] *= k;
    if (r.yUp) soup = geo.transformSoup(soup, new THREE.Matrix4().makeRotationX(Math.PI / 2));
    let shape;
    try { shape = await geo.shapeFromSoup(soup); } catch (e1) { // open or untidy mesh: mend it, then as a last resort rebuild it
      busy(`Repairing ${file.name}…`);
      await paint();
      const { geometry } = await heavy.repairGeometry(geo.geometryFromSoup(soup.slice()));
      note = ' It had holes or loose edges, so it was repaired first: check the pink shape.';
      try { shape = await geo.shapeFromSoup(geo.soupFromGeometry(geometry)); } catch (e2) {
        try { shape = await geo.shapeFromSoup(geo.soupFromGeometry(await heavy.rebuildSolid(geometry))); } catch (e3) {
          console.error(e1, e2, e3);
          throw new Error(`${file.name} isn’t a closed solid and couldn’t be repaired, so it can’t be used to cut. Open it as a model, press Repair model, export it and pick that file.`);
        }
        note = ' It was too open to mend, so it was rebuilt: fine detail is smoothed. Check the pink shape.';
      }
    }
    shape.name = file.name;
    Hw.next = { shape };
    setHwPick('shape');
    const big = Math.max(...shape.size), odd = big < 2 || big > 1000;
    toast(`${file.name} is ${shape.size.map(f1).join(' × ')} mm. Click the model where it goes in, then set its real size.${odd ? ' That size looks odd: measure the real thing and type it in.' : ''}${note}`, !!note || odd, 9000);
  } catch (e) {
    console.error(e);
    toast(e.message || String(e), true, 10000);
  } finally { busy(false); }
}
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
  if (h.type === 'lego') Object.assign(lgMem(h), props);
  for (const k of Object.keys(props)) if (k in Hw[h.type]) Hw[h.type][k] = props[k];
  hwChanged();
}
const hwNum = (id, prop, lo, hi) => $(id).addEventListener('input', (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v)) hwSet({ [prop]: Math.min(Math.max(v, lo), hi) });
});
hwNum('hwD', 'd', 1, 60); hwNum('hwDGap', 'gap', 0, 5); hwNum('hwDepth', 'depth', 1, 2000);
hwNum('hwBW', 'w', 0.5, 1000); hwNum('hwBL', 'l', 0.5, 1000); hwNum('hwBGap', 'gap', 0, 5); hwNum('hwBDepth', 'depth', 0.1, 2000);
$('hwBThrough').addEventListener('change', (e) => hwSet({ through: e.target.checked }));
hwNum('hwSink', 'sink', 0.1, 2000); hwNum('hwSGap', 'gap', 0, 5);
['hwSX', 'hwSY', 'hwSZ'].forEach((id, i) => $(id).addEventListener('input', (e) => {
  const h = hwSel(), v = parseFloat(e.target.value);
  if (h?.type !== 'shape' || !(v > 0)) return;
  const to = Math.min(Math.max(v, 0.1), 2000);
  hwSet({ size: h.lock ? h.size.map((o, j) => (j === i ? to : (h.size[j] * to) / h.size[i])) : h.size.map((o, j) => (j === i ? to : o)) });
}));
$('hwSLock').addEventListener('change', (e) => hwSet({ lock: e.target.checked }));
$('hwSFile').addEventListener('click', () => { const h = hwSel(); if (h?.type === 'shape') hwSet({ size: h.shape.size.slice() }); });
$('hwLead').addEventListener('change', (e) => hwSet({ lead: e.target.value }));
$('hwStraight').addEventListener('change', (e) => hwSet({ straight: e.target.value === '1' }));
$('hwKeep').addEventListener('change', (e) => hwSet({ keep: e.target.checked }));
hwNum('hwNGap', 'gap', 0, 2); hwNum('hwNDepth', 'nutDepth', 0, 500); hwNum('hwPast', 'past', 0, 500);
$('hwDSel').addEventListener('change', (e) => { if (e.target.value !== 'other') hwSet({ d: parseFloat(e.target.value) }); else $('hwD').focus(); });
$('hwThrough').addEventListener('change', (e) => hwSet({ through: e.target.checked }));
$('hwNut').addEventListener('change', (e) => hwSet({ nut: e.target.value }));
$('hwInsert').addEventListener('change', (e) => hwSet({ insert: e.target.value }));
$('hwBolt').addEventListener('change', (e) => hwSet({ bolt: e.target.value }));
$('hwPlug').addEventListener('change', (e) => hwSet({ plug: e.target.checked }));
$('hwSide').addEventListener('change', (e) => { const h = hwSel(); if (h) { h.sideKey = e.target.value; hwChanged(); } });
$('hwDir').addEventListener('change', (e) => { const h = hwSel(); if (h) { h.dirMode = e.target.value; h.tp = 0; h.tq = 0; h.sideKey = null; hwChanged(); } });
// Fine-tune: type a number, drag the slider (±HW_SPAN mm around the clicked spot), − / + by the chosen step, or the handles
let hwStep = 0.1, hwStepDeg = 0.5;
function hwMoveTo(ax, v) {
  const h = hwSel();
  if (!h || !Number.isFinite(v)) return;
  hwEnsure(h);
  if (ax === 'spin') h.spin = Math.round((((v + 180) % 360 + 360) % 360 - 180) * 100) / 100;
  else if (ax === 'tp' || ax === 'tq') h[ax] = Math.round(Math.min(80, Math.max(-80, v)) * 100) / 100;
  else { h.P[ax] = Math.round(v * 100) / 100; if (h.auto && Math.abs(hwDir(h)[ax]) < 0.9) h.auto = false; }
  if (ax === 'spin') h.auto = false;
  hwChanged();
}
for (const [ax, key] of [['TP', 'tp'], ['TQ', 'tq'], ['Spin', 'spin'], ['Px', 'x'], ['Py', 'y'], ['Pz', 'z']]) {
  $('hw' + ax).addEventListener('input', (e) => hwMoveTo(key, parseFloat(e.target.value)));
  $('hw' + ax).addEventListener('change', () => syncHwUI());
  $('hw' + ax + 'R').addEventListener('input', (e) => hwMoveTo(key, parseFloat(e.target.value)));
}
document.querySelectorAll('[data-hn]').forEach((b) => {
  let t = 0;
  const go = () => {
    const h = hwSel(), k = b.dataset.hn;
    if (!h) return;
    hwEnsure(h);
    const deg = k === 'tp' || k === 'tq' || k === 'spin';
    hwMoveTo(k, (deg ? h[k] : h.P[k]) + +b.dataset.d * (deg ? hwStepDeg : hwStep));
  };
  const stop = () => { clearTimeout(t); clearInterval(t); t = 0; };
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    go(); stop();
    t = setTimeout(() => { t = setInterval(go, 90); }, 380);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
  b.addEventListener('click', (e) => { if (e.detail === 0) go(); }); // keyboard
});
document.querySelectorAll('.hwStep button').forEach((b) => b.addEventListener('click', () => {
  hwStep = +b.dataset.js; hwStepDeg = +b.dataset.jd;
  document.querySelectorAll('.hwStep button').forEach((x) => x.classList.toggle('on', x === b));
}));
$('hwPosBack').addEventListener('click', () => { const h = hwSel(); if (h?.P0) { h.P.copy(h.P0); hwChanged(); } });
$('hwTiltBack').addEventListener('click', () => { const h = hwSel(); if (h) { h.tp = 0; h.tq = 0; h.spin = 0; hwChanged(); } });

// Handles in the 3D view (three.js TransformControls): arrows move the hole, rings turn it.
const hwGiz = { mode: 'translate', dragging: false, raf: 0, obj: new THREE.Object3D() };
viewer.scene.add(hwGiz.obj);
hwGiz.tc = new TransformControls(viewer.mainCam, viewer.el.main);
hwGiz.tc.setSize(0.8);
hwGiz.helper = hwGiz.tc.getHelper();
hwGiz.helper.visible = false;
viewer.scene.add(hwGiz.helper);
hwGiz.tc.addEventListener('change', () => viewer.requestRender());
hwGiz.tc.addEventListener('dragging-changed', (e) => {
  hwGiz.dragging = e.value;
  viewer.controls.enabled = !e.value;
  if (!e.value) hwChanged(); // settle: full update once let go
});
hwGiz.tc.addEventListener('objectChange', () => {
  const h = hwSel();
  if (!h) return;
  hwEnsure(h);
  const o = hwGiz.obj;
  h.auto = false;
  if (hwGiz.tc.mode === 'translate') h.P.set(...['x', 'y', 'z'].map((a) => Math.round(o.position[a] * 100) / 100));
  else {
    o.updateMatrix();
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
    o.matrix.extractBasis(X, Y, Z);
    const mode = h.dirMode, lead = h.type === 'shape' ? hwLeadKey(h) : null;
    hwReadTilt(h, Z.normalize());
    if (lead && h.dirMode !== mode) h.lead = lead; // leaned past 80°: the same side still goes in first
    if (h.type !== 'dowel') { // the turn about the bolt, from where the slot side would be with no turn
      const z = hwDir(h), bx = hwBaseX(h);
      X.addScaledVector(z, -X.dot(z)).normalize();
      h.spin = Math.round((Math.atan2(new THREE.Vector3().crossVectors(bx, X).dot(z), bx.dot(X)) * 180) / Math.PI * 10) / 10;
    }
  }
  if (hwGiz.raf) return; // the slow parts at most once a frame
  hwGiz.raf = requestAnimationFrame(() => { hwGiz.raf = 0; syncHwUI(); drawHardware(); });
});
/** Put the handles on the selected hole (or hide them). */
function hwGizSync() {
  const h = hwSel(), tc = hwGiz.tc;
  const on = !!h && hwOn() && hwGiz.mode !== 'off' && !Hw.picking && !!S.geometry;
  if (!on) { if (tc.object) tc.detach(); hwGiz.helper.visible = false; viewer.requestRender(); return; }
  tc.setMode(hwGiz.mode);
  tc.setSpace(hwGiz.mode === 'rotate' ? 'local' : 'world');
  if (!hwGiz.dragging) {
    hwEnsure(h);
    const z = hwDir(h), x = h.type !== 'dowel' ? hwSideVec(h) : jtBaseX(z);
    x.addScaledVector(z, -x.dot(z)).normalize();
    new THREE.Matrix4().makeBasis(x, new THREE.Vector3().crossVectors(z, x), z).setPosition(h.P)
      .decompose(hwGiz.obj.position, hwGiz.obj.quaternion, new THREE.Vector3());
    hwGiz.obj.updateMatrixWorld(true);
  }
  if (tc.object !== hwGiz.obj) tc.attach(hwGiz.obj);
  hwGiz.helper.visible = true;
  viewer.requestRender();
}
document.querySelectorAll('.hwGiz button').forEach((b) => b.addEventListener('click', () => {
  hwGiz.mode = b.dataset.g;
  document.querySelectorAll('.hwGiz button').forEach((x) => x.classList.toggle('on', x === b));
  hwGizSync();
}));
$('hwFit').addEventListener('click', (e) => {
  const h = hwSel(), f = e.currentTarget.dataset.fit;
  if (h) hwSet(h.type === 'dowel' ? { d: parseFloat(f) } : { nut: f });
});
$('hwUndo').addEventListener('click', () => undo());

async function cutHardwareHoles() {
  const items = hwHere(), isLego = Hw.mode === 'lego';
  if (!S.geometry || !items.length) return;
  if (bodyDims().length() < 15) { toast('This model is only a few millimetres across. Set its real size first (Size boxes at the top): the sizes here are real millimetres.', true, 8000); return; }
  const bad = items.filter((h) => { const ck = hwCheck(h); return !ck || ck.outside || (ck.wall <= 0 && h.type !== 'shape' && h.kind !== 'block'); }); // a stand is often wider than the foot it goes in
  if (bad.length) {
    const go = await askUser(`${bad.length === 1 ? (isLego ? 'One of these breaks' : 'One hole breaks') : bad.length + (isLego ? ' of these break' : ' holes break')} out through the side of the model, or ${bad.length === 1 ? 'isn’t' : 'aren’t'} inside it (marked ⚠). Cut anyway?`, 'Cut anyway', 'Cancel');
    if (!go) return;
  }
  const parts = geo.partSoups(S.geometry);
  let names = visNames();
  busy(isLego ? 'Making the Lego connections…' : 'Cutting the holes…');
  await paint();
  try {
    const snap = { ...snapshot(), holes: Hw.items.map(hwCopy) };
    const before = isLego ? lgBefore(items) : null;
    const specs = items.map(hwSpec);
    const res = await heavy.cutHardware(parts, specs, async (m) => { busy(m); await paint(); });
    if (!S.partNames && parts.length === 1) names = [(S.name || 'model').replace(/\.[^.]+$/, '')];
    const taken = new Set([...names, ...S.hidden.map((h) => h.name)]);
    const plugNames = res.plugs.map((p) => { const base = specs[p.item].type === 'nut' ? 'slot_piece_' : 'cut_piece_'; let i = 1; while (taken.has(base + String(i).padStart(2, '0'))) i++; const nm = base + String(i).padStart(2, '0'); taken.add(nm); return nm; });
    const slots = plugNames.filter((n) => n.startsWith('slot_')), kept = plugNames.filter((n) => n.startsWith('cut_'));
    pushUndo(snap);
    busy('Building the model…');
    await paint();
    await rebuildFromParts([...res.parts, ...res.plugs.map((p) => p.soup)], [...names, ...plugNames]);
    const what = [['dowel', 'dowel hole'], ['nut', 'nut pocket'], ['box', 'square hole'], ['shape', 'shape cut-out'], ['lego', 'Lego connection']]
      .map(([t, nm]) => { const n = specs.filter((s) => s.type === t).length; return n ? `${n} ${nm}${n === 1 ? '' : 's'}` : ''; }).filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');
    if (before) Lg.done = { ...before, geometry: S.geometry };
    Hw.items = Hw.items.filter((h) => !items.includes(h)); Hw.sel = null;
    hwChanged();
    toast(`${isLego ? 'Made' : 'Cut'} ${what}.${isLego ? ' If you resize the model now, the Lego is made again at its real size.' : ''}${slots.length ? ` The slot piece${slots.length === 1 ? ' is' : 's are'} now ${slots.length === 1 ? 'a part' : 'parts'} of ${slots.length === 1 ? 'its' : 'their'} own (${slots.join(', ')}): slide the nut in, then the piece, and glue it.` : ''}${kept.length ? ` Kept what came out as ${kept.join(', ')}.` : ''}${res.notes.length ? '\n⚠ ' + res.notes.join('\n⚠ ') : ''}`, res.notes.length > 0, 12000);
  } catch (e) {
    console.error(e);
    toast((isLego ? 'Making the Lego connections failed: ' : 'Cutting the holes failed: ') + (e.message || e), true, 10000);
  } finally { busy(false); }
}
$('hwCut').addEventListener('click', cutHardwareHoles);

// ------------------------------------------------------------------ Lego: holes, sockets, axles, pins and studs at the real bricks' size
// The items live in the same list as the dowels and nuts (type 'lego'), so moving, turning and the handles are shared.
// Lg.done remembers the model as it was before its Lego was cut, so a resize can cut the Lego again at its real size.
const Lg = { sys: 'lego', way: 'in', mem: {}, done: null };
const LG_NAME = {
  in: { axle: 'Axle hole', pin: 'Pin hole', bar: 'Bar hole', stud: 'Stud sockets', block: 'Brick pocket' },
  out: { axle: 'Axle', pin: 'Pin', bar: 'Bar', stud: 'Studs', block: 'Plate' },
};
const LG_ADD = {
  in: {
    axle: ['+ Axle hole (cross)', 'A cross-shaped hole for a Technic axle. It can’t turn, and it slides: the best one for resin.'],
    pin: ['+ Pin hole (round)', 'A round hole for a Technic pin. Your real Lego pin clicks into it.'],
    bar: ['+ Bar hole', 'A hole for the thin round bars that minifigures hold (3.2 mm). Tick “all the way through” for a hand holding a bar.'],
    stud: ['+ Stand on studs', 'Turns the bottom of the feet into Lego, so the model stands straight on a baseplate'],
    block: ['+ Brick, plate or beam', 'A pocket the size of a whole Lego piece, for a hand or a back to hold'],
  },
  out: {
    axle: ['+ Axle (cross)', 'A printed cross axle on the model that slides into a Technic axle hole'],
    pin: ['+ Pin (round)', 'A printed round pin on the model that goes into a Technic beam'],
    bar: ['+ Bar', 'A printed 3.2 mm bar on the model, for Lego clips and hands'],
    stud: ['+ Studs on top', 'Studs on the model, so Lego bricks press onto it'],
    block: ['+ Plate under it', 'A Lego plate or brick joined to the model, open underneath, that presses onto studs. Good for small feet.'],
  },
};
const LG_OUT = { '+z': 'at the bottom', '-z': 'at the top', '+x': 'to the left', '-x': 'to the right', '+y': 'at the front', '-y': 'at the back' };
const lgSysOf = (h) => lego.SYSTEMS[h.sys];
const lgRod = (h) => h.kind === 'axle' || h.kind === 'pin' || h.kind === 'bar';
const lgBlockName = { plate: 'Plate', brick: 'Brick', beam: 'Beam' };
const lgName = (h) => (h.sys === 'duplo' ? 'Duplo ' : '') + (h.kind === 'block' ? (h.way === 'in' ? `${lgBlockName[h.block]} pocket` : lgBlockName[h.block]) : LG_NAME[h.way][h.kind]);
const lgGridTxt = (h) => (h.kind === 'block' && h.block === 'beam' ? `${h.nx} long` : `${h.nx} × ${h.ny}`);
const lgTxt = (h) => (lgRod(h) ? (h.way === 'out' && h.click ? 'click, FDM' : '') : h.cover === 'base' && h.way === 'in' && h.kind === 'stud' ? 'whole base' : lgGridTxt(h));
const lgShort = (h) => (lgRod(h) ? (h.way === 'in' ? (h.through ? 'through' : f1(h.len) + ' deep') : f1(h.len) + ' long') : h.kind === 'stud' && h.cover === 'base' ? `${lgStuds(h).whole} studs` : '');
const lgIsBase = (h) => h.type === 'lego' && h.kind === 'stud' && h.way === 'in' && h.cover === 'base';
/** What was last used for this kind of piece, so the next one starts the same. */
const lgMem = (h) => (Lg.mem[`${h.sys}-${h.way}-${h.kind}`] ??= {});
function lgHoleTxt(h) {
  const S1 = lgSysOf(h), s = h.way === 'in' ? 1 : -1, w = (v) => f1(v + 2 * s * h.gap);
  if (h.kind === 'axle') return `cross ${w(lego.AXLE.d)} mm across, arms ${w(lego.AXLE.t)} mm`;
  if (lgRod(h)) return `⌀${w(h.kind === 'bar' ? lego.BAR : lego.PIN.d)} mm`;
  if (h.kind === 'stud') return h.way === 'in' ? `sockets ⌀${w(S1.d)} mm, ${S1.pitch} mm apart` : `studs ⌀${w(S1.d)} mm, ${S1.pitch} mm apart`;
  const g = h.way === 'in' ? h.gap : 0;
  return `${f1(h.nx * S1.pitch - S1.clr + 2 * g)} × ${f1(h.ny * S1.pitch - S1.clr + 2 * g)} × ${f1(lego.blockHeight(h) + (h.pose === 'end' ? 2 * g : 0))} mm`;
}

/** Everything lego.legoSolids needs beyond the place and direction. */
function lgSpec(h) {
  const { kind, way, sys, len, through, base, click, cover, nx, ny, style, flat, block, pose } = h;
  const sp = { kind, way, sys, len, through, base, click, cover, nx, ny, style, flat, block, pose, side: hwSideVec(h).toArray() };
  if (lgIsBase(h)) sp.studs = lgStuds(h).studs;
  if (way === 'out' && S.mesh) { // how far it is rooted in the model: 3 mm, less where the model is thin
    const d = hwDir(h), r = castFrom(h.P.clone().addScaledVector(d, 0.01), d);
    sp.root = r?.inside ? Math.max(0.5, Math.min(3, r.dist * 0.6)) : 3;
  }
  return sp;
}

/** Is p inside the model? Models are often many shells pushed into each other, so count the ways out against the ways in. */
const lgRay = new THREE.Raycaster();
function lgInside(p, d) {
  const r = castFrom(p, d);
  if (!r || r.inside) return !!r;
  lgRay.set(p, d);
  let n = 0;
  for (const hit of lgRay.intersectObject(S.mesh, false)) n += hit.face.normal.dot(d) > 0 ? 1 : -1;
  return n > 0;
}
/** Is the point at (x, y) across and z along the hole's own directions inside the model? */
function lgProbe(h) {
  const d = hwDir(h), x = hwSideVec(h), y = new THREE.Vector3().crossVectors(d, x), p = new THREE.Vector3();
  return (u, v, z) => lgInside(p.copy(h.P).addScaledVector(x, u).addScaledVector(y, v).addScaledVector(d, z), d);
}
/** The box (across, in the hole's own directions) around the part of the model at the height the studs reach, and its lowest point. */
function lgFootprint(h, up = lgSysOf(h).h + 0.5) {
  const d = hwDir(h), x = hwSideVec(h), y = new THREE.Vector3().crossVectors(d, x), a = S.geometry.attributes.position.array;
  const pd = h.P.dot(d), px = h.P.dot(x), py = h.P.dot(y), b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, low: Infinity };
  for (let i = 0; i < a.length; i += 3) {
    const z = a[i] * d.x + a[i + 1] * d.y + a[i + 2] * d.z - pd;
    if (z < b.low) b.low = z;
    if (z > up) continue;
    const u = a[i] * x.x + a[i + 1] * x.y + a[i + 2] * x.z - px, v = a[i] * y.x + a[i + 1] * y.y + a[i + 2] * y.z - py;
    if (u < b.x0) b.x0 = u; if (u > b.x1) b.x1 = u; if (v < b.y0) b.y0 = v; if (v > b.y1) b.y1 = v;
  }
  return b;
}
/** The studs of the floor that meet the model: { studs: [[x, y]], whole (fully inside), part (only partly) }. */
function lgStuds(h) {
  const S1 = lgSysOf(h), base = lgIsBase(h);
  if (!S.mesh) return { studs: [], whole: 0, part: 0 };
  const d = hwDir(h), x = hwSideVec(h);
  const key = [S.geometry.uuid, ...h.P.toArray(), ...d.toArray(), ...x.toArray(), ...bodyBox().max.toArray(), h.sys, h.gap, base, h.nx, h.ny].join();
  if (h.memo?.key === key) return h.memo.v;
  let grid;
  if (base) {
    const f = lgFootprint(h), p = S1.pitch, R = S1.d / 2 + 1;
    grid = [];
    if (f.x1 >= f.x0) {
      const i0 = Math.ceil((f.x0 - R) / p), i1 = Math.floor((f.x1 + R) / p), j0 = Math.ceil((f.y0 - R) / p), j1 = Math.floor((f.y1 + R) / p);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) <= 6000) for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) grid.push([i * p, j * p]);
    }
  } else grid = lego.studGrid(h.sys, h.nx, h.ny);
  const at = lgProbe(h), r = S1.d / 2 + h.gap, zs = [0.15, S1.h * 0.55, S1.h];
  const v = { studs: [], whole: 0, part: 0 };
  for (const [u, w] of grid) {
    let ins = 0, tot = 0;
    for (const [k, n] of [[0, 1], [0.6, 6], [1, 16]]) for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2, U = u + Math.cos(a) * r * k, V = w + Math.sin(a) * r * k;
      for (const z of zs) { tot++; if (at(U, V, z)) ins++; }
    }
    if (!ins) continue;
    v.studs.push([u, w]);
    if (ins === tot) v.whole++; else v.part++;
  }
  h.memo = { key, v };
  return v;
}
/** Slide the grid of studs (by less than one stud) to where the most whole studs fit under the model. */
function lgFit(h) {
  if (!lgIsBase(h) || !S.mesh) return;
  const S1 = lgSysOf(h), n = 8, st = S1.pitch / n, f = lgFootprint(h);
  const W = Math.ceil((f.x1 - f.x0) / st) + 1, H = Math.ceil((f.y1 - f.y0) / st) + 1;
  if (!(W > 1 && H > 1) || W * H > 90000) return;
  const at = lgProbe(h), ok = new Uint8Array(W * H);
  for (let i = 0; i < W; i++) for (let j = 0; j < H; j++) ok[i * H + j] = at(f.x0 + i * st, f.y0 + j * st, 0.15) && at(f.x0 + i * st, f.y0 + j * st, S1.h * 0.8) ? 1 : 0;
  const ring = Array.from({ length: 12 }, (_, i) => [Math.cos(i * Math.PI / 6), Math.sin(i * Math.PI / 6)].map((c) => (c * (S1.d / 2 + 0.4)) / st));
  const has = (i, j) => { i = Math.round(i); j = Math.round(j); return i >= 0 && j >= 0 && i < W && j < H && ok[i * H + j]; };
  let best = -1, bo = null;
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) {
    let score = 0;
    for (let i = a; i < W; i += n) for (let j = b; j < H; j += n) if (has(i, j)) { const k = ring.filter(([u, v]) => has(i + u, j + v)).length; score += k === 12 ? 100 : k / 12; }
    if (score > best) { best = score; bo = [a, b]; }
  }
  const x = hwSideVec(h), y = new THREE.Vector3().crossVectors(hwDir(h), x);
  const mid = (lo, hi, o) => lo + o * st + Math.round(((hi - lo) / 2 - o * st) / S1.pitch) * S1.pitch; // hold the grid by a stud near the middle
  h.P.addScaledVector(x, mid(f.x0, f.x1, bo[0])).addScaledVector(y, mid(f.y0, f.y1, bo[1]));
  h.P0 = h.P.clone();
}
/** Once clicked: a base goes to the model's lowest point, studs line up, and a plate reaches into the model a little by itself. */
function lgPlace(h, fresh) {
  if (h.kind !== 'stud' && !(h.kind === 'block' && h.way === 'out')) return;
  if (h.kind === 'stud' && h.way === 'out') return;
  // clicked near the bottom: it is for standing on, so it goes straight up into the model from its lowest point
  const bb = bodyBox(), atBottom = h.P.z - bb.min.z < Math.max(12, (bb.max.z - bb.min.z) * 0.15);
  if (atBottom) h.dirMode = '+z';
  const low = lgFootprint(h).low;
  if (fresh && h.kind === 'stud' && !lgMem(h).cover) h.cover = atBottom ? 'base' : 'set';
  if (atBottom || lgIsBase(h)) h.P.addScaledVector(hwDir(h), low);
  h.P0 = h.P.clone();
  if (lgIsBase(h)) { h.auto = true; lgFit(h); }
  if (h.kind === 'block' && atBottom) lgSink(h);
}
/** Feet are often pointed or uneven: move a plate up into them until enough of it is joined, at most until the lowest tip reaches the plate's underside. */
function lgSink(h) {
  const d = hwDir(h), from = h.P.clone(), max = lego.blockHeight(h) - 0.6;
  for (let i = 0; i <= 10; i++) {
    h.P.copy(from).addScaledVector(d, (max * i) / 10);
    if ((lgCheck(h).area || 0) >= 25) break;
  }
  h.P0 = h.P.clone();
}

/** Wall left around it, or how many studs fit; outside = it doesn't touch the model. */
function lgCheck(h) {
  if (h.kind === 'stud' || (h.kind === 'block' && h.way === 'out')) {
    if (h.way === 'in') { const s = lgStuds(h); return { ...s, wall: 9, outside: !s.studs.length }; }
    // how much of it is really joined: points spread over it, just inside the model
    const at = lgProbe(h), p = lgSysOf(h).pitch, n = Math.max(24, Math.min(80, Math.round(Math.max(h.nx, h.ny) * p))), X = (h.nx * p) / n, Y = (h.ny * p) / n;
    let hits = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (at((i + 0.5 - n / 2) * X, (j + 0.5 - n / 2) * Y, 0.5)) hits++;
    return { area: hits * X * Y, wall: 9, outside: !hits };
  }
  const d = hwDir(h);
  if (h.way === 'out') { return { wall: 9, joined: true, outside: !lgInside(h.P.clone().addScaledVector(d, 0.3), d) }; }
  if (h.kind === 'block') return hwCheckCutout(h);
  const R = lego.legoHoleR(h), t1 = h.through ? reachOf(h.P) : h.len - h.base, steps = Math.min(40, Math.max(3, Math.ceil(t1 / 1.5)));
  let room = Infinity, seen = false, last = false;
  for (let i = 0; i <= steps; i++) {
    const r = roomAround(h.P.clone().addScaledVector(d, 0.5 + ((t1 - 0.5) * i) / steps), d);
    last = !!r;
    if (r) { seen = true; room = Math.min(room, r.min); }
  }
  if (!seen) return { wall: null, outside: true };
  const sleeve = h.base > 0 && !h.through ? lego.sleeveR(h) - R : -Infinity; // the sleeve goes down the whole hole, so its own wall counts
  return { wall: Math.max(room - R, sleeve), outFar: !h.through && !last && !(h.base > 0) };
}
/** Fills in the result line for a Lego item; false = the usual wall text will do. */
function lgResult(h, ck, w) {
  if (ck && !ck.outside && ck.whole === undefined && ck.area === undefined && !ck.joined) return false;
  $('hwWallLbl').textContent = h.kind === 'stud' && h.way === 'in' ? 'Studs that hold it' : 'Joined to the model';
  if (!ck) { w.textContent = '–'; return true; }
  if (ck.outside) { w.textContent = 'doesn’t touch the model: move it'; h.warn = 'This isn’t touching the model.'; return true; }
  if (ck.joined) { w.textContent = 'yes'; return true; }
  if (ck.area !== undefined) {
    w.textContent = `over ${Math.round(ck.area) || 'less than 1'} mm²`;
    if (ck.area < 20) h.warn = 'Only a small spot is joined to the model. Move it further in, or use a thicker brick.';
  } else {
    w.textContent = `${ck.whole} whole${ck.part ? `, ${ck.part} at the edge` : ''}`;
    if (!ck.whole) h.warn = 'Not one whole stud fits under the model here.';
  }
  return true;
}
/** What to say right after placing one, when something isn't right. */
function lgAdvice(h, ck) {
  if (ck.outside) return h.kind === 'stud' && h.way === 'in' ? 'The bottom of the model hardly touches the floor here. Move it a little into the model (Z slider): “cut the model flat here” then makes the feet level.' : 'That spot doesn’t lead into the model in this direction. Pick another direction, or click somewhere else.';
  if (h.kind === 'stud' && h.way === 'in' && !ck.whole) return `Not one whole ${lgSysOf(h).name} stud fits under the model. Move it a little into the model (Z slider), make the model bigger, or use “Model goes into Lego” and “Plate under it” instead.`;
  if (ck.area < 20) return `Only about ${Math.max(1, Math.round(ck.area))} mm² of it is joined to the model, which breaks easily. Move it further into the model, or pick a Brick instead of a Plate: it is thicker and holds pointed feet better.`;
  if (lgRod(h) && h.way === 'in' && ck.wall < 1.2) return `Only ${f1(Math.max(ck.wall, 0))} mm of wall is left around it here. Press “Centre it”, or give it a sleeve: that builds a round tube around the hole.`;
  return '';
}

function lgSync(h, set) {
  const rod = lgRod(h), inn = h.way === 'in', stud = h.kind === 'stud', block = h.kind === 'block', base = lgIsBase(h);
  const show = (id, on) => { $(id).hidden = !on; };
  show('lgCoverRow', stud && inn); show('lgBlockRow', block); show('lgPoseLbl', block && inn);
  show('lgSizeRow', !rod && !base); show('lgNyLbl', !(block && h.block === 'beam'));
  show('lgStyleRow', (stud && inn && !base) || (block && !inn));
  show('lgClickRow', h.kind === 'pin'); show('lgFdm', h.kind === 'pin' && !inn && h.click);
  show('lgLenLbl', rod || (block && inn)); show('lgBaseRow', rod || (stud && !inn));
  show('lgThroughLbl', inn && !stud); show('lgFlatLbl', stud); show('lgBaseFit', block && !inn);
  for (const o of $('lgBlock').options) o.hidden = o.disabled = o.value === 'beam' && (h.sys === 'duplo' || !inn);
  $('lgCover').value = h.cover; $('lgBlock').value = h.block; $('lgPose').value = h.pose; $('lgStyle').value = h.style; $('lgClick').value = h.click ? '1' : '0';
  $('lgClick').options[0].textContent = inn ? 'Smooth hole, the pin only slides in' : 'Smooth pin, slides in (resin or FDM)';
  $('lgClick').options[1].textContent = inn ? 'With a groove, so your Lego pin clicks' : 'Click pin (FDM printer only)';
  $('lgLenLbl').firstElementChild.textContent = inn ? 'How deep (mm)' : 'How long (mm)';
  $('lgLen').disabled = (inn && h.through) || (h.kind === 'pin' && h.click);
  $('lgBaseLbl').firstElementChild.textContent = stud ? 'Flat platform under the studs (mm)' : inn ? 'Sleeve around the hole, sticks out (mm)' : 'Collar it stands on (mm)';
  $('lgBaseLbl').title = stud ? 'Lifts the studs on a flat plate, for a model that isn’t flat there' : inn ? '0 = just a hole. More builds a round tube around the hole, for an arm that is too thin for the hole alone.' : 'A round collar so the Lego piece sits square against the model';
  $('lgThrough').checked = h.through; $('lgFlat').checked = h.flat;
  set('lgNx', h.nx); set('lgNy', h.ny); set('lgLen', h.len); set('lgGap', h.gap); set('lgBase', h.base);
}
function lgIntroSync() {
  for (const [id, v] of [['lgSys', Lg.sys], ['lgWay', Lg.way]]) $(id).querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  document.querySelectorAll('[data-lg]').forEach((b) => {
    const k = b.dataset.lg, [t, tip] = LG_ADD[Lg.way][k], no = Lg.sys === 'duplo' && lgRod({ kind: k });
    b.textContent = k === 'block' && Lg.sys === 'duplo' && Lg.way === 'in' ? '+ Brick or plate' : t; b.title = no ? 'Duplo has no Technic holes: pick Lego for this one' : tip; b.disabled = no;
  });
}
for (const [id, k] of [['lgSys', 'sys'], ['lgWay', 'way']]) $(id).querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { Lg[k] = b.dataset.v; if (Hw.picking === 'lego') setHwPick(null); lgIntroSync(); }));
document.querySelectorAll('[data-lg]').forEach((b) => b.addEventListener('click', () => {
  if (!S.geometry) return;
  const kind = b.dataset.lg, { sys, way } = Lg;
  if (Hw.picking === 'lego' && Hw.next?.kind === kind) { setHwPick(null); return; }
  const block = way === 'in' && sys === 'lego' ? 'beam' : 'plate', beam = kind === 'block' && block === 'beam';
  Hw.next = {
    kind, way, sys, gap: lego.legoGap(kind, way), len: lego.legoLen(kind, way, block, sys), through: false, base: way === 'out' && lgRod({ kind }) ? 1 : 0,
    click: kind === 'pin' && way === 'in', cover: 'set', nx: beam ? 5 : 2, ny: beam ? 1 : 2, style: 'sockets', flat: kind === 'stud' && way === 'in', block, pose: 'flat',
    ...lgMem({ kind, way, sys }),
  };
  setHwPick('lego');
}));
lgIntroSync();
const lgNum = (id, prop, lo, hi, whole) => $(id).addEventListener('input', (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v)) hwSet({ [prop]: Math.min(Math.max(whole ? Math.round(v) : v, lo), hi) });
});
lgNum('lgNx', 'nx', 1, 60, true); lgNum('lgNy', 'ny', 1, 60, true); lgNum('lgLen', 'len', 0.5, 500); lgNum('lgGap', 'gap', 0, 1); lgNum('lgBase', 'base', 0, 60);
$('lgCover').addEventListener('change', (e) => { hwSet({ cover: e.target.value }); const h = hwSel(); if (h && lgIsBase(h)) { h.auto = true; h.P.addScaledVector(hwDir(h), lgFootprint(h).low); lgFit(h); hwChanged(); } });
$('lgStyle').addEventListener('change', (e) => hwSet({ style: e.target.value }));
$('lgBlock').addEventListener('change', (e) => { const h = hwSel(), block = e.target.value; if (h) hwSet({ block, len: lego.legoLen('block', h.way, block, h.sys), ...(block === 'beam' ? { ny: 1 } : {}) }); if (h?.way === 'out' && h.dirMode === '+z' && h.P.z - bodyBox().min.z < 12) { h.P.z += lgFootprint(h).low; lgSink(h); hwChanged(); } });
$('lgPose').addEventListener('change', (e) => hwSet({ pose: e.target.value }));
$('lgClick').addEventListener('change', (e) => { const h = hwSel(), click = e.target.value === '1'; if (h) hwSet({ click, ...(click ? { len: h.way === 'in' ? 8.2 : 7.9 } : {}) }); });
$('lgThrough').addEventListener('change', (e) => hwSet({ through: e.target.checked }));
$('lgFlat').addEventListener('change', (e) => hwSet({ flat: e.target.checked }));
$('lgBaseFit').addEventListener('click', () => {
  const h = hwSel();
  if (!h) return;
  const low = lgFootprint(h).low, d = hwDir(h);
  h.P.addScaledVector(d, low); // from the lowest point again
  const f = lgFootprint(h, 5), S1 = lgSysOf(h), x = hwSideVec(h), y = new THREE.Vector3().crossVectors(hwDir(h), x);
  if (!(f.x1 > f.x0)) return;
  h.P.addScaledVector(x, (f.x0 + f.x1) / 2).addScaledVector(y, (f.y0 + f.y1) / 2); h.P0 = h.P.clone();
  const n = (w) => Math.min(60, Math.max(1, Math.ceil((w - 0.5) / S1.pitch)));
  h.nx = n(f.x1 - f.x0); h.ny = n(f.y1 - f.y0);
  lgSink(h);
  hwChanged();
});

/** A copy of a hole that no later change touches. */
const hwCopy = (h) => ({ ...h, P: h.P.clone(), P0: h.P0?.clone(), n: h.n.clone(), size: h.size?.slice(), fix: h.fix && { d: h.fix.d.clone(), x: h.fix.x.clone() }, memo: null });
/** The model and all its Lego from before the cut (earlier Lego cuts included, when nothing else was changed since). */
function lgBefore(items) {
  const now = items.map((h) => { const c = hwCopy(h); c.fix = { d: hwDir(h), x: hwSideVec(h) }; return c; }), old = Lg.done;
  if (old && old.geometry === S.geometry) {
    const back = old.M.clone().invert();
    for (const h of now) { h.P.applyMatrix4(back); h.fix.d.transformDirection(back); h.fix.x.transformDirection(back); }
    return { ...old, items: [...old.items, ...now] };
  }
  return { before: S.geometry.clone(), names: S.partNames, items: now, M: new THREE.Matrix4(), lost: !!old };
}
/** Resize the model. Lego that is already cut is taken out first and cut again afterwards, so it keeps the real size. Resolves to true when it told the user something. */
async function scaleModel(M) {
  const old = Lg.done;
  if (!old || old.geometry !== S.geometry) {
    transformAll(M);
    if (!old) return false;
    toast('The Lego connections were scaled along with the model, because the model was changed after they were made. They no longer fit real Lego: press Undo until they are gone, resize, and make them again.', true, 12000);
    return true;
  }
  busy('Resizing, and keeping the Lego at its real size…');
  await paint();
  const waiting = Hw.items, items = old.items.map(hwCopy);
  try {
    const g = old.before.clone();
    g.applyMatrix4(old.M);
    g.computeBoundingBox(); g.computeBoundingSphere();
    for (const h of items) { h.P.applyMatrix4(old.M); h.P0?.applyMatrix4(old.M); h.fix.d.transformDirection(old.M); h.fix.x.transformDirection(old.M); }
    Lg.done = null;
    installGeometry(g);
    S.partNames = old.names;
    Hw.items = [...waiting, ...items];
    transformAll(M);
    const before = { before: S.geometry.clone(), names: S.partNames, items: items.map(hwCopy), M: new THREE.Matrix4(), lost: old.lost };
    const res = await heavy.cutHardware(geo.partSoups(S.geometry), items.map(hwSpec), async (m) => { busy(m); await paint(); });
    await rebuildFromParts(res.parts, S.partNames || visNames());
    Lg.done = { ...before, geometry: S.geometry };
    Hw.items = waiting;
    toast(`Resized. The Lego connections were made again at their real size.${old.lost ? '\n⚠ Lego you made before other changes to the model was scaled with it.' : ''}${res.notes.length ? '\n⚠ ' + res.notes.join('\n⚠ ') : ''}`, !!old.lost || res.notes.length > 0, 7000);
  } catch (e) {
    console.error(e);
    toast('The model was resized, but its Lego connections couldn’t be made again: ' + (e.message || e) + '. They are back in the Lego tab: check them and make them again.', true, 12000);
  } finally { busy(false); hwChanged(); }
  return true;
}

// ------------------------------------------------------------------ ball joints: a ball, a cup (or two) and a screw, slid into pockets in two limbs
// Click a limb where it should bend. The joint sits in the middle of the limb there, sized to fit it; the screw size steps
// M1..M5 with the ball. Blue / green / orange previews are the printed pieces, pink is what comes out of the limbs.
const Jt = { items: [], sel: null, seq: 0, picking: null, addKind: 'ball', wasm: null, cache: new Map(), last: { ball: {}, hinge: {}, tube: {} } };
/** Which of the three buttons a joint came from. */
const jtKind = (h) => (h.shape === 'tube' ? 'tube' : h.kind === 'hinge' ? 'hinge' : 'ball');
const jtGroup = new THREE.Group();
jtGroup.visible = false;
viewer.scene.add(jtGroup);
// Handles in the 3D view (three.js TransformControls): arrows move the joint, rings turn it.
const jtGiz = { mode: 'rotate', dragging: false, raf: 0 };
jtGiz.obj = new THREE.Object3D();
viewer.scene.add(jtGiz.obj);
jtGiz.tc = new TransformControls(viewer.mainCam, viewer.el.main);
jtGiz.tc.setSize(0.8);
jtGiz.helper = jtGiz.tc.getHelper();
jtGiz.helper.visible = false;
viewer.scene.add(jtGiz.helper);
jtGiz.tc.addEventListener('change', () => viewer.requestRender());
jtGiz.tc.addEventListener('dragging-changed', (e) => {
  jtGiz.dragging = e.value;
  viewer.controls.enabled = !e.value;
  if (!e.value) jtChanged(); // settle: full update once let go
});
jtGiz.tc.addEventListener('objectChange', () => {
  const h = jtSel();
  if (!h) return;
  jtEnsure(h);
  const o = jtGiz.obj;
  if (jtGiz.tc.mode === 'translate') {
    h.C.set(...['x', 'y', 'z'].map((a) => Math.round(o.position[a] * 100) / 100));
  } else {
    o.updateMatrix();
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
    o.matrix.extractBasis(X, Y, Z);
    h.A.copy(Z.normalize());
    jtReadTilt(h);
    jtApplyTilt(h); // the rounded tilt is what counts
    const z = h.A, bx = jtBaseX(z), x0 = h.flip ? X.negate() : X;
    x0.addScaledVector(z, -x0.dot(z)).normalize();
    h.turn = Math.round((Math.atan2(new THREE.Vector3().crossVectors(bx, x0).dot(z), bx.dot(x0)) * 180) / Math.PI * 10) / 10;
  }
  if (jtGiz.raf) return; // the slow parts at most once a frame
  jtGiz.raf = requestAnimationFrame(() => { jtGiz.raf = 0; const s = jtSel(); if (s) { jtMeasure(s); jtTails(s); } jtChanged(); });
});
const jtSel = () => Jt.items.find((h) => h.id === Jt.sel) || null;
const jtLoad = () => { if (!Jt.wasm) geo.getManifold().then((w) => { Jt.wasm = w; drawJoints(); }); };

/** Ball size that makes the joint about as wide as the limb (room = middle of the limb to its nearest side). */
function jtAutoBall(h) {
  const room = h.room.min, gap = h.gap;
  if (h.style === 'slide' || joint.screwless(h)) { // the biggest whose round body stays inside the limb; a glued-in one leaves a wall round its pocket
    let b = 3;
    while (b < 60 && joint.jointDims({ ...h, ball: b + 0.5 }).Ro <= room * (h.merge === 'both' ? 0.92 : 0.75)) b += 0.5;
    return b;
  }
  const Ro = room * 0.95;
  const R = Ro - gap - 1 <= 3.57 ? Ro - gap - 1 : (Ro - gap) / 1.28;
  return Math.max(3, Math.round(R * 4) / 2);
}
/** Size a new hinge to its limb: knuckles that leave the swing room inside the limb's thickness, and most of its width along the bolt. */
function jtAutoHinge(h) {
  const wy = h.wy ?? h.room.min, wx = h.wx ?? h.room.min;
  if (h.shape === 'tube') { // a round bar just inside the limb's nearest sides; a glued-in one leaves a wall round its pocket
    h.knuckle = Math.min(60, Math.max(6, Math.floor(2 * Math.min(wx, wy, h.room.min) * (h.merge === 'both' ? 0.92 : 0.75) * 2) / 2));
    return;
  }
  // the room the leaves swing in is about 1.8 × the knuckle radius (+ the clearances); keep it 0.5 mm inside the limb
  h.knuckle = Math.min(60, Math.max(5, Math.floor(((2 * (wy - 0.5 - h.clear - h.gap)) / 1.8) * 2) / 2));
  h.width = Math.min(200, Math.max(Math.round(h.knuckle * 1.4 * 2) / 2, Math.floor(2 * wx * 0.8 * 2) / 2));
  // wide enough for a good wall behind the nut and the head
  for (let i = 0; i < 400; i++) { const D = joint.jointDims(h); if (!D.weak && !D.wallX) break; h.width += 0.5; }
}
const jtSizeKey = (h) => [h.ball, h.knuckle, h.width].join();
/** Size a joint to its limb, and remember that size so a later change by hand is noticed. */
function jtAutoSize(h) {
  if (h.kind === 'hinge') jtAutoHinge(h);
  else h.ball = jtAutoBall(h);
  h.sized = jtSizeKey(h);
}
/** Screw direction at turn 0 for a limb along z: world X (or Y) laid flat across the limb. */
function jtBaseX(z) {
  const ref = Math.abs(z.x) < 0.8 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  return ref.addScaledVector(z, -ref.dot(z)).normalize();
}
/** Tilt: the limb axis as the click found it (A0) leaned by tp and tq degrees, towards the two directions across it. */
function jtTiltBasis(h) {
  const w = h.A0.clone().normalize(), u = jtBaseX(w), v = new THREE.Vector3().crossVectors(w, u);
  return { u, v, w };
}
function jtApplyTilt(h) {
  const { u, v, w } = jtTiltBasis(h), r = Math.PI / 180;
  h.A = w.multiplyScalar(1).addScaledVector(u, Math.tan(h.tp * r)).addScaledVector(v, Math.tan(h.tq * r)).normalize();
}
/** The other way round: tp/tq from h.A (starting again from the current axis if it has leaned over 80°). */
function jtReadTilt(h) {
  let { u, v, w } = jtTiltBasis(h);
  if (h.A.dot(w) < Math.cos((80 * Math.PI) / 180) * 0.99) { h.A0 = h.A.clone(); ({ u, v, w } = jtTiltBasis(h)); }
  const d = 180 / Math.PI, aw = h.A.dot(w);
  h.tp = Math.round(Math.atan2(h.A.dot(u), aw) * d * 10) / 10;
  h.tq = Math.round(Math.atan2(h.A.dot(v), aw) * d * 10) / 10;
}
/** Which world axis a direction mostly runs along, for the tilt labels. */
const jtAxisName = (d) => { const a = [Math.abs(d.x), Math.abs(d.y), Math.abs(d.z)]; return 'XYZ'[a.indexOf(Math.max(...a))]; };
/** Make sure a joint has the tilt fields (joints made before tilting existed). */
function jtEnsure(h) {
  if (!h.A0) { h.A0 = h.A.clone(); h.tp = 0; h.tq = 0; }
  if (!h.C0) h.C0 = h.C.clone();
  h.angA ??= 0; h.angB ??= 0;
}
/** The joint's frame: x = the screw (head side), z = along the limb towards the ball. */
function jtFrame(h) {
  const z = h.A.clone().normalize();
  const x = jtBaseX(z).applyAxisAngle(z, (h.turn * Math.PI) / 180);
  if (h.flip) x.negate();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(h.C);
}
/** How far the limbs are bent at the joint already (degrees, 0 = straight). */
const jtPose = (h) => (h.angA || 0) + (h.angB || 0);
/**
 * Bent limbs: each end leans off the joint's line by its own angle (angA = socket or fork end, angB = ball or tongue end),
 * about the screw, towards the frame's y. This frame sits on the mitre between the two ends, which is where the cut goes.
 */
function jtMitreFrame(h) {
  const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
  jtFrame(h).extractBasis(X, Y, Z);
  const d = (((h.angB || 0) - (h.angA || 0)) * Math.PI) / 360;
  const z = Z.multiplyScalar(Math.cos(d)).addScaledVector(Y, Math.sin(d));
  return new THREE.Matrix4().makeBasis(X, new THREE.Vector3().crossVectors(z, X), z).setPosition(h.C);
}
/** The way each end points, away from the joint: { a, b }. */
function jtEnds(h) {
  const Y = new THREE.Vector3(), Z = new THREE.Vector3(), r = Math.PI / 180;
  jtFrame(h).extractBasis(new THREE.Vector3(), Y, Z);
  const dir = (s, deg) => Z.clone().multiplyScalar(s * Math.cos((deg || 0) * r)).addScaledVector(Y, Math.sin((deg || 0) * r));
  return { a: dir(-1, h.angA), b: dir(1, h.angB) };
}
const jtScrewDir = (h) => new THREE.Vector3().setFromMatrixColumn(jtFrame(h), 0);
/** Turn the joint about its line so the screw points along X (as near as it can). */
function jtSetScrew(h, X) {
  const z = h.A.clone().normalize(), bx = jtBaseX(z), x = X.clone().multiplyScalar(h.flip ? -1 : 1);
  x.addScaledVector(z, -x.dot(z));
  if (x.lengthSq() < 1e-6) return;
  h.turn = Math.round((Math.atan2(new THREE.Vector3().crossVectors(bx, x).dot(z), bx.dot(x)) * 180) / Math.PI * 100) / 100;
}
/** Tail lengths that stay inside the limb (unless typed in). */
function jtTails(h) {
  const D = joint.jointDims(h);
  const fit = (depth, start) => Math.max(1.5, Math.min(D.tailMax, (depth ?? D.tailMax + start + 1) - start - 1));
  if (!h.tailAset) h.tailA = Math.round(fit(h.depthA, D.tailStartA ?? D.tailStart) * 2) / 2;
  if (!h.tailBset) h.tailB = Math.round(fit(h.depthB, D.tailStart) * 2) / 2;
}
/** The plain description joint.js works from. */
function jtSpec(h) {
  const { outKey, C, C0, A, A0, tp, tq, angA, angB, part, room, depthA, depthB, wx, wy, id, tailAset, tailBset, sized, ...rest } = h;
  return { ...rest, pose: jtPose(h), M: Array.from(jtMitreFrame(h).elements) };
}
/**
 * How far it is from the joint out through the side of the limb, along the screw each way: headOut and nutOut, the depth the
 * holes to the screw's ends get unless one is typed in. Measured round the hole's edge too, so a slanting side is cleared.
 */
function jtOut(h) {
  const X = jtScrewDir(h), D = joint.jointDims(h), key = [S.geometry.uuid, ...h.C.toArray(), ...X.toArray(), D.bore].join();
  if (h.outKey === key) return;
  h.outKey = key;
  const [a, b] = across(X), printed = !!D.printed;
  const out = (d) => {
    let far = null;
    for (let i = 0; i < 9; i++) {
      const ang = (i * Math.PI) / 4, o = h.C.clone();
      if (i) o.addScaledVector(a, Math.cos(ang) * D.bore).addScaledVector(b, Math.sin(ang) * D.bore);
      const c = castFrom(o, d);
      if (c?.inside) far = Math.max(far ?? 0, c.dist);
    }
    return far == null ? null : Math.ceil((far + 1) * 2) / 2;
  };
  h.headOut = out(X);
  h.nutSide = out(X.clone().negate());
  h.nutOut = printed ? 0 : h.nutSide; // a printed pin goes in from its head side; the other end is glued and stays closed
}
/** Measure the limb at C: nearest and furthest side across it, and how far it goes on each way along it. */
function jtMeasure(h) {
  const r = roomAround(h.C, new THREE.Vector3().setFromMatrixColumn(jtMitreFrame(h), 2), 32);
  const exit = (d) => { const c = castFrom(h.C, d); return c && c.inside ? c.dist : null; };
  const ends = jtEnds(h);
  h.depthA = exit(ends.a);
  h.depthB = exit(ends.b);
  if (h.kind === 'hinge') { // half the limb's size along the bolt (wx) and across the way it bends (wy)
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
    jtMitreFrame(h).extractBasis(X, Y, Z);
    const both = (d) => { const a = exit(d), b = exit(d.clone().negate()); return a != null && b != null ? Math.min(a, b) : a ?? b; };
    h.wx = both(X);
    const pose = jtPose(h), inner = exit(Y.clone().multiplyScalar(pose < 0 ? -1 : 1)), outer = exit(Y.clone().multiplyScalar(pose < 0 ? 1 : -1));
    const thick = [inner == null ? null : inner * Math.cos((pose * Math.PI) / 360), outer].filter((v) => v != null); // the inside corner is further off than the limb is thick
    h.wy = thick.length ? Math.min(...thick) : null;
  }
  if (!r) { h.room = null; return; }
  h.room = { min: r.min, max: Math.max(...r.pts.map((p) => p.distanceTo(h.C))) };
}
function jtCentre(C, A) {
  const c = C.clone();
  for (let it = 0; it < 10; it++) {
    const r = roomAround(c, A, 24);
    if (!r || !r.pts.length) break;
    const m = r.pts.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(r.pts.length);
    const shift = m.sub(c);
    shift.addScaledVector(A, -shift.dot(A));
    c.add(shift);
    if (shift.length() < 0.02) break;
  }
  return c;
}

/** Where two limbs' centre lines ({ c, axis }) meet, or null when they run nearly the same way or miss each other. */
function jtCorner(p, q) {
  const d = p.axis.dot(q.axis), k = 1 - d * d;
  if (k < 0.03) return null; // under about 10° apart
  const w = q.c.clone().sub(p.c), wp = w.dot(p.axis), wq = w.dot(q.axis);
  const x = p.c.clone().addScaledVector(p.axis, (wp - d * wq) / k), y = q.c.clone().addScaledVector(q.axis, (d * wp - wq) / k);
  return x.distanceTo(y) < 0.2 * p.c.distanceTo(q.c) ? x.add(y).multiplyScalar(0.5) : null;
}
/** Bend the joint to the model's pose: click the limb on one side of it, then on the other. Each end then points along its limb. */
function pickMatchAt(hit) {
  const h = jtSel();
  if (!h) { setJtPick(null); return; }
  jtEnsure(h);
  const n = hit.face.normal.clone().negate().normalize(), out = hit.point.clone().sub(h.C);
  if (out.length() < 0.5 * (h.room?.min ?? 4)) { toast('That’s too close to the joint. Click further along the limb.', true, 4000); return; }
  const axis = limbAxis(hit.point) || out.clone().normalize();
  Jt.match.push({ c: jtCentre(hit.point.clone().addScaledVector(n, Math.min(1, (h.room?.min ?? 4) * 0.2)), axis), axis });
  if (Jt.match.length < 2) { $('placeBanner').textContent = 'Now click the limb on the other side of the joint · Esc to cancel'; return; }
  // the corner is where the two limbs' centre lines meet: put the joint there if that is close by
  const [m1, m2] = Jt.match, cor = jtCorner(m1, m2);
  const C = cor && cor.distanceTo(h.C) < 1.5 * (h.room?.min ?? 4) ? cor : h.C.clone();
  let a = m1.c.clone().sub(C).normalize(), b = m2.c.clone().sub(C).normalize();
  const off = 180 - (a.angleTo(b) * 180) / Math.PI, most = joint.maxPose(h);
  if (off > most) {
    setJtPick(null);
    toast(`Those two spots are only ${Math.round(180 - off)}° apart seen from the joint, too sharp for ${h.kind === 'hinge' ? 'a hinge' : 'a ball joint'} (it goes down to ${180 - most}°).${h.kind !== 'hinge' && off <= joint.maxPose({ kind: 'hinge' }) ? ' A hinge or tube hinge fits this bend.' : ''} Click one spot on each side of the joint, or put the joint nearer the corner first.`, true, 9000);
    return;
  }
  setJtPick(null);
  if (a.dot(h.A) - b.dot(h.A) > 0) [a, b] = [b, a]; // the ball (or tongue) stays on the side it was on
  const was = jtScrewDir(h), moved = C.distanceTo(h.C);
  h.C.copy(C);
  h.A = b.clone().sub(a).normalize(); h.A0 = h.A.clone(); h.tp = h.tq = 0;
  h.angA = h.angB = 0;
  if (off >= 2) { // the screw goes straight across the bend
    const x = new THREE.Vector3().crossVectors(a, b).normalize();
    jtSetScrew(h, x.dot(was) < 0 ? x.negate() : x);
    const Y = new THREE.Vector3().setFromMatrixColumn(jtFrame(h), 1);
    h.angA = h.angB = (Math.sign(Y.dot(b)) * Math.round(off * 5)) / 10;
  } else jtSetScrew(h, was);
  jtMeasure(h);
  if (h.room) { // how far the cut goes out: the first click may have measured across the corner, so measure the limb itself
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), c = Math.cos((jtPose(h) * Math.PI) / 360);
    jtMitreFrame(h).extractBasis(X, Y, new THREE.Vector3());
    const far = Math.max(...roomAround(h.C, new THREE.Vector3().crossVectors(X, Y), 32).pts.map((p) => { const d = p.clone().sub(h.C); return Math.hypot(d.dot(X), d.dot(Y) * c); }));
    h.reach = Math.round((far + 1.5) * 2) / 2;
    if (h.sized === jtSizeKey(h)) jtAutoSize(h); // not sized by hand: fit it to the limb, not to the corner
  }
  jtTails(h); jtChanged();
  toast(off < 2 ? 'Those limbs are in one line, so the joint stays straight.' : `Joint ${Jt.items.indexOf(h) + 1} now follows both limbs: they meet at ${Math.round(180 - off)}°, with the ${h.kind === 'hinge' ? 'bolt' : joint.screwless(h) ? 'halves’ line' : joint.onRod(h) ? 'rod' : 'screw'} straight across the bend.${moved > 0.5 ? ` It moved ${f1(moved)} mm onto the corner.` : ''} Fine-tune each end below if you need to, then press Cut.`, false, 8000);
}

function pickJointAt(e) {
  const rc = viewer.pickRay(e.clientX, e.clientY);
  rc.firstHitOnly = true;
  const hit = rc.intersectObject(S.mesh, false)[0];
  if (!hit) { toast('Click on the limb itself.', false, 2500); return; }
  if (Jt.picking === 'match') { pickMatchAt(hit); return; }
  const n = hit.face.normal.clone().negate().normalize();
  let A = limbAxis(hit.point);
  if (!A) { A = new THREE.Vector3(0, 0, -1); toast('I couldn’t tell which way that limb points, so the joint points up and down. Click nearer the middle of a limb, or turn the model.', true, 7000); }
  const start = hit.point.clone().addScaledVector(n, 1);
  const C = jtCentre(start, A);
  if (A.dot(C.clone().sub(bodyBox().getCenter(new THREE.Vector3()))) < 0) A.negate(); // the ball goes on the end further from the body
  const partAttr = S.geometry.attributes.part;
  const which = Jt.picking;
  setJtPick(null);
  let h = which === 'move' ? jtSel() : null;
  if (!h) {
    const kind = Jt.addKind;
    h = { id: ++Jt.seq, ...joint.jointDefaults(kind), ...Jt.last[kind], turn: 0, flip: false, tailAset: false, tailBset: false };
    Jt.items.push(h);
    Jt.sel = h.id;
  }
  Object.assign(h, { C, C0: C.clone(), A, A0: A.clone(), tp: 0, tq: 0, angA: 0, angB: 0, part: partAttr ? partAttr.array[hit.face.a] : 0 });
  jtMeasure(h);
  if (!h.room) { toast('That spot isn’t inside a limb. Click the middle of an arm or a leg.', true, 6000); h.room = { min: 4, max: 6 }; }
  jtAutoSize(h);
  h.reach = Math.round((h.room.max + 1.5) * 2) / 2;
  h.headReach = h.nutReach = null; // out through the side of the limb, until typed in
  h.tailAset = h.tailBset = false;
  jtTails(h);
  jtChanged();
  const D = joint.jointDims(h);
  if (h.shape === 'tube') toast(`Tube hinge ${Jt.items.indexOf(h) + 1}: ${f1(h.knuckle)} mm across, ${D.printed ? D.screw : `${D.screw} bolt`}, nut and head on the outside. Blue = fork, orange = tongue. Turn it (Bolt turned) so the bolt runs across the way the limb should bend, then press Cut.`, false, 8000);
  else if (h.kind === 'hinge') toast(`Hinge ${Jt.items.indexOf(h) + 1}: ${f1(h.knuckle)} mm knuckles, ${f1(h.width)} mm wide, ${D.screw} bolt. Blue = fork, orange = tongue. The hinge bends about the bolt: turn it (Bolt turned) so it runs across the way the limb should bend, then press Cut.`, false, 8000);
  else toast(`Ball joint ${Jt.items.indexOf(h) + 1}: ${f1(h.ball)} mm ball, ${D.screw}${D.S ? ' screw' : ''}. Blue = socket, orange = ball${h.merge === 'both' ? ', both part of their limbs' : ''}${D.screwless ? ', green = the two halves you glue in' : ''}. ${D.ring ? 'It tilts the same every way, so just press Cut.' : `Turn the ${D.screwless ? 'halves so they sit' : D.rod ? 'rod so it runs' : 'screw so it runs'} across the way the limb bends, then press Cut.`}`, false, 7000);
}

function drawJoints() {
  for (const ch of [...jtGroup.children]) { jtGroup.remove(ch); ch.geometry?.dispose(); ch.material?.dispose(); }
  if (cutTab === 'joints' && S.geometry) setSeeThrough(true);
  if (!S.geometry || !Jt.items.length) { viewer.requestRender(); return; }
  if (!Jt.wasm) { jtLoad(); return; }
  const cols = { socket: 0x4f7dff, cap: 0x3ecf6e, washer: 0x3ecf6e, clamp1: 0x3ecf6e, clamp2: 0xa6dd4f, ball: 0xff8a3d, fork: 0x4f7dff, tongue: 0xff8a3d, bolt: 0x9aa3ad, pin: 0xffd166 };
  const seen = new Set();
  for (const h of Jt.items) {
    const spec = jtSpec(h), key = JSON.stringify(spec);
    seen.add(key);
    let pv = Jt.cache.get(key);
    if (!pv) {
      try { pv = joint.jointPreview(Jt.wasm, spec); } catch (err) { console.error(err); continue; }
      Jt.cache.set(key, pv);
    }
    const on = h.id === Jt.sel;
    for (const [k, soup] of pv.pieces) {
      const metal = k === 'bolt';
      const m = new THREE.Mesh(geo.previewGeometry(soup), new THREE.MeshStandardMaterial({ color: cols[k] ?? 0xcccccc, roughness: metal ? 0.35 : 0.55, metalness: metal ? 0.5 : 0.05, transparent: !on, opacity: on ? 1 : 0.6 }));
      m.renderOrder = 20; jtGroup.add(m);
    }
    const cm = new THREE.Mesh(geo.previewGeometry(pv.cutter), new THREE.MeshBasicMaterial({ color: 0xff5fa2, transparent: true, opacity: on ? 0.16 : 0.08, depthWrite: false, side: THREE.DoubleSide }));
    cm.renderOrder = 21; jtGroup.add(cm);
  }
  for (const k of [...Jt.cache.keys()]) if (!seen.has(k)) Jt.cache.delete(k);
  viewer.requestRender();
}

/** How thick a hinge's knuckles are. */
const jtWallsTxt = (D) => (D.K.n === 2 ? `${D.tube ? 'side walls' : 'walls'} ${f1(D.o)} mm, middle ${f1(D.ct)} mm`
  : `fork’s outer walls ${f1(D.o)} mm, inner ${f1(D.K.inner)} mm; tongue’s knuckles ${f1(D.ct)} mm each`);
function syncJtUI() {
  const ul = $('jtList');
  ul.innerHTML = '';
  Jt.items.forEach((h, i) => {
    const D = joint.jointDims(h);
    const li = document.createElement('li');
    li.className = 'krow' + (h.id === Jt.sel ? ' sel' : '');
    li.innerHTML = `<span class="nm">Joint ${i + 1} <small>${h.shape === 'tube' ? `tube hinge ${f1(h.knuckle)} mm` : h.kind === 'hinge' ? `hinge ${f1(h.knuckle)} × ${f1(h.width)} mm` : `${f1(h.ball)} mm ball`} · ${D.screw} · ${{ both: 'merged', none: 'glue-in', A: `only ${h.kind === 'hinge' ? 'fork' : 'socket'} merged`, B: `only ${h.kind === 'hinge' ? 'tongue' : 'ball'} merged` }[h.merge || 'none']}${Math.abs(jtPose(h)) > 0.05 ? ` · bent ${Math.round(Math.abs(jtPose(h)))}°` : ''}</small></span>`;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '×'; x.title = 'Delete this joint';
    x.addEventListener('click', (e) => { e.stopPropagation(); jtDelete(h); });
    li.appendChild(x);
    li.addEventListener('click', () => { Jt.sel = h.id === Jt.sel ? null : h.id; jtChanged(); });
    ul.appendChild(li);
  });
  const h = jtSel();
  $('jtProps').hidden = !h;
  const like = h && jtKind(h) === 'ball' ? h : { ...joint.jointDefaults('ball'), ...Jt.last.ball };
  $('jtBallHint').textContent = joint.screwless(like)
    ? 'Blue = the socket, orange = the ball, green = the two halves (always printed on their own), pink = what is cut out of the limbs. To put it together: close the two halves round the ball, push them into the pocket without glue and try how it moves. The pocket narrows, so further in is stiffer; if it is too stiff, sand the halves’ outsides a little. Then put a little super glue on the outside of the halves only, away from the ball, push them in and keep the ball moving while it sets.'
    : joint.onRod(like) ? 'Blue = the socket, orange = the ball, grey = the metal rod (not printed), pink = what is cut out of the limbs. To put it together: slide the ball into the socket and push the rod through from the side. Put a drop of super glue on each end of the rod, in the socket’s walls, and keep it off the ball in the middle so that stays loose. If you set a piece to Separate, glue its round tail into its pocket first.'
    : like.style === 'slide'
    ? 'Blue = the socket, orange = the ball, grey = the screw and nut (not printed), pink = what is cut out of the limbs. To put it together: slide the ball into the socket, push the screw through from the side, put the nut on the other end and tighten a little at a time until the joint holds a pose. If you set a piece to Separate, glue its round tail into its pocket first.'
    : 'Blue = the socket, green = the second cup or washer, orange = the ball, pink = what is cut out of the limbs. To put it together: drop the nut in its hex pocket, set the ball in the cup, put the second cup or washer on, push the screw through and turn it a little. Glue the tail of any piece set to Separate into its pocket, then tighten the screw through the hole in the side until the joint holds a pose.';
  const hinge = h?.kind === 'hinge';
  const tube = h?.shape === 'tube', showKind = h ? jtKind(h) : Jt.addKind;
  document.querySelectorAll('#tabJoints [data-k]').forEach((el) => { el.hidden = !el.dataset.k.split(' ').includes(showKind); });
  if (h) {
    const D = joint.jointDims(h);
    const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
    if (!hinge) $('jtStyle').value = h.style;
    const [nA, nB] = hinge ? ['fork', 'tongue'] : ['socket', 'ball'];
    for (const [v, t] of [['A', `Merge ${nA} into its limb`], ['B', `Merge ${nB} into its limb`]]) $('jtMerge').querySelector(`[value="${v}"]`).textContent = t;
    $('jtMerge').value = h.merge || 'none';
    $('jtMergeLabel').title = `Separate: every piece prints on its own and its tail is glued into a pocket in the limb. Merge: the ${nA} and/or the ${nB} comes out as part of its limb, with no pocket cut for its tail, so thin limbs keep more of their wall and there are fewer loose pieces to sort.${hinge ? '' : ' A merged socket also keeps the limb round its cup, so thin armour at the joint isn’t cut loose.'} ${hinge ? 'The bolt or pin stays loose.' : joint.screwless(h) ? 'The two halves always stay loose.' : joint.onRod(h) ? 'Only the metal rod stays loose.' : h.style === 'slide' ? 'Only the screw and nut stay loose.' : 'Only the second cup or the washer stays loose.'}`;
    $('jtHead').value = h.head;
    const auto = tube ? joint.tubeScrew(h.knuckle, h.mid, h.split, h.head, h.forkN) : hinge ? joint.autoHingeScrew(h) : joint.autoScrew(h.ball, h.style);
    const list = hinge ? Object.keys(joint.SCREWS) : ['M1', 'M2', 'M3', 'M4', 'M5'];
    $('jtScrew').innerHTML = `<option value="auto">Auto (${auto})</option>` + list.map((k) => `<option value="${k}">${k}</option>`).join('');
    $('jtScrew').value = list.includes(h.screw) ? h.screw : 'auto';
    $('jtKnuckleLabel').firstElementChild.textContent = tube ? 'Tube across (mm)' : 'Knuckle across (mm)';
    $('jtKnuckleLabel').title = tube ? 'How thick the round hinge is. About as thick as the limb looks neatest: the nut and bolt head then sit on the outside.' : 'How thick the round knuckles are, across the way the hinge bends. The leaves, tails and pockets follow it.';
    $('jtScrewLabel').title = tube ? 'Auto picks the biggest screw that leaves a good wall either side of the slot. The nut and head sit outside, on small flats.' : hinge ? 'Auto picks the biggest screw whose nut and head fit inside the knuckle, from M1 up to M10.' : h.style === 'slide' ? 'Auto picks the biggest screw that leaves enough of the ball for the socket to grip.' : 'Auto picks the screw for the ball size: M1 under 7 mm, M2 to 10, M3 to 14, M4 to 18, M5 above.';
    const printed = hinge && h.pin === 'printed';
    const rod = !hinge && joint.onRod(h), bare = !hinge && joint.screwless(h);
    $('jtHeadLabel').hidden = $('jtScrewLabel').hidden = $('jtNutRow').hidden = printed || rod || bare;
    $('jtFlipRow').hidden = $('jtHoleRow').hidden = $('jtHoleTxt').hidden = bare;
    if (rod) $('jtFlipRow').hidden = true;
    $('jtSnugLabel').hidden = !bare;
    if (!hinge) {
      $('jtHoldLabel').hidden = h.style !== 'slide'; $('jtHold').value = rod ? 'rod' : 'bolt';
      $('jtWallRow').hidden = h.style !== 'slide' && h.style !== 'ring'; $('jtClaspLabel').hidden = !bare; $('jtRodLabel').hidden = !rod; $('jtFlareLabel').hidden = bare;
      set('jtRodD', h.rodD > 0 ? h.rodD : ''); $('jtRodD').placeholder = `auto (${joint.autoRod(h.ball)})`;
      set('jtWall', h.wall > 0 ? h.wall : ''); $('jtWall').placeholder = `auto (${f1(joint.jointDims({ ...h, wall: 0 }).wall ?? 0)})`;
      set('jtSnug', h.snug ?? 0.02);
      set('jtClasp', h.clasp > 0 ? h.clasp : '');
      if (bare) $('jtClasp').placeholder = `auto (${Math.round((100 * joint.jointDims({ ...h, clasp: 0 }).clasp) / h.ball)})`;
    }
    $('jtPinRows').hidden = !printed;
    $('jtScrewKey').textContent = printed ? 'Pin' : rod ? 'Rod' : bare ? 'No screw' : 'Screw';
    if (hinge) {
      $('jtPin').value = h.pin || 'bolt'; $('jtForkN').value = h.forkN || 2; set('jtMid', h.mid ?? 38);
      set('jtPinD', h.pinD > 0 ? h.pinD : ''); $('jtPinD').placeholder = `auto (${tube ? joint.tubePin(h.knuckle, h.mid, h.split, h.forkN) : joint.autoPin(h.knuckle)})`; set('jtPinFit', h.pinFit ?? 0.1);
      set('jtKnuckle', f1(h.knuckle)); set('jtWidth', f1(h.width)); set('jtBendF', h.bendF); set('jtBendB', h.bendB);
      const Y = new THREE.Vector3();
      jtMitreFrame(h).extractBasis(new THREE.Vector3(), Y, new THREE.Vector3());
      const nm = jtAxisName(Y), comp = Y['xyz'['XYZ'.indexOf(nm)]];
      $('jtBendFLabel').textContent = `Bend towards ${comp >= 0 ? '+' : '−'}${nm} (°)`;
      $('jtBendBLabel').textContent = `Bend towards ${comp >= 0 ? '−' : '+'}${nm} (°)`;
    } else { set('jtBall', f1(h.ball)); set('jtFlare', h.flare); set('jtBend', h.bend); }
    $('jtTailALabel').textContent = hinge ? 'Fork tail (mm)' : 'Socket tail (mm)';
    $('jtTailBLabel').textContent = hinge ? 'Tongue tail (mm)' : 'Ball tail (mm)';
    $('jtTurnLabel').textContent = hinge ? 'Bolt turned (°)' : rod ? 'Rod turned (°)' : bare ? 'Halves turned (°)' : 'Screw turned (°)';
    $('jtTurnRow').title = hinge ? 'Turn the bolt around the limb. The hinge bends about the bolt, so point it across the way the limb should bend (for a knee: left–right).' : bare ? 'Turn the two halves around the limb. With an open front the ball swings freely between them, so put them either side of the way the limb bends most.' : 'Turn the screw or rod around the limb. 0° points it left–right (or front–back for a limb that runs left–right). The ball turns freely about it, so point it across the way the limb bends most.';
    $('jtGapLabel').hidden = !hinge; // (a ball's is further up: Space round the ball)
    $('jtSpaceLabel').title = (bare ? 'The gap between the ball and the two halves that hold it, all round. Smaller is stiffer, bigger is looser. 0.1 moves freely in resin; if the ball is too tight, raise it a little.'
      : rod ? 'The gap between the ball and its socket, all round. Smaller is stiffer, bigger is looser.' : 'The gap between the ball and the cups, all round. Small, because the screw pulls the cups onto the ball.') + ' From 0.01 to 1 mm.';
    $('jtSplitLabel').hidden = !hinge && h.style === 'slide';
    $('jtSplitLabel').firstElementChild.textContent = hinge ? 'Between knuckles' : bare ? 'Between the halves' : 'Between cups';
    $('jtSplitLabel').title = hinge ? 'Between the middle knuckle and the outer ones, along the bolt, so tightening the bolt clamps them and holds a pose.' : bare ? 'Between the two halves, so they can close on the ball.' : 'Between the two cups (or the cup and the washer), so tightening the screw closes them on the ball';
    $('jtSwap').textContent = hinge ? 'Swap fork and tongue' : 'Swap ball and socket';
    $('jtSwap').title = hinge ? 'Put the fork on the other limb and the tongue on this one' : 'Put the ball on the other limb and the cups on this one';
    set('jtTailA', f1(h.tailA)); set('jtTailB', f1(h.tailB));
    $('jtFlip').value = h.flip ? '1' : '0';
    jtEnsure(h);
    for (const ax of ['x', 'y', 'z']) {
      const id = 'jtP' + ax, r = $(id + 'R');
      set(id, h.C[ax].toFixed(2));
      r.min = (h.C0[ax] - JT_SPAN).toFixed(2); r.max = (h.C0[ax] + JT_SPAN).toFixed(2);
      if (document.activeElement !== r) r.value = h.C[ax];
    }
    for (const [id, v] of [['jtTP', h.tp], ['jtTQ', h.tq], ['jtTurn', h.turn], ['jtAngA', h.angA], ['jtAngB', h.angB]]) {
      set(id, +(+v).toFixed(1));
      if (document.activeElement !== $(id + 'R')) $(id + 'R').value = v;
    }
    const tb = jtTiltBasis(h);
    $('jtTPLabel').textContent = `Tilt towards ${jtAxisName(tb.u)} (°)`;
    $('jtTQLabel').textContent = `Tilt towards ${jtAxisName(tb.v)} (°)`;
    const cap = (t) => t[0].toUpperCase() + t.slice(1);
    $('jtAngALabel').textContent = `${cap(nA)} end (°)`; $('jtAngBLabel').textContent = `${cap(nB)} end (°)`;
    const pose = jtPose(h), bent = Math.round(Math.abs(pose));
    $('jtPoseSum').textContent = bent ? `limbs meet at ${180 - bent}°` : 'straight';
    $('jtPoseBack').disabled = !h.angA && !h.angB;
    const most = D.bend ?? h.bend; // (a ring's rim can stop the neck before the limbs meet)
    const can = hinge ? joint.hingeBend({ ...h, pose }) : { F: most, B: most };
    if (!hinge) can[pose >= 0 ? 'F' : 'B'] = Math.max(0, Math.min(most, joint.BALL_FOLD - bent));
    const [more, back] = pose >= 0 ? [can.F, can.B] : [can.B, can.F];
    const backBox = hinge ? $(pose >= 0 ? 'jtBendBLabel' : 'jtBendFLabel').textContent.replace(' (°)', '') : 'Bend';
    $('jtPoseTxt').hidden = !bent;
    $('jtPoseTxt').textContent = `From this pose it folds ${Math.round(more)}° further and opens ${Math.round(back)}°. ` + (back + 0.5 >= bent ? 'It can go fully straight.' : bent <= (hinge ? 115 : 80) ? `To let it go fully straight, set “${backBox}” to ${bent}.` : 'It can’t go fully straight.');
    const off = h.C.distanceTo(h.C0), lean = Math.hypot(h.tp, h.tq);
    $('jtPosSum').textContent = (off < 0.005 ? 'where you clicked' : `${off.toFixed(2)} mm from the click`) + (lean > 0.05 ? ` · tilted` : '');
    set('jtGap', h.gap); set('jtSpace', h.gap); set('jtSplit', h.split); set('jtFit', h.fit); set('jtReach', f1(h.reach));
    const ends = rod ? ['Hole for the rod', 'Hole on its other side'] : printed ? ['Hole to slide the pin in', 'Hole at the pin’s far end'] : h.head === 'grub' ? ['Hole to the first nut', 'Hole to the second nut'] : [hinge ? 'Hole to the bolt head' : 'Hole to the screw head', 'Hole to the nut'];
    for (const [end, i, auto] of [['Head', 0, h.headOut], ['Nut', 1, h.nutOut]]) {
      const v = h[end === 'Head' ? 'headReach' : 'nutReach'];
      $(`jt${end}ReachLabel`).firstElementChild.textContent = ends[i];
      $(`jt${end}ReachLabel`).title = (printed && i ? 'Normally closed, because this end of the pin is glued. Type a depth to open a small hole there, to push the pin back out.'
        : `A narrow hole (${(2 * D.bore).toFixed(1)} mm across) through the limb, so you can get ${printed ? 'the pin' : rod ? 'the rod' : 'the nut and the screw'} in when the joint sits deep inside.`) + ' It doesn’t change the limb cut. Leave it empty to go just out through the side of the limb, or type how far it goes from the middle of the joint.';
      set(`jt${end}Reach`, v ?? ''); $(`jt${end}Reach`).placeholder = auto ? `auto (${f1(auto)})` : printed && i ? 'closed' : 'auto';
    }
    const short = [[h.headReach, h.headOut, printed ? 'pin' : rod ? 'rod' : h.head === 'grub' ? 'first nut' : 'head'], ...(printed ? [] : [[h.nutReach, h.nutOut, rod ? 'rod’s other end' : h.head === 'grub' ? 'second nut' : 'nut']])].filter(([v, out]) => v != null && out != null && v < out - 1);
    $('jtHoleTxt').textContent = short.length ? short.map(([, out, nm]) => `The hole to the ${nm} stops inside the limb, so you can’t reach it from the outside there. It needs about ${f1(out)} mm.`).join(' ') : `The hole${printed ? ' is' : 's are'} ${(2 * D.bore).toFixed(1)} mm across, just enough for ${printed ? 'the pin and its head' : rod ? 'the rod' : `the ${D.screw} nut and head`}.`;
    $('jtHoleTxt').classList.toggle('warn', short.length > 0);
    const headTxt = { button: 'button head', cap: 'cap head', grub: hinge ? 'grub screw or threaded rod (no head)' : 'grub screw (no head)' }[h.head];
    $('jtScrewTxt').textContent = bare ? `two printed claspers, ${f1(D.clasp)} mm thick, glued in · ${D.ring ? `the neck tilts up to ${Math.round(D.tilt)}° every way` : `swings freely between the halves, ${Math.round(D.tilt)}° towards them`}${h.bend > most + 0.5 ? '' : ` (the limbs stop it at ${Math.round(most)}°: see Bend)`}`
      : rod ? `${D.rod} mm metal rod, ${f1(D.len)} mm long: glue it in both walls, loose in the ball` : D.printed ? `printed, ${f1(D.pd)} mm across, ${f1(D.len)} mm long, round head ${f1(2 * D.headR - 0.3)} mm across` : `${D.screw} ${headTxt}, ${f1(D.len)} mm long (${f1(D.grip)} to ${f1(D.lenMax)} mm works)`;
    if (!hinge && h.style === 'slide' && !rod && ['M1', 'M2', 'M3'].includes(D.screw)) $('jtScrewTxt').textContent += ' · small screws can crack rigid resin: a glued rod is safer';
    if (D.S) $('jtNutTxt').textContent = `${h.head === 'grub' ? '2 × ' : ''}${D.screw} hex nut (${D.S.nut.s} mm across the flats)`;
    const lt = $('jtLimbTxt');
    if (tube) {
      const n = Math.min(h.wx ?? Infinity, h.wy ?? Infinity), deep = h.wx != null ? h.wx - D.xf : 0;
      lt.textContent = `${h.wy != null ? f1(2 * h.wy) : '?'} mm thick, ${h.wx != null ? f1(2 * h.wx) : '?'} mm along the bolt; the tube is ${f1(D.W)} mm · ${jtWallsTxt(D)}`
        + (D.r > n + 0.2 ? ' (thicker than the limb, so it shows)' : '')
        + (deep > 3 ? ` · ${D.printed ? 'the pin’s head sits' : 'the nut and head sit'} ${f1(deep)} mm down ${D.printed ? 'its hole' : 'their holes'} here (see Cut reach); a bigger tube brings ${D.printed ? 'it' : 'them'} to the outside` : '')
        + (D.weak ? ` · thin side walls: use a bigger tube, a lower middle part % or a smaller ${D.printed ? 'pin' : 'screw'}` : '');
      lt.className = D.weak || D.r > n + 0.2 ? 'warn' : 'ok';
      if (D.tooBig) { lt.textContent = `${D.printed ? `A ${f1(D.pd)} mm pin` : `An ${D.screw} screw`} is too big for this tube: use a bigger tube, a lower middle part % or a smaller ${D.printed ? 'pin' : 'screw'}`; lt.className = 'bad'; }
    } else if (hinge) {
      const thick = h.wy, wide = h.wx;
      const pokes = thick != null && D.Rsw > thick + 0.2, longer = wide != null && D.W / 2 > wide + 0.2;
      lt.textContent = `${thick != null ? f1(2 * thick) : '?'} mm thick, ${wide != null ? f1(2 * wide) : '?'} mm along the bolt; the hinge needs ${f1(2 * D.Rsw)} × ${f1(D.W)} mm`
        + (pokes ? ' (its room pokes out the front and back)' : '') + (longer ? ' (wider than the limb)' : '');
      lt.className = pokes || longer || D.weak ? 'warn' : 'ok';
      lt.textContent += ` · ${jtWallsTxt(D)}`;
      if (D.printed) {
        if (D.weak) lt.textContent += ' · thin wall behind the pin head: make it wider, lower the middle part % or use a smaller pin';
        if (D.wallR) { lt.textContent = `A ${f1(D.pd)} mm pin’s head doesn’t fit in a ${f1(h.knuckle)} mm knuckle: use a smaller pin or bigger knuckles`; lt.className = 'bad'; }
        else if (D.wallX) { lt.textContent = `The outer walls are too thin for the pin head: make the hinge wider, lower the middle part % or use a smaller pin`; lt.className = 'bad'; }
      } else {
        if (D.weak) lt.textContent += ' · thin wall behind the nut or head: make it wider, lower the middle part % or use a smaller screw';
        if (D.wallR) { lt.textContent = `An ${D.screw} nut or head doesn’t fit in a ${f1(h.knuckle)} mm knuckle: pick a smaller screw or bigger knuckles`; lt.className = 'bad'; }
        else if (D.wallX) { lt.textContent = `The outer walls are too thin for an ${D.screw} nut and head: make the hinge wider, lower the middle part % or pick a smaller screw`; lt.className = 'bad'; }
      }
    } else if (h.room) {
      const half = D.slide || D.screwless ? D.Ro : D.Rs, wide = half > h.room.min + 0.2;
      lt.textContent = `${f1(h.room.min * 2)} to ${f1(h.room.max * 2)} mm across; joint ${f1(half * 2)} mm${wide ? ' (pokes out the sides)' : ''}`;
      lt.className = wide ? 'warn' : D.weak ? 'warn' : 'ok';
      if (D.weak) lt.textContent += ' · hole through the ball is big: less tilt or a ' + (rod ? 'thinner rod' : 'smaller screw');
      if (D.tooBig) { lt.textContent = rod ? `A ${D.rod} mm rod is too big for this ball: use a thinner rod or a bigger ball` : `An ${D.screw} screw is too big for this ball: pick a smaller screw or a bigger ball`; lt.className = 'bad'; }
    } else { lt.textContent = '–'; lt.className = ''; }
  }
  if (hinge) {
    const D = joint.jointDims(h), lt = $('jtLimbTxt');
    if (D.thin && !D.wallR) { lt.textContent = `Too many knuckles for this size: the thinnest would be ${f1(Math.max(0, D.K.thinnest))} mm. Use fewer knuckles, a ${tube ? 'bigger tube' : 'wider hinge'} or a smaller ${D.printed ? 'pin' : 'screw'}`; lt.className = 'bad'; }
    else if (D.slim && !D.tooBig) { lt.textContent += ` · the thinnest knuckle is only ${f1(D.K.thinnest)} mm: use fewer knuckles or a ${tube ? 'bigger tube' : 'wider hinge'}`; lt.className = 'warn'; }
  }
  $('jtAdd').classList.toggle('active', Jt.picking === 'add' && Jt.addKind === 'ball');
  $('jtAddHinge').classList.toggle('active', Jt.picking === 'add' && Jt.addKind === 'hinge');
  $('jtAddTube').classList.toggle('active', Jt.picking === 'add' && Jt.addKind === 'tube');
  $('jtMove').classList.toggle('active', Jt.picking === 'move');
  $('jtMatch').classList.toggle('active', Jt.picking === 'match');
  $('jtCut').disabled = !S.geometry || !Jt.items.length || Jt.items.some((x) => joint.jointDims(x).tooBig);
  $('jtCut').textContent = Jt.items.length > 1 ? `Cut the ${Jt.items.length} joints` : 'Cut the joint';
}
const jtChanged = () => { if (S.geometry && S.mesh) Jt.items.forEach(jtOut); syncJtUI(); drawJoints(); jtGizSync(); };
function jtReset() { Jt.items = []; Jt.sel = null; if (Jt.picking) setJtPick(null); jtChanged(); }
function jtTransform(M) {
  for (const h of Jt.items) {
    const X = jtScrewDir(h).transformDirection(M);
    h.C.applyMatrix4(M); h.C0?.applyMatrix4(M); h.A.transformDirection(M); h.A0?.transformDirection(M);
    jtSetScrew(h, X); // the screw (and with it the way the joint bends) turns with the model
    if (h.A0) jtReadTilt(h);
  }
  jtChanged();
}
function jtDelete(h) { Jt.items = Jt.items.filter((x) => x !== h); if (Jt.sel === h.id) Jt.sel = null; jtChanged(); }
function setJtPick(which) {
  Jt.picking = which;
  Jt.match = [];
  const banner = $('placeBanner');
  if (which) {
    if (banner.dataset.oldJ === undefined) banner.dataset.oldJ = banner.textContent;
    banner.textContent = which === 'match' ? 'Click the limb on one side of the joint, a bit away from it · Esc to cancel' : which === 'add' ? 'Click the limb where it should bend · Esc to cancel' : 'Click the limb to move the joint there · Esc to cancel';
  } else if (banner.dataset.oldJ !== undefined) { banner.textContent = banner.dataset.oldJ; delete banner.dataset.oldJ; }
  banner.hidden = !which;
  viewer.el.main.style.cursor = which ? 'crosshair' : '';
  syncJtUI();
  jtGizSync();
}
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && Jt.picking) setJtPick(null); });
for (const [id, kind] of [['jtAdd', 'ball'], ['jtAddHinge', 'hinge'], ['jtAddTube', 'tube']]) $(id).addEventListener('click', () => {
  if (!S.geometry) return;
  jtLoad();
  const again = Jt.picking === 'add' && Jt.addKind === kind;
  Jt.addKind = kind;
  setJtPick(again ? null : 'add');
});
$('jtMove').addEventListener('click', () => { if (jtSel()) setJtPick(Jt.picking === 'move' ? null : 'move'); });
$('jtMatch').addEventListener('click', () => { if (jtSel()) setJtPick(Jt.picking === 'match' ? null : 'match'); });
$('jtPoseBack').addEventListener('click', () => {
  const h = jtSel(); if (!h) return;
  h.angA = h.angB = 0; jtMeasure(h); jtTails(h); jtChanged();
});
$('jtDel').addEventListener('click', () => { const h = jtSel(); if (h) jtDelete(h); });
$('jtSwap').addEventListener('click', () => {
  const h = jtSel(); if (!h) return;
  jtEnsure(h);
  const X = jtScrewDir(h);
  h.A.negate(); h.A0.negate(); jtReadTilt(h);
  jtSetScrew(h, X); // the screw stays where it was
  [h.angA, h.angB] = [-h.angB, -h.angA]; // and so does each limb's angle
  [h.depthA, h.depthB] = [h.depthB, h.depthA];
  if (h.kind === 'hinge') [h.bendF, h.bendB] = [h.bendB, h.bendF]; // turning it round flips which way is which
  jtTails(h); jtChanged();
});
/** Change the selected joint, and keep the setting for the next one. */
const JT_KEEP = ['style', 'head', 'screw', 'flare', 'bend', 'bendF', 'bendB', 'gap', 'split', 'fit', 'pin', 'mid', 'pinD', 'pinFit', 'merge', 'forkN', 'hold', 'rodD', 'wall', 'clasp', 'snug'];
function jtSet(props) {
  const h = jtSel();
  if (!h) return;
  Object.assign(h, props);
  for (const k of Object.keys(props)) if (JT_KEEP.includes(k)) Jt.last[jtKind(h)][k] = props[k];
  jtTails(h);
  jtChanged();
}
const jtNum = (id, prop, lo, hi, extra = {}) => $(id).addEventListener('input', (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v)) jtSet({ [prop]: Math.min(Math.max(v, lo), hi), ...extra });
});
jtNum('jtBall', 'ball', 3, 60); jtNum('jtFlare', 'flare', 0, 35); jtNum('jtBend', 'bend', 0, 80);
jtNum('jtKnuckle', 'knuckle', 4, 80); jtNum('jtWidth', 'width', 3, 200); jtNum('jtBendF', 'bendF', 0, 115); jtNum('jtBendB', 'bendB', 0, 115);
jtNum('jtTailA', 'tailA', 1, 200, { tailAset: true }); jtNum('jtTailB', 'tailB', 1, 200, { tailBset: true });
jtNum('jtMid', 'mid', 15, 80); jtNum('jtPinFit', 'pinFit', 0, 1);
$('jtPin').addEventListener('change', (e) => jtSet({ pin: e.target.value }));
$('jtPinD').addEventListener('input', (e) => { const v = parseFloat(e.target.value); jtSet({ pinD: Number.isFinite(v) ? Math.min(Math.max(v, 1), 30) : 0 }); });
jtNum('jtGap', 'gap', 0, 1); jtNum('jtSplit', 'split', 0.05, 1); jtNum('jtFit', 'fit', 0, 1); jtNum('jtReach', 'reach', 1, 500);
for (const [id, prop] of [['jtHeadReach', 'headReach'], ['jtNutReach', 'nutReach']]) $(id).addEventListener('input', (e) => { // empty = automatic
  const v = parseFloat(e.target.value);
  jtSet({ [prop]: Number.isFinite(v) ? Math.min(Math.max(v, 0), 500) : null });
});
/** A change that needs another size: fit the joint to its limb again, unless it was sized by hand. */
const jtSetFit = (props) => {
  const h = jtSel(); if (!h) return;
  const auto = h.room && h.sized === jtSizeKey(h);
  Object.assign(h, props);
  if (auto) jtAutoSize(h);
  jtSet(props);
};
$('jtStyle').addEventListener('change', (e) => jtSetFit({ style: e.target.value }));
$('jtSpace').addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) jtSetFit({ gap: Math.min(Math.max(v, 0.01), 1) }); });
$('jtHold').addEventListener('change', (e) => jtSetFit({ hold: e.target.value }));
for (const [id, prop, lo, hi] of [['jtRodD', 'rodD', 0.3, 12], ['jtWall', 'wall', 0.6, 15], ['jtClasp', 'clasp', 5, 60]]) $(id).addEventListener('input', (e) => { // empty = automatic
  const v = parseFloat(e.target.value);
  jtSetFit({ [prop]: Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : 0 });
});
jtNum('jtSnug', 'snug', 0, 0.3);
$('jtMerge').addEventListener('change', (e) => jtSetFit({ merge: e.target.value }));
$('jtForkN').addEventListener('change', (e) => jtSetFit({ forkN: +e.target.value }));
$('jtHead').addEventListener('change', (e) => jtSet({ head: e.target.value }));
$('jtScrew').addEventListener('change', (e) => jtSet({ screw: e.target.value }));
$('jtFlip').addEventListener('change', (e) => {
  const h = jtSel(), flip = e.target.value === '1';
  if (!h || h.flip === flip) return;
  // turning the screw end for end turns the frame's y round: keep each limb's angle and bend on the side it was
  jtSet({ flip, headReach: h.nutReach, nutReach: h.headReach, angA: -(h.angA || 0), angB: -(h.angB || 0), ...(h.kind === 'hinge' ? { bendF: h.bendB, bendB: h.bendF } : {}) });
});
$('jtUndo').addEventListener('click', () => undo());
// Fine-tune position: type a number, drag the slider (±JT_SPAN mm around the clicked spot), or − / + by the chosen step
const JT_SPAN = 10;
let jtStep = 0.1, jtStepDeg = 0.5;
function jtMoveTo(ax, v) {
  const h = jtSel();
  if (!h || !Number.isFinite(v)) return;
  jtEnsure(h);
  if (ax === 'turn') {
    h.turn = Math.round((((v + 180) % 360 + 360) % 360 - 180) * 100) / 100; // keep it in −180…180
    if (h.kind === 'hinge') jtMeasure(h); // the hinge measures the limb along and across its bolt
    jtChanged(); // (a ball joint's measurements don't change when it turns about the limb)
    return;
  }
  if (ax === 'angA' || ax === 'angB') { // one end on its own; the two together stay within what the joint can fold
    const other = ax === 'angA' ? h.angB : h.angA, most = joint.maxPose(h);
    h[ax] = Math.round(Math.max(-90, -most - other, Math.min(90, most - other, v)) * 100) / 100;
  } else if (ax === 'tp' || ax === 'tq') {
    const X = jtScrewDir(h);
    h[ax] = Math.round(Math.min(80, Math.max(-80, v)) * 100) / 100; jtApplyTilt(h);
    if (jtPose(h)) jtSetScrew(h, X); // a bent joint keeps bending the same way
  }
  else h.C[ax] = Math.round(v * 100) / 100;
  jtMeasure(h); // the limb is re-measured for the tails and the read-out; the ball size stays as it is
  jtTails(h);
  jtChanged();
}
for (const ax of ['TP', 'TQ', 'Turn', 'AngA', 'AngB']) {
  const key = ax.startsWith('T') && ax.length === 2 ? ax.toLowerCase() : ax[0].toLowerCase() + ax.slice(1);
  $('jt' + ax).addEventListener('input', (e) => jtMoveTo(key, parseFloat(e.target.value)));
  $('jt' + ax).addEventListener('change', () => syncJtUI());
  $('jt' + ax + 'R').addEventListener('input', (e) => jtMoveTo(key, parseFloat(e.target.value)));
}
for (const ax of ['x', 'y', 'z']) {
  $('jtP' + ax).addEventListener('input', (e) => jtMoveTo(ax, parseFloat(e.target.value)));
  $('jtP' + ax).addEventListener('change', () => syncJtUI());
  $('jtP' + ax + 'R').addEventListener('input', (e) => jtMoveTo(ax, parseFloat(e.target.value)));
}
document.querySelectorAll('[data-jn]').forEach((b) => {
  let t = 0;
  const go = () => {
    const h = jtSel(), k = b.dataset.jn;
    if (!h) return;
    jtEnsure(h);
    const deg = !['x', 'y', 'z'].includes(k);
    jtMoveTo(k, (deg ? h[k] : h.C[k]) + +b.dataset.d * (deg ? jtStepDeg : jtStep));
  };
  const stop = () => { clearTimeout(t); clearInterval(t); t = 0; };
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    go(); stop();
    t = setTimeout(() => { t = setInterval(go, 90); }, 380);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
  b.addEventListener('click', (e) => { if (e.detail === 0) go(); }); // keyboard
});
document.querySelectorAll('.jtStep button').forEach((b) => b.addEventListener('click', () => {
  jtStep = +b.dataset.js; jtStepDeg = +b.dataset.jd;
  document.querySelectorAll('.jtStep button').forEach((x) => x.classList.toggle('on', x === b));
}));
$('jtPosBack').addEventListener('click', () => {
  const h = jtSel();
  if (!h?.C0) return;
  h.C.copy(h.C0); jtMeasure(h); jtTails(h); jtChanged();
});
$('jtTiltBack').addEventListener('click', () => {
  const h = jtSel();
  if (!h) return;
  jtEnsure(h);
  h.tp = 0; h.tq = 0; jtApplyTilt(h); jtMeasure(h); jtTails(h); jtChanged();
});

/** Put the handles on the selected joint (or hide them). */
function jtGizSync() {
  const h = jtSel(), tc = jtGiz.tc;
  const on = !!h && cutTab === 'joints' && jtGiz.mode !== 'off' && !Jt.picking && !!S.geometry;
  if (!on) { if (tc.object) tc.detach(); jtGiz.helper.visible = false; viewer.requestRender(); return; }
  tc.setMode(jtGiz.mode);
  tc.setSpace(jtGiz.mode === 'rotate' ? 'local' : 'world');
  if (!jtGiz.dragging) {
    const M = jtFrame(h);
    M.decompose(jtGiz.obj.position, jtGiz.obj.quaternion, new THREE.Vector3());
    jtGiz.obj.updateMatrixWorld(true);
  }
  if (tc.object !== jtGiz.obj) tc.attach(jtGiz.obj);
  jtGiz.helper.visible = true;
  viewer.requestRender();
}
document.querySelectorAll('.jtGiz button').forEach((b) => b.addEventListener('click', () => {
  jtGiz.mode = b.dataset.g;
  document.querySelectorAll('.jtGiz button').forEach((x) => x.classList.toggle('on', x === b));
  jtGizSync();
}));

/** ' · socket merged into its limb' and the like, for the cut summary. */
function jtMergedTxt(J) {
  const [a, b] = J.kind === 'hinge' ? ['fork', 'tongue'] : ['socket', 'ball'];
  const m = J.merge || 'none';
  return m === 'none' ? '' : ` · ${m === 'both' ? `${a} and ${b}` : m === 'A' ? a : b} merged into ${m === 'both' ? 'the limbs' : 'its limb'}`;
}
async function cutJointsNow() {
  if (!S.geometry || !Jt.items.length) return;
  if (bodyDims().length() < 15) { toast('This model is only a few millimetres across. Set its real size first (Size boxes at the top): the screws are real millimetres.', true, 8000); return; }
  const parts = geo.partSoups(S.geometry);
  let names = visNames();
  if (!S.partNames && parts.length === 1) names = [(S.name || 'model').replace(/\.[^.]+$/, '')];
  busy('Cutting the joints…');
  await paint();
  try {
    const snap = snapshot();
    const specs = Jt.items.map(jtSpec);
    const res = await heavy.cutJoints(parts, names, specs, async (m) => { busy(m); await paint(); });
    const taken = new Set([...res.names, ...S.hidden.map((h) => h.name)]);
    let n0 = 1;
    while ([...taken].some((nm) => nm.startsWith(`joint${n0}_`))) n0++; // merged joints leave only some of their pieces
    const pieceNames = res.pieces.map((p) => `joint${n0 + p.joint}_${p.kind}`);
    pushUndo(snap);
    busy('Building the model…');
    await paint();
    await rebuildFromParts([...res.parts, ...res.pieces.map((p) => p.soup)], [...res.names, ...pieceNames]);
    const shop = specs.map((J, j) => { const D = joint.jointDims(J); if (D.printed) return `Joint ${n0 + j} (${J.shape === 'tube' ? 'tube hinge' : 'hinge'}): printed ${f1(D.pd)} mm pin (joint${n0 + j}_pin), glue its tip into the far wall${jtMergedTxt(J)}`; if (D.screwless) return `Joint ${n0 + j}: no screw. Close joint${n0 + j}_clamp1 and _clamp2 round the ball and glue them into the socket${jtMergedTxt(J)}`; if (D.rod) return `Joint ${n0 + j}: ${D.rod} mm metal rod, ${f1(D.len)} mm long, glued at both ends${jtMergedTxt(J)}`; return `Joint ${n0 + j}${J.shape === 'tube' ? ' (tube hinge)' : J.kind === 'hinge' ? ' (hinge)' : ''}: ${D.screw} ${J.head === 'grub' ? 'grub screw' : J.head + ' head'} ${f1(D.len)} mm + ${J.head === 'grub' ? '2 nuts' : 'nut'}${jtMergedTxt(J)}`; });
    Jt.items = []; Jt.sel = null;
    jtChanged();
    toast(`Cut ${specs.length === 1 ? 'the joint' : specs.length + ' joints'}. ${res.pieces.length ? 'The pieces are parts of their own now (top right).' : 'Each joint is part of its limbs, so there are no loose pieces to print.'}\n${shop.join('\n')}${res.notes.length ? '\n⚠ ' + res.notes.join('\n⚠ ') : ''}`, res.notes.length > 0, 14000);
  } catch (e) {
    console.error(e);
    toast('Cutting the joints failed: ' + (e.message || e), true, 10000);
  } finally { busy(false); }
}
$('jtCut').addEventListener('click', cutJointsNow);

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
  if (Jt.picking) { if (wasClick && wrap.contains(e.target)) pickJointAt(e); down = null; return; }
  if (measure.on) {
    if (wasClick && wrap.contains(e.target)) {
      const p = measure.pick(e, $('mMid').checked);
      if (p) measure.add(p); else toast('Click on the model itself.', false, 1800);
    }
    down = null; return;
  }
  if (cutTab === 'clothes' && !placing && !drag) { if (wasClick && wrap.contains(e.target)) clClick(e); down = null; return; }
  if (cutTab === 'hollow' && !placing && !drag) { if (wasClick && wrap.contains(e.target)) hoClick(e); down = null; return; }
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
    const { soup, warnings } = await heavy.buildFinal(S.geometry, S.analysis.watertight, logos, busy);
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

// Clips are known by the name the app gave them (clip_fdm_01); a renamed one exports like any other part.
const CLIP_DIR = { fdm: 'fdm', flex: 'flexible_resin', rigid: 'resin' };
const clipMat = (name) => /^clip_(fdm|flex|rigid)_\d+$/.exec(name)?.[1];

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
    // clips go flat on one plate per material, in the folder of the printer they are for
    const plates = [], dirs = names.some((n) => clipMat(n) || isClothes(n));
    for (const mat of Object.keys(CLIP_DIR)) {
      const mine = soups.filter((_, i) => clipMat(names[i]) === mat);
      if (mine.length) plates.push({ mat, n: mine.length, soup: geo.layClips(mine) });
    }
    for (let i = soups.length - 1; i >= 0; i--) if (clipMat(names[i])) { soups.splice(i, 1); names.splice(i, 1); }
    for (const p of plates) { soups.push(p.soup); names.push(`clips_${p.mat}`); }
    const files = [], lines = [], checks = await heavy.checkParts(soups);
    const usedFiles = new Set(); // two files with one name in a ZIP: unzipping keeps only one of them (Mac and Windows ignore case)
    const uniqueFile = (stem) => {
      let f = `${stem}.stl`;
      for (let k = 2; usedFiles.has(f.toLowerCase()); k++) f = `${stem}_${k}.stl`;
      usedFiles.add(f.toLowerCase());
      return f;
    };
    for (let i = 0; i < soups.length; i++) {
      const plate = plates[i - (soups.length - plates.length)];
      const file = uniqueFile((dirs ? `${plate ? CLIP_DIR[plate.mat] : isClothes(names[i]) ? 'fdm' : 'resin'}/` : '') + (S.group ? names[i] : `${base}_${names[i]}`));
      files.push({ name: file, data: new Uint8Array(await geo.writeBinaryStl(soups[i], 'Easy3D Key export').arrayBuffer()) });
      const sz = geo.soupBox(soups[i]).getSize(new THREE.Vector3());
      const chk = checks[i];
      lines.push(`${file}${plate ? ` (${plate.n} clip${plate.n === 1 ? '' : 's'})` : ''}: ${f1(sz.x)} × ${f1(sz.y)} × ${f1(sz.z)} mm · ${chk.watertight ? 'watertight ✓' : (chk.open + chk.nonManifold) + ' problem edges'}`);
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
    const { soup, warnings, usedBoolean } = await heavy.buildFinal(S.geometry, S.analysis.watertight, logos, busy);
    busy('Writing file…');
    const blob = geo.writeBinaryStl(soup, 'Easy3D Key export');
    const saved = await writeOrDownload(handle, blob, suggested);
    const box = geo.soupBox(soup).getSize(new THREE.Vector3());
    const [chk] = await heavy.checkParts([soup]);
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
if (!heavy.REMOTE) { // network mode: tell the person at this computer which address the other devices open
  fetch('/api/info').then((r) => r.json()).then((o) => { if (o.addresses?.length) toast(`Open to your network. On another PC on the same Wi-Fi, go to:\n${o.addresses[0]}`, false, 15000); }).catch(() => {});
}
window.app = { S, logos, measure, viewer, geo, loadFile, handleFiles, exportStl, setPreview, transformAll, THREE, K, planes: () => planes, Wp, shaftFit, takeWeaponOut };
