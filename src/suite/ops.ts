// File-in, file-out PDF operations for the Tools page: merge, split, select/rotate pages, unlock, repair,
// image watermark, extract images, flatten, sanitise and PDF/A. Each takes bytes and returns new bytes; the
// input is never modified. pdf-lib is loaded on demand; PDFium is used where it does the job better
// (decrypting, rebuilding broken files, flattening).
import type { PDFDocument, PDFRawStream, PDFDict, PDFArray } from 'pdf-lib';
import { PdfPageFlattenFlag } from '@embedpdf/models';
import type { Engine } from '../engine';

const lib = () => import('pdf-lib');

async function load(bytes: ArrayBuffer | Uint8Array, opts: { ignoreEncryption?: boolean } = {}): Promise<PDFDocument> {
  const { PDFDocument } = await lib();
  return PDFDocument.load(bytes, { ignoreEncryption: opts.ignoreEncryption ?? false, updateMetadata: false, throwOnInvalidObject: false });
}
const save = async (d: PDFDocument) => (await d.save({ useObjectStreams: true })).buffer as ArrayBuffer;

/** Open bytes in PDFium, run `fn`, always close. */
async function withDoc<T>(engine: Engine, bytes: ArrayBuffer, fn: (doc: Awaited<ReturnType<ReturnType<Engine['openDocumentBuffer']>['toPromise']>>) => Promise<T>, password?: string): Promise<T> {
  const doc = await engine.openDocumentBuffer({ id: `op-${crypto.randomUUID()}`, content: bytes.slice(0) }, password ? { password } : undefined).toPromise();
  try { return await fn(doc); } finally { engine.closeDocument(doc).toPromise().catch(() => {}); }
}

export async function isEncrypted(bytes: ArrayBuffer): Promise<boolean> {
  const head = new TextDecoder('latin1').decode(new Uint8Array(bytes, Math.max(0, bytes.byteLength - 4096)));
  if (/\/Encrypt\s/.test(head)) return true;
  try { return (await load(bytes, { ignoreEncryption: true })).isEncrypted; } catch { return false; }
}

// ---------- Pages ----------

/** Concatenate PDFs in order. */
export async function mergePdfs(list: ArrayBuffer[], onProgress?: (done: number, total: number) => void): Promise<ArrayBuffer> {
  const { PDFDocument } = await lib();
  const out = await PDFDocument.create();
  for (const [i, b] of list.entries()) {
    const src = await load(b);
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
    onProgress?.(i + 1, list.length);
  }
  return save(out);
}

/** A new PDF holding `keep` (0-based, in that order). */
export async function selectPages(bytes: ArrayBuffer, keep: number[]): Promise<ArrayBuffer> {
  const { PDFDocument } = await lib();
  const src = await load(bytes);
  const out = await PDFDocument.create();
  (await out.copyPages(src, keep)).forEach((p) => out.addPage(p));
  const t = src.getTitle(); if (t) out.setTitle(t);
  return save(out);
}

export async function pageCount(bytes: ArrayBuffer): Promise<number> {
  return (await load(bytes, { ignoreEncryption: true })).getPageCount();
}

/** Rotate pages by a multiple of 90° (adds to their current rotation). */
export async function rotatePdf(bytes: ArrayBuffer, angle: 90 | 180 | 270, pages: number[] | null): Promise<ArrayBuffer> {
  const { degrees } = await lib();
  const d = await load(bytes);
  d.getPages().forEach((p, i) => {
    if (pages && !pages.includes(i)) return;
    p.setRotation(degrees((((p.getRotation().angle + angle) % 360) + 360) % 360));
  });
  return save(d);
}

// ---------- Security ----------

/** Remove the password and restrictions. Needs the open password if there is one; PDFium does the decryption. */
export async function unlockPdf(engine: Engine, bytes: ArrayBuffer, password: string): Promise<ArrayBuffer> {
  return withDoc(engine, bytes, async (doc) => {
    await engine.removeEncryption(doc).toPromise();
    return engine.saveAsCopy(doc).toPromise();
  }, password);
}

