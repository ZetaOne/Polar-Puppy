// XLSX → PDF. Each sheet becomes an HTML table (column widths, row heights, fonts, fills, borders,
// alignment, merged cells, number formats), laid out and paginated by layout.ts. Sheets wider than the
// page are split into column bands printed "down, then over"; or scaled to the page width (fitToWidth).
import { baseName, escapeHtml, pagePts, PX, type ConvertOptions } from './common';
import { classifyFont, familyCss } from './fonts';
import { openFrame, prepare } from './frame';
import { flowsToPdf, type FlowSpec } from './layout';
import { BUILTIN_FORMATS, formatValue, isDateFormat } from './numfmt';
import { all, attr, kid, kids, num, openPkg, themeColors, tint, type Pkg } from './ooxml';

const INDEXED = ['000000', 'ffffff', 'ff0000', '00ff00', '0000ff', 'ffff00', 'ff00ff', '00ffff', '000000', 'ffffff', 'ff0000', '00ff00', '0000ff', 'ffff00', 'ff00ff', '00ffff',
  '800000', '008000', '000080', '808000', '800080', '008080', 'c0c0c0', '808080', '9999ff', '993366', 'ffffcc', 'ccffff', '660066', 'ff8080', '0066cc', 'ccccff',
  '000080', 'ff00ff', 'ffff00', '00ffff', '800080', '800000', '008080', '0000ff', '00ccff', 'ccffff', 'ccffcc', 'ffff99', '99ccff', 'ff99cc', 'cc99ff', 'ffcc99',
  '3366ff', '33cccc', '99cc00', 'ffcc00', 'ff9900', 'ff6600', '666699', '969696', '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333'];
const THEME_ORDER = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];

interface Font { b: boolean; i: boolean; u: boolean; s: boolean; sz: number; color?: string; name: string; va?: string }
interface Side { style: string; color: string }
interface Border { l?: Side; r?: Side; t?: Side; b?: Side }
interface Xf { fmt: string; font: Font; fill?: string; border: Border; h?: string; v?: string; wrap: boolean; indent: number; rot: number }
interface Cell { text: string; html?: string; kind: 'n' | 's' | 'b' | 'e' | 'date'; xf: Xf; color?: string }

function colorOf(el: Element | null, theme: Record<string, string>): string | undefined {
  if (!el || attr(el, 'auto') === '1') return undefined;
  let h: string | undefined;
  const rgb = attr(el, 'rgb'), th = attr(el, 'theme'), ix = attr(el, 'indexed');
  if (rgb) h = rgb.slice(-6).toLowerCase();
  else if (th != null) h = theme[THEME_ORDER[+th]] ?? undefined;
  else if (ix != null) h = +ix === 64 ? '000000' : +ix === 65 ? 'ffffff' : INDEXED[+ix];
  if (h && attr(el, 'tint')) h = tint(h, +attr(el, 'tint')!);
  return h ? `#${h}` : undefined;
}

