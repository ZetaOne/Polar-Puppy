// PDF → PowerPoint (.pptx). Two modes:
//  • 'image'    — each page rendered as one full-slide picture (looks identical, not editable);
//  • 'editable' — each paragraph a positioned text box, tables as real PowerPoint tables, images as
//                 pictures; no background raster, so nothing is duplicated (vector drawings are lost).
// The deck has one slide size (PowerPoint's rule): the first page's; other pages are scaled to fit, centred.
import type { PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from '../../engine';
import { extractLayout, joinSpans, isNumeric, type Block, type Paragraph, type Span, type Table, type Progress } from './layout';
import { esc, XML, EMU, pack, contentTypes, rels, packageParts, CORE_TYPES } from './ooxml';

export interface PptxOptions {
  mode: 'image' | 'editable';
  pages?: number[];
  /** Render scale for 'image' mode (default 2 = 144 dpi). */
  scale?: number;
  title?: string;
  bytes?: ArrayBuffer;
  onProgress?: Progress;
}

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const GRP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

/** Page-point → slide-EMU mapping for one page. */
interface Map { s: number; ox: number; oy: number }
const X = (m: Map, v: number) => Math.round(m.ox + v * m.s * EMU), Y = (m: Map, v: number) => Math.round(m.oy + v * m.s * EMU), D = (m: Map, v: number) => Math.max(1, Math.round(v * m.s * EMU));
const xfrm = (m: Map, x: number, y: number, w: number, h: number, tag = 'a:xfrm') => `<${tag}><a:off x="${X(m, x)}" y="${Y(m, y)}"/><a:ext cx="${D(m, w)}" cy="${D(m, h)}"/></${tag}>`;

class Slide {
  id = 1; rels: [string, string, string][] = [['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']]; shapes: string[] = [];
  constructor(public m: Map, public media: { name: string; data: Uint8Array }[]) {}
  picture(data: Uint8Array, mime: string, x: number, y: number, w: number, h: number) {
    const k = this.media.length + 1, name = `image${k}.${mime === 'image/png' ? 'png' : 'jpeg'}`, rid = `rId${this.rels.length + 1}`, id = ++this.id;
    this.media.push({ name, data }); this.rels.push([rid, 'image', `../media/${name}`]);
    this.shapes.push(`<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>`
      + `<p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(this.m, x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`);
  }
  xml() { return XML + `<p:sld ${NS}><p:cSld><p:spTree>${GRP}${this.shapes.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`; }
}

function runs(spans: Span[], s: number): string {
  return spans.map((sp) => {
    const sz = Math.max(100, Math.min(400000, Math.round(sp.size * s * 100))), f = esc(sp.font);
    return `<a:r><a:rPr lang="en-US" sz="${sz}" b="${sp.bold ? 1 : 0}" i="${sp.italic ? 1 : 0}" dirty="0"><a:solidFill><a:srgbClr val="${sp.color}"/></a:solidFill>`
      + `<a:latin typeface="${f}"/><a:cs typeface="${f}"/></a:rPr><a:t>${esc(sp.text)}</a:t></a:r>`;
  }).join('');
}

function textBox(sl: Slide, b: Paragraph) {
  const spans = joinSpans(b.lines);
  if (b.list && spans.length) spans.unshift({ ...spans[0], text: (b.list.ordered ? b.list.marker : '\u2022') + ' ' });
  if (!spans.length) return;
  const m = sl.m, id = ++sl.id;
  let pitch = 0;
  if (b.lines.length > 1) { const d = b.lines.slice(1).map((l, i) => l.y0 - b.lines[i].y0).sort((x, y) => x - y); pitch = d[Math.floor(d.length / 2)]; }
  const algn = { left: 'l', center: 'ctr', right: 'r', justify: 'just' }[b.align];
  const lnSpc = pitch > 0 && pitch < 3 * b.size ? `<a:lnSpc><a:spcPts val="${Math.round(pitch * m.s * 100)}"/></a:lnSpc>` : '';
  // Slightly wider than the PDF's lines, so substituted fonts don't wrap early; single lines never wrap.
  const w = (b.x1 - b.x0) * 1.04 + 2;
  sl.shapes.push(`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="TextBox ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>`
    + `<p:spPr>${xfrm(m, b.x0, b.y0, w, b.y1 - b.y0)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>`
    + `<p:txBody><a:bodyPr wrap="${b.lines.length > 1 ? 'square' : 'none'}" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>`
    + `<a:p><a:pPr algn="${algn}">${lnSpc}</a:pPr>${runs(spans, m.s)}</a:p></p:txBody></p:sp>`);
}

function table(sl: Slide, t: Table) {
  const m = sl.m, id = ++sl.id, n = Math.max(...t.rows.map((r) => r.length));
  const widths = Array.from({ length: n }, (_, c) => Math.max(10, (t.cols[c + 1] ?? t.x1) - (t.cols[c] ?? t.x0)));
  const heights = t.rows.map((_, r) => Math.max(8, (t.rowY[r + 1] ?? t.y1) - (t.rowY[r] ?? t.y0)));
  const ln = (tag: string) => t.ruled ? `<a:${tag} w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:${tag}>` : `<a:${tag} w="0"><a:noFill/></a:${tag}>`;
  const rows = t.rows.map((r, ri) => `<a:tr h="${D(m, heights[ri])}">` + widths.map((_, c) => {
    const cell = r[c], spans = cell ? joinSpans(cell.lines) : [];
    const size = Math.round((spans[0]?.size ?? 10) * m.s * 100);
    const algn = cell && isNumeric(cell.text) ? 'r' : 'l';
    return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="${algn}"/>${runs(spans, m.s)}<a:endParaRPr lang="en-US" sz="${Math.max(100, size)}" dirty="0"/></a:p></a:txBody>`
      + `<a:tcPr marL="${D(m, 3)}" marR="${D(m, 3)}" marT="${D(m, 1)}" marB="${D(m, 1)}">${ln('lnL')}${ln('lnR')}${ln('lnT')}${ln('lnB')}<a:noFill/></a:tcPr></a:tc>`;
  }).join('') + '</a:tr>').join('');
  sl.shapes.push(`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>`
    + xfrm(m, t.x0, t.y0, widths.reduce((a, b) => a + b, 0), heights.reduce((a, b) => a + b, 0), 'p:xfrm')
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr><a:tableStyleId>{2D5ABB26-0587-4C30-8999-92F81FD0307C}</a:tableStyleId></a:tblPr>'
    + `<a:tblGrid>${widths.map((w) => `<a:gridCol w="${D(m, w)}"/>`).join('')}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`);
}

const THEME = XML + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements>`
  + '<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
  + '<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>'
  + '<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>'
  + '<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>'
  + '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
  + '<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
  + '<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
  + '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
  + '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>'
  + '</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';

const MASTER = XML + `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}</p:spTree></p:cSld>`
  + '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
  + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>';
const LAYOUT = XML + `<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${GRP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

/** Convert a PDF to a PowerPoint deck. */
export async function pdfToPptx(engine: Engine, doc: PdfDocumentObject, opts: PptxOptions): Promise<Uint8Array> {
  const idx = (opts.pages ?? doc.pages.map((_, i) => i)).filter((i) => doc.pages[i]);
  const first = doc.pages[idx[0] ?? 0] ?? { size: { width: 720, height: 540 } };
  // Slide size in EMU, kept inside PowerPoint's 1"–56" limits.
  let k = 1; const fw = first.size.width, fh = first.size.height;
  k = Math.max(k, 914400 / (Math.min(fw, fh) * EMU)); k = Math.min(k, 51206400 / (Math.max(fw, fh) * EMU));
  const cx = Math.round(fw * k * EMU), cy = Math.round(fh * k * EMU);
  const fit = (w: number, h: number): Map => { const s = Math.min(cx / (w * EMU), cy / (h * EMU)); return { s, ox: (cx - w * s * EMU) / 2, oy: (cy - h * s * EMU) / 2 }; };
  const media: { name: string; data: Uint8Array }[] = [], slides: Slide[] = [];
  if (opts.mode === 'image') {
    for (const [n, i] of idx.entries()) {
      const p = doc.pages[i], sl = new Slide(fit(p.size.width, p.size.height), media);
      const blob = await engine.renderPage(doc, p, { scaleFactor: opts.scale ?? 2, dpr: 1, imageType: 'image/jpeg', imageQuality: 0.88, withAnnotations: true }).toPromise();
      sl.picture(new Uint8Array(await blob.arrayBuffer()), 'image/jpeg', 0, 0, p.size.width, p.size.height);
      slides.push(sl); opts.onProgress?.(n + 1, idx.length);
    }
  } else {
    const L = await extractLayout(engine, doc, { pages: idx, bytes: opts.bytes, onProgress: opts.onProgress });
    for (const p of L.pages) {
      const sl = new Slide(fit(p.width, p.height), media);
      const order: Block[] = [...p.blocks.filter((b) => b.kind === 'image'), ...p.blocks.filter((b) => b.kind !== 'image')];   // pictures at the back
      for (const b of order) {
        if (b.kind === 'image') sl.picture(b.data, b.mime, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
        else if (b.kind === 'table') table(sl, b);
        else textBox(sl, b);
      }
      slides.push(sl);
    }
  }
  if (!slides.length) slides.push(new Slide(fit(fw, fh), media));
  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': contentTypes({
      '/ppt/presentation.xml': 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
      '/ppt/slideMasters/slideMaster1.xml': 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml',
      '/ppt/slideLayouts/slideLayout1.xml': 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml',
      '/ppt/theme/theme1.xml': 'application/vnd.openxmlformats-officedocument.theme+xml',
      '/ppt/presProps.xml': 'application/vnd.openxmlformats-officedocument.presentationml.presProps+xml',
      '/ppt/viewProps.xml': 'application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml',
      '/ppt/tableStyles.xml': 'application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml',
      ...Object.fromEntries(slides.map((_, i) => [`/ppt/slides/slide${i + 1}.xml`, 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'])),
      ...CORE_TYPES,
    }),
    ...packageParts('officeDocument', 'ppt/presentation.xml', opts.title ?? '', 'Polar Puppy'),
    'ppt/presentation.xml': XML + `<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst>`
      + `<p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rIdSlide${i + 1}"/>`).join('')}</p:sldIdLst>`
      + `<p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([['rIdMaster', 'slideMaster', 'slideMasters/slideMaster1.xml'],
      ...slides.map((_, i) => [`rIdSlide${i + 1}`, 'slide', `slides/slide${i + 1}.xml`] as [string, string, string]),
      ['rIdPres', 'presProps', 'presProps.xml'], ['rIdView', 'viewProps', 'viewProps.xml'], ['rIdTheme', 'theme', 'theme/theme1.xml'], ['rIdTbl', 'tableStyles', 'tableStyles.xml']]),
    'ppt/slideMasters/slideMaster1.xml': MASTER,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'theme', '../theme/theme1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': LAYOUT,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/theme/theme1.xml': THEME,
    'ppt/presProps.xml': XML + `<p:presentationPr ${NS}/>`,
    'ppt/viewProps.xml': XML + `<p:viewPr ${NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`,
    'ppt/tableStyles.xml': XML + '<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>',
  };
  slides.forEach((s, i) => { files[`ppt/slides/slide${i + 1}.xml`] = s.xml(); files[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = rels(s.rels); });
  for (const m of media) files[`ppt/media/${m.name}`] = m.data;
  return pack(files);
}
