// Pure image processing for the document scanner: no DOM, so it runs in a Worker or on the main thread.
//
//  - detectQuad():   finds the page outline (four corners) in a photo
//  - homography(), warpPerspective(), outputSize(): perspective correction
//  - applyFilter():  original / enhanced / greyscale / black & white (Sauvola on integral images)
//
// Images are plain { width, height, data: RGBA bytes } objects (ImageData-compatible).

export interface RGBA { width: number; height: number; data: Uint8ClampedArray }
export interface Pt { x: number; y: number }
/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Pt, Pt, Pt, Pt];
export type FilterId = 'original' | 'enhanced' | 'grey' | 'bw';

interface Gray { w: number; h: number; d: Float32Array }

// ---------------------------------------------------------------- basics

/** Area-averaged downscale to at most `maxSide` px, returning luminance and "whiteness" (min channel). */
function downGray(img: RGBA, maxSide: number): { lum: Gray; white: Gray; scale: number } {
  const s = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * s)), h = Math.max(1, Math.round(img.height * s));
  const lum = new Float32Array(w * h), white = new Float32Array(w * h), cnt = new Float32Array(w * h);
  const { data, width: W, height: H } = img;
  const fx = w / W, fy = h / H;
  // Sample on a grid (at most ~4 samples per output pixel per axis) to stay fast on big photos.
  const step = Math.max(1, Math.floor(1 / s / 3));
  for (let y = 0; y < H; y += step) {
    const oy = Math.min(h - 1, (y * fy) | 0);
    for (let x = 0; x < W; x += step) {
      const ox = Math.min(w - 1, (x * fx) | 0);
      const i = (y * W + x) * 4, o = oy * w + ox;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      lum[o] += 0.299 * r + 0.587 * g + 0.114 * b;
      white[o] += Math.min(r, g, b);
      cnt[o]++;
    }
  }
  for (let i = 0; i < w * h; i++) { const c = cnt[i] || 1; lum[i] /= c; white[i] /= c; }
  return { lum: { w, h, d: lum }, white: { w, h, d: white }, scale: w / W };
}

function gaussianBlur(g: Gray, sigma: number): Gray {
  const r = Math.max(1, Math.ceil(sigma * 2.5));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const { w, h, d } = g;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let j = -r; j <= r; j++) { const xx = x + j < 0 ? 0 : x + j >= w ? w - 1 : x + j; a += d[row + xx] * k[j + r]; }
      tmp[row + x] = a;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let j = -r; j <= r; j++) { const yy = y + j < 0 ? 0 : y + j >= h ? h - 1 : y + j; a += tmp[yy * w + x] * k[j + r]; }
      out[y * w + x] = a;
    }
  }
  return { w, h, d: out };
}

/** Canny edge detector with automatic thresholds. Returns 0/1 edge map. */
function canny(g: Gray): Uint8Array {
  const { w, h, d } = g;
  const mag = new Float32Array(w * h), dir = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -d[i - w - 1] - 2 * d[i - 1] - d[i + w - 1] + d[i - w + 1] + 2 * d[i + 1] + d[i + w + 1];
      const gy = -d[i - w - 1] - 2 * d[i - w] - d[i - w + 1] + d[i + w - 1] + 2 * d[i + w] + d[i + w + 1];
      mag[i] = Math.hypot(gx, gy);
      // quantise direction to 0: horizontal gradient, 1: 45°, 2: vertical, 3: 135°
      let a = Math.atan2(gy, gx) * 180 / Math.PI; if (a < 0) a += 180;
      dir[i] = a < 22.5 || a >= 157.5 ? 0 : a < 67.5 ? 1 : a < 112.5 ? 2 : 3;
    }
  }
  // thresholds from the magnitude distribution
  const sorted = Array.from(mag).filter((v) => v > 1).sort((a, b) => a - b);
  const hi = Math.max(20, sorted.length ? sorted[Math.floor(sorted.length * 0.88)] : 40);
  const lo = hi * 0.4;
  const nms = new Uint8Array(w * h);  // 2 strong, 1 weak
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, m = mag[i];
      if (m < lo) continue;
      let a: number, b: number;
      switch (dir[i]) {
        case 0: a = mag[i - 1]; b = mag[i + 1]; break;
        case 1: a = mag[i - w - 1]; b = mag[i + w + 1]; break;
        case 2: a = mag[i - w]; b = mag[i + w]; break;
        default: a = mag[i - w + 1]; b = mag[i + w - 1];
      }
      if (m >= a && m >= b) nms[i] = m >= hi ? 2 : 1;
    }
  }
  const out = new Uint8Array(w * h);
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) if (nms[i] === 2 && !out[i]) {
    out[i] = 1; stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      const px = p % w, py = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = px + dx, yy = py + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (nms[q] && !out[q]) { out[q] = 1; stack.push(q); }
      }
    }
  }
  return out;
}

