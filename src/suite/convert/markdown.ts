// PDF → Markdown (GitHub-flavoured): headings, paragraphs re-joined across line breaks, nested lists,
// tables as GFM pipe tables, bold/italic/code spans, optional page separators and embedded images.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from '../../engine';
import { extractLayout, joinSpans, isNumeric, type Block, type Span, type Progress } from './layout';

export interface MarkdownOptions {
  pages?: number[];
  /** Put a `---` rule between PDF pages (default false). */
  pageBreaks?: boolean;
  /** 'embed' writes images as data: URIs; 'omit' (default) leaves them out. */
  images?: 'omit' | 'embed';
  bytes?: ArrayBuffer;
  onProgress?: Progress;
}

const escMd = (s: string) => s.replace(/([\\`*_[\]<>])/g, '\\$1');
const escStart = (s: string) => s.replace(/^(\s*)([#>+-]\s|\d+[.)]\s)/, (_, a, b) => a + '\\' + b);

/** Spans → inline Markdown. Whitespace is kept outside emphasis markers so `**word** next` stays valid. */
function inline(spans: Span[], plain = false): string {
  const merged: Span[] = [];
  for (const s of spans) {
    const p = merged[merged.length - 1];
    if (p && p.bold === s.bold && p.italic === s.italic && p.mono === s.mono) p.text += s.text; else merged.push({ ...s });
  }
  return escStart(merged.map((s) => {
    const m = s.text.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
    if (!m[2]) return s.text;
    let core = escMd(m[2]);
    if (!plain) {
      if (s.mono && !s.bold) core = '`' + m[2].replace(/`/g, "'") + '`';
      else if (s.bold && s.italic) core = `***${core}***`;
      else if (s.bold) core = `**${core}**`;
      else if (s.italic) core = `*${core}*`;
    }
    return m[1] + core + m[3];
  }).join('').trim());
}

const b64 = (d: Uint8Array) => { let s = ''; for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000)); return btoa(s); };

function block(b: Block, images: 'omit' | 'embed'): string {
  if (b.kind === 'image') return images === 'embed' ? `![Image](data:${b.mime};base64,${b64(b.data)})` : '';
  if (b.kind === 'table') {
    const cols = Math.max(...b.rows.map((r) => r.length));
    const cell = (t: string) => escMd(t).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ') || ' ';
    const rows = b.rows.map((r) => Array.from({ length: cols }, (_, c) => cell(r[c]?.text ?? '')));
    const right = Array.from({ length: cols }, (_, c) => { const v = b.rows.slice(1).map((r) => r[c]?.text ?? '').filter(Boolean); return v.length > 0 && v.every(isNumeric); });
    const line = (r: string[]) => `| ${r.join(' | ')} |`;
    return [line(rows[0]), line(right.map((x) => (x ? '---:' : '---'))), ...rows.slice(1).map(line)].join('\n');
  }
  const text = inline(joinSpans(b.lines), b.heading > 0);
  if (!text) return '';
  if (b.heading) return `${'#'.repeat(b.heading)} ${text.replace(/^\\/, '')}`;
  if (b.list) return `${'  '.repeat(b.list.level)}${b.list.ordered ? `${b.list.start}.` : '-'} ${text}`;
  return text;
}

/** Convert a PDF to Markdown text. */
export async function pdfToMarkdown(engine: Engine, doc: PdfDocumentObject, opts: MarkdownOptions = {}): Promise<string> {
  const L = await extractLayout(engine, doc, { pages: opts.pages, images: opts.images === 'embed', bytes: opts.bytes, onProgress: opts.onProgress });
  const pages = L.pages.map((p) => {
    let out = '', prevList = '';
    for (const b of p.blocks) {
      if (b.kind === 'image' && b.background) continue;
      const md = block(b, opts.images ?? 'omit');
      if (!md) continue;
      const isList = b.kind === 'para' && b.list ? (b.list.ordered ? 'ol' : 'ul') : '';
      out += out ? (isList && (prevList === isList || (b.kind === 'para' && b.list!.level > 0 && prevList)) ? '\n' : '\n\n') + md : md;
      prevList = isList;
    }
    return out;
  }).filter(Boolean);
  return pages.join(opts.pageBreaks ? '\n\n---\n\n' : '\n\n') + '\n';
}
