// Structured page layout from PDFium text runs + glyph boxes (and our own content-stream walk for images
// and ruling lines): characters → lines → reading order (recursive XY-cut, so columns read top-to-bottom)
// → paragraphs, headings, list items, tables and figures. Every converter in this folder starts here.
//
// Space: the page as displayed (after /Rotate), points, top-left origin — the space PDFium reports text in.
import type { PdfDocumentObject, PdfGlyphObject, PdfPageObject, PdfTextRun } from '@embedpdf/models';
import type { Engine } from '../../engine';
import { pageGraphics, type PageGraphics, type Rule } from './graphics';
import { hex, imageSize } from './ooxml';

// ---------- Public types ----------

export interface Box { x0: number; y0: number; x1: number; y1: number }
export interface Style { font: string; bold: boolean; italic: boolean; mono: boolean; size: number; color: string }
export interface Span extends Style { text: string }
/** One visual line of text (a horizontal run without large gaps; columns/table cells are separate lines). */
export interface Line extends Box { text: string; spans: Span[]; size: number }
export interface ListInfo { ordered: boolean; marker: string; start: number; level: number }
export interface Paragraph extends Box {
  kind: 'para';
  lines: Line[];            // for list items the marker is removed from the first line (see `list.marker`)
  heading: number;          // 0 = body text, 1–6 = heading level
  list?: ListInfo;
  align: 'left' | 'center' | 'right' | 'justify';
  size: number;             // dominant font size
  region: number;           // reading-order region (column) id
}
export interface Cell { lines: Line[]; text: string }
export interface Table extends Box { kind: 'table'; rows: Cell[][]; cols: number[]; rowY: number[]; ruled: boolean }
export interface Figure extends Box {
  kind: 'image'; data: Uint8Array; mime: 'image/png' | 'image/jpeg'; pxW: number; pxH: number;
  /** Text is printed on top of it (a page background or scanned page). */
  background: boolean;
}
export type Block = Paragraph | Table | Figure;
export interface PageLayout { index: number; width: number; height: number; blocks: Block[]; lines: Line[] }
export interface DocLayout { pages: PageLayout[]; bodySize: number }
export type Progress = (done: number, total: number) => void;
export interface LayoutOptions {
  /** 0-based page indices (default: all). */
  pages?: number[];
  /** Extract images (default true). */
  images?: boolean;
  /** The document's bytes, if the caller has them (saves a `saveAsCopy`). Used for images and ruling lines. */
  bytes?: ArrayBuffer;
  onProgress?: Progress;
}

// ---------- Characters ----------

interface Ch extends Box { c: string; st: Style; sp: boolean; brk: boolean }
interface RLine extends Line { chars: Ch[] }

const BOLD = /bold|black|heavy|semibold|demi|extrab|ultrab/i, ITALIC = /italic|oblique|-it$|,it$/i, MONO = /courier|mono|consol|menlo|code/i;

/** Readable font family for output (Word/PowerPoint will substitute what they don't have). */
function family(r: PdfTextRun): string {
  const name = (r.font.name || '').replace(/^[A-Z]{6}\+/, '');
  const base = name.split(/[,-]/)[0].replace(/(PS)?MT$|PS$/, '');
  const known: [RegExp, string][] = [[/helvetica|arial/i, 'Arial'], [/times/i, 'Times New Roman'], [/courier/i, 'Courier New'],
    [/symbol/i, 'Symbol'], [/zapf|dingbat/i, 'Wingdings']];
  for (const [re, f] of known) if (re.test(base)) return f;
  if (r.font.embedded && r.font.familyName && !/^chrom/i.test(r.font.familyName)) return r.font.familyName;
  return base.replace(/([a-z])([A-Z])/g, '$1 $2') || 'Arial';
}

function styleOf(r: PdfTextRun): Style {
  const n = r.font.name || '';
  return {
    font: family(r), size: Math.round((r.fontSize || 10) * 2) / 2,
    bold: r.font.weight >= 600 || BOLD.test(n), italic: r.font.italic || ITALIC.test(n), mono: r.font.monospaced || MONO.test(n),
    color: hex(r.color?.red ?? 0, r.color?.green ?? 0, r.color?.blue ?? 0),
  };
}
const sameStyle = (a: Style, b: Style) => a.font === b.font && a.bold === b.bold && a.italic === b.italic && a.size === b.size && a.color === b.color && a.mono === b.mono;

