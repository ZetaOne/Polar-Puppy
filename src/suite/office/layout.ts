// Laid-out DOM → PDF. Walks the browser's layout of the offscreen iframe and re-draws it with pdf-lib:
// text as real (selectable, searchable) text in embedded subset fonts, backgrounds/borders/shapes as
// vectors, images as images. Pagination is "virtual": content laid out in one tall column is cut into
// page slices at y positions that don't split a line of text or an image.
//
// Units: CSS px in the iframe; each flow says how many PDF points one px is (`scale`, 0.75 at 96 dpi).
import type { PDFDocument, PDFFont, PDFImage, PDFPage } from 'pdf-lib';
import { FALLBACKS, classifyFont, faceBytes, faceInfo, faceKey, type FaceKey, type Family } from './fonts';
import type { Frame } from './frame';

export type RGB = [number, number, number];
export interface Box { x: number; y: number; w: number; h: number }
interface Word { s: string; x: number; w: number }
interface Deco { kind: 'u' | 's' | 'o'; c: RGB }
type Atom =
  | { t: 'rect'; b: Box; fill: RGB; a: number; r: number; clip?: Box }
  | { t: 'line'; x1: number; y1: number; x2: number; y2: number; w: number; c: RGB; a: number; dash?: number[]; clip?: Box; b: Box }
  | { t: 'text'; b: Box; words: Word[]; gaps: string[]; fam: Family; bold: boolean; italic: boolean; size: number; c: RGB; a: number; align: string; deco: Deco[]; clip?: Box }
  | { t: 'img'; b: Box; key: string; el: Element; a: number; clip?: Box }
  | { t: 'path'; b: Box; d: string; fill?: RGB; stroke?: RGB; sw: number; a: number; dash?: number[]; clip?: Box }
  | { t: 'link'; b: Box; url: string };

/** One run of pages. A docx section, an xlsx sheet (chunk), an HTML document, a pptx slide. */
export interface FlowSpec {
  root: Element;
  skip?: Element[];                  // subtrees not part of the body (headers/footers drawn as stamps)
  pageW: number; pageH: number;      // page size, px
  originX: number;                   // iframe x (px) that maps to the page's left edge
  bodyTop: number;                   // iframe y (px) where body content starts
  dstTop: number; dstBottom: number; // body area on the page, px from the top
  scale: number;                     // PDF points per px
  paginate: boolean;                 // false: exactly one page, clipped (slides)
  stamps?: { root: Element; srcTop: number; dstTop: number }[];   // repeated on every page (headers/footers)
  bg?: RGB;                          // page background
}

/** Text placeholders for fields resolved per page. */
export const FIELD_PAGE = '\u2063#P\u2063', FIELD_PAGES = '\u2063#N\u2063';

// ---------- Colours ----------

let colorCtx: CanvasRenderingContext2D | null = null;
/** Parse a computed CSS colour to [r,g,b] 0..1 and alpha. */
export function parseColor(s: string): { c: RGB; a: number } {
  let m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (!m && s && s !== 'transparent') {
    colorCtx ??= document.createElement('canvas').getContext('2d');
    if (colorCtx) {
      colorCtx.fillStyle = '#000'; colorCtx.fillStyle = s;
      const v = String(colorCtx.fillStyle);
      if (v.startsWith('#')) return { c: [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255) as RGB, a: 1 };
      m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(v);
    }
  }
  if (!m) return { c: [0, 0, 0], a: 0 };
  const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4];
  return { c: [+m[1] / 255, +m[2] / 255, +m[3] / 255], a };
}

// ---------- Walk ----------

interface Group { bg: Atom[]; bd: Atom[]; fg: Atom[]; kids: Group[] }   // CSS-like order: backgrounds, borders, content, positioned
interface Ctx { clip?: Box; deco: Deco[]; g: Group; a: number }

const inter = (a: Box | undefined, b: Box): Box => {
  if (!a) return b;
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
};
const box = (r: DOMRect | DOMRectReadOnly): Box => ({ x: r.left, y: r.top, w: r.width, h: r.height });

function roundRect(w: number, h: number, r: number): string {
  r = Math.min(r, w / 2, h / 2);
  const k = r * 0.4477;   // r·(1 − 0.5523): bezier control offset for quarter circles
  return `M${r} 0L${w - r} 0C${w - k} 0 ${w} ${k} ${w} ${r}L${w} ${h - r}C${w} ${h - k} ${w - k} ${h} ${w - r} ${h}L${r} ${h}C${k} ${h} 0 ${h - k} 0 ${h - r}L0 ${r}C0 ${k} ${k} 0 ${r} 0Z`;
}

