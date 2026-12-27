// Connections to real Lego and Duplo bricks: holes and stud sockets cut into a model, and axles, pins, bars, studs and plates
// that stick out of it. All sizes are the real bricks' own (mm), so they never scale with the model.
//
// Everything is built in the hole's own frame (geo.hardwareFrame): origin = where the model's surface was clicked, +z = into
// the model, x = along the rows of studs. "in" pieces are cut out of the model, "out" pieces are added to it.

/** pitch = stud to stud, d/h = a stud's width and height, plate/brick = heights, clr = a brick is this much smaller than its studs' space. */
export const SYSTEMS = {
  lego: { name: 'Lego', pitch: 8, d: 4.8, h: 1.8, plate: 3.2, brick: 9.6, beam: 7.8, clr: 0.2 },
  duplo: { name: 'Duplo', pitch: 16, d: 9.4, h: 4.5, plate: 9.6, brick: 19.2, beam: 0, clr: 0.2 },
};
/** Technic: axle (across, arm thickness), round pin (hole, wide mouth and how deep it is, the click lip), hand-held bar. */
export const AXLE = { d: 4.8, t: 1.83 };
export const PIN = { d: 4.8, mouth: 6.2, mouthH: 0.8, len: 8, lip: 5.3 };
export const BAR = 3.18;
const SLEEVE = { axle: 7.8, pin: 7.8, bar: 6.2 }; // outside of the round sleeve built around a hole
const COLLAR = { axle: 7.4, pin: 7.4, bar: 5.4 }; // outside of the collar a printed axle / pin / bar stands on
const LAP = 0.6; // how far a plate or brick reaches into the model, so the two are really joined
const isRod = (k) => k === 'axle' || k === 'pin' || k === 'bar';

/** Usual gap per side: holes a little bigger than the real part, printed parts a little smaller. */
export function legoGap(kind, way) {
  if (way === 'in') return { axle: 0.1, pin: 0.06, bar: 0.08, stud: 0.1, block: 0.15 }[kind];
  return { axle: 0.06, pin: 0.05, bar: 0.04, stud: 0, block: 0.1 }[kind];
}
/** Usual length / depth (mm). */
export function legoLen(kind, way, block = 'brick', sys = 'lego') {
  if (kind === 'block') return SYSTEMS[sys][block] || SYSTEMS[sys].brick;
  if (kind === 'pin') return way === 'in' ? 8.2 : 7.6;
  return kind === 'bar' ? 10 : way === 'in' ? 8 : 7.6;
}
export const blockHeight = (h) => SYSTEMS[h.sys][h.block] || SYSTEMS[h.sys].brick;
/** Radius of the hole itself (to its furthest corner), for measuring the wall around it. */
export const legoHoleR = (h) => (h.kind === 'bar' ? BAR / 2 : (h.kind === 'pin' ? PIN.d : AXLE.d) / 2) + h.gap;
export const sleeveR = (h) => SLEEVE[h.kind] / 2;
/** Stud centres of an nx × ny block, centred on the origin. */
export function studGrid(sys, nx, ny) {
  const p = SYSTEMS[sys].pitch, out = [];
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) out.push([(i - (nx - 1) / 2) * p, (j - (ny - 1) / 2) * p]);
  return out;
}