/** Non-space characters with boxes. `sp`/`brk` record a space / PDFium line break just before the char. */
function chars(runs: PdfTextRun[], glyphs: (PdfGlyphObject | null)[], scale: number): Ch[] {
  const out: Ch[] = []; let sp = false, brk = false;
  const add = (c: string, g: { x: number; y: number; w: number; h: number }, st: Style) => {
    if (c === '\r' || c === '\n') { brk = true; return; }
    if (/\s/.test(c) || c === '\u0000') { sp = true; return; }
    if (g.w <= 0 && g.h <= 0) return;
    out.push({ c, st, sp, brk, x0: g.x, y0: g.y, x1: g.x + Math.max(g.w, 0.5), y1: g.y + Math.max(g.h, 1) });
    sp = brk = false;
  };
  for (const r of runs) {
    const st = styleOf(r), t = r.text;
    if (Math.abs(scale - 1) > 0.02 && scale > 0.05 && scale < 20) st.size = Math.round(st.size * scale * 2) / 2;
    const box = (i: number) => { const g = glyphs[r.charIndex + i]; return g ? { x: g.origin.x, y: g.origin.y, w: g.size.width, h: g.size.height } : null; };
    // Vertical text (sideways labels, rotated content): keep the run whole rather than one line per glyph.
    const g0 = box(0), g1 = box(Math.min(t.trimEnd().length, r.charCount) - 1);
    const vertical = !!g0 && !!g1 && r.charCount > 1 && Math.abs(g1.y - g0.y) > 2 * Math.abs(g1.x - g0.x) + 2;
    if (vertical) {
      const rc = r.rect, text = t.replace(/[\r\n]+/g, ' ').trim();
      if (text) { out.push({ c: text, st, sp, brk: true, x0: rc.origin.x, y0: rc.origin.y, x1: rc.origin.x + rc.size.width, y1: rc.origin.y + rc.size.height }); sp = brk = false; }
      if (/[\r\n]$/.test(t)) brk = true;
    } else if (t.length <= r.charCount) {
      for (let i = 0; i < t.length; i++) { const b = box(i); if (b) add(t[i], b, st); else if (/[\r\n]/.test(t[i])) brk = true; else if (/\s/.test(t[i])) sp = true; }
      // PDFium drops the hyphen of a word it re-joined across lines; keep a soft-hyphen marker in its place.
      for (let i = t.length; i < r.charCount; i++) { const b = box(i); if (b && b.w > 0) add('\u00AD', b, st); }
    } else {
      const rc = r.rect;
      for (const piece of t.split(/\r\n|\r|\n/).map((s, k) => [s, k] as const)) {
        if (piece[1] > 0) brk = true;
        if (piece[0]) { out.push({ c: piece[0], st, sp, brk, x0: rc.origin.x, y0: rc.origin.y, x1: rc.origin.x + rc.size.width, y1: rc.origin.y + rc.size.height }); sp = brk = false; }
      }
    }
  }
  return out;
}

// ---------- Lines ----------

const vOverlap = (a: Box, b: Box) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
const hgt = (b: Box) => b.y1 - b.y0;
const MARKER = /^([•◦▪▫‣⁃●○■□►▶✓✔·*\u2013\u2014-]|\(?\d{1,3}[.)]|\(?[a-z][.)]|\([ivx]{1,5}\)|[ivx]{1,5}\))$/;

function makeLine(cs: Ch[]): RLine {
  const spans: Span[] = []; const sizes = new Map<number, number>();
  cs.forEach((ch, i) => {
    sizes.set(ch.st.size, (sizes.get(ch.st.size) ?? 0) + 1);
    const prev = cs[i - 1];
    const space = i > 0 && (ch.sp || ch.x0 - prev.x1 > 0.15 * Math.max(ch.st.size, prev.st.size)) ? ' ' : '';
    const last = spans[spans.length - 1];
    if (last && sameStyle(last, ch.st)) last.text += space + ch.c;
    else { if (last && space) last.text += space; spans.push({ ...ch.st, text: ch.c }); }
  });
  const size = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;
  return {
    chars: cs, spans, size, text: spans.map((s) => s.text).join(''),
    x0: Math.min(...cs.map((c) => c.x0)), x1: Math.max(...cs.map((c) => c.x1)), y0: Math.min(...cs.map((c) => c.y0)), y1: Math.max(...cs.map((c) => c.y1)),
  };
}