/** Remove hidden data: metadata, JavaScript, embedded files, page thumbnails and (optionally) links. */
export async function sanitizePdf(bytes: ArrayBuffer, o: { metadata: boolean; scripts: boolean; attachments: boolean; links: boolean }): Promise<ArrayBuffer> {
  const { PDFName, PDFDict } = await lib();
  const d = await load(bytes);
  const cat = d.catalog;
  if (o.metadata) {
    cat.delete(PDFName.of('Metadata'));
    d.context.trailerInfo.Info = undefined;
    d.setProducer(''); d.setCreator('');
  }
  const names = cat.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (o.scripts) {
    names?.delete(PDFName.of('JavaScript'));
    cat.delete(PDFName.of('OpenAction')); cat.delete(PDFName.of('AA'));
    const af = cat.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    af?.delete(PDFName.of('XFA'));
  }
  if (o.attachments) { names?.delete(PDFName.of('EmbeddedFiles')); cat.delete(PDFName.of('AF')); }
  for (const p of d.getPages()) {
    if (o.scripts) p.node.delete(PDFName.of('AA'));
    p.node.delete(PDFName.of('Thumb'));
    const annots = p.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const a = annots.lookup(i, PDFDict);
      const sub = a.get(PDFName.of('Subtype'))?.toString();
      if (o.attachments && sub === '/FileAttachment') { annots.remove(i); continue; }
      if (o.links && sub === '/Link') { annots.remove(i); continue; }
      if (o.scripts) { a.delete(PDFName.of('AA')); const act = a.lookupMaybe(PDFName.of('A'), PDFDict); if (act?.get(PDFName.of('S'))?.toString() === '/JavaScript') a.delete(PDFName.of('A')); }
    }
  }
  return save(d);
}

// ---------- Flatten ----------

/** Burn annotations and form fields into the page content, so they can no longer be edited. */
export async function flattenPdf(engine: Engine, bytes: ArrayBuffer): Promise<ArrayBuffer> {
  return withDoc(engine, bytes, async (doc) => {
    for (const p of doc.pages) await engine.flattenPage(doc, p, { flag: PdfPageFlattenFlag.Print }).toPromise();
    return engine.saveAsCopy(doc).toPromise();
  });
}

// ---------- Repair ----------

export interface RepairResult { bytes: ArrayBuffer; method: string; pages: number }

/**
 * Repair a damaged PDF. PDFium already rebuilds a broken cross-reference table when it opens a file, so first
 * let it open and re-save. If even that fails, rebuild the xref ourselves by scanning for `n g obj` markers,
 * write a fresh trailer, and try again; as a last resort, let pdf-lib salvage whatever objects it can parse.
 */
export async function repairPdf(engine: Engine, bytes: ArrayBuffer): Promise<RepairResult> {
  const tryPdfium = async (b: ArrayBuffer) => withDoc(engine, b, async (doc) => {
    if (!doc.pageCount) throw new Error('no pages');
    return { bytes: await engine.saveAsCopy(doc).toPromise(), pages: doc.pageCount };
  });
  try { return { ...(await tryPdfium(bytes)), method: 'Rebuilt the file structure' }; } catch { /* next */ }
  const rebuilt = rebuildXref(new Uint8Array(bytes));
  if (rebuilt) {
    try { return { ...(await tryPdfium(rebuilt.buffer as ArrayBuffer)), method: 'Reconstructed the cross-reference table from scratch' }; } catch { /* next */ }
  }
  const d = await load(rebuilt ?? bytes, { ignoreEncryption: true });
  if (!d.getPageCount()) throw new Error('No pages could be recovered from this file.');
  return { bytes: await save(d), pages: d.getPageCount(), method: 'Recovered the readable objects' };
}

