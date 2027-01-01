// Joints held by a screw and nut, with pockets cut into both limbs: ball joints (a ball on one limb, a cup or two on the
// other) and hinges (a door hinge whose pin is the bolt: a fork leaf on one limb, a tongue leaf on the other).
//
// Everything is built in the joint's own frame and then moved into place by J.M (a column-major 4x4, local -> model):
//   origin = the ball's centre, +z = along the limb towards the ball side, +x = the screw (head on +x, nut on -x).
// The pieces are printed on their own and slid into the limbs: the socket's tail goes into one limb, the ball's tail into
// the other, and the screw runs across through the cups and a flared hole in the ball. Tighten it and the cups squeeze the
// ball (stiff, holds a pose); loosen it and the joint moves easily. The ball turns freely about the screw and tilts
// sideways as far as the flare allows. No snap fits, nothing has to bend: made for rigid resin.
// Without a screw: a slide-in ball can turn on a metal rod glued into the socket's walls, and the two screwless styles close
// two half shells round the ball and glue them into the limb ('ring': a round cup, 'clamp': two cups on a shared plug).
import { getManifold, soupToManifold, manifoldToSoup, splitComponents, analyze, previewGeometry } from './geo.js';

/** Metric screws M1 to M10: bolt clearance hole, hex nut (s = across the flats, m = thickness), button and cap heads (dk = across, k = height), mm. */
export const SCREWS = {
  M1: { clr: 1.2, nut: { s: 2.5, m: 0.8 }, button: { dk: 2.0, k: 0.6 }, cap: { dk: 2.0, k: 1.0 } },
  M2: { clr: 2.4, nut: { s: 4, m: 1.6 }, button: { dk: 3.5, k: 1.1 }, cap: { dk: 3.8, k: 2 } },
  M3: { clr: 3.4, nut: { s: 5.5, m: 2.4 }, button: { dk: 5.7, k: 1.65 }, cap: { dk: 5.5, k: 3 } },
  M4: { clr: 4.5, nut: { s: 7, m: 3.2 }, button: { dk: 7.6, k: 2.2 }, cap: { dk: 7, k: 4 } },
  M5: { clr: 5.5, nut: { s: 8, m: 4.7 }, button: { dk: 9.5, k: 2.75 }, cap: { dk: 8.5, k: 5 } },
  M6: { clr: 6.6, nut: { s: 10, m: 5.2 }, button: { dk: 10.5, k: 3.3 }, cap: { dk: 10, k: 6 } },
  M8: { clr: 9, nut: { s: 13, m: 6.8 }, button: { dk: 14, k: 4.4 }, cap: { dk: 13, k: 8 } },
  M10: { clr: 11, nut: { s: 16, m: 8.4 }, button: { dk: 17.5, k: 5.5 }, cap: { dk: 16, k: 10 } },
};
/** The biggest screw whose nut (and head) fits inside a hinge knuckle this many mm across, with a wall round it. */
export function hingeScrew(knuckle, head = 'button', fits = () => true) {
  const names = Object.keys(SCREWS);
  for (let i = names.length - 1; i > 0; i--) {
    const S = SCREWS[names[i]];
    const nutD = (2 * (S.nut.s + 0.2)) / Math.sqrt(3), headD = head === 'grub' ? 0 : (S[head] || S.button).dk + 0.5;
    if (Math.max(nutD, headD) + 1.6 <= knuckle && fits(S)) return names[i];
  }
  return names[0];
}
/** The screw that suits a ball of this size (mm across): the joint scales smoothly, the screw jumps from size to size. */
export function autoScrew(ball, style = 'two') {
  if (style === 'slide') { // the hole must leave a good ring of ball for the fork's cheeks to grip
    for (const n of ['M5', 'M4', 'M3', 'M2']) if (SCREWS[n].clr / 2 + 0.05 <= 0.15 * ball) return n;
    return 'M1';
  }
  return ball < 7 ? 'M1' : ball < 10 ? 'M2' : ball < 14 ? 'M3' : ball < 18 ? 'M4' : 'M5';
}
/** Metal rods, wire and drill bits a slide-in ball can turn on (mm across). */
export const RODS = [0.5, 0.8, 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
/** The rod that suits a ball this many mm across. */
export const autoRod = (ball) => [...RODS].reverse().find((d) => d / 2 + 0.1 <= 0.14 * ball) ?? RODS[0];
/** Is this ball joint held without a screw, by two halves glued round the ball? */
export const screwless = (J) => J.kind !== 'hinge' && (J.style === 'ring' || J.style === 'clamp');
/** Does this ball turn on a glued rod? (Joints made before rods existed have no `hold`: they keep their screw.) */
export const onRod = (J) => J.kind !== 'hinge' && J.style === 'slide' && J.hold === 'rod';
const LENGTHS = [2, 2.5, 3, 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 25, 30, 35, 40, 45, 50];

/** Default settings of a new joint (sizes in mm, angles in degrees). */
export const JOINT_DEFAULTS = {
  style: 'slide',   // 'slide' = one forked socket the ball slides into, held by the screw: no loose printed parts;
                    // 'two' = two cups clamp the ball; 'one' = one cup and a small domed washer under the screw head
                    // 'ring' / 'clamp' = no screw: two halves glued round the ball (see screwlessDims)
  hold: 'rod',      // slide-in only: 'rod' = a metal rod glued into the socket's walls; 'bolt' = the screw and nut
  rodD: 0,          // rod across (mm); 0 = sized to the ball
  wall: 0,          // the socket's outer wall (mm); 0 = sized to the ball (slide-in and ring)
  clasp: 0,         // screwless: how thick the two halves are round the ball, in % of the ball across; 0 = automatic (see claspOf)
  snug: 0.02,       // screwless: the two halves in their tapered pocket, each side
  screw: 'auto',    // 'auto' | 'M1'..'M5'
  head: 'button',   // 'button' | 'cap' | 'grub' (headless: a nut on both ends)
  gap: 0.1,         // ball to cup, all round (tried in print on a screwless one: 0 was too tight)
  split: 0.3,       // between the two cups (or cup and washer), so tightening closes them on the ball
  fit: 0.15,        // tail to its pocket in the limb (room for glue)
  clear: 0.3,       // joint to the limb around it
  flare: 20,        // sideways tilt of the ball, each way
  bend: 30,         // how far the limbs can bend at the joint before they touch, each way
  limbGap: 0.5,     // the narrowest gap between the two limbs, at the joint
  merge: 'both',    // 'none' | 'A' | 'B' | 'both': fuse the socket (A) and/or the ball (B) into its limb instead of gluing a tail in
};
/** Is this side's piece (A = socket or fork, B = ball or tongue) fused into its limb? */
const merged = (J, side) => J.merge === 'both' || J.merge === side;

/**
 * J.pose: how far the limbs are already bent where the joint goes (degrees about the screw, + = towards +y; 0 = straight).
 * The joint's frame is the mitre between the limbs: z = 0 is the cut, one limb leaves at half the pose from -z, the other
 * at half the pose from +z. Each piece is turned with its own limb about the screw, so the joint is built already bent.
 */
export const maxPose = (J) => (J.kind === 'hinge' ? 105 : 90);
/** A hinge folds this far from straight before its own arms touch. */
export const HINGE_FOLD = 115;
/** And a ball joint, before the ball's neck meets the socket's tail. */
export const BALL_FOLD = 100;
const poseOf = (J) => Math.max(-maxPose(J), Math.min(maxPose(J), J.pose || 0));
/** A mitre cut is longer than a straight one: how far out it has to reach across the bend. */
const mitre = (J) => 1 / Math.cos((poseOf(J) * Math.PI) / 360);
/** The same when the limbs then fold a further f degrees: they meet further out (a joint made straight keeps its set reach). */
const folded = (J, f) => (J.pose ? 1 / Math.cos((Math.min(HINGE_FOLD, Math.max(Math.abs(poseOf(J)), f)) * Math.PI) / 360) : 1);
/** How much further a hinge can bend each way from the pose it is built in. */
export const hingeBend = (J) => ({ F: Math.max(0, Math.min(J.bendF, HINGE_FOLD - poseOf(J))), B: Math.max(0, Math.min(J.bendB, HINGE_FOLD + poseOf(J))) });

/**
 * How far out from the middle the hole to one end of the screw goes ('head' = +x, 'nut' = -x). Apart from J.reach, which is
 * only how far the limbs are cut apart: a joint deep inside a thick limb can have a small cut and still a long, narrow hole
 * for the nut, the screw or the pin. J.headReach / J.nutReach = set by hand; J.headOut / J.nutOut = measured to the outside.
 */
const holeTo = (J, end) => J[`${end}Reach`] ?? J[`${end}Out`] ?? (J.reach || 0) + 2;

/** The fork has J.forkN knuckles (2 to 6), the tongue one fewer, in between them. */
const forkCount = (J) => Math.max(2, Math.min(6, Math.round(J.forkN || 2)));
/**
 * Share a hinge's width out along the bolt: the tongue's knuckles get c mm between them, the fork's get the rest. All of the
 * fork's are the same, unless the two outer ones need more (`need` mm) to hold the nut and head: then the inner ones give it up.
 * Returns fork / tongue = [[x0, x1], ...] from -x to +x, o = an outer knuckle, thinnest = the thinnest of them all.
 */
function knuckles(J, span, c, need = 0) {
  const n = forkCount(J), t = n - 1, ga = J.split, ct = c / t, rest = span - c - 2 * t * ga;
  let o = rest / n, inner = o;
  if (n > 2 && o < need) { inner = Math.max(Math.min(1, o), (rest - 2 * need) / (n - 2)); o = (rest - (n - 2) * inner) / 2; }
  const fork = [], tongue = [];
  let x = -span / 2;
  for (let i = 0; i < n; i++) {
    const w = i === 0 || i === n - 1 ? o : inner;
    fork.push([x, x + w]); x += w + ga;
    if (i < t) { tongue.push([x, x + ct]); x += ct + ga; }
  }
  return { fork, tongue, o, inner, ct, n, thinnest: n > 2 ? Math.min(o, inner, ct) : Infinity };
}

/** Default settings of a new hinge: a door hinge with a bolt for its pin, for a knee, an elbow or a wing. */
export const HINGE_DEFAULTS = {
  kind: 'hinge',
  screw: 'auto',    // 'auto' | 'M1'..'M10'
  head: 'button',
  gap: 0.3,         // round each knuckle (and between a knuckle and the other leaf)
  split: 0.15,      // between the knuckles along the bolt, so tightening clamps them
  fit: 0.15,
  merge: 'none',
  clear: 0.3,
  bendF: 60,        // how far the limbs can bend towards +y (forwards) before they touch
  bendB: 60,        // and towards -y
  limbGap: 0.5,
  forkN: 2,         // knuckles on the fork; the tongue has one fewer, in between (2 + 1, 3 + 2, ... 6 + 5)
  mid: 50,          // % of the width taken by the tongue's knuckles together; the fork's share the rest
  pin: 'bolt',      // 'bolt' = a screw and nut; 'printed' = a printed pin with a round head, glued into the far wall
  pinD: 0,          // printed pin across (mm); 0 = sized to the knuckle
  pinFit: 0.1,      // round the printed pin in the middle knuckle: smaller is stiffer (holds a pose), bigger turns freely
};
/** Default settings of a new tube hinge: the same hinge turned from a round bar (a clevis), so it sits inside a round limb. */
export const TUBE_DEFAULTS = {
  ...HINGE_DEFAULTS,
  shape: 'tube',    // knuckle = the bar's size across; no width setting (it is as wide as the bar)
  mid: 40,
  merge: 'both',    // comes out as part of the two limbs: nothing loose but the bolt and nut
};
/** The biggest screw for a round bar this many mm across: its nut and head sit outside on small flats, leaving a good wall either side of the slot. */
export function tubeScrew(across, mid = 40, split = 0.15, head = 'button', forkN = 2) {
  const names = Object.keys(SCREWS), T = across / 2;
  for (let i = names.length - 1; i > 0; i--) {
    const { seat, xf } = tubeSeat(T, SCREWS[names[i]], head);
    if (seat <= 0.8 * T && tubeWall(T, xf, mid, split, forkN) >= tubeWallMin(T, forkN)) return names[i];
  }
  return names[0];
}
/** Each of the fork's walls on a tube hinge, between its flats, and the least it should be. */
const tubeWall = (T, xf, mid, split, forkN) => (2 * xf - (2 * T * mid) / 100 - 2 * (forkN - 1) * split) / forkN;
const tubeWallMin = (T, forkN) => Math.max(1, (0.4 * T) / forkN);
/** Flat for the nut and head on the side of a round bar: its radius, and how far from the middle it sits. */
function tubeSeat(T, S, head) {
  const nutC = (S.nut.s + 0.2) / Math.sqrt(3), hd = head === 'grub' ? null : S[head] || S.button;
  const seat = Math.max(nutC, hd ? hd.dk / 2 + 0.25 : 0) + 0.3;
  return { nutC, hd, seat, xf: Math.sqrt(Math.max(T * T - seat * seat, 0.01)) };
}
/** Printed pin size for a knuckle this many mm across. */
export const autoPin = (knuckle) => Math.max(1, Math.min(knuckle - 2, Math.round(knuckle * 0.4 * 2) / 2));
/** Printed pin size for a round bar this many mm across: as big as leaves a good wall either side of the slot. */
export function tubePin(across, mid = 40, split = 0.15, forkN = 2) {
  const T = across / 2;
  let pd = autoPin(across);
  for (; pd > 1; pd -= 0.5) { const b = pd * 0.8 + 0.45; if (b < 0.8 * T && tubeWall(T, Math.sqrt(T * T - b * b), mid, split, forkN) >= tubeWallMin(T, forkN)) break; }
  return pd;
}
/** Default settings for a joint of this kind ('ball', 'hinge' or 'tube'). */
export const jointDefaults = (kind) => structuredClone(kind === 'tube' ? TUBE_DEFAULTS : kind === 'hinge' ? HINGE_DEFAULTS : { kind: 'ball', ...JOINT_DEFAULTS });

/** Every size of a joint, worked out from its settings. */
export function jointDims(J) {
  return J.shape === 'tube' ? tubeDims(J) : J.kind === 'hinge' ? hingeDims(J) : ballDims(J);
}

/** The screw Auto picks for a hinge: with more knuckles, also one whose nut and head don't squeeze the inner ones thin. */
export const autoHingeScrew = (J) => hingeScrew(J.knuckle, J.head, forkCount(J) === 2 ? undefined : (S) => {
  const need = Math.max(S.nut.m + 0.2, J.head === 'grub' ? 0 : (S[J.head] || S.button).k + 0.3) + 1.5;
  const K = knuckles(J, J.width, Math.max(1, (J.width * (J.mid ?? 38)) / 100), need);
  return K.o >= need - 0.01 && K.inner >= Math.max(1, K.ct / 2);
});

/**
 * A hinge, in its own frame: x = the bolt (head on +x, nut on -x), z = along the limb (fork leaf on -z, tongue leaf on +z),
 * the hinge bends about x, towards +y or -y.
 *   r = knuckle radius, W = width along the bolt, c = the tongue's knuckles together, o = each outer knuckle (the fork's),
 *   K = every knuckle's place along the bolt,
 *   La = from the bolt to where each leaf's tail starts, ty = half the tail's thickness.
 */
function hingeDims(J) {
  const r = J.knuckle / 2, W = J.width, g = J.gap, ga = J.split;
  const c = Math.max(1, (W * (J.mid ?? 38)) / 100);
  const walls = (need) => { const K = knuckles(J, W, c, need + 1.5); return { K, o: K.o, ct: K.ct, thin: K.thinnest < 0.6, slim: K.thinnest < 0.99 }; };
  const La = 1.5 * r + g, ty = 0.8 * r;
  const Rs = r + J.clear, Rsw = Math.hypot(r, La) + J.clear;
  const common = { kind: 'hinge', r, W, c, ga, La, ty, Rs, Rsw, Ro: r, tailStart: La, tailMax: Math.max(W, 2 * J.knuckle) };
  if (J.pin === 'printed') { // a printed pin: round head sunk into the near wall, shank glued into the far wall
    const pd = J.pinD > 0 ? J.pinD : autoPin(J.knuckle);
    const headR = pd * 0.8 + 0.15, headK = Math.max(0.6, Math.round(pd * 0.35 * 10) / 10), seatHead = headK + 0.2;
    const w = walls(seatHead), { o } = w;
    const wallR = 2 * headR + 1.2 > J.knuckle, wallX = o < seatHead + 0.8;
    return { ...common, ...w, printed: true, pd, screw: `⌀${pd} pin`, rc: pd / 2 + 0.15, rTongue: pd / 2 + Math.max(J.pinFit ?? 0.1, 0), rFar: pd / 2 + 0.05,
      headR, headK, seatHead, bore: headR + 0.3, nutM: 0, len: W - 0.2,
      weak: !wallX && o < seatHead + 1.49, wallR, wallX, tooBig: wallR || wallX || w.thin };
  }
  const screw = J.screw === 'auto' ? autoHingeScrew(J) : J.screw;
  const S = SCREWS[screw];
  const nutC = (S.nut.s + 0.2) / Math.sqrt(3), nutM = S.nut.m + 0.2;
  const head = J.head === 'grub' ? null : S[J.head] || S.button;
  const headR = head ? head.dk / 2 + 0.25 : 0;
  const seatHead = head ? head.k + 0.3 : nutM; // how deep the head (or the second nut) sinks into its knuckle
  const rc = S.clr / 2 + 0.05;
  const bore = Math.max(headR, nutC) + 0.3;
  const grip = head ? W - head.k - 0.3 : W; // under the head to the far face of the nut (a grub: nut face to nut face)
  const len = LENGTHS.find((l) => l >= grip - 0.05) || Math.ceil(grip);
  const lenMax = grip + Math.max(2, holeTo(J, 'nut') - W / 2);
  const w = walls(Math.max(nutM, seatHead)), { o } = w;
  const wallR = Math.max(2 * nutC, 2 * headR) + 1.2 > J.knuckle; // nut or head too wide for the knuckle
  const wallX = o < Math.max(nutM, seatHead) + 0.8; // outer knuckles too short for the nut or the head
  return { ...common, ...w, rc, rTongue: rc, rFar: rc, screw, S, nutC, nutM, head, headR, seatHead, bore, grip, len, lenMax, weak: !wallX && o < Math.max(nutM, seatHead) + 1.49, wallR, wallX, tooBig: wallR || wallX || w.thin };
}

/**
 * A tube hinge, in the same frame as a hinge. T = the bar's radius; the tongue's knuckles are c wide together, the fork's cheeks take
 * the rest. The nut and head sit outside on flats at x = -xf and +xf; o = the cheek's thickness there.
 */
function tubeDims(J) {
  const T = J.knuckle / 2, g = J.gap, ga = J.split;
  const c = Math.max(1, (2 * T * (J.mid ?? 40)) / 100);
  const La = 1.35 * T + g, rt = 0.7 * T;
  const common = { kind: 'hinge', tube: true, r: T, W: 2 * T, c, ga, La, rt, Rs: T + g, Rsw: T + g, Ro: T, tailStart: La, tailMax: 1.6 * T };
  const walls = (xf, seat) => {
    const K = knuckles(J, 2 * xf, c), o = K.o, wallR = seat > 0.92 * T, wallX = !wallR && o < 0.6, thin = K.thinnest < 0.6;
    return { xf, K, o, ct: K.ct, wallR, wallX, thin, slim: K.thinnest < 0.99, weak: !wallR && !wallX && o < tubeWallMin(T, K.n) - 0.01, tooBig: wallR || wallX || thin };
  };
  if (J.pin === 'printed') { // round head on the flat on the +x side, shank glued into the far cheek, flush with the bar
    const pd = J.pinD > 0 ? J.pinD : tubePin(J.knuckle, J.mid, ga, forkCount(J));
    const headR = pd * 0.8 + 0.15, headK = Math.max(0.6, Math.round(pd * 0.35 * 10) / 10), bore = headR + 0.3;
    const xf = Math.sqrt(Math.max(T * T - bore * bore, 0.01)), xEnd = Math.sqrt(Math.max(T * T - (pd * pd) / 4, 0.01));
    return { ...common, ...walls(xf, bore), printed: true, pd, screw: `⌀${pd} pin`, rc: pd / 2 + 0.15, rTongue: pd / 2 + Math.max(J.pinFit ?? 0.1, 0), rFar: pd / 2 + 0.05,
      headR, headK, bore, xEnd, len: xf + xEnd + headK };
  }
  const screw = J.screw === 'auto' ? tubeScrew(J.knuckle, J.mid, ga, J.head, forkCount(J)) : J.screw;
  const S = SCREWS[screw];
  const { nutC, hd: head, seat, xf } = tubeSeat(T, S, J.head);
  const rc = S.clr / 2 + 0.05;
  const grip = 2 * xf + S.nut.m * (head ? 1 : 2); // under the head to the far face of the nut
  const len = LENGTHS.find((l) => l >= grip - 0.05) || Math.ceil(grip);
  return { ...common, ...walls(xf, seat), rc, rTongue: rc, rFar: rc, screw, S, nutC, head, headR: head ? head.dk / 2 + 0.25 : 0, bore: seat, grip, len, lenMax: Math.max(len, grip + Math.max(2, holeTo(J, 'nut') - T)) };
}

/**
 * A slide-in ball joint: a round bar with a ball-shaped end (radius Ro), hollowed for the ball and slotted, so two cheeks
 * stand either side of it. The ball slides in along the limb, and the screw through both cheeks and the ball holds it there.
 * The nut and head sit outside on small flats, as on a tube hinge: x = -xf and +xf.
 *   tc = the cheek's thickness at the screw, rx / ry = half the neck's width across and along the way it swings.
 */
function slideDims(J) {
  const R = J.ball / 2, Ri = R + J.gap, tc = J.wall > 0 ? J.wall : Math.max(1.2, 0.35 * R); // (thin cheeks crack in rigid resin)
  if (onRod(J)) return rodDims(J, R, Ri, tc);
  const screw = J.screw === 'auto' ? autoScrew(J.ball, 'slide') : J.screw, S = SCREWS[screw];
  const { nutC, hd: head, seat } = tubeSeat(1, S, J.head);
  const xf = Ri + tc, Ro = Math.hypot(xf, seat), Rs = Ro + J.clear;
  const rc = S.clr / 2 + 0.05, holeOut = flaredHole(R, rc, J.flare);
  const La = 1.35 * Ro + J.clear, rt = 0.7 * Ro;
  const tip = Math.sqrt(Math.max(Ro * Ro - (Ri + Math.max(0.5, 0.1 * Ro)) ** 2, 0)); // cheeks stop here, before they get paper-thin
  const grip = 2 * xf + S.nut.m * (head ? 1 : 2);
  const len = LENGTHS.find((l) => l >= grip - 0.05) || Math.ceil(grip);
  return { kind: 'ball', slide: true, R, Ri, Ro, Rs, tc, wall: tc, xf, screw, S, nutC, head, seat, bore: seat, rc, holeOut, rx: 0.45 * R, ry: 0.6 * R, La, rt, tip, grip, len,
    lenMax: Math.max(len, grip + 2), tailStart: La, tailMax: 1.6 * Ro, weak: holeOut > 0.68 * R || tip < rc + 0.6, tooBig: holeOut > 0.85 * R || tip < rc + 0.2 };
}

/** Half the width of the ball's flared hole where it meets the ball's skin. */
function flaredHole(R, rc, flare) {
  const tan = Math.tan((flare * Math.PI) / 180);
  return rc + ((-rc * tan + Math.sqrt(Math.max(R * R * (1 + tan * tan) - rc * rc, 0))) / (1 + tan * tan)) * tan;
}
/**
 * The same slide-in joint on a metal rod: glued into both walls (rh = its hole there), loose in the ball (rc). No nut or head,
 * so no flats: the wall is tc thick all round, and the rod ends flush with it.
 */
function rodDims(J, R, Ri, tc) {
  const rod = J.rodD > 0 ? J.rodD : autoRod(J.ball), rc = rod / 2 + 0.1, rh = rod / 2 + 0.05;
  const Ro = Ri + tc, Rs = Ro + J.clear, holeOut = flaredHole(R, rc, J.flare);
  const tip = Math.sqrt(Math.max(Ro * Ro - (Ri + Math.max(0.5, 0.1 * Ro)) ** 2, 0));
  return { kind: 'ball', slide: true, rod, R, Ri, Ro, Rs, tc, wall: tc, xf: Ro, screw: `⌀${rod} rod`, bore: rh, rc, rh, holeOut, rx: 0.45 * R, ry: 0.6 * R,
    La: 1.35 * Ro + J.clear, rt: 0.7 * Ro, tip, len: Math.floor(20 * Math.sqrt(Math.max(Ro * Ro - rh * rh, 0))) / 10,
    tailStart: 1.35 * Ro + J.clear, tailMax: 1.6 * Ro, weak: holeOut > 0.68 * R || tip < rh + 0.6, tooBig: holeOut > 0.85 * R || tip < rh + 0.2 };
}

/** The halves' taper: pushed into the pocket they close on the ball. sink = how much further in than drawn they can go. */
const WEDGE = Math.tan((8 * Math.PI) / 180), SINK = 0.25;
/** How thick the halves of a screwless joint are round the ball (mm). Automatic: a fixed share of the ball from 10 mm up, and a growing one below that, where thin resin is brittle. */
function claspOf(J) {
  const small = Math.max(0, 10 - J.ball), pct = J.clasp > 0 ? J.clasp : J.style === 'ring' ? 10 + 5 * small : 15 + 4 * small;
  return Math.max(0.5, (pct / 100) * J.ball);
}
/**
 * A ball joint with no screw: two halves close round the ball and are glued into the socket's limb. x = across the two halves.
 * 'ring': half shells that fill a round cup. The ball tilts the same every way (tilt), until its neck meets the rim at z = h.
 *   d = the shells' outer radius at the rim.
 * 'clamp': two cups, one each side of the ball, leaning back (lean) so the front is open, on a plug shared half and half. The
 *   ball swings about x as far as the limbs let it; towards the cups it tilts until its neck meets one (tilt).
 *   o = where the cups' rims are cut off, px / py = half the plug's width, zp = how deep it goes.
 * Ro = the socket's outer radius, rn = the ball's neck, LaA = where the socket's tail starts.
 */
function screwlessDims(J) {
  const th = claspOf(J);
  const R = J.ball / 2, Ri = R + J.gap, wall = J.wall > 0 ? J.wall : Math.max(1.2, 0.3 * R), rn = 0.48 * R, deg = 180 / Math.PI;
  const D = { kind: 'ball', screwless: true, ring: J.style === 'ring', R, Ri, wall, clasp: th, rn, screw: 'no screw', bore: 0.1, weak: false, tooBig: false };
  if (D.ring) {
    D.h = Math.max(0.3 * R, Math.sqrt(Ri * Ri - R * R + 0.4 * R)); // past the ball's middle by enough of a lip (0.2 mm) to hold a tiny ball, or one with much room, in
    D.d = Ri + th;
    D.zb = Ri + Math.max(0.6, 0.5 * th); // the shells' flat bottom
    D.Ro = Math.hypot(D.d + wall, D.h);
    D.tilt = (Math.acos(Math.min(1, D.h / Ri)) - Math.asin(Math.min(1, rn / Ri))) * deg;
  } else {
    D.lean = 22;
    D.o = Math.min(0.588 * R, Ri * Math.cos(Math.acos((0.88 * R) / Ri) + (D.lean * Math.PI) / 180)); // with much room round the ball the cups reach further round, so it can't slip out at the front
    D.px = 0.92 * R; D.py = 0.52 * R;
    D.Rc = Ri + th; // the cups' outside
    D.Ro = Math.max(D.Rc, Math.hypot(D.px, D.py) + Math.max(0.8, 0.2 * R));
    D.zp = D.Rc + Math.max(2, 0.9 * R);
    D.tilt = Math.min(...[Ri, D.Rc].map((r) => 90 + D.lean - (Math.acos(D.o / r) + Math.asin(Math.min(1, rn / r))) * deg));
  }
  D.Rs = D.Ro + J.clear;
  D.La = 1.35 * D.Ro + J.clear;
  D.LaA = D.ring ? D.La : Math.max(D.La, D.zp + SINK + Math.max(1, 0.15 * R));
  D.rt = 0.7 * D.Ro;
  D.tailStart = D.La; D.tailStartA = D.LaA; D.tailMax = 1.6 * D.Ro;
  D.tilt = Math.max(0, D.tilt);
  D.bend = D.ring ? Math.min(J.bend, D.tilt) : J.bend; // more of a gap than the neck can use would only weaken the limbs
  return D;
}

/** Every size of a ball joint, worked out from its settings. */
function ballDims(J) {
  if (screwless(J)) return screwlessDims(J);
  if (J.style === 'slide') return slideDims(J);
  const R = J.ball / 2, g = J.gap;
  const Ri = R + g, w = Math.max(1, 0.28 * R), Ro = Ri + w, Rs = Ro + J.clear;
  const screw = J.screw === 'auto' ? autoScrew(J.ball) : J.screw;
  const S = SCREWS[screw];
  const nutC = (S.nut.s + 0.2) / Math.sqrt(3), nutM = S.nut.m + 0.2; // nut pocket: to a corner, and thick (0.1 mm all round)
  const t = Math.max(0.6, 0.12 * R); // wall under the nut and under the head
  const head = J.head === 'grub' ? null : S[J.head] || S.button;
  const headR = head ? head.dk / 2 + 0.25 : 0;
  const bossR = nutC + 0.8;
  const rt = 0.55 * Ro, rn = Math.min(0.6 * R, rt);
  const rw = (head ? headR : nutC) + 0.9; // one-cup washer
  const h = J.style === 'one' ? 0 : 0.2 * R;
  const rc = S.clr / 2 + 0.05;
  const tan = Math.tan((J.flare * Math.PI) / 180);
  const holeOut = rc + R * tan; // the flared hole where it comes out of the ball
  const bossHR = head ? headR + 0.8 : bossR; // ring round the head's seat (or the second nut)
  const bore = Math.max(bossR, bossHR, J.style === 'one' ? rw : 0) + 0.3;
  // the screw: from under its head (or the outer face of the head-side nut) to the far face of the nut
  const grip = 2 * Ri + 2 * t + nutM + (head ? 0 : nutM);
  const len = LENGTHS.find((l) => l >= grip - 0.05) || Math.ceil(grip);
  const lenMax = grip + Math.max(bore - 0.3, 2); // room past the nut, in the access hole
  return { kind: 'ball', R, Ri, w, Ro, Rs, screw, S, nutC, nutM, t, head, headR, bossR, bossHR, rt, rn, rw, h, rc, holeOut, bore, grip, len, lenMax,
    tailStart: Rs, tailMax: 2 * Ro, weak: holeOut > 0.8 * R, tooBig: nutC > Ro || holeOut >= R || bossHR > Ro + 1 };
}

/**
 * The solids of one joint, in model space (the caller deletes them):
 *   cutter = taken out of the limbs (room for the joint, the gap where the limbs bend, the screw access holes, the tail pockets)
 *   pockets = the tail pockets on their own ({ A, B }; null where the cutter already has it), for the other parts a merged tail runs into
 *   socket = cup with its tail, cap = second cup or the washer, ball = ball with its tail.
 * J: { ball, M (16 numbers), tailA (socket tail length past the joint), tailB (ball tail), reach (how far out the limbs are cut apart), headReach / nutReach (the holes to the screw's ends, see holeTo), ...JOINT_DEFAULTS }
 */
export function jointSolids(wasm, J) {
  return J.shape === 'tube' ? tubeSolids(wasm, J) : J.kind === 'hinge' ? hingeSolids(wasm, J) : screwless(J) ? screwlessSolids(wasm, J) : J.style === 'slide' ? slideSolids(wasm, J) : ballSolids(wasm, J);
}

/**
 * The solids of one hinge, in model space: cutter, and pieces fork (the outer knuckles, nut and head pockets, its tail
 * into one limb) and tongue (the knuckles in between, its tail into the other limb); bolt is for the preview only.
 * J: { knuckle, width, M, tailA (fork tail), tailB (tongue tail), reach, ...HINGE_DEFAULTS }
 */
function hingeSolids(wasm, J) {
  const { Manifold } = wasm;
  const D = hingeDims(J);
  const { r, W, ga, La, ty, rc } = D;
  const seg = Math.max(40, Math.min(128, Math.round(r * 16)));
  const tmp = [];
  const k = (m) => { tmp.push(m); return m; };
  const cylZ = (rr, z0, z1, n = seg) => k(Manifold.cylinder(Math.max(z1 - z0, 0.01), rr, rr, n).translate([0, 0, z0]));
  const alongX = (m) => k(m.rotate([0, 90, 0]));
  const alongNegX = (m) => k(m.rotate([0, -90, 0]));
  const cylX = (rr, x0, x1, n = seg) => alongX(cylZ(rr, x0, x1, n));
  const box = (x0, x1, y0, y1, z0, z1) => k(Manifold.cube([x1 - x0, y1 - y0, z1 - z0], false).translate([x0, y0, z0]));
  const U = (...ms) => k(Manifold.union(ms.filter(Boolean)));
  const sub = (a, ...bs) => { let m = a; for (const b of bs.filter(Boolean)) m = k(m.subtract(b)); return m; };
  const hp = poseOf(J) / 2;
  const turnA = (m) => (hp && m ? k(m.rotate([hp, 0, 0])) : m), turnB = (m) => (hp && m ? k(m.rotate([-hp, 0, 0])) : m); // each limb's side, out of the mitre
  try {
    const hw = W / 2, { fork: fk, tongue: tk } = D.K;
    const hole = cylX(rc, -(hw + 30), hw + 30);
    const nutPocket = (sign) => (sign < 0 ? alongNegX : alongX)(cylZ(D.nutC, hw - D.nutM, hw + 30, 6));
    const forkBody = U(...fk.flatMap(([a, b]) => [cylX(r, a, b), box(a, b, -r, r, -La, 0)]),
      box(-hw, hw, -ty, ty, -(La + J.tailA), -La + 0.05)); // the knuckles with short arms, joined by the tail
    const tongueBody = U(...tk.flatMap(([a, b]) => [cylX(r, a, b), box(a, b, -r, r, 0, La)]), box(-hw, hw, -ty, ty, La - 0.05, La + J.tailB));
    let fork, tongue, pins;
    if (D.printed) {
      // the pin slides in from the head side (+x): loose in the fork's walls, snug in the tongue (sets how stiff it turns),
      // a glue fit in the far wall; its round head sits flush in a pocket
      const xFar = fk[0][1] + ga / 2;
      fork = sub(forkBody, cylX(rc, xFar, hw + 30), cylX(D.rFar, -(hw + 30), xFar), cylX(D.headR, hw - D.seatHead, hw + 30));
      tongue = sub(tongueBody, cylX(D.rTongue, -(hw + 30), hw + 30));
      const pr = D.pd / 2, ch = Math.min(0.3, pr * 0.3);
      const pin = U(cylX(pr, -hw + 0.1 + ch, hw - D.seatHead + 0.05, 32), alongX(k(Manifold.cylinder(ch, pr - ch, pr, 32).translate([0, 0, -hw + 0.1]))),
        cylX(D.headR - 0.15, hw - D.seatHead, hw - D.seatHead + D.headK, 48));
      pins = { pieces: [['pin', pin]], extra: [] };
    } else {
      const headPocket = D.head ? cylX(D.headR, hw - D.seatHead, hw + 30) : nutPocket(1);
      fork = sub(forkBody, hole, nutPocket(-1), headPocket);
      tongue = sub(tongueBody, hole);
      const bolt = U(cylX(rc - 0.1, -hw + 0.01, D.head ? hw - D.seatHead : hw - 0.01, 24),
        D.head ? cylX(D.headR - 0.3, hw - D.seatHead, hw - 0.3, 24) : null,
        alongNegX(cylZ(D.nutC - 0.1, hw - D.nutM + 0.1, hw - 0.01, 6)));
      pins = { pieces: [], extra: [['bolt', bolt]] };
    }

    // cut from the limbs: round room for the knuckles and arms as they swing, a V-shaped gap each way the limbs bend,
    // the holes to the bolt's two ends (as deep as set for each, whatever the cut reach is), and the two tail pockets
    const reach = Math.max(J.reach || 0, D.Rsw + 0.5, hw + 1);
    const g2 = J.limbGap / 2, rad = Math.PI / 360;
    const { F, B } = hingeBend(J), rf = reach * folded(J, poseOf(J) + F), rb = reach * folded(J, B - poseOf(J));
    const tf = Math.tan(F * rad), tb = Math.tan(B * rad);
    const vee = k(Manifold.extrude([[[0, -g2], [rf, -(g2 + rf * tf)], [rf, g2 + rf * tf], [0, g2], [-rb, g2 + rb * tb], [-rb, -(g2 + rb * tb)]]], 2 * reach)
      .transform([0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, -reach, 0, 0, 1])); // (y, z) profile run along x
    const pf = J.fit, end = hw + J.clear;
    const xHead = Math.max(holeTo(J, 'head'), end), xNut = Math.max(holeTo(J, 'nut'), D.printed ? 0 : end, D.printed ? 0 : hw + D.len - D.grip + 0.3);
    const access = U(cylX(D.bore, 0, xHead), xNut > 0 ? cylX(D.printed ? rc : D.bore, -xNut, 0) : null); // (a printed pin's far end only gets a hole to push it back out)
    const pocket = { A: turnA(box(-hw - pf, hw + pf, -ty - pf, ty + pf, -(La + J.tailA + pf), 0)), B: turnB(box(-hw - pf, hw + pf, -ty - pf, ty + pf, 0, La + J.tailB + pf)) };
    fork = turnA(fork); tongue = turnB(tongue);
    const core = U(cylX(D.Rsw, -end, end), vee, merged(J, 'A') ? null : pocket.A, merged(J, 'B') ? null : pocket.B);
    const cutter = U(core, access);
    const place = (m) => m.transform(J.M);
    return { cutter: place(cutter), core: k(place(core)).boundingBox(), pockets: { A: merged(J, 'A') ? place(pocket.A) : null, B: merged(J, 'B') ? place(pocket.B) : null }, pieces: [['fork', place(fork)], ['tongue', place(tongue)], ...pins.pieces.map(([n, m]) => [n, place(m)])],
      extra: pins.extra.map(([n, m]) => [n, place(m)]), dims: D, sides: { A: 'fork', B: 'tongue' } };
  } finally {
    for (const m of tmp) { try { m.delete(); } catch { /* already gone */ } }
  }
}

/**
 * The solids of one tube hinge, in model space: the same pieces as a hinge (fork, tongue, bolt or pin), but both are cut from
 * one round bar along the limb, with ends rounded about the bolt. The nut and head stay outside the bar on small flats, so
 * there are no pockets for them. Only what has to move is cut from the limbs; nothing square reaches the skin.
 */
function tubeSolids(wasm, J) {
  const { Manifold } = wasm;
  const D = tubeDims(J);
  const { r: T, ga, La, rt, xf } = D, { fork: fk, tongue: tk } = D.K;
  const seg = Math.max(48, Math.min(128, Math.round(T * 16)));
  const tmp = [];
  const k = (m) => { tmp.push(m); return m; };
  const cylZ = (rr, z0, z1, n = seg) => k(Manifold.cylinder(Math.max(z1 - z0, 0.01), rr, rr, n).translate([0, 0, z0]));
  const alongX = (m) => k(m.rotate([0, 90, 0]));
  const alongNegX = (m) => k(m.rotate([0, -90, 0]));
  const cylX = (rr, x0, x1, n = seg) => alongX(cylZ(rr, x0, x1, n));
  const U = (...ms) => k(Manifold.union(ms.filter(Boolean)));
  const sub = (a, ...bs) => { let m = a; for (const b of bs.filter(Boolean)) m = k(m.subtract(b)); return m; };
  const hp = poseOf(J) / 2;
  const turnA = (m) => (hp && m ? k(m.rotate([hp, 0, 0])) : m), turnB = (m) => (hp && m ? k(m.rotate([-hp, 0, 0])) : m); // each limb's side, out of the mitre
  const tail = (rr, z0, z1, flatAt) => k(cylZ(rr, z0, z1).trimByPlane([0, 1, 0], -flatAt)); // one flat side, so it goes in one way round
  try {
    const g = J.gap, g2 = J.limbGap / 2, rad = Math.PI / 360, pf = J.fit, flat = 0.65 * rt;
    const reach = Math.max(J.reach || 0, T + 1);
    // the holes to the bolt's two ends, each as deep as it is set, whatever the cut reach is
    const xHead = Math.max(holeTo(J, 'head'), T + 1, xf + (D.printed ? D.headK : D.head ? D.head.k : D.S.nut.m) + 0.5);
    const xNut = D.printed ? holeTo(J, 'nut') : Math.max(holeTo(J, 'nut'), T + 1, xf + D.S.nut.m + 0.5, D.len - xf + 0.5);
    // V-shaped gap: opens from the bolt, so the two sides only meet after bending the full amount
    const { F, B } = hingeBend(J), rf = reach * folded(J, poseOf(J) + F), rb = reach * folded(J, B - poseOf(J));
    const tf = Math.tan(F * rad), tb = Math.tan(B * rad);
    const vee = k(Manifold.extrude([[[0, -g2], [rf, -(g2 + rf * tf)], [rf, g2 + rf * tf], [0, g2], [-rb, g2 + rb * tb], [-rb, -(g2 + rb * tb)]]], 2 * reach)
      .transform([0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, -reach, 0, 0, 1])); // (y, z) profile run along x

    // holes: the bolt (or pin) through everything, and the flats with free space outside them for the head and nut
    const wide = T + 1, seatH = cylX(D.bore, xf, xHead), seatN = D.printed ? null : cylX(D.bore, -xNut, -xf);
    const pushOut = D.printed && xNut > 0 ? cylX(D.rFar, -xNut, 0) : null, xFar = fk[0][1] + ga / 2; // (to push a printed pin back out)
    const holeFork = D.printed ? U(cylX(D.rc, xFar, xf + 0.1), cylX(D.rFar, -wide, xFar)) : cylX(D.rc, -wide, wide);
    // each side: the bar up to the V, plus its rounded end about the bolt, minus room for the other side's end
    const bar = (z0, z1) => cylZ(T, z0, z1);
    const nose = (z0, z1) => k(bar(z0, z1).intersect(cylX(T, -wide, wide)));
    // (limbs that meet at an angle: each bar runs on to the mitre between them and stops there)
    const on = hp ? T * Math.tan((Math.abs(hp) * Math.PI) / 180) + 0.1 : 0;
    const lower = sub(hp ? k(turnA(bar(-La, on)).trimByPlane([0, 0, -1], 0)) : bar(-La, 0), vee), upper = sub(hp ? k(turnB(bar(-on, La)).trimByPlane([0, 0, 1], 0)) : bar(0, La), vee);
    // on a side that hardly bends the round room would leave a paper-thin lip at its edge: square it off there
    const box = (x0, x1, y0, y1, z0, z1) => k(Manifold.cube([x1 - x0, y1 - y0, z1 - z0], false).translate([x0, y0, z0]));
    const lip = (x0, x1, up) => U(...[[F, 1], [B, -1]].filter(([b]) => b < 53).map(([, y]) =>
      box(x0, x1, y > 0 ? 0.6 * T : -1.2 * T * mitre(J), y > 0 ? 1.2 * T * mitre(J) : -0.6 * T, up ? -g2 : -0.6 * (T + g), up ? 0.6 * (T + g) : g2)));
    const lips = F < 53 || B < 53;
    const room = (x0, x1, up) => (lips ? U(cylX(T + g, x0, x1), lip(x0, x1, up)) : cylX(T + g, x0, x1));
    const slot = U(...tk.map(([a, b]) => room(a - ga, b + ga, false)));
    let fork = sub(U(lower, turnA(nose(-T, T)), turnA(tail(rt, -(La + J.tailA), -La + 0.05, flat))), slot, holeFork, seatH, seatN);
    let tongue = sub(U(upper, turnB(nose(-T, T)), turnB(tail(rt, La - 0.05, La + J.tailB, flat))),
      ...fk.map(([a, b], i) => room(i ? a - ga : -wide, i < fk.length - 1 ? b + ga : wide, true)), cylX(D.rTongue, -wide, wide));

    // a strong bend can cut a sliver off the bar's edge at the mitre: keep only the solid piece
    const whole = (m) => { if (!hp) return m; const all = m.decompose(); all.forEach(k); return all.length ? all.reduce((a, b) => (b.volume() > a.volume() ? b : a)) : m; };
    fork = whole(fork); tongue = whole(tongue);

    let pieces = [], extra = [];
    if (D.printed) {
      const pr = D.pd / 2, ch = Math.min(0.3, pr * 0.3);
      pieces = [['pin', U(cylX(pr, -D.xEnd + ch, xf + 0.05, 32), alongX(k(Manifold.cylinder(ch, pr - ch, pr, 32).translate([0, 0, -D.xEnd]))), cylX(D.headR - 0.15, xf, xf + D.headK, 48))]];
    } else {
      const m = D.S.nut.m, nut = (f) => f(cylZ(D.nutC - 0.1, xf, xf + m, 6));
      extra = [['bolt', U(cylX(D.rc - 0.1, xf - D.len + (D.head ? 0 : m), D.head ? xf + 0.01 : xf + m, 24), D.head ? cylX(D.headR - 0.25, xf, xf + D.head.k, 32) : nut(alongX), nut(alongNegX))]];
    }

    // cut from the limbs: the V, room for the fork's round ends on the tongue's side and for the tongue's on the fork's side,
    // the hole and the space outside the flats, and (for a piece that isn't merged) a round pocket for its bar and tail
    const endRoom = k(room(-(T + J.clear), T + J.clear, true).trimByPlane([0, 0, 1], -g2));
    const pocket = { A: turnA(U(cylZ(T + pf, -(La + pf), 0), tail(rt + pf, -(La + J.tailA + pf), 0, flat + pf))), B: turnB(U(cylZ(T + pf, 0, La + pf), tail(rt + pf, 0, La + J.tailB + pf, flat + pf))) };
    const core = U(vee, endRoom, slot, holeFork, merged(J, 'A') ? null : pocket.A, merged(J, 'B') ? null : pocket.B);
    const cutter = U(core, seatH, seatN, pushOut);
    const place = (m) => m.transform(J.M);
    return { cutter: place(cutter), core: k(place(core)).boundingBox(), pockets: { A: merged(J, 'A') ? place(pocket.A) : null, B: merged(J, 'B') ? place(pocket.B) : null },
      pieces: [['fork', place(fork)], ['tongue', place(tongue)], ...pieces.map(([n, m]) => [n, place(m)])],
      extra: extra.map(([n, m]) => [n, place(m)]), dims: D, sides: { A: 'fork', B: 'tongue' } };
  } finally {
    for (const m of tmp) { try { m.delete(); } catch { /* already gone */ } }
  }
}

/** The V-shaped gap between a ball joint's limbs, all the way round, opening from the ball's centre: they meet after bending `bend` degrees. */
function ballGroove(Manifold, k, J, bend, reach, seg) {
  const pose = poseOf(J), g2 = J.limbGap / 2, ap = Math.abs(pose), s = Math.sign(pose);
  const grooveTo = (b, wide) => {
    const lean = Math.tan((b * Math.PI) / 360), far = reach * wide, out = g2 + far * lean;
    const cone = k(Manifold.revolve([[[0, -g2], [far, -out], [far, out], [0, g2]]], seg));
    return pose ? k(cone.intersect(k(k(Manifold.cylinder(2 * out + 2, reach, reach, seg).translate([0, 0, -out - 1])).scale([1, wide, 1])))) : cone; // only longer across the bend
  };
  if (!pose) return grooveTo(bend, 1);
  // bent limbs: on the inside of the bend only as far as the joint can still fold, on the outside the full bend
  const inward = Math.max(0, Math.min(bend, BALL_FOLD - ap));
  return k(Manifold.union([k(grooveTo(inward, folded(J, ap + inward)).trimByPlane([0, s, 0], 0)), k(grooveTo(bend, folded(J, bend - ap)).trimByPlane([0, -s, 0], -0.01))]));
}

/**
 * The solids of one slide-in ball joint, in model space: socket (a fork with a ball-shaped hollow, on the end of a round bar)
 * and ball (on a short neck out of a round bar). Both bars run on into their limbs like a tube hinge's, so a merged joint is
 * solid with its limb. bolt is for the preview only: nothing but the screw and nut is loose.
 */
function slideSolids(wasm, J) {
  const { Manifold } = wasm;
  const D = slideDims(J);
  const { R, Ri, Ro, Rs, rc, rx, ry, La, rt, xf } = D;
  const seg = Math.max(48, Math.min(128, Math.round(Ro * 14)));
  const tmp = [];
  const k = (m) => { tmp.push(m); return m; };
  const cylZ = (r, z0, z1, n = seg, r1 = r) => k(Manifold.cylinder(Math.max(z1 - z0, 0.01), r, r1, n).translate([0, 0, z0]));
  const alongX = (m) => k(m.rotate([0, 90, 0]));
  const alongNegX = (m) => k(m.rotate([0, -90, 0]));
  const cylX = (r, x0, x1, n = seg) => alongX(cylZ(r, x0, x1, n));
  const sphere = (r) => k(Manifold.sphere(r, seg));
  const U = (...ms) => k(Manifold.union(ms.filter(Boolean)));
  const sub = (a, ...bs) => { let m = a; for (const b of bs.filter(Boolean)) m = k(m.subtract(b)); return m; };
  const tail = (r, z0, z1, flatAt) => k(cylZ(r, z0, z1).trimByPlane([0, 1, 0], -flatAt)); // one flat side, so it goes in one way round
  const pose = poseOf(J), hp = pose / 2, rad = Math.PI / 180;
  const turnA = (m) => (hp && m ? k(m.rotate([hp, 0, 0])) : m), turnB = (m) => (hp && m ? k(m.rotate([-hp, 0, 0])) : m);
  const yzAlongX = (pts, w) => k(Manifold.extrude([pts], 2 * w).transform([0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, -w, 0, 0, 1])); // (y, z) outline run along x
  try {
    const g2 = J.limbGap / 2, pf = J.fit, flat = 0.65 * rt, f = J.flare * rad;
    const reach = Math.max(J.reach || 0, Rs + 0.5);
    // the holes to the screw's two ends, each as deep as it is set, whatever the cut reach is
    const rod = D.rod, nutM = rod ? 0 : D.S.nut.m, headM = rod ? 0 : D.head ? D.head.k : nutM;
    const xHead = Math.max(holeTo(J, 'head'), Rs + 0.5, xf + headM + 0.5), xNut = Math.max(holeTo(J, 'nut'), Rs + 0.5, xf + nutM + 0.5, D.len - xf + 0.5);
    const inward = Math.max(0, Math.min(J.bend, BALL_FOLD - Math.abs(pose))), F = pose >= 0 ? inward : J.bend, B = pose >= 0 ? J.bend : inward;

    const groove = ballGroove(Manifold, k, J, J.bend, reach, seg);

    // what the socket leaves open, in its own limb's line: the ball's hollow, the way in for it, a slot right through (so a
    // screw can draw the cheeks onto the ball; a glued rod doesn't, and the solid cup is stronger) and the room the neck swings through, tilted sideways any way it can go
    const c = J.gap + 0.1, neckX = Math.hypot(rx * Math.cos(f), ry * Math.sin(f)) / Math.cos(f) + c, far = Rs + 1;
    const fan = k(Manifold.revolve([[[0, -neckX], [far, -(neckX + far * Math.tan(f))], [far, neckX + far * Math.tan(f)], [0, neckX]]], seg).rotate([0, 90, 0]));
    const lo = Math.min(0, pose - B), hi = Math.max(0, pose + F), w = ry + c, L = 3 * far;
    const dir = (a) => [Math.sin(a * rad), Math.cos(a * rad)];
    const strip = (a) => { const [y, z] = dir(a); return yzAlongX([[-w * z, w * y], [L * y - w * z, L * z + w * y], [L * y + w * z, L * z - w * y], [w * z, -w * y]].reverse(), 2 * far); };
    const steps = Math.max(1, Math.ceil((hi - lo) / 30)), wedges = [];
    for (let i = 0; i < steps && hi > lo; i++) wedges.push(yzAlongX([[0, 0], dir(lo + ((hi - lo) * i) / steps).map((v) => v * L), dir(lo + ((hi - lo) * (i + 1)) / steps).map((v) => v * L)].reverse(), 2 * far));
    const swing = k(fan.intersect(U(cylX(w, -2 * far, 2 * far), strip(lo), strip(hi), ...wedges)));
    const deep = Ri + 0.15 * Ro; // a little below the ball, so the cheeks are long enough to give
    const slot = rod ? null : k(Manifold.cube([0.6 * R, 2 * far, far + deep], false).translate([-0.3 * R, -far, -deep]));
    const hollow = turnA(k(U(sphere(Ri), cylZ(Ri, 0, far), swing, slot).intersect(sphere(Rs))));

    const hole = cylX(rod ? D.rh : rc, -xNut, xHead), seats = rod ? null : U(cylX(D.seat, xf, xHead), cylX(D.seat, -xNut, -xf));
    const bodyA = U(sub(k(turnA(cylZ(Ro, -La, 0)).trimByPlane([0, 0, -1], 0)), groove), turnA(k(sphere(Ro).trimByPlane([0, 0, -1], -D.tip))), turnA(tail(rt, -(La + J.tailA), -La + 0.05, flat)));
    const socket = sub(bodyA, hollow, hole, seats);

    // the ball's limb turns every way about the ball's centre, so it must clear the fork's round end and the screw ends
    const sweep = (sign, r, x0, x1) => {
      const copies = [];
      for (const ff of [0, J.flare / 2, J.flare]) for (let p = 0; p < (ff ? 24 : 1); p++) {
        const ph = (p * Math.PI) / 12;
        copies.push(k(cylX(r, x0, x1, 32).rotate([0, -sign * Math.sin(ph) * ff, sign * Math.cos(ph) * ff])));
      }
      return k(k(Manifold.hull(copies)).trimByPlane([0, 0, 1], -g2));
    };
    const endX = xf + Math.max(nutM, headM) + 0.3;
    const tiltRoom = J.flare > 0 && !rod ? U(sweep(1, D.seat, Ri, endX), sweep(-1, D.seat, -endX, -Ri), sweep(-1, rc + 0.3, -(D.len - xf + 0.3), -Ri)) : null;
    // (bent limbs: the two halves part along the socket's limb, so its round end needs a way out past the ball's limb too)
    const wayOut = hp ? turnA(cylZ(Rs, -2 * Rs, 0)) : null;
    const roomB = U(k(U(sphere(Rs), wayOut).trimByPlane([0, 0, 1], -g2)), tiltRoom);
    const z0 = Math.sqrt(Math.max(Rs * Rs - (Ro - 0.4) ** 2, 0)); // the bar starts where its rim is thick enough to print
    const barB = sub(k(turnB(cylZ(Ro, z0, La)).trimByPlane([0, 0, 1], 0)), groove, roomB, sphere(Rs), seats);
    const tan = Math.tan(f), Lh = R + 1, r0 = rc / Math.cos(f);
    const flare = U(alongX(cylZ(r0, 0, Lh, seg, r0 + Lh * tan)), alongNegX(cylZ(r0, 0, Lh, seg, r0 + Lh * tan)));
    const neck = k(cylZ(1, 0.3 * R, La).scale([rx, ry, 1]));
    const ball = U(turnB(sub(U(sphere(R), neck), flare)), barB, turnB(tail(rt, La - 0.05, La + J.tailB, flat)));

    const whole = (m) => { const all = m.decompose(); all.forEach(k); return all.length > 1 ? all.reduce((a, b) => (b.volume() > a.volume() ? b : a)) : m; };
    const m = nutM, nut = (fn) => fn(cylZ(D.nutC - 0.1, xf, xf + m, 6));
    const bolt = rod ? cylX(rod / 2, -D.len / 2, D.len / 2, 32) : U(cylX(rc - 0.1, xf - D.len + (D.head ? 0 : m), D.head ? xf + 0.01 : xf + m, 24), D.head ? cylX(D.head.dk / 2, xf, xf + D.head.k, 32) : nut(alongX), nut(alongNegX));

    const pocket = { A: turnA(U(cylZ(Ro + pf, -(La + pf), 0), tail(rt + pf, -(La + J.tailA + pf), 0, flat + pf))), B: turnB(U(cylZ(Ro + pf, 0, La + pf), tail(rt + pf, 0, La + J.tailB + pf, flat + pf))) };
    const core = U(groove, roomB, hollow, merged(J, 'A') ? null : U(sphere(Rs), pocket.A), merged(J, 'B') ? null : pocket.B);
    const cutter = U(core, hole, seats);
    const place = (q) => q.transform(J.M);
    return { cutter: place(cutter), core: k(place(core)).boundingBox(), pockets: { A: merged(J, 'A') ? place(pocket.A) : null, B: merged(J, 'B') ? place(pocket.B) : null },
      pieces: [['socket', place(whole(socket))], ['ball', place(whole(ball))]], extra: [['bolt', place(bolt)]], dims: D, sides: { A: 'socket', B: 'ball' } };
  } finally {
    for (const m of tmp) { try { m.delete(); } catch { /* already gone */ } }
  }
}

/**
 * The solids of one screwless ball joint, in model space: socket (a round bar with the pocket the halves go into), ball (on a
 * round neck out of a round bar) and the two halves, clamp1 (-x) and clamp2 (+x), which always print on their own.
 */
function screwlessSolids(wasm, J) {
  const { Manifold } = wasm;
  const D = screwlessDims(J);
  const { R, Ri, Ro, Rs, rn, La, LaA, rt } = D;
  const seg = Math.max(48, Math.min(128, Math.round(Ro * 14)));
  const tmp = [];
  const k = (m) => { tmp.push(m); return m; };
  const cylZ = (r, z0, z1) => k(Manifold.cylinder(Math.max(z1 - z0, 0.01), r, r, seg).translate([0, 0, z0]));
  const sphere = (r) => k(Manifold.sphere(r, seg));
  const U = (...ms) => k(Manifold.union(ms.filter(Boolean)));
  const sub = (a, ...bs) => { let m = a; for (const b of bs.filter(Boolean)) m = k(m.subtract(b)); return m; };
  const tail = (r, z0, z1, flatAt) => k(cylZ(r, z0, z1).trimByPlane([0, 1, 0], -flatAt)); // one flat side, so it goes in one way round
  const hp = poseOf(J) / 2;
  const turnA = (m) => (hp && m ? k(m.rotate([hp, 0, 0])) : m), turnB = (m) => (hp && m ? k(m.rotate([-hp, 0, 0])) : m);
  const above = (m, z) => k(m.trimByPlane([0, 0, 1], z)), below = (m, z) => k(m.trimByPlane([0, 0, -1], -z));
  const half = (m, sign) => k(m.trimByPlane([sign, 0, 0], J.split / 2)); // keeps one side of the ball, with half the gap between them
  const deeper = (m) => U(m, k(m.translate([0, 0, -SINK])));
  try {
    const g2 = J.limbGap / 2, pf = J.fit, flat = 0.65 * rt, far = 3 * Rs;
    const reach = Math.max(J.reach || 0, Rs + 0.5);
    const groove = ballGroove(Manifold, k, J, D.bend, reach, seg);
    const rimAt = (hollow) => -Math.sqrt(Math.max(hollow * hollow - (Ro - 0.4) ** 2, 0)); // a bar starts where the rim round a ball-shaped hollow is thick enough to print

    let halves, head, hollow, barA;
    if (D.ring) {
      // the two shells: a cone that narrows into the cup, its bottom edge cut off at 45 degrees. The cup faces the ball's
      // limb, so the neck starts in the middle of its opening however far the limbs are bent.
      const { d, h, zb } = D;
      const plug = (f, top) => { // outline (r, z), f = room round it, top = how far up the way in goes
        const at = (z) => d + f - (h - z) * WEDGE;
        const c = Math.SQRT2 * (d + f), z1 = (at(0) - c) / (1 - WEDGE), z0 = -zb - f; // where the slanted edge meets the side, and the bottom
        return k(Manifold.revolve([[[0, z0], [c + z0, z0], [at(z1), z1], [at(h), h], ...(top > h ? [[at(h), top]] : []), [0, top]]], seg));
      };
      const shells = sub(plug(0, h), sphere(Ri));
      halves = [half(shells, -1), half(shells, 1)].map(turnB);
      hollow = turnB(deeper(plug(J.snug, far)));
      head = turnB(below(sphere(Ro), h));
      barA = turnA(cylZ(Ro, -LaA, hp ? Ro : 0));
    } else {
      // the two cups and their halves of the plug: the plug narrows across the halves, so pushing it in closes the cups
      const { lean, o, px, py, Rc, zp } = D, a = (lean * Math.PI) / 180;
      const block = (f, fy, z0, z1) => { const w = (z) => px + f + (z + Rc) * WEDGE * (z < -Rc ? 1 : 0); // (as wide as px up in the cups)
        const zs = z1 > -Rc ? [z0, -Rc, z1] : [z0, z1];
        return k(Manifold.extrude([[...zs.map((z) => [w(z), z]), ...[...zs].reverse().map((z) => [-w(z), z])]], 2 * (py + fy)).transform([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, py + fy, 0, 1])); };
      const stem = block(0, 0, -zp, -0.5 * Ri), shell = sphere(Rc);
      halves = [-1, 1].map((sx) => turnA(half(sub(U(k(shell.trimByPlane([sx * Math.cos(a), 0, -Math.sin(a)], o)), stem), sphere(Ri)), sx)));
      const seat = Rc + 0.1;
      hollow = turnA(deeper(U(sphere(seat), cylZ(seat, 0, far), block(J.snug, Math.min(pf, 0.1), -zp - 0.05, -0.5 * Ri))));
      barA = turnA(cylZ(Ro, -LaA, rimAt(seat)));
    }
    const bodyA = U(sub(below(barA, 0), groove), head, turnA(tail(rt, -(LaA + J.tailA), -LaA + 0.05, flat)));
    const socket = sub(bodyA, hollow);

    // the ball's limb turns every way about the ball's centre, so it must clear the socket's round end
    // (bent limbs: the ball and its halves go in along the pocket, so the socket's round end needs a way past the ball's limb too)
    const wayOut = hp ? (D.ring ? turnB : turnA)(cylZ(Rs, -2 * Rs, 0)) : null;
    const roomB = above(U(sphere(Rs), wayOut), -g2);
    const barB = sub(above(turnB(cylZ(Ro, -rimAt(Rs), La)), 0), groove, roomB, sphere(Rs));
    const ball = U(turnB(U(sphere(R), cylZ(rn, 0.3 * R, La))), barB, turnB(tail(rt, La - 0.05, La + J.tailB, flat)));
    const whole = (m) => { const all = m.decompose(); all.forEach(k); return all.length > 1 ? all.reduce((a, b) => (b.volume() > a.volume() ? b : a)) : m; };

    const pocket = { A: turnA(U(cylZ(Ro + pf, -(LaA + pf), 0), tail(rt + pf, -(LaA + J.tailA + pf), 0, flat + pf))), B: turnB(U(cylZ(Ro + pf, 0, La + pf), tail(rt + pf, 0, La + J.tailB + pf, flat + pf))) };
    const cutter = U(groove, roomB, below(hollow, 0), merged(J, 'A') ? null : U(sphere(Rs), pocket.A), merged(J, 'B') ? null : pocket.B);
    const place = (q) => q.transform(J.M);
    return { cutter: place(cutter), core: k(place(cutter)).boundingBox(), pockets: { A: merged(J, 'A') ? place(pocket.A) : null, B: merged(J, 'B') ? place(pocket.B) : null },
      pieces: [['socket', place(whole(socket))], ['clamp1', place(halves[0])], ['clamp2', place(halves[1])], ['ball', place(whole(ball))]], extra: [], dims: D, sides: { A: 'socket', B: 'ball' } };
  } finally {
    for (const m of tmp) { try { m.delete(); } catch { /* already gone */ } }
  }
}

function ballSolids(wasm, J) {
  const { Manifold } = wasm;
  const D = ballDims(J);
  const { R, Ri, Ro, Rs, rt, rn, h, rc } = D;
  const seg = Math.max(48, Math.min(128, Math.round(Ro * 14)));
  const tmp = [];
  const k = (m) => { tmp.push(m); return m; };
  const cylZ = (r, z0, z1, n = seg, r1 = r) => k(Manifold.cylinder(Math.max(z1 - z0, 0.01), r, r1, n).translate([0, 0, z0]));
  const alongX = (m) => k(m.rotate([0, 90, 0]));   // local z -> +x
  const alongNegX = (m) => k(m.rotate([0, -90, 0])); // local z -> -x
  const cylX = (r, x0, x1, n = seg) => alongX(cylZ(r, x0, x1, n));
  // a tail: round with one flat side (towards -y), so it only goes into its pocket one way round
  const tail = (r, z0, z1, flatAt) => k(cylZ(r, z0, z1).trimByPlane([0, 1, 0], -flatAt));
  const sphere = (r) => k(Manifold.sphere(r, seg));
  const U = (...ms) => k(Manifold.union(ms.filter(Boolean)));
  const sub = (a, ...bs) => { let m = a; for (const b of bs.filter(Boolean)) m = k(m.subtract(b)); return m; };
  const hp = poseOf(J) / 2;
  const turnA = (m) => (hp && m ? k(m.rotate([hp, 0, 0])) : m), turnB = (m) => (hp && m ? k(m.rotate([-hp, 0, 0])) : m); // each limb's side, out of the mitre
  const half = (m, sign, off) => k(m.trimByPlane([sign, 0, 0], off)); // keeps sign*x >= off

  try {
    const flat = 0.65 * rt;
    const shellFull = sub(sphere(Ro), sphere(Ri));
    const shell = turnB(k(shellFull.trimByPlane([0, 0, -1], -h))); // the cups stop at z = h, so the ball's neck can swing out (they face the ball's limb)
    const hole = cylX(rc, -(Ro + 30), Ro + 30);
    const nutHex = (xa) => cylZ(D.nutC, xa, xa + 30, 6);
    const nutA = alongNegX(nutHex(Ri + D.t));
    const bossA = alongNegX(cylZ(D.bossR, Ri + 0.2, Ri + D.t + D.nutM));
    const headB = D.head ? cylX(D.headR, Ri + D.t, Ri + D.t + 30) : alongX(nutHex(Ri + D.t));
    const bossB = alongX(cylZ(D.bossHR, Ri + 0.2, Ri + D.t + (D.head ? 0 : D.nutM)));
    // bent limbs: the tail comes round towards the cup's opening, so the way the ball goes in (straight in past one cup;
    // slanting in from the side with two) is cut free of it. Nothing gives in rigid resin.
    const wayIn = hp ? turnB(k(cylZ(Ri, 0, 3 * Ro).rotate([0, J.style === 'one' ? 0 : 45, 0]))) : null;
    const tailA = sub(turnA(tail(rt, -(Rs + J.tailA), -0.3 * Ri, flat)), wayIn);
    const tailRoom = turnA(cylZ(rt + J.split, -(Rs + 1), -0.3 * Ri + J.split));

    let socket, cap;
    if (J.style === 'one') {
      const wcyl = cylX(D.rw, 0, Ro + 1);
      socket = sub(U(sub(shell, wcyl), tailA, bossA), sphere(Ri), hole, nutA);
      cap = sub(U(k(turnB(k(shellFull.trimByPlane([0, 0, -1], -0.2 * R))).intersect(cylX(D.rw - J.split, 0, Ro + 1))), bossB), tailRoom, hole, headB);
    } else {
      socket = sub(U(half(shell, -1, J.split / 2), tailA, bossA), sphere(Ri), hole, nutA);
      cap = sub(U(half(shell, 1, J.split / 2), bossB), tailRoom, hole, headB);
    }

    // the ball: flared hole across it (it tilts on the screw), a neck out through the cup's opening, then its tail
    const tan = Math.tan((J.flare * Math.PI) / 180), L = R + 1;
    const flare = U(alongX(cylZ(rc, 0, L, seg, rc + L * tan)), alongNegX(cylZ(rc, 0, L, seg, rc + L * tan)));
    const ball = turnB(sub(U(sphere(R), tail(rn, 0.3 * R, Rs + 0.2, flat), tail(rt, Rs + 0.2, Rs + J.tailB, flat)), flare));

    // what comes out of the limbs: the joint's room, a V-shaped gap so the limbs can bend, the screw access holes, the tail pockets
    const reach = Math.max(J.reach || 0, Rs + 0.5);
    const g2 = J.limbGap / 2;
    // the limb on the ball's side turns about the ball's centre, so the V opens from the centre (not from the edge of the
    // joint's room): each face leans back half the bend, and the limbs meet only after bending the full amount
    const grooveTo = (bend, wide) => {
      const lean = Math.tan((bend * Math.PI) / 360), far = reach * wide, out = g2 + far * lean;
      const cone = k(Manifold.revolve([[[0, -g2], [far, -out], [far, out], [0, g2]]], seg));
      return hp ? k(cone.intersect(k(cylZ(reach, -out - 1, out + 1).scale([1, wide, 1])))) : cone; // only longer across the bend
    };
    let groove;
    if (hp) { // bent limbs: on the inside of the bend only as far as the joint can still fold, on the outside the full bend
      const pose = Math.abs(poseOf(J)), fold = Math.max(0, Math.min(J.bend, BALL_FOLD - pose)), s = Math.sign(hp);
      groove = U(k(grooveTo(fold, folded(J, pose + fold)).trimByPlane([0, s, 0], 0)), k(grooveTo(J.bend, folded(J, J.bend - pose)).trimByPlane([0, -s, 0], -0.01)));
    } else groove = grooveTo(J.bend, 1);
    const pf = J.fit;
    // the joint's round room. With the socket merged into its limb, the socket's side keeps its material round the cup
    // (only the ball's own room stays open, and with two cups the second cup's half, which drops in from the ball's side),
    // so thin armour round the joint isn't cut loose. The ball's side and the gap between the cups stay as they were.
    const room = !merged(J, 'A') ? sphere(Rs) : U(k(sphere(Rs).trimByPlane([0, 0, 1], -g2)), sphere(Ri),
      J.style === 'one' ? null : k(sphere(Rs).trimByPlane([1, 0, 0], -J.split / 2)),
      hp ? turnB(k(sphere(Rs).trimByPlane([0, 0, 1], h))) : null); // bent limbs: keep the cup's opening clear for the ball's neck
    // the ball tilts on the screw (up to the side tilt, any way round it), so the ball's limb must also clear the screw ends
    // as they tilt: the nut boss, the head (or second nut) and the end of the screw, swept round a cone about the screw.
    // Only on the ball's side; the socket's limb holds the screw and doesn't move against it.
    const sweep = (sign, rad, x0, x1) => {
      const f = (J.flare * Math.PI) / 180, copies = [];
      for (const ff of [0, f / 2, f]) for (let p = 0; p < (ff ? 12 : 1); p++) {
        const ph = (p * Math.PI) / 6;
        // a cylinder along x from x0 to x1 on this side, turned so it points along (cos ff, sin ff cos ph, sin ff sin ph)
        const c = cylX(rad, x0, x1, 32);
        copies.push(k(c.rotate([0, (sign * -Math.sin(ph) * ff * 180) / Math.PI, (sign * Math.cos(ph) * ff * 180) / Math.PI])));
      }
      return k(k(Manifold.hull(copies)).trimByPlane([0, 0, 1], -g2));
    };
    const headEnd = Ri + D.t + (D.head ? D.head.k : D.nutM) + 0.3, nutEnd = Ri + D.t + D.nutM + 0.3;
    const screwEnd = Math.max(nutEnd, D.len - Ri - D.t + 0.3);
    const tiltRoom = J.flare > 0 ? U(sweep(1, Math.max(D.bossHR, D.headR) + 0.3, Ri, headEnd), sweep(-1, D.bossR + 0.3, -nutEnd, -Ri),
      sweep(-1, rc + 0.3, -screwEnd, -Ri)) : null;
    const pocket = { A: turnA(tail(rt + pf, -(Rs + J.tailA + pf), 0, flat + pf)), B: turnB(tail(rt + pf, 0, Rs + J.tailB + pf, flat + pf)) };
    const core = U(room, groove, tiltRoom, merged(J, 'A') ? null : pocket.A, merged(J, 'B') ? null : pocket.B);
    // the holes to the screw's two ends, each as deep as it is set, whatever the cut reach is
    const cutter = U(core, cylX(D.bore, -Math.max(holeTo(J, 'nut'), screwEnd), Math.max(holeTo(J, 'head'), headEnd)));

    const place = (m) => m.transform(J.M);
    return { cutter: place(cutter), core: k(place(core)).boundingBox(), pockets: { A: merged(J, 'A') ? place(pocket.A) : null, B: merged(J, 'B') ? place(pocket.B) : null }, pieces: [['socket', place(socket)], [J.style === 'one' ? 'washer' : 'cap', place(cap)], ['ball', place(ball)]], extra: [], dims: D, sides: { A: 'socket', B: 'ball' } };
  } finally {
    for (const m of tmp) { try { m.delete(); } catch { /* already gone */ } }
  }
}

/** Faces that meet at odd angles (bent limbs) can leave hairline slivers, where the solid touches itself: drop them, as gently as works (a few microns at most). */
function cleanSoup(m, keep) {
  let best = null;
  for (const tol of [0, 5e-4, 1e-3, 2e-3, 4e-3]) {
    const soup = manifoldToSoup(tol ? keep(m.simplify(tol)) : m);
    const a = analyze(previewGeometry(soup)), bad = a.open + a.nonManifold + a.flipped;
    if (!best || bad < best.bad) best = { soup, bad };
    if (!bad) break;
  }
  return best.soup;
}

/** Soup -> its box and the mean of its corners (rough centre). */
function soupStats(soup) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], c = [0, 0, 0];
  const n = soup.length / 3;
  for (let i = 0; i < soup.length; i += 3) for (let a = 0; a < 3; a++) {
    const v = soup[i + a];
    if (v < min[a]) min[a] = v; if (v > max[a]) max[a] = v; c[a] += v;
  }
  return { min, max, c: c.map((v) => v / Math.max(n, 1)) };
}
const boxesMeet = (a, b, pad = 0) => [0, 1, 2].every((k) => a.min[k] - pad <= b.max[k] && a.max[k] + pad >= b.min[k]);
/** Where p sits along the joint's limb direction: < 0 on the socket side, > 0 on the ball side. */
const sideOf = (J, p) => (p[0] - J.M[12]) * J.M[8] + (p[1] - J.M[13]) * J.M[9] + (p[2] - J.M[14]) * J.M[10];