class Walker {
  breaks: number[] = [];
  imgN = 0;
  lines = new Set<string>();
  constructor(public f: Frame, public skip: Set<Element>, public root: Element) {}

  collect(): Atom[] {
    const g: Group = { bg: [], bd: [], fg: [], kids: [] };
    this.el(this.root, { deco: [], g, a: 1 });
    const out: Atom[] = [];
    const flat = (x: Group) => { out.push(...x.bg, ...x.bd, ...x.fg); x.kids.forEach(flat); };
    flat(g);
    return out;
  }

  el(el: Element, ctx: Ctx): void {
    const { win } = this.f;
    if (this.skip.has(el)) return;
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none') return;
    const a = ctx.a * (parseFloat(cs.opacity) || 0);
    if (a < 0.02) return;
    let g = ctx.g;
    if (cs.position !== 'static' && el !== this.root) { g = { bg: [], bd: [], fg: [], kids: [] }; ctx.g.kids.push(g); }
    const bb = el.getBoundingClientRect();
    const legacy = cs as unknown as { pageBreakBefore: string; pageBreakAfter: string };
    if (cs.breakBefore === 'page' || legacy.pageBreakBefore === 'always') this.breaks.push(bb.top);
    if (cs.breakAfter === 'page' || legacy.pageBreakAfter === 'always') this.breaks.push(bb.bottom);
    const visible = cs.visibility === 'visible';
    const tag = el.tagName.toLowerCase();
    const isHtml = el.namespaceURI === 'http://www.w3.org/1999/xhtml';
    const inline = cs.display === 'inline';
    const clip = ctx.clip;

    if (tag === 'svg' && el.namespaceURI === 'http://www.w3.org/2000/svg') {
      if (visible && bb.width > 0 && bb.height > 0) g.fg.push({ t: 'img', b: box(bb), key: `svg:${this.imgN++}`, el, a, clip });
      return;
    }
    if (!isHtml) return;

    if (visible && tag !== 'body' && tag !== 'html') {
      // Vector shape (pptx): path in local px.
      const d = el.getAttribute('data-pp-d');
      if (d) {
        const fill = el.getAttribute('data-pp-fill'), stroke = el.getAttribute('data-pp-stroke');
        const dash = el.getAttribute('data-pp-dash');
        g.bg.push({
          t: 'path', b: box(bb), d, fill: fill ? parseColor(fill).c : undefined, stroke: stroke ? parseColor(stroke).c : undefined,
          sw: +(el.getAttribute('data-pp-sw') ?? 1), a: a * +(el.getAttribute('data-pp-alpha') ?? 1), dash: dash ? dash.split(',').map(Number) : undefined, clip,
        });
      }
      this.decorate(el, cs, bb, inline ? g.fg : g.bg, inline ? g.fg : g.bd, a, clip);
      if (tag === 'img') {
        const im = el as HTMLImageElement;
        if (im.complete && (im.naturalWidth > 0 || /\.svg|svg\+xml/.test(im.currentSrc))) {
          const bl = parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft), bt = parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
          let b: Box = { x: bb.left + bl, y: bb.top + bt, w: bb.width - bl - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight), h: bb.height - bt - parseFloat(cs.borderBottomWidth) - parseFloat(cs.paddingBottom) };
          let c = clip;
          const fit = cs.objectFit, nw = im.naturalWidth, nh = im.naturalHeight;
          if ((fit === 'contain' || fit === 'cover' || fit === 'scale-down') && nw && nh && b.w > 0 && b.h > 0) {
            const s = fit === 'cover' ? Math.max(b.w / nw, b.h / nh) : Math.min(b.w / nw, b.h / nh, fit === 'scale-down' ? 1 : Infinity);
            const w = nw * s, h = nh * s;
            if (fit === 'cover') c = inter(clip, b);
            b = { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w, h };
          }
          if (b.w > 0.5 && b.h > 0.5) g.fg.push({ t: 'img', b, key: im.currentSrc || im.src, el, a, clip: c });
        }
      } else if (tag === 'canvas' && bb.width > 0) g.fg.push({ t: 'img', b: box(bb), key: `cv:${this.imgN++}`, el, a, clip });
      if (tag === 'a') {
        const href = (el as HTMLAnchorElement).href;
        if (/^(https?|mailto|tel):/i.test(href)) for (const r of Array.from(el.getClientRects())) g.fg.push({ t: 'link', b: box(r), url: href });
      }
    }
    if (/^(img|canvas|video|audio|iframe|object|embed|input|select|textarea|button|script|style|template|head|noscript)$/.test(tag)) return;

    const next: Ctx = { clip, deco: ctx.deco, g, a };
    if (cs.textDecorationLine && cs.textDecorationLine !== 'none') {
      const c = parseColor(cs.textDecorationColor).c;
      next.deco = [...ctx.deco];
      for (const [k, kind] of [['underline', 'u'], ['line-through', 's'], ['overline', 'o']] as const) if (cs.textDecorationLine.includes(k)) next.deco.push({ kind, c });
    }
    if ((cs.overflowX !== 'visible' || cs.overflowY !== 'visible') && tag !== 'body' && tag !== 'html') {
      const bl = parseFloat(cs.borderLeftWidth), bt = parseFloat(cs.borderTopWidth);
      next.clip = inter(clip, { x: bb.left + bl, y: bb.top + bt, w: el.clientWidth || bb.width - bl, h: el.clientHeight || bb.height - bt });
    }
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1) this.el(n as Element, next);
      else if (n.nodeType === 3 && visible) this.text(n as Text, cs, next);
    }
  }

  /** Background and borders of an element. */
  decorate(el: Element, cs: CSSStyleDeclaration, bb: DOMRect, into: Atom[], bd: Atom[], a: number, clip?: Box): void {
    const bg = parseColor(cs.backgroundColor);
    const rects = cs.display === 'inline' ? Array.from(el.getClientRects()).map(box) : [box(bb)];
    const radius = parseFloat(cs.borderTopLeftRadius) || 0;
    if (!(bg.a > 0.01) && cs.borderTopWidth === '0px' && cs.borderRightWidth === '0px' && cs.borderBottomWidth === '0px' && cs.borderLeftWidth === '0px') return;
    const CS = cs as unknown as Record<string, string>;
    const sides = (['Top', 'Right', 'Bottom', 'Left'] as const).map((s) => {
      const style = CS[`border${s}Style`];
      return { w: style === 'none' || style === 'hidden' ? 0 : parseFloat(CS[`border${s}Width`]) || 0, style, col: parseColor(CS[`border${s}Color`]) };
    });
    const uniform = sides.every((s) => s.w === sides[0].w && s.style === sides[0].style && s.col.c.join() === sides[0].col.c.join());
    for (const r of rects) {
      if (r.w <= 0 || r.h <= 0) continue;
      if (bg.a > 0.01) {
        if (radius > 0.5 && (!sides[0].w || uniform)) into.push({ t: 'path', b: r, d: roundRect(r.w, r.h, radius), fill: bg.c, sw: 0, a: a * bg.a, clip });
        else into.push({ t: 'rect', b: r, fill: bg.c, a: a * bg.a, r: 0, clip });
      }
    }
    if (!sides.some((s) => s.w > 0 && s.col.a > 0)) return;
    const r = box(bb);
    const collapse = cs.borderCollapse === 'collapse' && /^(td|th)$/i.test(el.tagName);
    if (uniform && radius > 0.5 && sides[0].w > 0) {
      const w = sides[0].w;
      const st = sides[0].style, dash = st === 'dashed' ? [w * 3, w * 2] : st === 'dotted' ? [w, w] : undefined;
      bd.push({ t: 'path', b: { x: r.x + w / 2, y: r.y + w / 2, w: r.w - w, h: r.h - w }, d: roundRect(r.w - w, r.h - w, Math.max(0, radius - w / 2)), stroke: sides[0].col.c, sw: w, a: a * sides[0].col.a, dash, clip });
      return;
    }
    const [T, R, B, L] = sides;
    const dash = (s: typeof T) => (s.style === 'dashed' ? [s.w * 3, s.w * 2] : s.style === 'dotted' ? [s.w, s.w] : undefined);
    const line = (s: typeof T, x1: number, y1: number, x2: number, y2: number) => {
      if (s.w <= 0 || s.col.a <= 0) return;
      if (s.style === 'double' && s.w >= 3) {
        const o = s.w / 3, vert = x1 === x2;
        for (const d of [-o, o]) bd.push({ t: 'line', x1: x1 + (vert ? d : 0), y1: y1 + (vert ? 0 : d), x2: x2 + (vert ? d : 0), y2: y2 + (vert ? 0 : d), w: o, c: s.col.c, a: a * s.col.a, clip, b: { x: Math.min(x1, x2) - s.w, y: Math.min(y1, y2) - s.w, w: Math.abs(x2 - x1) + 2 * s.w, h: Math.abs(y2 - y1) + 2 * s.w } });
        return;
      }
      const key = `${x1.toFixed(1)},${y1.toFixed(1)},${x2.toFixed(1)},${y2.toFixed(1)},${s.w},${s.col.c.join()}`;
      if (this.lines.has(key)) return;   // collapsed table borders are drawn by both neighbouring cells
      this.lines.add(key);
      bd.push({ t: 'line', x1, y1, x2, y2, w: s.w, c: s.col.c, a: a * s.col.a, dash: dash(s), clip, b: { x: Math.min(x1, x2) - s.w / 2, y: Math.min(y1, y2) - s.w / 2, w: Math.abs(x2 - x1) + s.w, h: Math.abs(y2 - y1) + s.w } });
    };
    // Lines run along the centre of each border (collapsed table borders are centred on the cell edge).
    const it = (s: typeof T) => (collapse ? 0 : s.w / 2);
    line(T, r.x, r.y + it(T), r.x + r.w, r.y + it(T));
    line(B, r.x, r.y + r.h - it(B), r.x + r.w, r.y + r.h - it(B));
    line(L, r.x + it(L), r.y, r.x + it(L), r.y + r.h);
    line(R, r.x + r.w - it(R), r.y, r.x + r.w - it(R), r.y + r.h);
  }

  /** Text node → one atom per line fragment, with per-word positions. */
  text(node: Text, cs: CSSStyleDeclaration, ctx: Ctx): void {
    const data = node.data;
    if (!/\S/.test(data.replace(/\u00a0/g, 'x'))) return;
    const col = parseColor(cs.color);
    if (col.a < 0.02) return;
    const pre = /^(pre|pre-wrap|break-spaces)$/.test(cs.whiteSpace);
    const tt = cs.textTransform;
    const xf = (s: string) => (tt === 'uppercase' ? s.toUpperCase() : tt === 'lowercase' ? s.toLowerCase() : tt === 'capitalize' ? s.replace(/(^|\s)(\p{L})/gu, (_, a, b) => a + b.toUpperCase()) : s);
    const range = this.f.doc.createRange();
    type Piece = { s: string; r: DOMRect; i0: number; i1: number };
    const pieces: Piece[] = [];
    const re = /[^\s]+/g;   // NBSP is \s in JS regexes but renders as a glyph-less space: treat as a gap
    for (let m = re.exec(data); m; m = re.exec(data)) {
      const i0 = m.index, i1 = i0 + m[0].length;
      range.setStart(node, i0); range.setEnd(node, i1);
      const rs = Array.from(range.getClientRects()).filter((r) => r.width > 0.01 && r.height > 0);
      if (rs.length === 1) pieces.push({ s: m[0], r: rs[0], i0, i1 });
      else if (rs.length > 1) {
        // The word wraps (break-word, hyphenation): measure character by character.
        let j = i0;
        for (const ch of m[0]) {
          range.setStart(node, j); range.setEnd(node, j + ch.length);
          const r = Array.from(range.getClientRects()).find((q) => q.width > 0.01);
          const last = pieces[pieces.length - 1];
          if (r) {
            if (last && last.i1 === j && Math.abs(last.r.top - r.top) < r.height / 2) last.r = new DOMRect(last.r.left, Math.min(last.r.top, r.top), r.right - last.r.left, Math.max(last.r.height, r.height)), last.s += ch, last.i1 = j + ch.length;
            else pieces.push({ s: ch, r, i0: j, i1: j + ch.length });
          }
          j += ch.length;
        }
      }
    }
    if (!pieces.length) return;
    const fam = classifyFont(cs.fontFamily);
    const bold = (parseInt(cs.fontWeight) || 400) >= 600, italic = cs.fontStyle !== 'normal';
    const size = parseFloat(cs.fontSize);
    const align = cs.textAlign;
    let line: Piece[] = [];
    const flush = () => {
      if (!line.length) return;
      const x0 = line[0].r.left, x1 = line[line.length - 1].r.right;
      const y0 = Math.min(...line.map((p) => p.r.top)), y1 = Math.max(...line.map((p) => p.r.bottom));
      const gaps = line.slice(1).map((p, k) => {
        const g = data.slice(line[k].i1, p.i0);
        return pre ? g.replace(/\t/g, '    ').replace(/[\r\n]/g, '').replace(/\s/g, ' ') : ' ';
      });
      ctx.g.fg.push({
        t: 'text', b: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, words: line.map((p) => ({ s: xf(p.s), x: p.r.left, w: p.r.width })), gaps,
        fam, bold, italic, size, c: col.c, a: ctx.a * col.a, align, deco: ctx.deco, clip: ctx.clip,
      });
      line = [];
    };
    for (const p of pieces) {
      const last = line[line.length - 1];
      if (last && (Math.abs(p.r.top - last.r.top) > p.r.height * 0.5 || p.r.left < last.r.right - 1)) flush();
      line.push(p);
    }
    flush();
  }
}

