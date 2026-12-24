// The PDF Tools banner art as an interactive 3-D scene (three.js, loaded only with the tools page): a polar
// bear sitting on a glacier rock, steadying an iceberg with one paw and chipping at it with an ice hammer.
// It strikes every few seconds by itself; click (or Enter) makes it strike now, and ice chips fly. Drag turns
// the scene with momentum; double-click resets. Without WebGL the static SVG stays.
import {
  BackSide, BufferGeometry, CanvasTexture, CapsuleGeometry, CylinderGeometry, DataTexture, DirectionalLight,
  DodecahedronGeometry, Group, HemisphereLight, IcosahedronGeometry, Material, Mesh, MeshBasicMaterial, MeshToonMaterial,
  NearestFilter, PerspectiveCamera, PlaneGeometry, RedFormat, SRGBColorSpace, Scene, SphereGeometry, Sprite, SpriteMaterial,
  TetrahedronGeometry, TorusGeometry, Vector3, WebGLRenderer, BoxGeometry, ConeGeometry,
} from 'three';

const FUR = 0xf8f3e7, MUZZLE = 0xf1e8d4, EAR_IN = 0xcdbfa8, BLACK = 0x1c1e24, LINE = 0x51657a, RED = 0xd62839;
const ROCK = 0xdbeaf6, ROCK_SIDE = 0x9fc3e0, BERG = 0xbfe8fb, BERG_DEEP = 0x8fd3f4, STEEL = 0xc9d2da, WOOD = 0x8a5a3c;

type V3 = [number, number, number];
interface Opts { pos?: V3; scale?: V3 | number; rot?: V3; outline?: number | false }
interface Bear { el: HTMLElement; start(): void }
let instance: Bear | null | undefined;

/** Replace `img` (the static banner picture) with the 3-D scene. Returns false if WebGL is unavailable. */
export function mountToolsBear(img: HTMLElement): boolean {
  if (instance === undefined) instance = create();
  if (!instance) return false;
  img.replaceWith(instance.el);
  instance.start();
  return true;
}

