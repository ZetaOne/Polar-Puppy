// The Polar Puppy mascot as an interactive 3-D object (three.js, loaded only on the home screen):
// a polar bear cub lying on an ice floe, reading a book through its glasses.
// Behaviour follows the Explainer-Notes 3-D book: it floats and sways by itself, drag turns it with
// momentum, double-click resets. The cub also looks up at you when the pointer comes near, blinks,
// turns a page now and then, and perks up when clicked. Falls back to the SVG logo without WebGL.
import {
  BackSide, BoxGeometry, BufferGeometry, CanvasTexture, CapsuleGeometry, CircleGeometry, CylinderGeometry, DataTexture,
  DirectionalLight, DoubleSide, Group, HemisphereLight, Material, Mesh, MeshBasicMaterial, MeshToonMaterial, NearestFilter,
  PerspectiveCamera, PlaneGeometry, RedFormat, SRGBColorSpace, Scene, SphereGeometry, TorusGeometry, Vector3, WebGLRenderer,
} from 'three';

// Polar bear fur is creamy, not paper white; nose, lips, claws and pads are black.
const FUR = 0xf8f3e7, MUZZLE = 0xf1e8d4, EAR_IN = 0xcdbfa8, BLACK = 0x1c1e24, LINE = 0x6d7f8e, RED = 0xd62839, LENS = 0xbfe3f7;
const ICE_TOP = 0xe8f4fc;

type V3 = [number, number, number];
interface Opts { pos?: V3; scale?: V3 | number; rot?: V3; outline?: number | false; line?: Material }

interface Mascot { el: HTMLElement; start(): void }
let instance: Mascot | null | undefined;

/** Replace `img` (the static logo) with the 3-D mascot. Returns false if WebGL is unavailable. */
export function mountMascot(img: HTMLElement): boolean {
  if (instance === undefined) instance = create();
  if (!instance) return false;
  img.replaceWith(instance.el);
  instance.start();
  return true;
}

