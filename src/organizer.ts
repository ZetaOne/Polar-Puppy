// Page organiser: a full-screen grid of pages to reorder (drag & drop), rotate, duplicate,
// delete, insert blank pages or pages from other PDFs (merge), extract and split.
// Nothing is changed in place: the result is saved as a new PDF (annotations carried over).
import { engine } from './engine';
import { Ann } from './model';
import { OrgItem, OrgSource, Rot, assemble, itemSize, parseRanges, rangeLabel, remapAnnotations } from './pdfops';
import { btn, clear, closePopover, h, icon, modal, modKey, popover, toast } from './ui';
import { PAPERS, paperLabel, type PaperId } from './paper';
import { paperThumb } from './notebookui';

const coarse = matchMedia('(pointer: coarse)').matches;
const SOURCE_COLORS = ['#74c0fc', '#f783ac', '#69db7c', '#ffa94d', '#b197fc', '#ffd43b', '#63e6be', '#e599f7'];

export interface OrganizerHost {
  /** Ask the user for PDFs and open them as organiser sources. */
  pickSources(): Promise<OrgSource[]>;
  /** Turn dropped files into sources. */
  filesToSources(files: File[]): Promise<OrgSource[]>;
  /** Save as a new PDF (opens it afterwards). `build` runs after any save dialog. Returns true if saved. */
  saveAsNew(name: string, build: () => Promise<{ bytes: ArrayBuffer; anns: Ann[] }>): Promise<boolean>;
  /** Save several PDFs (split). */
  saveParts(parts: { name: string; build: () => Promise<ArrayBuffer> }[]): Promise<boolean>;
}

export interface OrganizerOptions {
  title: string;
  baseName: string;            // used for output file names
  sources: OrgSource[];
  host: OrganizerHost;
  startWith?: 'split' | 'insert';
}

export function sourceColor(i: number) { return SOURCE_COLORS[i % SOURCE_COLORS.length]; }

export function itemsFor(src: OrgSource, srcIndex: number): OrgItem[] {
  return src.doc.pages.map((p) => ({ key: crypto.randomUUID(), src: srcIndex, page: p.index, rot: 0 as Rot, w: p.size.width, h: p.size.height }));
}

