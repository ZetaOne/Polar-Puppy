// Dialogs for the PDF tools. Each produces a *new* PDF (the original is never modified) and hands it to
// the host, which asks where to save it and then opens it.
import { PdfPermissionFlag, type PdfDocumentObject } from '@embedpdf/models';
import type { Engine } from './engine';
import type { Ann } from './model';
import { parseRanges } from './pdfops';
import { download } from './exporter';
import { h, modal, toast } from './ui';
import type { Margins, Pos } from './pdftools';

export interface ToolsHost {
  engine: Engine;
  current(): { name: string; baseName: string; doc: PdfDocumentObject; bytes: ArrayBuffer; page: number } | null;
  /** Current document with annotations and form values written in. */
  annotatedBytes(): Promise<ArrayBuffer>;
  saveAsNew(name: string, build: () => Promise<{ bytes: ArrayBuffer; anns: Ann[] }>): Promise<boolean>;
  openPdf(bytes: ArrayBuffer, name: string): Promise<PdfDocumentObject | null>;
  pickPdf(): Promise<File | null>;
}

const tools = () => import('./pdftools');

function field(label: string, input: HTMLElement, hint?: string) {
  return h('label', { class: 'field' }, h('span', null, label), input, hint ? h('small', { class: 'muted' }, hint) : null);
}
const num = (v: number, step = 1, min = 0) => h('input', { type: 'number', value: String(v), step: String(step), min: String(min) }) as HTMLInputElement;
const sel = (opts: [string, string][], v: string) => h('select', null, ...opts.map(([val, l]) => h('option', { value: val, selected: val === v }, l))) as HTMLSelectElement;

function rangeField(count: number, placeholder = 'All pages') {
  const input = h('input', { placeholder, title: 'e.g. 1-3, 5, 8-' }) as HTMLInputElement;
  const get = (): number[] | null | string => {
    if (!input.value.trim()) return null;
    const r = parseRanges(input.value, count);
    return typeof r === 'string' ? r : [...new Set(r.flat())].sort((a, b) => a - b);
  };
  return { el: field('Pages', input, 'Leave empty for all pages. Example: 1-3, 5, 8-'), get };
}

/** Shared frame: options + "include my annotations" + a run button that saves a new file. */
function toolDialog(host: ToolsHost, title: string, body: HTMLElement[], suffix: string, run: (src: ArrayBuffer, progress: (m: string) => void) => Promise<ArrayBuffer | null>, opts: { annotations?: boolean; action?: string } = {}) {
  const cur = host.current();
  if (!cur) return;
  const withAnns = h('input', { type: 'checkbox', checked: opts.annotations ?? true }) as HTMLInputElement;
  const status = h('p', { class: 'muted tool-status' });
  const go = h('button', { class: 'primary', type: 'button' }, opts.action ?? 'Create PDF…') as HTMLButtonElement;
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const ok = await host.saveAsNew(`${cur.baseName} (${suffix}).pdf`, async () => {
        status.textContent = 'Working…';
        const src = withAnns.checked ? await host.annotatedBytes() : cur.bytes.slice(0);
        const out = await run(src, (m) => (status.textContent = m));
        if (!out) throw new Error('cancelled');
        return { bytes: out, anns: [] };
      });
      if (ok) dlg.close();
    } catch (e) {
      if ((e as Error).message !== 'cancelled') { console.error(e); toast(`${title} failed: ${(e as Error).message ?? e}`, 'error', 6000); }
      status.textContent = '';
    } finally { go.disabled = false; }
  });
  const dlg = modal(title, h('div', { class: 'tool-dlg' }, ...body,
    opts.annotations === false ? null : h('label', { class: 'field check' }, withAnns, h('span', null, 'Include my annotations and form entries')),
    h('p', { class: 'muted small' }, 'A new PDF is created; your original stays unchanged.'),
    h('div', { class: 'row end' }, status, go)), { wide: true });
}

// ---------- Crop ----------