/** Scan for objects and write a new xref table + trailer at the end. Returns null if no catalog is found. */
function rebuildXref(b: Uint8Array): Uint8Array | null {
  const text = new TextDecoder('latin1').decode(b);
  const offsets = new Map<number, number>();
  const re = /(?:^|[\r\n\s])(\d{1,7})\s+(\d{1,5})\s+obj\b/g;
  let m: RegExpExecArray | null, root = 0, info = 0;
  while ((m = re.exec(text))) {
    const num = +m[1], at = m.index + m[0].indexOf(m[1]);
    offsets.set(num, at);                                   // later definitions win, as in incremental updates
    const body = text.slice(at, at + 400);
    if (/\/Type\s*\/Catalog\b/.test(body)) root = num;
    if (!info && /\/(Producer|Creator|CreationDate)\b/.test(body) && !/\/Type\s*\//.test(body)) info = num;
  }
  if (!root || !offsets.size) return null;
  const max = Math.max(...offsets.keys());
  let x = `\nxref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i++) {
    const o = offsets.get(i);
    x += o === undefined ? '0000000000 65535 f \n' : `${String(o).padStart(10, '0')} 00000 n \n`;
  }
  const start = b.length + 1;
  x += `trailer\n<< /Size ${max + 1} /Root ${root} 0 R${info ? ` /Info ${info} 0 R` : ''} >>\nstartxref\n${start}\n%%EOF\n`;
  const tail = new TextEncoder().encode(x);
  const out = new Uint8Array(b.length + tail.length);
  out.set(b); out.set(tail, b.length);
  return out;
}

// ---------- Image watermark ----------

export interface ImageMarkOptions {
  image: { bytes: ArrayBuffer; type: string };
  opacity: number;          // 0..1
  scale: number;            // width as a fraction of the page width
  position: 'center' | 'tile' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  rotate: number;           // degrees, counter-clockwise
  pages: number[] | null;
  behind?: boolean;         // draw under the page content instead of over it
}

export async function watermarkImage(bytes: ArrayBuffer, o: ImageMarkOptions): Promise<ArrayBuffer> {
  const { degrees, PDFName, PDFArray } = await lib();
  const d = await load(bytes);
  const png = /png/i.test(o.image.type);
  const jpg = /jpe?g/i.test(o.image.type);
  const imgBytes = png || jpg ? o.image.bytes : await toPng(o.image.bytes, o.image.type);
  const img = jpg ? await d.embedJpg(imgBytes) : await d.embedPng(imgBytes);
  d.getPages().forEach((p, i) => {
    if (o.pages && !o.pages.includes(i)) return;
    const { x: bx, y: by, width: W, height: H } = p.getCropBox();
    const w = W * o.scale, h = (w * img.height) / img.width;
    const pad = Math.min(W, H) * 0.05;
    const spots: [number, number][] = [];
    if (o.position === 'tile') {
      const sx = w * 1.6, sy = h * 2.2;
      for (let y = -sy / 2; y < H; y += sy) for (let x = (Math.round(y / sy) % 2) * sx / 2 - sx / 2; x < W; x += sx) spots.push([x, y]);
    } else {
      const left = pad, right = W - pad - w, top = H - pad - h, bottom = pad;
      const pos = { center: [(W - w) / 2, (H - h) / 2], 'top-left': [left, top], 'top-right': [right, top], 'bottom-left': [left, bottom], 'bottom-right': [right, bottom] }[o.position];
      spots.push(pos as [number, number]);
    }
    const before = o.behind ? (p.node.Contents() ? 1 : 0) : 0;
    for (const [x, y] of spots) {
      // rotate about the image centre
      const r = (o.rotate * Math.PI) / 180, cx = x + w / 2, cy = y + h / 2;
      const ox = cx - (Math.cos(r) * w - Math.sin(r) * h) / 2, oy = cy - (Math.sin(r) * w + Math.cos(r) * h) / 2;
      p.drawImage(img, { x: bx + ox, y: by + oy, width: w, height: h, opacity: o.opacity, rotate: degrees(o.rotate) });
    }
    if (o.behind && before) {
      // pdf-lib appends a new content stream; move it to the front so the page draws over it.
      const c = p.node.lookup(PDFName.of('Contents'));
      if (c instanceof PDFArray && c.size() > 1) { const last = c.get(c.size() - 1); c.remove(c.size() - 1); c.insert(0, last); }
    }
  });
  return save(d);
}

async function toPng(bytes: ArrayBuffer, type: string): Promise<ArrayBuffer> {
  const bmp = await createImageBitmap(new Blob([bytes], { type }));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  c.getContext('2d')!.drawImage(bmp, 0, 0);
  return (await c.convertToBlob({ type: 'image/png' })).arrayBuffer();
}

// ---------- Extract images ----------

export interface ExtractedImage { name: string; bytes: ArrayBuffer; type: string; width: number; height: number; page: number }

/**
 * Pull out the pictures stored in a PDF at their original resolution. JPEG and JPEG 2000 images are copied
 * byte for byte; Flate-compressed images (8-bit grey/RGB/CMYK/indexed, with PNG predictors and soft masks)
 * are decoded and saved as PNG. Images smaller than `minSize` pixels on a side (icons, rules) are skipped.
 */
export async function extractImages(bytes: ArrayBuffer, minSize = 24, onProgress?: (done: number, total: number) => void): Promise<ExtractedImage[]> {
  const L = await lib();
  const { PDFName, PDFRawStream, PDFDict } = L;
  _names = PDFName;
  const d = await load(bytes, { ignoreEncryption: true });
  // Which page each image first appears on (for naming).
  const pageOf = new Map<string, number>();
  d.getPages().forEach((p, i) => {
    const walk = (res: PDFDict | undefined, depth: number) => {
      const xo = res?.lookupMaybe(PDFName.of('XObject'), PDFDict);
      if (!xo || depth > 4) return;
      for (const [, ref] of xo.entries()) {
        const k = ref.toString();
        if (!pageOf.has(k)) pageOf.set(k, i);
        const obj = d.context.lookup(ref);
        if (obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') walk(obj.dict.lookupMaybe(PDFName.of('Resources'), PDFDict), depth + 1);
      }
    };
    walk(p.node.Resources(), 0);
  });
  const imgs = d.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype'))?.toString() === '/Image');
  // Skip images used only as soft masks of others.
  const masks = new Set(imgs.map(([, o]) => (o as PDFRawStream).dict.get(PDFName.of('SMask'))?.toString()).filter(Boolean));
  const out: ExtractedImage[] = [];
  let k = 0;
  for (const [ref, o] of imgs) {
    onProgress?.(++k, imgs.length);
    if (masks.has(ref.toString())) continue;
    const s = o as PDFRawStream;
    const w = num(s.dict, 'Width'), hgt = num(s.dict, 'Height');
    if (w < minSize || hgt < minSize) continue;
    const page = (pageOf.get(ref.toString()) ?? -1) + 1;
    const filters = filterNames(s.dict);
    const last = filters[filters.length - 1];
    const base = `page${page || 'x'}-img${out.length + 1}`;
    try {
      if (filters.length === 1 && last === 'DCTDecode') {
        const cs = csInfo(d, s.dict);
        if (cs.n === 4) { out.push({ name: `${base}.png`, ...(await jpegCmykToPng(s.contents, w, hgt)), width: w, height: hgt, page }); continue; }
        out.push({ name: `${base}.jpg`, bytes: s.contents.slice().buffer as ArrayBuffer, type: 'image/jpeg', width: w, height: hgt, page });
      } else if (filters.length === 1 && last === 'JPXDecode') {
        out.push({ name: `${base}.jp2`, bytes: s.contents.slice().buffer as ArrayBuffer, type: 'image/jp2', width: w, height: hgt, page });
      } else if (filters.every((f) => f === 'FlateDecode' || f === 'LZWDecode' || f === 'ASCII85Decode' || f === 'ASCIIHexDecode' || f === 'RunLengthDecode')) {
        const raw = L.decodePDFRawStream(s).decode();
        const px = await rawToRgba(d, s.dict, raw, w, hgt);
        if (!px) continue;
        const smo = s.dict.lookup(PDFName.of('SMask'));
        const sm = smo instanceof PDFRawStream ? smo : null;
        if (sm && num(sm.dict, 'Width') === w && num(sm.dict, 'Height') === hgt && filterNames(sm.dict).every((f) => f === 'FlateDecode')) {
          const a = unpredict(L.decodePDFRawStream(sm).decode(), sm.dict, w, 1, num(sm.dict, 'BitsPerComponent') || 8);
          if (num(sm.dict, 'BitsPerComponent') === 8 || !num(sm.dict, 'BitsPerComponent')) for (let i = 0; i < w * hgt; i++) px[i * 4 + 3] = a[i];
        }
        const c = new OffscreenCanvas(w, hgt);
        c.getContext('2d')!.putImageData(new ImageData(px as Uint8ClampedArray<ArrayBuffer>, w, hgt), 0, 0);
        out.push({ name: `${base}.png`, bytes: await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer(), type: 'image/png', width: w, height: hgt, page });
      }
    } catch (e) { console.warn('skip image', ref.toString(), e); }
  }
  return out;

  function num(dict: PDFDict, key: string): number {
    const v = dict.lookup(PDFName.of(key));
    return v && 'asNumber' in v ? (v as unknown as { asNumber(): number }).asNumber() : 0;
  }
  function filterNames(dict: PDFDict): string[] {
    const f = dict.lookup(PDFName.of('Filter'));
    if (!f) return [];
    if (f instanceof L.PDFArray) return f.asArray().map((x) => x.toString().slice(1));
    return [f.toString().slice(1)];
  }
}

/** Colour space info: components per pixel, and an indexed lookup table if any. */
function csInfo(d: PDFDocument, dict: PDFDict): { n: number; lut?: Uint8Array; baseN?: number } {
  // PDFName etc. are only needed via toString(), so this works without the module handle.
  const get = (o: unknown): unknown => (o && typeof o === 'object' && 'objectNumber' in (o as object) ? d.context.lookup(o as never) : o);
  const cs = get(dict.get(nameOf('ColorSpace')));
  const nOf = (c: unknown): number => {
    c = get(c);
    const s = String(c);
    if (s === '/DeviceGray' || s === '/CalGray' || s === '/G') return 1;
    if (s === '/DeviceRGB' || s === '/CalRGB' || s === '/RGB' || s === '/Lab') return 3;
    if (s === '/DeviceCMYK' || s === '/CMYK') return 4;
    const arr = c as PDFArray;
    if (arr && typeof arr === 'object' && 'asArray' in arr) {
      const items = arr.asArray();
      const kind = String(items[0]);
      if (kind === '/ICCBased') { const st = get(items[1]) as PDFRawStream; const N = st?.dict?.lookup(nameOf('N')); return N ? +String(N) : 3; }
      if (kind === '/CalRGB' || kind === '/Lab') return 3;
      if (kind === '/CalGray') return 1;
      if (kind === '/DeviceN') return (get(items[1]) as PDFArray).size();
      if (kind === '/Separation') return 1;
    }
    return 3;
  };
  const arr = cs as PDFArray;
  if (arr && typeof arr === 'object' && 'asArray' in arr && ['/Indexed', '/I'].includes(String(arr.asArray()[0]))) {
    const items = arr.asArray();
    const lutObj = get(items[3]) as { contents?: Uint8Array; asBytes?: () => Uint8Array; decodeText?: () => string } | undefined;
    let lut: Uint8Array | undefined;
    if (lutObj && 'asBytes' in lutObj && lutObj.asBytes) lut = lutObj.asBytes();
    else if (lutObj && 'contents' in lutObj && lutObj.contents) lut = lutObj.contents;
    return { n: 1, lut, baseN: nOf(items[1]) };
  }
  return { n: nOf(cs) };
}
let _names: typeof import('pdf-lib')['PDFName'] | null = null;
const nameOf = (k: string) => _names!.of(k);

async function rawToRgba(d: PDFDocument, dict: PDFDict, raw: Uint8Array, w: number, h: number): Promise<Uint8ClampedArray | null> {
  const L = await lib(); _names = L.PDFName;
  const bpc = +(String(dict.lookup(L.PDFName.of('BitsPerComponent')) ?? '8'));
  const mask = String(dict.lookup(L.PDFName.of('ImageMask')) ?? '') === 'true';
  const cs = mask ? { n: 1 } : csInfo(d, dict);
  const n = cs.n;
  const data = unpredict(raw, dict, w, n, bpc);
  const px = new Uint8ClampedArray(w * h * 4);
  const rowBytes = Math.ceil((w * n * bpc) / 8);
  const sample = (row: number, i: number): number => {          // i-th sample in the row, scaled to 0..255 (raw index for indexed)
    if (bpc === 8) return data[row * rowBytes + i];
    if (bpc === 16) return data[row * rowBytes + i * 2];
    const bit = i * bpc, byte = data[row * rowBytes + (bit >> 3)];
    const v = (byte >> (8 - bpc - (bit & 7))) & ((1 << bpc) - 1);
    return cs.lut || mask ? v : Math.round((v * 255) / ((1 << bpc) - 1));
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    if (mask) { const v = sample(y, x); px[o] = px[o + 1] = px[o + 2] = v ? 255 : 0; px[o + 3] = 255; continue; }
    if (cs.lut) {
      const bn = cs.baseN ?? 3, idx = sample(y, x) * bn;
      if (bn === 1) px[o] = px[o + 1] = px[o + 2] = cs.lut[idx];
      else if (bn === 4) cmyk(cs.lut[idx], cs.lut[idx + 1], cs.lut[idx + 2], cs.lut[idx + 3], px, o);
      else { px[o] = cs.lut[idx]; px[o + 1] = cs.lut[idx + 1]; px[o + 2] = cs.lut[idx + 2]; }
    } else if (n === 1) px[o] = px[o + 1] = px[o + 2] = sample(y, x);
    else if (n === 3) { px[o] = sample(y, x * 3); px[o + 1] = sample(y, x * 3 + 1); px[o + 2] = sample(y, x * 3 + 2); }
    else if (n === 4) cmyk(sample(y, x * 4), sample(y, x * 4 + 1), sample(y, x * 4 + 2), sample(y, x * 4 + 3), px, o);
    else return null;
    px[o + 3] = 255;
  }
  return px;
}

function cmyk(c: number, m: number, y: number, k: number, px: Uint8ClampedArray, o: number) {
  px[o] = 255 - Math.min(255, c + k); px[o + 1] = 255 - Math.min(255, m + k); px[o + 2] = 255 - Math.min(255, y + k);
}

/** Undo PNG (10–15) and TIFF (2) predictors from /DecodeParms. */
function unpredict(data: Uint8Array, dict: PDFDict, w: number, n: number, bpc: number): Uint8Array {
  const dp = dict.toString().match(/\/Predictor\s+(\d+)/);
  const pred = dp ? +dp[1] : 1;
  if (pred < 2) return data;
  const colors = +(dict.toString().match(/\/Colors\s+(\d+)/)?.[1] ?? n);
  const columns = +(dict.toString().match(/\/Columns\s+(\d+)/)?.[1] ?? w);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const row = Math.ceil((columns * colors * bpc) / 8);
  if (pred === 2) {
    const out = data.slice();
    if (bpc === 8) for (let r = 0; r * row < out.length; r++) for (let i = bpp; i < row; i++) out[r * row + i] = (out[r * row + i] + out[r * row + i - bpp]) & 255;
    return out;
  }
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let r = 0; r < rows; r++) {
    const ft = data[r * (row + 1)], src = r * (row + 1) + 1, dst = r * row;
    for (let i = 0; i < row; i++) {
      const a = i >= bpp ? out[dst + i - bpp] : 0, b = r ? out[dst - row + i] : 0, c = r && i >= bpp ? out[dst - row + i - bpp] : 0;
      const x = data[src + i];
      let v = x;
      if (ft === 1) v = x + a; else if (ft === 2) v = x + b; else if (ft === 3) v = x + ((a + b) >> 1);
      else if (ft === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      out[dst + i] = v & 255;
    }
  }
  return out;
}

/** CMYK JPEGs: browsers decode them (often inverted, Adobe-style), so re-encode as PNG via a canvas. */
async function jpegCmykToPng(jpg: Uint8Array, w: number, h: number): Promise<{ bytes: ArrayBuffer; type: string }> {
  const bmp = await createImageBitmap(new Blob([jpg.slice()], { type: 'image/jpeg' }));
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d')!.drawImage(bmp, 0, 0, w, h);
  return { bytes: await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer(), type: 'image/png' };
}

// ---------- PDF/A ----------

export interface PdfAResult { bytes: ArrayBuffer; warnings: string[] }

/**
 * Convert to PDF/A-2b (archival), best effort: adds the XMP identification and an sRGB output intent,
 * removes what PDF/A forbids (encryption, JavaScript, launch actions, embedded files that aren't PDF/A,
 * transparency groups are allowed in PDF/A-2), and gives the file an ID. PDF/A also requires every font to be
 * embedded; fonts that aren't are reported as warnings (choose "Convert pages to images" to fix those).
 */
export async function toPdfA(engine: Engine, bytes: ArrayBuffer, o: { rasterize: 'never' | 'if-needed' | 'always'; dpi: number }, onProgress?: (msg: string) => void): Promise<PdfAResult> {
  const L = await lib();
  const { PDFName, PDFDict, PDFRawStream, PDFHexString, PDFString } = L;
  const warnings: string[] = [];
  if (await isEncrypted(bytes)) throw new Error('This PDF is password-protected. Unlock it first, then convert it to PDF/A.');
  let d = await load(bytes);
  const missing = unembeddedFonts(d, L);
  if (o.rasterize === 'always' || (o.rasterize === 'if-needed' && missing.length)) {
    onProgress?.('Converting pages to images…');
    const r = await rasterize(engine, bytes, o.dpi, onProgress);
    // Put the original text back as an invisible layer, so the archive copy stays searchable and selectable.
    // (PDF/A exempts invisible text — rendering mode 3 — from the font-embedding rule.)
    const { addTextLayer } = await import('../pdftools');
    d = await load(await addTextLayer(await save(r.doc), r.words));
    warnings.push(o.rasterize === 'always' ? 'Pages were converted to images; the text is kept as an invisible searchable layer.' : `Fonts that weren't embedded (${missing.slice(0, 4).join(', ')}${missing.length > 4 ? '…' : ''}) were fixed by converting the pages to images; the text is kept as an invisible searchable layer.`);
  } else if (missing.length) {
    warnings.push(`Some fonts aren't embedded (${missing.slice(0, 4).join(', ')}${missing.length > 4 ? '…' : ''}), which PDF/A doesn't allow. Strict validators will reject the file; choose “Convert pages to images if needed” to fix it.`);
  }
  // Forbidden content.
  const cat = d.catalog;
  cat.lookupMaybe(PDFName.of('Names'), PDFDict)?.delete(PDFName.of('JavaScript'));
  cat.lookupMaybe(PDFName.of('Names'), PDFDict)?.delete(PDFName.of('EmbeddedFiles'));
  cat.delete(PDFName.of('OpenAction')); cat.delete(PDFName.of('AA'));
  const af = cat.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (af) { af.delete(PDFName.of('XFA')); af.delete(PDFName.of('NeedAppearances')); }
  for (const p of d.getPages()) {
    p.node.delete(PDFName.of('AA'));
    const annots = p.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const a = annots.lookup(i, PDFDict);
      const sub = a.get(PDFName.of('Subtype'))?.toString();
      if (sub === '/FileAttachment' || sub === '/Sound' || sub === '/Movie' || sub === '/Screen' || sub === '/3D' || sub === '/RichMedia') { annots.remove(i); continue; }
      a.delete(PDFName.of('AA'));
      const act = a.lookupMaybe(PDFName.of('A'), PDFDict);
      const s = act?.get(PDFName.of('S'))?.toString();
      if (s && ['/JavaScript', '/Launch', '/Sound', '/Movie', '/ImportData', '/ResetForm', '/SubmitForm'].includes(s)) a.delete(PDFName.of('A'));
      if (sub !== '/Popup' && sub !== '/Link') a.set(PDFName.of('F'), d.context.obj(4));     // Print flag required
    }
  }
  // Output intent with an sRGB profile.
  const icc = d.context.flateStream(srgbProfile(), { N: 3 });
  const iccRef = d.context.register(icc);
  const intent = d.context.obj({ Type: 'OutputIntent', S: 'GTS_PDFA1', OutputConditionIdentifier: PDFString.of('sRGB IEC61966-2.1'), Info: PDFString.of('sRGB IEC61966-2.1'), DestOutputProfile: iccRef });
  cat.set(PDFName.of('OutputIntents'), d.context.obj([intent]));
  // Metadata: Info dictionary and matching XMP.
  const now = new Date();
  const title = d.getTitle() ?? '', author = d.getAuthor() ?? '', subject = d.getSubject() ?? '', keywords = d.getKeywords() ?? '';
  const producer = 'Polar Puppy (pdf-lib)', creator = d.getCreator() || 'Polar Puppy';
  const created = d.getCreationDate() ?? now;
  d.setProducer(producer); d.setCreator(creator); d.setModificationDate(now); d.setCreationDate(created);
  const xmp = xmpPacket({ title, author, subject, keywords, producer, creator, created, modified: now });
  const meta = d.context.stream(new TextEncoder().encode(xmp), { Type: 'Metadata', Subtype: 'XML' });
  cat.set(PDFName.of('Metadata'), d.context.register(meta));
  if (!cat.get(PDFName.of('Lang'))) cat.set(PDFName.of('Lang'), PDFString.of('en'));
  // Trailer ID.
  const id = PDFHexString.of([...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
  d.context.trailerInfo.ID = d.context.obj([id, id]);
  void PDFRawStream;
  const out = (await d.save({ useObjectStreams: false })).buffer as ArrayBuffer;   // PDF/A-2 allows object streams, but plain xref is the safest for old validators
  return { bytes: out, warnings };
}

function unembeddedFonts(d: PDFDocument, L: typeof import('pdf-lib')): string[] {
  const { PDFName, PDFDict, PDFArray } = L;
  const out = new Set<string>();
  for (const [, o] of d.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFDict) || o.get(PDFName.of('Type'))?.toString() !== '/Font') continue;
    const sub = o.get(PDFName.of('Subtype'))?.toString();
    if (sub === '/Type3') continue;
    let fd = o.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
    if (sub === '/Type0') {
      const desc = o.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray);
      fd = desc ? (desc.lookup(0, PDFDict).lookupMaybe(PDFName.of('FontDescriptor'), PDFDict)) : undefined;
    }
    const embedded = fd && (fd.get(PDFName.of('FontFile')) || fd.get(PDFName.of('FontFile2')) || fd.get(PDFName.of('FontFile3')));
    if (!embedded) out.add((o.get(PDFName.of('BaseFont'))?.toString() ?? '/unknown').slice(1).replace(/^[A-Z]{6}\+/, ''));
  }
  return [...out];
}