function dilate(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let j = Math.max(0, x - r); j <= Math.min(w - 1, x + r) && !v; j++) v = m[y * w + j];
    tmp[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r) && !v; j++) v = tmp[j * w + x];
    out[y * w + x] = v;
  }
  return out;
}

function otsu(g: Gray): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < g.d.length; i++) hist[Math.max(0, Math.min(255, g.d[i] | 0))]++;
  const n = g.d.length;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let wB = 0, sumB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) { best = v; t = i; }
  }
  return t;
}

/** Label 4-connected components of mask==1; returns the pixels' label array and per-label sizes. */
function components(mask: Uint8Array, w: number, h: number) {
  const lab = new Int32Array(w * h);
  const sizes: number[] = [0];
  const stack: number[] = [];
  let next = 1;
  for (let i = 0; i < w * h; i++) if (mask[i] && !lab[i]) {
    let size = 0;
    lab[i] = next; stack.push(i);
    while (stack.length) {
      const p = stack.pop()!; size++;
      const x = p % w, y = (p / w) | 0;
      if (x > 0 && mask[p - 1] && !lab[p - 1]) { lab[p - 1] = next; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] && !lab[p + 1]) { lab[p + 1] = next; stack.push(p + 1); }
      if (y > 0 && mask[p - w] && !lab[p - w]) { lab[p - w] = next; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] && !lab[p + w]) { lab[p + w] = next; stack.push(p + w); }
    }
    sizes.push(size); next++;
  }
  return { lab, sizes };
}

// ---------------------------------------------------------------- geometry

const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

export function convexHull(pts: Pt[]): Pt[] {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const lower: Pt[] = [], upper: Pt[] = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

export function polygonArea(p: Pt[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) { const q = p[i], r = p[(i + 1) % p.length]; a += q.x * r.y - r.x * q.y; }
  return Math.abs(a) / 2;
}

const triArea = (a: Pt, b: Pt, c: Pt) => Math.abs(cross(a, b, c)) / 2;

/** Largest-area quadrilateral with vertices on a convex polygon. */
function maxAreaQuad(hull: Pt[]): Pt[] | null {
  let H = hull;
  if (H.length < 4) return null;
  if (H.length > 120) { const st = H.length / 120; H = Array.from({ length: 120 }, (_, i) => H[Math.floor(i * st)]); }
  const n = H.length;
  let best = -1, bq: Pt[] | null = null;
  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k < n; k++) {
      let bj = -1, aj = -1;
      for (let j = i + 1; j < k; j++) { const a = triArea(H[i], H[j], H[k]); if (a > aj) { aj = a; bj = j; } }
      let bl = -1, al = -1;
      for (let l = k + 1; l < n + i; l++) { const a = triArea(H[k], H[l % n], H[i]); if (a > al) { al = a; bl = l % n; } }
      if (bj < 0 || bl < 0) continue;
      if (aj + al > best) { best = aj + al; bq = [H[i], H[bj], H[k], H[bl]]; }
    }
  }
  return bq;
}

/** Order four points as TL, TR, BR, BL (clockwise on screen, y down). */
export function orderQuad(p: Pt[]): Quad {
  const cx = (p[0].x + p[1].x + p[2].x + p[3].x) / 4, cy = (p[0].y + p[1].y + p[2].y + p[3].y) / 4;
  const s = [...p].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx)); // clockwise on screen
  let start = 0, bestSum = Infinity;
  s.forEach((q, i) => { if (q.x + q.y < bestSum) { bestSum = q.x + q.y; start = i; } });
  return [0, 1, 2, 3].map((i) => s[(start + i) % 4]) as Quad;
}

export function isConvex(q: Pt[]): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]);
    if (Math.abs(c) < 1e-9) return false;
    const s = Math.sign(c);
    if (sign && s !== sign) return false;
    sign = s;
  }
  return true;
}

function interiorAngles(q: Pt[]): number[] {
  return q.map((p, i) => {
    const a = q[(i + 3) % 4], b = q[(i + 1) % 4];
    const v1x = a.x - p.x, v1y = a.y - p.y, v2x = b.x - p.x, v2y = b.y - p.y;
    const c = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1);
    return Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
  });
}

// ---------------------------------------------------------------- detection

interface Line { rho: number; theta: number; votes: number }

