// Synthetic "phone photos" of a document, with exact ground truth, for testing the scanner.
// A page is a real 3-D rectangle seen by a pinhole camera, so the photo has true perspective.
import type { Pt, Quad } from '../imgproc';

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export interface SynthOpts {
  w: number; h: number; seed: number;
  pageW?: number; pageH?: number;           // mm (A4 by default)
  yaw?: number; pitch?: number; roll?: number; // degrees
  dist?: number;                             // mm from camera
  f?: number;                                // focal length in px (default 1.1 × image width)
  shift?: Pt;                                // page centre offset in mm
  bg?: 'wood' | 'carpet' | 'dark' | 'desk';
  shadow?: boolean;
  clutter?: boolean;
  content?: 'text' | 'checker';
}
export interface Synth { canvas: HTMLCanvasElement; truth: Quad; aspect: number; project(p: Pt): Pt }

/** The camera model alone: page (mm, top-left origin) → photo pixels. */
export function makeCamera(o: SynthOpts) {
  const pw = o.pageW ?? 210, ph = o.pageH ?? 297;
  const f = o.f ?? o.w * 1.1;
  const d2r = Math.PI / 180;
  const [ya, pi, ro] = [(o.yaw ?? 0) * d2r, (o.pitch ?? 0) * d2r, (o.roll ?? 0) * d2r];
  const dist = o.dist ?? 450;
  const sh = o.shift ?? { x: 0, y: 0 };
  // rotation R = Rz(roll) · Rx(pitch) · Ry(yaw)
  const rot = (X: number, Y: number, Z: number) => {
    let x = X * Math.cos(ya) + Z * Math.sin(ya), y = Y, z = -X * Math.sin(ya) + Z * Math.cos(ya);
    [y, z] = [y * Math.cos(pi) - z * Math.sin(pi), y * Math.sin(pi) + z * Math.cos(pi)];
    [x, y] = [x * Math.cos(ro) - y * Math.sin(ro), x * Math.sin(ro) + y * Math.cos(ro)];
    return [x, y, z];
  };
  const project = (p: Pt): Pt => {
    const [x, y, z] = rot(p.x - pw / 2, p.y - ph / 2, 0);
    const Z = z + dist;
    return { x: f * (x + sh.x) / Z + o.w / 2, y: f * (y + sh.y) / Z + o.h / 2 };
  };
  const truth = [project({ x: 0, y: 0 }), project({ x: pw, y: 0 }), project({ x: pw, y: ph }), project({ x: 0, y: ph })] as Quad;
  return { pw, ph, project, truth };
}