/** Group characters into visual lines, splitting at big horizontal gaps (columns, table cells). */
function lines(cs: Ch[]): RLine[] {
  const segs: Ch[][] = [];
  let cur: Ch[] | null = null;
  for (const ch of cs) {
    const last = cur?.[cur.length - 1];
    if (cur && last) {
      const sz = Math.max(last.st.size, ch.st.size, 1), gap = ch.x0 - last.x1;
      const ov = vOverlap(last, ch) >= 0.5 * Math.min(hgt(last), hgt(ch));
      if (ov && gap > -0.5 * sz && gap < (ch.brk ? 1 : ch.sp ? 2 : 1.2) * sz) { cur.push(ch); continue; }
    }
    cur = [ch]; segs.push(cur);
  }
  // Merge pieces of the same visual line that the content stream emitted out of order, and attach list markers.
  let L = segs.map(makeLine);
  for (let changed = true; changed;) {
    changed = false;
    L.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    outer: for (let i = 0; i < L.length; i++) for (let j = 0; j < L.length; j++) {
      if (i === j) continue;
      const a = L[i], b = L[j], sz = Math.max(a.size, b.size), gap = b.x0 - a.x1;
      if (vOverlap(a, b) < 0.5 * Math.min(hgt(a), hgt(b))) continue;
      const lim = MARKER.test(a.text.trim()) ? 4 * sz : 1.0 * sz;
      if (gap > -0.3 * sz && gap < lim) {
        const m = makeLine([...a.chars, ...b.chars.map((c, k) => (k === 0 ? { ...c, sp: c.sp || gap > 0.15 * sz } : c))]);
        L = L.filter((_, k) => k !== i && k !== j); L.push(m); changed = true; break outer;
      }
    }
  }
  return L.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

/** Vector bullets: a small filled shape just left of a line, vertically centred on it, becomes a '•'. */
function bullets(ls: RLine[], dots: Box[]): RLine[] {
  return ls.map((l) => {
    const [, cy] = center(l);
    const d = dots.find((d) => d.x1 <= l.x0 + 0.5 && l.x0 - d.x1 < 2.5 * l.size && Math.abs((d.y0 + d.y1) / 2 - cy) < 0.3 * hgt(l) && d.x1 - d.x0 < 0.6 * l.size);
    if (!d || MARKER.test(l.text.split(' ')[0])) return l;
    return makeLine([{ ...l.chars[0], c: '\u2022', sp: false, brk: false, ...d }, { ...l.chars[0], sp: true }, ...l.chars.slice(1)]);
  });
}

// ---------- Tables ----------

const NUM = /^[(\-−+]?[$€£¥]?\s?\d[\d,.\s]*%?\)?$|^[$€£¥]\s?[(\-−]?\d[\d,.]*\)?$/;
export const isNumeric = (s: string) => NUM.test(s.trim()) && /\d/.test(s);

/** Cluster sorted values within `tol` and return the cluster means. */
function cluster(vals: number[], tol: number): number[] {
  const s = [...vals].sort((a, b) => a - b), out: number[][] = [];
  for (const v of s) { const g = out[out.length - 1]; if (g && v - g[g.length - 1] <= tol) g.push(v); else out.push([v]); }
  return out.map((g) => g.reduce((a, b) => a + b, 0) / g.length);
}

/** Merge collinear, touching ruling segments. */
function mergeRules(rs: Rule[], dir: 'h' | 'v'): Rule[] {
  const k = dir === 'h' ? (r: Rule) => [r.y0, r.x0, r.x1] : (r: Rule) => [r.x0, r.y0, r.y1];
  const s = rs.filter((r) => r.dir === dir).sort((a, b) => k(a)[0] - k(b)[0] || k(a)[1] - k(b)[1]);
  const out: Rule[] = [];
  for (const r of s) {
    const [p, a0, a1] = k(r);
    const m = out.find((o) => { const [q, b0, b1] = k(o); return Math.abs(p - q) < 1.5 && a0 <= b1 + 2 && a1 >= b0 - 2; });
    if (!m) { out.push({ ...r }); continue; }
    if (dir === 'h') { m.x0 = Math.min(m.x0, r.x0); m.x1 = Math.max(m.x1, r.x1); } else { m.y0 = Math.min(m.y0, r.y0); m.y1 = Math.max(m.y1, r.y1); }
  }
  return out;
}

/** Grids formed by intersecting horizontal + vertical rules. */
function ruledGrids(rules: Rule[], W: number, H: number): { box: Box; xs: number[]; ys: number[] }[] {
  const hs = mergeRules(rules, 'h'), vs = mergeRules(rules, 'v'), all = [...hs, ...vs];
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  hs.forEach((h, i) => vs.forEach((v, j) => {
    if (v.x0 >= h.x0 - 2 && v.x0 <= h.x1 + 2 && h.y0 >= v.y0 - 2 && h.y0 <= v.y1 + 2) parent[find(i)] = find(hs.length + j);
  }));
  const groups = new Map<number, Rule[]>();
  all.forEach((r, i) => { const g = find(i); groups.set(g, [...(groups.get(g) ?? []), r]); });
  const out: { box: Box; xs: number[]; ys: number[] }[] = [];
  for (const g of groups.values()) {
    const gh = g.filter((r) => r.dir === 'h'), gv = g.filter((r) => r.dir === 'v');
    if (gh.length < 2 || gv.length < 2) continue;
    const ys = cluster(gh.map((r) => r.y0), 2), xs = cluster(gv.map((r) => r.x0), 2);
    const box = { x0: Math.min(...g.map((r) => r.x0)), x1: Math.max(...g.map((r) => r.x1)), y0: Math.min(...g.map((r) => r.y0)), y1: Math.max(...g.map((r) => r.y1)) };
    const rows = ys.length - 1, cols = xs.length - 1;
    if (rows * cols < 2) continue;
    if ((box.x1 - box.x0) * (box.y1 - box.y0) > 0.5 * W * H && (rows < 3 || cols < 2)) continue;   // a page frame, not a table
    out.push({ box, xs, ys });
  }
  return out;
}

const center = (b: Box) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2] as const;
const inside = (b: Box, x: number, y: number, pad = 0) => x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad;
const cellOf = (lines: Line[]): Cell => ({ lines, text: joinText(lines) });