function hough(edges: Uint8Array, w: number, h: number, maxLines: number): Line[] {
  const NT = 180, diag = Math.ceil(Math.hypot(w, h)), NR = 2 * diag + 1;
  const acc = new Uint32Array(NT * NR);
  const cs = new Float32Array(NT), sn = new Float32Array(NT);
  for (let t = 0; t < NT; t++) { cs[t] = Math.cos(t * Math.PI / NT); sn[t] = Math.sin(t * Math.PI / NT); }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!edges[y * w + x]) continue;
    for (let t = 0; t < NT; t++) acc[t * NR + Math.round(x * cs[t] + y * sn[t]) + diag]++;
  }
  const minVotes = Math.max(12, Math.min(w, h) * 0.12);
  const cand: number[] = [];
  for (let i = 0; i < acc.length; i++) if (acc[i] >= minVotes) cand.push(i);
  cand.sort((a, b) => acc[b] - acc[a]);
  const out: Line[] = [];
  const sup = Math.max(6, Math.min(w, h) * 0.03);
  for (const c of cand) {
    const t = Math.floor(c / NR), r = (c % NR) - diag;
    const theta = t * Math.PI / NT;
    const near = out.some((l) => {
      let dt = Math.abs(l.theta - theta), dr = Math.abs(l.rho - r);
      if (dt > Math.PI / 2) { dt = Math.PI - dt; dr = Math.abs(l.rho + r); }
      return dt < 6 * Math.PI / 180 && dr < sup;
    });
    if (near) continue;
    out.push({ rho: r, theta, votes: acc[c] });
    if (out.length >= maxLines) break;
  }
  return out;
}

function intersect(a: Line, b: Line): Pt | null {
  const c1 = Math.cos(a.theta), s1 = Math.sin(a.theta), c2 = Math.cos(b.theta), s2 = Math.sin(b.theta);
  const det = c1 * s2 - s1 * c2;
  if (Math.abs(det) < 1e-6) return null;
  return { x: (a.rho * s2 - b.rho * s1) / det, y: (b.rho * c1 - a.rho * c2) / det };
}

function lineAngleDiff(a: Line, b: Line) { let d = Math.abs(a.theta - b.theta); if (d > Math.PI / 2) d = Math.PI - d; return d; }

interface Ctx { w: number; h: number; edgeD: Uint8Array; lum: Float32Array }

/** Fraction of each side backed by edge pixels; higher is better (0..1). */
function scoreQuad(q: Quad, c: Ctx): number {
  const { w, h, edgeD } = c;
  if (!isConvex(q)) return 0;
  const area = polygonArea(q) / (w * h);
  if (area < 0.08) return 0;
  const ang = interiorAngles(q);
  if (ang.some((a) => a < 35 || a > 145)) return 0;
  const supports: number[] = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < Math.min(w, h) * 0.15) return 0;
    const n = Math.max(10, Math.round(len / 1.5));
    let hit = 0;
    for (let k = 0; k < n; k++) {
      const t = 0.03 + 0.94 * k / (n - 1);
      const x = Math.round(a.x + (b.x - a.x) * t), y = Math.round(a.y + (b.y - a.y) * t);
      if (x < 2 || y < 2 || x > w - 3 || y > h - 3) { hit += 0.35; continue; }   // along the photo's border: neutral
      if (edgeD[y * w + x]) hit++;
    }
    supports.push(hit / n);
  }
  const mean = supports.reduce((s, v) => s + v, 0) / 4, min = Math.min(...supports);
  const s = mean * 0.6 + min * 0.4;
  // Paper is brighter than what surrounds it: compare just inside vs just outside each side.
  // This rejects text blocks and paragraph gaps, whose straight edges are also strong.
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
  const off = Math.max(2, Math.min(w, h) * 0.02);
  let csum = 0, cn = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    let nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    if (nx * (cx - (a.x + b.x) / 2) + ny * (cy - (a.y + b.y) / 2) < 0) { nx = -nx; ny = -ny; }
    let d = 0, n = 0;
    for (let k = 1; k < 20; k++) {
      const t = k / 20, px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
      const ix = Math.round(px + nx * off), iy = Math.round(py + ny * off), ox = Math.round(px - nx * off), oy = Math.round(py - ny * off);
      if (ox < 0 || oy < 0 || ox >= w || oy >= h || ix < 0 || iy < 0 || ix >= w || iy >= h) continue;
      d += c.lum[iy * w + ix] - c.lum[oy * w + ox]; n++;
    }
    if (n > 5) { csum += Math.max(-1, Math.min(1, d / n / 25)); cn++; }
  }
  const contrast = cn ? csum / cn : 0;
  return s * (0.75 + 0.25 * contrast) * (0.4 + 0.6 * Math.min(1, area / 0.5));
}

