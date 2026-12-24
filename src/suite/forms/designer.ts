// Form designer: a full-screen overlay to create fillable PDF forms ("Prepare form").
// Pages are rendered by PDFium; fields live in an HTML layer on top and are written as
// AcroForm fields with pdf-lib on save. Everything runs in the browser.
import {
  createElement, SquareCheck, CircleDot, ChevronDown, List, CalendarDays, Signature, WandSparkles, TextCursorInput,
  MousePointer2, AlignStartVertical, AlignStartHorizontal, AlignEndVertical, AlignEndHorizontal, MoveHorizontal, MoveVertical,
  Check, X, Square, ZoomIn, ZoomOut, Undo2, Redo2, Copy, Trash, Save, Plus, type IconNode,
} from 'lucide';
import type { PdfDocumentObject, PdfPageObject } from '@embedpdf/models';
import type { Engine } from '../../engine';
import { h, clear, toast, modKey } from '../../ui';
import {
  type FieldType, type FormField, type Rect, TYPE_LABEL, DATE_FORMATS, defaultSize, minSize, newField, cleanLabel, uniqueName, overlap,
} from './model';
import { loadForm, saveForm } from './pdfio';
import { detectFields, nearbyLabel, type Run } from './detect';
import './forms.css';

export interface FormDesignerOptions { onSave(bytes: Uint8Array, name: string): Promise<boolean> | boolean }

type Tool = 'select' | FieldType;
type Item = FormField & { sug?: string };     // `sug` = detection source while still a suggestion
type HandleDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const ICON: Record<string, IconNode> = {
  select: MousePointer2, text: TextCursorInput, checkbox: SquareCheck, radio: CircleDot, dropdown: ChevronDown, list: List,
  date: CalendarDays, signature: Signature, detect: WandSparkles, alignL: AlignStartVertical, alignT: AlignStartHorizontal,
  alignR: AlignEndVertical, alignB: AlignEndHorizontal, sameW: MoveHorizontal, sameH: MoveVertical, check: Check, x: X,
  border: Square, zoomIn: ZoomIn, zoomOut: ZoomOut, undo: Undo2, redo: Redo2, copy: Copy, trash: Trash, save: Save, plus: Plus,
};
function ic(name: string, size = 17): SVGElement {
  return createElement(ICON[name] ?? X, { width: size, height: size, 'stroke-width': 1.9, class: 'icon' } as never);
}

const TOOLS: { t: Tool; key: string }[] = [
  { t: 'select', key: '1' }, { t: 'text', key: '2' }, { t: 'checkbox', key: '3' }, { t: 'radio', key: '4' },
  { t: 'dropdown', key: '5' }, { t: 'list', key: '6' }, { t: 'date', key: '7' }, { t: 'signature', key: '8' },
];
// corners first so the edge handles sit on top where they overlap on short fields
const HANDLES: HandleDir[] = ['nw', 'ne', 'se', 'sw', 'n', 'e', 's', 'w'];
const coarse = matchMedia('(pointer: coarse)').matches;
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
/** "Option N" not yet used in a radio group. */
function nextOption(used: Set<string>) { let n = used.size + 1; while (used.has(`Option ${n}`)) n++; return `Option ${n}`; }
const r1 = (v: number) => Math.round(v * 10) / 10;