function readStyles(pkg: Pkg, theme: Record<string, string>): Xf[] {
  const st = pkg.xml('xl/styles.xml')?.documentElement;
  const fmts: Record<number, string> = { ...BUILTIN_FORMATS };
  for (const n of all(kid(st, 'numFmts'), 'numFmt')) fmts[num(n, 'numFmtId')] = attr(n, 'formatCode') ?? 'General';
  const fonts: Font[] = kids(kid(st, 'fonts'), 'font').map((f) => ({
    b: !!kid(f, 'b') && attr(kid(f, 'b'), 'val') !== '0', i: !!kid(f, 'i') && attr(kid(f, 'i'), 'val') !== '0',
    u: !!kid(f, 'u') && attr(kid(f, 'u'), 'val') !== 'none', s: !!kid(f, 'strike') && attr(kid(f, 'strike'), 'val') !== '0',
    sz: num(kid(f, 'sz'), 'val', 11), color: colorOf(kid(f, 'color'), theme), name: attr(kid(f, 'name'), 'val') ?? 'Calibri', va: attr(kid(f, 'vertAlign'), 'val') ?? undefined,
  }));
  const fills = kids(kid(st, 'fills'), 'fill').map((f) => {
    const p = kid(f, 'patternFill');
    if (p && attr(p, 'patternType') && attr(p, 'patternType') !== 'none') return colorOf(kid(p, 'fgColor'), theme) ?? (attr(p, 'patternType') === 'solid' ? undefined : colorOf(kid(p, 'bgColor'), theme));
    const g = kid(f, 'gradientFill');
    return g ? colorOf(all(g, 'color')[0], theme) : undefined;
  });
  const side = (e: Element | null): Side | undefined => (e && attr(e, 'style') && attr(e, 'style') !== 'none' ? { style: attr(e, 'style')!, color: colorOf(kid(e, 'color'), theme) ?? '#000000' } : undefined);
  const borders: Border[] = kids(kid(st, 'borders'), 'border').map((b) => ({ l: side(kid(b, 'left') ?? kid(b, 'start')), r: side(kid(b, 'right') ?? kid(b, 'end')), t: side(kid(b, 'top')), b: side(kid(b, 'bottom')) }));
  const dflt: Font = fonts[0] ?? { b: false, i: false, u: false, s: false, sz: 11, name: 'Calibri' };
  const xfs = kids(kid(st, 'cellXfs'), 'xf').map((x): Xf => {
    const al = kid(x, 'alignment');
    return {
      fmt: fmts[num(x, 'numFmtId')] ?? 'General', font: fonts[num(x, 'fontId')] ?? dflt, fill: fills[num(x, 'fillId')], border: borders[num(x, 'borderId')] ?? {},
      h: attr(al, 'horizontal') ?? undefined, v: attr(al, 'vertical') ?? undefined, wrap: attr(al, 'wrapText') === '1' || attr(al, 'wrapText') === 'true',
      indent: num(al, 'indent'), rot: num(al, 'textRotation'),
    };
  });
  if (!xfs.length) xfs.push({ fmt: 'General', font: dflt, border: {}, wrap: false, indent: 0, rot: 0 });
  return xfs;
}

/** Rich or plain text of an <si>/<is> element, as text and HTML. */
function richText(si: Element, theme: Record<string, string>): { text: string; html?: string } {
  const runs = kids(si, 'r');
  if (!runs.length) return { text: all(si, 't').filter((t) => t.parentElement?.localName !== 'rPh').map((t) => t.textContent ?? '').join('') };
  let text = '', html = '';
  for (const r of runs) {
    const t = kid(r, 't')?.textContent ?? '';
    text += t;
    const p = kid(r, 'rPr');
    const css: string[] = [];
    if (p) {
      if (kid(p, 'b') && attr(kid(p, 'b'), 'val') !== '0') css.push('font-weight:700');
      if (kid(p, 'i') && attr(kid(p, 'i'), 'val') !== '0') css.push('font-style:italic');
      const deco = [kid(p, 'u') && attr(kid(p, 'u'), 'val') !== 'none' ? 'underline' : '', kid(p, 'strike') && attr(kid(p, 'strike'), 'val') !== '0' ? 'line-through' : ''].filter(Boolean);
      if (deco.length) css.push(`text-decoration:${deco.join(' ')}`);
      if (kid(p, 'sz')) css.push(`font-size:${num(kid(p, 'sz'), 'val', 11)}pt`);
      const c = colorOf(kid(p, 'color'), theme);
      if (c) css.push(`color:${c}`);
      const f = attr(kid(p, 'rFont'), 'val');
      if (f) css.push(`font-family:${familyCss(classifyFont(f))}`);
    }
    html += css.length ? `<span style="${css.join(';')}">${escapeHtml(t)}</span>` : escapeHtml(t);
  }
  return { text, html };
}

