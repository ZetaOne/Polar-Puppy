// Page graphics that PDFium's text API doesn't expose: where images are drawn (and, when cheap, their
// original bytes) and straight ruling lines (table borders). We walk the page content stream ourselves
// with pdf-lib's object model, tracking only the CTM, the current path and XObject invocations.
//
// All output boxes are in the same space as PDFium's text runs: the page as displayed (after /Rotate),
// points, top-left origin relative to the crop box.
import type { PDFDocument, PDFDict, PDFObject, PDFRawStream } from 'pdf-lib';
import { unzlibSync, zlibSync } from 'fflate';
import { png } from './ooxml';

type M = [number, number, number, number, number, number];
export interface GBox { x0: number; y0: number; x1: number; y1: number }
/** A horizontal (`h`) or vertical (`v`) ruling segment. For `h`, y0 = y1; for `v`, x0 = x1. */
export interface Rule extends GBox { dir: 'h' | 'v' }
export interface PageImage extends GBox {
  /** Original image bytes when they could be reused losslessly (JPEG passthrough or re-wrapped PNG). */
  data?: Uint8Array; mime?: 'image/png' | 'image/jpeg';
  /** Pixel size of the source image (for choosing a render resolution when `data` is missing). */
  pxW: number; pxH: number;
}
export interface PageGraphics {
  images: PageImage[]; rules: Rule[];
  /** Small filled shapes (vector bullets, as Chrome and others draw them). */
  dots: GBox[];
  /** Median CTM scale at text-showing operators; PDFium's run font sizes leave this factor out. */
  textScale: number;
}

const mul = (a: M, b: M): M => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const ap = (m: M, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// ---------- Tokenizer ----------

type Tok = number | string | { n: string } | { s: true } | Tok[] | { d: true };
const WS = new Set([0, 9, 10, 12, 13, 32]), DELIM = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));

/** Iterate operators of a content stream, yielding [operator, operands]. Strings are reduced to a marker. */
function* ops(b: Uint8Array): Generator<[string, Tok[]]> {
  let i = 0; const n = b.length; let stack: Tok[] = []; const arrs: Tok[][] = [];
  const push = (t: Tok) => (arrs.length ? arrs[arrs.length - 1].push(t) : stack.push(t));
  while (i < n) {
    const c = b[i];
    if (WS.has(c)) { i++; continue; }
    if (c === 37) { while (i < n && b[i] !== 10 && b[i] !== 13) i++; continue; }            // % comment
    if (c === 40) {                                                                            // ( literal )
      let depth = 1; i++;
      while (i < n && depth) { if (b[i] === 92) i++; else if (b[i] === 40) depth++; else if (b[i] === 41) depth--; i++; }
      push({ s: true }); continue;
    }
    if (c === 60 && b[i + 1] === 60) { i += 2; arrs.push([]); continue; }                      // << dict (kept as array)
    if (c === 62 && b[i + 1] === 62) { i += 2; arrs.pop(); push({ d: true }); continue; }
    if (c === 60) { while (i < n && b[i] !== 62) i++; i++; push({ s: true }); continue; }       // <hex>
    if (c === 91) { i++; arrs.push([]); continue; }
    if (c === 93) { i++; const a = arrs.pop() ?? []; push(a); continue; }
    if (c === 47) {                                                                            // /Name
      let j = i + 1; while (j < n && !WS.has(b[j]) && !DELIM.has(b[j])) j++;
      push({ n: String.fromCharCode(...b.subarray(i + 1, j)).replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))) });
      i = j; continue;
    }
    let j = i; while (j < n && !WS.has(b[j]) && !DELIM.has(b[j])) j++;
    if (j === i) { i++; continue; }
    const w = String.fromCharCode(...b.subarray(i, j)); i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) { push(+w); continue; }
    if (arrs.length) { push(w); continue; }                                                    // true/false/null inside arrays
    if (w === 'BI') {                                // inline image: hand back its header text, skip the binary data
      const idAt = findSeq(b, i, [73, 68]);          // "ID"
      if (idAt < 0) return;
      const ei = findSeq(b, idAt + 3, [69, 73]);     // "EI"
      yield ['BI', [String.fromCharCode(...b.subarray(i, idAt))]];
      i = ei < 0 ? n : ei + 2; stack = []; continue;
    }
    if (w === 'true' || w === 'false' || w === 'null') { push(w); continue; }
    yield [w, stack]; stack = [];
  }
}
function findSeq(b: Uint8Array, from: number, seq: number[]): number {
  outer: for (let i = from; i < b.length - seq.length; i++) {
    for (let k = 0; k < seq.length; k++) if (b[i + k] !== seq[k]) continue outer;
    if ((i === 0 || WS.has(b[i - 1])) && (WS.has(b[i + seq.length]) || i + seq.length >= b.length)) return i;
  }
  return -1;
}

