// "Detect fields": suggest form fields from a page's text and drawn geometry. Pure functions,
// no DOM — inputs are PDFium text runs (with per-character boxes) and a rendered bitmap.
import { type FieldType, type Rect, cleanLabel, coverage } from './model';

export interface Run { text: string; rect: Rect; fontSize: number; chars?: (Rect | null)[] }
export interface Bitmap { data: Uint8ClampedArray; width: number; height: number; scale: number }
export interface Suggestion { type: FieldType; rect: Rect; label: string; multiline?: boolean; source: string }

const BOX_GLYPHS = /[☐□▢❏❑◻⬜]/;
const BLANK_SRC = '_{3,}|\\.{6,}|…{2,}|(?:\\. ){4,}';
const BLANK_RUN = new RegExp(BLANK_SRC, 'g');      // only for replace/split (stateless uses)
const HAS_BLANK = new RegExp(BLANK_SRC);

const vOverlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)) / (Math.min(a.h, b.h) || 1);
const hOverlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
const labelText = (s: string) => cleanLabel(s.replace(BLANK_RUN, ' ').replace(BOX_GLYPHS, ' '));

function guessType(label: string, fallback: FieldType = 'text'): FieldType {
  if (/sign/i.test(label)) return 'signature';
  if (/\bdate\b|\bd\.?o\.?b\b|birth/i.test(label)) return 'date';
  return fallback;
}

/** Sub-rect of a run covering characters [a, b). Uses per-char boxes when present. */
function spanRect(run: Run, a: number, b: number): Rect {
  const boxes = run.chars?.slice(a, b).filter((r): r is Rect => !!r && r.w > 0);
  if (boxes && boxes.length) {
    const x0 = Math.min(...boxes.map((r) => r.x)), x1 = Math.max(...boxes.map((r) => r.x + r.w));
    return { x: x0, y: run.rect.y, w: x1 - x0, h: run.rect.h };
  }
  const n = run.text.length || 1;
  return { x: run.rect.x + (run.rect.w * a) / n, y: run.rect.y, w: (run.rect.w * (b - a)) / n, h: run.rect.h };
}

/** Text near a field to name it: same line to the left (or right), then above, then below. */
export function nearbyLabel(r: Rect, runs: Run[], prefer: 'left' | 'right' = 'left'): string {
  const line = runs.filter((t) => vOverlap(t.rect, r) > 0.4 && labelText(t.text));
  const left = line.filter((t) => t.rect.x + t.rect.w <= r.x + 3 && r.x - (t.rect.x + t.rect.w) < 220)
    .sort((a, b) => (b.rect.x + b.rect.w) - (a.rect.x + a.rect.w));
  const right = line.filter((t) => t.rect.x >= r.x + r.w - 3 && t.rect.x - (r.x + r.w) < 160).sort((a, b) => a.rect.x - b.rect.x);
  const order = prefer === 'right' ? [right, left] : [left, right];
  for (const list of order) if (list[0]) return lastLabel(labelText(list[0].text), prefer === 'right' && list === right);
  const above = runs.filter((t) => hOverlap(t.rect, r) > Math.min(10, r.w / 3) && t.rect.y + t.rect.h <= r.y + 2 && r.y - (t.rect.y + t.rect.h) < 16 && labelText(t.text))
    .sort((a, b) => (b.rect.y + b.rect.h) - (a.rect.y + a.rect.h));
  if (above[0]) return labelText(above[0].text);
  const below = runs.filter((t) => hOverlap(t.rect, r) > Math.min(10, r.w / 3) && t.rect.y >= r.y + r.h - 2 && t.rect.y - (r.y + r.h) < 12 && labelText(t.text))
    .sort((a, b) => a.rect.y - b.rect.y);
  return below[0] ? labelText(below[0].text) : '';
}
/** For a long run like "First name   Last name", keep the label part nearest the field. */
function lastLabel(s: string, first: boolean) {
  const parts = s.split(/\s{2,}|\t/).filter(Boolean);
  return (first ? parts[0] : parts[parts.length - 1]) ?? s;
}

