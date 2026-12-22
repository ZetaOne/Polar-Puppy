// Page-level operations used by the organiser: assemble a new PDF from pages of one or more
// source documents (reorder / duplicate / delete / insert blank / merge / split), rotate pages,
// and carry our sidecar annotations over to their new page positions.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from './engine';
import { Ann, R, uid } from './model';
import { paperPagePdf, type PaperId } from './paper';

export type Rot = 0 | 90 | 180 | 270;

export interface OrgSource {
  name: string;
  doc: PdfDocumentObject;
  anns: Ann[];          // our annotations for this source (page indices of the source)
  color: string;        // stripe colour in the organiser
  owned: boolean;       // opened by the organiser → close when done
}

export interface OrgItem {
  key: string;
  src: number;          // index into sources (ignored for blank pages)
  page: number | null;  // source page index, null = blank page
  rot: Rot;             // extra clockwise rotation applied by the organiser
  w: number; h: number; // displayed size of the source page (points), before `rot`
  paper?: PaperId;      // blank pages only: ruled, grid, dotted… paper (see paper.ts)
}

/** A minimal valid one-page blank PDF of the given size. */
export function makeBlankPdf(w: number, h: number): ArrayBuffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << >> /Contents 4 0 R >>`,
    '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf).buffer as ArrayBuffer;
}

/** Displayed size of an item after its organiser rotation. */
export function itemSize(it: OrgItem): { w: number; h: number } {
  return it.rot === 90 || it.rot === 270 ? { w: it.h, h: it.w } : { w: it.w, h: it.h };
}

/** Build a new PDF with PDFium (import pages in order), then apply rotations with pdf-lib. */
export async function assemble(engine: Engine, sources: OrgSource[], items: OrgItem[]): Promise<ArrayBuffer> {
  if (!items.length) throw new Error('No pages to save');
  const out = await engine.createDocument(`org-${uid()}`).toPromise();
  const temp: PdfDocumentObject[] = [];
  const blanks = new Map<string, PdfDocumentObject>();
  try {
    // Group consecutive pages from the same document into one import call.
    let count = 0;
    let i = 0;
    while (i < items.length) {
      let doc: PdfDocumentObject;
      const it = items[i];
      if (it.page == null) {
        const size = itemSize(it);
        const k = `${size.w}x${size.h}x${it.paper ?? 'plain'}`;
        if (!blanks.has(k)) {
          const content = it.paper && it.paper !== 'plain' ? paperPagePdf(it.paper, size.w, size.h) : makeBlankPdf(size.w, size.h);
          const b = await engine.openDocumentBuffer({ id: `blank-${uid()}`, content }).toPromise();
          blanks.set(k, b); temp.push(b);
        }
        doc = blanks.get(k)!;
        await engine.importPages(out, doc, [0], count).toPromise();
        count++; i++;
        continue;
      }
      doc = sources[it.src].doc;
      const idx: number[] = [];
      while (i < items.length && items[i].page != null && items[i].src === it.src) { idx.push(items[i].page!); i++; }
      await engine.importPages(out, doc, idx, count).toPromise();
      count += idx.length;
    }
    let bytes = await engine.saveAsCopy(out).toPromise();
    if (items.some((x) => x.rot && x.page != null)) bytes = await rotatePages(bytes, items.map((x) => (x.page == null ? 0 : x.rot)));
    return bytes;
  } finally {
    engine.closeDocument(out).toPromise().catch(() => {});
    for (const d of temp) engine.closeDocument(d).toPromise().catch(() => {});
  }
}

async function rotatePages(bytes: ArrayBuffer, rots: number[]): Promise<ArrayBuffer> {
  const { PDFDocument, degrees } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  doc.getPages().forEach((p, i) => {
    if (rots[i]) p.setRotation(degrees((((p.getRotation().angle + rots[i]) % 360) + 360) % 360));
  });
  const out = await doc.save({ useObjectStreams: true });
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

// ---- Annotation remapping ----

function rotPt(x: number, y: number, rot: Rot, w: number, h: number): [number, number] {
  switch (rot) {
    case 90: return [h - y, x];
    case 180: return [w - x, h - y];
    case 270: return [y, w - x];
    default: return [x, y];
  }
}

function rotRect(r: R, rot: Rot, w: number, h: number): R {
  if (!rot) return { ...r };
  const pts = [rotPt(r.x, r.y, rot, w, h), rotPt(r.x + r.w, r.y + r.h, rot, w, h)];
  const x = Math.min(pts[0][0], pts[1][0]), y = Math.min(pts[0][1], pts[1][1]);
  return { x, y, w: Math.abs(pts[0][0] - pts[1][0]), h: Math.abs(pts[0][1] - pts[1][1]) };
}

/** Copy each source page's annotations to wherever that page ends up (duplicates included). */
export function remapAnnotations(sources: OrgSource[], items: OrgItem[]): Ann[] {
  const out: Ann[] = [];
  items.forEach((it, i) => {
    if (it.page == null) return;
    for (const a of sources[it.src]?.anns ?? []) {
      if (a.page !== it.page) continue;
      const c: Ann = JSON.parse(JSON.stringify(a));
      c.id = uid();
      c.page = i;
      if (a.type === 'note') {
        // keep the note icon upright and the same size; move its centre
        const r = a.rects[0];
        const [cx, cy] = rotPt(r.x + r.w / 2, r.y + r.h / 2, it.rot, it.w, it.h);
        c.rects = [{ x: cx - r.w / 2, y: cy - r.h / 2, w: r.w, h: r.h }];
      } else {
        c.rects = a.rects.map((r) => rotRect(r, it.rot, it.w, it.h));
      }
      if (a.ink) c.ink = a.ink.map((s) => s.map(([x, y]) => rotPt(x, y, it.rot, it.w, it.h)));
      if (a.pts) c.pts = a.pts.map(([x, y]) => rotPt(x, y, it.rot, it.w, it.h));
      delete c.pdfRef;
      out.push(c);
    }
  });
  return out;
}

/** Parse "1-3, 5, 8-" (1-based, inclusive) into 0-based index groups, clamped to `count`. */
export function parseRanges(text: string, count: number): number[][] | string {
  const groups: number[][] = [];
  for (const raw of text.split(/[,;]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = raw.match(/^(\d+)?\s*(?:(-|–)\s*(\d+)?)?$/);
    if (!m || (!m[1] && !m[3])) return `Can't read “${raw}”`;
    const a = m[1] ? parseInt(m[1], 10) : 1;
    const b = m[2] ? (m[3] ? parseInt(m[3], 10) : count) : a;
    if (a < 1 || b > count || a > b) return `“${raw}” is outside 1–${count}`;
    groups.push(Array.from({ length: b - a + 1 }, (_, i) => a - 1 + i));
  }
  return groups.length ? groups : 'Enter at least one range';
}

/** "Pages 3–5, 9" style label for 0-based indices. */
export function rangeLabel(idx: number[]): string {
  const s = [...idx].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    parts.push(i === j ? `${s[i] + 1}` : `${s[i] + 1}-${s[j] + 1}`);
    i = j;
  }
  return parts.join(',');
}
