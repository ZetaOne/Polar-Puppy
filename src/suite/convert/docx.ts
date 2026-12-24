// PDF → Word (.docx). Hand-written WordprocessingML: one section per PDF page (its size, orientation and
// margins), paragraphs with real fonts/sizes/bold/italic/colour, Heading 1–6 styles, numbered and bulleted
// lists, tables (w:tbl, bordered when the PDF ruled them) and inline pictures. Multi-column pages flow as a
// single column in reading order, each paragraph keeping its column's width.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from '../../engine';
import { extractLayout, joinSpans, isNumeric, type Block, type Figure, type PageLayout, type Paragraph, type Span, type Table, type Progress } from './layout';
import { esc, XML, emu, twip, pack, contentTypes, rels, packageParts, CORE_TYPES } from './ooxml';

export interface DocxOptions {
  pages?: number[];
  /** Include images (default true). */
  images?: boolean;
  title?: string;
  bytes?: ArrayBuffer;
  onProgress?: Progress;
}

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

function run(s: Span): string {
  const f = esc(s.font);
  const rpr = `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/>` + (s.bold ? '<w:b/><w:bCs/>' : '') + (s.italic ? '<w:i/><w:iCs/>' : '')
    + (s.color !== '000000' ? `<w:color w:val="${s.color}"/>` : '') + `<w:sz w:val="${Math.max(2, Math.round(s.size * 2))}"/><w:szCs w:val="${Math.max(2, Math.round(s.size * 2))}"/>`;
  return `<w:r><w:rPr>${rpr}</w:rPr><w:t xml:space="preserve">${esc(s.text)}</w:t></w:r>`;
}

interface Ctx { media: { name: string; data: Uint8Array }[]; rels: [string, string, string][]; nums: { start: number; fmt: string }[]; pic: number }

interface Frame { left: number; areaW: number; areaH: number; regions: Map<number, { x0: number; x1: number }> }

/** Margins from the page's content box, clamped to sensible values. */
function frame(p: PageLayout) {
  const bs = p.blocks.filter((b) => !(b.kind === 'image' && b.background));
  const c = bs.length ? { x0: Math.min(...bs.map((b) => b.x0)), x1: Math.max(...bs.map((b) => b.x1)), y0: Math.min(...bs.map((b) => b.y0)), y1: Math.max(...bs.map((b) => b.y1)) } : { x0: 72, x1: p.width - 72, y0: 72, y1: p.height - 72 };
  const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  const m = { left: clamp(c.x0, 18, 108), right: clamp(p.width - c.x1, 18, 108), top: clamp(c.y0, 18, 72), bottom: clamp(p.height - c.y1, 18, 36) };
  const regions = new Map<number, { x0: number; x1: number }>();
  for (const b of p.blocks) if (b.kind === 'para') { const r = regions.get(b.region); regions.set(b.region, r ? { x0: Math.min(r.x0, b.x0), x1: Math.max(r.x1, b.x1) } : { x0: b.x0, x1: b.x1 }); }
  return { m, f: { left: m.left, areaW: p.width - m.left - m.right, areaH: p.height - m.top - m.bottom, regions } as Frame };
}

function paragraph(b: Paragraph, f: Frame, before: number, listNum: number): string {
  const spans = joinSpans(b.lines);
  const rg = f.regions.get(b.region) ?? { x0: f.left, x1: f.left + f.areaW };
  const narrow = rg.x1 - rg.x0 < 0.8 * f.areaW;
  const origin = narrow ? rg.x0 : f.left;                       // columns flow at the left margin
  const rightInd = narrow ? Math.max(0, f.areaW - (rg.x1 - rg.x0) * 1.03 - 2) : 0;
  let pPr = b.heading ? `<w:pStyle w:val="Heading${b.heading}"/>` : b.list ? '<w:pStyle w:val="ListParagraph"/>' : '';
  if (b.list) pPr += `<w:numPr><w:ilvl w:val="${b.list.level}"/><w:numId w:val="${listNum}"/></w:numPr>`;
  let line = '';
  if (b.lines.length > 1) {
    const d = b.lines.slice(1).map((l, i) => l.y0 - b.lines[i].y0).sort((x, y) => x - y);
    const pitch = d[Math.floor(d.length / 2)];
    if (pitch > b.size * 0.9 && pitch < b.size * 3) line = ` w:line="${twip(pitch)}" w:lineRule="atLeast"`;
  }
  pPr += `<w:spacing w:before="${twip(Math.max(0, Math.min(72, before)))}" w:after="0"${line}/>`;
  if (b.align !== 'center' && b.align !== 'right') {
    if (b.list) {
      const tx = b.lines[0].x0;
      pPr += `<w:ind w:left="${twip(Math.max(0, tx - origin))}" w:right="${twip(rightInd)}" w:hanging="${twip(Math.max(9, tx - b.x0))}"/>`;
    } else {
      const rest = b.lines.length > 1 ? Math.min(...b.lines.slice(1).map((l) => l.x0)) : b.lines[0].x0;
      const left = Math.max(0, rest - origin), first = b.lines[0].x0 - rest;
      pPr += `<w:ind w:left="${twip(left)}" w:right="${twip(b.lines.length > 1 ? rightInd : 0)}"${first >= 0 ? ` w:firstLine="${twip(first)}"` : ` w:hanging="${twip(Math.min(-first, left))}"`}/>`;
    }
  }
  if (b.align !== 'left') pPr += `<w:jc w:val="${b.align === 'justify' ? 'both' : b.align}"/>`;
  return `<w:p><w:pPr>${pPr}</w:pPr>${spans.map(run).join('')}</w:p>`;
}

