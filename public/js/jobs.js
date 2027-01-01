// The heavy work, as run by the computer that hosts Easy3D Key when another device on the network asks for it.
// Each job gets (say, ...arguments). heavy.js is the asking side.
import * as geo from './geo.js';
import * as thin from './thin.js';
import * as joint from './joint.js';
import * as repair from './repair.js';
import { hollowPiece } from './hollow.js';
import * as seam from './seam.js';
import { makeClothes } from './clothes.js';

/** A ready-made model: joined-up mesh, its check, and how many loose pieces each part has. */
function ready(g, soups) {
  g.userData = { check: geo.analyze(g), pieces: soups.map((s) => geo.splitSolids(s).length) };
  return g;
}

/** The part a hidden cut was last planned on, kept ready: the same one is asked about again each time its plane moves. */
let last = null;
async function ready4seam(soup) {
  if (!last || last.soup.length !== soup.length || last.soup.some((x, i) => x !== soup[i])) last = { soup: soup.slice(), mesh: await seam.prepSeam(soup) };
  return last.mesh;
}

export const JOBS = {
  weldModel: (say, soup) => { const g = geo.geometryFromSoup(soup); return ready(g, geo.partSoups(g)); },
  weldParts: (say, soups) => { const g = geo.geometryFromParts(soups); return ready(g, geo.partSoups(g)); },
  checkParts: (say, soups) => soups.map((s) => geo.analyze(geo.previewGeometry(s))),
  splitAll: (say, soups) => soups.map((s) => geo.splitSolids(s)),
  cropSoup: (say, ...a) => geo.cropSoup(...a),
  splitPartsWithKeys: async (say, soups, o, keys) => (await geo.splitPartsWithKeys(soups, { ...o, progress: say }, keys)).map((r) => (r.side ? r : { ...r, soup: null })),
  buildFinal: (say, g, watertight, tools) => geo.buildFinal(g, watertight, { items: tools, toolGeometry: (t) => t.tool }, say),
  takeWeaponOut: (say, soup, o) => geo.takeWeaponOut(soup, o, say),
  cutJoints: (say, ...a) => joint.cutJoints(...a, say),
  cutHardware: async (say, parts, items) => {
    const wasm = await geo.getManifold();
    const made = new Map(); // the user's own cut-out shapes, by the mesh that was sent
    try {
      const use = items.map((h) => {
        if (!h.shape) return h;
        if (!made.has(h.shape.soup)) made.set(h.shape.soup, geo.soupToManifold(wasm, h.shape.soup));
        return { ...h, shape: { man: made.get(h.shape.soup), size: h.shape.size } };
      });
      return await geo.cutHardware(parts, use, say);
    } finally { for (const m of made.values()) m.delete(); }
  },
  repairGeometry: (say, g) => { const r = repair.repairGeometry(g); ready(r.geometry, geo.partSoups(r.geometry)); return r; },
  rebuildSolid: async (say, g) => { const out = await repair.rebuildSolid(g, say); return ready(out, geo.partSoups(out)); },
  measureAll: (say, soups) => {
    const list = [];
    soups.forEach((sp, part) => thin.solidsOf(sp).forEach((soup) => list.push({ part, soup })));
    let t0 = performance.now();
    list.forEach((s, i) => {
      s.m = thin.measureSolid(s.soup);
      if (performance.now() - t0 > 250) { say(`Measuring wall thickness… ${i + 1} / ${list.length} pieces`); t0 = performance.now(); }
    });
    return list;
  },
  planSeams: async (say, soup, ...a) => seam.planSeams(await ready4seam(soup), ...a),
  hideCut: async (say, soup, ...a) => seam.hideCut(await ready4seam(soup), ...a, say),
  makeClothes: (say, ...a) => makeClothes(...a, say),
  hollowPiece: (say, ...a) => hollowPiece(...a, say),
  thicken: (say, soup, minT) => thin.thickenAndMeasure(soup, null, minT),
};