/** The solids of one Lego connection, moved by the matrix M: { trim (cut first), add (joined on), cut (cut last) }, each or null. The caller deletes them. */
export function legoSolids(wasm, h, M) {
  const { Manifold, CrossSection } = wasm, del = [], keep = (m) => { del.push(m); return m; };
  const S = SYSTEMS[h.sys] || SYSTEMS.lego, g = Math.max(h.gap || 0, 0), b = Math.max(h.base || 0, 0), out = h.way === 'out';
  const reach = h.reach || 1000, root = Math.max(h.root ?? 3, 0.5);
  const seg = (r) => Math.max(32, Math.min(96, Math.round(r * 16)));
  const cone = (r0, r1, z0, z1) => keep(keep(Manifold.cylinder(Math.max(z1 - z0, 0.01), r0, r1, seg(Math.max(r0, r1)))).translate([0, 0, z0]));
  const cyl = (r, z0, z1) => cone(r, r, z0, z1);
  const box = (x, y, z0, z1) => keep(keep(Manifold.cube([2 * x, 2 * y, z1 - z0])).translate([-x, -y, z0]));
  const at = (m, [x, y]) => keep(m.translate([x, y, 0]));
  const union = (l) => (l.length === 1 ? l[0] : keep(Manifold.union(l)));
  const cross = (d, t, z0, z1) => {
    const a = keep(CrossSection.square([d + 1, t], true)), c = keep(CrossSection.square([t, d + 1], true));
    const x = keep(keep(a.add(c)).intersect(keep(CrossSection.circle(d / 2, 64))));
    return keep(keep(x.extrude(z1 - z0)).translate([0, 0, z0]));
  };
  let trim = [], add = [], cut = [];
  try {
    if (isRod(h.kind)) {
      const L = Math.max(h.len, 0.5);
      if (!out) {
        const r = legoHoleR(h), z1 = h.through ? reach : L - b, top = -b - (r + 2);
        if (h.kind === 'axle') cut.push(cross(AXLE.d + 2 * g, AXLE.t + 2 * g, top, z1));
        else cut.push(cyl(r, top, z1));
        if (h.kind === 'pin') {
          const rm = PIN.mouth / 2 + g;
          cut.push(cyl(rm, top, -b + PIN.mouthH + g)); // the pin's collar sits in here
          if (h.click && !h.through && L >= PIN.len) cut.push(cyl(rm, -b + PIN.len - PIN.mouthH - g, -b + Math.min(L, PIN.len + 0.4))); // and its lip opens out in here
        }
        if (b > 0) add.push(cyl(sleeveR(h), -b, L - b + 1.5));
      } else {
        const z0 = -b - L, c = 0.45;
        const rod = (r) => union([cone(r - c, r, z0, z0 + 0.6), cyl(r, z0 + 0.6 - 1e-3, root)]); // a tapered tip finds the hole easily
        if (h.kind === 'axle') add.push(keep(cross(AXLE.d - 2 * g, AXLE.t - 2 * g, z0, root).intersect(rod(AXLE.d / 2 - g))));
        else if (h.kind === 'pin' && h.click) { // two springy halves with a lip: needs a plastic that bends
          const r = PIN.d / 2 - g, lip = PIN.lip / 2;
          let m = union([rod(r), cone(r - 0.1, lip, z0, z0 + 0.4), cone(lip, r, z0 + 0.4 - 1e-3, z0 + 0.8)]);
          const slot = Math.min(L - 1.2, 6);
          m = keep(m.subtract(union([cyl(1.55, z0 - 1, z0 + slot), box(0.5, 5, z0 - 1, z0 + slot)])));
          add.push(m);
        } else add.push(rod((h.kind === 'bar' ? BAR : PIN.d) / 2 - g));
        if (b > 0) add.push(cyl(COLLAR[h.kind] / 2, -b, root));
      }
    } else {
      const nx = Math.max(1, Math.round(h.nx)), ny = Math.max(1, Math.round(h.ny));
      const X = (nx * S.pitch - S.clr) / 2, Y = (ny * S.pitch - S.clr) / 2, deep = S.h + 0.2;
      const beam = h.kind === 'block' && h.block === 'beam';
      /** What takes the studs, from the underside z0 upwards. */
      const under = (z0, studs, tubes) => {
        const r = S.d / 2 + g;
        if (!tubes) { const one = cyl(r, z0 - 2, z0 + deep); return studs.map((s) => at(one, s)); }
        // like a real brick: hollow, with tubes that hold each stud between them and the wall
        const p = S.pitch;
        let m = box((nx - 1) * p / 2 + r, (ny - 1) * p / 2 + r, z0 - 2, z0 + deep);
        const posts = nx > 1 && ny > 1 ? studGrid(h.sys, nx - 1, ny - 1) : nx * ny > 1 ? studGrid(h.sys, Math.max(nx - 1, 1), Math.max(ny - 1, 1)) : [];
        const pr = (nx > 1 && ny > 1 ? p * Math.SQRT1_2 : p / 2) - S.d / 2 - g;
        if (posts.length) { const one = cyl(pr, z0, z0 + deep + 1); m = keep(m.subtract(union(posts.map((s) => at(one, s))))); }
        return [m];
      };
      if (h.kind === 'stud' && !out) {
        const base = h.cover === 'base';
        if (h.flat) trim.push(base ? box(reach * 2, reach * 2, -reach * 2, 0) : box(X, Y, -6, 0));
        cut.push(...under(0, base ? h.studs || [] : studGrid(h.sys, nx, ny), !base && h.style === 'tubes'));
      } else if (h.kind === 'stud') {
        const r = S.d / 2 - g, one = union([cyl(r, -b - S.h + 0.2, root), cone(r - 0.2, r, -b - S.h, -b - S.h + 0.2 + 1e-3)]);
        add.push(...studGrid(h.sys, nx, ny).map((s) => at(one, s)));
        if (b > 0) add.push(box(X, Y, -b, root));
        if (h.flat) trim.push(box(X + 0.2, Y + 0.2, -b - S.brick - 1, -b));
      } else if (!out) { // a pocket for a whole brick, plate or beam
        const H = blockHeight(h), z1 = h.through ? reach : Math.max(h.len, 0.5), end = h.pose === 'end';
        const x = (end ? H / 2 : X) + g, y = Y + g, top = -(Math.min(Math.hypot(x, y), 10) + 2);
        if (beam && !end) {
          const c = cyl(y, top, z1), half = X - Y;
          cut.push(at(c, [-half, 0]), at(c, [half, 0]));
          if (half > 0) cut.push(box(half, y, top, z1));
        } else cut.push(box(x, y, top, z1));
      } else { // a plate or brick under the model, open underneath for studs
        const H = blockHeight(h), z0 = LAP - H;
        trim.push(box(X, Y, z0 - 30, z0)); // a pointed foot sunk into the plate mustn't poke out under it
        add.push(box(X, Y, z0, LAP));
        cut.push(...under(z0, studGrid(h.sys, nx, ny), h.style === 'tubes'));
      }
    }
    const done = (l) => (l.length ? union(l).transform(M) : null);
    return { trim: done(trim), add: done(add), cut: done(cut) };
  } finally { for (const m of del) m.delete(); }
}