// ---------- Walker ----------

interface Ctx {
  lib: typeof import('pdf-lib'); doc: PDFDocument;
  toPage: (x: number, y: number) => [number, number];
  images: PageImage[]; rules: Rule[]; dots: GBox[]; textScales: number[]; seenForms: Set<string>;
}

const num = (t: Tok | undefined) => (typeof t === 'number' ? t : 0);

function streamBytes(ctx: Ctx, s: PDFObject | undefined): Uint8Array | null {
  const { lib } = ctx;
  if (!s) return null;
  if (s instanceof lib.PDFRawStream) { try { return lib.decodePDFRawStream(s).decode(); } catch { return null; } }
  if (s instanceof lib.PDFContentStream) { try { return s.getUnencodedContents(); } catch { return null; } }
  return null;
}

function walk(ctx: Ctx, bytes: Uint8Array, res: PDFDict | undefined, base: M, depth: number) {
  const { lib, doc } = ctx;
  let ctm = base; const st: M[] = [];
  // Current path: subpaths as point lists in page space, flagged if they came from `re` or contain curves.
  let path: { pts: [number, number][]; curve: boolean }[] = []; let cur: { pts: [number, number][]; curve: boolean } | null = null;
  const xobjs = res?.lookupMaybe(lib.PDFName.of('XObject'), lib.PDFDict);
  const paint = (stroke: boolean, fill: boolean) => {
    for (const sp of path) {
      if (sp.pts.length < 2) continue;
      const pts = sp.pts.map(([x, y]) => ctx.toPage(x, y));
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys);
      if (fill && bw >= 1.5 && bh >= 1.5 && bw <= 9 && bh <= 9 && bw / bh > 0.6 && bw / bh < 1.6) {
        ctx.dots.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
        continue;
      }
      if (sp.curve) continue;
      // A thin filled rectangle is a rule; a stroked polyline contributes its axis-aligned edges.
      if (fill && !stroke && (bw <= 3 || bh <= 3) && Math.max(bw, bh) >= 6) {
        if (bh <= 3) ctx.rules.push({ dir: 'h', x0: Math.min(...xs), x1: Math.max(...xs), y0: (Math.min(...ys) + Math.max(...ys)) / 2, y1: (Math.min(...ys) + Math.max(...ys)) / 2 });
        else ctx.rules.push({ dir: 'v', y0: Math.min(...ys), y1: Math.max(...ys), x0: (Math.min(...xs) + Math.max(...xs)) / 2, x1: (Math.min(...xs) + Math.max(...xs)) / 2 });
        continue;
      }
      if (!stroke) continue;
      for (let k = 1; k < pts.length; k++) {
        const [ax, ay] = pts[k - 1], [bx, by] = pts[k];
        if (Math.abs(ay - by) < 0.8 && Math.abs(ax - bx) >= 4) ctx.rules.push({ dir: 'h', x0: Math.min(ax, bx), x1: Math.max(ax, bx), y0: (ay + by) / 2, y1: (ay + by) / 2 });
        else if (Math.abs(ax - bx) < 0.8 && Math.abs(ay - by) >= 4) ctx.rules.push({ dir: 'v', x0: (ax + bx) / 2, x1: (ax + bx) / 2, y0: Math.min(ay, by), y1: Math.max(ay, by) });
      }
    }
    path = []; cur = null;
  };
  const unitBox = (m: M) => {
    const c = [ap(m, 0, 0), ap(m, 1, 0), ap(m, 0, 1), ap(m, 1, 1)].map(([x, y]) => ctx.toPage(x, y));
    return { x0: Math.min(...c.map((p) => p[0])), x1: Math.max(...c.map((p) => p[0])), y0: Math.min(...c.map((p) => p[1])), y1: Math.max(...c.map((p) => p[1])) };
  };
  for (const [op, a] of ops(bytes)) {
    switch (op) {
      case 'q': st.push(ctm); break;
      case 'Q': ctm = st.pop() ?? base; break;
      case 'cm': if (a.length >= 6) ctm = mul(a.slice(-6).map(num) as M, ctm); break;
      case 'm': cur = { pts: [ap(ctm, num(a[0]), num(a[1]))], curve: false }; path.push(cur); break;
      case 'l': cur?.pts.push(ap(ctm, num(a[0]), num(a[1]))); break;
      case 'c': case 'v': case 'y': if (cur && a.length >= 4) { cur.curve = true; for (let k = 0; k + 1 < a.length; k += 2) cur.pts.push(ap(ctm, num(a[k]), num(a[k + 1]))); } break;
      case 'Tj': case 'TJ': case "'": case '"': ctx.textScales.push(Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]))); break;
      case 'h': if (cur && cur.pts.length) cur.pts.push(cur.pts[0]); break;
      case 're': {
        const [x, y, w, h] = a.map(num);
        const r = { pts: [ap(ctm, x, y), ap(ctm, x + w, y), ap(ctm, x + w, y + h), ap(ctm, x, y + h), ap(ctm, x, y)] as [number, number][], curve: false };
        path.push(r); cur = null; break;
      }
      case 'S': case 's': paint(true, false); break;
      case 'f': case 'F': case 'f*': paint(false, true); break;
      case 'B': case 'B*': case 'b': case 'b*': paint(true, true); break;
      case 'n': path = []; cur = null; break;
      case 'BI': {
        const hdr = String(a[0] ?? '');
        const W = +(hdr.match(/\/(?:W|Width)\s+(\d+)/)?.[1] ?? 0), H = +(hdr.match(/\/(?:H|Height)\s+(\d+)/)?.[1] ?? 0);
        if (!/\/(?:IM|ImageMask)\s+true/.test(hdr)) ctx.images.push({ ...unitBox(ctm), pxW: W, pxH: H });
        break;
      }
      case 'Do': {
        const name = a[a.length - 1] as { n?: string } | undefined;
        if (!name?.n || !xobjs) break;
        const ref = xobjs.get(lib.PDFName.of(name.n));
        const xo = ref instanceof lib.PDFRef ? doc.context.lookup(ref) : ref;
        if (!(xo instanceof lib.PDFRawStream)) break;
        const sub = xo.dict.lookupMaybe(lib.PDFName.of('Subtype'), lib.PDFName)?.asString();
        if (sub === '/Image') {
          if (xo.dict.lookupMaybe(lib.PDFName.of('ImageMask'), lib.PDFBool)?.asBoolean()) break;   // stencil masks are just paint
          const box = unitBox(ctm);
          const W = xo.dict.lookupMaybe(lib.PDFName.of('Width'), lib.PDFNumber)?.asNumber() ?? 0;
          const H = xo.dict.lookupMaybe(lib.PDFName.of('Height'), lib.PDFNumber)?.asNumber() ?? 0;
          ctx.images.push({ ...box, pxW: W, pxH: H, ...reuse(ctx, xo, W, H) });
        } else if (sub === '/Form' && depth < 8) {
          const key = ref instanceof lib.PDFRef ? ref.toString() : '';
          if (key && ctx.seenForms.has(key + depth)) break;
          if (key) ctx.seenForms.add(key + depth);
          const mArr = xo.dict.lookupMaybe(lib.PDFName.of('Matrix'), lib.PDFArray);
          const fm: M = mArr && mArr.size() === 6 ? (mArr.asArray().map((x) => (x instanceof lib.PDFNumber ? x.asNumber() : 0)) as M) : [1, 0, 0, 1, 0, 0];
          const fres = xo.dict.lookupMaybe(lib.PDFName.of('Resources'), lib.PDFDict) ?? res;
          const body = streamBytes(ctx, xo);
          if (body) walk(ctx, body, fres, mul(fm, ctm), depth + 1);
        }
        break;
      }
    }
  }
}

