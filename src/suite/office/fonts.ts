// Bundled fonts for the office → PDF converters. The same TTF files are used twice: as @font-face faces
// inside the offscreen layout iframe (so the browser measures text with exactly the metrics we embed) and,
// subset, inside the PDF. All are SIL OFL 1.1 — see public/fonts/LICENSES.md.
//
// Every font name a document asks for is mapped onto one of five families: Liberation Sans/Serif/Mono
// (metric-compatible with Arial/Times New Roman/Courier New), Carlito (≙ Calibri) and Caladea (≙ Cambria).
// Glyphs those lack fall back to Noto Sans, Noto Sans Symbols 2 and Noto Sans Math (regular only).

export type Family = 'sans' | 'serif' | 'mono' | 'carlito' | 'caladea';
export type Fallback = 'noto' | 'sym2' | 'math';
/** A concrete face: `sans-b`, `serif-bi`, `carlito-`, or a fallback name. */
export type FaceKey = string;

const FILES: Record<Family, string> = {
  sans: 'LiberationSans', serif: 'LiberationSerif', mono: 'LiberationMono', carlito: 'Carlito', caladea: 'Caladea',
};
const FALLBACK_FILES: Record<Fallback, string> = { noto: 'NotoSans-Regular', sym2: 'NotoSansSymbols2-Regular', math: 'NotoSansMath-Regular' };
export const FALLBACKS: Fallback[] = ['noto', 'sym2', 'math'];

const cssName = (f: Family | Fallback) => `PP ${f}`;
/** The CSS font-family list to use for a mapped family (primary + glyph fallbacks). */
export const familyCss = (f: Family) => [f, ...FALLBACKS].map((x) => `'${cssName(x as Family)}'`).join(', ');

const variant = (bold: boolean, italic: boolean) => (bold ? (italic ? 'BoldItalic' : 'Bold') : italic ? 'Italic' : 'Regular');
export const faceKey = (f: Family, bold: boolean, italic: boolean): FaceKey => `${f}-${bold ? 'b' : ''}${italic ? 'i' : ''}`;

function faceFile(key: FaceKey): string {
  if (key in FALLBACK_FILES) return FALLBACK_FILES[key as Fallback];
  const [f, v] = key.split('-');
  return `${FILES[f as Family]}-${variant(v.includes('b'), v.includes('i'))}`;
}
const fontUrl = (key: FaceKey) => new URL(`fonts/${faceFile(key)}.ttf`, document.baseURI).href;

// ---------- Name → family ----------

const SERIF = /^(times|tinos|liberation serif|georgia|garamond|eb garamond|book antiqua|palatino|constantia|baskerville|bookman|century|minion|noto serif|pt serif|dejavu serif|droid serif|source serif|merriweather|lora|playfair|cormorant|crimson|libre baskerville|charter|bitstream charter|hoefler|didot|bodoni|rockwell|cochin|perpetua|sylfaen|mincho|ms mincho|serif$)/;
const MONO = /^(courier|consolas|menlo|monaco|lucida console|lucida sans typewriter|liberation mono|cousine|source code|monospace$|ui-monospace|sf mono|dejavu sans mono|roboto mono|fira (code|mono)|jetbrains|andale mono|noto (sans )?mono|ubuntu mono|inconsolata|cascadia|ibm plex mono|ocr a)/;
const CARLITO = /^(calibri|carlito|candara|corbel)/;
const CALADEA = /^(cambria|caladea)/;
const SANS = /^(arial|helvetica|liberation sans|arimo|verdana|tahoma|segoe|aptos|roboto|open sans|lato|inter|noto sans|dejavu sans|ubuntu|trebuchet|gill sans|franklin|futura|avenir|myriad|source sans|montserrat|system-ui|-apple-system|ui-sans-serif|sans-serif$|lucida|century gothic|ms gothic|meiryo|yu gothic)/;