function hullQuadOfLabel(lab: Int32Array, label: number, w: number, h: number): Quad | null {
  const pts: Pt[] = [];
  for (let y = 0; y < h; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < w; x++) if (lab[y * w + x] === label) { if (l < 0) l = x; r = x; }
    if (l >= 0) { pts.push({ x: l, y }, { x: r, y }); }
  }
  const hull = convexHull(pts);
  const q = maxAreaQuad(hull);
  return q ? orderQuad(q) : null;
}

export interface Detection { quad: Quad; found: boolean; score: number }

/** Snap each candidate corner to the intersection of lines fitted to nearby edge pixels along each side. */
function refine(q: Quad, edges: Uint8Array, w: number, h: number): Quad {
  const band = Math.max(3, Math.min(w, h) * 0.012);
  const lines: { a: number; b: number; c: number }[] = [];   // ax + by = c, (a,b) unit normal
  for (let i = 0; i < 4; i++) {
    const p = q[i], r = q[(i + 1) % 4];
    const dx = r.x - p.x, dy = r.y - p.y, len = Math.hypot(dx, dy);
    const nx = -dy / len, ny = dx / len;
    const pts: Pt[] = [];
    const n = Math.round(len);
    for (let k = 0; k < n; k++) {
      const t = 0.08 + 0.84 * k / n;
      const bx = p.x + dx * t, by = p.y + dy * t;
      // nearest edge pixel along the normal within the band
      for (let o = 0; o <= band; o++) {
        let found = false;
        for (const sgn of o ? [1, -1] : [1]) {
          const x = Math.round(bx + nx * o * sgn), y = Math.round(by + ny * o * sgn);
          if (x >= 0 && y >= 0 && x < w && y < h && edges[y * w + x]) { pts.push({ x, y }); found = true; break; }
        }
        if (found) break;
      }
    }
    if (pts.length < n * 0.3) { lines.push({ a: nx, b: ny, c: nx * p.x + ny * p.y }); continue; }
    // total least squares fit
    let mx = 0, my = 0;
    for (const s of pts) { mx += s.x; my += s.y; }
    mx /= pts.length; my /= pts.length;
    let sxx = 0, syy = 0, sxy = 0;
    for (const s of pts) { const ux = s.x - mx, uy = s.y - my; sxx += ux * ux; syy += uy * uy; sxy += ux * uy; }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);          // direction of the line
    const a = -Math.sin(th), b = Math.cos(th);
    lines.push({ a, b, c: a * mx + b * my });
  }
  const out: Pt[] = [];
  for (let i = 0; i < 4; i++) {
    const L1 = lines[(i + 3) % 4], L2 = lines[i];
    const det = L1.a * L2.b - L1.b * L2.a;
    if (Math.abs(det) < 1e-6) return q;
    const x = (L1.c * L2.b - L1.b * L2.c) / det, y = (L1.a * L2.c - L1.c * L2.a) / det;
    if (Math.hypot(x - q[i].x, y - q[i].y) > band * 3) return q;   // refinement went astray: keep the original
    out.push({ x, y });
  }
  return out as Quad;
}

/**
 * Find the page in a photo. Works on a downscaled copy; corners are returned in the input image's pixels.
 * Falls back to the whole image (found: false) when nothing page-like is visible.
 */