/** Turn ruled grids into tables, consuming the lines inside them. */
function ruledTables(ls: RLine[], rules: Rule[], W: number, H: number): { tables: Table[]; rest: RLine[] } {
  const tables: Table[] = []; let rest = ls;
  for (const g of ruledGrids(rules, W, H)) {
    const mine = rest.filter((l) => inside(g.box, ...center(l), 1));
    rest = rest.filter((l) => !mine.includes(l));
    const nr = g.ys.length - 1, nc = g.xs.length - 1;
    const bucket: Ch[][][] = Array.from({ length: nr }, () => Array.from({ length: nc }, () => []));
    const idx = (arr: number[], v: number) => { let k = 0; while (k < arr.length - 2 && v >= arr[k + 1]) k++; return k; };
    for (const l of mine) for (const ch of l.chars) {
      const [cx, cy] = center(ch);
      const r = idx(g.ys, cy), c = idx(g.xs, cx);
      bucket[r][c].push(ch);
    }
    let rows: Cell[][] = bucket.map((row) => row.map((cs) => cellOf(cs.length ? lines(cs) : [])));
    // Drop empty slivers produced by double rules.
    const keepR = rows.map((row, r) => row.some((c) => c.text) || g.ys[r + 1] - g.ys[r] > 6);
    const keepC = g.xs.slice(0, -1).map((_, c) => rows.some((row) => row[c].text) || g.xs[c + 1] - g.xs[c] > 6);
    rows = rows.filter((_, r) => keepR[r]).map((row) => row.filter((_, c) => keepC[c]));
    const xs = g.xs.filter((_, c) => c === 0 || keepC[c - 1]), ys = g.ys.filter((_, r) => r === 0 || keepR[r - 1]);
    if (!rows.length || !rows[0].length) continue;
    tables.push({ kind: 'table', ...g.box, rows, cols: xs, rowY: ys, ruled: true });
  }
  return { tables, rest };
}

/** Group lines into rows of horizontally adjacent lines (by vertical overlap). */
function rowsOf(ls: RLine[]): { lines: RLine[]; y0: number; y1: number; size: number }[] {
  const out: { lines: RLine[]; y0: number; y1: number; size: number }[] = [];
  for (const l of [...ls].sort((a, b) => a.y0 - b.y0)) {
    const r = out.find((r) => Math.min(r.y1, l.y1) - Math.max(r.y0, l.y0) >= 0.5 * Math.min(r.y1 - r.y0, hgt(l)));
    if (r) { r.lines.push(l); r.y0 = Math.min(r.y0, l.y0); r.y1 = Math.max(r.y1, l.y1); r.size = Math.max(r.size, l.size); }
    else out.push({ lines: [l], y0: l.y0, y1: l.y1, size: l.size });
  }
  out.forEach((r) => r.lines.sort((a, b) => a.x0 - b.x0));
  return out.sort((a, b) => a.y0 - b.y0);
}

/** Column boundaries for a set of rows: x-ranges that (almost) no row covers. */
function columnCuts(rows: { lines: Box[] }[], size: number): number[] {
  const xs0 = Math.floor(Math.min(...rows.flatMap((r) => r.lines.map((l) => l.x0))));
  const xs1 = Math.ceil(Math.max(...rows.flatMap((r) => r.lines.map((l) => l.x1))));
  const cover = new Int32Array(Math.max(1, xs1 - xs0 + 1));
  for (const r of rows) {
    const mark = new Uint8Array(cover.length);
    for (const l of r.lines) for (let x = Math.floor(l.x0); x < Math.ceil(l.x1); x++) mark[x - xs0] = 1;
    mark.forEach((m, i) => (cover[i] += m));
  }
  const tol = Math.floor(rows.length * 0.15), cuts: number[] = [];
  let start = -1;
  for (let i = 0; i <= cover.length; i++) {
    const free = i < cover.length && cover[i] <= tol;
    if (free && start < 0) start = i;
    if (!free && start >= 0) { if (start > 0 && i < cover.length && i - start >= Math.max(4, 0.6 * size)) cuts.push(xs0 + (start + i) / 2); start = -1; }
  }
  return cuts;
}

/** Build a cell grid from rows + column cuts. */
function gridOf(rows: { lines: RLine[] }[], cuts: number[]): Cell[][] {
  return rows.map((r) => {
    const cells: RLine[][] = Array.from({ length: cuts.length + 1 }, () => []);
    for (const l of r.lines) { const cx = (l.x0 + l.x1) / 2; let c = cuts.findIndex((x) => cx < x); if (c < 0) c = cuts.length; cells[c].push(l); }
    return cells.map((ls) => cellOf(ls));
  });
}

/** Tables from text alignment alone (no rules): consecutive rows with ≥2 aligned columns. */
function alignedTables(ls: RLine[]): { tables: Table[]; rest: RLine[] } {
  const rows = rowsOf(ls), tables: Table[] = []; const used = new Set<RLine>();
  let i = 0;
  while (i < rows.length) {
    if (rows[i].lines.length < 2) { i++; continue; }
    let j = i + 1;
    while (j < rows.length) {
      const gap = rows[j].y0 - rows[j - 1].y1, sz = rows[j - 1].size;
      if (gap > 1.6 * sz) break;
      if (rows[j].lines.length >= 2) { j++; continue; }
      // a single-line row is allowed between multi-line rows (wrapped cell text)
      if (j + 1 < rows.length && rows[j + 1].lines.length >= 2 && rows[j + 1].y0 - rows[j].y1 <= 1.6 * sz) { j++; continue; }
      break;
    }
    const cand = rows.slice(i, j);
    const t = tryTable(cand);
    if (t) { tables.push(t); cand.forEach((r) => r.lines.forEach((l) => used.add(l))); i = j; } else i++;
  }
  return { tables, rest: ls.filter((l) => !used.has(l)) };
}

