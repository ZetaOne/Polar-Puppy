// Small helpers for reading Office Open XML packages (xlsx/pptx): unzip, XML, relationships, colours.

export interface Pkg { files: Record<string, Uint8Array>; text(p: string): string | null; xml(p: string): Document | null; rels(p: string): Map<string, { target: string; type: string; external: boolean }> }

/** Open a zip package. */
export async function openPkg(file: Blob, kind: string): Promise<Pkg> {
  const { unzipSync, strFromU8 } = await import('fflate');
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(new Uint8Array(await file.arrayBuffer())); } catch { throw new Error(`This file is not a valid ${kind} document.`); }
  const xmlCache = new Map<string, Document | null>();
  const text = (p: string) => (files[p] ? strFromU8(files[p]) : null);
  const xml = (p: string) => {
    if (!xmlCache.has(p)) { const t = text(p); xmlCache.set(p, t ? new DOMParser().parseFromString(t, 'application/xml') : null); }
    return xmlCache.get(p)!;
  };
  const rels = (p: string) => {
    const dir = p.slice(0, p.lastIndexOf('/') + 1);
    const doc = xml(`${dir}_rels/${p.slice(dir.length)}.rels`);
    const m = new Map<string, { target: string; type: string; external: boolean }>();
    for (const r of kids(doc?.documentElement, 'Relationship')) {
      const external = r.getAttribute('TargetMode') === 'External';
      const t = r.getAttribute('Target') ?? '';
      m.set(r.getAttribute('Id') ?? '', { target: external ? t : resolvePath(dir, t), type: (r.getAttribute('Type') ?? '').replace(/^.*\//, ''), external });
    }
    return m;
  };
  return { files, text, xml, rels };
}

/** Resolve a relationship target against the source part's folder. */
export function resolvePath(dir: string, t: string): string {
  if (t.startsWith('/')) return t.slice(1);
  const parts = (dir + t).split('/');
  const out: string[] = [];
  for (const s of parts) { if (s === '..') out.pop(); else if (s !== '.') out.push(s); }
  return out.join('/');
}

/** Direct children with a local name (namespace-agnostic). */
export function kids(el: Element | null | undefined, name?: string): Element[] {
  if (!el) return [];
  const out: Element[] = [];
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (!name || c.localName === name) out.push(c);
  return out;
}
/** First direct child by local name, or a path of names ("a/b/c"). */
export function kid(el: Element | null | undefined, path: string): Element | null {
  let cur: Element | null | undefined = el;
  for (const n of path.split('/')) { cur = kids(cur, n)[0]; if (!cur) return null; }
  return cur ?? null;
}
/** All descendants by local name. */
export const all = (el: Element | Document | null | undefined, name: string): Element[] => (el ? Array.from(el.getElementsByTagNameNS('*', name)) : []);
export const attr = (el: Element | null | undefined, n: string) => el?.getAttribute(n) ?? null;
export const num = (el: Element | null | undefined, n: string, d = 0) => { const v = el?.getAttribute(n); return v == null || v === '' ? d : +v; };

// ---------- Colours ----------

export type Hex = string;   // 'rrggbb'

function rgb2hsl(h: Hex): [number, number, number] {
  const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hh / 6, s, l];
}
function hsl2rgb(h: number, s: number, l: number): Hex {
  const f = (p: number, q: number, t: number) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  let r = l, g = l, b = l;
  if (s) { const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q; r = f(p, q, h + 1 / 3); g = f(p, q, h); b = f(p, q, h - 1 / 3); }
  return [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');
}
/** Spreadsheet tint (-1..1): darken towards black or lighten towards white in HSL. */
export function tint(h: Hex, t: number): Hex {
  if (!t) return h;
  const [hh, s, l] = rgb2hsl(h);
  return hsl2rgb(hh, s, t < 0 ? l * (1 + t) : l * (1 - t) + t);
}
/** DrawingML colour transforms. */
export function lumMod(h: Hex, mod: number, off: number): Hex { const [hh, s, l] = rgb2hsl(h); return hsl2rgb(hh, s, Math.min(1, Math.max(0, l * mod + off))); }
export function mix(h: Hex, other: Hex, t: number): Hex {
  const c = (x: Hex, i: number) => parseInt(x.slice(i, i + 2), 16);
  return [0, 2, 4].map((i) => Math.round(c(h, i) * (1 - t) + c(other, i) * t).toString(16).padStart(2, '0')).join('');
}

/** Theme colour scheme: dk1, lt1, dk2, lt2, accent1..6, hlink, folHlink → hex. */
export function themeColors(theme: Document | null): Record<string, Hex> {
  const out: Record<string, Hex> = { dk1: '000000', lt1: 'ffffff', dk2: '44546a', lt2: 'e7e6e6', accent1: '4472c4', accent2: 'ed7d31', accent3: 'a5a5a5', accent4: 'ffc000', accent5: '5b9bd5', accent6: '70ad47', hlink: '0563c1', folHlink: '954f72' };
  const cs = all(theme, 'clrScheme')[0];
  for (const c of kids(cs)) {
    const v = kids(c)[0];
    if (!v) continue;
    const h = v.localName === 'sysClr' ? attr(v, 'lastClr') : attr(v, 'val');
    if (h) out[c.localName] = h.toLowerCase();
  }
  return out;
}
/** Theme major/minor latin fonts. */
export function themeFonts(theme: Document | null): { major: string; minor: string } {
  const f = (n: string) => attr(kid(all(theme, n)[0], 'latin'), 'typeface') || 'Calibri';
  return { major: f('majorFont'), minor: f('minorFont') };
}
