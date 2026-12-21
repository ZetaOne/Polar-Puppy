// Exports: annotated PDF (annotations written as real PDF annotations via PDFium),
// Markdown summary (notes + highlights), and raw JSON.
import { PdfAnnotationBorderStyle, PdfAnnotationSubtype, type PdfAnnotationObject } from '@embedpdf/models';
import type { Engine } from './engine';
import { Ann, ColorDef, TYPE_LABEL, unionRect, R } from './model';

const rect = (r: R) => ({ origin: { x: r.x, y: r.y }, size: { width: r.w, height: r.h } });

function toPdfAnnotation(a: Ann, author: string): PdfAnnotationObject {
  const base = {
    id: a.id,
    pageIndex: a.page,
    author: author || undefined,
    contents: a.comment || (a.type === 'note' ? '' : undefined),
    created: new Date(a.created),
    modified: new Date(a.modified),
  };
  const segs = a.rects.map(rect);
  const bounds = rect(unionRect(a.rects));
  switch (a.type) {
    case 'highlight':
      return { ...base, type: PdfAnnotationSubtype.HIGHLIGHT, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 0.5 } as PdfAnnotationObject;
    case 'underline':
      return { ...base, type: PdfAnnotationSubtype.UNDERLINE, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'strikeout':
      return { ...base, type: PdfAnnotationSubtype.STRIKEOUT, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'squiggly':
      return { ...base, type: PdfAnnotationSubtype.SQUIGGLY, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'ink':
      return {
        ...base, type: PdfAnnotationSubtype.INK, rect: bounds,
        inkList: (a.ink ?? []).map((s) => ({ points: s.map(([x, y]) => ({ x, y })) })),
        color: a.color, strokeColor: a.color, strokeWidth: a.width ?? 2, opacity: 1,
      } as PdfAnnotationObject;
    case 'note':
      return { ...base, type: PdfAnnotationSubtype.TEXT, rect: bounds, contents: a.comment ?? '', color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'box':
      return {
        ...base, type: PdfAnnotationSubtype.SQUARE, rect: bounds, flags: ['print'],
        color: 'transparent', strokeColor: a.color, strokeWidth: 2, strokeStyle: PdfAnnotationBorderStyle.SOLID, opacity: 1,
      } as PdfAnnotationObject;
  }
}

/** Open the original bytes in PDFium, add every annotation, return the new PDF bytes. */
export async function buildAnnotatedPdf(engine: Engine, original: ArrayBuffer, anns: Ann[], author: string): Promise<ArrayBuffer> {
  const doc = await engine.openDocumentBuffer({ id: `export-${crypto.randomUUID()}`, content: original.slice(0) }).toPromise();
  try {
    for (const a of anns) {
      const page = doc.pages[a.page];
      if (!page) continue;
      await engine.createPageAnnotation(doc, page, toPdfAnnotation(a, author)).toPromise();
    }
    return await engine.saveAsCopy(doc).toPromise();
  } finally {
    engine.closeDocument(doc).toPromise().catch(() => {});
  }
}

export function buildMarkdown(title: string, notes: string, anns: Ann[], colors: ColorDef[]): string {
  const label = (hex: string) => colors.find((c) => c.hex.toLowerCase() === hex.toLowerCase())?.label;
  const out: string[] = [`# ${title.replace(/\.pdf$/i, '')}`, ''];
  if (notes.trim()) out.push('## Notes', '', notes.trim(), '');
  const sorted = [...anns].sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
  if (sorted.length) {
    out.push('## Annotations', '');
    let page = -1;
    for (const a of sorted) {
      if (a.page !== page) { page = a.page; out.push(`### Page ${page + 1}`, ''); }
      const tag = [label(a.color), ...(a.tags ?? []).map((t) => `#${t}`)].filter(Boolean).join(' ');
      if (a.quote) out.push(...a.quote.trim().split('\n').map((l) => `> ${l}`));
      else out.push(`*${TYPE_LABEL[a.type]}*`);
      if (tag) out.push(`> — ${tag}`);
      if (a.comment?.trim()) out.push('', a.comment.trim());
      out.push('');
    }
  }
  return out.join('\n');
}

export function download(data: Blob | string, name: string) {
  const blob = typeof data === 'string' ? new Blob([data], { type: 'text/plain;charset=utf-8' }) : data;
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