export function cropDialog(host: ToolsHost) {
  const cur = host.current(); if (!cur) return;
  const unit = sel([['mm', 'mm'], ['pt', 'points'], ['in', 'inches']], 'mm');
  const k = () => (unit.value === 'mm' ? 72 / 25.4 : unit.value === 'in' ? 72 : 1);
  const t = num(10, 0.5), r = num(10, 0.5), b = num(10, 0.5), l = num(10, 0.5);
  const range = rangeField(cur.doc.pageCount);
  toolDialog(host, 'Crop pages', [
    h('p', { class: 'muted' }, 'Trim margins from the visible page. Content outside is hidden, not deleted.'),
    h('div', { class: 'grid4' }, field('Top', t), field('Right', r), field('Bottom', b), field('Left', l)),
    field('Units', unit), range.el,
  ], 'cropped', async (src) => {
    const pages = range.get(); if (typeof pages === 'string') { toast(pages, 'warn'); return null; }
    const m: Margins = { top: +t.value * k(), right: +r.value * k(), bottom: +b.value * k(), left: +l.value * k() };
    return (await tools()).cropPages(src, m, pages);
  });
}

// ---------- Headers / footers / page numbers / watermark ----------

export function stampDialog(host: ToolsHost) {
  const cur = host.current(); if (!cur) return;
  const posOpts: [Pos, string][] = [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']];
  const numOn = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const numFmt = h('input', { value: 'Page {n} of {total}' }) as HTMLInputElement;
  const numPos = sel(posOpts, 'center');
  const numWhere = sel([['footer', 'Footer'], ['header', 'Header']], 'footer');
  const numStart = num(1, 1, 0);
  const header = h('input', { placeholder: 'e.g. {title}' }) as HTMLInputElement;
  const headerPos = sel(posOpts, 'left');
  const footer = h('input', { placeholder: 'e.g. Confidential — {date}' }) as HTMLInputElement;
  const footerPos = sel(posOpts, 'left');
  const wm = h('input', { placeholder: 'e.g. DRAFT' }) as HTMLInputElement;
  const wmOpacity = h('input', { type: 'range', min: '0.05', max: '0.6', step: '0.05', value: '0.15' }) as HTMLInputElement;
  const wmSize = num(72, 2, 10);
  const wmColor = h('input', { type: 'color', value: '#c92a2a' }) as HTMLInputElement;
  const size = num(10, 0.5, 4), margin = num(24, 1, 0);
  const color = h('input', { type: 'color', value: '#333333' }) as HTMLInputElement;
  const range = rangeField(cur.doc.pageCount);
  const hex = (s: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as [number, number, number];
  toolDialog(host, 'Page numbers, headers & watermark', [
    h('p', { class: 'muted' }, 'Placeholders: {n} page number, {total} page count, {date} today, {title} file name.'),
    h('h3', null, h('label', { class: 'inline' }, numOn, ' Page numbers')),
    h('div', { class: 'grid4' }, field('Format', numFmt), field('Position', numPos), field('Where', numWhere), field('Start at', numStart)),
    h('h3', null, 'Header & footer'),
    h('div', { class: 'grid2' }, field('Header text', header), field('Header position', headerPos), field('Footer text', footer), field('Footer position', footerPos)),
    h('div', { class: 'grid4' }, field('Font size (pt)', size), field('Margin (pt)', margin), field('Colour', color)),
    h('h3', null, 'Watermark'),
    h('div', { class: 'grid4' }, field('Text', wm), field('Size', wmSize), field('Opacity', wmOpacity), field('Colour', wmColor)),
    range.el,
  ], 'stamped', async (src) => {
    const pages = range.get(); if (typeof pages === 'string') { toast(pages, 'warn'); return null; }
    if (!numOn.checked && !header.value && !footer.value && !wm.value) { toast('Nothing to add — fill in at least one field.', 'warn'); return null; }
    return (await tools()).stampPages(src, {
      pages, fontSize: +size.value, margin: +margin.value, color: hex(color.value),
      header: header.value ? { text: header.value, pos: headerPos.value as Pos } : undefined,
      footer: footer.value ? { text: footer.value, pos: footerPos.value as Pos } : undefined,
      numbers: numOn.checked ? { format: numFmt.value || '{n}', pos: numPos.value as Pos, where: numWhere.value as 'header' | 'footer', start: +numStart.value } : undefined,
      watermark: wm.value ? { text: wm.value, opacity: +wmOpacity.value, size: +wmSize.value, color: hex(wmColor.value) } : undefined,
    }, cur.name.replace(/\.pdf$/i, ''));
  });
}

// ---------- Compress ----------

export function compressDialog(host: ToolsHost) {
  const level = sel([['light', 'Light — best quality (max 2600 px, 85%)'], ['balanced', 'Balanced (max 1800 px, 72%)'], ['strong', 'Strong — smallest (max 1200 px, 55%)']], 'balanced');
  const presets: Record<string, [number, number]> = { light: [2600, 0.85], balanced: [1800, 0.72], strong: [1200, 0.55] };
  toolDialog(host, 'Compress PDF', [
    h('p', { class: 'muted' }, 'Re-encodes photos (JPEG images) at a lower resolution and quality and packs the file structure more tightly. Text and vector graphics are unchanged.'),
    field('Level', level),
  ], 'compressed', async (src, progress) => {
    const [dim, q] = presets[level.value];
    const r = await (await tools()).compressPdf(src, dim, q, (d, t) => progress(`Images ${d} / ${t}…`));
    const mb = (n: number) => `${(n / 1048576).toFixed(2)} MB`;
    toast(`${mb(r.before)} → ${mb(r.after)} (${Math.round((1 - r.after / r.before) * 100)}% smaller; ${r.recompressed} of ${r.images} photos re-encoded).`, r.after < r.before ? 'ok' : 'info', 8000);
    return r.bytes;
  });
}

// ---------- Properties, metadata & password ----------

export async function propertiesDialog(host: ToolsHost) {
  const cur = host.current(); if (!cur) return;
  const meta = await host.engine.getMetadata(cur.doc).toPromise().catch(() => null);
  const inp = (v?: string | null) => h('input', { value: v ?? '' }) as HTMLInputElement;
  const title = inp(meta?.title), author = inp(meta?.author), subject = inp(meta?.subject), keywords = inp(meta?.keywords);
  const userPw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Leave empty for no password' }) as HTMLInputElement;
  const ownerPw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Optional' }) as HTMLInputElement;
  const perm = (label: string, flag: number) => { const c = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement; return { el: h('label', { class: 'field check' }, c, h('span', null, label)), on: () => c.checked, flag }; };
  const perms = [
    perm('Printing', PdfPermissionFlag.Print | PdfPermissionFlag.PrintHighQuality),
    perm('Copying text and images', PdfPermissionFlag.CopyContents | PdfPermissionFlag.ExtractForAccessibility),
    perm('Editing content', PdfPermissionFlag.ModifyContents | PdfPermissionFlag.AssembleDocument),
    perm('Comments and form filling', PdfPermissionFlag.ModifyAnnotations | PdfPermissionFlag.FillForms),
  ];
  toolDialog(host, 'Properties & password', [
    h('div', { class: 'grid2' }, field('Title', title), field('Author', author), field('Subject', subject), field('Keywords', keywords)),
    h('h3', null, 'Protect with a password'),
    h('div', { class: 'grid2' }, field('Password to open', userPw), field('Owner password (to change permissions)', ownerPw)),
    h('p', { class: 'muted small' }, 'Permissions apply when a password is set (AES encryption). Keep the password safe — it cannot be recovered.'),
    ...perms.map((p) => p.el),
  ], 'protected', async (src) => {
    const e = host.engine;
    const doc = await e.openDocumentBuffer({ id: `props-${crypto.randomUUID()}`, content: src }).toPromise();
    try {
      await e.setMetadata(doc, { title: title.value || null, author: author.value || null, subject: subject.value || null, keywords: keywords.value || null }).toPromise();
      const restricted = perms.some((p) => !p.on());
      if (userPw.value || ownerPw.value || restricted) {
        const owner = ownerPw.value || crypto.randomUUID();
        const flags = perms.reduce((f, p) => (p.on() ? f | p.flag : f), 0);
        await e.setDocumentEncryption(doc, userPw.value, owner, flags).toPromise();
      }
      return await e.saveAsCopy(doc).toPromise();
    } finally { e.closeDocument(doc).toPromise().catch(() => {}); }
  }, { action: 'Save as new PDF…' });
}

// ---------- Export pages as images ----------

export function exportImagesDialog(host: ToolsHost) {
  const cur = host.current(); if (!cur) return;
  const fmt = sel([['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']], 'png');
  const dpi = sel([['72', '72 dpi (screen)'], ['150', '150 dpi'], ['300', '300 dpi (print)']], '150');
  const withAnns = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const range = rangeField(cur.doc.pageCount, `All ${cur.doc.pageCount} pages`);
  const status = h('p', { class: 'muted tool-status' });
  const go = h('button', { class: 'primary', type: 'button' }, 'Export images…') as HTMLButtonElement;
  go.addEventListener('click', async () => {
    const pages = range.get(); if (typeof pages === 'string') { toast(pages, 'warn'); return; }
    const list = pages ?? cur.doc.pages.map((p) => p.index);
    let dir: FileSystemDirectoryHandle | null = null;
    if (window.showDirectoryPicker) {
      try { dir = await window.showDirectoryPicker({ id: 'polar-puppy-images', mode: 'readwrite' }); }
      catch (e) { if ((e as DOMException).name === 'AbortError') return; }
    } else if (list.length > 20 && !confirm(`This will download ${list.length} separate image files. Continue?`)) return;
    go.disabled = true;
    try {
      // Render annotated pages from a temporary copy so annotations show up.
      const src = withAnns.checked ? await host.annotatedBytes() : cur.bytes.slice(0);
      const doc = await host.engine.openDocumentBuffer({ id: `img-${crypto.randomUUID()}`, content: src }).toPromise();
      try {
        const ext = fmt.value === 'jpeg' ? 'jpg' : fmt.value;
        for (const [k, i] of list.entries()) {
          status.textContent = `Page ${k + 1} of ${list.length}…`;
          const blob = await host.engine.renderPage(doc, doc.pages[i], { scaleFactor: +dpi.value / 72, dpr: 1, imageType: `image/${fmt.value}` as 'image/png', imageQuality: 0.92, withAnnotations: true }).toPromise();
          const name = `${cur.baseName} - page ${String(i + 1).padStart(String(doc.pageCount).length, '0')}.${ext}`;
          if (dir) { const fh = await dir.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(blob); await w.close(); }
          else { download(blob, name); await new Promise((r) => setTimeout(r, 250)); }
        }
      } finally { host.engine.closeDocument(doc).toPromise().catch(() => {}); }
      toast(`Exported ${list.length} image${list.length === 1 ? '' : 's'}${dir ? ` to “${dir.name}”` : ''}.`, 'ok', 5000);
      dlg.close();
    } catch (e) { toast(`Export failed: ${(e as Error).message}`, 'error'); }
    finally { go.disabled = false; status.textContent = ''; }
  });
  const dlg = modal('Export pages as images', h('div', { class: 'tool-dlg' },
    h('div', { class: 'grid2' }, field('Format', fmt), field('Resolution', dpi)), range.el,
    h('label', { class: 'field check' }, withAnns, h('span', null, 'Include my annotations')),
    h('div', { class: 'row end' }, status, go)), { wide: true });
}

// ---------- Images → PDF ----------

export function imagesToPdfDialog(host: ToolsHost, files?: File[]) {
  const picked: File[] = files ? [...files] : [];
  const list = h('ol', { class: 'img-list' });
  const draw = () => {
    list.replaceChildren(...picked.map((f, i) => h('li', null, f.name,
      h('button', { class: 'link', type: 'button', onclick: () => { if (i) { [picked[i - 1], picked[i]] = [picked[i], picked[i - 1]]; draw(); } } }, '↑'),
      h('button', { class: 'link', type: 'button', onclick: () => { picked.splice(i, 1); draw(); } }, 'remove'))));
    if (!picked.length) list.append(h('li', { class: 'muted' }, 'No images yet.'));
  };
  draw();
  const add = h('button', { class: 'ghost', type: 'button', onclick: () => {
    const inp = h('input', { type: 'file', accept: 'image/*', multiple: true }) as HTMLInputElement;
    inp.onchange = () => { picked.push(...(inp.files ?? [])); draw(); };
    inp.click();
  } }, 'Add images…');
  const size = sel([['a4', 'A4'], ['letter', 'US Letter'], ['image', 'Same as image']], 'a4');
  const margin = num(18, 1, 0);
  const go = h('button', { class: 'primary', type: 'button' }, 'Create PDF…') as HTMLButtonElement;
  go.addEventListener('click', async () => {
    if (!picked.length) { toast('Add some images first.', 'warn'); return; }
    go.disabled = true;
    try {
      const ok = await host.saveAsNew(`${picked[0].name.replace(/\.[^.]+$/, '')}${picked.length > 1 ? ` + ${picked.length - 1}` : ''}.pdf`,
        async () => ({ bytes: await (await tools()).imagesToPdf(picked, size.value as 'a4', +margin.value), anns: [] }));
      if (ok) dlg.close();
    } catch (e) { toast(`Could not create PDF: ${(e as Error).message}`, 'error'); }
    finally { go.disabled = false; }
  });
  const dlg = modal('Images to PDF', h('div', { class: 'tool-dlg' }, list, add,
    h('div', { class: 'grid2' }, field('Page size', size), field('Margin (pt)', margin)),
    h('div', { class: 'row end' }, go)), { wide: true });
}

// ---------- OCR ----------

export async function ocrDialog(host: ToolsHost) {
  const cur = host.current(); if (!cur) return;
  const { OCR_LANGS, pagesWithoutText } = await import('./ocr');
  const empty = await pagesWithoutText(host.engine, cur.doc);
  const lang = sel(OCR_LANGS, 'eng');
  const which = sel([['empty', `Pages without text (${empty.length})`], ['all', `All ${cur.doc.pageCount} pages`]], empty.length ? 'empty' : 'all');
  let cancelled = false;
  toolDialog(host, 'Recognise text (OCR)', [
    h('p', { class: 'muted' }, 'Makes scanned pages searchable and selectable by adding an invisible text layer. The recogniser (~4 MB) and language data download from a CDN the first time; your document stays on this computer.'),
    h('div', { class: 'grid2' }, field('Language', lang), field('Pages', which)),
  ], 'OCR', async (src, progress) => {
    const pages = which.value === 'empty' ? empty : cur.doc.pages.map((p) => p.index);
    if (!pages.length) { toast('Every page already has text.', 'info'); return null; }
    const { recognise } = await import('./ocr');
    cancelled = false;
    const res = await recognise(host.engine, cur.doc, pages, lang.value, (m, f) => progress(`${m} ${Math.round(f * 100)}%`), () => cancelled);
    progress('Writing text layer…');
    const words = res.reduce((n, p) => n + p.words.length, 0);
    toast(`Recognised ${words} words on ${res.length} page${res.length === 1 ? '' : 's'}.`, 'ok', 5000);
    return (await tools()).addTextLayer(src, res);
  }, { action: 'Run OCR & save…' });
}

// ---------- Compare ----------

export async function compareFlow(host: ToolsHost) {
  const cur = host.current(); if (!cur) return;
  const f = await host.pickPdf();
  if (!f) return;
  const doc = await host.openPdf(await f.arrayBuffer(), f.name);
  if (!doc) return;
  const { openCompare } = await import('./compare');
  openCompare(host.engine, { name: cur.name, doc: cur.doc }, { name: f.name, doc }, () => host.engine.closeDocument(doc).toPromise().catch(() => {}));
}
