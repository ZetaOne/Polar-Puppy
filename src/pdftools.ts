// Page-content tools built on pdf-lib (loaded on demand): crop, headers/footers/page numbers/watermarks,
// image compression, images → PDF, and invisible OCR text layers.
//
// Coordinates: callers work in *visible* page space (what the reader sees, after /Rotate and the crop box),
// with a bottom-left origin for text placement or a top-left origin for OCR boxes. `vis()` maps that
// back to PDF user space.
import type { PDFPage, PDFDocument, PDFFont } from 'pdf-lib';

const lib = () => import('pdf-lib');

interface Vis { W: number; H: number; angle: number; toUser(u: number, v: number): { x: number; y: number } }

/** Visible-space helper for a page: W×H as displayed, (u, v) bottom-left origin. */
function vis(page: PDFPage): Vis {
  const cb = page.getCropBox();
  const angle = (((page.getRotation().angle % 360) + 360) % 360);
  const w = cb.width, h = cb.height;
  const map: Record<number, (u: number, v: number) => [number, number]> = {
    0: (u, v) => [u, v],
    90: (u, v) => [w - v, u],
    180: (u, v) => [w - u, h - v],
    270: (u, v) => [v, h - u],
  };
  const f = map[angle] ?? map[0];
  const swap = angle === 90 || angle === 270;
  return { W: swap ? h : w, H: swap ? w : h, angle, toUser: (u, v) => { const [x, y] = f(u, v); return { x: cb.x + x, y: cb.y + y }; } };
}

async function load(bytes: ArrayBuffer): Promise<PDFDocument> {
  const { PDFDocument } = await lib();
  return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
}

const save = async (d: PDFDocument) => (await d.save({ useObjectStreams: true })).buffer as ArrayBuffer;

/** Replace characters the standard Helvetica (WinAnsi) font can't encode. */
function encodable(font: PDFFont, s: string): string {
  let out = '';
  for (const ch of s) { try { font.encodeText(ch); out += ch; } catch { out += '?'; } }
  return out;
}

// ---------- Crop ----------

export interface Margins { top: number; right: number; bottom: number; left: number }   // points, visible space

export async function cropPages(bytes: ArrayBuffer, m: Margins, pages: number[] | null): Promise<ArrayBuffer> {
  const d = await load(bytes);
  d.getPages().forEach((p, i) => {
    if (pages && !pages.includes(i)) return;
    const cb = p.getCropBox();
    const a = ((p.getRotation().angle % 360) + 360) % 360;
    // visible margins → user-space margins (l, r, b, t) of the unrotated crop box
    const [l, r, b, t] = a === 90 ? [m.top, m.bottom, m.right, m.left]
      : a === 180 ? [m.right, m.left, m.top, m.bottom]
      : a === 270 ? [m.bottom, m.top, m.left, m.right]
      : [m.left, m.right, m.bottom, m.top];
    const w = Math.max(10, cb.width - l - r), h = Math.max(10, cb.height - b - t);
    p.setCropBox(cb.x + l, cb.y + b, w, h);
  });
  return save(d);
}

// ---------- Headers, footers, page numbers, watermark ----------

export type Pos = 'left' | 'center' | 'right';
export interface StampOptions {
  pages: number[] | null;
  header?: { text: string; pos: Pos };
  footer?: { text: string; pos: Pos };
  numbers?: { format: string; pos: Pos; where: 'header' | 'footer'; start: number };
  watermark?: { text: string; opacity: number; size: number; color: [number, number, number] };
  fontSize: number;
  margin: number;
  color: [number, number, number];
}

