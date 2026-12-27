// STEP / IGES -> triangle soup, with the occt-import-js reader. Used by the page and by the network worker.
export function cadSoup(occt, bytes, ext) {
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
  const soup = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { soup.set(c, off); off += c.length; }
  return soup;
}