function tryTable(cand: { lines: RLine[]; y0: number; y1: number; size: number }[]): Table | null {
  if (cand.length < 2) return null;
  const size = cand.reduce((s, r) => s + r.size, 0) / cand.length;
  const cuts = columnCuts(cand, size);
  if (!cuts.length) return null;
  let cells = gridOf(cand, cuts);
  const filled = cells.flat().filter((c) => c.text);
  const numeric = filled.filter((c) => isNumeric(c.text)).length / Math.max(1, filled.length);
  const avg = filled.reduce((s, c) => s + c.text.length, 0) / Math.max(1, filled.length);
  const multi = cells.filter((r) => r.filter((c) => c.text).length >= 2).length;
  if (cand.length < 3 && numeric < 0.5) return null;
  if (filled.length < 0.5 * cells.length * (cuts.length + 1) || multi < 0.6 * cells.length) return null;
  if (cuts.length === 1 ? !(numeric >= 0.3 || avg <= 20) : !(numeric >= 0.3 || avg <= 40)) return null;   // prose columns, not a table
  // Fold continuation rows (first column empty, mostly empty) into the row above.
  const merged: Cell[][] = []; const rowY: number[] = [];
  cells.forEach((r, k) => {
    const n = r.filter((c) => c.text).length, prev = merged[merged.length - 1];
    if (prev && !r[0].text && n <= Math.floor(r.length / 2) && !r.some((c) => isNumeric(c.text))) {
      r.forEach((c, x) => { if (c.text) prev[x] = cellOf([...prev[x].lines, ...c.lines]); });
    } else { merged.push(r); rowY.push(cand[k].y0); }
  });
  cells = merged;
  const all = cand.flatMap((r) => r.lines);
  const box = { x0: Math.min(...all.map((l) => l.x0)), x1: Math.max(...all.map((l) => l.x1)), y0: cand[0].y0, y1: cand[cand.length - 1].y1 };
  return { kind: 'table', ...box, rows: cells, cols: [box.x0, ...cuts, box.x1], rowY: [...rowY, box.y1], ruled: false };
}

/** Row/column grid of a whole page (used for spreadsheets when no table was found). */
export function pageGrid(p: PageLayout): string[][] {
  const ls = p.lines as RLine[];
  if (!ls.length) return [];
  const rows = rowsOf(ls);
  const size = ls.reduce((s, l) => s + l.size, 0) / ls.length;
  const cuts = columnCuts(rows.filter((r) => r.lines.length > 1).length ? rows.filter((r) => r.lines.length > 1) : rows, size);
  return gridOf(rows, cuts).map((r) => r.map((c) => c.text));
}

// ---------- Reading order (XY-cut) ----------

interface Item extends Box { line?: RLine; block?: Table | Figure; region: number }

/** Gaps in the projection of boxes on an axis, as [start, end] pairs. */
function gaps(items: Box[], axis: 'x' | 'y'): [number, number][] {
  const iv = items.map((b) => (axis === 'x' ? [b.x0, b.x1] : [b.y0, b.y1])).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = []; let end = iv[0][1];
  for (const [a, b] of iv.slice(1)) { if (a > end) out.push([end, a]); end = Math.max(end, b); }
  return out;
}

function xycut(items: Item[], body: number, region: { n: number }, id: number, out: Item[]) {
  if (items.length <= 1) { items.forEach((it) => out.push({ ...it, region: id })); return; }
  const vg = gaps(items, 'x').filter(([a, b]) => b - a >= Math.max(0.8 * body, 6));
  const hg = gaps(items, 'y');
  const vmax = Math.max(0, ...vg.map(([a, b]) => b - a)), hmax = Math.max(0, ...hg.map(([a, b]) => b - a));
  const split = (cuts: [number, number][], axis: 'x' | 'y', newRegion: boolean) => {
    const at = cuts.map(([a, b]) => (a + b) / 2).sort((a, b) => a - b);
    const parts: Item[][] = at.map(() => []).concat([[]]);
    for (const it of items) { const c = axis === 'x' ? (it.x0 + it.x1) / 2 : (it.y0 + it.y1) / 2; let k = at.findIndex((v) => c < v); if (k < 0) k = at.length; parts[k].push(it); }
    for (const p of parts) if (p.length) xycut(p, body, region, newRegion ? ++region.n : id, out);
  };
  if (vmax > 0 && vmax >= hmax) split(vg.filter(([a, b]) => b - a >= 0.75 * vmax), 'x', true);
  else if (hmax > 0) split(hg.filter(([a, b]) => b - a >= 0.75 * hmax), 'y', false);
  else [...items].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0).forEach((it) => out.push({ ...it, region: id }));
}

// ---------- Paragraphs ----------

