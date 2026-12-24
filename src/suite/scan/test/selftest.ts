// Self-test for the scanner's image processing, run in a browser (it needs <canvas> to make test photos):
// from any dev page, `import('/src/suite/scan/test/selftest.ts').then((t) => console.log(t.runAll()))`.
import { applyFilter, detectQuad, estimateAspect, isConvex, outputSize, warpPerspective, type Quad, type RGBA } from '../imgproc';
import { makeCamera, rng, synthLighting, synthPhoto, type SynthOpts } from './synth';

const data = (c: HTMLCanvasElement): RGBA => c.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height);

export const DETECT_CASES: (SynthOpts & { name: string })[] = [
  { name: 'wood, mild tilt', w: 1200, h: 1600, seed: 1, pitch: 12, yaw: 4, roll: 3, dist: 430 },
  { name: 'wood, strong perspective', w: 1200, h: 1600, seed: 2, pitch: 35, yaw: -10, roll: -6, dist: 400, shift: { x: 0, y: 20 } },
  { name: 'carpet, rotated 20°', w: 1200, h: 1600, seed: 3, roll: 20, pitch: 8, dist: 480, bg: 'carpet' },
  { name: 'dark desk, hand shadow', w: 1200, h: 1600, seed: 4, pitch: -15, yaw: 12, dist: 420, bg: 'dark', shadow: true },
  { name: 'landscape photo, letter', w: 1600, h: 1200, seed: 5, pageW: 279.4, pageH: 215.9, pitch: 18, roll: -4, dist: 420 },
  { name: 'grey desk (low contrast) + clutter', w: 1200, h: 1600, seed: 6, pitch: 20, yaw: 8, roll: 10, dist: 470, bg: 'desk', clutter: true },
  { name: 'small page far away', w: 1200, h: 1600, seed: 7, pitch: 10, yaw: -20, roll: 30, dist: 750, bg: 'wood' },
  { name: 'wood, page off-centre', w: 1200, h: 1600, seed: 8, pitch: 25, yaw: 15, roll: -12, dist: 440, shift: { x: -25, y: -30 }, shadow: true },
];

export interface DetectRow { name: string; found: boolean; score: number; maxErrPct: number; aspectErrPct: number; ms: number; truth: Quad; got: Quad }

export function testDetection(): DetectRow[] {
  return DETECT_CASES.map((o) => {
    const s = synthPhoto(o);
    const t0 = performance.now();
    const r = detectQuad(data(s.canvas));
    const ms = performance.now() - t0;
    const diag = Math.hypot(o.w, o.h);
    const maxErrPct = Math.max(...s.truth.map((p, i) => Math.hypot(p.x - r.quad[i].x, p.y - r.quad[i].y))) / diag * 100;
    const asp = estimateAspect(r.quad, o.w, o.h);
    const aspectErrPct = Math.abs(asp - s.aspect) / s.aspect * 100;
    return { name: o.name, found: r.found, score: +r.score.toFixed(3), maxErrPct: +maxErrPct.toFixed(2), aspectErrPct: +aspectErrPct.toFixed(2), ms: Math.round(ms), truth: s.truth, got: r.quad };
  });
}

/** Warp a projected checkerboard back to a rectangle and check squares land where they should. */
export function testWarp() {
  const out: { name: string; aspectTrue: number; aspectGot: number; aspectErrPct: number; squaresCorrectPct: number; size: string; ms: number }[] = [];
  const cases: SynthOpts[] = [
    { w: 1200, h: 1600, seed: 11, pitch: 30, yaw: 10, roll: 5, dist: 420, content: 'checker', bg: 'dark' },
    { w: 1600, h: 1200, seed: 12, pageW: 279.4, pageH: 215.9, pitch: -25, yaw: -15, roll: 8, dist: 430, content: 'checker', bg: 'wood' },
    { w: 1200, h: 1600, seed: 13, pitch: 5, dist: 400, content: 'checker', bg: 'carpet' },
  ];
  for (const o of cases) {
    const s = synthPhoto(o);
    const img = data(s.canvas);
    const t0 = performance.now();
    const { w, h } = outputSize(s.truth, img.width, img.height, 1400);
    const wp = warpPerspective(img, s.truth, w, h);
    const ms = performance.now() - t0;
    const pw = o.pageW ?? 210, ph = o.pageH ?? 297;
    const n = 7, m = Math.round(n * ph / pw), sq = pw / n;
    let ok = 0, tot = 0;
    for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) {
      const cy = Math.min(ph, (j + 0.5) * sq); if ((j + 1) * sq > ph) continue;
      const X = Math.round(((i + 0.5) * sq / pw) * w), Y = Math.round((cy / ph) * h);
      const v = wp.data[(Y * w + X) * 4];
      const black = (i + j) % 2 === 0;
      if ((v < 128) === black) ok++;
      tot++;
    }
    out.push({ name: `checker ${pw}×${ph}`, aspectTrue: +(pw / ph).toFixed(4), aspectGot: +(w / h).toFixed(4), aspectErrPct: +(Math.abs(w / h - pw / ph) / (pw / ph) * 100).toFixed(2), squaresCorrectPct: +(ok / tot * 100).toFixed(1), size: `${w}×${h}`, ms: Math.round(ms) });
  }
  return out;
}