function create(): Mascot | null {
  // Without a GPU, WebGL falls back to software rendering, which is costly at 60 fps. Then draw at 1x and 20 fps.
  let renderer: WebGLRenderer, lite = false;
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true });
  } catch {
    try { renderer = new WebGLRenderer({ antialias: false, alpha: true }); lite = true; } catch { return null; }
  }
  renderer.setPixelRatio(lite ? 1 : Math.min(2, devicePixelRatio || 1));
  renderer.setClearColor(0x000000, 0);

  const el = document.createElement('div');
  el.className = 'mascot';
  el.tabIndex = 0;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Polar Puppy: a polar bear cub with glasses, lying on an ice floe reading a book. Drag to turn it, click to say hello.');
  el.title = 'Drag to turn · click to say hello · double-click to reset';
  el.append(renderer.domElement);

  // ---------- materials ----------
  const grad = new DataTexture(new Uint8Array([105, 165, 215, 255]), 4, 1, RedFormat);
  grad.minFilter = grad.magFilter = NearestFilter; grad.needsUpdate = true;
  const toonCache = new Map<number, MeshToonMaterial>();
  const toon = (hex: number) => {
    let m = toonCache.get(hex);
    if (!m) { m = new MeshToonMaterial({ color: hex, gradientMap: grad }); toonCache.set(hex, m); }
    return m;
  };
  const flat = (hex: number, opacity = 1) => new MeshBasicMaterial({ color: hex, transparent: opacity < 1, opacity });
  const outlineMat = new MeshBasicMaterial({ color: LINE, side: BackSide });

  const sphere = new SphereGeometry(1, 40, 28);
  function part(geo: BufferGeometry, mat: Material, o: Opts = {}): Mesh {
    const m = new Mesh(geo, mat);
    if (o.pos) m.position.set(...o.pos);
    if (o.scale !== undefined) typeof o.scale === 'number' ? m.scale.setScalar(o.scale) : m.scale.set(...o.scale);
    if (o.rot) m.rotation.set(...o.rot);
    if (o.outline !== false) {
      const hull = new Mesh(geo, o.line ?? outlineMat);
      hull.scale.setScalar(1 + (o.outline ?? 0.045));
      m.add(hull);
    }
    return m;
  }
  const blob = (hex: number, pos: V3, scale: V3 | number, o: Omit<Opts, 'pos' | 'scale'> = {}) => part(sphere, toon(hex), { pos, scale, ...o });
  /** A capsule or cylinder running from a to b (built along +z, then aimed). */
  function between(geo: BufferGeometry, mat: Material, a: Vector3, b: Vector3, outline: number | false = 0.05, stretch = false): Mesh {
    const m = part(geo, mat, { outline });
    if (stretch) m.scale.z = a.distanceTo(b); // unit-length cylinders
    m.position.copy(a).add(b).multiplyScalar(0.5);
    m.lookAt(b); // no parent yet, so this is in local space
    return m;
  }
  const rod = (mat: Material, a: V3, b: V3, r: number) =>
    between(new CylinderGeometry(r, r, 1, 8).rotateX(Math.PI / 2), mat, new Vector3(...a), new Vector3(...b), false, true);
  const canvasTex = (w: number, h: number, draw: (g: CanvasRenderingContext2D) => void) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d')!);
    const t = new CanvasTexture(c); t.colorSpace = SRGBColorSpace; t.anisotropy = 4;
    return t;
  };

  // ---------- scene ----------
  const scene = new Scene();
  const camera = new PerspectiveCamera(25, 1, 0.1, 60);
  camera.position.set(0, 3.4, 9.6);
  camera.lookAt(0, 0.5, 0.3);
  scene.add(new HemisphereLight(0xffffff, 0xa9c8de, 1.45));
  const sun = new DirectionalLight(0xfff8ec, 2.3);
  sun.position.set(4, 7, 5);
  scene.add(sun);

  const shadow = new Mesh(new PlaneGeometry(6.4, 6.4), new MeshBasicMaterial({
    map: canvasTex(128, 128, (g) => {
      const r = g.createRadialGradient(64, 64, 4, 64, 64, 62);
      r.addColorStop(0, 'rgba(29,43,58,.34)'); r.addColorStop(1, 'rgba(29,43,58,0)');
      g.fillStyle = r; g.fillRect(0, 0, 128, 128);
    }),
    transparent: true, depthWrite: false,
  }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.scale.set(0.8, 1.15, 1);
  shadow.position.y = -0.75;
  scene.add(shadow);

  const root = new Group(); // floe + bear: sway, drag, bob
  scene.add(root);

  // ice floe: an irregular slab, slightly longer than the bear
  const floeGeo = new CylinderGeometry(1.75, 1.6, 0.42, 13, 2);
  {
    const p = floeGeo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i), y = p.getY(i);
      const a = Math.atan2(z, x);
      const k = 1 + 0.09 * Math.sin(a * 3 + 1) + 0.06 * Math.sin(a * 5 + 2) + (y > 0 ? 0 : -0.04);
      p.setXYZ(i, x * k, y + (y > 0 ? 0.04 * Math.sin(a * 4) * (Math.hypot(x, z) > 1 ? 1 : 0) : 0), z * k * 1.62);
    }
    floeGeo.computeVertexNormals();
  }
  root.add(part(floeGeo, toon(ICE_TOP), { pos: [0, -0.21, 0.15], outline: 0.012 }));

  // ---------- the bear (lying on its belly, head towards +z) ----------
  const bear = new Group();
  root.add(bear);
  const torso = new Group();
  bear.add(torso);
  torso.add(blob(FUR, [0, 0.6, -0.3], [0.8, 0.6, 1.35], { outline: 0.03 })); // long body
  torso.add(blob(FUR, [0, 0.76, 0.42], [0.78, 0.62, 0.72], { outline: 0.03 })); // shoulder hump
  torso.add(blob(FUR, [0, 0.66, -1.25], [0.8, 0.64, 0.76], { outline: 0.03 })); // rump
  const tail = blob(FUR, [0, 0.9, -1.98], 0.15);
  torso.add(tail);
  // hind legs stretched out behind, black pads showing
  for (const s of [-1, 1]) {
    torso.add(blob(FUR, [s * 0.6, 0.32, -1.42], [0.34, 0.3, 0.6], { rot: [0, s * 0.15, 0] }));
    const foot = new Group(); foot.position.set(s * 0.66, 0.17, -2.12); foot.rotation.y = s * 0.2;
    foot.add(blob(FUR, [0, 0, 0], [0.27, 0.16, 0.42]));
    foot.add(blob(BLACK, [0, 0.03, -0.39], [0.15, 0.1, 0.035], { outline: false, rot: [-0.35, 0, 0] }));
    for (const t of [-1.5, -0.5, 0.5, 1.5]) foot.add(blob(BLACK, [t * 0.08, 0.13 - Math.abs(t) * 0.02, -0.37], [0.04, 0.035, 0.025], { outline: false, rot: [-0.35, 0, 0] }));
    torso.add(foot);
  }
  // front legs reaching forward, big paws with black claws
  for (const s of [-1, 1]) {
    const paw = new Vector3(s * 0.8, 0.16, 1.82);
    torso.add(between(new CapsuleGeometry(0.25, 0.75, 6, 16).rotateX(Math.PI / 2), toon(FUR), new Vector3(s * 0.56, 0.5, 0.72), paw));
    const p = new Group(); p.position.copy(paw); p.rotation.y = s * 0.22;
    p.add(blob(FUR, [0, 0, 0.05], [0.34, 0.17, 0.42]));
    for (const c of [-2, -1, 0, 1, 2]) p.add(blob(BLACK, [c * 0.12, 0.02 + (2 - Math.abs(c)) * 0.012, 0.45 - Math.abs(c) * 0.04], [0.032, 0.03, 0.075], { outline: false, rot: [-0.3, 0, 0] }));
    torso.add(p);
  }
  torso.add(blob(FUR, [0, 0.86, 1.08], [0.46, 0.44, 0.62], { outline: 0.03 })); // long neck

  // head: pivots where the neck meets the shoulders
  const head = new Group();
  head.position.set(0, 0.86, 1.15);
  bear.add(head);
  head.add(blob(FUR, [0, 0.06, 0.42], [0.55, 0.5, 0.62]));          // skull, longer than wide
  head.add(blob(FUR, [0, 0.12, 0.72], [0.3, 0.22, 0.34], { outline: 0.03 })); // brow / roman-nose bump
  head.add(blob(MUZZLE, [0, 0.0, 0.92], [0.27, 0.23, 0.52], { outline: 0.035 })); // long muzzle (bridge)
  head.add(blob(MUZZLE, [0, -0.12, 0.92], [0.3, 0.2, 0.5], { outline: 0.035 }));  // muzzle (jaw)
  head.add(blob(MUZZLE, [0, -0.25, 0.86], [0.19, 0.09, 0.34], { outline: 0.04 })); // chin
  head.add(blob(BLACK, [0, -0.02, 1.4], [0.15, 0.11, 0.09], { outline: false, rot: [-0.2, 0, 0] })); // nose at the very tip
  head.add(part(sphere, flat(0xffffff, 0.85), { pos: [-0.05, 0.03, 1.47], scale: [0.04, 0.022, 0.02], outline: false }));
  // black lips along the muzzle
  for (const s of [-1, 1]) head.add(rod(toon(BLACK), [s * 0.04, -0.21, 1.36], [s * 0.25, -0.2, 0.95], 0.016));
  head.add(rod(toon(BLACK), [0, -0.1, 1.44], [0, -0.2, 1.39], 0.016));
  // small round ears, set low and to the sides
  const ears: Group[] = [];
  for (const s of [-1, 1]) {
    const ear = new Group(); ear.position.set(s * 0.38, 0.44, 0.22); ear.rotation.set(-0.2, s * 0.55, s * -0.3);
    ear.add(blob(FUR, [0, 0, 0], [0.15, 0.14, 0.08]));
    ear.add(blob(EAR_IN, [0, -0.01, 0.06], [0.085, 0.08, 0.03], { outline: false }));
    head.add(ear); ears.push(ear);
  }
  // small dark eyes where the muzzle starts
  const eyes: Group[] = [];
  for (const s of [-1, 1]) {
    const eye = new Group(); eye.position.set(s * 0.25, 0.2, 0.92); eye.rotation.y = s * 0.35;
    eye.add(blob(BLACK, [0, 0, 0], [0.068, 0.078, 0.045], { outline: false }));
    eye.add(part(sphere, flat(0xffffff), { pos: [0.02, 0.03, 0.035], scale: 0.022, outline: false }));
    head.add(eye); eyes.push(eye);
  }
  // round glasses perched on the muzzle
  const rim = toon(0x23262e);
  const lensMat = new MeshBasicMaterial({ color: LENS, transparent: true, opacity: 0.18, side: DoubleSide, depthWrite: false });
  for (const s of [-1, 1]) {
    const g = new Group(); g.position.set(s * 0.29, 0.2, 1.06); g.rotation.y = s * 0.32;
    g.add(part(new TorusGeometry(0.15, 0.022, 10, 36), rim, { outline: false }));
    g.add(part(new CircleGeometry(0.145, 28), lensMat, { outline: false }));
    g.add(part(new TorusGeometry(0.1, 0.01, 6, 14, 0.9), flat(0xffffff, 0.8), { rot: [0, 0, 1.9], pos: [0, 0, 0.01], outline: false }));
    head.add(g);
    head.add(rod(rim, [s * 0.43, 0.22, 1.0], [s * 0.46, 0.3, 0.3], 0.016)); // temple arm back to the ear
  }
  head.add(part(new TorusGeometry(0.1, 0.02, 8, 16, Math.PI), rim, { pos: [0, 0.21, 1.1], outline: false })); // bridge

  // ---------- the book, propped open between the paws ----------
  const book = new Group();
  book.position.set(0, 0.3, 2.55);
  book.rotation.set(-0.75, Math.PI, 0); // pages face up and back towards the bear's nose
  root.add(book);
  const open = 0.22;
  const pageTex = canvasTex(256, 320, (g) => {
    g.fillStyle = '#fffdf8'; g.fillRect(0, 0, 256, 320);
    g.fillStyle = '#9fb6c9';
    for (let y = 40; y < 290; y += 26) g.fillRect(26, y, 150 + ((y * 37) % 60), 7);
    g.fillStyle = 'rgba(250,210,60,.6)'; g.fillRect(22, 118, 160, 16); // a highlight, of course
  });
  const coverTex = canvasTex(256, 320, (g) => {
    g.fillStyle = '#d62839'; g.fillRect(0, 0, 256, 320);
    g.fillStyle = 'rgba(255,255,255,.9)'; g.fillRect(0, 34, 256, 10); g.fillRect(0, 276, 256, 10);
    g.font = '900 120px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#fff';
    g.save(); g.translate(128, 162); g.rotate(-0.12); g.fillText('PP', 0, 0); g.restore();
  });
  const W = 0.72, H = 0.95;
  for (const s of [-1, 1]) {
    const half = new Group(); half.rotation.z = s * open; // outer edges raised: a shallow V
    half.add(part(new BoxGeometry(W, 0.04, H), toon(RED), { pos: [s * W / 2, -0.04, 0], outline: 0.03 }));
    if (s === -1) half.add(part(new PlaneGeometry(W * 0.96, H * 0.96), new MeshToonMaterial({ map: coverTex, gradientMap: grad }), { pos: [-W / 2, -0.061, 0], rot: [Math.PI / 2, 0, Math.PI], outline: false }));
    half.add(part(new BoxGeometry(W * 0.95, 0.08, H * 0.94), toon(0xfffdf8), { pos: [s * W * 0.48, 0.02, 0], outline: false }));
    half.add(part(new PlaneGeometry(W * 0.86, H * 0.86), new MeshBasicMaterial({ map: pageTex }), { pos: [s * W * 0.48, 0.061, 0], rot: [-Math.PI / 2, 0, 0], outline: false }));
    book.add(half);
  }
  const flipper = new Group(); // the page being turned, hinged at the spine
  const leaf = part(new PlaneGeometry(W * 0.9, H * 0.88), new MeshBasicMaterial({ map: pageTex, side: DoubleSide }), { pos: [W * 0.46, 0, 0], rot: [-Math.PI / 2, 0, 0], outline: false });
  flipper.add(leaf); flipper.position.y = 0.065; flipper.visible = false;
  book.add(flipper);

  // ---------- interaction ----------
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const REST_YAW = 0.42; // three-quarter view, so the long muzzle reads
  let yaw = 0, yawVel = 0, pitch = 0, dragging = false, moved = 0, lastX = 0, lastY = 0, near = false;
  const look = { x: 0, y: 0, tx: 0, ty: 0, up: 0 };
  let perkT = -1, flipT = -1, blinkT = -1, nextBlink = 2, nextRead = 5;
  const hello = () => { if (perkT < 0) perkT = 0; if (flipT < 0) flipT = 0; blinkT = 0; };

  el.addEventListener('pointerdown', (e) => {
    dragging = true; moved = 0; lastX = e.clientX; lastY = e.clientY; yawVel = 0;
    el.classList.add('drag'); el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
    yaw += dx * 0.012; yawVel = dx * 0.012;
    pitch = Math.max(-0.35, Math.min(0.6, pitch + dy * 0.005));
  });
  const up = () => {
    if (!dragging) return;
    dragging = false; el.classList.remove('drag');
    if (moved < 5) hello();
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('dblclick', () => { yaw = 0; yawVel = 0; pitch = 0; });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { yawVel = e.key === 'ArrowLeft' ? -0.12 : 0.12; e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { pitch = Math.max(-0.35, Math.min(0.6, pitch + (e.key === 'ArrowUp' ? -0.1 : 0.1))); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'Enter' || e.key === ' ') { hello(); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === '0') { yaw = 0; yawVel = 0; pitch = 0; e.stopPropagation(); }
  });
  addEventListener('pointermove', (e) => {
    if (!el.isConnected) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height * 0.4;
    look.tx = Math.max(-1, Math.min(1, (e.clientX - cx) / Math.max(220, innerWidth / 2)));
    look.ty = Math.max(-1, Math.min(1, (e.clientY - cy) / Math.max(220, innerHeight / 2)));
    near = Math.hypot(e.clientX - cx, e.clientY - cy) < r.width * 0.9; // looks up from its book when you come close
  }, { passive: true });

  // ---------- size & render loop ----------
  const resize = () => {
    const w = el.clientWidth || 200, h = el.clientHeight || 200;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(el);
  let visible = true;
  new IntersectionObserver((en) => { visible = en[0]?.isIntersecting ?? true; if (visible) start(); }).observe(el);

  let raf = 0, last = 0, clock = 0;
  const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
  function frame(now: number) {
    raf = 0;
    if (!el.isConnected || !visible || document.hidden) { last = 0; return; }
    if (lite && last && now - last < 48) { raf = requestAnimationFrame(frame); return; }
    const dt = last ? Math.min(0.064, (now - last) / 1000) : 0.016;
    last = now;
    const still = reduce.matches;
    if (!still) clock += dt;
    const s = clock;

    // drag momentum, then drift back to the resting pose (as in the 3-D book)
    if (!dragging) {
      yaw += yawVel; yawVel *= 0.93; if (Math.abs(yawVel) < 0.0005) yawVel = 0;
      if (!yawVel) { yaw *= Math.pow(0.35, dt); pitch *= Math.pow(0.35, dt); }
    }
    const rootYaw = REST_YAW + 0.22 * Math.sin(s * 0.25) + yaw;
    root.rotation.y = rootYaw;
    // the floe rocks gently on the water
    root.rotation.x = pitch + 0.025 * Math.sin(s * 0.9);
    root.rotation.z = 0.03 * Math.sin(s * 0.7 + 1);
    let y = still ? 0 : 0.06 * Math.sin(s * 1.1);
    let perk = 0;
    if (perkT >= 0) {
      perkT += dt / 1.6;
      const p = Math.min(1, perkT);
      perk = Math.sin(Math.PI * Math.min(1, p * 1.4)) ** 0.6 * (p < 0.72 ? 1 : 1 - (p - 0.72) / 0.28);
      y += 0.12 * Math.sin(Math.PI * Math.min(1, p * 3)) * (p < 0.34 ? 1 : 0);
      for (const ear of ears) ear.rotation.x = -0.2 + 0.4 * Math.sin(Math.PI * 4 * p) * (1 - p);
      if (p >= 1) { perkT = -1; ears.forEach((e) => (e.rotation.x = -0.2)); }
    }
    root.position.y = y;
    shadow.scale.set(0.8 - y * 0.3, 1.15 - y * 0.3, 1);
    torso.scale.set(1, 1 + 0.018 * Math.sin(s * 2.1), 1);        // breathing
    tail.position.x = 0.04 * Math.sin(s * 3.1);

    // head: reads the book; looks up at you when the pointer is near or when clicked
    look.x += (look.tx - look.x) * Math.min(1, dt * 4);
    look.y += (look.ty - look.y) * Math.min(1, dt * 4);
    look.up += ((near || perk > 0 ? 1 : 0) - look.up) * Math.min(1, dt * 3);
    const up = Math.max(look.up, perk);
    const toViewer = Math.max(-0.75, Math.min(0.75, -rootYaw * 0.8 + look.x * 0.6));
    const reading = still ? 0 : 0.05 * Math.sin(s * 0.8);
    head.rotation.y = up * toViewer + (1 - up) * (toViewer * 0.35 + reading * 2);
    head.rotation.x = (1 - up) * (0.24 + reading) + up * (-0.12 + look.y * 0.25);
    head.rotation.z = up * -0.12 * Math.sign(toViewer || 1) * Math.min(1, Math.abs(toViewer) * 2) + (still ? 0 : 0.03 * Math.sin(s * 0.5));

    // blinking
    nextBlink -= dt;
    if (nextBlink <= 0 && blinkT < 0) { blinkT = 0; nextBlink = 2.5 + Math.random() * 3; }
    if (blinkT >= 0) {
      blinkT += dt / 0.16;
      const k = blinkT < 0.5 ? 1 - blinkT * 1.8 : 0.1 + (blinkT - 0.5) * 1.8;
      eyes.forEach((e) => (e.scale.y = Math.max(0.1, Math.min(1, k))));
      if (blinkT >= 1) { blinkT = -1; eyes.forEach((e) => (e.scale.y = 1)); }
    }

    // reading: turn a page every so often
    if (!still) { nextRead -= dt; if (nextRead <= 0 && flipT < 0 && !near) { flipT = 0; nextRead = 6 + Math.random() * 6; } }
    if (flipT >= 0) {
      flipT += dt / 0.9;
      const p = ease(Math.min(1, flipT));
      flipper.visible = true;
      flipper.rotation.z = open + (Math.PI - 2 * open) * p;
      leaf.scale.x = 1 - 0.15 * Math.sin(Math.PI * p);
      if (flipT >= 1) { flipT = -1; flipper.visible = false; }
    }

    renderer.render(scene, camera);
    raf = requestAnimationFrame(frame);
  }
  function start() { if (!raf) raf = requestAnimationFrame(frame); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) start(); });

  resize();
  return { el, start };
}