export function openOrganizer(opts: OrganizerOptions): Promise<void> {
  return new Promise((resolveClosed) => {
    const sources = [...opts.sources];
    let items: OrgItem[] = sources.flatMap((s, i) => itemsFor(s, i));
    const initial = JSON.stringify(items);
    const selected = new Set<string>();
    let anchor: number | null = null;
    const undo: string[] = [];
    const redo: string[] = [];
    let thumbW = 150;
    let busy = false;
    const thumbs = new Map<string, string>();      // `${src}:${page}:${rot}:${width}` → object URL
    const pending = new Set<string>();

    const snapshot = () => { undo.push(JSON.stringify(items)); if (undo.length > 100) undo.shift(); redo.length = 0; };
    const changed = () => JSON.stringify(items.map(({ key: _k, ...r }) => r)) !== JSON.stringify((JSON.parse(initial) as OrgItem[]).map(({ key: _k, ...r }) => r));

    // ---------- DOM ----------
    const root = h('div', { class: 'organizer', role: 'dialog', 'aria-label': opts.title });
    const grid = h('div', { class: 'org-grid' });
    const status = h('span', { class: 'org-status' });
    const sizeSlider = h('input', { type: 'range', min: '90', max: '260', value: String(thumbW), class: 'org-size', title: 'Thumbnail size' }) as HTMLInputElement;
    sizeSlider.addEventListener('input', () => { thumbW = Number(sizeSlider.value); root.style.setProperty('--thumb-w', `${thumbW}px`); });
    sizeSlider.addEventListener('change', () => render());
    root.style.setProperty('--thumb-w', `${thumbW}px`);

    const tbtn = (ic: string, label: string, fn: (e?: Event) => void, cls = '') => {
      const b = h('button', { class: `org-btn ${cls}`, type: 'button', title: label, onclick: (e: Event) => fn(e) }, icon(ic, 17), h('span', null, label));
      return b;
    };
    const selDependent: HTMLButtonElement[] = [];
    const sel = (b: HTMLButtonElement) => { selDependent.push(b); return b; };

    const legend = h('div', { class: 'org-legend' });
    root.append(
      h('header', { class: 'org-top' },
        h('div', { class: 'org-title' }, icon('organise', 20), h('h2', null, opts.title), status),
        h('div', { class: 'org-actions' },
          sel(tbtn('rotL', 'Rotate left', () => rotate(-90))),
          sel(tbtn('rotR', 'Rotate right', () => rotate(90))),
          sel(tbtn('back', 'Move earlier', () => moveBy(-1), 'icon-only')),
          sel(tbtn('forward', 'Move later', () => moveBy(1), 'icon-only')),
          sel(tbtn('dup', 'Duplicate', duplicate)),
          sel(tbtn('trash', 'Delete', () => remove(), 'danger')),
          h('span', { class: 'sep' }),
          tbtn('blank', 'Blank or lined page', (e?: Event) => paperChooser(e)),
          tbtn('insertPdf', 'Insert PDF…', insertPdf),
          h('span', { class: 'sep' }),
          sel(tbtn('extract', 'Extract selected', extract)),
          tbtn('split', 'Split…', showSplit),
          h('span', { class: 'sep' }),
          btn('undo', `Undo (${modKey}+Z)`, doUndo, { class: 'org-undo' }),
          btn('redo', `Redo (${modKey}+Shift+Z)`, doRedo, { class: 'org-redo' })),
        h('div', { class: 'org-end' },
          sizeSlider,
          h('button', { class: 'ghost', type: 'button', onclick: () => close() }, 'Cancel'),
          h('button', { class: 'primary org-save', type: 'button', onclick: saveAll }, icon('save', 16), 'Save as new PDF'))),
      legend,
      grid,
      coarse ? h('footer', { class: 'org-help' }, 'Tap pages to select or unselect them, then rotate, move, duplicate, delete or extract them with the buttons above.') : h('footer', { class: 'org-help' },
        'Click to select · Shift/', modKey, '-click for more · drag to reorder · drop PDF files here to merge · ',
        h('kbd', null, 'R'), ' rotate · ', h('kbd', null, 'Del'), ' delete · ', h('kbd', null, `${modKey}+A`), ' select all · ', h('kbd', null, 'Esc'), ' close'));
    document.body.append(root);
    document.body.classList.add('organizing');

    // ---------- Thumbnails ----------
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); loadThumb(e.target as HTMLElement); }
    }, { root: grid, rootMargin: '400px 0px' });

    const thumbKey = (it: OrgItem) => `${it.src}:${it.page}:${it.rot}:${thumbW > 170 ? 2 : 1}`;

    function loadThumb(card: HTMLElement) {
      const it = items.find((x) => x.key === card.dataset.key);
      if (!it || it.page == null) return;
      const k = thumbKey(it);
      const img = card.querySelector('img')!;
      if (thumbs.has(k)) { img.src = thumbs.get(k)!; return; }
      if (pending.has(k)) return;
      pending.add(k);
      const src = sources[it.src];
      const page = src.doc.pages[it.page];
      const target = thumbW > 170 ? 260 : 170;
      const scale = target / Math.max(page.size.width, page.size.height);
      engine.renderPage(src.doc, page, { scaleFactor: scale, dpr: Math.min(devicePixelRatio, 2), rotation: (it.rot / 90) as 0 | 1 | 2 | 3, withAnnotations: true, imageType: 'image/webp' })
        .toPromise()
        .then((b) => {
          const u = URL.createObjectURL(b);
          thumbs.set(k, u);
          grid.querySelectorAll<HTMLElement>('.org-card').forEach((c) => {
            const ci = items.find((x) => x.key === c.dataset.key);
            if (ci && thumbKey(ci) === k) c.querySelector('img')!.src = u;
          });
        })
        .catch(() => {})
        .finally(() => pending.delete(k));
    }

    // ---------- Rendering ----------
    function render() {
      clear(grid);
      const multi = sources.length > 1;
      items.forEach((it, i) => {
        const size = itemSize(it);
        const src = sources[it.src];
        const card = h('div', {
          class: `org-card ${selected.has(it.key) ? 'selected' : ''} ${it.page == null ? 'blank' : ''}`,
          draggable: 'true', tabindex: '0', dataset: { key: it.key, i: String(i) },
          style: multi && it.page != null ? `--src:${src.color}` : '',
        },
          h('div', { class: 'org-thumb', style: `aspect-ratio:${size.w}/${size.h}` },
            it.page == null ? blankFace(it) : h('img', { alt: `Page ${i + 1}`, draggable: false }),
            it.rot ? h('span', { class: 'rot-badge' }, `${it.rot}°`) : null,
            h('div', { class: 'org-hover' },
              btn('rotL', 'Rotate left', (e) => { e.stopPropagation(); rotate(-90, [it.key]); }),
              btn('rotR', 'Rotate right', (e) => { e.stopPropagation(); rotate(90, [it.key]); }),
              btn('trash', 'Delete', (e) => { e.stopPropagation(); remove([it.key]); }, { class: 'danger' }))),
          h('div', { class: 'org-foot' },
            h('span', { class: 'num' }, String(i + 1)),
            it.page != null && (multi || it.page !== i) ? h('span', { class: 'from', title: src.name }, multi ? `${src.name.replace(/\.pdf$/i, '').slice(0, 14)} · p${it.page + 1}` : `was ${it.page + 1}`) : null));
        grid.append(card);
        const k = thumbKey(it);
        if (it.page != null) {
          if (thumbs.has(k)) card.querySelector('img')!.src = thumbs.get(k)!;
          else io.observe(card);
        }
      });
      grid.append(h('button', { class: 'org-add', type: 'button', title: 'Insert PDF pages at the end', onclick: () => { selected.clear(); insertPdf(); } }, icon('insertPdf', 26), h('span', null, 'Add PDF…')));
      updateChrome();
    }

    function updateChrome() {
      const n = items.length, s = selected.size;
      status.textContent = `${n} page${n === 1 ? '' : 's'}${s ? ` · ${s} selected` : ''}`;
      for (const b of selDependent) b.disabled = !s;
      (root.querySelector('.org-undo') as HTMLButtonElement).disabled = !undo.length;
      (root.querySelector('.org-redo') as HTMLButtonElement).disabled = !redo.length;
      clear(legend);
      if (sources.length > 1) for (const s2 of sources) legend.append(h('span', { class: 'legend-item', style: `--src:${s2.color}` }, s2.name));
      legend.classList.toggle('hidden', sources.length < 2);
      grid.querySelectorAll<HTMLElement>('.org-card').forEach((c) => c.classList.toggle('selected', selected.has(c.dataset.key!)));
    }

    // ---------- Selection ----------
    grid.addEventListener('click', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.org-card');
      if (!card) { if (e.target === grid) { selected.clear(); updateChrome(); } return; }
      const i = Number(card.dataset.i);
      const key = card.dataset.key!;
      if (e.shiftKey && anchor != null) {
        const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)];
        if (!(e.ctrlKey || e.metaKey)) selected.clear();
        for (let k = a; k <= b; k++) selected.add(items[k].key);
      } else if (e.ctrlKey || e.metaKey) {
        selected.has(key) ? selected.delete(key) : selected.add(key);
        anchor = i;
      } else if ((e as PointerEvent).pointerType === 'touch' || (coarse && (e as PointerEvent).pointerType !== 'mouse')) {
        // touch screens have no Ctrl/Shift: each tap adds or removes a page
        selected.has(key) ? selected.delete(key) : selected.add(key);
        anchor = i;
      } else {
        const only = selected.size === 1 && selected.has(key);
        selected.clear();
        if (!only) selected.add(key);
        anchor = i;
      }
      updateChrome();
    });

    const targets = (keys?: string[]) => keys ?? items.filter((x) => selected.has(x.key)).map((x) => x.key);

    // ---------- Operations ----------
    function rotate(delta: number, keys?: string[]) {
      const ks = new Set(targets(keys));
      if (!ks.size) return;
      snapshot();
      items = items.map((it) => (ks.has(it.key) ? { ...it, rot: ((((it.rot + delta) % 360) + 360) % 360) as Rot } : it));
      render();
    }

    function remove(keys?: string[]) {
      const ks = new Set(targets(keys));
      if (!ks.size) return;
      if (ks.size >= items.length) { toast('A PDF needs at least one page.', 'warn'); return; }
      snapshot();
      items = items.filter((it) => !ks.has(it.key));
      ks.forEach((k) => selected.delete(k));
      render();
    }

    /** Move the selected pages one place earlier (-1) or later (+1): the touch-friendly way to reorder. */
    function moveBy(d: -1 | 1) {
      const ks = new Set(targets());
      if (!ks.size) return;
      const idx = items.map((x, i) => (ks.has(x.key) ? i : -1)).filter((i) => i >= 0);
      if ((d < 0 && idx[0] === 0) || (d > 0 && idx[idx.length - 1] === items.length - 1)) return;
      snapshot();
      const next = [...items];
      for (const i of d < 0 ? idx : [...idx].reverse()) [next[i], next[i + d]] = [next[i + d], next[i]];
      items = next;
      render();
      grid.querySelector<HTMLElement>('.org-card.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    function duplicate() {
      const ks = targets();
      if (!ks.length) return;
      snapshot();
      const copies = items.filter((x) => ks.includes(x.key)).map((x) => ({ ...x, key: crypto.randomUUID() }));
      const last = Math.max(...ks.map((k) => items.findIndex((x) => x.key === k)));
      items.splice(last + 1, 0, ...copies);
      selected.clear(); copies.forEach((c) => selected.add(c.key));
      render();
    }

    /** Insert position: after the last selected page, else at the end. */
    const insertAt = () => {
      const idx = items.map((x, i) => (selected.has(x.key) ? i : -1)).filter((i) => i >= 0);
      return idx.length ? Math.max(...idx) + 1 : items.length;
    };

    /** Blank pages can be plain or note paper (ruled, double-lined, grid…), drawn into the PDF. */
    function blankFace(it: OrgItem): HTMLElement {
      if (!it.paper || it.paper === 'plain') return h('span', { class: 'blank-label' }, 'Blank');
      const s = itemSize(it);
      const c = paperThumb(it.paper, s.w, s.h, 160);
      c.style.width = '100%'; c.style.height = '100%';
      return h('div', { class: 'paper-face', title: paperLabel(it.paper) }, c, h('span', { class: 'blank-label' }, paperLabel(it.paper)));
    }
    function paperChooser(e?: Event) {
      const anchor = (e?.currentTarget as HTMLElement | undefined) ?? root.querySelector<HTMLElement>('.org-btn');
      const r = anchor?.getBoundingClientRect();
      const order: PaperId[] = ['plain', ...PAPERS.map((p) => p.id).filter((p) => p !== 'plain')];
      popover(h('div', { class: 'menu' }, h('div', { class: 'menu-label' }, 'Insert page'),
        ...order.map((p) => h('button', { class: 'menu-item', type: 'button', onclick: () => { closePopover(); insertBlank(p); } }, icon(p === 'plain' ? 'blank' : 'layers', 16), h('span', null, p === 'plain' ? 'Blank page' : `${paperLabel(p)} page`)))),
        r ? { x: r.left + r.width / 2, y: r.bottom } : { x: innerWidth / 2, y: 80 }, undefined, 'menu-pop');
    }

    function insertBlank(paper: PaperId = 'plain') {
      snapshot();
      const at = insertAt();
      const ref = items[Math.max(0, at - 1)] ?? items[0];
      const size = ref ? itemSize(ref) : { w: 612, h: 792 };
      const blank: OrgItem = { key: crypto.randomUUID(), src: -1, page: null, rot: 0, w: size.w, h: size.h, paper };
      items.splice(at, 0, blank);
      selected.clear(); selected.add(blank.key);
      render();
    }

    function addSources(newSources: OrgSource[], at: number) {
      if (!newSources.length) return;
      snapshot();
      const added: OrgItem[] = [];
      for (const s of newSources) {
        s.color = sourceColor(sources.length);
        sources.push(s);
        added.push(...itemsFor(s, sources.length - 1));
      }
      items.splice(at, 0, ...added);
      selected.clear(); added.forEach((a) => selected.add(a.key));
      render();
      toast(`Inserted ${added.length} page${added.length === 1 ? '' : 's'} from ${newSources.length} PDF${newSources.length === 1 ? '' : 's'}.`, 'ok');
    }

    async function insertPdf() {
      const at = insertAt();
      try { addSources(await opts.host.pickSources(), at); } catch (e) { toast(`Could not open: ${(e as Error).message}`, 'error'); }
    }

    function doUndo() { if (!undo.length) return; redo.push(JSON.stringify(items)); items = JSON.parse(undo.pop()!); pruneSelection(); render(); }
    function doRedo() { if (!redo.length) return; undo.push(JSON.stringify(items)); items = JSON.parse(redo.pop()!); pruneSelection(); render(); }
    function pruneSelection() { const keys = new Set(items.map((x) => x.key)); [...selected].forEach((k) => keys.has(k) || selected.delete(k)); }

    // ---------- Drag & drop (reorder + drop files to merge) ----------
    let dragKeys: string[] | null = null;
    let dropIndex = -1;
    const clearMarkers = () => grid.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));

    grid.addEventListener('dragstart', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.org-card');
      if (!card) return;
      const key = card.dataset.key!;
      if (!selected.has(key)) { selected.clear(); selected.add(key); updateChrome(); }
      dragKeys = items.filter((x) => selected.has(x.key)).map((x) => x.key);
      e.dataTransfer!.effectAllowed = 'move';
      e.dataTransfer!.setData('text/plain', `${dragKeys.length} pages`);
      grid.classList.add('dragging-pages');
    });
    grid.addEventListener('dragend', () => { dragKeys = null; clearMarkers(); grid.classList.remove('dragging-pages'); });
    grid.addEventListener('dragover', (e) => {
      const files = !dragKeys && [...(e.dataTransfer?.types ?? [])].includes('Files');
      if (!dragKeys && !files) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = dragKeys ? 'move' : 'copy';
      const card = (e.target as HTMLElement).closest<HTMLElement>('.org-card');
      clearMarkers();
      if (!card) { dropIndex = items.length; return; }
      const r = card.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      card.classList.add(after ? 'drop-after' : 'drop-before');
      dropIndex = Number(card.dataset.i) + (after ? 1 : 0);
    });
    grid.addEventListener('dragleave', (e) => { if (!grid.contains(e.relatedTarget as Node)) clearMarkers(); });
    grid.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearMarkers();
      document.body.classList.remove('dragging');
      const at = dropIndex < 0 ? items.length : dropIndex;
      if (dragKeys) {
        const moving = new Set(dragKeys);
        const before = items.slice(0, at).filter((x) => moving.has(x.key)).length;
        const moved = items.filter((x) => moving.has(x.key));
        const rest = items.filter((x) => !moving.has(x.key));
        const target = at - before;
        const next = [...rest.slice(0, target), ...moved, ...rest.slice(target)];
        if (next.some((x, i) => x.key !== items[i].key)) { snapshot(); items = next; render(); }
        dragKeys = null;
        return;
      }
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
      if (!files.length) return;
      try { addSources(await opts.host.filesToSources(files), at); } catch (err) { toast(`Could not open: ${(err as Error).message}`, 'error'); }
    });

    // ---------- Keyboard (capture, so the reader's shortcuts don't fire underneath) ----------
    function onKey(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return;
      const typing = (e.target as HTMLElement).closest?.('input, textarea, select');
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (typing && e.key !== 'Escape') return;
      e.stopPropagation();
      if (e.key === 'Escape') { if (selected.size) { selected.clear(); updateChrome(); } else close(); e.preventDefault(); return; }
      if (mod && k === 'a') { e.preventDefault(); items.forEach((x) => selected.add(x.key)); updateChrome(); return; }
      if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
      if (mod && k === 'y') { e.preventDefault(); doRedo(); return; }
      if (mod && k === 'd') { e.preventDefault(); duplicate(); return; }
      if (mod && k === 's') { e.preventDefault(); saveAll(); return; }
      if (mod) return;
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(); return; }
      if (k === 'r') { rotate(e.shiftKey ? -90 : 90); return; }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const cur = anchor ?? -1;
        const next = Math.max(0, Math.min(items.length - 1, cur + (e.key === 'ArrowLeft' ? -1 : 1)));
        if (e.shiftKey && anchor != null) selected.add(items[next].key);
        else { selected.clear(); selected.add(items[next].key); }
        anchor = next;
        updateChrome();
        grid.querySelector(`.org-card[data-i="${next}"]`)?.scrollIntoView({ block: 'nearest' });
        e.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey, true);

    // ---------- Output ----------
    async function withBusy<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
      if (busy) return;
      busy = true;
      root.classList.add('busy');
      const saveBtn = root.querySelector('.org-save')!;
      const old = saveBtn.lastChild!.textContent;
      saveBtn.lastChild!.textContent = label;
      try { return await fn(); }
      catch (e) { console.error(e); toast(`Failed: ${(e as Error).message ?? e}`, 'error', 6000); }
      finally { busy = false; root.classList.remove('busy'); saveBtn.lastChild!.textContent = old; }
    }

    const snapshotItems = (list: OrgItem[]) => list.map((x) => ({ ...x }));

    async function saveAll() {
      const list = snapshotItems(items);
      const name = sources.length > 1 ? `${opts.baseName} (merged).pdf` : `${opts.baseName} (organised).pdf`;
      const ok = await withBusy('Saving…', () => opts.host.saveAsNew(name, async () => ({ bytes: await assemble(engine, sources, list), anns: remapAnnotations(sources, list) })));
      if (ok) close(true);
    }

    async function extract() {
      const list = snapshotItems(items.filter((x) => selected.has(x.key)));
      if (!list.length) return;
      const idx = items.map((x, i) => (selected.has(x.key) ? i : -1)).filter((i) => i >= 0);
      const name = `${opts.baseName} (pages ${rangeLabel(idx)}).pdf`;
      const ok = await withBusy('Extracting…', () => opts.host.saveAsNew(name, async () => ({ bytes: await assemble(engine, sources, list), anns: remapAnnotations(sources, list) })));
      if (ok) close(true);
    }

    function showSplit() {
      const n = items.length;
      const mode = { v: 'every' as 'every' | 'ranges' | 'selected' };
      const every = h('input', { type: 'number', min: '1', max: String(Math.max(1, n - 1)), value: String(Math.max(1, Math.ceil(n / 2))), class: 'num-input' }) as HTMLInputElement;
      const ranges = h('input', { type: 'text', placeholder: `e.g. 1-3, 4-10, 11-`, class: 'ranges-input' }) as HTMLInputElement;
      const preview = h('div', { class: 'split-preview' });
      const hasSel = selected.size > 0;
      const radio = (v: typeof mode.v, label: Node | string, extra?: Node | null, disabled = false) => {
        const r = h('input', { type: 'radio', name: 'split-mode', value: v, checked: mode.v === v, disabled }) as HTMLInputElement;
        r.addEventListener('change', () => { mode.v = v; update(); });
        return h('label', { class: `split-opt ${disabled ? 'disabled' : ''}` }, r, h('span', null, label), extra ?? null);
      };
      const groups = (): number[][] | string => {
        if (mode.v === 'every') {
          const k = Math.max(1, Math.floor(Number(every.value) || 1));
          const g: number[][] = [];
          for (let i = 0; i < n; i += k) g.push(Array.from({ length: Math.min(k, n - i) }, (_, j) => i + j));
          return g;
        }
        if (mode.v === 'ranges') return parseRanges(ranges.value, n);
        const starts = items.map((x, i) => (selected.has(x.key) && i > 0 ? i : -1)).filter((i) => i > 0);
        const cuts = [0, ...starts, n];
        return cuts.slice(0, -1).map((a, i) => Array.from({ length: cuts[i + 1] - a }, (_, j) => a + j));
      };
      const go = h('button', { class: 'primary', type: 'button' }, icon('split', 16), 'Split') as HTMLButtonElement;
      function update() {
        const g = groups();
        clear(preview);
        if (typeof g === 'string') { preview.append(h('p', { class: 'error' }, g)); go.disabled = true; return; }
        go.disabled = g.length < 1;
        preview.append(h('p', null, `${g.length} file${g.length === 1 ? '' : 's'}:`),
          h('ul', null, ...g.slice(0, 12).map((x) => h('li', null, `${opts.baseName} (pages ${rangeLabel(x)}).pdf`)), g.length > 12 ? h('li', null, `…and ${g.length - 12} more`) : null));
      }
      every.addEventListener('input', () => { mode.v = 'every'; (dlg.querySelector('input[value="every"]') as HTMLInputElement).checked = true; update(); });
      ranges.addEventListener('input', () => { mode.v = 'ranges'; (dlg.querySelector('input[value="ranges"]') as HTMLInputElement).checked = true; update(); });
      go.addEventListener('click', async () => {
        const g = groups();
        if (typeof g === 'string') return;
        const parts = g.map((idx) => {
          const list = snapshotItems(idx.map((i) => items[i]));
          return { name: `${opts.baseName} (pages ${rangeLabel(idx)}).pdf`, build: () => assemble(engine, sources, list) };
        });
        dlg.close();
        await withBusy('Splitting…', () => opts.host.saveParts(parts));
      });
      const dlg = modal('Split into separate PDFs', h('div', { class: 'split-dlg' },
        radio('every', 'Every', h('span', { class: 'inline' }, every, ' pages')),
        radio('ranges', 'Page ranges', ranges),
        radio('selected', hasSel ? 'Start a new file at each selected page' : 'Start a new file at each selected page (select pages first)', null, !hasSel),
        preview,
        h('div', { class: 'dlg-actions' }, h('button', { class: 'ghost', type: 'button', onclick: () => dlg.close() }, 'Cancel'), go)));
      update();
    }

    // ---------- Close ----------
    function close(saved = false) {
      if (!saved && changed() && !confirm('Discard your page changes?')) return;
      window.removeEventListener('keydown', onKey, true);
      io.disconnect();
      thumbs.forEach((u) => URL.revokeObjectURL(u));
      root.remove();
      document.body.classList.remove('organizing');
      for (const s of sources) if (s.owned) engine.closeDocument(s.doc).toPromise().catch(() => {});
      resolveClosed();
    }

    render();
    root.focus();
    if (opts.startWith === 'split') setTimeout(showSplit, 50);
    if (opts.startWith === 'insert') setTimeout(insertPdf, 50);
  });
}