// ---------- Pagination ----------

/** pdf-lib adds an ExtGState for any opacity given, even 1 — only pass real transparency. */
const op = (a: number) => (a < 0.999 ? a : undefined);
const top = (a: Atom) => a.b.y, bot = (a: Atom) => a.b.y + a.b.h;

function paginate(atoms: Atom[], breaks: number[], spec: FlowSpec): [number, number][] {
  const H = spec.dstBottom - spec.dstTop;
  const body = atoms.filter((a) => a.t !== 'link');
  const end = Math.max(spec.bodyTop + 1, ...body.map(bot));
  if (!spec.paginate) return [[spec.bodyTop, spec.bodyTop + H]];
  const solid = body.filter((a) => a.t === 'text' || (a.t === 'img' && a.b.h < H * 0.9)).map((a) => [top(a), bot(a)] as const);
  const brk = [...new Set(breaks.map((b) => Math.round(b * 10) / 10))].sort((a, b) => a - b);
  const cuts: [number, number][] = [];
  let s = spec.bodyTop;
  for (let guard = 0; s < end - 0.5 && guard < 5000; guard++) {
    const lim = s + H;
    const fb = brk.find((b) => b > s + 1 && b <= lim);
    let y: number;
    if (fb !== undefined && fb < end) y = fb;
    else if (end <= lim) y = end;
    else {
      // Move the cut up until no line of text / image straddles it.
      y = lim;
      for (let k = 0; k < 200; k++) {
        let m = Infinity;
        for (const [t, b] of solid) if (t < y - 0.5 && b > y + 0.5 && t < m) m = t;
        if (m === Infinity) break;
        y = m;
      }
      if (y <= s + H * 0.2) y = lim;
    }
    cuts.push([s, y]);
    s = y;
  }
  // Drop slices with nothing in them (e.g. a trailing page break), keeping at least one page.
  const kept = cuts.filter(([a, b]) => body.some((x) => (x.t === 'text' || x.t === 'img' ? (top(x) + bot(x)) / 2 >= a && (top(x) + bot(x)) / 2 < b : top(x) < b && bot(x) > a && x.b.h < H)));
  return kept.length ? kept : [cuts[0] ?? [spec.bodyTop, spec.bodyTop + H]];
}

