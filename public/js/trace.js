// Bitmap -> vector outlines (marching squares), so PNG / SVG / text can be extruded into 3D.

const MAX_DIM = 1200;

/** Draw an <img>/canvas into an RGBA buffer whose longest side is ~MAX_DIM. */
export function rasterize(source, srcW, srcH) {
  const k = MAX_DIM / Math.max(srcW, srcH);
  const w = Math.max(2, Math.round(srcW * k));
  const h = Math.max(2, Math.round(srcH * k));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, w, h);
  return { w, h, rgba: ctx.getImageData(0, 0, w, h).data };
}

export function renderText(text, family, bold, italic) {
  const lines = String(text || ' ').split('\n');
  const fontStr = (size) => `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${size}px ${family}`;
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const measure = (size) => {
    ctx.font = fontStr(size);
    const widest = Math.max(...lines.map((l) => ctx.measureText(l || ' ').width));
    return { w: widest, lh: size * 1.25, h: size * 1.25 * lines.length };
  };
  const m100 = measure(100);
  const size = 100 * (MAX_DIM / 1.06) / Math.max(m100.w, m100.h);
  const m = measure(size);
  const pad = size * 0.15;
  c.width = Math.ceil(m.w + pad * 2);
  c.height = Math.ceil(m.h + pad * 2);
  ctx.font = fontStr(size);
  ctx.fillStyle = '#000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  lines.forEach((l, i) => ctx.fillText(l, c.width / 2, pad + m.lh * (i + 0.5)));
  return { w: c.width, h: c.height, rgba: ctx.getImageData(0, 0, c.width, c.height).data };
}

/** Per-pixel "is logo" value in 0..1. */
export function buildField({ w, h, rgba }, source = 'auto') {
  const n = w * h;
  const f = new Float32Array(n);
  let mode = source;
  const lumAt = (i) => (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
  if (mode === 'auto') {
    let transparent = 0;
    for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] < 250) transparent++;
    if (transparent / n > 0.005) mode = 'alpha';
    else {
      // opaque picture: the logo is whatever differs from the border colour
      let sum = 0, cnt = 0;
      for (let x = 0; x < w; x++) { sum += lumAt(x * 4) + lumAt(((h - 1) * w + x) * 4); cnt += 2; }
      for (let y = 0; y < h; y++) { sum += lumAt(y * w * 4) + lumAt((y * w + w - 1) * 4); cnt += 2; }
      mode = sum / cnt > 0.5 ? 'dark' : 'light';
    }
  }
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    if (mode === 'alpha') f[i] = a;
    else if (mode === 'dark') f[i] = (1 - lumAt(i * 4)) * a;
    else f[i] = lumAt(i * 4) * a;
  }
  return { w, h, f, mode };
}

/** Marching squares -> closed loops (in image pixel coords, y down). Outer loops have area > 0, holes < 0. */
function marching(field, w, h, t) {
  const W = w + 2, H = h + 2;
  const F = new Float32Array(W * H);
  for (let y = 0; y < h; y++) F.set(field.subarray(y * w, y * w + w), (y + 1) * W + 1);
  // id of crossing point: horizontal edge H(i,j) = 2*(j*W+i), vertical V(i,j) = 2*(j*W+i)+1
  const next = new Int32Array(W * H * 2).fill(-1);
  const Hid = (i, j) => 2 * (j * W + i);
  const Vid = (i, j) => 2 * (j * W + i) + 1;
  const link = (a, b) => { next[a] = b; };

  for (let j = 0; j < H - 1; j++) {
    for (let i = 0; i < W - 1; i++) {
      const a = F[j * W + i], b = F[j * W + i + 1], c = F[(j + 1) * W + i + 1], d = F[(j + 1) * W + i];
      const idx = (a >= t ? 8 : 0) | (b >= t ? 4 : 0) | (c >= t ? 2 : 0) | (d >= t ? 1 : 0);
      if (idx === 0 || idx === 15) continue;
      const T = Hid(i, j), B = Hid(i, j + 1), L = Vid(i, j), R = Vid(i + 1, j);
      switch (idx) {
        case 8: link(T, L); break;
        case 4: link(R, T); break;
        case 2: link(B, R); break;
        case 1: link(L, B); break;
        case 7: link(L, T); break;
        case 11: link(T, R); break;
        case 13: link(R, B); break;
        case 14: link(B, L); break;
        case 12: link(R, L); break;
        case 3: link(L, R); break;
        case 9: link(T, B); break;
        case 6: link(B, T); break;
        case 10: // TL + BR inside
          if ((a + b + c + d) / 4 >= t) { link(T, R); link(B, L); } else { link(T, L); link(B, R); }
          break;
        case 5: // TR + BL inside
          if ((a + b + c + d) / 4 >= t) { link(L, T); link(R, B); } else { link(R, T); link(L, B); }
          break;
      }
    }
  }

  const point = (id) => {
    const vertical = id & 1;
    const cell = id >> 1;
    const i = cell % W, j = (cell - i) / W;
    if (!vertical) {
      const f0 = F[j * W + i], f1 = F[j * W + i + 1];
      return [i + (t - f0) / (f1 - f0 || 1e-9) - 0.5, j - 0.5];
    }
    const f0 = F[j * W + i], f1 = F[(j + 1) * W + i];
    return [i - 0.5, j + (t - f0) / (f1 - f0 || 1e-9) - 0.5];
  };

  const loops = [];
  for (let s = 0; s < next.length; s++) {
    if (next[s] < 0) continue;
    const pts = [];
    let cur = s;
    while (cur >= 0 && next[cur] >= 0) {
      const nx = next[cur];
      next[cur] = -1;
      pts.push(point(cur));
      cur = nx;
      if (cur === s) break;
    }
    if (pts.length >= 3) loops.push(pts);
  }
  return loops;
}