export function detectQuad(img: RGBA, maxSide = 360, debug?: { cands: { quad: Quad; score: number; src: string }[] }): Detection {
  const { lum, white, scale } = downGray(img, maxSide);
  const { w, h } = lum;
  const full: Quad = [{ x: 0, y: 0 }, { x: img.width, y: 0 }, { x: img.width, y: img.height }, { x: 0, y: img.height }];
  if (w < 16 || h < 16) return { quad: full, found: false, score: 0 };
  const sigma = Math.max(1.2, Math.min(w, h) / 160);
  const blurred = gaussianBlur(lum, sigma);
  const edges = canny(blurred);
  const edgeD = dilate(edges, w, h, 1);
  const ctx: Ctx = { w, h, edgeD, lum: blurred.d };
  const cands: Quad[] = [];
  const srcs: string[] = [];
  const add = (q: Quad, src: string) => { cands.push(q); srcs.push(src); };

  // 1. Bright, low-saturation region (white paper on a darker surface).
  const wb = gaussianBlur(white, sigma * 1.5);
  const t = otsu(wb);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = wb.d[i] > t ? 1 : 0;
  {
    const { lab, sizes } = components(mask, w, h);
    const order = sizes.map((s, i) => [s, i]).slice(1).sort((a, b) => b[0] - a[0]).slice(0, 3);
    for (const [s, l] of order) if (s > w * h * 0.06) { const q = hullQuadOfLabel(lab, l, w, h); if (q) add(refine(q, edges, w, h), 'bright'); }
  }

  // 2. Regions enclosed by edges (works when paper and surface have similar brightness).
  {
    const closed = dilate(edges, w, h, 2);
    const outside = new Uint8Array(w * h);
    const stack: number[] = [];
    const push = (i: number) => { if (!closed[i] && !outside[i]) { outside[i] = 1; stack.push(i); } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (stack.length) {
      const p = stack.pop()!; const x = p % w, y = (p / w) | 0;
      if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (y > 0) push(p - w); if (y < h - 1) push(p + w);
    }
    const inside = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) inside[i] = outside[i] ? 0 : 1;
    const { lab, sizes } = components(inside, w, h);
    const order = sizes.map((s, i) => [s, i]).slice(1).sort((a, b) => b[0] - a[0]).slice(0, 2);
    for (const [s, l] of order) if (s > w * h * 0.06) { const q = hullQuadOfLabel(lab, l, w, h); if (q) add(refine(q, edges, w, h), 'enclosed'); }
  }

  // 3. Straight lines (Hough) combined into quadrilaterals.
  {
    const lines = hough(edges, w, h, 14);
    const m = 0.06;
    const ok = (p: Pt | null): p is Pt => !!p && p.x > -w * m && p.y > -h * m && p.x < w * (1 + m) && p.y < h * (1 + m);
    const n = lines.length;
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) {
      const L = [lines[a], lines[b], lines[c], lines[d]];
      for (const [i, j, k, l] of [[0, 1, 2, 3], [0, 2, 1, 3], [0, 3, 1, 2]]) {
        // (i, j) and (k, l) are pairs of opposite sides: roughly parallel within, roughly perpendicular across
        if (lineAngleDiff(L[i], L[j]) > 0.7 || lineAngleDiff(L[k], L[l]) > 0.7) continue;
        if (lineAngleDiff(L[i], L[k]) < 0.6) continue;
        const p = [intersect(L[i], L[k]), intersect(L[k], L[j]), intersect(L[j], L[l]), intersect(L[l], L[i])];
        if (!p.every(ok)) continue;
        add(orderQuad(p as Pt[]), 'hough');
      }
    }
  }

  let best: Quad | null = null, bestScore = 0;
  for (let i = 0; i < cands.length; i++) {
    const q = cands[i];
    const s = scoreQuad(q, ctx);
    debug?.cands.push({ quad: q, score: s, src: srcs[i] });
    if (s > bestScore) { bestScore = s; best = q; }
  }
  if (!best || bestScore < 0.35) return { quad: full, found: false, score: bestScore };
  // Pull the corners in by about a pixel at detection scale so no sliver of the table shows at the edges.
  const rq = refine(best, edges, w, h);
  const mx = (rq[0].x + rq[1].x + rq[2].x + rq[3].x) / 4, my = (rq[0].y + rq[1].y + rq[2].y + rq[3].y) / 4;
  const r = rq.map((p) => { const d = Math.hypot(mx - p.x, my - p.y) || 1, k = Math.min(1.2, d * 0.05) / d; return { x: p.x + (mx - p.x) * k, y: p.y + (my - p.y) * k }; });
  const clampPt = (p: Pt): Pt => ({ x: Math.max(0, Math.min(img.width, p.x / scale)), y: Math.max(0, Math.min(img.height, p.y / scale)) });
  return { quad: r.map(clampPt) as Quad, found: true, score: bestScore };
}

// ---------------------------------------------------------------- perspective

/** 3×3 homography (row-major, h33 = 1) mapping src[i] → dst[i]. */
export function homography(src: Pt[], dst: Pt[]): number[] {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i], { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gaussian elimination with partial pivoting
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    const piv = A[c][c] || 1e-12;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / piv;
      if (f) for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  const hm = A.map((row, i) => row[8] / (A[i][i] || 1e-12));
  return [...hm, 1];
}

export function applyH(H: number[], p: Pt): Pt {
  const z = H[6] * p.x + H[7] * p.y + H[8];
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / z, y: (H[3] * p.x + H[4] * p.y + H[5]) / z };
}

/** Typical phone camera: focal length ≈ 0.85 × the long side of the photo (26 mm-equivalent lens). */
const DEFAULT_FOCAL = 0.85;

/**
 * Width/height ratio of the real rectangle seen as `q`, using the pinhole-camera method of
 * Zhang & He ("Whiteboard scanning and image enhancement", 2007) with the principal point at the image centre.
 * The focal length is estimated from the two vanishing points when both pairs of opposite sides clearly
 * converge; otherwise (one pair parallel, e.g. a straight forward tilt) a typical phone focal length is used.
 */