export async function stampPages(bytes: ArrayBuffer, o: StampOptions, title = ''): Promise<ArrayBuffer> {
  const { StandardFonts, rgb, degrees } = await lib();
  const d = await load(bytes);
  const font = await d.embedFont(StandardFonts.Helvetica);
  const bold = await d.embedFont(StandardFonts.HelveticaBold);
  const all = d.getPages();
  const targets = all.map((_, i) => i).filter((i) => !o.pages || o.pages.includes(i));
  const total = targets.length;
  const fill = (s: string, n: number) => s.replace(/\{n\}/g, String(n)).replace(/\{total\}/g, String(total + (o.numbers?.start ?? 1) - 1))
    .replace(/\{date\}/g, new Date().toLocaleDateString()).replace(/\{title\}/g, title);
  targets.forEach((i, k) => {
    const p = all[i];
    const V = vis(p);
    const put = (text: string, pos: Pos, where: 'header' | 'footer', f = font, size = o.fontSize) => {
      const t = encodable(f, text);
      const tw = f.widthOfTextAtSize(t, size);
      const u = pos === 'left' ? o.margin : pos === 'right' ? V.W - o.margin - tw : (V.W - tw) / 2;
      const v = where === 'header' ? V.H - o.margin - size * 0.8 : o.margin;
      const at = V.toUser(u, v);
      p.drawText(t, { x: at.x, y: at.y, size, font: f, color: rgb(...o.color), rotate: degrees(V.angle) });
    };
    const n = k + (o.numbers?.start ?? 1);
    if (o.header?.text) put(fill(o.header.text, n), o.header.pos, 'header');
    if (o.footer?.text) put(fill(o.footer.text, n), o.footer.pos, 'footer');
    if (o.numbers) put(fill(o.numbers.format, n), o.numbers.pos, o.numbers.where);
    if (o.watermark?.text) {
      const w = o.watermark;
      const t = encodable(bold, fill(w.text, n));
      const size = w.size;
      const tw = bold.widthOfTextAtSize(t, size);
      const ang = Math.atan2(V.H, V.W);                      // along the diagonal
      const cu = V.W / 2 - (Math.cos(ang) * tw) / 2 + (Math.sin(ang) * size * 0.35);
      const cv = V.H / 2 - (Math.sin(ang) * tw) / 2 - (Math.cos(ang) * size * 0.35);
      const at = V.toUser(cu, cv);
      p.drawText(t, { x: at.x, y: at.y, size, font: bold, color: rgb(...w.color), opacity: w.opacity, rotate: degrees(V.angle + (ang * 180) / Math.PI) });
    }
  });
  return save(d);
}

// ---------- Compress (re-encode JPEG images) ----------

export interface CompressResult { bytes: ArrayBuffer; images: number; recompressed: number; before: number; after: number }

export async function compressPdf(bytes: ArrayBuffer, maxDim: number, quality: number, onProgress?: (done: number, total: number) => void): Promise<CompressResult> {
  const { PDFName, PDFRawStream, PDFNumber, PDFArray, PDFDict } = await lib();
  const d = await load(bytes);
  const ctx = d.context;
  const nm = (s: string) => PDFName.of(s);
  const candidates: [import('pdf-lib').PDFRef, import('pdf-lib').PDFRawStream][] = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (dict.lookup(nm('Subtype')) !== nm('Image')) continue;
    let filter = dict.lookup(nm('Filter'));
    if (filter instanceof PDFArray) filter = filter.size() === 1 ? filter.lookup(0) : undefined;
    if (filter !== nm('DCTDecode')) continue;
    if (dict.lookup(nm('Decode')) || dict.lookup(nm('ImageMask'))) continue;
    const cs = dict.lookup(nm('ColorSpace'));
    let ok = cs === nm('DeviceRGB') || cs === nm('DeviceGray');
    if (cs instanceof PDFArray && cs.lookup(0) === nm('ICCBased')) {
      const icc = cs.lookup(1);
      const n = icc instanceof PDFRawStream ? icc.dict.lookup(nm('N')) : icc instanceof PDFDict ? icc.lookup(nm('N')) : undefined;
      ok = n instanceof PDFNumber && (n.asNumber() === 1 || n.asNumber() === 3);
    }
    if (ok) candidates.push([ref, obj]);
  }
  let recompressed = 0;
  for (const [i, [ref, obj]] of candidates.entries()) {
    onProgress?.(i, candidates.length);
    try {
      const src = obj.contents;
      const bmp = await createImageBitmap(new Blob([src as BlobPart], { type: 'image/jpeg' }));
      const k = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
      const canvas = new OffscreenCanvas(w, h);
      const c2 = canvas.getContext('2d')!;
      c2.fillStyle = '#fff'; c2.fillRect(0, 0, w, h);
      c2.drawImage(bmp, 0, 0, w, h);
      bmp.close();
      const out = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality })).arrayBuffer());
      if (out.length > src.length * 0.9) continue;
      const dict = obj.dict.clone(ctx);
      dict.set(nm('Width'), PDFNumber.of(w));
      dict.set(nm('Height'), PDFNumber.of(h));
      dict.set(nm('ColorSpace'), nm('DeviceRGB'));
      dict.set(nm('BitsPerComponent'), PDFNumber.of(8));
      dict.set(nm('Filter'), nm('DCTDecode'));
      dict.delete(nm('DecodeParms'));
      dict.set(nm('Length'), PDFNumber.of(out.length));
      ctx.assign(ref, PDFRawStream.of(dict, out));
      recompressed++;
    } catch (e) { console.warn('image skipped', e); }
  }
  onProgress?.(candidates.length, candidates.length);
  const outBytes = await save(d);
  return { bytes: outBytes, images: candidates.length, recompressed, before: bytes.byteLength, after: outBytes.byteLength };
}

