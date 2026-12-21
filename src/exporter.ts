// Exports: annotated / flattened / redacted PDF (written by PDFium), Markdown summary, CSV, JSON.
import {
  PdfAnnotationBorderStyle, PdfAnnotationLineEnding, PdfAnnotationSubtype, PdfStandardFont, PDF_FORM_FIELD_TYPE,
  type PdfAnnotationObject, type PdfDocumentObject, type PdfPageObject, type PdfWidgetAnnoObject, type FormFieldValue,
} from '@embedpdf/models';
import type { Engine } from './engine';
import { Ann, Bookmark, ColorDef, FormValues, TYPE_LABEL, dataUrlToBytes, unionRect, R } from './model';

const rect = (r: R) => ({ origin: { x: r.x, y: r.y }, size: { width: Math.max(0.5, r.w), height: Math.max(0.5, r.h) } });
const pt = ([x, y]: number[]) => ({ x, y });

function toPdfAnnotation(a: Ann, author: string): PdfAnnotationObject | null {
  const base = {
    id: a.id, pageIndex: a.page, author: author || undefined,
    contents: a.comment || undefined, created: new Date(a.created), modified: new Date(a.modified), flags: ['print'],
  };
  const segs = a.rects.map(rect);
  const bounds = rect(unionRect(a.rects));
  const stroke = { color: 'transparent', strokeColor: a.color, strokeWidth: a.width ?? 2, strokeStyle: PdfAnnotationBorderStyle.SOLID, opacity: 1 };
  switch (a.type) {
    case 'highlight': return { ...base, type: PdfAnnotationSubtype.HIGHLIGHT, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 0.5 } as PdfAnnotationObject;
    case 'underline': return { ...base, type: PdfAnnotationSubtype.UNDERLINE, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'strikeout': return { ...base, type: PdfAnnotationSubtype.STRIKEOUT, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'squiggly': return { ...base, type: PdfAnnotationSubtype.SQUIGGLY, rect: bounds, segmentRects: segs, color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'ink': {
      const avgP = a.pressure?.flat().length ? a.pressure.flat().reduce((x, y) => x + y, 0) / a.pressure.flat().length : 0.5;
      const w = (a.width ?? 2) * (a.pressure ? 0.35 + 1.1 * avgP : 1);
      return { ...base, type: PdfAnnotationSubtype.INK, rect: bounds, inkList: (a.ink ?? []).map((s) => ({ points: s.map(pt) })), color: a.color, strokeColor: a.color, strokeWidth: w, opacity: 1 } as PdfAnnotationObject;
    }
    case 'note': return { ...base, type: PdfAnnotationSubtype.TEXT, rect: bounds, contents: a.comment ?? '', color: a.color, strokeColor: a.color, opacity: 1 } as PdfAnnotationObject;
    case 'box': return { ...base, type: PdfAnnotationSubtype.SQUARE, rect: bounds, ...stroke } as PdfAnnotationObject;
    case 'ellipse': return { ...base, type: PdfAnnotationSubtype.CIRCLE, rect: bounds, ...stroke } as PdfAnnotationObject;
    case 'line':
    case 'arrow': return {
      ...base, type: PdfAnnotationSubtype.LINE, rect: bounds, linePoints: { start: pt(a.pts![0]), end: pt(a.pts![1]) },
      lineEndings: { start: PdfAnnotationLineEnding.None, end: a.type === 'arrow' ? PdfAnnotationLineEnding.OpenArrow : PdfAnnotationLineEnding.None }, ...stroke,
    } as PdfAnnotationObject;
    case 'polygon': return { ...base, type: PdfAnnotationSubtype.POLYGON, rect: bounds, vertices: (a.pts ?? []).map(pt), ...stroke } as PdfAnnotationObject;
    case 'text': return {
      ...base, type: PdfAnnotationSubtype.FREETEXT, rect: bounds, contents: a.text ?? '', fontFamily: PdfStandardFont.Helvetica,
      fontSize: a.fontSize ?? 12, fontColor: a.color, textAlign: 0, verticalAlign: 0, opacity: 1, backgroundColor: a.bg || undefined,
    } as PdfAnnotationObject;
    case 'image': return { ...base, type: PdfAnnotationSubtype.STAMP, rect: bounds } as PdfAnnotationObject;
    default: return null;   // redact / edit are handled separately
  }
}

function formValueFor(w: PdfWidgetAnnoObject, v: string | boolean | number): FormFieldValue | null {
  switch (w.field.type) {
    case PDF_FORM_FIELD_TYPE.TEXTFIELD: return { kind: 'text', text: String(v) };
    case PDF_FORM_FIELD_TYPE.CHECKBOX: return { kind: 'checked', checked: !!v };
    case PDF_FORM_FIELD_TYPE.RADIOBUTTON: return { kind: 'checked', checked: String(v) === (w.exportValue ?? '') };
    case PDF_FORM_FIELD_TYPE.COMBOBOX:
    case PDF_FORM_FIELD_TYPE.LISTBOX: return typeof v === 'number' && v >= 0 ? { kind: 'selection', index: v, isSelected: true } : null;
    default: return null;
  }
}

export interface ExportOptions {
  author: string;
  forms?: FormValues;
  /** ids of the PDF's own annotations that were imported (replaced by ours) */
  replaceRefs?: string[];
  /** apply 'redact' annotations (true content removal + black boxes) */
  applyRedactions?: boolean;
  /** burn everything (annotations + form fields) into the page content */
  flatten?: boolean;
}

/** Open the original bytes in PDFium, apply forms/edits/redactions, add annotations, return new PDF bytes. */
export async function buildPdf(engine: Engine, original: ArrayBuffer, anns: Ann[], opts: ExportOptions): Promise<ArrayBuffer> {
  const doc = await engine.openDocumentBuffer({ id: `export-${crypto.randomUUID()}`, content: original.slice(0) }).toPromise();
  const page = (i: number): PdfPageObject | undefined => doc.pages[i];
  try {
    // 1. Remove the PDF's own annotations that we imported (ours replace them).
    if (opts.replaceRefs?.length) {
      const refs = new Set(opts.replaceRefs);
      for (const p of doc.pages) {
        const list = await engine.getPageAnnotations(doc, p).toPromise().catch(() => [] as PdfAnnotationObject[]);
        for (const a of list) if (refs.has(a.id)) await engine.removePageAnnotation(doc, p, a).toPromise().catch(() => {});
      }
    }
    // 2. Form values.
    if (opts.forms && Object.keys(opts.forms).length) await applyForms(engine, doc, opts.forms);
    // 3. Text edits: remove the original text in the area, then burn in the replacement.
    for (const a of anns.filter((x) => x.type === 'edit')) {
      const p = page(a.page); if (!p) continue;
      const r0 = a.rects[0];   // pad: glyph boxes can poke out of the line box
      await engine.redactTextInRects(doc, p, [rect({ x: r0.x - 2, y: r0.y - r0.h * 0.3, w: r0.w + 4, h: r0.h * 1.6 })], { drawBlackBoxes: false }).toPromise().catch(() => {});
      const ft = {
        id: crypto.randomUUID(), pageIndex: a.page, type: PdfAnnotationSubtype.FREETEXT, rect: rect(a.rects[0]), contents: a.text ?? '',
        fontFamily: PdfStandardFont.Helvetica, fontSize: a.fontSize ?? 11, fontColor: a.color, textAlign: 0, verticalAlign: 0, opacity: 1,
        backgroundColor: '#ffffff', flags: ['print'],
      } as PdfAnnotationObject;
      await burnIn(engine, doc, p, ft);
    }
    // 4. Redactions: remove text + images under the areas, then burn in black boxes.
    if (opts.applyRedactions) {
      for (const a of anns.filter((x) => x.type === 'redact')) {
        const p = page(a.page); if (!p) continue;
        await engine.redactTextInRects(doc, p, a.rects.map(rect), { drawBlackBoxes: true, recurseForms: true }).toPromise();
        for (const r of a.rects) {
          await burnIn(engine, doc, p, {
            id: crypto.randomUUID(), pageIndex: a.page, type: PdfAnnotationSubtype.SQUARE, rect: rect(r), flags: ['print'],
            color: '#000000', strokeColor: '#000000', strokeWidth: 0, strokeStyle: PdfAnnotationBorderStyle.SOLID, opacity: 1,
          } as PdfAnnotationObject);
        }
      }
    }
    // 5. Our annotations.
    for (const a of anns) {
      const p = page(a.page); if (!p) continue;
      const obj = toPdfAnnotation(a, opts.author);
      if (!obj) continue;
      if (a.type === 'image' && a.img) {
        await engine.createPageAnnotation(doc, p, obj, { data: dataUrlToBytes(a.img), mimeType: 'image/png' } as never).toPromise();
      } else {
        await engine.createPageAnnotation(doc, p, obj).toPromise();
      }
    }
    // 6. Flatten.
    if (opts.flatten) for (const p of doc.pages) await engine.flattenPage(doc, p, {}).toPromise().catch(() => {});
    return await engine.saveAsCopy(doc).toPromise();
  } finally {
    engine.closeDocument(doc).toPromise().catch(() => {});
  }
}

async function burnIn(engine: Engine, doc: PdfDocumentObject, p: PdfPageObject, obj: PdfAnnotationObject) {
  await engine.createPageAnnotation(doc, p, obj).toPromise();
  const list = await engine.getPageAnnotations(doc, p).toPromise();
  const made = list.find((x) => x.id === obj.id) ?? list[list.length - 1];
  if (made) await engine.flattenAnnotation(doc, p, made).toPromise().catch(() => {});
}

export async function applyForms(engine: Engine, doc: PdfDocumentObject, forms: FormValues) {
  for (const p of doc.pages) {
    const widgets = await engine.getPageAnnoWidgets(doc, p).toPromise().catch(() => [] as PdfWidgetAnnoObject[]);
    for (const w of widgets) {
      const v = forms[w.field.name];
      if (v === undefined) continue;
      if (w.field.type === PDF_FORM_FIELD_TYPE.RADIOBUTTON && String(v) !== (w.exportValue ?? '')) continue;
      const fv = formValueFor(w, v);
      if (fv) await engine.setFormFieldValue(doc, p, w, fv).toPromise().catch((e) => console.warn('form value', w.field.name, e));
    }
  }
}

// ---------- Text exports ----------

export function buildMarkdown(title: string, notes: string, anns: Ann[], colors: ColorDef[], opts: { bookmarks?: Bookmark[]; clipPath?: (a: Ann) => string | null } = {}): string {
  const label = (hex: string) => colors.find((c) => c.hex.toLowerCase() === hex.toLowerCase())?.label;
  const out: string[] = [`# ${title.replace(/\.pdf$/i, '')}`, ''];
  if (notes.trim()) out.push('## Notes', '', notes.trim(), '');
  if (opts.bookmarks?.length) {
    out.push('## Bookmarks', '');
    for (const b of [...opts.bookmarks].sort((a, c) => a.page - c.page || a.y - c.y)) out.push(`- p. ${b.page + 1} — ${b.title}`);
    out.push('');
  }
  const sorted = [...anns].filter((a) => a.type !== 'edit' && a.type !== 'redact').sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
  if (sorted.length) {
    out.push('## Annotations', '');
    let page = -1;
    for (const a of sorted) {
      if (a.page !== page) { page = a.page; out.push(`### Page ${page + 1}`, ''); }
      const tag = [label(a.color), ...(a.tags ?? []).map((t) => `#${t}`)].filter(Boolean).join(' ');
      if (a.quote) out.push(...a.quote.trim().split('\n').map((l) => `> ${l}`));
      else if (a.type === 'text' && a.text) out.push(`*Text box:* ${a.text.trim()}`);
      else out.push(`*${TYPE_LABEL[a.type]}*`);
      const clip = opts.clipPath?.(a);
      if (clip) out.push('', `![Area on page ${a.page + 1}](${clip})`);
      if (tag) out.push(`> — ${tag}`);
      if (a.comment?.trim()) out.push('', a.comment.trim());
      out.push('');
    }
  }
  return out.join('\n');
}

export function buildCsv(anns: Ann[], colors: ColorDef[]): string {
  const label = (hex: string) => colors.find((c) => c.hex.toLowerCase() === hex.toLowerCase())?.label ?? '';
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['page', 'type', 'color', 'meaning', 'quote', 'comment', 'tags', 'created', 'modified']];
  for (const a of [...anns].sort((x, y) => x.page - y.page || (x.rects[0]?.y ?? 0) - (y.rects[0]?.y ?? 0))) {
    rows.push([String(a.page + 1), TYPE_LABEL[a.type], a.color, label(a.color), a.quote ?? a.text ?? '', a.comment ?? '', (a.tags ?? []).join(' '), a.created, a.modified]);
  }
  return '\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n');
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