const colIndex = (ref: string) => { let n = 0; for (const c of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + c.charCodeAt(0) - 64; return n - 1; };
const parseRef = (ref: string) => ({ c: colIndex(ref), r: +(/\d+$/.exec(ref)?.[0] ?? '1') - 1 });
/** Excel column width (characters of the default font's max digit width, 7 px for Calibri 11) → px. */
const colPx = (w: number) => Math.max(0, Math.trunc(((256 * w + Math.trunc(128 / 7)) / 256) * 7));

const BORDER_CSS: Record<string, string> = {
  thin: '1px solid', hair: '1px dotted', dotted: '1px dotted', dashed: '1px dashed', dashDot: '1px dashed', dashDotDot: '1px dashed',
  medium: '2px solid', mediumDashed: '2px dashed', mediumDashDot: '2px dashed', mediumDashDotDot: '2px dashed', slantDashDot: '2px dashed',
  thick: '3px solid', double: '3px double',
};

interface Sheet { name: string; html: string[]; widths: number[]; landscape?: boolean; fit: boolean; empty: boolean }

function readSheet(pkg: Pkg, path: string, name: string, xfs: Xf[], shared: { text: string; html?: string }[], theme: Record<string, string>, date1904: boolean, o: ConvertOptions, margin: number): Sheet {
  const ws = pkg.xml(path)?.documentElement;
  const fmtPr = kid(ws, 'sheetFormatPr');
  const defW = fmtPr && attr(fmtPr, 'defaultColWidth') ? colPx(num(fmtPr, 'defaultColWidth')) : colPx(num(fmtPr, 'baseColWidth', 8) + 0.71);
  const defH = num(fmtPr, 'defaultRowHeight', 15) * (4 / 3);
  const colW: number[] = [], colHidden: boolean[] = [], colStyle: (Xf | undefined)[] = [];
  for (const c of all(kid(ws, 'cols'), 'col')) {
    for (let i = num(c, 'min') - 1; i < Math.min(num(c, 'max'), 16384); i++) {
      if (i > 1000) break;
      colW[i] = attr(c, 'width') ? colPx(num(c, 'width')) : defW;
      colHidden[i] = attr(c, 'hidden') === '1' || attr(c, 'hidden') === 'true';
      if (attr(c, 'style')) colStyle[i] = xfs[num(c, 'style')];
    }
  }
  // Cells
  const cells = new Map<number, Map<number, Cell>>();
  const rowH = new Map<number, number>(), rowHidden = new Set<number>();
  let maxR = -1, maxC = -1;
  const MAX_ROWS = 20000;
  for (const row of all(kid(ws, 'sheetData'), 'row')) {
    const r = num(row, 'r', 0) - 1;
    if (r < 0 || r >= MAX_ROWS) continue;
    if (attr(row, 'hidden') === '1' || attr(row, 'hidden') === 'true') rowHidden.add(r);
    if (attr(row, 'ht') && attr(row, 'customHeight') && attr(row, 'customHeight') !== '0') rowH.set(r, num(row, 'ht') * (4 / 3));
    let ci = -1;
    for (const c of kids(row, 'c')) {
      const ref = attr(c, 'r');
      ci = ref ? colIndex(ref) : ci + 1;
      const xf = xfs[num(c, 's')] ?? xfs[0];
      const t = attr(c, 't') ?? 'n';
      const v = kid(c, 'v')?.textContent ?? null;
      let cell: Cell | null = null;
      if (t === 's' && v != null) { const s = shared[+v] ?? { text: '' }; cell = { text: s.text, html: s.html, kind: 's', xf }; }
      else if (t === 'inlineStr') { const s = richText(kid(c, 'is') ?? c, theme); cell = { ...s, kind: 's', xf }; }
      else if (t === 'str' && v != null) cell = { text: v, kind: 's', xf };
      else if (t === 'b' && v != null) cell = { text: v === '1' ? 'TRUE' : 'FALSE', kind: 'b', xf };
      else if (t === 'e' && v != null) cell = { text: v, kind: 'e', xf };
      else if (t === 'd' && v != null) cell = { text: new Date(v).toLocaleDateString(), kind: 'date', xf };
      else if (v != null && v !== '') {
        const f = formatValue(+v, xf.fmt, date1904);
        cell = { text: f.text, kind: isDateFormat(xf.fmt) ? 'date' : 'n', xf, color: f.color };
      } else if (xf.fill || xf.border.l || xf.border.r || xf.border.t || xf.border.b) cell = { text: '', kind: 's', xf };
      if (!cell) continue;
      if (cell.kind === 's' && /@|;.*;.*;/.test(xf.fmt) && !cell.html) cell.text = formatValue(cell.text, xf.fmt).text;
      let m = cells.get(r);
      if (!m) cells.set(r, (m = new Map()));
      m.set(ci, cell);
      maxR = Math.max(maxR, r);
      maxC = Math.max(maxC, ci);
    }
  }
  // Merges
  const merges = new Map<string, { rs: number; cs: number }>(), covered = new Set<string>();
  for (const mc of all(kid(ws, 'mergeCells'), 'mergeCell')) {
    const [a, b] = (attr(mc, 'ref') ?? '').split(':');
    if (!a || !b) continue;
    const p = parseRef(a), q = parseRef(b);
    merges.set(`${p.r},${p.c}`, { rs: q.r - p.r + 1, cs: q.c - p.c + 1 });
    for (let r = p.r; r <= q.r; r++) for (let c = p.c; c <= q.c; c++) if (r !== p.r || c !== p.c) covered.add(`${r},${c}`);
    maxR = Math.max(maxR, q.r); maxC = Math.max(maxC, q.c);
  }
  const ps = kid(ws, 'pageSetup');
  const fitPr = attr(kid(kid(ws, 'sheetPr'), 'pageSetUpPr'), 'fitToPage') === '1';
  const sheet: Sheet = { name, html: [], widths: [], landscape: attr(ps, 'orientation') === 'landscape' ? true : attr(ps, 'orientation') === 'portrait' ? false : undefined, fit: o.fitToWidth ?? (fitPr && num(ps, 'fitToWidth', 1) === 1), empty: maxR < 0 };
  if (maxR < 0) return sheet;
  const maxW = readSheetPage(o, sheet.landscape, margin).contentW;

  const rows = Array.from({ length: maxR + 1 }, (_, r) => r).filter((r) => !rowHidden.has(r));
  const cols = Array.from({ length: maxC + 1 }, (_, c) => c).filter((c) => !colHidden[c]);
  const width = (c: number) => colW[c] ?? defW;
  const get = (r: number, c: number) => cells.get(r)?.get(c);
  const hasBorders = [...cells.values()].some((m) => [...m.values()].some((c) => c.xf.border.l || c.xf.border.r || c.xf.border.t || c.xf.border.b));
  const printGrid = attr(kid(ws, 'printOptions'), 'gridLines');
  const grid = o.gridlines ?? (printGrid != null ? printGrid === '1' || printGrid === 'true' : !hasBorders);

  // Column bands that fit the page width (or one band when scaling to fit).
  const bands: number[][] = [];
  if (sheet.fit) bands.push(cols);
  else {
    let cur: number[] = [], w = 0;
    for (const c of cols) { if (cur.length && w + width(c) > maxW) { bands.push(cur); cur = []; w = 0; } cur.push(c); w += width(c); }
    if (cur.length) bands.push(cur);
  }
  const GRID = '1px solid #d4d4d4';
  const sideCss = (s?: Side) => (s ? `${BORDER_CSS[s.style] ?? '1px solid'} ${s.color}` : '');
  for (const band of bands) {
    const inBand = new Set(band);
    const tw = band.reduce((n, c) => n + width(c), 0);
    let h = `<table style="table-layout:fixed;border-collapse:collapse;width:${tw}px"><colgroup>${band.map((c) => `<col style="width:${width(c)}px">`).join('')}</colgroup>`;
    for (const r of rows) {
      const ht = rowH.get(r) ?? defH;
      h += `<tr style="height:${ht.toFixed(2)}px">`;
      band.forEach((c, bi) => {
        if (covered.has(`${r},${c}`)) return;   // merged away (content shows in the band holding the merge's first cell)
        const cell = get(r, c);
        const mg = merges.get(`${r},${c}`);
        const xf = cell?.xf ?? colStyle[c] ?? xfs[0];
        const f = xf.font;
        const css: string[] = [`font-family:${familyCss(classifyFont(f.name))}`, `font-size:${f.sz}pt`, 'padding:0 3px', 'overflow:hidden'];
        if (f.b) css.push('font-weight:700');
        if (f.i) css.push('font-style:italic');
        if (f.u || f.s) css.push(`text-decoration:${[f.u && 'underline', f.s && 'line-through'].filter(Boolean).join(' ')}`);
        const color = cell?.color ?? f.color;
        if (color) css.push(`color:${color}`);
        if (xf.fill) css.push(`background:${xf.fill}`);
        const kind = cell?.kind ?? 's';
        const halign = xf.h && xf.h !== 'general' ? (xf.h === 'centerContinuous' || xf.h === 'distributed' ? 'center' : xf.h === 'fill' ? 'left' : xf.h) : kind === 'n' || kind === 'date' ? 'right' : kind === 'b' || kind === 'e' ? 'center' : 'left';
        css.push(`text-align:${halign}`, `vertical-align:${xf.v === 'center' ? 'middle' : xf.v === 'top' ? 'top' : 'bottom'}`);
        if (xf.indent) css.push(`padding-${halign === 'right' ? 'right' : 'left'}:${3 + xf.indent * 9}px`);
        // Borders: explicit ones, else gridlines on edges neither neighbour styles (and not across fills).
        const right = get(r, c + (mg?.cs ?? 1)), below = get(r + (mg?.rs ?? 1), c);
        const edge = (own: Side | undefined, other: Side | undefined, otherFill?: string) => sideCss(own) || sideCss(other) || (grid && !xf.fill && !otherFill ? GRID : '');
        const left = get(r, c - 1), above = get(r - 1, c);
        const bt = edge(xf.border.t, above?.xf.border.b, above?.xf.fill), bb = edge(xf.border.b, below?.xf.border.t, below?.xf.fill);
        const bl = edge(xf.border.l, left?.xf.border.r, left?.xf.fill), br = edge(xf.border.r, right?.xf.border.l, right?.xf.fill);
        if (bt) css.push(`border-top:${bt}`);
        if (bb) css.push(`border-bottom:${bb}`);
        if (bl) css.push(`border-left:${bl}`);
        if (br) css.push(`border-right:${br}`);
        // Unwrapped text spills into empty neighbours, like Excel.
        const text = cell?.text ?? '';
        if (xf.wrap) css.push('white-space:pre-wrap', 'overflow-wrap:anywhere');
        else {
          css.push('white-space:pre');
          const next = band[bi + 1];
          if (text && kind === 's' && halign === 'left' && (next === undefined || (inBand.has(next) && !get(r, next)?.text)) && !mg) css.push('overflow:visible');
        }
        let content = cell?.html ?? escapeHtml(text);
        if (f.va === 'superscript' || f.va === 'subscript') content = `<${f.va === 'superscript' ? 'sup' : 'sub'}>${content}</${f.va === 'superscript' ? 'sup' : 'sub'}>`;
        const span = mg ? `${mg.rs > 1 ? ` rowspan="${Math.min(mg.rs, rows.filter((x) => x >= r && x < r + mg.rs).length)}"` : ''}${mg.cs > 1 ? ` colspan="${band.filter((x) => x >= c && x < c + mg.cs).length}"` : ''}` : '';
        h += `<td${span} style="${css.join(';')}">${content}</td>`;
      });
      h += '</tr>';
    }
    sheet.html.push(h + '</table>');
    sheet.widths.push(tw);
  }
  return sheet;
}

export async function xlsxToPdf(file: Blob, o: ConvertOptions = {}): Promise<Uint8Array> {
  o.onProgress?.('Reading workbook…');
  const pkg = await openPkg(file, '.xlsx');
  const wb = pkg.xml('xl/workbook.xml')?.documentElement;
  if (!wb) throw new Error('This file is not an Excel .xlsx workbook.');
  const wbRels = pkg.rels('xl/workbook.xml');
  const themeRel = [...wbRels.values()].find((r) => r.type === 'theme');
  const theme = themeColors(themeRel ? pkg.xml(themeRel.target) : null);
  const xfs = readStyles(pkg, theme);
  const sstRel = [...wbRels.values()].find((r) => r.type === 'sharedStrings');
  const shared = all(pkg.xml(sstRel?.target ?? 'xl/sharedStrings.xml')?.documentElement, 'si').map((si) => richText(si, theme));
  const date1904 = ['1', 'true'].includes(attr(kid(wb, 'workbookPr'), 'date1904') ?? '');
  const title = o.title ?? (baseName(file) || 'Workbook');
  const m = o.margin ?? 36;

  const sheets: Sheet[] = [];
  for (const s of all(kid(wb, 'sheets'), 'sheet')) {
    if (attr(s, 'state') === 'hidden' || attr(s, 'state') === 'veryHidden') continue;
    const rel = wbRels.get(s.getAttribute('r:id') ?? attr(s, 'id') ?? '');
    if (!rel || rel.type !== 'worksheet') continue;
    const name = attr(s, 'name') ?? 'Sheet';
    o.onProgress?.(`Reading sheet “${name}”…`);
    sheets.push(readSheet(pkg, rel.target, name, xfs, shared, theme, date1904, o, m));
  }
  const used = sheets.filter((s) => !s.empty);
  if (!used.length) throw new Error('This workbook has no cells to print.');

  // Lay out every band of every sheet in one frame, each in its own container.
  const showNames = o.sheetNames ?? true;
  const body = used.map((s, si) => s.html.map((t, bi) =>
    `<div class="pp-band" data-s="${si}" data-b="${bi}" style="width:max-content;padding-bottom:40px">${t}</div>`).join('') +
    `<div class="pp-name" data-s="${si}" style="font-size:9pt;font-family:${familyCss('sans')};color:#666;white-space:pre">${escapeHtml(s.name)}</div>`).join('');
  o.onProgress?.('Laying out sheets…');
  const f = await openFrame(body, 2400);
  try {
    await prepare(f);
    const flows: FlowSpec[] = [];
    for (const band of Array.from(f.doc.querySelectorAll<HTMLElement>('.pp-band'))) {
      const s = used[+band.dataset.s!];
      const pg = readSheetPage(o, s.landscape, m);
      const table = band.firstElementChild as HTMLElement;
      const r = table.getBoundingClientRect();
      const scale = s.fit ? Math.min(PX, (pg.W - 2 * m) / Math.max(1, r.width)) : PX;
      const name = f.doc.querySelector<HTMLElement>(`.pp-name[data-s="${band.dataset.s}"]`)!;
      const nr = name.getBoundingClientRect();
      flows.push({
        root: table, pageW: pg.W / scale, pageH: pg.H / scale, originX: r.left - m / scale, bodyTop: r.top,
        dstTop: m / scale, dstBottom: (pg.H - m) / scale, scale, paginate: true,
        stamps: showNames ? [{ root: name, srcTop: nr.top, dstTop: (m * 0.45) / scale - nr.height / 2 }] : [],
      });
    }
    return await flowsToPdf(f, flows, { title, onProgress: o.onProgress });
  } finally { f.destroy(); }
}

/** Page geometry for a sheet: explicit options win over the sheet's own orientation. */
function readSheetPage(o: ConvertOptions, sheetLandscape: boolean | undefined, m: number) {
  const [W, H] = pagePts({ ...o, landscape: o.landscape ?? sheetLandscape ?? false });
  return { W, H, contentW: (W - 2 * m) / PX };
}
