// One WebGL canvas, four viewports: main (orbit) + top / side / bottom (orthographic).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const ORTHO = {
  top:    { dir: [0, 0, 1],  up: [0, 1, 0] },
  bottom: { dir: [0, 0, -1], up: [0, -1, 0] },
  front:  { dir: [0, -1, 0], up: [0, 0, 1] },
  back:   { dir: [0, 1, 0],  up: [0, 0, 1] },
  left:   { dir: [-1, 0, 0], up: [0, 0, 1] },
  right:  { dir: [1, 0, 0],  up: [0, 0, 1] },
};

export function createViewer() {
  const canvas = document.getElementById('gl');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  const scene = new THREE.Scene();
  const hemi = new THREE.HemisphereLight(0xffffff, 0x556070, 1.1);
  const sun = new THREE.DirectionalLight(0xffffff, 2.4);
  scene.add(hemi, sun, sun.target);

  // Everything that is part of the part being made lives here (layer 0, shown in all views)
  const world = new THREE.Group();
  scene.add(world);

  // Bed grid + bounding box: main view only (layer 1)
  const grid = new THREE.GridHelper(200, 20, 0x3b4658, 0x262d39);
  grid.rotation.x = Math.PI / 2;
  grid.layers.set(1);
  scene.add(grid);
  const boxHelper = new THREE.Box3Helper(new THREE.Box3(new THREE.Vector3(), new THREE.Vector3()), 0xffd166);
  boxHelper.layers.set(1);
  boxHelper.visible = false;
  scene.add(boxHelper);
  renderer.localClippingEnabled = true; // crop preview
  const cropHelper = new THREE.Box3Helper(new THREE.Box3(new THREE.Vector3(), new THREE.Vector3()), 0x39d0ff);
  cropHelper.layers.set(1);
  cropHelper.visible = false;
  scene.add(cropHelper);
  const axes = new THREE.AxesHelper(20);
  axes.layers.set(1);
  scene.add(axes);

  // Print bed cage: a faint wireframe box the size of the printer's build volume (main view only).
  // Thin lines every 10 mm, slightly stronger every 100 mm, and the box edges a bit stronger again.
  const cage = new THREE.Group();
  cage.visible = false;
  scene.add(cage);
  const cageMats = {
    fine: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.09, depthWrite: false }),
    major: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.28, depthWrite: false }),
    edge: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.6, depthWrite: false }),
  };
  function setBedCage(opts) {
    if (!opts) { cage.visible = false; grid.visible = true; requestRender(); return; }
    const { x: bx, y: by, z: bz, cx = 0, cy = 0, z0 = 0, bad = false } = opts;
    for (const c of cage.children) c.geometry.dispose();
    cage.clear();
    const col = new THREE.Color(bad ? 0xff7a59 : 0x7fb2ff);
    for (const m of Object.values(cageMats)) m.color.copy(col);
    const x0 = cx - bx / 2, x1 = cx + bx / 2, y0 = cy - by / 2, y1 = cy + by / 2, z1 = z0 + bz;
    const fine = [], major = [], edge = [];
    const seg = (arr, a, b) => arr.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    // positions every 10 mm from the bed's own corner, never on the edges themselves (those are drawn as edges)
    const steps = (len) => { const out = []; for (let d = 10; d < len - 1e-6; d += 10) out.push(d); return out; };
    const pick = (d) => (Math.abs(d / 100 - Math.round(d / 100)) < 1e-6 ? major : fine);
    for (const d of steps(bx)) { // lines across X: floor, front wall, back wall
      const x = x0 + d, arr = pick(d);
      seg(arr, [x, y0, z0], [x, y1, z0]);
      seg(arr, [x, y0, z0], [x, y0, z1]);
      seg(arr, [x, y1, z0], [x, y1, z1]);
    }
    for (const d of steps(by)) { // lines across Y: floor, left wall, right wall
      const y = y0 + d, arr = pick(d);
      seg(arr, [x0, y, z0], [x1, y, z0]);
      seg(arr, [x0, y, z0], [x0, y, z1]);
      seg(arr, [x1, y, z0], [x1, y, z1]);
    }
    for (const d of steps(bz)) { // height rings on the four walls
      const z = z0 + d, arr = pick(d);
      seg(arr, [x0, y0, z], [x1, y0, z]); seg(arr, [x1, y0, z], [x1, y1, z]);
      seg(arr, [x1, y1, z], [x0, y1, z]); seg(arr, [x0, y1, z], [x0, y0, z]);
    }
    for (const z of [z0, z1]) {
      seg(edge, [x0, y0, z], [x1, y0, z]); seg(edge, [x1, y0, z], [x1, y1, z]);
      seg(edge, [x1, y1, z], [x0, y1, z]); seg(edge, [x0, y1, z], [x0, y0, z]);
    }
    for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) seg(edge, [x, y, z0], [x, y, z1]);
    for (const [arr, mat] of [[fine, cageMats.fine], [major, cageMats.major], [edge, cageMats.edge]]) {
      if (!arr.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const ls = new THREE.LineSegments(g, mat);
      ls.layers.set(1);
      ls.renderOrder = 2;
      cage.add(ls);
    }
    cage.visible = true;
    grid.visible = false; // the cage floor is the grid now
    requestRender();
  }

  const el = {
    main: document.getElementById('vMain'),
    top: document.getElementById('vTop'),
    side: document.getElementById('vSide'),
    bottom: document.getElementById('vBottom'),
  };

  const mainCam = new THREE.PerspectiveCamera(38, 1, 0.1, 100000);
  mainCam.up.set(0, 0, 1);
  mainCam.layers.enable(1);
  mainCam.position.set(-120, -150, 110);
  const controls = new OrbitControls(mainCam, el.main);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;
  controls.addEventListener('change', () => requestRender());

  const orthoCams = {
    top: new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000),
    side: new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000),
    bottom: new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000),
  };
  let sideName = 'left';

  const bounds = new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 50));
  const lbl = {
    x: document.getElementById('lblX'),
    y: document.getElementById('lblY'),
    z: document.getElementById('lblZ'),
  };

  let dirty = true;
  function requestRender() { dirty = true; }

  const tmpV = new THREE.Vector3();
  const tmpBox = new THREE.Box3();

  function fitOrtho(cam, name, aspect) {
    const o = ORTHO[name];
    const c = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const R = Math.max(size.length(), 1);
    cam.up.set(...o.up);
    cam.position.set(c.x + o.dir[0] * R * 2, c.y + o.dir[1] * R * 2, c.z + o.dir[2] * R * 2);
    cam.lookAt(c);
    cam.near = 0.1;
    cam.far = R * 6;
    cam.updateMatrixWorld(true);
    const inv = cam.matrixWorldInverse;
    inv.copy(cam.matrixWorld).invert();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < 8; i++) {
      tmpV.set(i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y, i & 4 ? bounds.max.z : bounds.min.z).applyMatrix4(inv);
      minX = Math.min(minX, tmpV.x); maxX = Math.max(maxX, tmpV.x);
      minY = Math.min(minY, tmpV.y); maxY = Math.max(maxY, tmpV.y);
    }
    let w = Math.max(maxX - minX, 1e-3), h = Math.max(maxY - minY, 1e-3);
    w *= 1.18; h *= 1.18;
    if (w / h < aspect) w = h * aspect; else h = w / aspect;
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    cam.left = cx - w / 2; cam.right = cx + w / 2; cam.top = cy + h / 2; cam.bottom = cy - h / 2;
    cam.updateProjectionMatrix();
  }

  function placeLight(cam) {
    const c = bounds.getCenter(new THREE.Vector3());
    const R = Math.max(bounds.getSize(tmpV).length(), 1);
    // light comes from the camera, slightly above-left, so flat faces still show shading
    const off = new THREE.Vector3(-0.35, 0.55, 0.6).multiplyScalar(R);
    cam.updateMatrixWorld();
    off.applyMatrix4(cam.matrixWorld);
    sun.position.copy(off);
    sun.target.position.copy(c);
    sun.target.updateMatrixWorld();
  }

  function renderView(viewEl, cam) {
    const r = viewEl.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    const H = window.innerHeight;
    const x = Math.round(r.left), y = Math.round(H - r.bottom), w = Math.round(r.width), h = Math.round(r.height);
    renderer.setViewport(x, y, w, h);
    renderer.setScissor(x, y, w, h);
    renderer.setScissorTest(true);
    renderer.setClearColor(viewEl === el.main ? 0x10131a : 0x171b22, 1);
    renderer.clear();
    if (cam.isPerspectiveCamera) { cam.aspect = w / h; cam.updateProjectionMatrix(); }
    else fitOrtho(cam, cam === orthoCams.side ? sideName : cam === orthoCams.top ? 'top' : 'bottom', w / h);
    placeLight(cam);
    renderer.render(scene, cam);
  }

  function updateLabels() {
    const r = el.main.getBoundingClientRect();
    const place = (div, p, text) => {
      tmpV.copy(p).project(mainCam);
      if (tmpV.z > 1 || tmpV.z < -1 || !boxHelper.visible) { div.style.display = 'none'; return; }
      div.style.display = 'block';
      div.textContent = text;
      div.style.left = ((tmpV.x + 1) / 2) * r.width + 'px';
      div.style.top = ((1 - tmpV.y) / 2) * r.height + 'px';
    };
    const s = bounds.getSize(new THREE.Vector3());
    const { min, max } = bounds;
    place(lbl.x, new THREE.Vector3((min.x + max.x) / 2, min.y, min.z), s.x.toFixed(1) + ' mm');
    place(lbl.y, new THREE.Vector3(max.x, (min.y + max.y) / 2, min.z), s.y.toFixed(1) + ' mm');
    place(lbl.z, new THREE.Vector3(max.x, min.y, (min.z + max.z) / 2), s.z.toFixed(1) + ' mm');
  }

  function render() {
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, window.innerWidth, window.innerHeight);
    renderer.setClearColor(0x14171c, 1);
    renderer.clear();
    renderView(el.main, mainCam);
    renderView(el.top, orthoCams.top);
    renderView(el.side, orthoCams.side);
    renderView(el.bottom, orthoCams.bottom);
    updateLabels();
    for (const h of hooks) h();
  }
  const hooks = []; // called after each render (overlays that follow the 3D view)

  function loop() {
    if (dirty) { dirty = false; render(); }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  function onResize() {
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    requestRender();
  }
  window.addEventListener('resize', onResize);
  new ResizeObserver(requestRender).observe(el.main);

  function setBounds(box, hasModel = true) {
    bounds.copy(box);
    const size = bounds.getSize(new THREE.Vector3());
    const c = bounds.getCenter(new THREE.Vector3());
    boxHelper.box.copy(bounds);
    boxHelper.visible = hasModel;
    const span = Math.max(size.x, size.y, size.z, 10);
    const gridSize = Math.max(200, Math.ceil((span * 2.4) / 50) * 50);
    scene.remove(grid);
    grid.geometry.dispose();
    const g = new THREE.GridHelper(gridSize, Math.min(gridSize / 10, 200), 0x3b4658, 0x262d39);
    grid.geometry = g.geometry;
    grid.position.set(0, 0, -0.02);
    scene.add(grid);
    axes.scale.setScalar(Math.max(span * 0.12, 5) / 20);
    controls.minDistance = span * 0.05;
    controls.maxDistance = span * 20;
    mainCam.near = Math.max(span / 500, 0.05);
    mainCam.far = span * 60;
    mainCam.updateProjectionMatrix();
    requestRender();
    return { c, size };
  }

  function frame(dir) {
    const c = bounds.getCenter(new THREE.Vector3());
    const R = Math.max(bounds.getSize(tmpV).length() / 2, 1);
    const vr = el.main.getBoundingClientRect();
    const aspect = vr.width && vr.height ? vr.width / vr.height : 1;
    const vfov = (mainCam.fov * Math.PI) / 180;
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * aspect);
    const dist = (R / Math.sin(Math.min(vfov, hfov) / 2)) * 1.08;
    let d = dir ? new THREE.Vector3(...dir) : mainCam.position.clone().sub(controls.target);
    if (d.lengthSq() < 1e-6) d.set(-1, -1.2, 0.9);
    d.normalize();
    controls.target.copy(c);
    mainCam.position.copy(c).addScaledVector(d, dist);
    mainCam.lookAt(c);
    controls.update();
    requestRender();
  }

  function pickRay(clientX, clientY) {
    const r = el.main.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, mainCam);
    return rc;
  }

  return {
    THREE, renderer, scene, world, mainCam, controls, el, orthoCams,
    requestRender, setBounds, frame, pickRay, hooks, setBedCage,
    setSide(name) { sideName = name; requestRender(); },
    setCropBox(box) {
      cropHelper.visible = !!box;
      if (box) cropHelper.box.copy(box);
      requestRender();
    },
    get bounds() { return bounds; },
  };
}