const BULLET = /^([•◦▪▫‣⁃●○■□►▶✓✔·*\u2013\u2014-])\s+/, ORDERED = /^(\(?(\d{1,3})[.)]|\(?([a-z])\)|\(([ivx]{1,5})\)|([ivx]{1,5})\))\s+/;

function listMarker(text: string): { marker: string; ordered: boolean; start: number } | null {
  const t = text.trimStart();
  let m = t.match(BULLET);
  if (m && t.length > m[0].length) return { marker: m[1], ordered: false, start: 1 };
  m = t.match(ORDERED);
  if (m && t.length > m[0].length) return { marker: m[1], ordered: true, start: m[2] ? +m[2] : m[3] ? m[3].charCodeAt(0) - 96 : 1 };
  return null;
}

/** Remove the first `n` non-space characters (and following spaces) from a line. */
function stripPrefix(l: RLine, marker: string): RLine {
  const n = marker.replace(/\s/g, '').length;
  return makeLine(l.chars.slice(n).map((c, k) => (k === 0 ? { ...c, sp: false } : c))) ;
}

const isBoldLine = (l: Line) => l.spans.every((s) => s.bold || !s.text.trim());

/** Join lines into one span list: spaces between lines, words re-joined across hyphenated breaks. */
export function joinSpans(ls: Line[]): Span[] {
  const out: Span[] = [];
  ls.forEach((l, i) => {
    const spans = l.spans.map((s) => ({ ...s }));
    if (!spans.length) return;
    const last = out[out.length - 1];
    if (i > 0 && last) {
      const next = spans[0].text;
      last.text = last.text.replace(/\s+$/, '');
      if (last.text.endsWith('\u00AD')) last.text = last.text.slice(0, -1);
      else if (/[A-Za-z]-$/.test(last.text) && /^[a-z]/.test(next)) last.text = last.text.slice(0, -1);
      else last.text += ' ';
    }
    for (const s of spans) { const p = out[out.length - 1]; if (p && sameStyle(p, s)) p.text += s.text; else out.push(s); }
  });
  out.forEach((s) => (s.text = s.text.replace(/\u00AD/g, '')));
  return out.filter((s) => s.text);
}
export const joinText = (ls: Line[]) => joinSpans(ls).map((s) => s.text).join('').trim();

function median(v: number[], dflt: number) { if (!v.length) return dflt; const s = [...v].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }

