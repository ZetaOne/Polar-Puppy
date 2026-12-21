// Core data model. Annotations live in our own JSON sidecar (source of truth);
// they are written into a PDF copy only when exporting/saving the annotated PDF.

export type AnnType =
  | 'highlight' | 'underline' | 'strikeout' | 'squiggly'   // text markup
  | 'ink' | 'note' | 'box'                                 // pen, sticky note, area (figure) box
  | 'ellipse' | 'line' | 'arrow' | 'polygon'               // shapes
  | 'text'                                                 // free text box / callout
  | 'image'                                                // signature, stamp or picture
  | 'redact'                                               // area marked for redaction
  | 'edit';                                                // replace existing text

export interface R { x: number; y: number; w: number; h: number } // PDF points, top-left origin

export interface Ann {
  id: string;
  type: AnnType;
  page: number;            // 0-based page index
  color: string;           // #rrggbb (stroke / highlight / text colour)
  rects: R[];              // markup segments, or [bounds] for everything else
  ink?: number[][][];      // pen strokes -> points [x, y]
  pressure?: number[][];   // per stroke, per point (stylus), 0..1
  width?: number;          // stroke width (pt)
  pts?: number[][];        // line/arrow: [start, end]; polygon: vertices
  text?: string;           // text box / replacement text
  fontSize?: number;
  bg?: string;             // text box background ('' = none)
  img?: string;            // data: URL (PNG) for image annotations
  imgKind?: 'signature' | 'stamp' | 'image';
  quote?: string;          // selected text for text markup
  comment?: string;
  tags?: string[];
  pdfRef?: string;         // imported from the PDF: id of the original annotation
  created: string;
  modified: string;
}

export interface Bookmark { id: string; page: number; y: number; title: string; created: string }

/** Form field values by field name: text, checkbox (boolean), choice index (number), radio (export value). */
export type FormValues = Record<string, string | boolean | number>;

export interface Sidecar {
  app: 'polar-puppy';
  schema: 1;
  file: { name: string; hash: string; size: number; pageCount: number };
  updatedAt: string;
  annotations: Ann[];
  notes?: string;
  bookmarks?: Bookmark[];
  forms?: FormValues;
  importedRefs?: string[]; // ids of the PDF's own annotations imported into `annotations` (absent = not imported yet)
}

export interface ColorDef { hex: string; label: string }

export const DEFAULT_COLORS: ColorDef[] = [
  { hex: '#ffd43b', label: 'Important' },
  { hex: '#69db7c', label: 'Agree' },
  { hex: '#74c0fc', label: 'Definition' },
  { hex: '#f783ac', label: 'Disagree' },
  { hex: '#b197fc', label: 'Question' },
];

export const TYPE_LABEL: Record<AnnType, string> = {
  highlight: 'Highlight',
  underline: 'Underline',
  strikeout: 'Strikethrough',
  squiggly: 'Squiggly',
  ink: 'Drawing',
  note: 'Note',
  box: 'Area',
  ellipse: 'Ellipse',
  line: 'Line',
  arrow: 'Arrow',
  polygon: 'Polygon',
  text: 'Text box',
  image: 'Image',
  redact: 'Redaction',
  edit: 'Text edit',
};

export const MARKUP: AnnType[] = ['highlight', 'underline', 'strikeout', 'squiggly'];
/** Types whose position is a single rectangle that can be moved and resized. */
export const RECT_TYPES: AnnType[] = ['box', 'ellipse', 'text', 'image', 'redact', 'edit', 'note'];

export const uid = () => crypto.randomUUID();
export const now = () => new Date().toISOString();

export function unionRect(rs: R[]): R {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rs) {
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  }
  if (!isFinite(x0)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function pointsBounds(pts: number[][], pad = 0): R {
  const r = unionRect(pts.map(([x, y]) => ({ x, y, w: 0, h: 0 })));
  return { x: r.x - pad, y: r.y - pad, w: r.w + 2 * pad, h: r.h + 2 * pad };
}

export function inkBounds(strokes: number[][][], width: number): R {
  return pointsBounds(strokes.flat(), width / 2 + 1);
}

/** Recompute `rects` from geometry for point-based types. */
export function refreshBounds(a: Ann) {
  if (a.type === 'ink' && a.ink) a.rects = [inkBounds(a.ink, (a.width ?? 2) * 1.6)];
  else if ((a.type === 'line' || a.type === 'arrow' || a.type === 'polygon') && a.pts) a.rects = [pointsBounds(a.pts, (a.width ?? 2) / 2 + 6)];
}

/** Translate an annotation by (dx, dy) points. */
export function moveAnn(a: Ann, dx: number, dy: number) {
  a.rects = a.rects.map((r) => ({ ...r, x: r.x + dx, y: r.y + dy }));
  if (a.ink) a.ink = a.ink.map((s) => s.map(([x, y]) => [x + dx, y + dy]));
  if (a.pts) a.pts = a.pts.map(([x, y]) => [x + dx, y + dy]);
}

export async function sha256(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeName(name: string): string {
  return name.replace(/\.pdf$/i, '').replace(/[^\w\- .()]+/g, '_').trim().slice(0, 60) || 'document';
}

export function relTime(iso?: string): string {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}

export function fmtDuration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function dataUrlToBytes(url: string): ArrayBuffer {
  const b64 = url.slice(url.indexOf(',') + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export function escapeRegex(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