/** Reuse an image's bytes without decoding pixels: JPEGs as-is, 8-bit Flate RGB/grey re-wrapped as PNG. */
function reuse(ctx: Ctx, xo: PDFRawStream, W: number, H: number): { data?: Uint8Array; mime?: 'image/png' | 'image/jpeg' } {
  const { lib } = ctx; const d = xo.dict;
  if (d.get(lib.PDFName.of('SMask')) || d.get(lib.PDFName.of('Mask')) || d.get(lib.PDFName.of('Decode'))) return {};
  const fObj = d.lookup(lib.PDFName.of('Filter'));
  const filters = fObj instanceof lib.PDFName ? [fObj.asString()] : fObj instanceof lib.PDFArray ? fObj.asArray().map((x) => String(x)) : [];
  let cs = d.lookup(lib.PDFName.of('ColorSpace'));
  let comps = 0;
  if (cs instanceof lib.PDFName) comps = cs.asString() === '/DeviceRGB' ? 3 : cs.asString() === '/DeviceGray' ? 1 : 0;
  else if (cs instanceof lib.PDFArray && String(cs.get(0)) === '/ICCBased') {
    const icc = cs.lookup(1); cs = icc;
    const n = icc instanceof lib.PDFRawStream ? icc.dict.lookupMaybe(lib.PDFName.of('N'), lib.PDFNumber)?.asNumber() : 0;
    comps = n === 3 || n === 1 ? n : 0;
  }
  if (!comps) return {};
  const raw = xo.getContents();
  if (filters.length === 1 && filters[0] === '/DCTDecode') return { data: raw, mime: 'image/jpeg' };
  const bpc = d.lookupMaybe(lib.PDFName.of('BitsPerComponent'), lib.PDFNumber)?.asNumber() ?? 8;
  if (bpc !== 8 || !(filters.length === 1 && filters[0] === '/FlateDecode') || !W || !H) return {};
  const parms = d.lookup(lib.PDFName.of('DecodeParms'));
  const pred = parms instanceof lib.PDFDict ? parms.lookupMaybe(lib.PDFName.of('Predictor'), lib.PDFNumber)?.asNumber() ?? 1 : 1;
  try {
    const rowLen = W * comps;
    let idat: Uint8Array;
    if (pred >= 10) {
      const cols = parms instanceof lib.PDFDict ? parms.lookupMaybe(lib.PDFName.of('Columns'), lib.PDFNumber)?.asNumber() ?? 1 : 1;
      const colors = parms instanceof lib.PDFDict ? parms.lookupMaybe(lib.PDFName.of('Colors'), lib.PDFNumber)?.asNumber() ?? 1 : 1;
      if (cols !== W || colors !== comps) return {};
      idat = raw;                                                 // already PNG-filtered scanlines, zlib-wrapped
    } else if (pred === 1) {
      const px = unzlibSync(raw);
      if (px.length < rowLen * H) return {};
      const f = new Uint8Array((rowLen + 1) * H);
      for (let y = 0; y < H; y++) f.set(px.subarray(y * rowLen, (y + 1) * rowLen), y * (rowLen + 1) + 1);
      idat = zlibSync(f, { level: 6 });
    } else return {};
    return { data: png(W, H, comps === 3 ? 2 : 0, idat), mime: 'image/png' };
  } catch { return {}; }
}

