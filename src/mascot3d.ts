// The Polar Puppy mascot as an interactive 3-D object (three.js, loaded only on the home screen).
// Behaviour follows the Explainer-Notes 3-D book: it floats and sways by itself, drag turns it with
// momentum, double-click resets. On top of that the cub watches your pointer, blinks, reads (turns a
// page now and then), and hops when clicked. Falls back to the static SVG logo when WebGL is missing.
import {
  BackSide, BoxGeometry, BufferGeometry, CanvasTexture, CapsuleGeometry, CircleGeometry, CylinderGeometry, DataTexture,
  DirectionalLight, DoubleSide, Group, HemisphereLight, Material, Mesh, MeshBasicMaterial, MeshToonMaterial, NearestFilter,
  PerspectiveCamera, PlaneGeometry, RedFormat, SRGBColorSpace, Scene, SphereGeometry, TorusGeometry, Vector3, WebGLRenderer,
} from 'three';

const FUR = 0xffffff, ICE = 0xeef5fb, PINK = 0xf4a6b4, INK = 0x1d2b3a, LINE = 0x5b7a93, RED = 0xd62839, LENS = 0xbfe3f7;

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
  el.setAttribute('aria-label', 'Polar Puppy, a polar bear cub reading a book with glasses. Drag to turn it, click to make it hop.');
  el.title = 'Drag to turn · click to hop · double-click to reset';
  el.append(renderer.domElement);

  // ---------- materials ----------
  const grad = new DataTexture(new Uint8Array([120, 200, 255]), 3, 1, RedFormat);
  grad.minFilter = grad.magFilter = NearestFilter; grad.needsUpdate = true;
  const toonCache = new Map<number, MeshToonMaterial>();
  const toon = (hex: number) => {
    let m = toonCache.get(hex);
    if (!m) { m = new MeshToonMaterial({ color: hex, gradientMap: grad }); toonCache.set(hex, m); }
    return m;
  };
  const flat = (hex: number, opacity = 1) => new MeshBasicMaterial({ color: hex, transparent: opacity < 1, opacity });
  const outlineMat = new MeshBasicMaterial({ color: LINE, side: BackSide });
  const softLine = new MeshBasicMaterial({ color: 0x9fb6c9, side: BackSide });

  const sphere = new SphereGeometry(1, 40, 28);
  function part(geo: BufferGeometry, mat: Material, o: Opts = {}): Mesh {
    const m = new Mesh(geo, mat);
    if (o.pos) m.position.set(...o.pos);
    if (o.scale !== undefined) typeof o.scale === 'number' ? m.scale.setScalar(o.scale) : m.scale.set(...o.scale);
    if (o.rot) m.rotation.set(...o.rot);
    if (o.outline !== false) {
      const hull = new Mesh(geo, o.line ?? outlineMat);
      hull.scale.setScalar(1 + (o.outline ?? 0.05));
      m.add(hull);
    }
    return m;
  }
  /** A capsule or cylinder running from a to b (built along +z, then aimed). */
  function between(geo: BufferGeometry, mat: Material, a: Vector3, b: Vector3, outline: number | false = 0.06, stretch = false): Mesh {
    const m = part(geo, mat, { outline });
    if (stretch) m.scale.z = a.distanceTo(b); // unit-length cylinders
    m.position.copy(a).add(b).multiplyScalar(0.5);
    m.lookAt(b); // no parent yet, so this is in local space
    return m;
  }
  const canvasTex = (w: number, h: number, draw: (g: CanvasRenderingContext2D) => void) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d')!);
    const t = new CanvasTexture(c); t.colorSpace = SRGBColorSpace; t.anisotropy = 4;
    return t;
  };

  // ---------- scene ----------
  const scene = new Scene();
  const camera = new PerspectiveCamera(30, 1, 0.1, 50);
  camera.position.set(0, 0.35, 10.2);
  camera.lookAt(0, -0.45, 0);
  scene.add(new HemisphereLight(0xffffff, 0x9fc3dc, 1.5));
  const sun = new DirectionalLight(0xffffff, 2.1);
  sun.position.set(3, 5, 6);
  scene.add(sun);

  const ground = -2.55;
  const shadow = new Mesh(new PlaneGeometry(3.6, 1.6), new MeshBasicMaterial({
    map: canvasTex(128, 64, (g) => {
      const r = g.createRadialGradient(64, 32, 2, 64, 32, 62);
      r.addColorStop(0, 'rgba(29,43,58,.45)'); r.addColorStop(1, 'rgba(29,43,58,0)');
      g.fillStyle = r; g.save(); g.scale(1, 0.5); g.beginPath(); g.arc(64, 64, 62, 0, Math.PI * 2); g.restore(); g.fill();
    }),
    transparent: true, depthWrite: false,
  }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = ground;
  scene.add(shadow);

  const root = new Group(); // sway, drag, hop
  scene.add(root);

  // body
  const body = new Group();
  root.add(body);
  body.add(part(sphere, toon(FUR), { pos: [0, -1.35, 0], scale: [1.05, 1.0, 0.92] }));
  body.add(part(sphere, toon(ICE), { pos: [0, -1.42, 0.6], scale: [0.72, 0.7, 0.36], outline: false }));
  body.add(part(sphere, toon(FUR), { pos: [0, -1.95, -0.84], scale: 0.24 })); // tail
  for (const s of [-1, 1]) {
    const foot = new Group(); foot.position.set(s * 0.58, -2.22, 0.5); foot.rotation.y = s * 0.25;
    foot.add(part(sphere, toon(FUR), { scale: [0.38, 0.27, 0.48] }));
    foot.add(part(sphere, toon(PINK), { pos: [0, -0.02, 0.45], scale: [0.17, 0.13, 0.05], outline: false }));
    for (const t of [-1, 0, 1]) foot.add(part(sphere, toon(PINK), { pos: [t * 0.12, 0.15 - Math.abs(t) * 0.03, 0.43], scale: [0.055, 0.055, 0.03], outline: false }));
    body.add(foot);
  }

  // head (pivot at the neck so it can nod and look around)
  const head = new Group();
  head.position.set(0, -0.35, 0);
  root.add(head);
  const hc = new Vector3(0, 0.75, 0);
  const at = (x: number, y: number, z: number): V3 => [hc.x + x, hc.y + y, hc.z + z];
  head.add(part(sphere, toon(FUR), { pos: at(0, 0, 0), scale: [1.1, 0.95, 0.95] }));
  const ears: Group[] = [];
  for (const s of [-1, 1]) {
    const ear = new Group(); ear.position.set(...at(s * 0.72, 0.7, 0.02)); ear.rotation.y = s * 0.25;
    ear.add(part(sphere, toon(FUR), { scale: [0.34, 0.34, 0.24] }));
    ear.add(part(sphere, toon(PINK), { pos: [0, -0.01, 0.19], scale: [0.2, 0.2, 0.08], outline: false }));
    head.add(ear); ears.push(ear);
  }
  head.add(part(sphere, toon(0xe6f0f9), { pos: at(0, -0.2, 0.8), scale: [0.42, 0.31, 0.29], outline: 0.07, line: softLine })); // snout
  head.add(part(sphere, toon(INK), { pos: at(0, -0.07, 1.07), scale: [0.17, 0.115, 0.1], outline: false })); // nose
  head.add(part(sphere, flat(0xffffff), { pos: at(-0.05, -0.03, 1.16), scale: [0.045, 0.028, 0.02], outline: false }));
  for (const s of [-1, 1]) head.add(part(new TorusGeometry(0.075, 0.019, 8, 20, Math.PI), toon(INK), { pos: at(s * 0.075, -0.255, 1.075), rot: [0.45, 0, Math.PI], outline: false })); // smile
  head.add(between(new CylinderGeometry(0.019, 0.019, 1, 8).rotateX(Math.PI / 2), toon(INK), new Vector3(...at(0, -0.15, 1.09)), new Vector3(...at(0, -0.255, 1.08)), false, true));
  for (const s of [-1, 1]) head.add(part(sphere, flat(PINK, 0.85), { pos: at(s * 0.66, -0.12, 0.75), scale: [0.17, 0.1, 0.05], rot: [0, s * 0.72, 0], outline: false }));
  const eyes: Group[] = [];
  for (const s of [-1, 1]) {
    const eye = new Group(); eye.position.set(...at(s * 0.36, 0.12, 0.86));
    eye.add(part(sphere, toon(INK), { scale: [0.115, 0.13, 0.06], outline: false }));
    eye.add(part(sphere, flat(0xffffff), { pos: [0.03, 0.04, 0.05], scale: 0.032, outline: false }));
    head.add(eye); eyes.push(eye);
  }
  // glasses
  const rim = toon(INK);
  const lens = new MeshBasicMaterial({ color: LENS, transparent: true, opacity: 0.13, side: DoubleSide, depthWrite: false });
  for (const s of [-1, 1]) {
    head.add(part(new TorusGeometry(0.26, 0.036, 10, 40), rim, { pos: at(s * 0.36, 0.12, 0.99), outline: false }));
    head.add(part(new CircleGeometry(0.25, 32), lens, { pos: at(s * 0.36, 0.12, 0.985), outline: false }));
    head.add(part(new TorusGeometry(0.17, 0.016, 6, 16, 0.9), flat(0xffffff, 0.8), { pos: at(s * 0.36, 0.12, 1.0), rot: [0, 0, 1.9], outline: false })); // glint
    head.add(between(new CylinderGeometry(0.028, 0.028, 1, 8).rotateX(Math.PI / 2), rim, new Vector3(...at(s * 0.61, 0.16, 0.96)), new Vector3(...at(s * 1.02, 0.2, 0.05)), false, true));
  }
  head.add(part(new TorusGeometry(0.1, 0.03, 8, 16, Math.PI), rim, { pos: at(0, 0.13, 1.03), outline: false })); // bridge

  // book (held open towards the viewer, as in the logo; the PP cover is on the back)
  const book = new Group();
  book.position.set(0, -1.12, 1.08);
  book.rotation.x = -0.28;
  root.add(book);
  const open = 0.42; // each half tilts back by this angle
  const coverTex = canvasTex(256, 320, (g) => {
    g.fillStyle = '#d62839'; g.fillRect(0, 0, 256, 320);
    g.fillStyle = 'rgba(255,255,255,.9)'; g.fillRect(0, 34, 256, 10); g.fillRect(0, 276, 256, 10);
    g.font = '900 120px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#fff';
    g.save(); g.translate(128, 162); g.rotate(-0.12); g.fillText('PP', 0, 0); g.restore();
  });
  const pageTex = canvasTex(256, 320, (g) => {
    g.fillStyle = '#fff'; g.fillRect(0, 0, 256, 320);
    g.fillStyle = '#9fb6c9';
    for (let y = 40; y < 290; y += 26) g.fillRect(28, y, 140 + ((y * 37) % 60), 7);
    g.fillStyle = 'rgba(250,210,60,.55)'; g.fillRect(24, 92, 150, 16); // a highlight, of course
  });
  const coverMat = toon(RED);
  const coverFront = new MeshToonMaterial({ map: coverTex, gradientMap: grad });
  const pagesMat = toon(0xffffff);
  const pageFace = new MeshBasicMaterial({ map: pageTex });
  const W = 0.8, H = 1.0;
  for (const s of [-1, 1]) {
    const half = new Group(); half.rotation.y = -s * open; // opens towards the viewer, like the logo
    half.add(part(new BoxGeometry(W, H, 0.05), coverMat, { pos: [s * W / 2, 0, -0.03], outline: 0.03 }));
    if (s === 1) half.add(part(new PlaneGeometry(W * 0.98, H * 0.98), coverFront, { pos: [W / 2, 0, -0.058], rot: [0, Math.PI, 0], outline: false }));
    half.add(part(new BoxGeometry(W * 0.94, H * 0.94, 0.12), pagesMat, { pos: [s * W * 0.48, 0, 0.06], outline: false }));
    half.add(part(new PlaneGeometry(W * 0.86, H * 0.86), pageFace, { pos: [s * W * 0.48, 0, 0.121], outline: false }));
    book.add(half);
  }
  const flipper = new Group(); // the page being turned, hinged at the spine
  const leaf = part(new PlaneGeometry(W * 0.9, H * 0.9), new MeshBasicMaterial({ map: pageTex, side: DoubleSide }), { pos: [W * 0.46, 0, 0], outline: false });
  flipper.add(leaf); flipper.position.z = 0.125; flipper.visible = false;
  book.add(flipper);

  // arms + paws holding the book
  for (const s of [-1, 1]) {
    const paw = new Vector3(s * 0.8, -1.24, 1.4);
    root.add(between(new CapsuleGeometry(0.2, 0.55, 6, 16).rotateX(Math.PI / 2), toon(FUR), new Vector3(s * 0.88, -0.82, 0.15), paw));
    root.add(part(sphere, toon(FUR), { pos: [paw.x, paw.y, paw.z], scale: [0.23, 0.25, 0.2] }));
  }

  // ---------- interaction ----------
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let yaw = 0, yawVel = 0, pitch = 0, dragging = false, moved = 0, lastX = 0, lastY = 0;
  const look = { x: 0, y: 0, tx: 0, ty: 0 };
  let hopT = -1, flipT = -1, blinkT = -1, nextBlink = 2, nextRead = 6;
  const hop = () => { if (hopT < 0) hopT = 0; if (flipT < 0) flipT = 0; blinkT = 0; };

  el.addEventListener('pointerdown', (e) => {
    dragging = true; moved = 0; lastX = e.clientX; lastY = e.clientY; yawVel = 0;
    el.classList.add('drag'); el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
    yaw += dx * 0.012; yawVel = dx * 0.012;
    pitch = Math.max(-0.55, Math.min(0.55, pitch + dy * 0.006));
  });
  const up = () => {
    if (!dragging) return;
    dragging = false; el.classList.remove('drag');
    if (moved < 5) hop();
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('dblclick', () => { yaw = 0; yawVel = 0; pitch = 0; });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { yawVel = e.key === 'ArrowLeft' ? -0.12 : 0.12; e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { pitch = Math.max(-0.55, Math.min(0.55, pitch + (e.key === 'ArrowUp' ? -0.1 : 0.1))); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'Enter' || e.key === ' ') { hop(); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === '0') { yaw = 0; yawVel = 0; pitch = 0; e.stopPropagation(); }
  });
  addEventListener('pointermove', (e) => {
    if (!el.isConnected) return;
    const r = el.getBoundingClientRect();
    const nx = (e.clientX - (r.left + r.width / 2)) / Math.max(200, innerWidth / 2);
    const ny = (e.clientY - (r.top + r.height * 0.35)) / Math.max(200, innerHeight / 2);
    look.tx = Math.max(-1, Math.min(1, nx)); look.ty = Math.max(-1, Math.min(1, ny));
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
    root.rotation.y = -0.32 + 0.3 * Math.sin(s * 0.32) + yaw;
    root.rotation.x = 0.06 + 0.04 * Math.sin(s * 0.45 + 1) + pitch;
    root.rotation.z = 0.04 * Math.sin(s * 0.23);
    let y = still ? 0 : 0.1 * Math.sin(s * 1.3);
    let squash = 1;
    if (hopT >= 0) {
      hopT += dt / 0.6;
      const p = Math.min(1, hopT);
      y += 0.75 * Math.sin(Math.PI * p);
      squash = p < 0.12 ? 1 - p * 0.9 : p > 0.9 ? 1 - (1 - p) * 0.9 : 1 + 0.06 * Math.sin(Math.PI * p);
      for (const [i, ear] of ears.entries()) ear.rotation.z = (i ? -1 : 1) * 0.35 * Math.sin(Math.PI * 3 * p) * (1 - p);
      if (p >= 1) { hopT = -1; ears.forEach((e) => (e.rotation.z = 0)); }
    }
    root.position.y = y;
    root.scale.set(1 + (1 - squash) * 0.5, squash, 1 + (1 - squash) * 0.5);
    body.scale.set(1, 1 + 0.015 * Math.sin(s * 2.2), 1);
    shadow.scale.setScalar(1 - Math.min(0.45, y * 0.45));
    (shadow.material as MeshBasicMaterial).opacity = 1 - Math.min(0.5, y * 0.5);

    // head: read the book, glance at the pointer
    look.x += (look.tx - look.x) * Math.min(1, dt * 4);
    look.y += (look.ty - look.y) * Math.min(1, dt * 4);
    head.rotation.y = look.x * 0.55 - yaw * 0.15;
    head.rotation.x = 0.2 + look.y * 0.3 + (still ? 0 : 0.03 * Math.sin(s * 0.9));
    head.rotation.z = -look.x * 0.12 + (still ? 0 : 0.05 * Math.sin(s * 0.5));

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
    if (!still) { nextRead -= dt; if (nextRead <= 0 && flipT < 0) { flipT = 0; nextRead = 7 + Math.random() * 6; } }
    if (flipT >= 0) {
      flipT += dt / 0.9;
      const p = ease(Math.min(1, flipT));
      flipper.visible = true;
      flipper.rotation.y = -open - (Math.PI - 2 * open) * p;
      leaf.scale.x = 1 - 0.12 * Math.sin(Math.PI * p);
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