function paragraphs(items: Item[], levels: Map<number, number>, body: number): Block[] {
  const lvl = (l: Line) => levels.get(l.size) ?? 0;
  // Typical gap between consecutive lines of the same paragraph-like run, for paragraph-break detection.
  const lg: number[] = [];
  for (let k = 1; k < items.length; k++) {
    const a = items[k - 1].line, b = items[k].line;
    if (a && b && items[k].region === items[k - 1].region && Math.abs(a.size - b.size) < 0.6) { const g = b.y0 - a.y1; if (g > -2 && g < 1.5 * a.size) lg.push(g); }
  }
  const medGap = median(lg, 0.25 * body);
  const out: Block[] = [];
  let cur: (Paragraph & { textX: number; raw: RLine[] }) | null = null;
  const flush = () => { if (cur) { out.push(finish(cur)); cur = null; } };
  for (const it of items) {
    if (!it.line) { flush(); out.push(it.block!); continue; }
    const L = it.line, lm = listMarker(L.text), level = lvl(L);
    if (cur) {
      const c: Paragraph & { textX: number; raw: RLine[] } = cur, P = c.raw[c.raw.length - 1];
      const gap = L.y0 - P.y1, sz = Math.max(P.size, L.size);
      const rest = c.raw.length > 1 ? Math.min(...c.raw.slice(1).map((l) => l.x0)) : c.raw[0].x0;
      const maxX1 = Math.max(...c.raw.map((l) => l.x1));
      const join = it.region === c.region
        && gap > -0.5 * sz && gap <= medGap + Math.max(0.35 * sz, 2)
        && L.x0 < c.x1 && L.x1 > c.x0
        && Math.abs(L.size - P.size) <= Math.max(0.6, 0.1 * sz)
        && level === c.heading && !lm
        && (c.list ? L.x0 >= c.textX - 0.5 * sz : !(L.x0 > rest + sz && (c.raw.length > 1 || L.x0 > c.raw[0].x0 + sz)))
        && !(c.raw.length > 1 && P.x1 < maxX1 - 4 * sz && /[.!?:"”)]$/.test(P.text))
        && !(c.raw.length === 1 && isBoldLine(P) !== isBoldLine(L));
      if (join) { c.raw.push(L); c.x0 = Math.min(c.x0, L.x0); c.x1 = Math.max(c.x1, L.x1); c.y1 = Math.max(c.y1, L.y1); continue; }
    }
    flush();
    let first = L, list: ListInfo | undefined, textX = L.x0;
    if (lm && !level) {
      first = stripPrefix(L, lm.marker);
      textX = first.chars.length ? first.x0 : L.x0;
      list = { ...lm, level: 0 };
    }
    cur = { kind: 'para', lines: [], raw: [first], heading: level, list, align: 'left', size: L.size, region: it.region, textX, x0: L.x0, y0: L.y0, x1: L.x1, y1: L.y1 };
  }
  flush();
  // A paragraph that runs on into the next column: no closing punctuation, next one starts in lower case.
  for (let k = out.length - 1; k > 0; k--) {
    const a = out[k - 1], b = out[k];
    if (a.kind !== 'para' || b.kind !== 'para' || a.region === b.region || a.heading || b.heading || b.list || Math.abs(a.size - b.size) > 0.6) continue;
    if (/[.!?:;]["”’)]?$/.test(a.lines[a.lines.length - 1].text.trim()) || !/^[a-z]/.test(b.lines[0].text.trim())) continue;
    a.lines.push(...b.lines); out.splice(k, 1);
  }
  // Bold, short, stand-alone paragraphs become the lowest heading level.
  const boldLevel = Math.min(6, Math.max(0, ...levels.values()) + 1);
  for (const b of out) {
    if (b.kind !== 'para' || b.heading || b.list || b.lines.length > 2) continue;
    const t = joinText(b.lines);
    if (b.lines.every(isBoldLine) && t.length <= 100 && /\p{L}/u.test(t) && !/[.,;]$/.test(t) && b.size >= body * 0.95) b.heading = boldLevel;
  }
  // List nesting levels from indentation within each run of consecutive list items.
  for (let k = 0; k < out.length; k++) {
    const run: Paragraph[] = [];
    while (k < out.length && out[k].kind === 'para' && (out[k] as Paragraph).list) run.push(out[k++] as Paragraph);
    const base = Math.min(...run.map((p) => p.x0));
    for (const p of run) p.list!.level = Math.max(0, Math.min(8, Math.round((p.x0 - base) / (1.5 * p.size))));
  }
  return out;
}

function finish(c: Paragraph & { textX: number; raw: RLine[] }): Paragraph {
  const ls = c.raw;
  const sizes = new Map<number, number>();
  for (const l of ls) sizes.set(l.size, (sizes.get(l.size) ?? 0) + l.text.length);
  const size = [...sizes].sort((a, b) => b[1] - a[1])[0][0];
  let align: Paragraph['align'] = 'left';
  if (ls.length >= 3) {
    const body = ls.slice(0, -1), x1s = body.map((l) => l.x1), x0s = ls.slice(1).map((l) => l.x0), cs = ls.map((l) => (l.x0 + l.x1) / 2);
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    if (spread(x1s) <= 2 && spread(x0s) <= 2 && ls[ls.length - 1].x1 < Math.max(...x1s) - 2) align = 'justify';
    else if (spread(cs) <= 3 && spread(ls.map((l) => l.x0)) > 6) align = 'center';
    else if (spread(ls.map((l) => l.x1)) <= 2 && spread(ls.map((l) => l.x0)) > 6) align = 'right';
  }
  const lines: Line[] = ls.map(({ chars: _c, ...l }) => l);
  return { kind: 'para', lines, heading: c.heading, list: c.list, align, size, region: c.region, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 };
}

/** Single-line alignment relative to the text area of its column (or the page, for tiny regions). */
function alignSingles(blocks: Block[], page: Box) {
  const regions = new Map<number, Box & { n: number }>();
  for (const b of blocks) {
    if (b.kind !== 'para') continue;
    const r = regions.get(b.region);
    if (!r) regions.set(b.region, { x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, n: b.lines.length });
    else { r.x0 = Math.min(r.x0, b.x0); r.x1 = Math.max(r.x1, b.x1); r.n += b.lines.length; }
  }
  for (const b of blocks) {
    if (b.kind !== 'para' || b.lines.length > 1 || b.list) continue;
    const rg = regions.get(b.region)!, area = rg.n >= 3 ? rg : page;
    const mid = (area.x0 + area.x1) / 2, w = area.x1 - area.x0, c = (b.x0 + b.x1) / 2;
    if (Math.abs(c - mid) < 0.03 * w && b.x0 - area.x0 > 3 * b.size) b.align = 'center';
    else if (Math.abs(b.x1 - area.x1) < 3 && b.x0 - area.x0 > 0.4 * w) b.align = 'right';
  }
}

// ---------- Figures ----------

/** Crop a region out of a page rendering (rendered once per page, at the largest scale any figure needs). */
async function crop(render: () => Promise<ImageBitmap>, scale: number, b: Box, jpeg: boolean): Promise<Uint8Array> {
  const bmp = await render();
  const sx = Math.round(b.x0 * scale), sy = Math.round(b.y0 * scale);
  const w = Math.max(1, Math.min(bmp.width - sx, Math.round((b.x1 - b.x0) * scale))), h = Math.max(1, Math.min(bmp.height - sy, Math.round((b.y1 - b.y0) * scale)));
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d')!.drawImage(bmp, sx, sy, w, h, 0, 0, w, h);
  const blob = await c.convertToBlob(jpeg ? { type: 'image/jpeg', quality: 0.9 } : { type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

async function figures(engine: Engine, doc: PdfDocumentObject, page: PdfPageObject, g: PageGraphics | undefined, ls: RLine[]): Promise<Figure[]> {
  if (!g) return [];
  const W = page.size.width, H = page.size.height, out: Figure[] = [];
  // Images we can't reuse byte-for-byte are cropped from one page render, at up to 3× (capped at ~25 MP).
  const need = g.images.filter((im) => !im.data).map((im) => Math.max(1, Math.min(3, im.pxW ? im.pxW / Math.max(1, im.x1 - im.x0) : 2)));
  const scale = Math.min(Math.max(1, ...need), Math.sqrt(25e6 / (W * H)));
  let bmp: Promise<ImageBitmap> | null = null;
  const render = () => (bmp ??= engine.renderPage(doc, page, { scaleFactor: scale, dpr: 1, imageType: 'image/png' }).toPromise().then((b) => createImageBitmap(b)));
  for (const im of g.images) {
    const b = { x0: Math.max(0, im.x0), y0: Math.max(0, im.y0), x1: Math.min(W, im.x1), y1: Math.min(H, im.y1) };
    if (b.x1 - b.x0 < 8 || b.y1 - b.y0 < 8) continue;
    if (out.some((f) => Math.abs(f.x0 - b.x0) < 1 && Math.abs(f.y0 - b.y0) < 1 && Math.abs(f.x1 - b.x1) < 1 && Math.abs(f.y1 - b.y1) < 1)) continue;
    const over = ls.filter((l) => inside(b, ...center(l))).length;
    const background = over >= 2 || ((b.x1 - b.x0) * (b.y1 - b.y0) > 0.7 * W * H && ls.length > 0);
    let data = im.data, mime = im.mime;
    if (!data || !mime) {
      const big = (b.x1 - b.x0) * (b.y1 - b.y0) * scale * scale > 300_000;
      try { data = await crop(render, scale, b, big); mime = big ? 'image/jpeg' : 'image/png'; } catch { continue; }
    }
    const px = imageSize(data) ?? { w: im.pxW, h: im.pxH };
    out.push({ kind: 'image', ...b, data, mime, pxW: px.w, pxH: px.h, background });
  }
  if (bmp) (await (bmp as Promise<ImageBitmap>).catch(() => null))?.close();
  return out;
}

// ---------- Driver ----------

interface Raw { page: PdfPageObject; lines: RLine[] }

/** Extract the structured layout of a document (or some of its pages). */
export async function extractLayout(engine: Engine, doc: PdfDocumentObject, opts: LayoutOptions = {}): Promise<DocLayout> {
  const idx = (opts.pages ?? doc.pages.map((_, i) => i)).filter((i) => doc.pages[i]);
  const total = idx.length * 2;
  let done = 0; const tick = () => opts.onProgress?.(++done, total);
  let graphics = new Map<number, PageGraphics>();
  try {
    const bytes = opts.bytes ?? await engine.saveAsCopy(doc).toPromise();
    graphics = await pageGraphics(bytes, idx);
  } catch { /* no images / rules: text-only layout */ }
  // Pass 1: lines of every page, for document-wide font statistics.
  const raws: Raw[] = [];
  for (const i of idx) {
    const page = doc.pages[i];
    const [runs, glyphs] = await Promise.all([
      engine.getPageTextRuns(doc, page).toPromise().catch(() => ({ runs: [] as PdfTextRun[] })),
      engine.getPageGlyphs(doc, page).toPromise().catch(() => [] as PdfGlyphObject[]),
    ]);
    const g = graphics.get(i);
    raws.push({ page, lines: bullets(lines(chars(runs.runs, glyphs as (PdfGlyphObject | null)[], g?.textScale ?? 1)), g?.dots ?? []) });
    tick();
  }
  const sizeCount = new Map<number, number>();
  for (const r of raws) for (const l of r.lines) sizeCount.set(l.size, (sizeCount.get(l.size) ?? 0) + l.text.length);
  const body = [...sizeCount].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;
  const headingSizes = [...sizeCount.keys()].filter((s) => s >= body * 1.12).sort((a, b) => b - a);
  const levels = new Map(headingSizes.map((s, k) => [s, Math.min(6, k + 1)]));
  // Pass 2: tables, figures, reading order, paragraphs.
  const pages: PageLayout[] = [];
  for (const r of raws) {
    const W = r.page.size.width, H = r.page.size.height, g = graphics.get(r.page.index);
    const ruled = ruledTables(r.lines, g?.rules ?? [], W, H);
    const aligned = alignedTables(ruled.rest);
    const figs = opts.images === false ? [] : await figures(engine, doc, r.page, g, r.lines);
    const items: Item[] = [
      ...aligned.rest.map((l) => ({ x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1, line: l, region: 0 })),
      ...[...ruled.tables, ...aligned.tables, ...figs.filter((f) => !f.background)].map((b) => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, block: b, region: 0 })),
    ];
    const ordered: Item[] = [];
    if (items.length) xycut(items, body, { n: 0 }, 0, ordered);
    const blocks = [...figs.filter((f) => f.background), ...paragraphs(ordered, levels, body)];
    if (r.lines.length) alignSingles(blocks, { x0: Math.min(...r.lines.map((l) => l.x0)), x1: Math.max(...r.lines.map((l) => l.x1)), y0: 0, y1: H });
    pages.push({ index: r.page.index, width: W, height: H, blocks, lines: r.lines });
    tick();
  }
  return { pages, bodySize: body };
}