function table(t: Table, f: Frame, before: number): string {
  const n = Math.max(...t.rows.map((r) => r.length));
  let widths = Array.from({ length: n }, (_, c) => Math.max(18, (t.cols[c + 1] ?? t.x1) - (t.cols[c] ?? t.x0)));
  const total = widths.reduce((a, b) => a + b, 0), scale = total > f.areaW ? f.areaW / total : 1;
  widths = widths.map((w) => w * scale);
  const ind = Math.max(0, Math.min(f.areaW - total * scale, t.x0 - f.left));
  const bd = (s: string) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`;
  const borders = t.ruled ? `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(bd).join('')}</w:tblBorders>` : '';
  const spacer = before > 4 ? `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${twip(Math.min(72, before))}" w:lineRule="exact"/></w:pPr></w:p>` : '';
  const rows = t.rows.map((r, ri) => '<w:tr>' + (ri === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : '') + widths.map((w, c) => {
    const cell = r[c];
    const spans = cell ? joinSpans(cell.lines) : [];
    const jc = cell && isNumeric(cell.text) ? '<w:jc w:val="right"/>' : '';
    return `<w:tc><w:tcPr><w:tcW w:w="${twip(w)}" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:before="0" w:after="0"/>${jc}</w:pPr>${spans.map(run).join('')}</w:p></w:tc>`;
  }).join('') + '</w:tr>').join('');
  return spacer + `<w:tbl><w:tblPr><w:tblW w:w="${twip(total * scale)}" w:type="dxa"/><w:tblInd w:w="${twip(ind)}" w:type="dxa"/>${borders}<w:tblLayout w:type="fixed"/>`
    + `<w:tblCellMar><w:left w:w="57" w:type="dxa"/><w:right w:w="57" w:type="dxa"/></w:tblCellMar></w:tblPr>`
    + `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${twip(w)}"/>`).join('')}</w:tblGrid>${rows}</w:tbl>`;
}

function picture(fig: Figure, f: Frame, before: number, ctx: Ctx): string {
  const k = ctx.media.length + 1, ext = fig.mime === 'image/png' ? 'png' : 'jpeg', name = `image${k}.${ext}`, rid = `rIdImg${k}`;
  ctx.media.push({ name, data: fig.data }); ctx.rels.push([rid, 'image', `media/${name}`]);
  let w = fig.x1 - fig.x0, h = fig.y1 - fig.y0;
  const s = Math.min(1, f.areaW / w, (f.areaH - 4) / h); w *= s; h *= s;
  const id = ++ctx.pic, cx = emu(w), cy = emu(h);
  const ind = Math.max(0, Math.min(f.areaW - w, fig.x0 - f.left));
  return `<w:p><w:pPr><w:spacing w:before="${twip(Math.max(0, Math.min(72, before)))}" w:after="0"/><w:ind w:left="${twip(ind)}"/></w:pPr><w:r><w:drawing>`
    + `<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="Picture ${id}"/>`
    + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>'
    + `<pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
}

function sectPr(p: PageLayout, m: { left: number; right: number; top: number; bottom: number }): string {
  const land = p.width > p.height;
  return `<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="${twip(p.width)}" w:h="${twip(p.height)}"${land ? ' w:orient="landscape"' : ''}/>`
    + `<w:pgMar w:top="${twip(m.top)}" w:right="${twip(m.right)}" w:bottom="${twip(m.bottom)}" w:left="${twip(m.left)}" w:header="${twip(Math.min(36, m.top / 2))}" w:footer="${twip(Math.min(36, m.bottom / 2))}" w:gutter="0"/>`
    + '<w:cols w:space="720"/></w:sectPr>';
}