export function estimateAspect(q: Quad, imgW: number, imgH: number): number {
  const top = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y), bottom = Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y);
  const left = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y), right = Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y);
  const naive = (top + bottom) / Math.max(1e-6, left + right);
  const u0 = imgW / 2, v0 = imgH / 2, sz = Math.max(imgW, imgH);
  const m1 = [q[0].x, q[0].y, 1], m2 = [q[1].x, q[1].y, 1], m3 = [q[3].x, q[3].y, 1], m4 = [q[2].x, q[2].y, 1];
  const cr = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cr(m1, m4), m3) / dot(cr(m2, m4), m3);
  const k3 = dot(cr(m1, m4), m2) / dot(cr(m3, m4), m2);
  if (!isFinite(k2) || !isFinite(k3) || k2 <= 0 || k3 <= 0) return naive;
  const n2 = m2.map((v, i) => k2 * v - m1[i]), n3 = m3.map((v, i) => k3 * v - m1[i]);
  const dirAngle = (a: Pt, b: Pt, c: Pt, d: Pt) => {
    const u = Math.atan2(b.y - a.y, b.x - a.x), v = Math.atan2(c.y - d.y, c.x - d.x);
    let x = Math.abs(u - v) % Math.PI; if (x > Math.PI / 2) x = Math.PI - x; return x * 180 / Math.PI;
  };
  const convMin = Math.min(dirAngle(q[0], q[1], q[2], q[3]), dirAngle(q[0], q[3], q[2], q[1]));
  let f2 = (DEFAULT_FOCAL * sz) ** 2;
  const zz = n2[2] * n3[2];
  if (convMin >= 1.5 && Math.abs(zz) > 1e-12) {
    const est = -((n2[0] * n3[0] - (n2[0] * n3[2] + n2[2] * n3[0]) * u0 + zz * u0 * u0)
      + (n2[1] * n3[1] - (n2[1] * n3[2] + n2[2] * n3[1]) * v0 + zz * v0 * v0)) / zz;
    if (est > (0.4 * sz) ** 2 && est < (4 * sz) ** 2) f2 = est;
  }
  const qf = (n: number[]) => ((n[0] - u0 * n[2]) ** 2 + (n[1] - v0 * n[2]) ** 2) / f2 + n[2] ** 2;
  const ratio = Math.sqrt(qf(n2) / qf(n3));
  if (!isFinite(ratio) || ratio <= 0 || ratio / naive > 1.6 || naive / ratio > 1.6) return naive;
  return ratio;
}

/** Output size for a page: aspect from the camera model, resolution from the longest side, capped. */
export function outputSize(q: Quad, imgW: number, imgH: number, maxSide: number): { w: number; h: number } {
  const ratio = estimateAspect(q, imgW, imgH);
  const top = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y), bottom = Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y);
  const left = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y), right = Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y);
  let w = Math.max(top, bottom), h = Math.max(left, right);
  if (w / h > ratio) h = w / ratio; else w = h * ratio;
  const k = Math.min(1, maxSide / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/** Rotate the corner order so the output comes out turned by `rot` quarter turns clockwise. */
export function rotateQuad(q: Quad, rot: number): Quad {
  const r = ((rot % 4) + 4) % 4;
  return [0, 1, 2, 3].map((i) => q[(i - r + 4) % 4]) as Quad;
}

/** Perspective-correct `q` of `src` into a w×h image (bilinear sampling). */
export function warpPerspective(src: RGBA, q: Quad, w: number, h: number): RGBA {
  const H = homography([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }], q);
  const out = new Uint8ClampedArray(w * h * 4);
  const { data: s, width: SW, height: SH } = src;
  const maxX = SW - 1, maxY = SH - 1;
  for (let y = 0; y < h; y++) {
    const vy = y + 0.5;
    // incremental evaluation along the row
    let X = H[0] * 0.5 + H[1] * vy + H[2], Y = H[3] * 0.5 + H[4] * vy + H[5], Z = H[6] * 0.5 + H[7] * vy + H[8];
    let o = y * w * 4;
    for (let x = 0; x < w; x++) {
      let sx = X / Z - 0.5, sy = Y / Z - 0.5;
      if (sx < 0) sx = 0; else if (sx > maxX) sx = maxX;
      if (sy < 0) sy = 0; else if (sy > maxY) sy = maxY;
      const x0 = sx | 0, y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : x0, y1 = y0 < maxY ? y0 + 1 : y0;
      const fx = sx - x0, fy = sy - y0;
      const i00 = (y0 * SW + x0) * 4, i10 = (y0 * SW + x1) * 4, i01 = (y1 * SW + x0) * 4, i11 = (y1 * SW + x1) * 4;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      out[o] = s[i00] * w00 + s[i10] * w10 + s[i01] * w01 + s[i11] * w11;
      out[o + 1] = s[i00 + 1] * w00 + s[i10 + 1] * w10 + s[i01 + 1] * w01 + s[i11 + 1] * w11;
      out[o + 2] = s[i00 + 2] * w00 + s[i10 + 2] * w10 + s[i01 + 2] * w01 + s[i11 + 2] * w11;
      out[o + 3] = 255;
      o += 4;
      X += H[0]; Y += H[3]; Z += H[6];
    }
  }
  return { width: w, height: h, data: out };
}