type Word = { text: string; x0: number; y0: number; x1: number; y1: number };

/** Rebuild the document with each page as a JPEG image at `dpi`; also return each page's words and their boxes. */
async function rasterize(engine: Engine, bytes: ArrayBuffer, dpi: number, onProgress?: (msg: string) => void): Promise<{ doc: PDFDocument; words: { index: number; words: Word[] }[] }> {
  const { PDFDocument } = await lib();
  const out = await PDFDocument.create();
  const words: { index: number; words: Word[] }[] = [];
  await withDoc(engine, bytes, async (doc) => {
    for (const p of doc.pages) {
      onProgress?.(`Converting page ${p.index + 1} of ${doc.pageCount} to an image…`);
      const runs = await engine.getPageTextRuns(doc, p).toPromise().catch(() => ({ runs: [] }));
      const list: Word[] = [];
      for (const r of runs.runs) {
        // split the run into words, sharing its width out by character count
        const { x, y } = r.rect.origin, { width, height } = r.rect.size, n = r.text.length || 1;
        for (const m of r.text.matchAll(/\S+/g)) {
          const a = m.index ?? 0, b = a + m[0].length;
          list.push({ text: m[0], x0: x + (width * a) / n, x1: x + (width * b) / n, y0: y, y1: y + height });
        }
      }
      words.push({ index: p.index, words: list });
      const blob = await engine.renderPage(doc, p, { scaleFactor: dpi / 72, dpr: 1, imageType: 'image/jpeg', imageQuality: 0.88, withAnnotations: true }).toPromise();
      const img = await out.embedJpg(await blob.arrayBuffer());
      const pg = out.addPage([p.size.width, p.size.height]);
      pg.drawImage(img, { x: 0, y: 0, width: p.size.width, height: p.size.height });
    }
  });
  return { doc: out, words };
}

