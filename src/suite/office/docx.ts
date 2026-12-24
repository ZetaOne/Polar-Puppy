// DOCX → PDF. docx-preview (Apache-2.0) turns the document into styled HTML — paragraphs, runs, styles,
// numbering, tables, images, headers/footers, sections with page size and margins. Each rendered
// <section> (one per section / explicit page break) becomes a flow: its body is paginated to the page's
// content height and its header/footer are stamped onto every page it produces.
import { baseName, PX, type ConvertOptions } from './common';
import { openFrame, prepare, settle } from './frame';
import { FIELD_PAGE, FIELD_PAGES, flowsToPdf, parseColor, type FlowSpec } from './layout';

/** Replace PAGE / NUMPAGES fields in header/footer XML with placeholders resolved when each page is drawn. */
function markFields(xml: string): string {
  const mark = (instr: string) => (/^\s*PAGE\b/i.test(instr) ? FIELD_PAGE : /^\s*(NUMPAGES|SECTIONPAGES)\b/i.test(instr) ? FIELD_PAGES : null);
  const run = (rPr: string, text: string) => `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
  const rpr = (s: string) => /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(s)?.[0] ?? '';
  xml = xml.replace(/<w:fldSimple\b[^>]*?w:instr="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/w:fldSimple>)/g, (m, instr: string, inner = '') => {
    const k = mark(instr);
    return k ? run(rpr(inner), k) : m;
  });
  // Complex fields: <w:r>begin</w:r><w:r>instrText</w:r><w:r>separate</w:r><w:r>cached result</w:r><w:r>end</w:r>
  return xml.replace(/<w:r\b(?:(?!<w:r\b)[\s\S])*?w:fldCharType="begin"[\s\S]*?w:fldCharType="end"[^>]*>[\s\S]*?<\/w:r>/g, (m) => {
    const instr = Array.from(m.matchAll(/<w:instrText[^>]*>([^<]*)<\/w:instrText>/g)).map((x) => x[1]).join('');
    const k = mark(instr);
    return k ? run(rpr(m), k) : m;
  });
}

export async function docxToPdf(file: Blob, o: ConvertOptions = {}): Promise<Uint8Array> {
  o.onProgress?.('Reading document…');
  const { unzipSync, zipSync, strFromU8, strToU8 } = await import('fflate');
  let zip: Record<string, Uint8Array>;
  try { zip = unzipSync(new Uint8Array(await file.arrayBuffer())); } catch { throw new Error('This file is not a valid .docx document.'); }
  if (!zip['word/document.xml']) throw new Error('This file is not a Word .docx document.');
  for (const k of Object.keys(zip)) if (/^word\/(header|footer)\d*\.xml$/.test(k)) zip[k] = strToU8(markFields(strFromU8(zip[k])));
  const title = o.title ?? (/<dc:title>([^<]+)<\/dc:title>/.exec(zip['docProps/core.xml'] ? strFromU8(zip['docProps/core.xml']) : '')?.[1] || baseName(file) || 'Document');

  const dp = await import('docx-preview');
  const opts = {
    className: 'docx', inWrapper: false, breakPages: true, ignoreLastRenderedPageBreak: true, experimental: true,
    renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true, ignoreFonts: true,
    useBase64URL: false, renderChanges: false, renderComments: false, ignoreWidth: false, ignoreHeight: false,
  };
  o.onProgress?.('Laying out pages…');
  const parsed = await dp.parseAsync(new Blob([zipSync(zip) as BlobPart]), opts);
  const f = await openFrame('', 2400);
  // docx-preview positions tab stops 500 ms after rendering; hold that callback until our fonts are in.
  const tabJobs: (() => void)[] = [];
  const realTimeout = window.setTimeout;
  window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    if (ms === 500 && typeof fn === 'function' && /TabStop|currentTabs/.test(String(fn))) { tabJobs.push(() => fn(...args)); return 0; }
    return realTimeout(fn, ms, ...args);
  }) as typeof window.setTimeout;
  let nodes: Node[];
  try { nodes = await dp.renderDocument(parsed, opts); } finally { window.setTimeout = realTimeout; }
  try {
    for (const n of nodes) (n.nodeName === 'STYLE' ? f.doc.head : f.doc.body).appendChild(n);
    const sections = Array.from(f.doc.body.querySelectorAll<HTMLElement>(':scope > section.docx'));
    const bgs = sections.map((s) => { const c = parseColor(f.win.getComputedStyle(s).backgroundColor); s.style.background = 'transparent'; s.style.overflow = 'visible'; s.style.boxShadow = 'none'; return c.a > 0.5 && c.c.some((v) => v < 0.99) ? c.c : undefined; });
    await prepare(f);
    for (const j of tabJobs) try { j(); } catch { /* tab stops are cosmetic */ }
    await settle(f);

    const flows: FlowSpec[] = sections.map((sec, i) => {
      const r = sec.getBoundingClientRect(), cs = f.win.getComputedStyle(sec);
      const pageW = r.width, pageH = parseFloat(cs.minHeight) || 1056;
      const padB = parseFloat(cs.paddingBottom) || 0, padT = parseFloat(cs.paddingTop) || 0;
      const header = sec.querySelector<HTMLElement>(':scope > header'), footer = sec.querySelector<HTMLElement>(':scope > footer');
      const art = sec.querySelector(':scope > article');
      const bodyTop = art ? art.getBoundingClientRect().top : r.top + padT;
      const stamps: FlowSpec['stamps'] = [];
      if (header) stamps.push({ root: header, srcTop: header.getBoundingClientRect().top, dstTop: header.getBoundingClientRect().top - r.top });
      if (footer && footer.firstElementChild) {
        // Word grows the footer upwards from the footer distance; place its content's bottom there.
        const kids = Array.from(footer.children).map((c) => c.getBoundingClientRect());
        const t = Math.min(...kids.map((k) => k.top)), b = Math.max(...kids.map((k) => k.bottom));
        const dist = padB + (parseFloat(f.win.getComputedStyle(footer).marginBottom) || 0);
        stamps.push({ root: footer, srcTop: t, dstTop: pageH - Math.max(dist, 0) - (b - t) });
      }
      return {
        root: sec, skip: [header, footer].filter((x): x is HTMLElement => !!x), pageW, pageH, originX: r.left,
        bodyTop, dstTop: Math.max(padT, bodyTop - r.top), dstBottom: pageH - padB, scale: PX, paginate: true, stamps, bg: bgs[i],
      };
    });
    return await flowsToPdf(f, flows, { title, onProgress: o.onProgress });
  } finally { f.destroy(); }
}