/** Black & white on a page with strong shading: compare with a single global threshold. */
export function testThreshold() {
  const { canvas, mask } = synthLighting(900, 1200, 21);
  const img = data(canvas);
  const glob = { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
  // global Otsu baseline
  const hist = new Float64Array(256);
  for (let i = 0; i < glob.data.length; i += 4) hist[glob.data[i] | 0]++;
  let sum = 0, n = img.width * img.height; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let wB = 0, sB = 0, best = 0, t = 0;
  for (let i = 0; i < 256; i++) { wB += hist[i]; if (!wB || wB === n) continue; sB += i * hist[i]; const mB = sB / wB, mF = (sum - sB) / (n - wB); const v = wB * (n - wB) * (mB - mF) ** 2; if (v > best) { best = v; t = i; } }
  for (let i = 0; i < glob.data.length; i += 4) glob.data[i] = glob.data[i] > t ? 255 : 0;
  const t0 = performance.now();
  applyFilter(img, 'bw');
  const ms = performance.now() - t0;
  const score = (d: Uint8ClampedArray) => {
    let bgOk = 0, bgN = 0, inkOk = 0, inkN = 0;
    for (let p = 0; p < mask.length; p++) { const black = d[p * 4] < 128; if (mask[p]) { inkN++; if (black) inkOk++; } else { bgN++; if (!black) bgOk++; } }
    return { paperWhitePct: +(bgOk / bgN * 100).toFixed(2), inkBlackPct: +(inkOk / inkN * 100).toFixed(2) };
  };
  return { sauvola: { ...score(img.data), ms: Math.round(ms) }, globalOtsu: score(glob.data) };
}

/** Enhanced filter should flatten shading: spread of paper brightness before vs after. */
export function testEnhance() {
  const { canvas, mask } = synthLighting(600, 800, 31);
  const img = data(canvas);
  const spread = (d: Uint8ClampedArray) => {
    const v: number[] = [];
    for (let p = 0; p < mask.length; p += 7) if (!mask[p]) v.push(0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2]);
    v.sort((a, b) => a - b);
    return { p5: Math.round(v[Math.floor(v.length * 0.05)]), p95: Math.round(v[Math.floor(v.length * 0.95)]) };
  };
  const before = spread(img.data);
  applyFilter(img, 'enhanced');
  return { before, after: spread(img.data) };
}

/** Photos without a document must fall back to the whole image; live preview size must still work. */
export function testNegativesAndLive() {
  const none = ['wood', 'carpet', 'dark'].map((bg, i) => {
    const s = synthPhoto({ w: 1200, h: 1600, seed: 40 + i, bg: bg as SynthOpts['bg'], dist: 100000 });   // page too far to see
    const r = detectQuad(data(s.canvas));
    return { bg, found: r.found, score: +r.score.toFixed(3) };
  });
  const live = DETECT_CASES.map((o) => {
    const s = synthPhoto(o);
    const t0 = performance.now();
    const r = detectQuad(data(s.canvas), 240);
    const ms = performance.now() - t0;
    const err = Math.max(...s.truth.map((p, i) => Math.hypot(p.x - r.quad[i].x, p.y - r.quad[i].y))) / Math.hypot(o.w, o.h) * 100;
    return { name: o.name, found: r.found, maxErrPct: +err.toFixed(2), ms: Math.round(ms) };
  });
  return { none, live };
}

/** Page aspect ratio recovered from exact corners over many random camera poses and lenses. */
export function testAspect(n = 400) {
  const R = rng(77);
  const errs: number[] = [];
  for (let i = 0; i < n; i++) {
    const land = R() < 0.4, letter = R() < 0.4;
    const w = land ? 1600 : 1200, h = land ? 1200 : 1600;
    const o: SynthOpts = { w, h, seed: 0, pageW: letter ? 215.9 : 210, pageH: letter ? 279.4 : 297,
      pitch: (R() - 0.5) * 70, yaw: (R() - 0.5) * 50, roll: (R() - 0.5) * 60, dist: 380 + R() * 260, f: Math.max(w, h) * (0.7 + R() * 0.5) };
    if (R() < 0.3) o.yaw = 0;                         // straight forward tilt: one pair of sides stays parallel
    const cam = makeCamera(o);
    if (!isConvex(cam.truth) || cam.truth.some((p) => p.x < 0 || p.y < 0 || p.x > w || p.y > h)) continue;
    const a = estimateAspect(cam.truth, w, h), t = cam.pw / cam.ph;
    errs.push(Math.abs(a - t) / t * 100);
  }
  errs.sort((a, b) => a - b);
  const pct = (p: number) => +errs[Math.min(errs.length - 1, Math.floor(errs.length * p))].toFixed(2);
  return { poses: errs.length, medianErrPct: pct(0.5), p90ErrPct: pct(0.9), maxErrPct: +errs[errs.length - 1].toFixed(2), within3pct: +(errs.filter((e) => e <= 3).length / errs.length * 100).toFixed(1) };
}

export function runAll() {
  return { negativesAndLive: testNegativesAndLive(), detection: testDetection(), aspect: testAspect(), warp: testWarp(), threshold: testThreshold(), enhance: testEnhance() };
}