// ---------- Images → PDF ----------

export async function imagesToPdf(files: File[], pageSize: 'image' | 'a4' | 'letter', marginPt = 0): Promise<ArrayBuffer> {
  const { PDFDocument } = await lib();
  const d = await PDFDocument.create();
  for (const f of files) {
    let img;
    const buf = new Uint8Array(await f.arrayBuffer());
    if (/jpe?g$/i.test(f.type) || /\.jpe?g$/i.test(f.name)) img = await d.embedJpg(buf);
    else if (/png$/i.test(f.type) || /\.png$/i.test(f.name)) img = await d.embedPng(buf);
    else {
      const bmp = await createImageBitmap(f);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext('2d')!.drawImage(bmp, 0, 0);
      img = await d.embedPng(new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer()));
    }
    const iw = img.width * 0.75, ih = img.height * 0.75;   // 96 dpi → points
    let pw = iw + 2 * marginPt, ph = ih + 2 * marginPt;
    if (pageSize !== 'image') {
      const [a, b] = pageSize === 'a4' ? [595.28, 841.89] : [612, 792];
      [pw, ph] = iw > ih ? [b, a] : [a, b];
    }
    const k = Math.min((pw - 2 * marginPt) / iw, (ph - 2 * marginPt) / ih, pageSize === 'image' ? 1 : Infinity);
    const page = d.addPage([pw, ph]);
    page.drawImage(img, { x: (pw - iw * k) / 2, y: (ph - ih * k) / 2, width: iw * k, height: ih * k });
  }
  return save(d);
}

// ---------- OCR text layer ----------

export interface OcrWord { text: string; x0: number; y0: number; x1: number; y1: number }   // visible points, top-left origin

/** Add invisible (selectable, searchable) text for recognised words. */
export async function addTextLayer(bytes: ArrayBuffer, pages: { index: number; words: OcrWord[] }[]): Promise<ArrayBuffer> {
  const { StandardFonts, pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setTextRenderingMode, TextRenderingMode, setTextMatrix, showText } = await lib();
  const d = await load(bytes);
  const font = await d.embedFont(StandardFonts.Helvetica);
  const all = d.getPages();
  for (const { index, words } of pages) {
    const p = all[index];
    if (!p || !words.length) continue;
    const V = vis(p);
    const key = p.node.newFontDictionary('PPocr', font.ref);
    const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
    const rad = (V.angle * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
    for (const w of words) {
      const t = encodable(font, w.text.trim());
      if (!t) continue;
      const hgt = Math.max(1, w.y1 - w.y0);
      const size = hgt * 0.92;
      const natural = font.widthOfTextAtSize(t, size) || 1;
      const sx = Math.max(0.2, Math.min(5, (w.x1 - w.x0) / natural));
      const base = V.toUser(w.x0, V.H - w.y1 + hgt * 0.18);
      ops.push(setFontAndSize(key, size), setTextMatrix(sx * cos, sx * sin, -sin, cos, base.x, base.y), showText(font.encodeText(t)));
    }
    ops.push(endText(), popGraphicsState());
    p.pushOperators(...ops);
  }
  return save(d);
}
