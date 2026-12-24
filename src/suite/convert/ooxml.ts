// Shared helpers for writing Office Open XML packages (docx/xlsx/pptx) by hand: XML escaping, zipping,
// a tiny PNG wrapper, image dimension sniffing and the boilerplate parts every package needs.
import { zipSync, strToU8 } from 'fflate';

/** Escape text for XML content/attributes, dropping characters XML 1.0 forbids (controls, lone surrogates…). */
export function esc(s: string): string {
  return s
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
export const EMU = 12700;                       // EMUs per point
export const emu = (pt: number) => Math.max(0, Math.round(pt * EMU));
export const twip = (pt: number) => Math.round(pt * 20);

/** Zip a package. `[Content_Types].xml` goes first (some readers sniff it); images are stored, XML deflated. */
export function pack(files: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
  const names = Object.keys(files).sort((a, b) => (a === '[Content_Types].xml' ? -1 : b === '[Content_Types].xml' ? 1 : 0));
  for (const n of names) {
    const v = files[n];
    entries[n] = typeof v === 'string' ? [strToU8(v), { level: 6 }] : [v, { level: /\.(png|jpe?g)$/i.test(n) ? 0 : 6 }];
  }
  return zipSync(entries, { mtime: new Date('2025-01-01T00:00:00Z') });
}

/** `[Content_Types].xml` from extension defaults plus per-part overrides. */
export function contentTypes(overrides: Record<string, string>, images = true): string {
  return XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + (images ? '<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>' : '')
    + Object.entries(overrides).map(([p, t]) => `<Override PartName="${esc(p)}" ContentType="${t}"/>`).join('')
    + '</Types>';
}

/** A `.rels` part. Each entry: [id, type suffix after …/relationships/ (or a full URI), target]. */
export function rels(list: [string, string, string][]): string {
  return XML + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type.includes('://') ? type : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + type}" Target="${esc(target)}"/>`).join('')
    + '</Relationships>';
}

/** Package-level rels + core/app properties shared by all three formats. */
export function packageParts(mainType: string, mainTarget: string, title: string, app: string): Record<string, string> {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return {
    '_rels/.rels': rels([['rId1', mainType, mainTarget],
      ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'],
      ['rId3', 'extended-properties', 'docProps/app.xml']]),
    'docProps/core.xml': XML + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
      + `<dc:title>${esc(title)}</dc:title><dc:creator>Polar Puppy</dc:creator>`
      + `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`,
    'docProps/app.xml': XML + `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>${esc(app)}</Application></Properties>`,
  };
}
export const CORE_TYPES = {
  '/docProps/core.xml': 'application/vnd.openxmlformats-package.core-properties+xml',
  '/docProps/app.xml': 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
};

// ---------- Images ----------

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b: Uint8Array): number { let c = ~0; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return ~c >>> 0; }

/** Wrap already-zlib-compressed, PNG-filtered scanlines into a PNG file (8 bits/channel). */
export function png(w: number, h: number, colorType: 0 | 2 | 6, idat: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
    dv.setUint32(0, data.length); out.set(strToU8(type), 4); out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr[8] = 8; ihdr[9] = colorType;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Pixel size of a PNG or JPEG, or null if unrecognised. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) return { w: dv.getUint32(16), h: dv.getUint32(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: dv.getUint16(i + 5), w: dv.getUint16(i + 7) };
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + dv.getUint16(i + 2);
    }
  }
  return null;
}

/** Hex colour for OOXML (RRGGBB) from 0–255 channels. */
export const hex = (r: number, g: number, b: number) => [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