function xmpPacket(m: { title: string; author: string; subject: string; keywords: string; producer: string; creator: string; created: Date; modified: Date }): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const alt = (s: string) => `<rdf:Alt><rdf:li xml:lang="x-default">${esc(s)}</rdf:li></rdf:Alt>`;
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
<pdfaid:part>2</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance>
<dc:format>application/pdf</dc:format>
${m.title ? `<dc:title>${alt(m.title)}</dc:title>` : ''}
${m.author ? `<dc:creator><rdf:Seq><rdf:li>${esc(m.author)}</rdf:li></rdf:Seq></dc:creator>` : ''}
${m.subject ? `<dc:description>${alt(m.subject)}</dc:description>` : ''}
${m.keywords ? `<pdf:Keywords>${esc(m.keywords)}</pdf:Keywords>` : ''}
<pdf:Producer>${esc(m.producer)}</pdf:Producer>
<xmp:CreatorTool>${esc(m.creator)}</xmp:CreatorTool>
<xmp:CreateDate>${iso(m.created)}</xmp:CreateDate>
<xmp:ModifyDate>${iso(m.modified)}</xmp:ModifyDate>
<xmp:MetadataDate>${iso(m.modified)}</xmp:MetadataDate>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

/**
 * A minimal ICC v2 display profile for sRGB (D65 primaries adapted to D50, gamma ≈ 2.2 via the sRGB
 * parametric curve sampled into a 1024-entry table). Generated here so no third-party profile file is needed.
 */
