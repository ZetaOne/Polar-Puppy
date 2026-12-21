// Core data model. Annotations live in our own JSON sidecar (source of truth);
// they are written into a PDF copy only when exporting/saving the annotated PDF.

export type AnnType = 'highlight' | 'underline' | 'strikeout' | 'squiggly' | 'ink' | 'note' | 'box';

export interface R { x: number; y: number; w: number; h: number } // PDF points, top-left origin

export interface Ann {
  id: string;
  type: AnnType;
  page: number;            // 0-based page index
  color: string;           // #rrggbb
  rects: R[];              // markup segments / note box / area box / ink bounds
  ink?: number[][][];      // strokes -> points [x, y]
  width?: number;          // ink stroke width (pt)
  quote?: string;          // selected text for text markup
  comment?: string;
  tags?: string[];
  created: string;
  modified: string;
}

export interface Sidecar {
  app: 'polar-puppy';
  schema: 1;
  file: { name: string; hash: string; size: number; pageCount: number };
  updatedAt: string;
  annotations: Ann[];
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
};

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

export function inkBounds(strokes: number[][][], width: number): R {
  const pts = strokes.flat();
  const r = unionRect(pts.map(([x, y]) => ({ x, y, w: 0, h: 0 })));
  const p = width / 2 + 1;
  return { x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p };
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
