// Measuring along the model: click points (foot, knee, hip, head…), the chain's total length is
// what you can scale to a target. Points live in model coordinates and follow every transform.
import * as THREE from 'three';

const COLOR = 0x39d0ff;

export function createMeasure({ viewer, getMesh, onChange }) {
  const pts = [];                    // THREE.Vector3[] in model coordinates
  const group = new THREE.Group();
  group.renderOrder = 20;
  viewer.scene.add(group);
  const labels = [];                 // HTML overlay labels (main view only)
  const holder = viewer.el.main;
  let on = false;
  let hits = [];                     // marker meshes, for dragging

  const mats = {
    dot: new THREE.MeshBasicMaterial({ color: COLOR, depthTest: false, transparent: true, opacity: 0.95 }),
    line: new THREE.LineBasicMaterial({ color: COLOR, depthTest: false, transparent: true, opacity: 0.9 }),
  };

  const segLen = (i) => pts[i].distanceTo(pts[i + 1]);
  function segments() { const s = []; for (let i = 0; i + 1 < pts.length; i++) s.push(segLen(i)); return s; }
  function total() { return segments().reduce((a, b) => a + b, 0); }

  function label(i) {
    if (!labels[i]) {
      const d = document.createElement('div');
      d.className = 'dimlbl mlbl';
      holder.appendChild(d);
      labels[i] = d;
    }
    return labels[i];
  }

  function redraw() {
    for (const c of [...group.children]) { group.remove(c); c.geometry?.dispose(); }
    hits = [];
    const span = Math.max(viewer.bounds.getSize(new THREE.Vector3()).length(), 10);
    const r = span * 0.012;
    pts.forEach((p, i) => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), mats.dot);
      m.position.copy(p);
      m.renderOrder = 21;
      m.userData.mIndex = i;
      group.add(m);
      hits.push(m);
    });
    if (pts.length > 1) {
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mats.line);
      line.renderOrder = 20;
      group.add(line);
    }
    viewer.requestRender();
    placeLabels();
  }

  const tmp = new THREE.Vector3();
  function placeLabels() {
    const r = holder.getBoundingClientRect();
    const n = pts.length + Math.max(pts.length - 1, 0);
    const put = (idx, p, text, cls) => {
      const d = label(idx);
      d.className = 'dimlbl mlbl ' + cls;
      tmp.copy(p).project(viewer.mainCam);
      if (tmp.z > 1 || tmp.z < -1) { d.style.display = 'none'; return; }
      d.style.display = 'block';
      d.textContent = text;
      d.style.left = ((tmp.x + 1) / 2) * r.width + 'px';
      d.style.top = ((1 - tmp.y) / 2) * r.height + 'px';
    };
    pts.forEach((p, i) => put(i, p, String(i + 1), 'mnum'));
    for (let i = 0; i + 1 < pts.length; i++) {
      put(pts.length + i, tmp.copy(pts[i]).add(pts[i + 1]).multiplyScalar(0.5).clone(), segLen(i).toFixed(1) + ' mm', 'mlen');
    }
    for (let i = n; i < labels.length; i++) if (labels[i]) labels[i].style.display = 'none';
  }
  viewer.hooks.push(placeLabels);

  /** Where a click lands on the model. mid = aim for the middle of the thickness instead of the surface. */
  function pick(e, mid) {
    const mesh = getMesh();
    if (!mesh) return null;
    const rc = viewer.pickRay(e.clientX, e.clientY);
    rc.firstHitOnly = !mid;
    const h = rc.intersectObject(mesh, false);
    if (!h.length) return null;
    if (mid && h.length > 1) return h[0].point.clone().add(h[1].point).multiplyScalar(0.5);
    return h[0].point.clone();
  }

  /** Index of the marker under the pointer, or -1. */
  function markerAt(e) {
    if (!hits.length) return -1;
    const rc = viewer.pickRay(e.clientX, e.clientY);
    // the markers are drawn on top of the model, so pick them with a slightly generous ray
    rc.params.Line = { threshold: 0 };
    const h = rc.intersectObjects(hits, false);
    return h.length ? h[0].object.userData.mIndex : -1;
  }

  const api = {
    pts,
    get on() { return on; },
    setOn(v) { on = !!v; onChange(); },
    segments, total, pick, markerAt,
    add(p) { pts.push(p); redraw(); onChange(); },
    move(i, p) { if (pts[i]) { pts[i].copy(p); redraw(); onChange(true); } },
    remove(i) { pts.splice(i, 1); redraw(); onChange(); },
    clear() { pts.length = 0; redraw(); onChange(); },
    applyTransform(M) { for (const p of pts) p.applyMatrix4(M); if (pts.length) redraw(); },
    redraw,
  };
  return api;
}