// ---------------------------------------------------------------- filters

/**
 * Per-channel paper colour ("background") at low resolution: block averages, then a max filter to remove ink,
 * then a blur. Returned as a small grid sampled bilinearly by `bgAt`.
 */
function paperBackground(img: RGBA) {
  const { width: W, height: H, data } = img;
  const gs = Math.max(8, Math.round(Math.max(W, H) / 48));      // block size in px
  const gw = Math.ceil(W / gs), gh = Math.ceil(H / gs);
  const grid = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
  // block: 75th-percentile-ish via mean of the brighter half (fast approximation)
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    const x0 = bx * gs, y0 = by * gs, x1 = Math.min(W, x0 + gs), y1 = Math.min(H, y0 + gs);
    const step = Math.max(1, gs >> 3);
    let mr = 0, mg = 0, mb = 0, n = 0;
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) { const i = (y * W + x) * 4; mr += data[i]; mg += data[i + 1]; mb += data[i + 2]; n++; }
    mr /= n; mg /= n; mb /= n;
    let sr = 0, sg = 0, sb = 0, k = 0;
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
      const i = (y * W + x) * 4;
      if (data[i] + data[i + 1] + data[i + 2] >= mr + mg + mb) { sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; k++; }
    }
    const o = by * gw + bx;
    grid[0][o] = k ? sr / k : mr; grid[1][o] = k ? sg / k : mg; grid[2][o] = k ? sb / k : mb;
  }
  // max filter (radius 2 blocks) then blur, per channel
  const out = grid.map((g) => {
    const m = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let v = 0;
      for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
        const xx = x + i, yy = y + j;
        if (xx >= 0 && yy >= 0 && xx < gw && yy < gh) v = Math.max(v, g[yy * gw + xx]);
      }
      m[y * gw + x] = v;
    }
    return gaussianBlur({ w: gw, h: gh, d: m }, 1.5).d;
  });
  // keep big dark areas (photos) from being blown out: background never below a fraction of the paper level
  for (const g of out) {
    const s = Array.from(g).sort((a, b) => a - b);
    const paper = s[Math.floor(s.length * 0.9)] || 255;
    for (let i = 0; i < g.length; i++) g[i] = Math.max(g[i], paper * 0.35, 1);
  }
  return { gw, gh, gs, ch: out };
}

function sampleGrid(g: Float32Array, gw: number, gh: number, fx: number, fy: number) {
  const x = Math.max(0, Math.min(gw - 1, fx)), y = Math.max(0, Math.min(gh - 1, fy));
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
  const ax = x - x0, ay = y - y0;
  return g[y0 * gw + x0] * (1 - ax) * (1 - ay) + g[y0 * gw + x1] * ax * (1 - ay) + g[y1 * gw + x0] * (1 - ax) * ay + g[y1 * gw + x1] * ax * ay;
}

/** Divide out the paper colour: removes shadows and colour casts (paper → white). In place. */
function flatten(img: RGBA) {
  const { width: W, height: H, data } = img;
  const { gw, gh, gs, ch } = paperBackground(img);
  const bg = new Float32Array(3 * W);
  for (let y = 0; y < H; y++) {
    const fy = (y + 0.5) / gs - 0.5;
    // one row of background at a time (bilinear in both directions)
    for (let x = 0; x < W; x++) {
      const fx = (x + 0.5) / gs - 0.5;
      bg[x * 3] = sampleGrid(ch[0], gw, gh, fx, fy); bg[x * 3 + 1] = sampleGrid(ch[1], gw, gh, fx, fy); bg[x * 3 + 2] = sampleGrid(ch[2], gw, gh, fx, fy);
    }
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = (data[i] / bg[x * 3]) * 255; data[i + 1] = (data[i + 1] / bg[x * 3 + 1]) * 255; data[i + 2] = (data[i + 2] / bg[x * 3 + 2]) * 255;
    }
  }
}