const area = (p) => {
  let a = 0;
  for (let i = 0, n = p.length; i < n; i++) { const q = p[(i + 1) % n]; a += p[i][0] * q[1] - q[0] * p[i][1]; }
  return a / 2;
};

export function simplifyClosed(pts, eps) {
  if (pts.length < 8) return pts;
  // split at point 0 and the point farthest from it, run Douglas-Peucker on both halves
  let far = 0, fd = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
    if (d > fd) { fd = d; far = i; }
  }
  const half = (arr) => dp(arr, eps);
  const a = half(pts.slice(0, far + 1));
  const b = half(pts.slice(far).concat([pts[0]]));
  return a.slice(0, -1).concat(b.slice(0, -1));
}

function dp(pts, eps) {
  const n = pts.length;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const e2 = eps * eps;
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    const [x1, y1] = pts[s], [x2, y2] = pts[e];
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    for (let i = s + 1; i < e; i++) {
      let d;
      if (len2 === 0) d = (pts[i][0] - x1) ** 2 + (pts[i][1] - y1) ** 2;
      else {
        const t = ((pts[i][0] - x1) * dx + (pts[i][1] - y1) * dy) / len2;
        const px = x1 + Math.max(0, Math.min(1, t)) * dx, py = y1 + Math.max(0, Math.min(1, t)) * dy;
        d = (pts[i][0] - px) ** 2 + (pts[i][1] - py) ** 2;
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > e2 && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function pointInPoly(pt, poly) {
  let inside = false;
  const [x, y] = pt;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * @returns {{shapes: {outer:number[][], holes:number[][][]}[], aspect:number} | null}
 *   Coordinates are normalised: centred on (0,0), width = 1, y UP.
 */
export function traceToShapes(fieldObj, threshold = 0.5) {
  const { w, h, f } = fieldObj;
  const loops = marching(f, w, h, threshold)
    .map((l) => simplifyClosed(l, 0.45))
    .filter((l) => l.length >= 3 && Math.abs(area(l)) > 6);
  const outers = [], holes = [];
  for (const l of loops) (area(l) > 0 ? outers : holes).push({ pts: l, a: Math.abs(area(l)) });
  if (!outers.length) return null;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const o of outers) for (const [x, y] of o.pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const bw = maxX - minX, bh = maxY - minY;
  if (bw < 1 || bh < 1) return null;
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const norm = (p) => p.map(([x, y]) => [(x - cx) / bw, -(y - cy) / bw]);

  const shapes = outers.map((o) => ({ src: o, outer: norm(o.pts), holes: [] }));
  for (const hl of holes) {
    let best = null;
    for (const s of shapes) {
      if (pointInPoly(hl.pts[0], s.src.pts) && (!best || s.src.a < best.src.a)) best = s;
    }
    if (best) best.holes.push(norm(hl.pts));
  }
  return { shapes: shapes.map(({ outer, holes }) => ({ outer, holes })), aspect: bh / bw };
}