/** Pick a family for a CSS font-family list (or a single Office font name). */
export function classifyFont(list: string): Family {
  for (const raw of list.split(',')) {
    const n = raw.trim().replace(/^["']|["']$/g, '').toLowerCase();
    if (!n) continue;
    if (CARLITO.test(n)) return 'carlito';
    if (CALADEA.test(n)) return 'caladea';
    if (MONO.test(n)) return 'mono';
    if (SERIF.test(n) && !/sans/.test(n)) return 'serif';
    if (SANS.test(n)) return 'sans';
    if (n.startsWith('pp ')) { const f = n.slice(3); if (f in FILES) return f as Family; }
  }
  return 'sans';
}

/** Common Office names aliased straight to our files, so the browser never picks a system font for them. */
const ALIASES: Record<Family, string[]> = {
  sans: ['Arial', 'Helvetica', 'Helvetica Neue', 'Liberation Sans', 'Arimo', 'Aptos', 'Segoe UI', 'Verdana', 'Tahoma'],
  serif: ['Times New Roman', 'Times', 'Liberation Serif', 'Tinos', 'Georgia', 'Garamond', 'Book Antiqua', 'Palatino Linotype'],
  mono: ['Courier New', 'Courier', 'Liberation Mono', 'Cousine', 'Consolas', 'Lucida Console'],
  carlito: ['Calibri', 'Calibri Light', 'Carlito'],
  caladea: ['Cambria', 'Caladea'],
};

/** @font-face rules for the iframe: our families, their aliases, the fallbacks. Faces load lazily, on use. */
export function fontFaceCss(): string {
  let css = '';
  const face = (name: string, key: FaceKey, weight: string, style: string) =>
    (css += `@font-face{font-family:"${name}";src:url("${fontUrl(key)}") format("truetype");font-weight:${weight};font-style:${style};}\n`);
  for (const f of Object.keys(FILES) as Family[]) {
    for (const name of [cssName(f), ...ALIASES[f]]) for (const b of [false, true]) for (const i of [false, true])
      face(name, faceKey(f, b, i), b ? '700' : '400', i ? 'italic' : 'normal');
  }
  // Fallbacks cover every weight/style so the browser never synthesises bold/italic we can't reproduce.
  for (const f of FALLBACKS) for (const s of ['normal', 'italic']) face(cssName(f), f, '100 900', s);
  return css;
}

// ---------- Bytes & glyph coverage (for the PDF side) ----------

type FkFont = { hasGlyphForCodePoint(cp: number): boolean; ascent: number; descent: number; unitsPerEm: number };
const bytesCache = new Map<FaceKey, Promise<Uint8Array | null>>();
const fkCache = new Map<FaceKey, Promise<FkFont | null>>();

/** Fetch a face's TTF (HTTP-cached; the iframe has usually already loaded it). null if unavailable. */
export function faceBytes(key: FaceKey): Promise<Uint8Array | null> {
  let p = bytesCache.get(key);
  if (!p) {
    p = fetch(fontUrl(key)).then(async (r) => (r.ok ? padGlyphs(new Uint8Array(await r.arrayBuffer())) : null)).catch(() => null);
    bytesCache.set(key, p);
  }
  return p;
}

/** Parsed font (fontkit) for coverage checks and vertical metrics. */
export function faceInfo(key: FaceKey): Promise<FkFont | null> {
  let p = fkCache.get(key);
  if (!p) {
    p = (async () => {
      const b = await faceBytes(key);
      if (!b) return null;
      const fontkit = (await import('@pdf-lib/fontkit')).default as unknown as { create(b: Uint8Array): FkFont };
      try { return fontkit.create(b); } catch { return null; }
    })();
    fkCache.set(key, p);
  }
  return p;
}

/**
 * fontkit's subsetter writes a short-format `loca` when it can, which halves every offset — so a font whose
 * glyph records have odd lengths (Carlito does) comes out with garbled glyphs. Re-pack such fonts with
 * 4-byte-aligned glyphs and a long `loca` before handing them to pdf-lib. Returns the input when not needed.
 */
export function padGlyphs(b: Uint8Array): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint16(4);
  const tabs = new Map<string, { off: number; len: number }>();
  for (let i = 0; i < n; i++) {
    const r = 12 + 16 * i;
    tabs.set(String.fromCharCode(b[r], b[r + 1], b[r + 2], b[r + 3]), { off: dv.getUint32(r + 8), len: dv.getUint32(r + 12) });
  }
  const head = tabs.get('head'), loca = tabs.get('loca'), glyf = tabs.get('glyf'), maxp = tabs.get('maxp');
  if (!head || !loca || !glyf || !maxp) return b;
  const long = dv.getInt16(head.off + 50) === 1, ng = dv.getUint16(maxp.off + 4);
  const at = (i: number) => (long ? dv.getUint32(loca.off + 4 * i) : dv.getUint16(loca.off + 2 * i) * 2);
  let odd = false;
  for (let i = 0; i < ng; i++) if ((at(i + 1) - at(i)) % 2) { odd = true; break; }
  if (!odd) return b;
  const parts: Uint8Array[] = [], offs = new Uint32Array(ng + 1);
  let pos = 0;
  for (let i = 0; i < ng; i++) {
    offs[i] = pos;
    const g = b.subarray(glyf.off + at(i), glyf.off + at(i + 1));
    const padded = new Uint8Array((g.length + 3) & ~3);
    padded.set(g);
    parts.push(padded);
    pos += padded.length;
  }
  offs[ng] = pos;
  const newGlyf = new Uint8Array(pos);
  pos = 0;
  for (const p of parts) { newGlyf.set(p, pos); pos += p.length; }
  const newLoca = new Uint8Array(4 * (ng + 1));
  const lv = new DataView(newLoca.buffer);
  offs.forEach((o, i) => lv.setUint32(4 * i, o));
  const newHead = b.slice(head.off, head.off + head.len);
  new DataView(newHead.buffer).setInt16(50, 1);
  const data = new Map<string, Uint8Array>();
  for (const [t, { off, len }] of tabs) data.set(t, t === 'glyf' ? newGlyf : t === 'loca' ? newLoca : t === 'head' ? newHead : b.subarray(off, off + len));
  let size = 12 + 16 * n;
  for (const d of data.values()) size += (d.length + 3) & ~3;
  const out = new Uint8Array(size), ov = new DataView(out.buffer);
  out.set(b.subarray(0, 12));
  let p = 12 + 16 * n, i = 0;
  for (const [t, d] of data) {
    const r = 12 + 16 * i++;
    for (let k = 0; k < 4; k++) out[r + k] = t.charCodeAt(k);
    ov.setUint32(r + 8, p); ov.setUint32(r + 12, d.length);
    out.set(d, p);
    p += (d.length + 3) & ~3;
  }
  return out;
}

/** Map Symbol/Wingdings private-use code points (Word bullets) to real Unicode. */
const PUA: Record<number, string> = {
  0xf0b7: '•', 0xf0a7: '▪', 0xf0d8: '➢', 0xf0fc: '✓', 0xf076: '❖', 0xf06e: '■', 0xf071: '❑', 0xf06c: '●',
  0xf0a1: '○', 0xf0fb: '✗', 0xf0e0: '→', 0xf0e8: '➔', 0xf0f0: '⇨', 0xf0a8: '♦', 0xf0d2: '®', 0xf0e3: '©', 0xf02d: '−',
};
export const fixPua = (s: string) => (/[\uf000-\uf0ff]/.test(s) ? s.replace(/[\uf000-\uf0ff]/g, (c) => PUA[c.charCodeAt(0)] ?? '•') : s);