/**
 * Cut ball joints into the parts. Each joint's room is taken out of every part it reaches; a limb cut through becomes
 * two parts. The joint pieces come back on their own, sitting where they go.
 * parts: soups; names: their names. Returns { parts, names, pieces: [{ joint, kind, soup }], notes }.
 */
export async function cutJoints(parts, names, specs, say = async () => {}) {
  const wasm = await getManifold();
  const del = [];
  const keep = (m) => { if (m) del.push(m); return m; };
  const notes = [];
  try {
    await say('Building the joints…');
    const sols = specs.map((J) => { const s = jointSolids(wasm, J); keep(s.cutter); keep(s.pockets.A); keep(s.pockets.B); for (const [, m] of [...s.pieces, ...s.extra]) keep(m); return s; });
    const cbox = sols.map((s) => { const b = s.cutter.boundingBox(); return { min: b.min, max: b.max }; });
    const near0 = sols.map((s) => ({ min: s.core.min, max: s.core.max })); // the joint without its long screw holes: what comes apart there is a limb
    const outParts = [], outNames = [];
    const taken = new Set(names);
    const fresh = (base) => { let i = 2; while (taken.has(`${base}_${i}`)) i++; const nm = `${base}_${i}`; taken.add(nm); return nm; };
    const split = specs.map(() => ({ socket: false, ball: false }));
    const sideOfJoint = (j, side) => sols[j].pieces.find(([kind]) => kind === sols[j].sides[side])[1];
    const fused = specs.map(() => ({ A: false, B: false }));
    // first take the joints' room out of every part they reach, and see how much of each merged piece runs into it
    const cut = parts.map(() => null), hold = specs.map(() => ({ A: { i: -1, v: 1e-3 }, B: { i: -1, v: 1e-3 } }));
    for (let i = 0; i < parts.length; i++) {
      const pb = soupStats(parts[i]);
      const hit = cbox.map((b, j) => j).filter((j) => boxesMeet(pb, cbox[j]));
      if (!hit.length) continue;
      await say(`Cutting room for the joint${hit.length > 1 ? 's' : ''}… (part ${i + 1} of ${parts.length})`);
      let res;
      try {
        const pm = keep(soupToManifold(wasm, parts[i]));
        const cutter = hit.length === 1 ? sols[hit[0]].cutter : keep(wasm.Manifold.union(hit.map((j) => sols[j].cutter)));
        res = keep(pm.subtract(cutter));
        const runs = [];
        for (const j of hit) for (const side of ['A', 'B']) {
          if (!merged(specs[j], side)) continue;
          const v = keep(res.intersect(sideOfJoint(j, side))).volume();
          if (v > 1e-3) runs.push([j, side]);
          if (v > hold[j][side].v) hold[j][side] = { i, v };
        }
        cut[i] = { res, hit, runs };
      } catch (e) {
        console.warn('joint cut: part is not a closed solid', e);
        throw new Error(`“${names[i]}” isn’t a closed solid, so the joint can’t be cut into it. Press “Repair model” first.`);
      }
    }
    // then fuse each merged piece onto the part that holds most of it (its limb, not a bit of armour it only touches), and
    // cut a pocket for it in any other part it runs into
    for (let i = 0; i < parts.length; i++) {
      if (!cut[i]) { outParts.push(parts[i]); outNames.push(names[i]); continue; }
      let { res, hit, runs } = cut[i];
      for (const [j, side] of runs) if (hold[j][side].i !== i) res = keep(res.subtract(sols[j].pockets[side]));
      for (const [j, side] of runs) if (hold[j][side].i === i) { res = keep(res.add(sideOfJoint(j, side))); fused[j][side] = true; }
      const soup = hit.some((j) => specs[j].pose || sols[j].dims.slide || sols[j].dims.screwless || sols[j].dims.tube) ? cleanSoup(res, keep) : manifoldToSoup(res);
      // the limb comes apart at the joint: every piece next to a joint becomes its own part; loose bits elsewhere and
      // tiny slivers stay with the biggest piece
      const comps = splitComponents(soup).map((c) => ({ ...c, st: soupStats(c.soup) }));
      const big = comps[0];
      const own = [big];
      for (const c of comps.slice(1)) {
        const near = hit.filter((j) => boxesMeet(c.st, near0[j], 0.5));
        const sliver = c.tris < big.tris * 0.01 && Math.hypot(c.st.max[0] - c.st.min[0], c.st.max[1] - c.st.min[1], c.st.max[2] - c.st.min[2]) < 2 * (sols[near[0] ?? hit[0]].dims.Rsw ?? sols[near[0] ?? hit[0]].dims.Rs);
        if (near.length && !sliver) own.push(c); else (big.extra ||= []).push(c.soup);
      }
      for (const c of own) for (const j of hit) if (boxesMeet(c.st, near0[j], 0.5)) split[j][sideOf(specs[j], c.st.c) < 0 ? 'socket' : 'ball'] = true;
      own.forEach((c, k) => {
        let s = c.soup;
        if (c.extra) { const all = new Float32Array(s.length + c.extra.reduce((n, x) => n + x.length, 0)); all.set(s); let o = s.length; for (const x of c.extra) { all.set(x, o); o += x.length; } s = all; }
        outParts.push(s); outNames.push(k === 0 ? names[i] : fresh(names[i]));
      });
    }
    specs.forEach((J, j) => {
      const D = sols[j].dims;
      if (!D.tooBig) return;
      if (D.thin && !D.wallR) throw new Error(`Joint ${j + 1}: ${D.K.n + D.K.n - 1} knuckles are too many for this size (the thinnest would be ${Math.max(0, D.K.thinnest).toFixed(1)} mm). Use fewer knuckles, a ${D.tube ? 'bigger tube' : 'wider hinge'} or a smaller ${D.printed ? 'pin' : 'screw'}.`);
      if (D.tube) throw new Error(`Joint ${j + 1}: ${D.printed ? `a ${D.pd} mm pin` : `an ${D.screw} screw`} is too big for a ${J.knuckle} mm tube with a ${J.mid} % middle. Pick a smaller ${D.printed ? 'pin' : 'screw (or Auto)'}, a bigger tube or a lower middle part.`);
      if (J.kind === 'hinge' && D.printed) throw new Error(`Joint ${j + 1}: the ${D.pd} mm pin's head doesn’t fit this hinge (${J.knuckle} mm knuckle, ${J.width} mm wide). Use a smaller pin, bigger knuckles, a wider hinge or a bigger middle share.`);
      if (J.kind === 'hinge') throw new Error(`Joint ${j + 1}: an ${D.screw} screw is too big for this hinge (${J.knuckle} mm knuckle, ${J.width} mm wide). Pick a smaller screw (or Auto), a bigger knuckle or a wider hinge.`);
      if (D.rod) throw new Error(`Joint ${j + 1}: a ${D.rod} mm rod is too big for a ${J.ball} mm ball. Use a thinner rod (or leave it on auto), less side tilt or a bigger ball.`);
      throw new Error(`Joint ${j + 1}: an ${D.screw} screw is too big for a ${J.ball} mm ball. Pick a smaller screw (or Auto) or a bigger ball.`);
    });
    specs.forEach((J, j) => {
      if (!split[j].socket || !split[j].ball) notes.push(`Joint ${j + 1}: the limb didn’t come apart there (something else still holds the two sides together). Make “Limb cut” (under Cut reach) bigger, or cut it apart with a plane first.`);
      const D = sols[j].dims;
      if (D.slim) notes.push(`Joint ${j + 1}: the thinnest knuckle is only ${D.K.thinnest.toFixed(1)} mm. Use fewer knuckles or a ${D.tube ? 'bigger tube' : 'wider hinge'}.`);
      if (D.weak && D.tube) notes.push(`Joint ${j + 1}: the tube’s side walls are thin (${D.o.toFixed(1)} mm). Use a bigger tube, a lower middle part or a smaller ${D.printed ? 'pin' : 'screw'}.`);
      else if (D.weak) notes.push(J.kind === 'hinge' ? `Joint ${j + 1}: the wall behind the ${D.printed ? 'pin head' : 'nut or head'} is thin. Make the hinge wider${D.printed ? ', lower the middle share' : ''} or use a smaller ${D.printed ? 'pin' : 'screw'}.` : `Joint ${j + 1}: the hole through the ball is big for its size. Use less side tilt, a bigger ball or a ${D.rod ? 'thinner rod' : 'smaller screw'}.`);
    });
    await say('Making the joint pieces…');
    const pieces = [];
    specs.forEach((J, j) => {
      for (const side of ['A', 'B']) if (merged(J, side) && !fused[j][side]) notes.push(`Joint ${j + 1}: the ${sols[j].sides[side]}’s tail didn’t reach into the limb, so it came out as its own piece with no pocket to glue it into. Make its tail longer, or merge only the other side.`);
      for (const [kind, m] of sols[j].pieces) {
        const side = kind === sols[j].sides.A ? 'A' : kind === sols[j].sides.B ? 'B' : null;
        if (side && fused[j][side]) continue;
        pieces.push({ joint: j, kind, soup: manifoldToSoup(m) });
      }
    });
    return { parts: outParts, names: outNames, pieces, notes };
  } finally {
    for (const m of del) { try { m.delete(); } catch { /* already gone */ } }
  }
}

/** Preview soups of one joint ({ cutter, pieces: [[kind, soup]], dims }), or null while the boolean engine is still loading. */
export function jointPreview(wasm, J) {
  if (!wasm) return null;
  const s = jointSolids(wasm, J);
  const out = { cutter: manifoldToSoup(s.cutter), pieces: [...s.pieces, ...s.extra].map(([kind, m]) => [kind, manifoldToSoup(m)]), dims: s.dims };
  s.cutter.delete(); s.pockets.A?.delete(); s.pockets.B?.delete();
  for (const [, m] of [...s.pieces, ...s.extra]) m.delete();
  return out;
}
