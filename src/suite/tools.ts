// The Tools page catalogue: every tool is a small declarative record (options as data, so they can be shown
// as a form, saved in a workflow and replayed) plus a `run` that turns input files into output files.
// Heavy libraries are imported only when a tool actually runs.
import type { Engine } from '../engine';

export type Group = 'organize' | 'optimize' | 'to-pdf' | 'from-pdf' | 'edit' | 'security';
/** [id, themed name, plain name, icon, one-line blurb] — the themed name is the heading, the plain one sits under it. */
export const GROUPS: [Group, string, string, string, string][] = [
  ['organize', 'Herd the pages', 'Organise', 'paw', 'Merge, split, reorder and rotate — or scan new pages in.'],
  ['optimize', 'Lighten the sled', 'Optimise', 'wind', 'Smaller files, mended files, searchable scans.'],
  ['to-pdf', 'Into the den', 'Convert to PDF', 'tent', 'Word, PowerPoint, Excel, web pages, text and photos become PDFs.'],
  ['from-pdf', 'Out on the ice', 'Convert from PDF', 'fish', 'Get Word, Excel, PowerPoint, Markdown, images or an archive copy back out.'],
  ['edit', 'Paw prints', 'Edit', 'feather', 'Numbers, watermarks, cropping, forms and more.'],
  ['security', 'Snow fort', 'Security', 'snowflake', 'Lock, unlock, sign, redact, compare and clean.'],
];

type Show = (v: Vals) => boolean;
export type Opt =
  | { k: string; label: string; type: 'select'; choices: [string, string][]; def: string; show?: Show; hint?: string }
  | { k: string; label: string; type: 'number'; def: number; min?: number; max?: number; step?: number; show?: Show; hint?: string }
  | { k: string; label: string; type: 'text' | 'password' | 'pages'; def: string; placeholder?: string; show?: Show; hint?: string; required?: boolean }
  | { k: string; label: string; type: 'check'; def: boolean; show?: Show; hint?: string }
  | { k: string; label: string; type: 'color'; def: string; show?: Show; hint?: string }
  | { k: string; label: string; type: 'range'; def: number; min: number; max: number; step: number; show?: Show; hint?: string; pct?: boolean }
  | { k: string; label: string; type: 'image'; show?: Show; hint?: string; required?: boolean };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Vals = Record<string, any>;
export interface StoredImage { name: string; type: string; data: string }   // base64, so workflows can keep it

export interface InFile { name: string; bytes: ArrayBuffer; type: string }
export interface OutFile { name: string; bytes: ArrayBuffer | Uint8Array; type: string; note?: string }

export interface SuiteHost {
  engine: Engine;
  /** Add a file to the library and open it in the reader, optionally with a tool selected. */
  openInReader(file: File, tool?: 'signature' | 'redact' | 'edit' | 'ink' | null): Promise<void>;
  organise(files: File[]): Promise<void>;
  compare(a: File, b: File): Promise<void>;
  askPassword(name: string, wrong: boolean): Promise<string | null>;
  scan?(): void;
  designForm?(file: File): void;
}

export interface Ctx { engine: Engine; host: SuiteHost; progress(msg: string): void; cancelled(): boolean }

export interface ToolDef {
  id: string; title: string; desc: string; group: Group; icon: string;
  accept: string;                         // <input accept>
  kind?: 'pdf' | 'image' | 'office';       // what the file list should hold
  min?: number; max?: number;             // file count limits (default 1..∞)
  mode: 'each' | 'all' | 'launch';
  opts?: Opt[];
  pipe?: boolean;                         // PDF in → one PDF out: usable as a workflow step
  keepEncrypted?: boolean;                // don't unlock first (Unlock, Repair handle it themselves)
  needs?: 'scan' | 'forms';
  noFiles?: boolean;                      // launch tools that start without a file
  action?: string;                        // run button label
  keywords?: string;
  run?(f: InFile, v: Vals, c: Ctx): Promise<OutFile[]>;
  runAll?(fs: InFile[], v: Vals, c: Ctx): Promise<OutFile[]>;
  launch?(files: File[], v: Vals, c: Ctx): Promise<void> | void;
}

// ---------- helpers ----------