export function openFormDesigner(engine: Engine, src: { bytes: ArrayBuffer; name: string }, opts: FormDesignerOptions): void {
  const baseName = src.name.replace(/\.pdf$/i, '');
  let items: Item[] = [];
  let originals = new Map<string, string>();
  let doc: PdfDocumentObject | null = null;
  let pages: PdfPageObject[] = [];
  const runsCache = new Map<number, Promise<Run[]>>();
  const selected = new Set<string>();
  let tool: Tool = 'select';
  let sticky = false;
  let zoom = 1;                 // CSS px per PDF point
  let borders = false;
  let busy = false;
  let closed = false;
  let initial = '[]';
  const undo: string[] = [];
  const redo: string[] = [];
  const imgs = new Map<number, { url: string; zoom: number }>();
  const pendingImg = new Set<number>();

  // ---------- DOM ----------
  const root = h('div', { class: 'fd', role: 'dialog', 'aria-label': `Prepare form: ${src.name}`, tabindex: '-1' });
  const status = h('span', { class: 'fd-status' }, 'Loading…');
  const toolBtns = new Map<Tool, HTMLButtonElement>();
  const toolBar = h('div', { class: 'fd-tools', role: 'toolbar', 'aria-label': 'Field types' });
  for (const { t, key } of TOOLS) {
    const label = t === 'select' ? 'Select' : TYPE_LABEL[t];
    const b = h('button', {
      class: 'fd-tool', type: 'button', title: `${label} (${key})${t === 'select' ? '' : ' — double-click to keep it on'}`, 'aria-pressed': 'false', dataset: { tool: t },
      onclick: () => setTool(t), ondblclick: () => { if (t !== 'select') { setTool(t); sticky = true; updateTools(); } },
    }, ic(t, 18), h('span', null, t === 'select' ? 'Select' : t === 'checkbox' ? 'Check' : t === 'signature' ? 'Sign' : t === 'dropdown' ? 'Dropdown' : t === 'list' ? 'List' : label.replace(' field', '').replace(' button', '')));
    toolBtns.set(t, b);
    toolBar.append(b);
  }
  const abtn = (name: string, title: string, fn: () => void, cls = '') => h('button', { class: `fd-act ${cls}`, type: 'button', title, 'aria-label': title, onclick: fn }, ic(name));
  const undoBtn = abtn('undo', `Undo (${modKey}+Z)`, () => doUndo());
  const redoBtn = abtn('redo', `Redo (${modKey}+Shift+Z)`, () => doRedo());
  const borderBtn = h('button', { class: 'fd-act fd-border', type: 'button', title: 'Draw a thin border around fields in the saved PDF', 'aria-pressed': 'false', onclick: () => { borders = !borders; borderBtn.setAttribute('aria-pressed', String(borders)); borderBtn.classList.toggle('on', borders); } }, ic('border'), h('span', null, 'Borders'));
  const detectBtn = h('button', { class: 'fd-detect', type: 'button', title: 'Suggest fields from underscores, boxes, labels and blank table cells', onclick: () => runDetect() }, ic('detect'), h('span', null, 'Detect fields')) as HTMLButtonElement;
  const saveBtn = h('button', { class: 'primary fd-save', type: 'button', onclick: () => save() }, ic('save', 16), h('span', null, 'Save form')) as HTMLButtonElement;
  const sugBar = h('div', { class: 'fd-sugbar hidden', role: 'status' });
  const pagesEl = h('div', { class: 'fd-pages' });
  const scroller = h('div', { class: 'fd-scroll' }, pagesEl);
  const props = h('aside', { class: 'fd-props', 'aria-label': 'Field properties' });
  root.append(
    h('header', { class: 'fd-top' },
      h('div', { class: 'fd-title' }, ic('text', 20), h('h2', null, 'Prepare form'), h('span', { class: 'fd-file', title: src.name }, src.name), status),
      toolBar,
      h('div', { class: 'fd-actions' },
        detectBtn, h('span', { class: 'sep' }), undoBtn, redoBtn,
        abtn('zoomOut', 'Zoom out', () => setZoom(zoom / 1.2)), abtn('zoomIn', 'Zoom in', () => setZoom(zoom * 1.2)), borderBtn),
      h('div', { class: 'fd-end' },
        h('button', { class: 'ghost', type: 'button', onclick: () => close() }, 'Cancel'), saveBtn)),
    sugBar,
    h('div', { class: 'fd-main' }, scroller, props),
    h('footer', { class: 'fd-help' }, coarse
      ? 'Pick a field type, then tap the page to place it. Tap a field to select it; drag it or its handles to move and resize.'
      : `Pick a field type (1–8), then drag a box or click on the page · Shift-click to select several · drag to move · arrows nudge · ${modKey}+D duplicate · Del delete · Alt disables snapping`));
  document.body.append(root);
  document.body.classList.add('form-designing');
  root.focus();

  // ---------- Helpers ----------
  const byId = (id: string) => items.find((x) => x.id === id);
  const sel = () => items.filter((x) => selected.has(x.id));
  const fields = () => items.filter((x) => !x.sug);
  const sugs = () => items.filter((x) => x.sug);
  const pageSize = (i: number) => pages[i].size;
  const state = () => JSON.stringify(items);
  const snapshot = (prev = state()) => { undo.push(prev); if (undo.length > 150) undo.shift(); redo.length = 0; };
  const takenNames = (except?: Item) => new Set(items.filter((x) => x !== except).map((x) => x.name));
  const sameGroup = (f: Item) => items.filter((x) => x.name === f.name && x.type === f.type && !!x.sug === !!f.sug);

  function runsFor(i: number): Promise<Run[]> {
    let p = runsCache.get(i);
    if (!p) {
      const d = doc!, pg = pages[i];
      p = Promise.all([
        engine.getPageTextRuns(d, pg).toPromise().catch(() => ({ runs: [] })),
        engine.getPageGlyphs(d, pg).toPromise().catch(() => []),
      ]).then(([tr, glyphs]) => tr.runs.filter((r) => r.text.trim()).map((r) => ({
        text: r.text, fontSize: r.fontSize,
        rect: { x: r.rect.origin.x, y: r.rect.origin.y, w: r.rect.size.width, h: r.rect.size.height },
        chars: r.text.length === r.charCount && glyphs.length >= r.charIndex + r.charCount
          ? glyphs.slice(r.charIndex, r.charIndex + r.charCount).map((g) => (g.isEmpty ? null : { x: g.origin.x, y: g.origin.y, w: g.size.width, h: g.size.height }))
          : undefined,
      })));
      runsCache.set(i, p);
    }
    return p;
  }
  const runsNow = new Map<number, Run[]>();
  const primeRuns = (i: number) => runsFor(i).then((r) => { runsNow.set(i, r); return r; });

  // ---------- Loading ----------
  (async () => {
    try {
      const loaded = await loadForm(src.bytes);
      if (closed) return;
      doc = await engine.openDocumentBuffer({ id: `forms-${crypto.randomUUID()}`, content: loaded.background.slice(0) }).toPromise();
      if (closed) { engine.closeDocument(doc).toPromise().catch(() => {}); return; }
      pages = doc.pages;
      items = loaded.fields.filter((f) => f.page < pages.length);
      originals = loaded.originals;
      initial = state();
      const avail = scroller.clientWidth - (coarse ? 16 : 48);
      const maxW = Math.max(...pages.map((p) => p.size.width));
      zoom = clamp(avail / maxW, 0.35, 1.6);
      buildPages();
      renderAll();
      if (loaded.fields.length) toast(`Loaded ${fields().length} existing field${fields().length === 1 ? '' : 's'} — edit or delete them.`, 'info');
      if (loaded.skipped) toast(`${loaded.skipped} button field${loaded.skipped === 1 ? '' : 's'} will be kept as they are.`, 'info');
      // text for auto-naming, in the background
      for (let i = 0; i < pages.length && !closed; i++) await primeRuns(i);
    } catch (e) {
      console.error(e);
      toast(`Could not open the PDF for form editing: ${(e as Error).message ?? e}`, 'error', 7000);
      teardown();
    }
  })();

  // ---------- Pages ----------
  const pageEls: HTMLElement[] = [];
  const layers: HTMLElement[] = [];
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) loadImg(Number((e.target as HTMLElement).dataset.page));
  }, { root: scroller, rootMargin: '600px 0px' });

  function buildPages() {
    clear(pagesEl);
    pageEls.length = 0; layers.length = 0;
    pages.forEach((p, i) => {
      const layer = h('div', { class: 'fd-layer', dataset: { page: String(i) } });
      const el = h('div', { class: 'fd-page', dataset: { page: String(i) }, style: `aspect-ratio:${p.size.width}/${p.size.height}` },
        h('img', { class: 'fd-img', alt: `Page ${i + 1}`, draggable: false }), layer, h('span', { class: 'fd-pnum' }, String(i + 1)));
      pageEls.push(el); layers.push(layer);
      pagesEl.append(el);
      io.observe(el);
    });
    sizePages();
  }
  function sizePages() {
    pages.forEach((p, i) => { pageEls[i].style.width = `${p.size.width * zoom}px`; });
    root.style.setProperty('--fd-zoom', String(zoom));
  }
  function loadImg(i: number) {
    const have = imgs.get(i);
    if ((have && Math.abs(have.zoom - zoom) / zoom < 0.15) || pendingImg.has(i) || !doc) return;
    pendingImg.add(i);
    const z = zoom;
    engine.renderPage(doc, pages[i], { scaleFactor: z, dpr: Math.min(devicePixelRatio || 1, 2), withAnnotations: true, imageType: 'image/webp' }).toPromise()
      .then((blob) => {
        if (closed) return;
        const url = URL.createObjectURL(blob);
        const old = imgs.get(i);
        if (old) URL.revokeObjectURL(old.url);
        imgs.set(i, { url, zoom: z });
        (pageEls[i].querySelector('img') as HTMLImageElement).src = url;
      })
      .catch(() => {})
      .finally(() => pendingImg.delete(i));
  }
  function setZoom(z: number) {
    const nz = clamp(z, 0.3, 4);
    if (Math.abs(nz - zoom) < 1e-3) return;
    const anchorY = (scroller.scrollTop + scroller.clientHeight / 2) / (pagesEl.scrollHeight || 1);
    zoom = nz;
    sizePages();
    scroller.scrollTop = anchorY * pagesEl.scrollHeight - scroller.clientHeight / 2;
    if (selected.size === 1) renderFields();
    // re-render visible pages at the new resolution
    pageEls.forEach((el, i) => {
      const r = el.getBoundingClientRect(), s = scroller.getBoundingClientRect();
      if (r.bottom > s.top - 600 && r.top < s.bottom + 600) loadImg(i);
    });
  }

  // ---------- Rendering fields ----------
  const els = new Map<string, HTMLElement>();
  function place(el: HTMLElement, f: Item) {
    const ps = pageSize(f.page);
    el.style.left = `${(f.rect.x / ps.width) * 100}%`;
    el.style.top = `${(f.rect.y / ps.height) * 100}%`;
    el.style.width = `${(f.rect.w / ps.width) * 100}%`;
    el.style.height = `${(f.rect.h / ps.height) * 100}%`;
  }
  /** Corner handles always; edge handles only where the field is big enough on screen to tell them apart. */
  function handlesFor(f: Item): HandleDir[] {
    if (f.type === 'checkbox' || f.type === 'radio') return HANDLES.slice(0, 4);
    const min = coarse ? 44 : 26;
    return HANDLES.filter((d) => d.length === 2 || ((d === 'n' || d === 's') ? f.rect.h * zoom >= min : f.rect.w * zoom >= min));
  }
  function fieldEl(f: Item): HTMLElement {
    const isSel = selected.has(f.id);
    const glyph = f.type === 'checkbox' ? (f.checked ? ic('check', 14) : null)
      : f.type === 'radio' ? h('span', { class: `fd-dot ${f.checked ? 'on' : ''}` })
      : f.type === 'dropdown' ? ic('dropdown', 14)
      : f.type === 'signature' ? ic('signature', 14)
      : f.type === 'date' ? ic('date', 13) : null;
    const text = f.type === 'checkbox' || f.type === 'radio' ? '' : (f.defaultValue && f.type !== 'list' ? f.defaultValue : f.name);
    const el = h('div', {
      class: `fd-field t-${f.type} ${isSel ? 'sel' : ''} ${f.sug ? 'sug' : ''} ${f.required ? 'req' : ''}`,
      dataset: { id: f.id }, title: `${f.sug ? 'Suggested ' : ''}${TYPE_LABEL[f.type]}: ${f.name}${f.type === 'radio' ? ` = ${f.exportValue}` : ''}`,
    },
      text ? h('span', { class: 'fd-fname' }, text) : null,
      glyph ? h('span', { class: 'fd-glyph' }, glyph) : null,
      f.type === 'list' ? h('span', { class: 'fd-listlines' }) : null);
    if (f.sug && isSel) {
      el.append(h('span', { class: 'fd-sugacts' },
        h('button', { type: 'button', class: 'fd-ok', title: 'Accept suggestion', 'aria-label': 'Accept suggestion', dataset: { act: 'accept' } }, ic('check', 13)),
        h('button', { type: 'button', class: 'fd-no', title: 'Discard suggestion', 'aria-label': 'Discard suggestion', dataset: { act: 'reject' } }, ic('x', 13))));
    }
    if (isSel && selected.size === 1) for (const d of handlesFor(f)) el.append(h('span', { class: `fd-h h-${d}`, dataset: { h: d } }));
    place(el, f);
    return el;
  }
  function renderFields() {
    layers.forEach((l) => l.querySelectorAll('.fd-field').forEach((n) => n.remove()));
    els.clear();
    for (const f of items) {
      const el = fieldEl(f);
      els.set(f.id, el);
      layers[f.page]?.append(el);
    }
  }
  function renderAll() {
    [...selected].forEach((id) => byId(id) || selected.delete(id));
    renderFields();
    renderProps();
    updateChrome();
  }
  function updateTools() {
    toolBtns.forEach((b, t) => { b.classList.toggle('on', t === tool); b.classList.toggle('locked', t === tool && sticky); b.setAttribute('aria-pressed', String(t === tool)); });
    root.dataset.tool = tool;
  }
  function updateChrome() {
    const n = fields().length, s = sugs().length;
    status.textContent = `${n} field${n === 1 ? '' : 's'}${selected.size ? ` · ${selected.size} selected` : ''}`;
    undoBtn.disabled = !undo.length; redoBtn.disabled = !redo.length;
    clear(sugBar);
    sugBar.classList.toggle('hidden', !s);
    if (s) {
      sugBar.append(ic('detect', 16), h('span', null, `${s} suggested field${s === 1 ? '' : 's'}`, h('span', { class: 'fd-sughint' }, ' (dashed). Tap or click one to review it, or')),
        h('button', { class: 'primary small', type: 'button', onclick: () => acceptSugs(sugs()) }, ic('check', 14), 'Accept all'),
        h('button', { class: 'ghost small', type: 'button', onclick: () => rejectSugs(sugs()) }, ic('x', 14), 'Discard all'));
    }
    updateTools();
  }

  // ---------- Properties panel ----------
  function row(label: string, control: HTMLElement, hint?: HTMLElement | null) {
    return h('label', { class: 'fd-row' }, h('span', { class: 'fd-lbl' }, label), control, hint ?? null);
  }
  function renderProps() {
    clear(props);
    const list = sel();
    props.classList.toggle('open', list.length > 0);
    root.classList.toggle('has-sel', list.length > 0);
    if (!list.length) {
      props.append(h('div', { class: 'fd-empty' },
        h('p', null, h('b', null, 'No field selected.')),
        h('p', null, coarse ? 'Pick a field type above, then tap where it should go.' : 'Pick a field type above, then drag a box on the page (or click for a default size).'),
        h('p', null, 'Detect fields finds underlines (____), empty boxes, “Name:” labels with space after them and blank table cells.'),
        h('p', { class: 'fd-muted' }, `${fields().length} field${fields().length === 1 ? '' : 's'} on ${pages.length} page${pages.length === 1 ? '' : 's'}.`)));
      return;
    }
    if (list.length > 1) { renderMultiProps(list); return; }
    const f = list[0];
    let editSnap: string | null = null;
    const begin = () => { if (editSnap == null) editSnap = state(); };
    const commit = () => { if (editSnap != null && editSnap !== state()) snapshot(editSnap); editSnap = null; updateChrome(); };
    /** Apply a change to this field (and, for shared properties, to all widgets of the same field). */
    const apply = (fn: (x: Item) => void, shared = true) => {
      begin();
      for (const x of shared ? sameGroup(f) : [f]) fn(x);
      for (const x of shared ? sameGroup(f) : [f]) { const old = els.get(x.id); if (old) { const n = fieldEl(x); old.replaceWith(n); els.set(x.id, n); } }
    };
    const input = (val: string, onInput: (v: string) => void, attrs: Record<string, unknown> = {}) => {
      const i = h('input', { type: 'text', value: val, ...attrs }) as HTMLInputElement;
      i.addEventListener('input', () => onInput(i.value));
      i.addEventListener('change', commit);
      return i;
    };
    const num = (val: number, onInput: (v: number) => void, attrs: Record<string, unknown> = {}) => {
      const i = h('input', { type: 'number', value: String(val), inputmode: 'decimal', ...attrs }) as HTMLInputElement;
      i.addEventListener('input', () => { const v = Number(i.value); if (Number.isFinite(v)) onInput(v); });
      i.addEventListener('change', () => { commit(); renderProps(); });
      return i;
    };
    const check = (label: string, val: boolean, onChange: (v: boolean) => void) => {
      const c = h('input', { type: 'checkbox', checked: val }) as HTMLInputElement;
      c.addEventListener('change', () => { onChange(c.checked); commit(); });
      return h('label', { class: 'fd-check' }, c, h('span', null, label));
    };
    const select = (val: string, options: [string, string][], onChange: (v: string) => void) => {
      const s = h('select', null, ...options.map(([v, l]) => h('option', { value: v, selected: v === val }, l))) as HTMLSelectElement;
      s.addEventListener('change', () => { onChange(s.value); commit(); });
      return s;
    };

    const nameHint = h('span', { class: 'fd-hint' });
    const checkName = (v: string) => {
      const clash = items.filter((x) => x.name === v.trim() && !sameGroup(f).includes(x));
      nameHint.textContent = !v.trim() ? 'A name is required.' : clash.some((x) => x.type !== f.type) || (clash.length && f.type === 'radio')
        ? 'Another field uses this name — it will be renamed on save.' : clash.length ? 'Shares its value with another field of the same name.' : '';
      nameHint.classList.toggle('warn', !!nameHint.textContent);
    };
    const nameInput = input(f.name, (v) => { checkName(v); if (v.trim()) apply((x) => { x.name = v.trim(); }); }, { spellcheck: false, autocomplete: 'off' });
    nameInput.addEventListener('blur', () => { if (!nameInput.value.trim()) { nameInput.value = f.name; checkName(f.name); } });
    checkName(f.name);

    const head = h('div', { class: 'fd-phead' },
      h('span', { class: 'fd-ptype' }, ic(f.type, 16), f.sug ? `Suggested ${TYPE_LABEL[f.type].toLowerCase()}` : TYPE_LABEL[f.type]),
      h('span', { class: 'fd-pacts' },
        h('button', { class: 'fd-act', type: 'button', title: `Duplicate (${modKey}+D)`, 'aria-label': 'Duplicate', onclick: () => duplicate() }, ic('copy', 16)),
        h('button', { class: 'fd-act danger', type: 'button', title: 'Delete (Del)', 'aria-label': 'Delete', onclick: () => removeSel() }, ic('trash', 16)),
        h('button', { class: 'fd-act fd-pclose', type: 'button', title: 'Done', 'aria-label': 'Done', onclick: () => { selected.clear(); renderAll(); } }, ic('x', 16))));
    props.append(head);
    if (f.sug) {
      props.append(h('div', { class: 'fd-sugbox' }, h('span', null, `Found from ${f.sug}.`),
        h('button', { class: 'primary small', type: 'button', onclick: () => acceptSugs([f]) }, ic('check', 14), 'Accept'),
        h('button', { class: 'ghost small', type: 'button', onclick: () => rejectSugs([f]) }, ic('x', 14), 'Discard')));
    }
    const body = h('div', { class: 'fd-pbody' });
    props.append(body);
    body.append(
      row('Type', select(f.type, (Object.keys(TYPE_LABEL) as FieldType[]).map((t) => [t, TYPE_LABEL[t]]), (v) => {
        begin();
        const t = v as FieldType;
        for (const x of sameGroup(f)) {
          x.type = t;
          if ((t === 'dropdown' || t === 'list') && !x.options.length) x.options = ['Option 1', 'Option 2', 'Option 3'];
          if (t === 'radio' && (!x.exportValue || x.exportValue === 'Yes')) x.exportValue = 'Option 1';
          if ((t === 'checkbox' || t === 'radio') && x.rect.w > 30) { const s = Math.min(x.rect.h, 16); x.rect = { x: x.rect.x, y: x.rect.y + (x.rect.h - s) / 2, w: s, h: s }; }
        }
        commit(); renderAll();
      })),
      row(f.type === 'radio' ? 'Group name' : 'Name', nameInput, nameHint),
      row('Tooltip', input(f.tooltip, (v) => apply((x) => { x.tooltip = v; }), { placeholder: 'Shown when hovering the field' })),
      h('div', { class: 'fd-checks' },
        check('Required', f.required, (v) => apply((x) => { x.required = v; })),
        check('Read-only', f.readOnly, (v) => apply((x) => { x.readOnly = v; }))));

    if (f.type === 'text' || f.type === 'date') {
      if (f.type === 'text') body.append(h('div', { class: 'fd-checks' }, check('Multi-line', f.multiline, (v) => apply((x) => { x.multiline = v; }))));
      if (f.type === 'date') body.append(row('Date format', select(f.dateFormat, DATE_FORMATS.map((d) => [d, d]), (v) => apply((x) => { x.dateFormat = v; }))));
      const ali = h('div', { class: 'fd-seg', role: 'group', 'aria-label': 'Alignment' }, ...(['left', 'center', 'right'] as const).map((a) =>
        h('button', { type: 'button', class: f.align === a ? 'on' : '', 'aria-pressed': String(f.align === a), onclick: () => { apply((x) => { x.align = a; }); commit(); renderProps(); } }, a[0].toUpperCase() + a.slice(1))));
      body.append(
        h('div', { class: 'fd-grid2' },
          row('Font size', num(f.fontSize, (v) => apply((x) => { x.fontSize = clamp(v, 0, 72); }), { min: '0', max: '72', step: '1', title: '0 = auto' }), h('span', { class: 'fd-hint' }, '0 = auto')),
          row('Max length', num(f.maxLength, (v) => apply((x) => { x.maxLength = Math.max(0, Math.round(v)); }), { min: '0', step: '1' }), h('span', { class: 'fd-hint' }, '0 = no limit'))),
        row('Alignment', ali),
        row('Default value', input(f.defaultValue, (v) => apply((x) => { x.defaultValue = v; }), { placeholder: f.type === 'date' ? f.dateFormat : '' })));
    }
    if (f.type === 'checkbox') {
      body.append(row('Export value', input(f.exportValue, (v) => apply((x) => { x.exportValue = v; }), { placeholder: 'Yes' })),
        h('div', { class: 'fd-checks' }, check('Checked by default', f.checked, (v) => apply((x) => { x.checked = v; }))));
    }
    if (f.type === 'radio') {
      const group = sameGroup(f);
      body.append(
        row('This option’s value', input(f.exportValue, (v) => apply((x) => { x.exportValue = v; }, false))),
        h('div', { class: 'fd-checks' }, check('Selected by default', f.checked, (v) => {
          begin();
          for (const x of group) x.checked = false;
          f.checked = v;
          renderFields();
        })),
        h('p', { class: 'fd-muted' }, `${group.length} option${group.length === 1 ? '' : 's'} in this group: ${group.map((x) => x.exportValue).join(', ')}`),
        h('button', { class: 'ghost small', type: 'button', onclick: () => { setTool('radio'); toast(coarse ? 'Tap where the next option goes.' : 'Click or drag where the next option goes.', 'info', 2500); } }, ic('plus', 14), 'Add option to group'));
    }
    if (f.type === 'dropdown' || f.type === 'list') {
      const ta = h('textarea', { rows: '5', spellcheck: false }, f.options.join('\n')) as HTMLTextAreaElement;
      ta.addEventListener('input', () => apply((x) => { x.options = ta.value.split('\n').map((s) => s.trim()).filter(Boolean); }));
      ta.addEventListener('change', () => { commit(); renderProps(); });
      body.append(row('Options (one per line)', ta));
      if (f.type === 'dropdown') {
        body.append(h('div', { class: 'fd-checks' }, check('Allow typing a custom value', f.editable, (v) => apply((x) => { x.editable = v; }))),
          row('Default', select(f.defaultValue, [['', '(none)'], ...f.options.map((o): [string, string] => [o, o])], (v) => apply((x) => { x.defaultValue = v; }))));
      } else {
        body.append(h('div', { class: 'fd-checks' }, check('Allow selecting several', f.multiSelect, (v) => apply((x) => { x.multiSelect = v; }))),
          row('Default', select(f.defaultValue.split('\n')[0] ?? '', [['', '(none)'], ...f.options.map((o): [string, string] => [o, o])], (v) => apply((x) => { x.defaultValue = v; }))));
      }
      body.append(row('Font size', num(f.fontSize, (v) => apply((x) => { x.fontSize = clamp(v, 0, 72); }), { min: '0', max: '72' }), h('span', { class: 'fd-hint' }, '0 = auto')));
    }
    if (f.type === 'signature') body.append(h('p', { class: 'fd-muted' }, 'An empty signature field: people can sign it with a digital ID or by drawing in their PDF app.'));

    const ps = pageSize(f.page);
    const geo = (k: keyof Rect, max: number) => num(r1(f.rect[k]), (v) => {
      begin();
      const r = { ...f.rect, [k]: v };
      r.w = clamp(r.w, minSize(f.type), ps.width); r.h = clamp(r.h, minSize(f.type), ps.height);
      r.x = clamp(r.x, 0, ps.width - r.w); r.y = clamp(r.y, 0, ps.height - r.h);
      f.rect = r;
      const el = els.get(f.id); if (el) place(el, f);
    }, { step: '0.5', min: '0', max: String(Math.round(max)) });
    body.append(h('details', { class: 'fd-geo', open: !coarse },
      h('summary', null, `Position (page ${f.page + 1}, points)`),
      h('div', { class: 'fd-grid4' }, row('X', geo('x', ps.width)), row('Y', geo('y', ps.height)), row('W', geo('w', ps.width)), row('H', geo('h', ps.height)))));
  }

  function renderMultiProps(list: Item[]) {
    const act = (icon: string, label: string, fn: () => void) => h('button', { class: 'fd-act', type: 'button', title: label, 'aria-label': label, onclick: fn }, ic(icon, 17));
    const anchor = list[0];
    const align = (fn: (x: Item) => void) => { snapshot(); for (const x of list) if (x.page === anchor.page) fn(x); renderAll(); };
    const allReq = list.every((x) => x.required);
    const nSug = list.filter((x) => x.sug).length;
    props.append(
      h('div', { class: 'fd-phead' }, h('span', { class: 'fd-ptype' }, `${list.length} fields selected`),
        h('span', { class: 'fd-pacts' },
          act('copy', `Duplicate (${modKey}+D)`, duplicate),
          h('button', { class: 'fd-act danger', type: 'button', title: 'Delete', 'aria-label': 'Delete', onclick: () => removeSel() }, ic('trash', 16)),
          h('button', { class: 'fd-act fd-pclose', type: 'button', title: 'Done', 'aria-label': 'Done', onclick: () => { selected.clear(); renderAll(); } }, ic('x', 16)))),
      nSug ? h('div', { class: 'fd-sugbox' }, h('span', null, `${nSug} suggested`),
        h('button', { class: 'primary small', type: 'button', onclick: () => acceptSugs(list.filter((x) => x.sug)) }, ic('check', 14), 'Accept'),
        h('button', { class: 'ghost small', type: 'button', onclick: () => rejectSugs(list.filter((x) => x.sug)) }, ic('x', 14), 'Discard')) : '',
      h('div', { class: 'fd-pbody' },
        h('p', { class: 'fd-muted' }, 'Align to the first selected field:'),
        h('div', { class: 'fd-alignrow' },
          act('alignL', 'Align left edges', () => align((x) => { x.rect.x = anchor.rect.x; })),
          act('alignR', 'Align right edges', () => align((x) => { x.rect.x = anchor.rect.x + anchor.rect.w - x.rect.w; })),
          act('alignT', 'Align top edges', () => align((x) => { x.rect.y = anchor.rect.y; })),
          act('alignB', 'Align bottom edges', () => align((x) => { x.rect.y = anchor.rect.y + anchor.rect.h - x.rect.h; })),
          act('sameW', 'Same width', () => align((x) => { x.rect.w = anchor.rect.w; })),
          act('sameH', 'Same height', () => align((x) => { x.rect.h = anchor.rect.h; }))),
        h('label', { class: 'fd-check' }, h('input', { type: 'checkbox', checked: allReq, onchange: (e: Event) => { snapshot(); const v = (e.target as HTMLInputElement).checked; list.forEach((x) => { x.required = v; }); renderAll(); } }), h('span', null, 'Required'))));
  }

  // ---------- Operations ----------
  function setTool(t: Tool) {
    if (t !== tool) sticky = false;
    tool = t;
    updateTools();
  }

  function autoName(type: FieldType, page: number, rect: Rect, except?: Item): { name: string; label: string } {
    const runs = runsNow.get(page) ?? [];
    const label = cleanLabel(nearbyLabel(rect, runs, type === 'checkbox' || type === 'radio' ? 'right' : 'left'));
    const base = type === 'radio' ? 'Choice' : label || (type === 'text' ? 'Text' : TYPE_LABEL[type]);
    return { name: uniqueName(base, takenNames(except)), label };
  }

  function addField(type: FieldType, page: number, rect: Rect) {
    const prev = state();
    const ps = pageSize(page);
    const r = { x: clamp(rect.x, 0, ps.width - rect.w), y: clamp(rect.y, 0, ps.height - rect.h), w: Math.min(rect.w, ps.width), h: Math.min(rect.h, ps.height) };
    const { name, label } = autoName(type, page, r);
    const f: Item = newField(type, page, r, name);
    if (type === 'text' && r.h > 34) f.multiline = true;
    if (type === 'radio') {
      const cur = sel()[0];
      if (selected.size === 1 && cur?.type === 'radio' && !cur.sug) {
        f.name = cur.name;
        const used = new Set(sameGroup(cur).map((x) => x.exportValue));
        f.exportValue = label && !used.has(label) ? label : nextOption(used);
      } else {
        f.exportValue = label || 'Option 1';
      }
    }
    if (type === 'checkbox' && label) f.exportValue = 'Yes';
    snapshot(prev);
    items.push(f);
    selected.clear(); selected.add(f.id);
    if (!sticky) tool = 'select';
    renderAll();
    return f;
  }

  function removeSel() {
    if (!selected.size) return;
    snapshot();
    items = items.filter((x) => !selected.has(x.id));
    selected.clear();
    renderAll();
  }

  function duplicate() {
    const list = sel();
    if (!list.length) return;
    snapshot();
    selected.clear();
    for (const f of list) {
      const ps = pageSize(f.page);
      const off = 10;
      const rect = { ...f.rect, x: clamp(f.rect.x + off, 0, ps.width - f.rect.w), y: clamp(f.rect.y + off, 0, ps.height - f.rect.h) };
      const c: Item = { ...f, id: crypto.randomUUID(), rect, options: [...f.options], origin: undefined };
      if (f.type === 'radio') {
        const used = new Set(sameGroup(f).map((x) => x.exportValue));
        c.exportValue = nextOption(used);
        c.checked = false;
      } else c.name = uniqueName(f.name.replace(/\s\d+$/, ''), takenNames());
      items.push(c);
      selected.add(c.id);
    }
    renderAll();
  }

  function nudge(dx: number, dy: number) {
    const list = sel();
    if (!list.length) return;
    snapshot();
    for (const f of list) {
      const ps = pageSize(f.page);
      f.rect = { ...f.rect, x: clamp(f.rect.x + dx, 0, ps.width - f.rect.w), y: clamp(f.rect.y + dy, 0, ps.height - f.rect.h) };
      const el = els.get(f.id); if (el) place(el, f);
    }
    renderProps();
    updateChrome();
  }

  function acceptSugs(list: Item[]) {
    if (!list.length) return;
    snapshot();
    for (const s of list) {
      const taken = new Set(items.filter((x) => x !== s && !x.sug).map((x) => x.name));
      if (s.type !== 'radio') s.name = uniqueName(s.name, taken);
      delete s.sug;
    }
    renderAll();
    toast(`Added ${list.length} field${list.length === 1 ? '' : 's'}.`, 'ok', 2000);
  }
  function rejectSugs(list: Item[]) {
    if (!list.length) return;
    snapshot();
    const ids = new Set(list.map((x) => x.id));
    items = items.filter((x) => !ids.has(x.id));
    ids.forEach((id) => selected.delete(id));
    renderAll();
  }

  function doUndo() { if (!undo.length) return; redo.push(state()); items = JSON.parse(undo.pop()!); renderAll(); }
  function doRedo() { if (!redo.length) return; undo.push(state()); items = JSON.parse(redo.pop()!); renderAll(); }

  // ---------- Detect ----------
  async function pageBitmap(i: number) {
    const p = pages[i];
    const scale = 2;
    const blob = await engine.renderPage(doc!, p, { scaleFactor: scale, dpr: 1, withAnnotations: false, imageType: 'image/png' }).toPromise();
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    return { data: ctx.getImageData(0, 0, c.width, c.height).data, width: c.width, height: c.height, scale: c.width / p.size.width };
  }

  async function runDetect() {
    if (!doc || busy) return;
    busy = true;
    detectBtn.disabled = true;
    const label = detectBtn.querySelector('span')!;
    const prev = state();
    let added = 0;
    try {
      // drop old suggestions first so re-running doesn't stack
      items = items.filter((x) => !x.sug);
      for (let i = 0; i < pages.length && !closed; i++) {
        label.textContent = pages.length > 1 ? `Detecting ${i + 1}/${pages.length}…` : 'Detecting…';
        const runs = await primeRuns(i);
        let bmp = null;
        try { bmp = await pageBitmap(i); } catch (e) { console.warn('bitmap', e); }
        const existing = items.filter((x) => x.page === i).map((x) => x.rect);
        const found = detectFields(pages[i].size, runs, bmp, existing);
        for (const s of found) {
          const base = s.label ? cleanLabel(s.label) : '';
          const f: Item = newField(s.type, i, s.rect, uniqueName(base || (s.type === 'text' ? 'Text' : TYPE_LABEL[s.type]), takenNames()));
          f.sug = s.source;
          if (s.multiline) f.multiline = true;
          items.push(f);
          added++;
        }
      }
      if (closed) return;
      if (added || prev !== state()) snapshot(prev);
      selected.clear();
      renderAll();
      toast(added ? `Found ${added} possible field${added === 1 ? '' : 's'} — accept or discard them.` : 'No new fields found. Place them by hand with the tools above.', added ? 'ok' : 'info');
      const first = items.find((x) => x.sug);
      if (first) els.get(first.id)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } catch (e) {
      console.error(e);
      toast(`Detection failed: ${(e as Error).message ?? e}`, 'error');
    } finally {
      busy = false;
      detectBtn.disabled = false;
      label.textContent = 'Detect fields';
    }
  }

  // ---------- Pointer interaction ----------
  type Drag =
    | { kind: 'draw'; page: number; x0: number; y0: number; ghost: HTMLElement; moved: boolean }
    | { kind: 'move'; page: number; x0: number; y0: number; start: Map<string, Rect>; prev: string; moved: boolean }
    | { kind: 'resize'; page: number; id: string; dir: HandleDir; x0: number; y0: number; start: Rect; prev: string; moved: boolean }
    | { kind: 'marquee'; page: number; x0: number; y0: number; box: HTMLElement; add: boolean; base: Set<string> }
    | { kind: 'tap'; cx: number; cy: number; t: number; action: () => void };
  let drag: Drag | null = null;
  let pointerId = -1;
  const guides: HTMLElement[] = [];

  function ptIn(page: number, e: PointerEvent) {
    const r = layers[page].getBoundingClientRect();
    const ps = pageSize(page);
    return { x: ((e.clientX - r.left) / r.width) * ps.width, y: ((e.clientY - r.top) / r.height) * ps.height };
  }
  const layerOf = (t: EventTarget | null) => (t as HTMLElement | null)?.closest?.('.fd-layer') as HTMLElement | null;

  pagesEl.addEventListener('pointerdown', (e) => {
    if (drag || e.button > 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('.fd-sugacts')) return;      // buttons handle their own click
    const layer = layerOf(target);
    if (!layer) { if (tool === 'select' && !e.shiftKey) { selected.clear(); renderAll(); } return; }
    const page = Number(layer.dataset.page);
    const p = ptIn(page, e);
    const touch = e.pointerType === 'touch';
    const handle = target.closest<HTMLElement>('.fd-h');
    const fe = target.closest<HTMLElement>('.fd-field');

    if (handle && fe) {
      const f = byId(fe.dataset.id!)!;
      drag = { kind: 'resize', page, id: f.id, dir: handle.dataset.h as HandleDir, x0: p.x, y0: p.y, start: { ...f.rect }, prev: state(), moved: false };
    } else if (fe && tool === 'select') {
      const id = fe.dataset.id!;
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        selected.has(id) ? selected.delete(id) : selected.add(id);
        renderAll();
        if (!selected.has(id)) return;
      } else if (!selected.has(id)) {
        if (touch) {   // let the page scroll; a tap selects
          drag = { kind: 'tap', cx: e.clientX, cy: e.clientY, t: Date.now(), action: () => { selected.clear(); selected.add(id); renderAll(); } };
          return;
        }
        selected.clear(); selected.add(id); renderAll();
      }
      const start = new Map(sel().map((x) => [x.id, { ...x.rect }]));
      drag = { kind: 'move', page, x0: p.x, y0: p.y, start, prev: state(), moved: false };
    } else if (tool !== 'select') {
      const t = tool;
      if (touch) {
        drag = { kind: 'tap', cx: e.clientX, cy: e.clientY, t: Date.now(), action: () => { const d = defaultSize(t); addField(t, page, { x: p.x - (t === 'checkbox' || t === 'radio' ? d.w / 2 : 4), y: p.y - d.h / 2, ...d }); } };
        return;
      }
      const ghost = h('div', { class: `fd-ghost t-${t}` });
      layer.append(ghost);
      drag = { kind: 'draw', page, x0: p.x, y0: p.y, ghost, moved: false };
    } else {
      if (touch) {
        drag = { kind: 'tap', cx: e.clientX, cy: e.clientY, t: Date.now(), action: () => { if (selected.size) { selected.clear(); renderAll(); } } };
        return;
      }
      const box = h('div', { class: 'fd-marquee' });
      layer.append(box);
      const add = e.shiftKey || e.ctrlKey || e.metaKey;
      if (!add && selected.size) { selected.clear(); renderAll(); }
      drag = { kind: 'marquee', page, x0: p.x, y0: p.y, box, add, base: new Set(selected) };
    }
    pointerId = e.pointerId;
    try { pagesEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    e.preventDefault();
  });

  pagesEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('.fd-sugacts button');
    if (!b) return;
    const f = byId(b.closest<HTMLElement>('.fd-field')!.dataset.id!);
    if (!f) return;
    b.dataset.act === 'accept' ? acceptSugs([f]) : rejectSugs([f]);
  });

  function snapTargets(page: number, exclude: Set<string>) {
    const xs: number[] = [], ys: number[] = [];
    for (const f of items) {
      if (f.page !== page || exclude.has(f.id)) continue;
      xs.push(f.rect.x, f.rect.x + f.rect.w, f.rect.x + f.rect.w / 2);
      ys.push(f.rect.y, f.rect.y + f.rect.h, f.rect.y + f.rect.h / 2);
    }
    return { xs, ys };
  }
  /** Best snap offset for any of `edges` to any of `targets` within the threshold. */
  function snap1(edges: number[], targets: number[], thr: number): { d: number; at: number } | null {
    let best: { d: number; at: number } | null = null;
    for (const e of edges) for (const t of targets) {
      const d = t - e;
      if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: t };
    }
    return best;
  }
  function showGuides(page: number, gx: number | null, gy: number | null) {
    guides.forEach((g) => g.remove()); guides.length = 0;
    const ps = pageSize(page);
    if (gx != null) { const g = h('div', { class: 'fd-guide v', style: `left:${(gx / ps.width) * 100}%` }); layers[page].append(g); guides.push(g); }
    if (gy != null) { const g = h('div', { class: 'fd-guide h', style: `top:${(gy / ps.height) * 100}%` }); layers[page].append(g); guides.push(g); }
  }

  pagesEl.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (drag.kind === 'tap') {
      if (Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy) > 10) drag = null;
      return;
    }
    if (e.pointerId !== pointerId) return;
    const p = ptIn(drag.page, e);
    const ps = pageSize(drag.page);
    p.x = clamp(p.x, 0, ps.width); p.y = clamp(p.y, 0, ps.height);
    const thr = 6 / zoom;
    const noSnap = e.altKey;
    if (drag.kind === 'draw') {
      const r = { x: Math.min(drag.x0, p.x), y: Math.min(drag.y0, p.y), w: Math.abs(p.x - drag.x0), h: Math.abs(p.y - drag.y0) };
      if (r.w * zoom > 4 || r.h * zoom > 4) drag.moved = true;
      drag.ghost.style.cssText = `left:${(r.x / ps.width) * 100}%;top:${(r.y / ps.height) * 100}%;width:${(r.w / ps.width) * 100}%;height:${(r.h / ps.height) * 100}%`;
    } else if (drag.kind === 'marquee') {
      const r = { x: Math.min(drag.x0, p.x), y: Math.min(drag.y0, p.y), w: Math.abs(p.x - drag.x0), h: Math.abs(p.y - drag.y0) };
      drag.box.style.cssText = `left:${(r.x / ps.width) * 100}%;top:${(r.y / ps.height) * 100}%;width:${(r.w / ps.width) * 100}%;height:${(r.h / ps.height) * 100}%`;
      selected.clear(); drag.base.forEach((id) => selected.add(id));
      for (const f of items) if (f.page === drag.page && overlap(f.rect, r) > 0) selected.add(f.id);
      for (const [id, el] of els) el.classList.toggle('sel', selected.has(id));
    } else if (drag.kind === 'move') {
      let dx = p.x - drag.x0, dy = p.y - drag.y0;
      if (!drag.moved && Math.hypot(dx, dy) * zoom < 3) return;
      drag.moved = true;
      // bounding box of the moving fields on this page, for snapping
      const dp = drag.page;
      const own = [...drag.start.entries()].filter(([id]) => byId(id)?.page === dp).map(([, r]) => r);
      let gx: number | null = null, gy: number | null = null;
      if (own.length && !noSnap) {
        const bx = Math.min(...own.map((r) => r.x)) + dx, by = Math.min(...own.map((r) => r.y)) + dy;
        const bw = Math.max(...own.map((r) => r.x + r.w)) - Math.min(...own.map((r) => r.x));
        const bh = Math.max(...own.map((r) => r.y + r.h)) - Math.min(...own.map((r) => r.y));
        const t = snapTargets(drag.page, new Set(drag.start.keys()));
        const sx = snap1([bx, bx + bw, bx + bw / 2], t.xs, thr), sy = snap1([by, by + bh, by + bh / 2], t.ys, thr);
        if (sx) { dx += sx.d; gx = sx.at; }
        if (sy) { dy += sy.d; gy = sy.at; }
      }
      showGuides(drag.page, gx, gy);
      for (const [id, r] of drag.start) {
        const f = byId(id); if (!f) continue;
        const fps = pageSize(f.page);
        f.rect = { ...r, x: clamp(r.x + dx, 0, fps.width - r.w), y: clamp(r.y + dy, 0, fps.height - r.h) };
        const el = els.get(id); if (el) place(el, f);
      }
    } else if (drag.kind === 'resize') {
      const f = byId(drag.id); if (!f) return;
      const s = drag.start, d = drag.dir, mn = minSize(f.type);
      let x0 = s.x, y0 = s.y, x1 = s.x + s.w, y1 = s.y + s.h;
      const t = noSnap ? null : snapTargets(drag.page, new Set([f.id]));
      let gx: number | null = null, gy: number | null = null;
      const sn = (v: number, axis: 'x' | 'y') => {
        if (!t) return v;
        const r = snap1([v], axis === 'x' ? t.xs : t.ys, thr);
        if (r) { if (axis === 'x') gx = r.at; else gy = r.at; return v + r.d; }
        return v;
      };
      if (d.includes('w')) x0 = Math.min(sn(p.x, 'x'), x1 - mn);
      if (d.includes('e')) x1 = Math.max(sn(p.x, 'x'), x0 + mn);
      if (d.includes('n')) y0 = Math.min(sn(p.y, 'y'), y1 - mn);
      if (d.includes('s')) y1 = Math.max(sn(p.y, 'y'), y0 + mn);
      if ((f.type === 'checkbox' || f.type === 'radio') && d.length === 2 && !e.shiftKey) {   // keep square from corners
        const side = Math.max(x1 - x0, y1 - y0);
        if (d.includes('w')) x0 = x1 - side; else x1 = x0 + side;
        if (d.includes('n')) y0 = y1 - side; else y1 = y0 + side;
      }
      f.rect = { x: clamp(x0, 0, ps.width), y: clamp(y0, 0, ps.height), w: Math.min(x1, ps.width) - clamp(x0, 0, ps.width), h: Math.min(y1, ps.height) - clamp(y0, 0, ps.height) };
      drag.moved = true;
      showGuides(drag.page, gx, gy);
      const el = els.get(f.id); if (el) place(el, f);
    }
  });

  function endDrag(e: PointerEvent, cancel = false) {
    if (!drag) return;
    const d = drag;
    drag = null;
    showGuides(0, null, null);
    try { pagesEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    if (d.kind === 'tap') {
      if (!cancel && Math.hypot(e.clientX - d.cx, e.clientY - d.cy) <= 10 && Date.now() - d.t < 700) d.action();
      return;
    }
    if (d.kind === 'draw') {
      d.ghost.remove();
      if (cancel) return;
      const t = tool as FieldType;
      const p = ptIn(d.page, e);
      const ps = pageSize(d.page);
      p.x = clamp(p.x, 0, ps.width); p.y = clamp(p.y, 0, ps.height);
      let r: Rect;
      if (!d.moved) {
        const s = defaultSize(t);
        r = { x: d.x0 - (t === 'checkbox' || t === 'radio' ? s.w / 2 : 2), y: d.y0 - s.h / 2, ...s };
      } else {
        r = { x: Math.min(d.x0, p.x), y: Math.min(d.y0, p.y), w: Math.max(minSize(t), Math.abs(p.x - d.x0)), h: Math.max(minSize(t), Math.abs(p.y - d.y0)) };
      }
      addField(t, d.page, r);
    } else if (d.kind === 'marquee') {
      d.box.remove();
      renderAll();
    } else if (d.kind === 'move' || d.kind === 'resize') {
      if (cancel) { items = JSON.parse(d.prev); renderAll(); return; }
      if (d.moved && d.prev !== state()) { snapshot(d.prev); renderProps(); updateChrome(); }
    }
  }
  pagesEl.addEventListener('pointerup', (e) => endDrag(e));
  pagesEl.addEventListener('pointercancel', (e) => endDrag(e, true));

  // Ctrl/⌘ + wheel zooms
  scroller.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
  }, { passive: false });

  // Two-finger pinch zooms (touch screens)
  let pinch: { d: number; z: number } | null = null;
  const tdist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  scroller.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) { pinch = { d: tdist(e.touches), z: zoom }; if (drag) { drag = null; } }
  }, { passive: true });
  scroller.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const nz = pinch.z * (tdist(e.touches) / pinch.d);
    if (Math.abs(nz - zoom) / zoom > 0.04) setZoom(nz);
  }, { passive: false });
  scroller.addEventListener('touchend', (e) => { if (e.touches.length < 2) pinch = null; });

  // ---------- Keyboard (capture, so the reader's shortcuts don't fire underneath) ----------
  function onKey(e: KeyboardEvent) {
    if (closed) return;
    if (document.querySelector('dialog[open]')) return;
    const typing = (e.target as HTMLElement).closest?.('input, textarea, select');
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (typing) {
      if (e.key === 'Escape') { (e.target as HTMLElement).blur(); e.preventDefault(); }
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (drag && drag.kind !== 'tap') { endDrag(new PointerEvent('pointercancel', { pointerId }), true); return; }
      if (tool !== 'select') { setTool('select'); return; }
      if (selected.size) { selected.clear(); renderAll(); return; }
      close();
      return;
    }
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
    if (mod && k === 'y') { e.preventDefault(); doRedo(); return; }
    if (mod && k === 'd') { e.preventDefault(); duplicate(); return; }
    if (mod && k === 's') { e.preventDefault(); save(); return; }
    if (mod && k === 'a') { e.preventDefault(); items.forEach((x) => selected.add(x.id)); renderAll(); return; }
    if (mod && (k === '=' || k === '+')) { e.preventDefault(); setZoom(zoom * 1.2); return; }
    if (mod && k === '-') { e.preventDefault(); setZoom(zoom / 1.2); return; }
    if (mod) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSel(); return; }
    if (e.key === 'Enter') { const s = sel().filter((x) => x.sug); if (s.length) { e.preventDefault(); acceptSugs(s); } return; }
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[e.key] && selected.size) {
      e.preventDefault();
      const m = e.shiftKey ? 10 : 1;
      nudge(arrows[e.key][0] * m, arrows[e.key][1] * m);
      return;
    }
    const t = TOOLS.find((x) => x.key === e.key);
    if (t) { e.preventDefault(); setTool(t.t); }
  }
  window.addEventListener('keydown', onKey, true);

  // ---------- Save / close ----------
  async function save() {
    if (busy || !doc) return;
    const pendingSugs = sugs().length;
    if (!fields().length && !originals.size) { toast('Add at least one field first (or use Detect fields).', 'warn'); return; }
    if (pendingSugs && !confirm(`${pendingSugs} suggested field${pendingSugs === 1 ? ' has' : 's have'} not been accepted and will be left out. Save anyway?`)) return;
    busy = true;
    root.classList.add('busy');
    const label = saveBtn.querySelector('span')!;
    label.textContent = 'Saving…';
    try {
      // resolve name clashes between different fields
      const list = fields().map((f) => ({ ...f, options: [...f.options] }));
      const owner = new Map<string, { type: FieldType; group: string }>();
      for (const f of list) {
        if (!f.name.trim()) f.name = TYPE_LABEL[f.type];
        const o = owner.get(f.name);
        if (!o) { owner.set(f.name, { type: f.type, group: f.id }); continue; }
        if (o.type !== f.type) {
          const n = uniqueName(f.name, new Set(owner.keys()));
          for (const g of list) if (g.name === f.name && g.type === f.type) g.name = n;
          owner.set(n, { type: f.type, group: f.id });
        }
      }
      const bytes = await saveForm(src.bytes, list, originals, { borders });
      const ok = await opts.onSave(bytes, `${baseName} (form).pdf`);
      if (ok) { initial = state(); teardown(); }
    } catch (e) {
      console.error(e);
      toast(`Could not save the form: ${(e as Error).message ?? e}`, 'error', 7000);
    } finally {
      busy = false;
      root.classList.remove('busy');
      label.textContent = 'Save form';
    }
  }

  function close() {
    if (state() !== initial && !confirm('Discard your form changes?')) return;
    teardown();
  }
  function teardown() {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKey, true);
    io.disconnect();
    imgs.forEach((v) => URL.revokeObjectURL(v.url));
    root.remove();
    document.body.classList.remove('form-designing');
    if (doc) engine.closeDocument(doc).toPromise().catch(() => {});
  }

  updateTools();
  renderProps();
}