// ---------- PDF output ----------

interface Layer { atoms: Atom[]; dx: number; dy: number; clipY?: [number, number] }
interface PageJob { spec: FlowSpec; layers: Layer[] }

export interface RenderOptions { title?: string; onProgress?: (msg: string) => void }

/** Lay out every flow, paginate and draw. The frame must already be prepared (fonts mapped & loaded). */
export async function flowsToPdf(f: Frame, flows: FlowSpec[], o: RenderOptions = {}): Promise<Uint8Array> {
  const lib = await import('pdf-lib');
  const fontkit = (await import('@pdf-lib/fontkit')).default;
  const { PDFDocument, rgb, PDFString, pushGraphicsState, popGraphicsState, rectangle, clip, endPath, beginText, endText,
    setFontAndSize, setTextMatrix, showText, setFillingRgbColor, setCharacterSqueeze } = lib;
  o.onProgress?.('Measuring layout…');

  // 1. Walk + paginate every flow.
  const jobs: PageJob[] = [];
  for (const spec of flows) {
    const w = new Walker(f, new Set(spec.skip ?? []), spec.root);
    const atoms = w.collect();
    const stamps = (spec.stamps ?? []).map((s) => ({ atoms: new Walker(f, new Set(), s.root).collect(), dx: -spec.originX, dy: s.dstTop - s.srcTop }));
    for (const [c0, c1] of paginate(atoms, w.breaks, spec)) {
      const inSlice = (a: Atom) => {
        const m = (top(a) + bot(a)) / 2;
        if (a.t === 'text' || a.t === 'link' || (a.t === 'img' && a.b.h < (spec.dstBottom - spec.dstTop) * 0.9)) return m >= c0 && m < c1;
        return top(a) < c1 && bot(a) > c0;
      };
      jobs.push({ spec, layers: [{ atoms: atoms.filter(inSlice), dx: -spec.originX, dy: spec.dstTop - c0, clipY: [spec.dstTop, spec.dstTop + (c1 - c0)] }, ...stamps] });
    }
  }

  // 2. Fonts: which faces, which fallbacks for which characters.
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const embedded = new Map<FaceKey, Promise<PDFFont | null>>();
  const font = (k: FaceKey) => {
    let p = embedded.get(k);
    if (!p) { p = faceBytes(k).then((b) => (b ? pdf.embedFont(b, { subset: true, features: { liga: false, clig: false, calt: false, dlig: false, kern: false } }) : null)).catch(() => null); embedded.set(k, p); }
    return p;
  };
  const texts = jobs.flatMap((j) => j.layers.flatMap((l) => l.atoms)).filter((a): a is Extract<Atom, { t: 'text' }> => a.t === 'text');
  const prim = new Set(texts.map((a) => faceKey(a.fam, a.bold, a.italic)));
  const info = new Map<FaceKey, Awaited<ReturnType<typeof faceInfo>>>();
  for (const k of [...prim, ...FALLBACKS]) info.set(k, null);
  await Promise.all([...prim].map(async (k) => info.set(k, await faceInfo(k))));
  let needFallback = false;
  for (const a of texts) for (const wd of a.words) for (const ch of wd.s) { const i = info.get(faceKey(a.fam, a.bold, a.italic)); if (i && !i.hasGlyphForCodePoint(ch.codePointAt(0)!)) needFallback = true; }
  if (needFallback) await Promise.all(FALLBACKS.map(async (k) => info.set(k, await faceInfo(k))));
  const pick = (k: FaceKey, cp: number): FaceKey => {
    if (cp <= 32) return k;
    if (info.get(k)?.hasGlyphForCodePoint(cp)) return k;
    for (const fb of FALLBACKS) if (info.get(fb)?.hasGlyphForCodePoint(cp)) return fb;
    return k;
  };
  const segments = (k: FaceKey, s: string) => {
    const out: { k: FaceKey; s: string }[] = [];
    for (const ch of s) {
      const fk = pick(k, ch.codePointAt(0)!);
      const last = out[out.length - 1];
      if (last && last.k === fk) last.s += ch; else out.push({ k: fk, s: ch });
    }
    return out;
  };

  // Shaping a string (fontkit layout) is the slow part of writing: do it once per font+string.
  type Seg = { f: PDFFont; s: string; w: number; hex: ReturnType<PDFFont['encodeText']> };
  const shaped = new Map<PDFFont, Map<string, { w1: number; hex: Seg['hex'] }>>();
  const measure = (f: PDFFont, s: string, size: number): Seg => {
    let m = shaped.get(f);
    if (!m) shaped.set(f, (m = new Map()));
    let e = m.get(s);
    if (!e) { e = { w1: f.widthOfTextAtSize(s, 1000) / 1000, hex: f.encodeText(s) }; m.set(s, e); }
    return { f, s, w: e.w1 * size, hex: e.hex };
  };

  // 3. Images.
  o.onProgress?.('Embedding images…');
  const images = new Map<string, Promise<PDFImage | null>>();
  const image = (a: Extract<Atom, { t: 'img' }>) => {
    let p = images.get(a.key);
    if (!p) { p = embedImage(pdf, a.el, a.b).catch(() => null); images.set(a.key, p); }
    return p;
  };

  // 4. Draw.
  const total = jobs.length;
  for (let pi = 0; pi < jobs.length; pi++) {
    const { spec, layers } = jobs[pi];
    if (pi % 5 === 0) o.onProgress?.(`Writing page ${pi + 1} of ${total}…`);
    const S = spec.scale;
    const Wpt = spec.pageW * S, Hpt = spec.pageH * S;
    const page: PDFPage = pdf.addPage([Wpt, Hpt]);
    const fontKeys = new Map<PDFFont, import('pdf-lib').PDFName>();
    const fkey = (pf: PDFFont) => { let n = fontKeys.get(pf); if (!n) { n = page.node.newFontDictionary(pf.name, pf.ref); fontKeys.set(pf, n); } return n; };
    if (spec.bg) page.drawRectangle({ x: 0, y: 0, width: Wpt, height: Hpt, color: rgb(...spec.bg) });
    for (const L of layers) {
      const X = (x: number) => (x + L.dx) * S, Y = (y: number) => Hpt - (y + L.dy) * S;   // Y: top-down px → PDF y
      const withClip = async (c: Box | undefined, sliceClip: boolean, draw: () => void | Promise<void>) => {
        let b: Box | undefined = c ? { x: c.x + L.dx, y: c.y + L.dy, w: c.w, h: c.h } : undefined;
        if (sliceClip && L.clipY) b = inter(b, { x: -1e5, y: L.clipY[0], w: 2e5, h: L.clipY[1] - L.clipY[0] });
        if (!spec.paginate) b = inter(b, { x: 0, y: 0, w: spec.pageW, h: spec.pageH });
        if (b) page.pushOperators(pushGraphicsState(), rectangle(b.x * S, Hpt - (b.y + b.h) * S, b.w * S, b.h * S), clip(), endPath());
        await draw();
        if (b) page.pushOperators(popGraphicsState());
      };
      for (const a of L.atoms) {
        const straddles = !!L.clipY && (top(a) + L.dy < L.clipY[0] - 0.5 || bot(a) + L.dy > L.clipY[1] + 0.5);
        switch (a.t) {
          case 'rect':
            await withClip(a.clip, straddles, () => page.drawRectangle({ x: X(a.b.x), y: Y(a.b.y + a.b.h), width: a.b.w * S, height: a.b.h * S, color: rgb(...a.fill), opacity: op(a.a) }));
            break;
          case 'line':
            await withClip(a.clip, straddles, () => page.drawLine({ start: { x: X(a.x1), y: Y(a.y1) }, end: { x: X(a.x2), y: Y(a.y2) }, thickness: a.w * S, color: rgb(...a.c), opacity: op(a.a), dashArray: a.dash?.map((d) => d * S) }));
            break;
          case 'path':
            await withClip(a.clip, straddles, () => page.drawSvgPath(a.d, {
              x: X(a.b.x), y: Y(a.b.y), scale: S, color: a.fill ? rgb(...a.fill) : undefined, opacity: op(a.a),
              borderColor: a.stroke ? rgb(...a.stroke) : undefined, borderWidth: a.stroke ? a.sw : undefined, borderOpacity: op(a.a), borderDashArray: a.dash,
            }));
            break;
          case 'img': {
            const im = await image(a);
            if (im) await withClip(a.clip, straddles, () => page.drawImage(im, { x: X(a.b.x), y: Y(a.b.y + a.b.h), width: a.b.w * S, height: a.b.h * S, opacity: op(a.a) }));
            break;
          }
          case 'link': {
            const ref = pdf.context.register(pdf.context.obj({
              Type: 'Annot', Subtype: 'Link', Rect: [X(a.b.x), Y(a.b.y + a.b.h), X(a.b.x + a.b.w), Y(a.b.y)], Border: [0, 0, 0],
              A: { Type: 'Action', S: 'URI', URI: PDFString.of(a.url) },
            }));
            page.node.addAnnot(ref);
            break;
          }
          case 'text': {
            const k = faceKey(a.fam, a.bold, a.italic);
            const fi = info.get(k);
            const ascR = fi ? fi.ascent / (fi.ascent - fi.descent) : 0.8;
            const base = a.b.y + a.b.h * ascR;
            const fieldy = a.words.some((w) => w.s.includes('\u2063'));
            // Resolve each piece's fonts, natural width, and draw it fitted into its measured box.
            const prep = async (s: string) => {
              const segs: Seg[] = [];
              for (const sg of segments(k, s)) {
                const pf = (await font(sg.k)) ?? (await font(k));
                if (!pf) continue;
                segs.push(measure(pf, sg.s, a.size));
              }
              return { segs, nat: segs.reduce((n, x) => n + x.w, 0) };
            };
            const draw = (r: { segs: Seg[]; nat: number }, x: number, target: number | null) => {
              if (!r.segs.length || r.nat <= 0) return;
              let tz = target ? (100 * target) / r.nat : 100;
              if (!(tz > 30 && tz < 300)) tz = 100;
              let cx = x;
              page.pushOperators(beginText(), setFillingRgbColor(...a.c), setCharacterSqueeze(Math.round(tz * 100) / 100));
              for (const sg of r.segs) {
                page.pushOperators(setFontAndSize(fkey(sg.f), a.size * S), setTextMatrix(1, 0, 0, 1, X(cx), Y(base)), showText(sg.hex));
                cx += (sg.w * tz) / 100;
              }
              page.pushOperators(endText());
            };
            await withClip(a.clip, false, async () => {
              if (a.a < 0.999) page.pushOperators(pushGraphicsState(), lib.setGraphicsState(gsAlpha(pdf, page, a.a, lib)));
              if (fieldy) {
                const s = a.words.map((w, i) => w.s + (a.gaps[i] ?? '')).join('').replace(/\u2063#P\u2063/g, String(pi + 1)).replace(/\u2063#N\u2063/g, String(total));
                const r = await prep(s);
                const w = r.nat;
                const x = /center/.test(a.align) ? a.b.x + (a.b.w - w) / 2 : /right|end/.test(a.align) ? a.b.x + a.b.w - w : a.b.x;
                draw(r, x, null);
              } else {
                const whole = await prep(a.words.map((w, i) => w.s + (a.gaps[i] ?? '')).join(''));
                const ratio = whole.nat > 0 ? a.b.w / whole.nat : 1;
                if (a.words.length === 1 || Math.abs(ratio - 1) < 0.025) draw(whole, a.b.x, a.b.w);
                else for (const w of a.words) draw(await prep(w.s), w.x, w.w);
              }
              if (a.a < 0.999) page.pushOperators(popGraphicsState());
            });
            // Decorations span the measured line.
            for (const d of a.deco) {
              const th = Math.max(0.6, a.size * 0.06);
              const yy = d.kind === 'u' ? base + a.size * 0.12 : d.kind === 's' ? base - a.size * 0.28 : a.b.y + th;
              page.drawRectangle({ x: X(a.b.x), y: Y(yy + th / 2), width: a.b.w * S, height: th * S, color: rgb(...d.c), opacity: op(a.a) });
            }
            break;
          }
        }
      }
    }
  }
  if (o.title) pdf.setTitle(o.title);
  pdf.setProducer('Polar Puppy (pdf-lib)');
  pdf.setCreator('Polar Puppy');
  o.onProgress?.('Saving PDF…');
  return pdf.save({ useObjectStreams: true });
}

/** ExtGState with a fill/stroke alpha (cached per page per value). */
const gsCache = new WeakMap<PDFPage, Map<number, import('pdf-lib').PDFName>>();
function gsAlpha(pdf: PDFDocument, page: PDFPage, a: number, lib: typeof import('pdf-lib')): import('pdf-lib').PDFName {
  let m = gsCache.get(page);
  if (!m) { m = new Map(); gsCache.set(page, m); }
  const k = Math.round(a * 100) / 100;
  let name = m.get(k);
  if (!name) {
    const ref = pdf.context.register(pdf.context.obj({ Type: 'ExtGState', ca: k, CA: k }));
    name = page.node.newExtGState('GS', ref);
    m.set(k, name);
  }
  void lib;
  return name;
}

// ---------- Images ----------

const isPng = (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpg = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;

async function canvasPng(draw: (c: CanvasRenderingContext2D) => void, w: number, h: number): Promise<Uint8Array> {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  draw(c.getContext('2d')!);
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'));
  if (!blob) throw new Error('canvas export failed');
  return new Uint8Array(await blob.arrayBuffer());
}

/** Embed an <img>/<svg>/<canvas>: original bytes for PNG/JPEG, otherwise rasterised to PNG. */
async function embedImage(pdf: PDFDocument, el: Element, b: Box): Promise<PDFImage | null> {
  const cap = (w: number, h: number, m = 3000) => { const s = Math.min(1, m / Math.max(w, h)); return [w * s, h * s] as const; };
  if (el.tagName.toLowerCase() === 'svg') {
    const svg = el.cloneNode(true) as SVGSVGElement;
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('width', String(b.w)); svg.setAttribute('height', String(b.h));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
    try {
      const im = new Image(); im.src = url; await im.decode();
      const [w, h] = cap(b.w * 3, b.h * 3);
      return pdf.embedPng(await canvasPng((c) => c.drawImage(im, 0, 0, w, h), w, h));
    } finally { URL.revokeObjectURL(url); }
  }
  if (el.tagName.toLowerCase() === 'canvas') {
    const cv = el as HTMLCanvasElement;
    const blob = await new Promise<Blob | null>((r) => cv.toBlob(r, 'image/png'));
    return blob ? pdf.embedPng(new Uint8Array(await blob.arrayBuffer())) : null;
  }
  const im = el as HTMLImageElement;
  const src = im.currentSrc || im.src;
  try {
    const bytes = new Uint8Array(await (await fetch(src)).arrayBuffer());
    if (isPng(bytes)) return await pdf.embedPng(bytes);
    if (isJpg(bytes)) {
      const j = await pdf.embedJpg(bytes);
      // EXIF-rotated photos: the browser shows them turned; raw JPEG would not be. Re-encode those.
      if (!(im.naturalWidth && j.width === im.naturalHeight && j.height === im.naturalWidth && j.width !== j.height)) return j;
    }
  } catch { /* fall through to rasterising */ }
  const nw = im.naturalWidth || b.w * 2, nh = im.naturalHeight || b.h * 2;
  const [w, h] = cap(nw, nh);
  return pdf.embedPng(await canvasPng((c) => c.drawImage(im, 0, 0, w, h), w, h));
}