export function synthPhoto(o: SynthOpts): Synth {
  const R = rng(o.seed);
  const { pw, ph, project } = makeCamera(o);
  const c = document.createElement('canvas'); c.width = o.w; c.height = o.h;
  const x = c.getContext('2d', { willReadFrequently: true })!;

  // background
  const bg = o.bg ?? 'wood';
  const base = { wood: '#6e4b2e', carpet: '#5b5f66', dark: '#24272c', desk: '#8f96a0' }[bg];
  x.fillStyle = base; x.fillRect(0, 0, o.w, o.h);
  if (bg === 'wood') {
    for (let i = 0; i < 160; i++) {
      x.strokeStyle = `rgba(${R() < .5 ? '40,25,10' : '150,110,70'},${0.08 + R() * 0.15})`; x.lineWidth = 1 + R() * 5;
      x.beginPath(); const y0 = R() * o.h; x.moveTo(0, y0);
      for (let X = 0; X <= o.w; X += 40) x.lineTo(X, y0 + Math.sin(X / (90 + R() * 80) + i) * 12);
      x.stroke();
    }
  } else if (bg === 'carpet' || bg === 'desk') {
    for (let i = 0; i < 4000; i++) { x.fillStyle = `rgba(${R() < .5 ? '0,0,0' : '255,255,255'},${R() * 0.12})`; x.fillRect(R() * o.w, R() * o.h, 2 + R() * 6, 2 + R() * 6); }
  }
  if (o.clutter) {
    // a pen and a mug rim, not touching the page
    x.fillStyle = '#d9d9d9'; x.beginPath(); x.arc(o.w * 0.9, o.h * 0.1, o.w * 0.07, 0, 7); x.fill();
    x.fillStyle = '#1b3d8f'; x.save(); x.translate(o.w * 0.1, o.h * 0.88); x.rotate(-0.4); x.fillRect(0, 0, o.w * 0.3, 10); x.restore();
  }

  const poly = (pts: Pt[]) => { x.beginPath(); pts.forEach((p, i) => { const q = project(p); if (i) x.lineTo(q.x, q.y); else x.moveTo(q.x, q.y); }); x.closePath(); };
  const rect = (x0: number, y0: number, x1: number, y1: number) => poly([{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }]);

  // soft drop shadow under the page
  x.save(); x.filter = 'blur(6px)'; x.fillStyle = 'rgba(0,0,0,.35)'; rect(2, 3, pw + 2, ph + 4); x.fill(); x.restore();
  // the page
  x.fillStyle = '#f5f2ea'; rect(0, 0, pw, ph); x.fill();
  x.save(); rect(0, 0, pw, ph); x.clip();
  const content = o.content ?? 'text';
  if (content === 'checker') {
    const n = 7, m = Math.round(n * ph / pw), s = pw / n;
    x.fillStyle = '#111';
    for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) if ((i + j) % 2 === 0) { rect(i * s, j * s, (i + 1) * s, Math.min(ph, (j + 1) * s)); x.fill(); }
  } else {
    x.fillStyle = '#20242a';
    rect(20, 18, 140, 27); x.fill();                                // heading
    x.fillStyle = '#2f6fd0'; rect(150, 16, 190, 30); x.fill();       // a coloured logo block
    for (let y = 40; y < ph - 20; y += 7.5) {
      if (R() < 0.08) continue;                                     // paragraph gap
      let X = 20; const end = y > ph - 60 && R() < 0.5 ? 120 : pw - 20;
      x.fillStyle = '#30343a';
      while (X < end) { const wl = 4 + R() * 18; rect(X, y, Math.min(end, X + wl), y + 3.2); x.fill(); X += wl + 2.5; }
    }
  }
  // illumination fall-off across the page
  const a = project({ x: 0, y: 0 }), b = project({ x: pw, y: ph });
  const g = x.createLinearGradient(a.x, a.y, b.x, b.y);
  g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(1, 'rgba(60,50,40,.28)');
  x.fillStyle = g; x.fillRect(0, 0, o.w, o.h);
  if (o.shadow) {
    const s = project({ x: pw * 0.85, y: ph * 0.2 });
    const rg = x.createRadialGradient(s.x, s.y, 0, s.x, s.y, o.w * 0.35);
    rg.addColorStop(0, 'rgba(0,0,0,.38)'); rg.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = rg; x.fillRect(0, 0, o.w, o.h);
  }
  x.restore();

  // sensor noise + slight blur
  const id = x.getImageData(0, 0, o.w, o.h);
  for (let i = 0; i < id.data.length; i += 4) { const n = (R() + R() + R() - 1.5) * 14; id.data[i] += n; id.data[i + 1] += n; id.data[i + 2] += n; }
  x.putImageData(id, 0, 0);
  const c2 = document.createElement('canvas'); c2.width = o.w; c2.height = o.h;
  const x2 = c2.getContext('2d', { willReadFrequently: true })!; x2.filter = 'blur(0.7px)'; x2.drawImage(c, 0, 0);

  const truth = [project({ x: 0, y: 0 }), project({ x: pw, y: 0 }), project({ x: pw, y: ph }), project({ x: 0, y: ph })] as Quad;
  return { canvas: c2, truth, aspect: pw / ph, project };
}

/** Grey page with strong uneven lighting and dark strokes; returns the image and the stroke mask. */
export function synthLighting(w: number, h: number, seed: number) {
  const R = rng(seed);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true })!;
  const mask = new Uint8Array(w * h);
  const strokes: [number, number, number, number][] = [];
  for (let y = 30; y < h - 30; y += 22) {
    let X = 30;
    while (X < w - 30) { const wl = 10 + R() * 60; strokes.push([X, y, Math.min(w - 30, X + wl), y + 5]); X += wl + 10; }
  }
  strokes.push([Math.round(w * 0.5), Math.round(h * 0.45), Math.round(w * 0.85), Math.round(h * 0.6)]);   // a solid block (photo/logo) wider than the threshold window
  for (const [x0, y0, x1, y1] of strokes) for (let y = y0; y < y1; y++) for (let X = Math.floor(x0); X < x1; X++) mask[y * w + X] = 1;
  const id = x.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let X = 0; X < w; X++) {
    // light: bright top-left, deep shadow bottom-right, plus a soft blob
    const L = 235 - 160 * ((X / w) * 0.5 + (y / h) * 0.5) ** 1.3 - 40 * Math.exp(-(((X - w * 0.3) ** 2 + (y - h * 0.7) ** 2) / (2 * (w * 0.12) ** 2)));
    const v = (mask[y * w + X] ? 0.3 * L : L) + (R() - 0.5) * 10;
    const i = (y * w + X) * 4;
    id.data[i] = v; id.data[i + 1] = v * 0.98; id.data[i + 2] = v * 0.93; id.data[i + 3] = 255;
  }
  x.putImageData(id, 0, 0);
  return { canvas: c, mask };
}