function percentileLum(img: RGBA, p: number): number {
  const hist = new Uint32Array(256);
  const { data } = img;
  let n = 0;
  for (let i = 0; i < data.length; i += 16) { hist[(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0]++; n++; }
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * p) return v; }
  return 255;
}

function toGrey(img: RGBA) {
  const { data } = img;
  for (let i = 0; i < data.length; i += 4) { const v = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]; data[i] = data[i + 1] = data[i + 2] = v; }
}

/** Levels: map [lo, hi] → [0, 255] with a gentle gamma; optional saturation boost. */
function levels(img: RGBA, lo: number, hi: number, gamma = 1, sat = 1) {
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = 255 * Math.pow(Math.max(0, Math.min(1, (v - lo) / Math.max(1, hi - lo))), gamma);
  const { data } = img;
  for (let i = 0; i < data.length; i += 4) {
    let r = lut[data[i]], g = lut[data[i + 1]], b = lut[data[i + 2]];
    if (sat !== 1) { const l = 0.299 * r + 0.587 * g + 0.114 * b; r = l + (r - l) * sat; g = l + (g - l) * sat; b = l + (b - l) * sat; }
    data[i] = r; data[i + 1] = g; data[i + 2] = b;
  }
}

/**
 * Sauvola adaptive threshold: T = m · (1 + k · (s / R − 1)) over a window, with local mean m and standard
 * deviation s from integral images (computed on a half-resolution copy to save memory on phones).
 */
export function sauvola(img: RGBA, opts: { k?: number; window?: number; dark?: number; light?: number } = {}) {
  const { width: W, height: H, data } = img;
  const k = opts.k ?? 0.2, R = 128, dark = opts.dark ?? -1, light = opts.light ?? 256;
  const ds = Math.max(W, H) > 1200 ? 2 : 1;
  const w = Math.ceil(W / ds), h = Math.ceil(H / ds);
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0, n = 0;
    for (let j = 0; j < ds; j++) for (let i = 0; i < ds; i++) {
      const X = x * ds + i, Y = y * ds + j;
      if (X < W && Y < H) { const p = (Y * W + X) * 4; a += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]; n++; }
    }
    g[y * w + x] = a / n;
  }
  const S = new Float64Array((w + 1) * (h + 1)), Q = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0, rq = 0;
    for (let x = 0; x < w; x++) {
      const v = g[y * w + x]; rs += v; rq += v * v;
      const o = (y + 1) * (w + 1) + x + 1;
      S[o] = S[o - w - 1] + rs; Q[o] = Q[o - w - 1] + rq;
    }
  }
  const win = opts.window ?? Math.max(15, Math.round(Math.min(W, H) / 22));
  const r = Math.max(3, Math.round(win / ds / 2));
  const T = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const n = (x1 - x0) * (y1 - y0);
      const a = y1 * (w + 1) + x1, b = y0 * (w + 1) + x1, c = y1 * (w + 1) + x0, d = y0 * (w + 1) + x0;
      const m = (S[a] - S[b] - S[c] + S[d]) / n;
      const s = Math.sqrt(Math.max(0, (Q[a] - Q[b] - Q[c] + Q[d]) / n - m * m));
      T[y * w + x] = m * (1 + k * (s / R - 1));
    }
  }
  for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
    const p = (Y * W + X) * 4;
    const v = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    // local threshold, but very dark is always ink (solid blocks wider than the window) and near-white is always paper
    const o = v < dark ? 0 : v > light ? 255 : v > T[((Y / ds) | 0) * w + ((X / ds) | 0)] ? 255 : 0;
    data[p] = data[p + 1] = data[p + 2] = o;
  }
}

/** Apply a scan filter in place. */
export function applyFilter(img: RGBA, f: FilterId) {
  if (f === 'original') return;
  flatten(img);                                 // shadows and colour cast gone, paper ≈ white
  if (f === 'enhanced') {
    const lo = Math.min(90, percentileLum(img, 0.01));
    levels(img, lo * 0.6, 238, 1.15, 1.25);
  } else if (f === 'grey') {
    toGrey(img);
    const lo = Math.min(90, percentileLum(img, 0.01));
    levels(img, lo * 0.5, 242, 1.1);
  } else {
    sauvola(img, { k: 0.18, dark: 125, light: 232 });   // the image is flattened: paper ≈ 255
    // edge clean-up: a hairline of table along the border would print as a black rule
    const { width: W, height: H, data } = img, m = Math.max(2, Math.round(Math.min(W, H) * 0.004));
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (x >= m && y >= m && x < W - m && y < H - m) { x = W - m - 1; continue; }
      const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 255;
    }
  }
}