/** Walk every requested page of a PDF (as bytes) and return its images and ruling lines. */
export async function pageGraphics(bytes: ArrayBuffer, pages: number[]): Promise<Map<number, PageGraphics>> {
  const lib = await import('pdf-lib');
  const out = new Map<number, PageGraphics>();
  let doc: PDFDocument;
  try { doc = await lib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }); }
  catch { return out; }
  const all = doc.getPages();
  for (const i of pages) {
    const page = all[i]; if (!page) continue;
    const g: PageGraphics = { images: [], rules: [], dots: [], textScale: 1 };
    try {
      const cb = page.getCropBox(), W = cb.width, H = cb.height;
      const rot = ((page.getRotation().angle % 360) + 360) % 360;
      // user space → unrotated top-left (u, v) → displayed page (clockwise /Rotate)
      const toPage = (x: number, y: number): [number, number] => {
        const u = x - cb.x, v = cb.y + H - y;
        return rot === 90 ? [H - v, u] : rot === 180 ? [W - u, H - v] : rot === 270 ? [v, W - u] : [u, v];
      };
      const ctx: Ctx = { lib, doc, toPage, images: g.images, rules: g.rules, dots: g.dots, textScales: [], seenForms: new Set() };
      const c = page.node.Contents();
      const parts = c instanceof lib.PDFArray ? c.asArray().map((x) => doc.context.lookup(x)) : [c];
      const chunks = parts.map((p) => streamBytes(ctx, p)).filter((x): x is Uint8Array => !!x);
      const joined = new Uint8Array(chunks.reduce((s, x) => s + x.length + 1, 0));
      let o = 0; for (const ch of chunks) { joined.set(ch, o); o += ch.length; joined[o++] = 10; }
      walk(ctx, joined, page.node.Resources(), [1, 0, 0, 1, 0, 0], 0);
      const ts = ctx.textScales.sort((a, b) => a - b);
      if (ts.length) g.textScale = ts[Math.floor(ts.length / 2)];
    } catch { /* unreadable content: no graphics for this page */ }
    out.set(i, g);
  }
  return out;
}