const ops = () => import('./ops');
const pt = () => import('../pdftools');
const conv = () => import('./convert');
const MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const prog = (c: Ctx) => (d: number, t: number) => c.progress(`Working… ${Math.round((d / Math.max(1, t)) * 100)}%`);
export const PDF = 'application/pdf,.pdf';
export const base = (n: string) => n.replace(/\.[^./\\]+$/, '');
const pdfOut = (f: InFile, suffix: string, bytes: ArrayBuffer | Uint8Array, note?: string): OutFile => ({ name: `${base(f.name)} (${suffix}).pdf`, bytes, type: 'application/pdf', note });
const ab = (b: ArrayBuffer | Uint8Array): ArrayBuffer => (b instanceof Uint8Array ? (b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) : b);
const pages = (k = 'pages', label = 'Pages'): Opt => ({ k, label, type: 'pages', def: '', placeholder: 'All pages', hint: 'e.g. 1-3, 5, 8-  (leave empty for all)' });
const hex = (s: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as [number, number, number];
export function storedBytes(img: StoredImage): ArrayBuffer {
  const bin = atob(img.data), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** 1-based range text → sorted unique 0-based indices, or null for "all". Throws on bad input. */
export async function resolvePages(text: string, count: number): Promise<number[] | null> {
  if (!text?.trim()) return null;
  const { parseRanges } = await import('../pdfops');
  const r = parseRanges(text, count);
  if (typeof r === 'string') throw new Error(r);
  return [...new Set(r.flat())].sort((a, b) => a - b);
}
async function rangeGroups(text: string, count: number): Promise<number[][]> {
  const { parseRanges } = await import('../pdfops');
  const r = parseRanges(text, count);
  if (typeof r === 'string') throw new Error(r);
  return r;
}

async function withDoc<T>(c: Ctx, bytes: ArrayBuffer, fn: (doc: import('@embedpdf/models').PdfDocumentObject) => Promise<T>): Promise<T> {
  const doc = await c.engine.openDocumentBuffer({ id: `tool-${crypto.randomUUID()}`, content: bytes.slice(0) }).toPromise();
  try { return await fn(doc); } finally { c.engine.closeDocument(doc).toPromise().catch(() => {}); }
}
const fileOf = (f: InFile) => new File([f.bytes], f.name, { type: f.type || 'application/pdf' });


// ---------- Office / HTML / text → PDF ----------

const PAGE_SIZE: Opt = { k: 'size', label: 'Page size', type: 'select', def: 'A4', choices: [['A4', 'A4'], ['Letter', 'US Letter'], ['Legal', 'US Legal'], ['A3', 'A3'], ['A5', 'A5']] };
const LANDSCAPE: Opt = { k: 'landscape', label: 'Landscape', type: 'check', def: false };

function officeTool(id: string, title: string, desc: string, ic: string, accept: string, keywords: string, opts: Opt[]): ToolDef[] {
  return [{
    id, title, desc, group: 'to-pdf', icon: ic, accept, kind: 'office', mode: 'each', action: 'Convert to PDF', keywords, opts,
    async run(f, v, c) {
      const { convertToPdf } = await import('./office');
      const out = await convertToPdf(new File([f.bytes], f.name, { type: f.type }), {
        onProgress: c.progress, title: base(f.name),
        ...(v.size ? { pageSize: v.size } : {}), ...(v.landscape ? { landscape: true } : {}),
        ...(v.fit ? { fitToWidth: true } : {}), ...(v.grid && v.grid !== 'auto' ? { gridlines: v.grid === 'on' } : {}),
        ...(v.hidden ? { includeHiddenSlides: true } : {}),
      });
      return [{ name: `${base(f.name)}.pdf`, bytes: out, type: 'application/pdf' }];
    },
  }];
}

// ---------- catalogue ----------

export const TOOLS: ToolDef[] = [
  // ===== Organise =====
  {
    id: 'merge', title: 'Merge PDF', desc: 'Combine several PDFs into one, in the order you choose.', group: 'organize', icon: 'merge',
    accept: PDF, kind: 'pdf', min: 2, mode: 'all', action: 'Merge', keywords: 'combine join',
    async runAll(fs, _v, c) {
      const { mergePdfs } = await ops();
      const out = await mergePdfs(fs.map((f) => f.bytes), (d, t) => c.progress(`Adding file ${d} of ${t}…`));
      return [{ name: `${base(fs[0].name)} (merged).pdf`, bytes: out, type: 'application/pdf', note: `${fs.length} files combined` }];
    },
  },
  {
    id: 'split', title: 'Split PDF', desc: 'Separate pages into independent PDFs: every page, every N pages, or by ranges.', group: 'organize', icon: 'split',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Split',
    opts: [
      { k: 'mode', label: 'Split', type: 'select', def: 'ranges', choices: [['ranges', 'By page ranges'], ['every', 'Every N pages'], ['each', 'Every page into its own file']] },
      { k: 'ranges', label: 'Ranges', type: 'text', def: '1-3, 4-', placeholder: '1-3, 4-10, 11-', show: (v) => v.mode === 'ranges', hint: 'Each range becomes one file.' },
      { k: 'n', label: 'Pages per file', type: 'number', def: 2, min: 1, show: (v) => v.mode === 'every' },
    ],
    async run(f, v, c) {
      const o = await ops();
      const count = await o.pageCount(f.bytes);
      const groups = v.mode === 'ranges' ? await rangeGroups(v.ranges, count) : o.splitGroups(count, v.mode === 'every' ? { kind: 'every', n: Math.max(1, +v.n) } : { kind: 'each' });
      const out: OutFile[] = [];
      const label = (g: number[]) => (g.length === 1 ? `page ${g[0] + 1}` : `pages ${g[0] + 1}-${g[g.length - 1] + 1}`);
      for (const [i, g] of groups.entries()) {
        c.progress(`Part ${i + 1} of ${groups.length}…`);
        out.push(pdfOut(f, label(g), await o.selectPages(f.bytes, g)));
      }
      return out;
    },
  },
  {
    id: 'remove', title: 'Remove pages', desc: 'Delete the pages you don’t need.', group: 'organize', icon: 'pageMinus',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Remove pages', keywords: 'delete',
    opts: [{ k: 'pages', label: 'Pages to remove', type: 'text', def: '', placeholder: 'e.g. 2, 5-7', required: true }],
    async run(f, v) {
      const o = await ops();
      const count = await o.pageCount(f.bytes);
      const drop = new Set(await resolvePages(v.pages, count) ?? []);
      const keep = Array.from({ length: count }, (_, i) => i).filter((i) => !drop.has(i));
      if (!keep.length) throw new Error('That would remove every page.');
      return [pdfOut(f, `${drop.size} removed`, await o.selectPages(f.bytes, keep))];
    },
  },
  {
    id: 'extract', title: 'Extract pages', desc: 'Make a new PDF from selected pages.', group: 'organize', icon: 'extract',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Extract',
    opts: [
      { k: 'pages', label: 'Pages to keep', type: 'text', def: '1', placeholder: 'e.g. 1-3, 8', required: true },
      { k: 'separate', label: 'One file per range', type: 'check', def: false },
    ],
    async run(f, v) {
      const o = await ops();
      const count = await o.pageCount(f.bytes);
      if (v.separate) {
        const groups = await rangeGroups(v.pages, count);
        return Promise.all(groups.map(async (g) => pdfOut(f, g.length === 1 ? `page ${g[0] + 1}` : `pages ${g[0] + 1}-${g[g.length - 1] + 1}`, await o.selectPages(f.bytes, g))));
      }
      const keep = (await rangeGroups(v.pages, count)).flat();
      return [pdfOut(f, 'extract', await o.selectPages(f.bytes, keep))];
    },
  },
  {
    id: 'organize', title: 'Organise PDF', desc: 'Reorder, rotate, duplicate, delete and insert pages visually.', group: 'organize', icon: 'organise',
    accept: PDF, kind: 'pdf', mode: 'launch', action: 'Open organiser', keywords: 'sort reorder arrange',
    launch: (files, _v, c) => c.host.organise(files),
  },
  {
    id: 'rotate', title: 'Rotate PDF', desc: 'Turn pages the right way up — whole files or chosen pages.', group: 'organize', icon: 'rotR',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Rotate',
    opts: [{ k: 'angle', label: 'Rotate by', type: 'select', def: '90', choices: [['90', '90° clockwise'], ['180', '180°'], ['270', '90° anticlockwise']] }, pages()],
    async run(f, v) {
      const o = await ops();
      const pg = await resolvePages(v.pages, await o.pageCount(f.bytes));
      return [pdfOut(f, 'rotated', await o.rotatePdf(f.bytes, +v.angle as 90, pg))];
    },
  },
  {
    id: 'scan', title: 'Scan to PDF', desc: 'Use your camera or photos: finds the page edges, straightens and cleans up.', group: 'organize', icon: 'camera',
    accept: 'image/*', mode: 'launch', noFiles: true, needs: 'scan', action: 'Open scanner', keywords: 'camera photo phone',
  },

  // ===== Optimise =====
  {
    id: 'compress', title: 'Compress PDF', desc: 'Make files smaller by re-encoding large images.', group: 'optimize', icon: 'zip',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Compress', keywords: 'reduce size shrink',
    opts: [{ k: 'level', label: 'Compression', type: 'select', def: 'balanced', choices: [['light', 'Light — best quality'], ['balanced', 'Balanced (recommended)'], ['strong', 'Strong — smallest file']] }],
    async run(f, v, c) {
      const [dim, q] = ({ light: [2600, 0.85], balanced: [1800, 0.72], strong: [1200, 0.55] } as Record<string, [number, number]>)[v.level] ?? [1800, 0.72];
      const r = await (await pt()).compressPdf(f.bytes.slice(0), dim, q, (d, t) => c.progress(`Image ${d} of ${t}…`));
      if (r.after >= r.before) return [pdfOut(f, 'compressed', f.bytes, 'Already well optimised — no smaller version found')];
      return [pdfOut(f, 'compressed', r.bytes, `${Math.round((1 - r.after / r.before) * 100)}% smaller (${r.recompressed} of ${r.images} images re-encoded)`)];
    },
  },
  {
    id: 'repair', title: 'Repair PDF', desc: 'Fix damaged files that won’t open, and recover what can be read.', group: 'optimize', icon: 'tools',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, keepEncrypted: true, action: 'Repair', keywords: 'fix broken corrupt',
    async run(f, _v, c) {
      const r = await (await ops()).repairPdf(c.engine, f.bytes);
      return [pdfOut(f, 'repaired', r.bytes, `${r.method} · ${r.pages} page${r.pages === 1 ? '' : 's'}`)];
    },
  },
  {
    id: 'ocr', title: 'OCR PDF', desc: 'Make scanned PDFs searchable and selectable.', group: 'optimize', icon: 'ocr',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Recognise text', keywords: 'scan text recognition searchable',
    opts: [
      { k: 'lang', label: 'Language', type: 'select', def: 'eng', choices: [['eng', 'English'], ['deu', 'German'], ['fra', 'French'], ['spa', 'Spanish'], ['ita', 'Italian'], ['por', 'Portuguese'], ['nld', 'Dutch'], ['rus', 'Russian'], ['hin', 'Hindi'], ['ara', 'Arabic'], ['chi_sim', 'Chinese (simplified)'], ['jpn', 'Japanese'], ['kor', 'Korean']] },
      { k: 'which', label: 'Pages', type: 'select', def: 'empty', choices: [['empty', 'Only pages without text'], ['all', 'All pages']] },
    ],
    async run(f, v, c) {
      const { recognise, pagesWithoutText } = await import('../ocr');
      const res = await withDoc(c, f.bytes, async (doc) => {
        const pg = v.which === 'empty' ? await pagesWithoutText(c.engine, doc) : doc.pages.map((p) => p.index);
        if (!pg.length) return null;
        return recognise(c.engine, doc, pg, v.lang, (m, fr) => c.progress(`${m} ${Math.round(fr * 100)}%`), c.cancelled);
      });
      if (!res) return [pdfOut(f, 'OCR', f.bytes, 'Every page already has text')];
      c.progress('Writing text layer…');
      const words = res.reduce((n, p) => n + p.words.length, 0);
      return [pdfOut(f, 'OCR', await (await pt()).addTextLayer(f.bytes.slice(0), res), `${words} words recognised on ${res.length} page${res.length === 1 ? '' : 's'}`)];
    },
  },

  // ===== Convert to PDF =====
  {
    id: 'images', title: 'JPG to PDF', desc: 'Turn photos and images (JPG, PNG, WebP…) into a PDF.', group: 'to-pdf', icon: 'images',
    accept: 'image/*', kind: 'image', mode: 'all', action: 'Create PDF', keywords: 'image png photo picture',
    opts: [
      { k: 'size', label: 'Page size', type: 'select', def: 'a4', choices: [['a4', 'A4'], ['letter', 'US Letter'], ['image', 'Same as each image']] },
      { k: 'margin', label: 'Margin (pt)', type: 'number', def: 18, min: 0 },
      { k: 'separate', label: 'One PDF per image', type: 'check', def: false },
    ],
    async runAll(fs, v) {
      const { imagesToPdf } = await pt();
      const files = fs.map((f) => new File([f.bytes], f.name, { type: f.type }));
      if (v.separate) return Promise.all(files.map(async (f) => ({ name: `${base(f.name)}.pdf`, bytes: await imagesToPdf([f], v.size, +v.margin), type: 'application/pdf' })));
      return [{ name: `${base(fs[0].name)}${fs.length > 1 ? ` + ${fs.length - 1}` : ''}.pdf`, bytes: await imagesToPdf(files, v.size, +v.margin), type: 'application/pdf' }];
    },
  },

  ...officeTool('word-to-pdf', 'Word to PDF', 'Convert DOCX documents to PDF with real, selectable text.', 'word', '.docx,.docm,.dotx', 'doc docx office', []),
  ...officeTool('ppt-to-pdf', 'PowerPoint to PDF', 'Convert PPTX slides to PDF — one page per slide.', 'present', '.pptx,.pptm,.ppsx,.potx', 'pptx slides presentation',
    [{ k: 'hidden', label: 'Include hidden slides', type: 'check', def: false }]),
  ...officeTool('excel-to-pdf', 'Excel to PDF', 'Convert XLSX spreadsheets to PDF, split across pages or fitted to width.', 'xlsx', '.xlsx,.xlsm,.xltx', 'xlsx spreadsheet sheet',
    [PAGE_SIZE, LANDSCAPE, { k: 'fit', label: 'Fit each sheet to the page width', type: 'check', def: false }, { k: 'grid', label: 'Gridlines', type: 'select', def: 'auto', choices: [['auto', 'As the sheet is set up'], ['on', 'Always'], ['off', 'Never']] }]),
  ...officeTool('html-to-pdf', 'HTML to PDF', 'Convert saved web pages (.html files) to PDF.', 'html', '.html,.htm,.xhtml', 'web page website', [PAGE_SIZE, LANDSCAPE]),
  ...officeTool('text-to-pdf', 'Text & Markdown to PDF', 'Turn .txt, .md or .csv files into a neatly typeset PDF.', 'md', '.txt,.md,.markdown,.csv,.log', 'txt markdown md notes', [PAGE_SIZE, LANDSCAPE]),

  // ===== Convert from PDF =====
  {
    id: 'to-word', title: 'PDF to Word', desc: 'Editable .docx with headings, lists, tables and pictures.', group: 'from-pdf', icon: 'word',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Convert to Word', keywords: 'docx doc office',
    opts: [pages(), { k: 'images', label: 'Include pictures', type: 'check', def: true }],
    async run(f, v, c) {
      const { pdfToDocx } = await conv();
      return withDoc(c, f.bytes, async (doc) => {
        const out = await pdfToDocx(c.engine, doc, { pages: await resolvePages(v.pages, doc.pageCount) ?? undefined, images: v.images, title: base(f.name), bytes: f.bytes, onProgress: prog(c) });
        return [{ name: `${base(f.name)}.docx`, bytes: out, type: MIME.docx }];
      });
    },
  },
  {
    id: 'to-excel', title: 'PDF to Excel', desc: 'Pull tables into a spreadsheet, with numbers as real numbers.', group: 'from-pdf', icon: 'xlsx',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Convert to Excel', keywords: 'xlsx spreadsheet table csv',
    opts: [pages(), { k: 'everyPage', label: 'One sheet per page (not just tables)', type: 'check', def: false }],
    async run(f, v, c) {
      const { pdfToXlsx } = await conv();
      return withDoc(c, f.bytes, async (doc) => {
        const out = await pdfToXlsx(c.engine, doc, { pages: await resolvePages(v.pages, doc.pageCount) ?? undefined, everyPage: v.everyPage, title: base(f.name), bytes: f.bytes, onProgress: prog(c) });
        return [{ name: `${base(f.name)}.xlsx`, bytes: out, type: MIME.xlsx }];
      });
    },
  },
  {
    id: 'to-ppt', title: 'PDF to PowerPoint', desc: 'Turn pages into slides — as pictures, or as editable text boxes.', group: 'from-pdf', icon: 'present',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Convert to PowerPoint', keywords: 'pptx slides presentation',
    opts: [{ k: 'mode', label: 'Slides', type: 'select', def: 'image', choices: [['image', 'Pictures of the pages (looks identical)'], ['editable', 'Editable text boxes and tables']] }, pages()],
    async run(f, v, c) {
      const { pdfToPptx } = await conv();
      return withDoc(c, f.bytes, async (doc) => {
        const out = await pdfToPptx(c.engine, doc, { mode: v.mode, pages: await resolvePages(v.pages, doc.pageCount) ?? undefined, title: base(f.name), bytes: f.bytes, onProgress: prog(c) });
        return [{ name: `${base(f.name)}.pptx`, bytes: out, type: MIME.pptx }];
      });
    },
  },
  {
    id: 'to-md', title: 'PDF to Markdown', desc: 'Headings, lists, tables and links as clean Markdown.', group: 'from-pdf', icon: 'md',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Convert to Markdown', keywords: 'md text notes obsidian',
    opts: [pages(), { k: 'breaks', label: 'Mark page breaks (---)', type: 'check', def: false }, { k: 'images', label: 'Embed pictures', type: 'check', def: false }],
    async run(f, v, c) {
      const { pdfToMarkdown } = await conv();
      return withDoc(c, f.bytes, async (doc) => {
        const md = await pdfToMarkdown(c.engine, doc, { pages: await resolvePages(v.pages, doc.pageCount) ?? undefined, pageBreaks: v.breaks, images: v.images ? 'embed' : 'omit', bytes: f.bytes, onProgress: prog(c) });
        return [{ name: `${base(f.name)}.md`, bytes: new TextEncoder().encode(md), type: 'text/markdown' }];
      });
    },
  },
  {
    id: 'to-jpg', title: 'PDF to JPG', desc: 'Save each page as a JPG or PNG image.', group: 'from-pdf', icon: 'fileImage',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Convert', keywords: 'image png picture',
    opts: [
      { k: 'fmt', label: 'Format', type: 'select', def: 'jpeg', choices: [['jpeg', 'JPG'], ['png', 'PNG'], ['webp', 'WebP']] },
      { k: 'dpi', label: 'Resolution', type: 'select', def: '150', choices: [['72', '72 dpi (screen)'], ['150', '150 dpi'], ['300', '300 dpi (print)']] },
      pages(),
    ],
    async run(f, v, c) {
      return withDoc(c, f.bytes, async (doc) => {
        const list = (await resolvePages(v.pages, doc.pageCount)) ?? doc.pages.map((p) => p.index);
        const ext = v.fmt === 'jpeg' ? 'jpg' : v.fmt;
        const out: OutFile[] = [];
        for (const [k, i] of list.entries()) {
          c.progress(`Page ${k + 1} of ${list.length}…`);
          const blob = await c.engine.renderPage(doc, doc.pages[i], { scaleFactor: +v.dpi / 72, dpr: 1, imageType: `image/${v.fmt}` as 'image/png', imageQuality: 0.9, withAnnotations: true }).toPromise();
          out.push({ name: `${base(f.name)} - page ${String(i + 1).padStart(String(doc.pageCount).length, '0')}.${ext}`, bytes: await blob.arrayBuffer(), type: blob.type || `image/${v.fmt}` });
        }
        return out;
      });
    },
  },
  {
    id: 'extract-images', title: 'Extract images', desc: 'Save the pictures inside a PDF at their original quality.', group: 'from-pdf', icon: 'image',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Extract images', keywords: 'pictures photos',
    opts: [{ k: 'min', label: 'Skip images smaller than (px)', type: 'number', def: 32, min: 1 }],
    async run(f, v, c) {
      const imgs = await (await ops()).extractImages(f.bytes, Math.max(1, +v.min), (d, t) => c.progress(`Object ${d} of ${t}…`));
      if (!imgs.length) throw new Error('No images found in this PDF.');
      return imgs.map((i) => ({ name: `${base(f.name)} - ${i.name}`, bytes: i.bytes, type: i.type, note: `${i.width}×${i.height}` }));
    },
  },
  {
    id: 'to-text', title: 'PDF to text', desc: 'Get the plain text of every page.', group: 'from-pdf', icon: 'md',
    accept: PDF, kind: 'pdf', mode: 'each', action: 'Convert', keywords: 'txt extract',
    opts: [pages()],
    async run(f, v, c) {
      return withDoc(c, f.bytes, async (doc) => {
        const list = (await resolvePages(v.pages, doc.pageCount)) ?? doc.pages.map((p) => p.index);
        const parts: string[] = [];
        for (const i of list) { c.progress(`Page ${i + 1}…`); parts.push(await c.engine.extractText(doc, [i]).toPromise()); }
        return [{ name: `${base(f.name)}.txt`, bytes: new TextEncoder().encode(parts.join('\n\f\n')), type: 'text/plain' }];
      });
    },
  },
  {
    id: 'pdfa', title: 'PDF to PDF/A', desc: 'Convert to PDF/A-2b, the ISO standard for long-term archiving.', group: 'from-pdf', icon: 'pdfa',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Convert', keywords: 'archive iso archival',
    opts: [
      { k: 'raster', label: 'Fonts that aren’t embedded', type: 'select', def: 'if-needed', choices: [['if-needed', 'Convert those pages to images (always valid)'], ['never', 'Keep as text (may not validate)'], ['always', 'Convert all pages to images']] },
      { k: 'dpi', label: 'Image resolution', type: 'select', def: '200', choices: [['150', '150 dpi'], ['200', '200 dpi'], ['300', '300 dpi']], show: (v) => v.raster !== 'never' },
    ],
    async run(f, v, c) {
      const r = await (await ops()).toPdfA(c.engine, f.bytes, { rasterize: v.raster, dpi: +v.dpi }, c.progress);
      return [pdfOut(f, 'PDF-A', r.bytes, r.warnings.join(' ') || 'PDF/A-2b')];
    },
  },

  // ===== Edit =====
  {
    id: 'numbers', title: 'Add page numbers', desc: 'Number pages and add headers or footers.', group: 'edit', icon: 'numbers',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Add numbers', keywords: 'header footer bates',
    opts: [
      { k: 'format', label: 'Format', type: 'text', def: 'Page {n} of {total}', hint: '{n} number · {total} count · {date} · {title}' },
      { k: 'where', label: 'Where', type: 'select', def: 'footer', choices: [['footer', 'Bottom'], ['header', 'Top']] },
      { k: 'pos', label: 'Position', type: 'select', def: 'center', choices: [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']] },
      { k: 'start', label: 'First number', type: 'number', def: 1, min: 0 },
      { k: 'size', label: 'Font size', type: 'number', def: 10, min: 4, step: 0.5 },
      { k: 'header', label: 'Header text (optional)', type: 'text', def: '', placeholder: 'e.g. {title}' },
      { k: 'footer', label: 'Footer text (optional)', type: 'text', def: '', placeholder: 'e.g. Confidential — {date}' },
      pages(),
    ],
    async run(f, v) {
      const p = await pt();
      const pg = await resolvePages(v.pages, await (await ops()).pageCount(f.bytes));
      const other = v.where === 'footer' ? 'header' : 'footer';
      const out = await p.stampPages(f.bytes.slice(0), {
        pages: pg, fontSize: +v.size, margin: 24, color: [0.2, 0.2, 0.2],
        numbers: v.format ? { format: v.format, pos: v.pos, where: v.where, start: +v.start } : undefined,
        header: v.header ? { text: v.header, pos: other === 'header' ? 'center' : 'left' } : undefined,
        footer: v.footer ? { text: v.footer, pos: other === 'footer' ? 'center' : 'left' } : undefined,
      }, base(f.name));
      return [pdfOut(f, 'numbered', out)];
    },
  },
  {
    id: 'watermark', title: 'Add watermark', desc: 'Stamp text or an image (a logo) over or under the pages.', group: 'edit', icon: 'droplet',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Add watermark', keywords: 'logo stamp draft confidential',
    opts: [
      { k: 'type', label: 'Watermark', type: 'select', def: 'text', choices: [['text', 'Text'], ['image', 'Image']] },
      { k: 'text', label: 'Text', type: 'text', def: 'CONFIDENTIAL', show: (v) => v.type === 'text' },
      { k: 'size', label: 'Text size', type: 'number', def: 72, min: 8, show: (v) => v.type === 'text' },
      { k: 'color', label: 'Colour', type: 'color', def: '#c92a2a', show: (v) => v.type === 'text' },
      { k: 'image', label: 'Image', type: 'image', show: (v) => v.type === 'image', required: true },
      { k: 'position', label: 'Position', type: 'select', def: 'center', show: (v) => v.type === 'image', choices: [['center', 'Centre'], ['tile', 'Tiled (repeat)'], ['top-left', 'Top left'], ['top-right', 'Top right'], ['bottom-left', 'Bottom left'], ['bottom-right', 'Bottom right']] },
      { k: 'scale', label: 'Width', type: 'range', def: 0.4, min: 0.05, max: 1, step: 0.05, pct: true, show: (v) => v.type === 'image' },
      { k: 'rotate', label: 'Rotation (°)', type: 'number', def: 0, min: -180, max: 180, step: 5, show: (v) => v.type === 'image' },
      { k: 'behind', label: 'Put it behind the page content', type: 'check', def: false, show: (v) => v.type === 'image' },
      { k: 'opacity', label: 'Opacity', type: 'range', def: 0.2, min: 0.05, max: 1, step: 0.05, pct: true },
      pages(),
    ],
    async run(f, v) {
      const pg = await resolvePages(v.pages, await (await ops()).pageCount(f.bytes));
      if (v.type === 'image') {
        const img = v.image as StoredImage | null;
        if (!img) throw new Error('Choose an image first.');
        const out = await (await ops()).watermarkImage(f.bytes, { image: { bytes: storedBytes(img), type: img.type }, opacity: +v.opacity, scale: +v.scale, position: v.position, rotate: +v.rotate, pages: pg, behind: !!v.behind });
        return [pdfOut(f, 'watermarked', out)];
      }
      const out = await (await pt()).stampPages(f.bytes.slice(0), { pages: pg, fontSize: 10, margin: 24, color: [0, 0, 0], watermark: { text: v.text, opacity: +v.opacity, size: +v.size, color: hex(v.color) } }, base(f.name));
      return [pdfOut(f, 'watermarked', out)];
    },
  },
  {
    id: 'crop', title: 'Crop PDF', desc: 'Trim the margins of every page or a range.', group: 'edit', icon: 'crop',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Crop', keywords: 'trim margins',
    opts: [
      { k: 't', label: 'Top (mm)', type: 'number', def: 10, min: 0, step: 0.5 }, { k: 'r', label: 'Right (mm)', type: 'number', def: 10, min: 0, step: 0.5 },
      { k: 'b', label: 'Bottom (mm)', type: 'number', def: 10, min: 0, step: 0.5 }, { k: 'l', label: 'Left (mm)', type: 'number', def: 10, min: 0, step: 0.5 },
      pages(),
    ],
    async run(f, v) {
      const k = 72 / 25.4;
      const pg = await resolvePages(v.pages, await (await ops()).pageCount(f.bytes));
      return [pdfOut(f, 'cropped', await (await pt()).cropPages(f.bytes.slice(0), { top: v.t * k, right: v.r * k, bottom: v.b * k, left: v.l * k }, pg))];
    },
  },
  {
    id: 'edit', title: 'Edit PDF', desc: 'Add text, images, shapes and drawings, or change existing text.', group: 'edit', icon: 'filePen',
    accept: PDF, kind: 'pdf', max: 1, mode: 'launch', action: 'Open in editor', keywords: 'annotate text draw',
    launch: (files, _v, c) => c.host.openInReader(files[0], 'edit'),
  },
  {
    id: 'forms', title: 'Create a fillable form', desc: 'Add text fields, checkboxes, dropdowns and signature boxes — or detect them automatically.', group: 'edit', icon: 'edit',
    accept: PDF, kind: 'pdf', max: 1, mode: 'launch', needs: 'forms', action: 'Open form designer', keywords: 'acroform fields fillable',
    launch: (files, _v, c) => c.host.designForm?.(files[0]),
  },
  {
    id: 'flatten', title: 'Flatten PDF', desc: 'Burn comments, drawings and form entries into the page so they can’t be changed.', group: 'edit', icon: 'layers',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Flatten', keywords: 'forms annotations',
    async run(f, _v, c) { return [pdfOut(f, 'flattened', await (await ops()).flattenPdf(c.engine, f.bytes))]; },
  },
  {
    id: 'metadata', title: 'Edit properties', desc: 'Change the title, author, subject and keywords.', group: 'edit', icon: 'info',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Save properties', keywords: 'metadata title author',
    opts: [
      { k: 'title', label: 'Title', type: 'text', def: '', placeholder: 'Leave empty to keep' }, { k: 'author', label: 'Author', type: 'text', def: '', placeholder: 'Leave empty to keep' },
      { k: 'subject', label: 'Subject', type: 'text', def: '', placeholder: 'Leave empty to keep' }, { k: 'keywords', label: 'Keywords', type: 'text', def: '', placeholder: 'Leave empty to keep' },
    ],
    async run(f, v, c) {
      return withDoc(c, f.bytes, async (doc) => {
        const m: Record<string, string> = {};
        for (const k of ['title', 'author', 'subject', 'keywords']) if (v[k]) m[k] = v[k];
        await c.engine.setMetadata(doc, m).toPromise();
        return [pdfOut(f, 'properties', await c.engine.saveAsCopy(doc).toPromise())];
      });
    },
  },

  // ===== Security =====
  {
    id: 'unlock', title: 'Unlock PDF', desc: 'Remove the password and printing/copying restrictions (you need the password).', group: 'security', icon: 'unlock',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, keepEncrypted: true, action: 'Unlock', keywords: 'password decrypt remove',
    opts: [{ k: 'password', label: 'Password (if it has one)', type: 'password', def: '', hint: 'Leave empty if it opens without a password but has restrictions.' }],
    async run(f, v, c) {
      const o = await ops();
      let pw: string | null = v.password ?? '';
      for (let attempt = 0; ; attempt++) {
        try { return [pdfOut(f, 'unlocked', await o.unlockPdf(c.engine, f.bytes, pw ?? ''))]; }
        catch (e) {
          if (attempt > 4) throw e;
          pw = await c.host.askPassword(f.name, attempt > 0 || !!v.password);
          if (pw === null) throw new Error('cancelled');
        }
      }
    },
  },
  {
    id: 'protect', title: 'Protect PDF', desc: 'Encrypt with a password and limit printing, copying or editing.', group: 'security', icon: 'lock',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Protect', keywords: 'password encrypt',
    opts: [
      { k: 'user', label: 'Password to open', type: 'password', def: '', required: true },
      { k: 'owner', label: 'Owner password (optional)', type: 'password', def: '', hint: 'Needed to change the permissions later.' },
      { k: 'print', label: 'Allow printing', type: 'check', def: true }, { k: 'copy', label: 'Allow copying text', type: 'check', def: true },
      { k: 'modify', label: 'Allow editing', type: 'check', def: true }, { k: 'annot', label: 'Allow comments and form filling', type: 'check', def: true },
    ],
    async run(f, v, c) {
      const { PdfPermissionFlag: P } = await import('@embedpdf/models');
      return withDoc(c, f.bytes, async (doc) => {
        const flags = (v.print ? P.Print | P.PrintHighQuality : 0) | (v.copy ? P.CopyContents | P.ExtractForAccessibility : 0) | (v.modify ? P.ModifyContents | P.AssembleDocument : 0) | (v.annot ? P.ModifyAnnotations | P.FillForms : 0);
        await c.engine.setDocumentEncryption(doc, v.user, v.owner || crypto.randomUUID(), flags).toPromise();
        return [pdfOut(f, 'protected', await c.engine.saveAsCopy(doc).toPromise())];
      });
    },
  },
  {
    id: 'sign', title: 'Sign PDF', desc: 'Draw, type or upload your signature and place it on the page.', group: 'security', icon: 'signature',
    accept: PDF, kind: 'pdf', max: 1, mode: 'launch', action: 'Open to sign', keywords: 'signature esign',
    launch: (files, _v, c) => c.host.openInReader(files[0], 'signature'),
  },
  {
    id: 'redact', title: 'Redact PDF', desc: 'Permanently remove sensitive text and graphics, not just cover them.', group: 'security', icon: 'redact',
    accept: PDF, kind: 'pdf', max: 1, mode: 'launch', action: 'Open to redact', keywords: 'black out censor',
    launch: (files, _v, c) => c.host.openInReader(files[0], 'redact'),
  },
  {
    id: 'compare', title: 'Compare PDF', desc: 'See what changed between two versions, word by word and visually.', group: 'security', icon: 'compare',
    accept: PDF, kind: 'pdf', min: 2, max: 2, mode: 'launch', action: 'Compare', keywords: 'diff difference versions',
    launch: (files, _v, c) => c.host.compare(files[0], files[1]),
  },
  {
    id: 'sanitize', title: 'Remove hidden data', desc: 'Strip metadata, scripts, attachments and links before sharing.', group: 'security', icon: 'shield',
    accept: PDF, kind: 'pdf', mode: 'each', pipe: true, action: 'Clean', keywords: 'sanitize privacy metadata javascript',
    opts: [
      { k: 'metadata', label: 'Metadata (author, software, dates)', type: 'check', def: true }, { k: 'scripts', label: 'JavaScript and automatic actions', type: 'check', def: true },
      { k: 'attachments', label: 'Attached files', type: 'check', def: true }, { k: 'links', label: 'Links', type: 'check', def: false },
    ],
    async run(f, v) { return [pdfOut(f, 'clean', await (await ops()).sanitizePdf(f.bytes, v as never))]; },
  },
];

export const byId = (id: string) => TOOLS.find((t) => t.id === id);
export const defaults = (t: ToolDef): Vals => Object.fromEntries((t.opts ?? []).map((o) => [o.k, 'def' in o ? o.def : null]));
export { ab, fileOf };
