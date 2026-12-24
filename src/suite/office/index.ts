// "Convert to PDF" for office documents, entirely in the browser — no server, no AI.
//
// DOCX, HTML, Markdown and text are turned into HTML, laid out by the browser in a hidden iframe, and the
// laid-out DOM is re-drawn with pdf-lib (layout.ts): real selectable text in embedded fonts, vector
// backgrounds/borders/shapes, images. XLSX sheets become HTML tables; PPTX slides become absolutely
// positioned pages. This module is tiny; each converter is loaded on demand.
import type { ConvertOptions } from './common';

export type { ConvertOptions, PageSize } from './common';

/** File-input `accept` string for every supported format. */
export const officeAccept = '.docx,.xlsx,.pptx,.html,.htm,.xhtml,.txt,.md,.markdown,.text,.csv,' +
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,' +
  'application/vnd.openxmlformats-officedocument.presentationml.presentation,text/html,text/plain,text/markdown';

export async function docxToPdf(file: Blob, opts: ConvertOptions = {}): Promise<Uint8Array> {
  return (await import('./docx')).docxToPdf(file, opts);
}
export async function xlsxToPdf(file: Blob, opts: ConvertOptions = {}): Promise<Uint8Array> {
  return (await import('./xlsx')).xlsxToPdf(file, opts);
}
export async function pptxToPdf(file: Blob, opts: ConvertOptions = {}): Promise<Uint8Array> {
  return (await import('./pptx')).pptxToPdf(file, opts);
}
/** A local .html file or a string of HTML. URLs can't be fetched from a static site. */
export async function htmlToPdf(htmlOrFile: string | Blob, opts: ConvertOptions = {}): Promise<Uint8Array> {
  return (await import('./html')).htmlToPdf(htmlOrFile, opts);
}
/** Plain text or Markdown (`markdown: true`, or a .md file name). */
export async function textToPdf(textOrFile: string | Blob, opts: ConvertOptions & { markdown?: boolean } = {}): Promise<Uint8Array> {
  return (await import('./html')).textToPdf(textOrFile, opts);
}

const LEGACY: Record<string, string> = { doc: 'Word (.doc)', xls: 'Excel (.xls)', ppt: 'PowerPoint (.ppt)', rtf: 'RTF', odt: 'OpenDocument text (.odt)', ods: 'OpenDocument spreadsheet (.ods)', odp: 'OpenDocument presentation (.odp)' };
const MODERN: Record<string, string> = { doc: '.docx', xls: '.xlsx', ppt: '.pptx', rtf: '.docx', odt: '.docx', ods: '.xlsx', odp: '.pptx' };

/** Convert any supported file to PDF, choosing the converter by extension (or MIME type). */
export async function convertToPdf(file: File | Blob, opts: ConvertOptions = {}): Promise<Uint8Array> {
  const name = (file as File).name ?? '';
  let ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (!ext) ext = ({ 'text/html': 'html', 'text/plain': 'txt', 'text/markdown': 'md' } as Record<string, string>)[file.type] ?? '';
  if (LEGACY[ext]) throw new Error(`${LEGACY[ext]} files aren't supported. Open it in Word, Excel, PowerPoint or LibreOffice and save it as ${MODERN[ext]}, then convert that.`);
  switch (ext) {
    case 'docx': case 'docm': case 'dotx': return docxToPdf(file, opts);
    case 'xlsx': case 'xlsm': case 'xltx': return xlsxToPdf(file, opts);
    case 'pptx': case 'pptm': case 'ppsx': case 'potx': return pptxToPdf(file, opts);
    case 'html': case 'htm': case 'xhtml': return htmlToPdf(file, opts);
    case 'md': case 'markdown': return textToPdf(file, { ...opts, markdown: true });
    case 'txt': case 'text': case 'csv': case 'log': return textToPdf(file, { ...opts, markdown: false });
    default: throw new Error(`Can't convert “${name || 'this file'}” to PDF: supported types are DOCX, XLSX, PPTX, HTML, Markdown and plain text.`);
  }
}
