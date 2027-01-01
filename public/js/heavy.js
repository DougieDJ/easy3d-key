// Decides where the heavy work happens. In a browser on the computer that runs Easy3D Key: right here, as always.
// In a browser on another device (network mode): on the computer that runs Easy3D Key, so a small PC only has to show the model.
import * as geo from './geo.js';
import * as thin from './thin.js';
import * as joint from './joint.js';
import * as repair from './repair.js';
import * as hollow from './hollow.js';
import * as seam from './seam.js';
import * as clothes from './clothes.js';
import { pack, unpack } from './wire.js';

export const REMOTE = !/^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(location.hostname);
const LOST = 'Lost the connection to the computer that runs Easy3D Key. Check that it is on, awake and still has its window open, then try again. Your model is still here.';

/** Run a job on the other computer. The answer is a stream of frames: type (1 byte), length (8 bytes), data. */
async function ask(job, args, say = () => {}) {
  const sent = pack(args);
  let res;
  try { res = await fetch('/api/job/' + job, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: sent.bytes }); }
  catch { throw new Error(LOST); }
  if (!res.ok) throw new Error((await res.text().catch(() => '')) || LOST);
  sent.bytes = null;
  const reader = res.body.getReader();
  const head = new Uint8Array(9);
  let headN = 0, data = null, dataN = 0;
  for (;;) {
    let r;
    try { r = await reader.read(); } catch { throw new Error(LOST); }
    if (r.done) throw new Error(LOST);
    let c = r.value;
    while (c.length || (data && dataN === data.length)) {
      if (!data) {
        const n = Math.min(9 - headN, c.length);
        head.set(c.subarray(0, n), headN); headN += n; c = c.subarray(n);
        if (headN < 9) break;
        data = new Uint8Array(new DataView(head.buffer).getFloat64(1)); dataN = 0;
      }
      const n = Math.min(data.length - dataN, c.length);
      data.set(c.subarray(0, n), dataN); dataN += n; c = c.subarray(n);
      if (dataN < data.length) break;
      const type = head[0], got = data;
      data = null; headN = 0;
      if (type === 1) say(JSON.parse(new TextDecoder().decode(got)));
      else if (type === 3) throw new Error(new TextDecoder().decode(got));
      else return unpack(got, sent.arrays).value;
    }
  }
}

/** Building the shown model never fails because of the network: this device then does it itself. */
async function orHere(job, args, here) {
  if (!REMOTE) return here();
  try { return await ask(job, args); }
  catch (e) { console.warn(job + ': doing it on this device instead.', e); return here(); }
}

// each of these takes the same arguments as the function it stands in for
export const weldModel = (soup) => orHere('weldModel', [soup], () => geo.geometryFromSoup(soup));
export const weldParts = (soups) => orHere('weldParts', [soups], () => geo.geometryFromParts(soups));
export const checkParts = (soups) => orHere('checkParts', [soups], () => soups.map((s) => geo.analyze(geo.previewGeometry(s))));
export const splitAll = (soups) => orHere('splitAll', [soups], () => soups.map((s) => geo.splitSolids(s)));

export const cropSoup = (...a) => (REMOTE ? ask('cropSoup', a) : geo.cropSoup(...a));
export const splitPartsWithKeys = (soups, o, keys) => (REMOTE
  ? ask('splitPartsWithKeys', [soups.map((s, i) => (keys.some((k) => (k.part ?? 0) === i) ? s : null)), o, keys], o.progress)
  : geo.splitPartsWithKeys(soups, o, keys));
// hidden cuts: away from the host only the part itself is kept here, and the host remembers its own prepared copy
export const prepSeam = async (soup) => (REMOTE ? { soup } : seam.prepSeam(soup));
export const planSeams = (mesh, M, list) => (REMOTE ? ask('planSeams', [mesh.soup, M, list]) : seam.planSeams(mesh, M, list));
export const hideCut = (mesh, M, o, keys, say) => (REMOTE ? ask('hideCut', [mesh.soup, M, o, keys], say) : seam.hideCut(mesh, M, o, keys, say));
export const takeWeaponOut = (soup, o, say) => (REMOTE ? ask('takeWeaponOut', [soup, o], say) : geo.takeWeaponOut(soup, o, say));
export const cutJoints = (parts, names, specs, say) => (REMOTE ? ask('cutJoints', [parts, names, specs], say) : joint.cutJoints(parts, names, specs, say));
export const hollowPiece = (soup, wall, counts, say) => (REMOTE ? ask('hollowPiece', [soup, wall, counts], say) : hollow.hollowPiece(soup, wall, counts, say));
export const makeClothes = (cloth, bodies, o, say) => (REMOTE ? ask('makeClothes', [cloth, bodies, o], say) : clothes.makeClothes(cloth, bodies, o, say));
export const repairGeometry = async (g) => (REMOTE ? ask('repairGeometry', [g]) : repair.repairGeometry(g));
export const rebuildSolid = (g, progress) => (REMOTE ? ask('rebuildSolid', [g], progress) : repair.rebuildSolid(g, progress));
export const measureAll = (soups, say) => ask('measureAll', [soups], say);
export const thicken = (soup, m, minT) => (REMOTE ? ask('thicken', [soup, minT]) : thin.thickenAndMeasure(soup, m, minT));

export function buildFinal(g, watertight, logos, progress) {
  const items = logos.items.filter((i) => i.mesh);
  if (!REMOTE || !items.length) return geo.buildFinal(g, watertight, logos, progress);
  return ask('buildFinal', [g, watertight, items.map((i) => ({ name: i.name, mode: i.mode, mesh: true, tool: logos.toolGeometry(i) }))], progress);
}

export function cutHardware(parts, items, say) {
  if (!REMOTE) return geo.cutHardware(parts, items, say);
  const shapes = new Map(); // a shape lives in this browser's geometry engine, so its mesh is sent instead
  const plain = (s) => { if (!shapes.has(s)) shapes.set(s, { soup: geo.manifoldToSoup(s.man), size: s.size }); return shapes.get(s); };
  return ask('cutHardware', [parts, items.map((h) => (h.shape ? { ...h, shape: plain(h.shape) } : h))], say);
}

/** STEP / IGES: read here only when this is the computer that runs the app. */
export const readCad = (bytes, ext) => ask('readCad', [bytes, ext]);