// ---------------- Text-based ----------------
function fromText(runs: Run[], pageW: number): Suggestion[] {
  const out: Suggestion[] = [];
  const contentRight = Math.min(pageW - 24, Math.max(pageW * 0.6, ...runs.map((r) => r.rect.x + r.rect.w)));
  for (const run of runs) {
    // 1. underscore / dotted leaders
    const re = new RegExp(BLANK_SRC, 'g');
    let m: RegExpExecArray | null;
    let prevEnd = 0;
    while ((m = re.exec(run.text))) {
      const sr = spanRect(run, m.index, m.index + m[0].length);
      if (sr.w >= 18) {
        const fh = Math.max(12, Math.min(22, run.fontSize * 1.35 || sr.h + 4));
        const bottom = sr.y + sr.h;
        const rect = { x: sr.x, y: bottom - fh, w: sr.w, h: fh };
        let label = labelText(run.text.slice(prevEnd, m.index));
        if (!label) label = nearbyLabel(rect, runs.filter((t) => t !== run || prevEnd > 0));
        if (!label) { const after = labelText(run.text.slice(m.index + m[0].length).split(BLANK_RUN)[0] ?? ''); label = after; }
        label = lastLabel(label, false);
        const type = guessType(label);
        if (type === 'signature') { rect.h = Math.max(rect.h, 26); rect.y = bottom - rect.h; }
        out.push({ type, rect, label, source: 'underscores' });
      }
      prevEnd = m.index + m[0].length;
    }
    // 2. box glyphs → checkboxes
    for (let i = 0; i < run.text.length; i++) {
      if (!BOX_GLYPHS.test(run.text[i])) continue;
      const g = spanRect(run, i, i + 1);
      const s = Math.max(7, Math.min(20, Math.max(g.w, Math.min(g.h, run.fontSize || g.h))));
      const rect = { x: g.x + g.w / 2 - s / 2, y: g.y + g.h / 2 - s / 2, w: s, h: s };
      const rest = labelText(run.text.slice(i + 1).split(BOX_GLYPHS)[0] ?? '');
      out.push({ type: 'checkbox', rect, label: rest || nearbyLabel(rect, runs.filter((t) => t !== run), 'right'), source: 'box glyph' });
    }
  }
  // 3. "Label:" followed by blank space on the line
  for (const run of runs) {
    const t = run.text.replace(/\s+$/, '');
    if (!/[:：]$/.test(t) || t.length > 48 || HAS_BLANK.test(t)) continue;
    const lineRight = run.rect.x + run.rect.w;
    const next = runs.filter((o) => o !== run && vOverlap(o.rect, run.rect) > 0.4 && o.rect.x >= lineRight - 1).sort((a, b) => a.rect.x - b.rect.x)[0];
    const end = next ? next.rect.x - 8 : contentRight;
    const x = lineRight + 4;
    if (end - x < 50) continue;
    const fh = Math.max(14, Math.min(22, run.rect.h + 6));
    const rect = { x, y: run.rect.y + run.rect.h / 2 - fh / 2, w: Math.min(end - x, 320), h: fh };
    const label = lastLabel(labelText(t), false);
    const type = guessType(label);
    if (type === 'signature') { rect.h = Math.max(rect.h, 26); rect.y = run.rect.y + run.rect.h - rect.h + 3; }
    out.push({ type, rect, label, source: 'label' });
  }
  return out;
}