function body(pages: PageLayout[], ctx: Ctx, images: boolean): string {
  let out = '';
  pages.forEach((p, pi) => {
    const { m, f } = frame(p);
    let prev: Block | null = null, listRun: number | null = null;
    for (const b of p.blocks) {
      if (b.kind === 'image' && (b.background || !images)) continue;
      const before = prev && b.y0 > prev.y1 ? b.y0 - prev.y1 : prev ? 4 : 0;
      if (b.kind === 'para') {
        let num = 1;
        if (b.list?.ordered) {
          const fmt = /^\(?[a-z]/.test(b.list.marker) ? 'lowerLetter' : /^\(?[ivx]/.test(b.list.marker) ? 'lowerRoman' : 'decimal';
          if (listRun === null || !(prev?.kind === 'para' && prev.list?.ordered)) { ctx.nums.push({ start: b.list.start, fmt }); listRun = ctx.nums.length + 1; }
          num = listRun;
        } else listRun = null;
        out += paragraph(b, f, before, num);
      } else if (b.kind === 'table') { out += table(b, f, before); listRun = null; }
      else { out += picture(b, f, before, ctx); listRun = null; }
      prev = b;
    }
    // Section break carrying this page's size/margins (a near-invisible paragraph), or the final body sectPr.
    if (pi < pages.length - 1) out += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${sectPr(p, m)}</w:pPr></w:p>`;
    else out += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr></w:p>` + sectPr(p, m).replace('<w:type w:val="nextPage"/>', '');
  });
  return out;
}

const STYLES = XML + `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`
  + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>'
  + '<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
  + [1, 2, 3, 4, 5, 6].map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>`
    + `<w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:bCs/></w:rPr></w:style>`).join('')
  + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/></w:style>'
  + '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>'
  + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/>'
  + '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
  + '<w:style w:type="numbering" w:default="1" w:styleId="NoList"><w:name w:val="No List"/><w:uiPriority w:val="99"/><w:semiHidden/></w:style>'
  + '</w:styles>';

function numbering(nums: { start: number; fmt: string }[]): string {
  const lvl = (i: number, fmt: string, text: string) => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/>`
    + `<w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
  const bullets = ['\u2022', '\u25E6', '\u25AA'];
  const abs = (id: number, fmt: string) => `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>`
    + Array.from({ length: 9 }, (_, i) => fmt === 'bullet' ? lvl(i, 'bullet', bullets[i % 3]) : lvl(i, i === 0 ? fmt : 'decimal', `%${i + 1}${fmt === 'decimal' ? '.' : ')'}`)).join('') + '</w:abstractNum>';
  const fmts = ['decimal', 'lowerLetter', 'lowerRoman'];
  return XML + '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + abs(0, 'bullet') + fmts.map((f, k) => abs(k + 1, f)).join('')
    + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
    + nums.map((n, k) => `<w:num w:numId="${k + 2}"><w:abstractNumId w:val="${fmts.indexOf(n.fmt) + 1}"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${n.start}"/></w:lvlOverride></w:num>`).join('')
    + '</w:numbering>';
}

/** Convert a PDF to an editable Word document. */
export async function pdfToDocx(engine: Engine, doc: PdfDocumentObject, opts: DocxOptions = {}): Promise<Uint8Array> {
  const L = await extractLayout(engine, doc, { pages: opts.pages, images: opts.images !== false, bytes: opts.bytes, onProgress: opts.onProgress });
  const ctx: Ctx = { media: [], rels: [], nums: [], pic: 0 };
  const pages = L.pages.length ? L.pages : [{ index: 0, width: 612, height: 792, blocks: [], lines: [] }];
  const xml = XML + `<w:document ${NS}><w:body>${body(pages, ctx, opts.images !== false)}</w:body></w:document>`;
  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': contentTypes({
      '/word/document.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
      '/word/styles.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
      '/word/numbering.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
      '/word/settings.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml',
      ...CORE_TYPES,
    }),
    ...packageParts('officeDocument', 'word/document.xml', opts.title ?? '', 'Polar Puppy'),
    'word/document.xml': xml,
    'word/styles.xml': STYLES,
    'word/numbering.xml': numbering(ctx.nums),
    'word/settings.xml': XML + '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/>'
      + '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>',
    'word/_rels/document.xml.rels': rels([['rIdStyles', 'styles', 'styles.xml'], ['rIdNumbering', 'numbering', 'numbering.xml'], ['rIdSettings', 'settings', 'settings.xml'], ...ctx.rels]),
  };
  for (const m of ctx.media) files[`word/media/${m.name}`] = m.data;
  return pack(files);
}