function create(): Bear | null {
  let renderer: WebGLRenderer, lite = false;
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true });
  } catch {
    try { renderer = new WebGLRenderer({ antialias: false, alpha: true }); lite = true; } catch { return null; }
  }
  renderer.setPixelRatio(lite ? 1 : Math.min(2, devicePixelRatio || 1));
  renderer.setClearColor(0x000000, 0);

  const el = document.createElement('div');
  el.className = 'den-bear den-bear-3d';
  el.tabIndex = 0;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'A polar bear on a glacier rock chipping at an iceberg with an ice hammer. Click to make it strike; drag to turn.');
  el.title = 'Click to strike · drag to turn · double-click to reset';
  el.append(renderer.domElement);

  // ---------- materials and helpers ----------
  const grad = new DataTexture(new Uint8Array([105, 165, 215, 255]), 4, 1, RedFormat);
  grad.minFilter = grad.magFilter = NearestFilter; grad.needsUpdate = true;
  const cache = new Map<string, MeshToonMaterial>();
  // `_faceted` is only a reminder at the call site: facets come from the geometry (see jitter), not the material
  const toon = (hex: number, _faceted = false) => {
    let m = cache.get(String(hex));
    if (!m) { m = new MeshToonMaterial({ color: hex, gradientMap: grad }); cache.set(String(hex), m); }
    return m;
  };
  const outlineMat = new MeshBasicMaterial({ color: LINE, side: BackSide });
  const sphere = new SphereGeometry(1, 36, 24);
  function part(geo: BufferGeometry, mat: Material, o: Opts = {}): Mesh {
    const m = new Mesh(geo, mat);
    if (o.pos) m.position.set(...o.pos);
    if (o.scale !== undefined) typeof o.scale === 'number' ? m.scale.setScalar(o.scale) : m.scale.set(...o.scale);
    if (o.rot) m.rotation.set(...o.rot);
    if (o.outline !== false) { const hull = new Mesh(geo, outlineMat); hull.scale.setScalar(1 + (o.outline ?? 0.045)); m.add(hull); }
    return m;
  }
  const blob = (hex: number, pos: V3, scale: V3 | number, o: Omit<Opts, 'pos' | 'scale'> = {}) => part(sphere, toon(hex), { pos, scale, ...o });
  /** A capsule from a to b (built along +z, then aimed); a and b are in the parent's space. */
  function limb(r: number, a: V3, b: V3, hex = FUR, outline: number | false = 0.05): Mesh {
    const A = new Vector3(...a), B = new Vector3(...b);
    const m = part(new CapsuleGeometry(r, Math.max(0.01, A.distanceTo(B)), 6, 14).rotateX(Math.PI / 2), toon(hex), { outline });
    m.position.copy(A).add(B).multiplyScalar(0.5); m.lookAt(B);
    return m;
  }
  /** Nudge each corner a little (shared corners together), then give every face its own flat normal. */
  const jitter = (src: BufferGeometry, amt: number, seed: number) => {
    const geo = src.index ? src.toNonIndexed() : src;
    const p = geo.attributes.position, seen = new Map<string, V3>();
    for (let i = 0; i < p.count; i++) {
      const key = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
      let d = seen.get(key);
      if (!d) { const s = Math.sin(i * 12.9898 + seed) * 43758.5453; const r = s - Math.floor(s); d = [1 + (r - 0.5) * amt, 1 + (((r * 7) % 1) - 0.5) * amt, 1 + (((r * 13) % 1) - 0.5) * amt]; seen.set(key, d); }
      p.setXYZ(i, p.getX(i) * d[0], p.getY(i) * d[1], p.getZ(i) * d[2]);
    }
    geo.computeVertexNormals();
    return geo;
  };
  const tex = (w: number, h: number, draw: (g: CanvasRenderingContext2D) => void) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d')!);
    const t = new CanvasTexture(c); t.colorSpace = SRGBColorSpace; return t;
  };

  // ---------- scene ----------
  const scene = new Scene();
  const camera = new PerspectiveCamera(26, 1.3, 0.1, 60);
  camera.position.set(0.2, 2.0, 7.3);
  camera.lookAt(0.12, 0.85, 0);
  scene.add(new HemisphereLight(0xffffff, 0x9fc0dc, 1.5));
  const sun = new DirectionalLight(0xfff6e8, 2.2); sun.position.set(3, 6, 5); scene.add(sun);

  const root = new Group(); scene.add(root);

  // glacier rock: a faceted slab with a snowy top
  const rock = new Group(); root.add(rock);
  const slab = jitter(new CylinderGeometry(1.95, 1.7, 0.55, 9, 1), 0.12, 3);
  rock.add(part(slab, toon(ROCK_SIDE, true), { pos: [0.1, -0.28, 0], scale: [1, 1, 0.7], outline: 0.012 }));
  rock.add(part(jitter(new CylinderGeometry(1.9, 1.92, 0.08, 9, 1), 0.08, 5), toon(ROCK, true), { pos: [0.1, 0.01, 0], scale: [1, 1, 0.7], outline: false }));
  const shadow = new Mesh(new PlaneGeometry(5, 3.6), new MeshBasicMaterial({
    map: tex(128, 128, (g) => { const r = g.createRadialGradient(64, 64, 4, 64, 64, 62); r.addColorStop(0, 'rgba(4,12,24,.4)'); r.addColorStop(1, 'rgba(4,12,24,0)'); g.fillStyle = r; g.fillRect(0, 0, 128, 128); }),
    transparent: true, depthWrite: false,
  }));
  shadow.rotation.x = -Math.PI / 2; shadow.position.set(0.1, -0.6, 0); scene.add(shadow);

  // the iceberg being worked on
  const berg = new Group(); berg.position.set(1.1, 0.05, 0.05); root.add(berg);
  const bergBody = new Group(); berg.add(bergBody);
  bergBody.add(part(jitter(new IcosahedronGeometry(0.62, 1), 0.28, 11), toon(BERG, true), { pos: [0, 0.6, 0], scale: [0.95, 1.2, 0.85], outline: 0.02 }));
  bergBody.add(part(jitter(new DodecahedronGeometry(0.32, 0), 0.3, 17), toon(BERG_DEEP, true), { pos: [0.28, 1.25, -0.05], rot: [0.3, 0.5, 0.2], outline: 0.03 }));
  bergBody.add(part(jitter(new DodecahedronGeometry(0.28, 0), 0.3, 23), toon(BERG, true), { pos: [-0.2, 0.2, 0.42], rot: [0.6, 0.1, 0.4], outline: 0.03 }));
  // where the pick lands: a small chipped notch that grows a little with each blow
  const notch = part(new SphereGeometry(1, 10, 8), toon(BERG_DEEP, true), { pos: [-0.5, 0.86, 0.28], scale: 0.001, outline: false });
  bergBody.add(notch);

  // ---------- the bear, sitting on its haunches, facing +x ----------
  const bear = new Group(); bear.position.set(-0.75, 0.04, 0); root.add(bear);
  const torso = new Group(); bear.add(torso);
  torso.add(blob(FUR, [-0.15, 0.5, 0], [0.72, 0.52, 0.66], { outline: 0.03 }));                 // haunches
  torso.add(blob(FUR, [0.02, 0.98, 0], [0.56, 0.68, 0.56], { rot: [0, 0, -0.28], outline: 0.03 })); // body, leaning in
  torso.add(blob(FUR, [0.22, 1.32, 0], [0.42, 0.42, 0.44], { outline: 0.03 }));                  // chest and shoulders
  torso.add(blob(FUR, [-0.78, 0.4, 0], 0.12));                                                    // tail
  // hind legs out in front, black pads showing
  for (const s of [-1, 1]) {
    torso.add(limb(0.2, [0.05, 0.32, s * 0.36], [0.55, 0.2, s * 0.44]));
    const foot = new Group(); foot.position.set(0.72, 0.2, s * 0.46);
    foot.add(blob(FUR, [0, 0, 0], [0.14, 0.22, 0.2]));
    foot.add(blob(BLACK, [0.135, -0.02, 0], [0.025, 0.13, 0.12], { outline: false }));
    for (const t of [-1.5, -0.5, 0.5, 1.5]) foot.add(blob(BLACK, [0.13, 0.15 - Math.abs(t) * 0.015, t * 0.06], [0.02, 0.028, 0.026], { outline: false }));
    torso.add(foot);
  }
  // red scarf
  const scarf = new Group(); scarf.position.set(0.3, 1.55, 0); scarf.rotation.z = -0.35; torso.add(scarf);
  scarf.add(part(new TorusGeometry(0.3, 0.085, 10, 28).rotateX(Math.PI / 2), toon(RED), { outline: 0.06 }));
  const tailEnd = new Group(); tailEnd.position.set(-0.08, -0.05, 0.3); scarf.add(tailEnd);
  tailEnd.add(part(new BoxGeometry(0.15, 0.4, 0.05), toon(RED), { pos: [0, -0.2, 0], outline: 0.08 }));

  // head: long muzzle along +x (built along +z, so the group turns a quarter)
  const head = new Group(); head.position.set(0.36, 1.66, 0); bear.add(head);
  const face = new Group(); face.rotation.y = Math.PI / 2; head.add(face);
  face.add(blob(FUR, [0, 0.08, 0.2], [0.42, 0.38, 0.48]));
  face.add(blob(FUR, [0, 0.12, 0.46], [0.24, 0.18, 0.26], { outline: 0.03 }));
  face.add(blob(MUZZLE, [0, 0.0, 0.64], [0.21, 0.18, 0.4], { outline: 0.035 }));
  face.add(blob(MUZZLE, [0, -0.1, 0.62], [0.23, 0.15, 0.38], { outline: 0.035 }));
  face.add(blob(BLACK, [0, 0.0, 1.0], [0.12, 0.09, 0.07], { outline: false, rot: [-0.2, 0, 0] }));
  for (const s of [-1, 1]) face.add(limb(0.012, [s * 0.04, -0.17, 0.97], [s * 0.19, -0.16, 0.66], BLACK, false));
  const ears: Group[] = [];
  for (const s of [-1, 1]) {
    const ear = new Group(); ear.position.set(s * 0.29, 0.36, 0.06); ear.rotation.set(-0.2, s * 0.55, s * -0.3);
    ear.add(blob(FUR, [0, 0, 0], [0.12, 0.11, 0.065]));
    ear.add(blob(EAR_IN, [0, -0.01, 0.05], [0.07, 0.065, 0.025], { outline: false }));
    face.add(ear); ears.push(ear);
  }
  const eyes: Group[] = [];
  for (const s of [-1, 1]) {
    const eye = new Group(); eye.position.set(s * 0.19, 0.17, 0.6); eye.rotation.y = s * 0.35;
    eye.add(blob(BLACK, [0, 0, 0], [0.052, 0.06, 0.035], { outline: false }));
    eye.add(blob(0xffffff, [0.016, 0.024, 0.028], 0.017, { outline: false }));
    face.add(eye); eyes.push(eye);
  }

  // far arm: paw steadying the iceberg
  torso.add(limb(0.16, [0.28, 1.3, -0.3], [0.78, 1.0, -0.26]));
  torso.add(blob(FUR, [0.86, 1.0, -0.24], [0.16, 0.18, 0.15]));

  // near arm swings the hammer: a pivot at the shoulder; arm and hammer lie along the pivot's +x
  const swing = new Group(); swing.position.set(0.28, 1.34, 0.34); bear.add(swing);
  swing.add(limb(0.16, [0, 0, 0], [0.5, 0, 0.04]));
  swing.add(blob(FUR, [0.6, 0, 0.05], [0.17, 0.15, 0.16]));
  const hammer = new Group(); hammer.position.set(0.6, 0, 0.05); swing.add(hammer);
  hammer.add(part(new CylinderGeometry(0.035, 0.04, 0.95, 10).rotateZ(Math.PI / 2), toon(WOOD), { pos: [0.3, 0, 0], outline: 0.08 }));
  const headX = 0.74;
  hammer.add(part(new BoxGeometry(0.1, 0.18, 0.1), toon(STEEL), { pos: [headX, 0.06, 0], outline: 0.06 }));           // hammer face, upwards
  hammer.add(part(new ConeGeometry(0.05, 0.32, 8).rotateZ(Math.PI), toon(STEEL), { pos: [headX, -0.18, 0], scale: [1, 1, 0.6], outline: 0.06 })); // pick, swing side
  hammer.add(part(new SphereGeometry(0.045, 10, 8), toon(BLACK), { pos: [-0.17, 0, 0], outline: false })); // grip end
  const pickTip = new Group(); pickTip.position.set(headX, -0.34, 0); hammer.add(pickTip);

  // ---------- flying ice chips and a sparkle ----------
  const chipGeo = new TetrahedronGeometry(0.07, 0);
  const chipMats = [toon(0xffffff, true), toon(BERG, true), toon(BERG_DEEP, true)];
  const chips = Array.from({ length: 16 }, (_, i) => {
    const m = new Mesh(chipGeo, chipMats[i % 3]); m.visible = false;
    m.userData = { v: new Vector3(), spin: new Vector3(), life: 0 };
    root.add(m); return m;
  });
  const spark = new Sprite(new SpriteMaterial({
    map: tex(64, 64, (g) => {
      g.translate(32, 32);
      const r = g.createRadialGradient(0, 0, 0, 0, 0, 30); r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.4, 'rgba(197,246,250,.7)'); r.addColorStop(1, 'rgba(197,246,250,0)');
      g.fillStyle = r; g.fillRect(-32, -32, 64, 64);
      g.fillStyle = '#fff'; for (let i = 0; i < 4; i++) { g.rotate(Math.PI / 4); g.fillRect(-30, -1.5, 60, 3); }
    }),
    transparent: true, depthWrite: false,
  }));
  spark.visible = false; root.add(spark);

  const tmp = new Vector3();
  function burst() {
    pickTip.getWorldPosition(tmp); root.worldToLocal(tmp);
    spark.position.copy(tmp); spark.visible = true; spark.userData.t = 0;
    let n = 0;
    for (const c of chips) {
      if (c.userData.life > 0 || n >= 8) continue;
      n++;
      c.position.copy(tmp);
      c.userData.v.set(-0.6 - Math.random() * 1.4, 1.2 + Math.random() * 1.6, (Math.random() - 0.3) * 1.6);
      c.userData.spin.set(Math.random() * 12, Math.random() * 12, Math.random() * 12);
      c.userData.life = 1; c.visible = true; c.scale.setScalar(0.6 + Math.random() * 0.8);
    }
    shake = 1;
    blows = Math.min(blows + 1, 8);
    notch.scale.setScalar(0.05 + blows * 0.012);
  }

  // ---------- interaction ----------
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const REST_YAW = -0.38;
  let yaw = 0, yawVel = 0, pitch = 0, dragging = false, moved = 0, lastX = 0, lastY = 0;
  let strikeT = -1, nextStrike = 1.6, shake = 0, blows = 0, blinkT = -1, nextBlink = 2.2, wiggleT = -1;
  const strike = () => { if (strikeT < 0) strikeT = 0; };

  el.addEventListener('pointerdown', (e) => { dragging = true; moved = 0; lastX = e.clientX; lastY = e.clientY; yawVel = 0; el.classList.add('drag'); el.setPointerCapture(e.pointerId); });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
    yaw += dx * 0.012; yawVel = dx * 0.012; pitch = Math.max(-0.3, Math.min(0.5, pitch + dy * 0.005));
  });
  const up = () => { if (!dragging) return; dragging = false; el.classList.remove('drag'); if (moved < 5) { strike(); if (wiggleT < 0) wiggleT = 0; } };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('dblclick', () => { yaw = 0; yawVel = 0; pitch = 0; });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { yawVel = e.key === 'ArrowLeft' ? -0.12 : 0.12; e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'Enter' || e.key === ' ') { strike(); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === '0') { yaw = 0; yawVel = 0; pitch = 0; e.stopPropagation(); }
  });

  // ---------- size & loop ----------
  const resize = () => {
    const w = el.clientWidth || 240, h = el.clientHeight || 180;
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(el);
  let visible = true;
  new IntersectionObserver((en) => { visible = en[0]?.isIntersecting ?? true; if (visible) start(); }).observe(el);

  // Swing angles about the shoulder (z): raised high, then down until the pick bites the ice.
  const REST = -0.05, RAISED = 1.35, HIT = -0.62;
  let raf = 0, last = 0, clock = 0, frames = 0, cost = lite ? 20 : 2;
  const gl = renderer.getContext();
  function frame(now: number) {
    raf = 0;
    if (!el.isConnected || !visible || document.hidden) { last = 0; return; }
    const gap = Math.max(lite ? 48 : 0, cost / (dragging || strikeT >= 0 ? 0.35 : 0.12));
    if (last && now - last < gap - 4) { raf = requestAnimationFrame(frame); return; }
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0.016;
    last = now;
    const still = reduce.matches;
    if (!still) clock += dt;
    const s = clock;

    if (!dragging) {
      yaw += yawVel; yawVel *= 0.93; if (Math.abs(yawVel) < 0.0005) yawVel = 0;
      if (!yawVel) { yaw *= Math.pow(0.35, dt); pitch *= Math.pow(0.35, dt); }
    }
    root.rotation.y = REST_YAW + (still ? 0 : 0.12 * Math.sin(s * 0.3)) + yaw;
    root.rotation.x = pitch;

    // strike cycle: wind up (0–0.45), slam (0.45–0.6), hold and recoil (0.6–1)
    if (!still) { nextStrike -= dt; if (nextStrike <= 0 && strikeT < 0) { strike(); nextStrike = 2.6 + Math.random() * 1.8; } }
    let ang = REST + (still ? 0 : 0.04 * Math.sin(s * 1.7)), lean = 0;
    if (strikeT >= 0) {
      const before = strikeT;
      strikeT += dt / 0.95;
      const p = strikeT;
      if (p < 0.45) { const k = Math.sin((p / 0.45) * Math.PI / 2); ang = REST + (RAISED - REST) * k; lean = -0.08 * k; }
      else if (p < 0.6) { const k = ((p - 0.45) / 0.15) ** 2; ang = RAISED + (HIT - RAISED) * k; lean = -0.08 + 0.2 * k; }
      else { const k = Math.min(1, (p - 0.6) / 0.4); ang = HIT + (REST - HIT) * (1 - (1 - k) ** 2) + 0.12 * Math.sin(k * Math.PI) * (1 - k); lean = 0.12 * (1 - k); }
      if (before < 0.6 && p >= 0.6) burst();
      if (p >= 1) strikeT = -1;
    }
    swing.rotation.z = ang;
    swing.rotation.y = -0.15 * Math.max(0, ang) / RAISED; // the arm comes up a little to the side
    torso.rotation.z = -lean * 0.5;
    torso.scale.set(1, 1 + 0.015 * Math.sin(s * 2.1), 1);
    head.rotation.z = -lean * 0.6 - 0.12 + (still ? 0 : 0.03 * Math.sin(s * 0.6));
    head.rotation.y = still ? 0 : 0.08 * Math.sin(s * 0.4);
    tailEnd.rotation.x = still ? 0 : 0.15 * Math.sin(s * 2.3);

    // the iceberg shudders when struck
    if (shake > 0) { shake = Math.max(0, shake - dt * 2.4); }
    bergBody.rotation.z = 0.05 * shake * Math.sin(s * 60);
    bergBody.position.x = 0.02 * shake * Math.sin(s * 47);

    // ears wiggle when clicked, as if pleased
    if (wiggleT >= 0) { wiggleT += dt / 0.8; ears.forEach((e) => (e.rotation.x = -0.2 + 0.4 * Math.sin(wiggleT * Math.PI * 4) * (1 - wiggleT))); if (wiggleT >= 1) { wiggleT = -1; ears.forEach((e) => (e.rotation.x = -0.2)); } }

    // blinking (squints on impact)
    nextBlink -= dt;
    if (nextBlink <= 0 && blinkT < 0) { blinkT = 0; nextBlink = 2.5 + Math.random() * 3; }
    if (blinkT >= 0) { blinkT += dt / 0.16; const k = blinkT < 0.5 ? 1 - blinkT * 1.8 : 0.1 + (blinkT - 0.5) * 1.8; eyes.forEach((e) => (e.scale.y = Math.max(0.1, Math.min(1, k)))); if (blinkT >= 1) { blinkT = -1; eyes.forEach((e) => (e.scale.y = 1)); } }
    if (shake > 0.7) eyes.forEach((e) => (e.scale.y = 0.25));

    // chips: ballistic, spinning, shrinking
    for (const c of chips) {
      const u = c.userData as { v: Vector3; spin: Vector3; life: number };
      if (u.life <= 0) continue;
      u.life -= dt / 1.1; u.v.y -= 6 * dt;
      c.position.addScaledVector(u.v, dt);
      if (c.position.y < 0.06) { c.position.y = 0.06; u.v.y *= -0.35; u.v.x *= 0.6; u.v.z *= 0.6; }
      c.rotation.x += u.spin.x * dt; c.rotation.y += u.spin.y * dt; c.rotation.z += u.spin.z * dt;
      c.scale.multiplyScalar(u.life < 0.3 ? 0.9 : 1);
      if (u.life <= 0) c.visible = false;
    }
    if (spark.visible) { spark.userData.t += dt / 0.3; const t = spark.userData.t as number; spark.scale.setScalar(0.2 + t * 0.5); spark.material.opacity = 1 - t; if (t >= 1) spark.visible = false; }

    const r0 = performance.now();
    renderer.render(scene, camera);
    if (++frames < 4 || frames % 20 === 0) { gl.finish(); cost = cost * 0.5 + (performance.now() - r0) * 0.5; }
    raf = requestAnimationFrame(frame);
  }
  function start() { if (!raf) raf = requestAnimationFrame(frame); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) start(); });
  resize();
  return { el, start };
}