// ---------------- Bitmap-based ----------------
function fromBitmap(bmp: Bitmap, runs: Run[], pageW: number, pageH: number): Suggestion[] {
  const { width: W, height: H, scale: s } = bmp;
  const N = W * H;
  const dark = new Uint8Array(N);
  const ink = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const a = bmp.data[p + 3] / 255;
    const lum = (0.299 * bmp.data[p] + 0.587 * bmp.data[p + 1] + 0.114 * bmp.data[p + 2]) * a + 255 * (1 - a);
    if (lum < 205) dark[i] = 1;
    if (lum < 235) ink[i] = 1;
  }
  // erase text: glyph strokes must not count as lines or content
  for (const r of runs) {
    const x0 = Math.max(0, Math.floor(r.rect.x * s) - 1), x1 = Math.min(W, Math.ceil((r.rect.x + r.rect.w) * s) + 1);
    const y0 = Math.max(0, Math.floor(r.rect.y * s) - 1), y1 = Math.min(H, Math.ceil((r.rect.y + r.rect.h) * s) + 1);
    for (let y = y0; y < y1; y++) { dark.fill(0, y * W + x0, y * W + x1); ink.fill(0, y * W + x0, y * W + x1); }
  }
  // line mask: dark horizontal / vertical runs at least `minLen` px long
  const minLen = Math.max(8, Math.round(5 * s));
  const longH = Math.round(36 * s);
  const line = new Uint8Array(N);
  const hline = new Uint8Array(N);
  const vline = new Uint8Array(N);
  for (let y = 0; y < H; y++) {
    let x = 0;
    while (x < W) {
      if (!dark[y * W + x]) { x++; continue; }
      let e = x; while (e < W && dark[y * W + e]) e++;
      if (e - x >= minLen) { line.fill(1, y * W + x, y * W + e); if (e - x >= longH) hline.fill(1, y * W + x, y * W + e); }
      x = e;
    }
  }
  for (let x = 0; x < W; x++) {
    let y = 0;
    while (y < H) {
      if (!dark[y * W + x]) { y++; continue; }
      let e = y; while (e < H && dark[e * W + x]) e++;
      if (e - y >= minLen) for (let k = y; k < e; k++) { line[k * W + x] = 1; vline[k * W + x] = 1; }
      y = e;
    }
  }
  const out: Suggestion[] = [];
  const cells: Rect[] = [];
  // enclosed blank regions of the line mask = boxes / table cells
  const label = new Int32Array(N);
  const stack = new Int32Array(N);
  let comp = 0;
  for (let start = 0; start < N; start++) {
    if (line[start] || label[start]) continue;
    comp++;
    let sp = 0; stack[sp++] = start; label[start] = comp;
    let area = 0, inkN = 0, minX = W, minY = H, maxX = 0, maxY = 0, touches = false;
    while (sp) {
      const i = stack[--sp];
      const x = i % W, y = (i / W) | 0;
      area++; if (ink[i]) inkN++;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) touches = true;
      if (x > 0 && !line[i - 1] && !label[i - 1]) { label[i - 1] = comp; stack[sp++] = i - 1; }
      if (x < W - 1 && !line[i + 1] && !label[i + 1]) { label[i + 1] = comp; stack[sp++] = i + 1; }
      if (y > 0 && !line[i - W] && !label[i - W]) { label[i - W] = comp; stack[sp++] = i - W; }
      if (y < H - 1 && !line[i + W] && !label[i + W]) { label[i + W] = comp; stack[sp++] = i + W; }
    }
    if (touches) continue;
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    const rect: Rect = { x: minX / s, y: minY / s, w: bw / s, h: bh / s };
    if (rect.w < 5 || rect.h < 5 || rect.w > pageW * 0.92 || rect.h > Math.min(320, pageH * 0.5)) continue;
    if (area / (bw * bh) < 0.85) continue;          // not rectangular
    if (inkN / area > 0.03) continue;                 // has content (image, shading pattern…)
    cells.push(rect);
    if (runs.some((t) => coverage(t.rect, rect) > 0.25)) continue;   // holds text: a label cell
    const sq = rect.w / rect.h;
    if (rect.w <= 24 && rect.h <= 24 && sq > 0.7 && sq < 1.43) {
      const r = { x: rect.x - 0.5, y: rect.y - 0.5, w: rect.w + 1, h: rect.h + 1 };
      out.push({ type: 'checkbox', rect: r, label: nearbyLabel(r, runs, 'right'), source: 'square' });
    } else if (rect.h >= 8 && rect.w >= 18) {
      const r = { x: rect.x + 1, y: rect.y + 1, w: rect.w - 2, h: rect.h - 2 };
      const row = nearbyLabel({ ...r, w: 1 }, runs.filter((t) => t.rect.x + t.rect.w <= r.x + 2), 'left');
      const col = runs.filter((t) => hOverlap(t.rect, r) > Math.min(t.rect.w, r.w) * 0.5 && t.rect.y + t.rect.h <= r.y + 1 && r.y - t.rect.y < 400)
        .sort((a, b) => (b.rect.y + b.rect.h) - (a.rect.y + a.rect.h))[0];
      const colText = col ? labelText(col.text) : '';
      const name = [row, colText].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' ');
      const type = guessType(name);
      out.push({ type, rect: r, label: name || 'Cell', multiline: rect.h > 34 && type === 'text', source: 'blank box' });
    }
  }
  // long thin horizontal lines with free space above = "write here" underlines
  const seen = new Uint8Array(N);
  for (let start = 0; start < N; start++) {
    if (!hline[start] || seen[start]) continue;
    let sp = 0; stack[sp++] = start; seen[start] = 1;
    let minX = W, minY = H, maxX = 0, maxY = 0;
    while (sp) {
      const i = stack[--sp];
      const x = i % W, y = (i / W) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (const j of [i - 1, i + 1, i - W, i + W]) if (j >= 0 && j < N && hline[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
    }
    if ((maxY - minY + 1) / s > 3) continue;
    // a vertical line meeting either end → part of a table/box, not an underline
    const touchV = (x: number) => {
      for (let dx = -2; dx <= 2; dx++) for (let dy = -4; dy <= 4; dy++) {
        const xx = x + dx, yy = (dy < 0 ? minY : maxY) + dy;
        if (xx >= 0 && xx < W && yy >= 0 && yy < H && vline[yy * W + xx] && !hline[yy * W + xx]) return true;
      }
      return false;
    };
    if (touchV(minX) || touchV(maxX)) continue;
    const lx = minX / s, lw = (maxX - minX + 1) / s, ly = minY / s;
    // room above: stop at text or another line
    let top = ly - 32;
    for (const t of runs) if (hOverlap(t.rect, { x: lx, y: 0, w: lw, h: 0 }) > Math.min(lw * 0.3, 30) && t.rect.y + t.rect.h <= ly + 1 && t.rect.y + t.rect.h > top) top = t.rect.y + t.rect.h + 1;
    const fh = ly - top;
    if (fh < 9) continue;
    const rect = { x: lx, y: ly - Math.min(fh, 20), w: lw, h: Math.min(fh, 20) };
    if (cells.some((c) => coverage(c, rect) > 0.5)) continue;
    const name = nearbyLabel(rect, runs);
    const type = guessType(name);
    if (type === 'signature') { rect.h = Math.min(fh, 30); rect.y = ly - rect.h; }
    out.push({ type, rect, label: name, source: 'line' });
  }
  return out;
}

/** Suggest fields for one page, skipping anything overlapping `existing`. */
export function detectFields(page: { width: number; height: number }, runs: Run[], bmp: Bitmap | null, existing: Rect[]): Suggestion[] {
  const all = [
    ...fromText(runs, page.width),
    ...(bmp ? fromBitmap(bmp, runs, page.width, page.height) : []),
  ];
  // priority: precise text/box detections first, loose "label:" guesses last
  const rank: Record<string, number> = { 'box glyph': 0, square: 1, underscores: 2, 'blank box': 3, line: 4, label: 5 };
  all.sort((a, b) => rank[a.source] - rank[b.source]);
  const kept: Suggestion[] = [];
  const taken = [...existing];
  for (const sgn of all) {
    const r = sgn.rect;
    if (r.x < 0 || r.y < 0 || r.x + r.w > page.width + 1 || r.y + r.h > page.height + 1) continue;
    if (taken.some((t) => coverage(t, r) > 0.35)) continue;
    // a loose "label:" guess that runs into a detected line/box is redundant
    kept.push(sgn);
    taken.push(r);
  }
  return kept.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
}
