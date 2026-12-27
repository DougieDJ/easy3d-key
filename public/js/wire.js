// Packs function arguments and results (meshes, points, settings) into one block of bytes, for sending between a browser and
// the computer that runs Easy3D Key. Used on both sides. Layout: header length, header (JSON), then the number arrays.
import * as THREE from 'three';

const ARRAYS = { Float32Array, Float64Array, Uint32Array, Int32Array, Uint16Array, Int16Array, Uint8Array, Int8Array };
const pad8 = (n) => (n + 7) & ~7;

/**
 * known: Map(array -> number) of arrays the other side already has; those are sent as a number only.
 * Returns { bytes, arrays }: arrays lists what was sent, in order, so an answer can refer back to it.
 */
export function pack(value, known = null) {
  const arrays = [], seen = new Map();
  const walk = (v, depth) => {
    if (depth > 60) throw new Error('This can’t be sent to the other computer (it refers to itself).');
    if (v === undefined || typeof v === 'function') return { $: 'u' };
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : { $: 'n', v: Object.is(v, -0) ? '-0' : String(v) };
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof ArrayBuffer) return { $: 'b', v: walk(new Uint8Array(v), depth + 1) };
    if (ArrayBuffer.isView(v)) {
      if (known?.has(v)) return { $: 'k', i: known.get(v) };
      if (!seen.has(v)) {
        if (!ARRAYS[v.constructor.name]) throw new Error('Can’t send ' + v.constructor.name);
        seen.set(v, arrays.length); arrays.push(v);
      }
      return { $: 'a', i: seen.get(v) };
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const next = (x) => walk(x, depth + 1);
    if (v.isVector3) return { $: 'v', v: [next(v.x), next(v.y), next(v.z)] };
    if (v.isMatrix4) return { $: 'm', v: v.elements.map(next) };
    if (v.isBox3) return { $: 'x', v: [next(v.min), next(v.max)] };
    if (v.isBufferGeometry) {
      return {
        $: 'g', index: v.index ? next(v.index.array) : null, data: next(v.userData),
        attributes: Object.entries(v.attributes).map(([name, a]) => [name, next(a.array), a.itemSize]),
      };
    }
    if (v instanceof Set) return { $: 's', v: [...v].map(next) };
    if (v instanceof Map) return { $: 'p', v: [...v].map(([a, b]) => [next(a), next(b)]) };
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error('Can’t send ' + (v.constructor?.name || 'this object'));
    const out = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== 'function') out[k] = next(x);
    return out;
  };
  const body = walk(value, 0);
  const head = new TextEncoder().encode(JSON.stringify({ body, arrays: arrays.map((a) => [a.constructor.name, a.length]) }));
  let size = pad8(4 + head.length);
  for (const a of arrays) size = pad8Big(size + a.byteLength);
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(0, head.length, true);
  bytes.set(head, 4);
  let o = pad8(4 + head.length);
  for (const a of arrays) { bytes.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o); o = pad8Big(o + a.byteLength); }
  return { bytes, arrays };
}
// (bit operations stop at 2 GB, so sizes are rounded up with ordinary arithmetic)
function pad8Big(n) { return Math.ceil(n / 8) * 8; }

/** The other way round. known: the arrays that { $: 'k' } numbers refer to. Returns { value, arrays }. */
export function unpack(bytes, known = null) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n)));
  let o = pad8(4 + n);
  const arrays = head.arrays.map(([type, len]) => {
    const T = ARRAYS[type];
    if (!T) throw new Error('Unknown data');
    const from = bytes.byteOffset + o;
    const a = new T(bytes.buffer.slice(from, from + len * T.BYTES_PER_ELEMENT));
    if (a.length !== len) throw new Error('The data arrived incomplete.');
    o = pad8Big(o + a.byteLength);
    return a;
  });
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(walk);
    switch (v.$) {
      case undefined: { const out = {}; for (const [k, x] of Object.entries(v)) if (k !== '__proto__') out[k] = walk(x); return out; }
      case 'u': return undefined;
      case 'n': return Number(v.v);
      case 'k': return known[v.i];
      case 'a': return arrays[v.i];
      case 'b': return walk(v.v).buffer;
      case 'v': return new THREE.Vector3(...v.v.map(walk));
      case 'm': return new THREE.Matrix4().fromArray(v.v.map(walk));
      case 'x': return new THREE.Box3(...v.v.map(walk));
      case 's': return new Set(v.v.map(walk));
      case 'p': return new Map(v.v.map(([a, b]) => [walk(a), walk(b)]));
      case 'g': {
        const g = new THREE.BufferGeometry();
        for (const [name, a, size] of v.attributes) g.setAttribute(name, new THREE.BufferAttribute(walk(a), size));
        if (v.index) g.setIndex(new THREE.BufferAttribute(walk(v.index), 1));
        g.userData = walk(v.data) || {};
        g.computeBoundingBox(); g.computeBoundingSphere();
        return g;
      }
      default: throw new Error('Unknown data');
    }
  };
  return { value: walk(head.body), arrays };
}
