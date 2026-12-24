// PDF → Excel (.xlsx). Every detected table becomes a worksheet; when the document has no tables at all,
// each page becomes a sheet laid out on the row/column grid its text aligns to. Numbers (1,234.5 · -3% ·
// (120) · $40) are stored as real numbers with a matching number format; bold PDF cells stay bold.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from '../../engine';
import { extractLayout, pageGrid, type Cell, type Progress } from './layout';
import { esc, XML, pack, contentTypes, rels, packageParts, CORE_TYPES } from './ooxml';

export interface XlsxOptions {
  pages?: number[];
  /** Also add a grid sheet for pages without tables, even when other pages have tables (default false). */
  everyPage?: boolean;
  title?: string;
  bytes?: ArrayBuffer;
  onProgress?: Progress;
}

/** Parse a number as printed in a document. Returns the value and a built-in Excel number format id. */
export function parseNumber(s: string): { v: number; fmt: number } | null {
  let t = s.trim().replace(/[\s\u00A0\u202F]/g, '');
  if (!t || t.length > 24) return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  if (/^[-−–]/.test(t)) { neg = !neg; t = t.slice(1); } else if (t[0] === '+') t = t.slice(1);
  t = t.replace(/^[$€£¥]/, '').replace(/[$€£¥]$/, '');
  if (/^[-−–]/.test(t)) { neg = !neg; t = t.slice(1); }
  const pct = t.endsWith('%'); if (pct) t = t.slice(0, -1);
  const grouped = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t);
  if (!grouped && !/^(\d+(\.\d+)?|\.\d+)$/.test(t)) return null;
  if (/^0\d/.test(t) && !t.includes('.')) return null;           // codes with leading zeros stay text
  const dec = (t.split('.')[1] ?? '').length;
  let v = parseFloat(t.replace(/,/g, '')); if (neg) v = -v; if (pct) v /= 100;
  const fmt = pct ? (dec ? 10 : 9) : grouped ? (dec ? 4 : 3) : dec === 2 ? 2 : 0;
  return { v, fmt };
}

const colName = (c: number) => { let s = ''; c++; while (c) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };

interface Sheet { name: string; rows: { text: string; bold: boolean }[][] }

function sheetXml(sh: Sheet, xf: (fmt: number, bold: boolean) => number): string {
  const ncols = Math.max(1, ...sh.rows.map((r) => r.length));
  const widths = Array.from({ length: ncols }, (_, c) => Math.max(8, Math.min(60, Math.max(0, ...sh.rows.map((r) => (r[c]?.text.length ?? 0))) + 2)));
  const rows = sh.rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((cell, c) => {
    if (!cell.text) return '';
    const ref = colName(c) + (ri + 1), n = parseNumber(cell.text);
    if (n) return `<c r="${ref}"${xf(n.fmt, cell.bold) ? ` s="${xf(n.fmt, cell.bold)}"` : ''}><v>${n.v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${cell.bold ? ` s="${xf(0, true)}"` : ''}><is><t>${esc(cell.text)}</t></is></c>`;
  }).join('') + '</row>').join('');
  const last = sh.rows.length ? `${colName(ncols - 1)}${sh.rows.length}` : 'A1';
  return XML + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<dimension ref="A1:${last}"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/>`
    + `<cols>${widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${rows}</sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}

const cellBold = (c: Cell | undefined) => !!c && c.lines.length > 0 && c.lines.every((l) => l.spans.every((s) => s.bold || !s.text.trim()));

/** Convert the tables of a PDF (or its pages, as grids) to an Excel workbook. */
export async function pdfToXlsx(engine: Engine, doc: PdfDocumentObject, opts: XlsxOptions = {}): Promise<Uint8Array> {
  const L = await extractLayout(engine, doc, { pages: opts.pages, images: false, bytes: opts.bytes, onProgress: opts.onProgress });
  const sheets: Sheet[] = [];
  const anyTable = L.pages.some((p) => p.blocks.some((b) => b.kind === 'table'));
  for (const p of L.pages) {
    const tables = p.blocks.filter((b) => b.kind === 'table');
    tables.forEach((t, k) => sheets.push({ name: tables.length > 1 ? `Page ${p.index + 1} Table ${k + 1}` : `Page ${p.index + 1} Table`, rows: t.rows.map((r) => r.map((c) => ({ text: c.text, bold: cellBold(c) }))) }));
    if (!tables.length && (!anyTable || opts.everyPage)) {
      const grid = pageGrid(p);
      if (grid.length) sheets.push({ name: `Page ${p.index + 1}`, rows: grid.map((r) => r.map((text) => ({ text, bold: false }))) });
    }
  }
  if (!sheets.length) sheets.push({ name: 'Sheet1', rows: [] });
  // Unique, legal sheet names (≤31 chars, no []:*?/\).
  const seen = new Set<string>();
  for (const s of sheets) {
    const base = s.name.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31).trim() || 'Sheet';
    let name = base, k = 2;
    while (seen.has(name.toLowerCase())) name = `${base.slice(0, 27)} (${k++})`;
    seen.add(name.toLowerCase()); s.name = name;
  }
  // Cell formats: (number format, bold) pairs, created on demand.
  const xfs: [number, boolean][] = [[0, false]];
  const xf = (fmt: number, bold: boolean) => { let i = xfs.findIndex(([f, b]) => f === fmt && b === bold); if (i < 0) { xfs.push([fmt, bold]); i = xfs.length - 1; } return i; };
  const sheetFiles = sheets.map((s) => sheetXml(s, xf));
  const styles = XML + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${xfs.length}">${xfs.map(([f, b]) => `<xf numFmtId="${f}" fontId="${b ? 1 : 0}" fillId="0" borderId="0" xfId="0"${f ? ' applyNumberFormat="1"' : ''}${b ? ' applyFont="1"' : ''}/>`).join('')}</cellXfs>`
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': contentTypes({
      '/xl/workbook.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      '/xl/styles.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
      ...Object.fromEntries(sheets.map((_, i) => [`/xl/worksheets/sheet${i + 1}.xml`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'])),
      ...CORE_TYPES,
    }, false),
    ...packageParts('officeDocument', 'xl/workbook.xml', opts.title ?? '', 'Polar Puppy'),
    'xl/workbook.xml': XML + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<bookViews><workbookView/></bookViews><sheets>' + sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rels([...sheets.map((_, i) => [`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`] as [string, string, string]), [`rId${sheets.length + 1}`, 'styles', 'styles.xml']]),
    'xl/styles.xml': styles,
  };
  sheetFiles.forEach((x, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = x));
  return pack(files);
}