export function srgbProfile(): Uint8Array {
  const s15 = (v: number) => Math.round(v * 65536) | 0;
  const tags: [string, Uint8Array][] = [];
  const xyz = (x: number, y: number, z: number) => { const b = new DataView(new ArrayBuffer(20)); b.setUint32(0, 0x58595a20); b.setInt32(8, s15(x)); b.setInt32(12, s15(y)); b.setInt32(16, s15(z)); return new Uint8Array(b.buffer); };
  const text = (s: string) => { const b = new Uint8Array(8 + s.length + 1); new DataView(b.buffer).setUint32(0, 0x74657874); b.set(new TextEncoder().encode(s), 8); return b; };
  const desc = (s: string) => {
    const n = s.length + 1, b = new Uint8Array(12 + n + 12 + 67);
    const v = new DataView(b.buffer); v.setUint32(0, 0x64657363); v.setUint32(8, n); b.set(new TextEncoder().encode(s), 12);
    return b;
  };
  const N = 1024, curve = new Uint8Array(12 + N * 2), cv = new DataView(curve.buffer);
  cv.setUint32(0, 0x63757276); cv.setUint32(8, N);
  for (let i = 0; i < N; i++) { const x = i / (N - 1); const y = x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; cv.setUint16(12 + i * 2, Math.round(y * 65535)); }
  tags.push(['desc', desc('sRGB IEC61966-2.1')], ['cprt', text('No copyright, use freely')], ['wtpt', xyz(0.9642, 1, 0.8249)],
    ['rXYZ', xyz(0.4361, 0.2225, 0.0139)], ['gXYZ', xyz(0.3851, 0.7169, 0.0971)], ['bXYZ', xyz(0.1431, 0.0606, 0.7141)],
    ['rTRC', curve], ['gTRC', curve], ['bTRC', curve]);
  // Layout: header (128) + tag count + table, then tag data (shared curve stored once), 4-byte aligned.
  const tableLen = 4 + tags.length * 12;
  let off = 128 + tableLen;
  const placed = new Map<Uint8Array, number>();
  const entries: [string, number, number][] = [];
  for (const [sig, data] of tags) {
    if (!placed.has(data)) { placed.set(data, off); off += (data.length + 3) & ~3; }
    entries.push([sig, placed.get(data)!, data.length]);
  }
  const out = new Uint8Array(off), v = new DataView(out.buffer);
  v.setUint32(0, off); v.setUint32(4, 0); v.setUint32(8, 0x02100000);
  out.set(new TextEncoder().encode('mntrRGB XYZ '), 12);
  v.setUint16(24, 2024); v.setUint16(26, 1); v.setUint16(28, 1);
  out.set(new TextEncoder().encode('acsp'), 36);
  v.setUint32(64, 0);                                     // perceptual intent
  v.setInt32(68, s15(0.9642)); v.setInt32(72, s15(1)); v.setInt32(76, s15(0.8249));   // D50 illuminant
  v.setUint32(128, tags.length);
  entries.forEach(([sig, o, len], i) => { out.set(new TextEncoder().encode(sig), 132 + i * 12); v.setUint32(136 + i * 12, o); v.setUint32(140 + i * 12, len); });
  for (const [data, o] of placed) out.set(data, o);
  return out;
}

// ---------- Split helpers ----------

export type SplitMode = { kind: 'each' } | { kind: 'every'; n: number } | { kind: 'ranges'; groups: number[][] } | { kind: 'size'; maxBytes: number };

/** Groups of 0-based page indices for a split. ('size' is resolved by the caller, which measures parts.) */
export function splitGroups(count: number, mode: SplitMode): number[][] {
  const all = Array.from({ length: count }, (_, i) => i);
  if (mode.kind === 'each') return all.map((i) => [i]);
  if (mode.kind === 'every') { const out: number[][] = []; for (let i = 0; i < count; i += mode.n) out.push(all.slice(i, i + mode.n)); return out; }
  if (mode.kind === 'ranges') return mode.groups;
  return [all];
}
