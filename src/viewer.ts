// Continuous-scroll PDF viewer: lazy PDFium rendering, word-level text layer for selection,
// SVG annotation overlays, form-filling layer, drawing tools, move/resize, pinch & marquee zoom.
import {
  isWidgetChecked, PDF_FORM_FIELD_FLAG, PDF_FORM_FIELD_TYPE,
  type PdfDocumentObject, type PdfPageObject, type SearchResult, type PdfGlyphObject, type PdfPageTextRuns,
  type PdfLinkTarget, type PdfAnnotationObject, type PdfWidgetAnnoObject,
} from '@embedpdf/models';
import type { Engine } from './engine';
import { Ann, AnnType, R, RECT_TYPES, MARKUP } from './model';
import { arrowHead, drawAnnotation, drawBookmark, hitTest, onResizeHandle, s, smoothPath, NOTE_SIZE } from './overlay';
import { h, clear } from './ui';

export type Tool = 'select' | 'highlight' | 'ink' | 'note' | 'box' | 'ellipse' | 'line' | 'arrow' | 'polygon'
  | 'text' | 'image' | 'redact' | 'edit' | 'eraser' | 'zoom';
export type Zoom = number | 'width' | 'page';
export type Layout = 'single' | 'spread' | 'book';

export interface TextSel { page: number; start: number; end: number; rects: R[]; text: string }
export type FormValue = string | boolean | number;
export type CreateSpec = Partial<Ann> & { type: AnnType; page: number; rects: R[] };

export interface ViewerHost {
  annotations(): Ann[];
  selectedId(): string | null;
  bookmarks(): { page: number; y: number; title: string }[];
  tool(): Tool;
  color(): string;
  inkWidth(): number;
  pendingImage(): { url: string; w: number; h: number } | null;
  formValue(name: string): FormValue | undefined;
  onFormChange(name: string, value: FormValue): void;
  onCreate(a: CreateSpec, openEditor?: boolean): void;
  onAnnClick(a: Ann, at: { x: number; y: number }): void;
  onEmptyClick(): void;
  onErase(id: string): void;
  onMove(id: string, dx: number, dy: number): void;
  onResize(id: string, r: R): void;
  onEditText(info: { page: number; rect: R; text: string; fontSize: number }): void;
  onPageChange(page: number): void;
  onTextSelected(sel: TextSel[] | null, at: { x: number; y: number }): void;
  onLink(target: PdfLinkTarget): void;
  onLinkHover(target: PdfLinkTarget | null, at: { x: number; y: number }): void;
  onZoomChange(scale: number): void;
}

export interface Geo { runs: PdfPageTextRuns['runs']; glyphs: (PdfGlyphObject | null)[]; chars: string[] }

interface PageView {
  index: number;
  page: PdfPageObject;
  w: number; h: number;              // points
  el: HTMLDivElement;
  img: HTMLImageElement;
  svg: SVGSVGElement;
  textLayer: HTMLDivElement;
  formLayer: HTMLDivElement;
  toolLayer: HTMLDivElement;
  renderedScale: number;
  rendering: number;                 // generation token
  near: boolean;
  textState: 'none' | 'loading' | 'done';
  geo?: Geo;
  geoP?: Promise<Geo>;
  links?: PdfAnnotationObject[];
  widgets?: PdfWidgetAnnoObject[];
}

const GAP = 14;
const MIN_Z = 0.25, MAX_Z = 6;
const MOVABLE: AnnType[] = ['note', 'box', 'ellipse', 'text', 'image', 'redact', 'line', 'arrow', 'polygon', 'ink'];

const measureCtx = document.createElement('canvas').getContext('2d')!;

export class Viewer {
  readonly root: HTMLDivElement;      // scroll container
  private stack: HTMLDivElement;
  private pages: PageView[] = [];
  private io: IntersectionObserver;
  scale = 1;
  zoom: Zoom = 'width';
  layoutMode: Layout = 'single';
  current = 0;
  private searchHits: SearchResult[] = [];
  private searchCurrent = -1;
  private flash: { page: number; rects: R[]; cls: string } | null = null;
  private scrollRaf = 0;
  private ro: ResizeObserver;
  private penSeen = false;
  private footer: HTMLElement | null = null;

  /** An element shown after the last page (e.g. a notebook's “Add page” button). */
  setFooter(el: HTMLElement | null) { this.footer?.remove(); this.footer = el; if (el) this.stack.append(el); }

  constructor(private engine: Engine, private doc: PdfDocumentObject, private host: ViewerHost) {
    this.root = h('div', { class: 'viewer', tabindex: '-1' });
    this.stack = h('div', { class: 'page-stack' });
    this.root.append(this.stack);
    this.io = new IntersectionObserver((entries) => this.onIntersect(entries), { root: this.root, rootMargin: '120% 0px' });
    for (const page of doc.pages) this.pages.push(this.makePage(page));
    this.root.addEventListener('scroll', () => {
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = requestAnimationFrame(() => this.updateCurrent());
    }, { passive: true });
    this.root.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    document.addEventListener('selectionchange', this.onSelectionChange);
    this.root.addEventListener('copy', (e) => this.onCopy(e));
    this.bindPinch();
    let lastW = 0;
    this.ro = new ResizeObserver(() => {
      const w = this.root.clientWidth;
      if (w && w !== lastW && typeof this.zoom === 'string') { lastW = w; this.setZoom(this.zoom); }
    });
  }

  mount(parent: HTMLElement) {
    parent.append(this.root);
    this.ro.observe(this.root);
  }

  destroy() {
    this.io.disconnect();
    this.ro.disconnect();
    document.removeEventListener('selectionchange', this.onSelectionChange);
    for (const p of this.pages) if (p.img.src) URL.revokeObjectURL(p.img.src);
    this.root.remove();
  }

  // ---------- Page construction ----------

  private makePage(page: PdfPageObject): PageView {
    const w = page.size.width, hh = page.size.height;
    const el = h('div', { class: 'page', dataset: { index: String(page.index) } });
    const img = h('img', { class: 'page-img', alt: '', draggable: false });
    img.addEventListener('load', () => el.classList.add('loaded'));
    const svg = s('svg', { class: 'ann-layer', viewBox: `0 0 ${w} ${hh}`, preserveAspectRatio: 'none' });
    const textLayer = h('div', { class: 'text-layer' });
    const formLayer = h('div', { class: 'form-layer' });
    for (const l of [textLayer, formLayer]) { l.style.width = `${w}px`; l.style.height = `${hh}px`; }
    const toolLayer = h('div', { class: 'tool-layer' });
    const label = h('div', { class: 'page-num' }, String(page.index + 1));
    el.append(img, svg, textLayer, formLayer, toolLayer, label);
    const pv: PageView = { index: page.index, page, w, h: hh, el, img, svg, textLayer, formLayer, toolLayer, renderedScale: 0, rendering: 0, near: false, textState: 'none' };
    this.bindPointer(pv);
    this.stack.append(el);
    this.io.observe(el);
    return pv;
  }

  private layout() {
    for (const p of this.pages) {
      p.el.style.width = `${p.w * this.scale}px`;
      p.el.style.height = `${p.h * this.scale}px`;
      p.textLayer.style.transform = `scale(${this.scale})`;
      p.formLayer.style.transform = `scale(${this.scale})`;
    }
    this.stack.style.setProperty('--scale', String(this.scale));
    this.stack.classList.toggle('spread', this.layoutMode !== 'single');
    this.stack.classList.toggle('book', this.layoutMode === 'book');
  }

  setLayout(mode: Layout) {
    const page = this.current;
    this.layoutMode = mode;
    this.layout();
    this.setZoom(this.zoom);
    this.goTo(page);
  }

  pageSize(i: number) { const p = this.pages[i]; return p ? { w: p.w, h: p.h } : null; }

  // ---------- Zoom & navigation ----------

  fitScale(mode: 'width' | 'page'): number {
    const maxW = Math.max(...this.pages.map((p) => p.w));
    const cols = this.layoutMode === 'single' ? 1 : 2;
    const availW = Math.max(200, this.root.clientWidth - 40 - (cols - 1) * GAP);
    const sw = availW / (maxW * cols);
    if (mode === 'width') return Math.min(sw, cols === 1 ? 2.5 : 1.6);
    const cur = this.pages[this.current] ?? this.pages[0];
    return Math.min(sw, (this.root.clientHeight - GAP * 2) / cur.h);
  }

  setZoom(z: Zoom, anchor?: { clientX: number; clientY: number }) {
    const prev = this.scale;
    const next = typeof z === 'number' ? z : this.fitScale(z);
    this.zoom = z;
    const scale = Math.min(MAX_Z, Math.max(MIN_Z, next));
    const rootRect = this.root.getBoundingClientRect();
    const ax = anchor ? anchor.clientX - rootRect.left : this.root.clientWidth / 2;
    const ay = anchor ? anchor.clientY - rootRect.top : 0;
    const docX = (this.root.scrollLeft + ax) / prev;
    const docY = this.root.scrollTop + ay;
    const pageIdx = this.pageAtY(docY);
    const p = this.pages[pageIdx];
    const within = p ? (docY - p.el.offsetTop) / (p.h * prev) : 0;
    this.scale = scale;
    this.layout();
    if (p && prev) {
      this.root.scrollTop = p.el.offsetTop + within * p.h * scale - ay;
      this.root.scrollLeft = docX * scale - ax;
    }
    this.renderNear();
    this.host.onZoomChange(scale);
  }

  zoomBy(f: number, anchor?: { clientX: number; clientY: number }) { this.setZoom(Math.round(this.scale * f * 100) / 100, anchor); }

  /** Zoom so that a page rectangle fills the view. */
  zoomToRect(page: number, r: R) {
    const p = this.pages[page];
    if (!p || r.w < 2 || r.h < 2) return;
    const sc = Math.min((this.root.clientWidth - 40) / r.w, (this.root.clientHeight - 30) / r.h);
    this.setZoom(sc);
    this.root.scrollTop = p.el.offsetTop + r.y * this.scale - 15;
    this.root.scrollLeft = p.el.offsetLeft + r.x * this.scale - 20;
  }

  private onWheel(e: WheelEvent) {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    this.zoomBy(Math.exp(-e.deltaY * 0.0025), e);
  }

  /** Two-finger pinch zoom on touch screens. */
  private bindPinch() {
    const pts = new Map<number, { x: number; y: number }>();
    let start: { d: number; scale: number } | null = null;
    let raf = 0;
    const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    const mid = () => { const [a, b] = [...pts.values()]; return { clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }; };
    this.root.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2) start = { d: dist(), scale: this.scale };
    }, true);
    this.root.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2 && start) {
        e.preventDefault();
        cancelAnimationFrame(raf);
        const target = start.scale * (dist() / start.d);
        const m = mid();
        raf = requestAnimationFrame(() => this.setZoom(Math.round(target * 100) / 100, m));
      }
    }, true);
    const end = (e: PointerEvent) => { pts.delete(e.pointerId); if (pts.size < 2) start = null; };
    this.root.addEventListener('pointerup', end, true);
    this.root.addEventListener('pointercancel', end, true);
  }

  private pageAtY(y: number): number {
    let lo = 0, hi = this.pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pages[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1;
    }
    // in spread layouts two pages share a row: prefer the left one
    while (lo > 0 && this.pages[lo - 1].el.offsetTop === this.pages[lo].el.offsetTop) lo--;
    return lo;
  }

  private updateCurrent() {
    const y = this.root.scrollTop + this.root.clientHeight * 0.35;
    const idx = this.pageAtY(y);
    if (idx !== this.current) { this.current = idx; this.host.onPageChange(idx); }
  }

  /** Scroll so that page `index` is shown, optionally at a y position (points) within it. */
  goTo(index: number, yPt = 0, smooth = false) {
    const p = this.pages[Math.max(0, Math.min(this.pages.length - 1, index))];
    if (!p) return;
    const top = p.el.offsetTop + yPt * this.scale - (yPt ? this.root.clientHeight * 0.3 : GAP / 2);
    this.root.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    this.current = p.index;
    this.host.onPageChange(p.index);
  }

  /** Step by one screen-page (or two in spread layouts). */
  step(d: number) {
    const n = this.layoutMode === 'single' ? 1 : 2;
    this.goTo(this.current + d * n);
  }

  viewState() {
    const p = this.pages[this.current];
    const offset = p ? (this.root.scrollTop - p.el.offsetTop) / (p.h * this.scale) : 0;
    return { page: this.current, offset: Math.max(-0.2, Math.min(1, offset)) };
  }

  restore(page: number, offset: number) {
    const p = this.pages[Math.max(0, Math.min(this.pages.length - 1, page))];
    if (!p) return;
    this.root.scrollTop = p.el.offsetTop + offset * p.h * this.scale;
    this.current = p.index;
    this.host.onPageChange(p.index);
  }

  get pageCount() { return this.pages.length; }

  // ---------- Rendering ----------

  private onIntersect(entries: IntersectionObserverEntry[]) {
    for (const e of entries) {
      const p = this.pages[Number((e.target as HTMLElement).dataset.index)];
      p.near = e.isIntersecting;
      if (p.near) { this.renderPage(p); this.loadText(p); }
      else this.maybeEvict(p);
    }
  }

  private renderNear() { for (const p of this.pages) if (p.near) this.renderPage(p); }

  /** Re-render every page image (e.g. after the document's content changed). */
  rerenderAll() { for (const p of this.pages) p.renderedScale = 0; this.renderNear(); }

  private maybeEvict(p: PageView) {
    if (Math.abs(p.index - this.current) > 8 && p.img.src) {
      URL.revokeObjectURL(p.img.src);
      p.img.removeAttribute('src');
      p.el.classList.remove('loaded');
      p.renderedScale = 0;
    }
  }

  private async renderPage(p: PageView) {
    if (Math.abs(p.renderedScale - this.scale) < 0.001) return;
    const gen = ++p.rendering;
    const scale = this.scale;
    try {
      const blob = await this.engine.renderPage(this.doc, p.page, {
        scaleFactor: scale, dpr: Math.min(window.devicePixelRatio || 1, 2.5), withAnnotations: true, withForms: true, imageType: 'image/webp', imageQuality: 0.92,
      }).toPromise();
      if (gen !== p.rendering || (!p.near && Math.abs(p.index - this.current) > 8)) return;
      const old = p.img.src;
      p.img.src = URL.createObjectURL(blob);
      if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
      p.renderedScale = scale;
    } catch (err) {
      if (gen === p.rendering) console.warn('render failed', p.index, err);
    }
  }

  // ---------- Text geometry ----------

  /** Load (once) the text runs + glyph boxes of a page. */
  ensureGeo(index: number): Promise<Geo> {
    const p = this.pages[index];
    if (p.geo) return Promise.resolve(p.geo);
    if (!p.geoP) {
      p.geoP = Promise.all([
        this.engine.getPageTextRuns(this.doc, p.page).toPromise(),
        this.engine.getPageGlyphs(this.doc, p.page).toPromise(),
      ]).then(([runs, glyphs]) => {
        const chars: string[] = [];
        for (const r of runs.runs) for (let i = 0; i < r.text.length; i++) chars[r.charIndex + i] = r.text[i];
        p.geo = { runs: runs.runs, glyphs: glyphs as (PdfGlyphObject | null)[], chars };
        return p.geo;
      });
      p.geoP.catch(() => { p.geoP = undefined; });
    }
    return p.geoP;
  }

  private async loadText(p: PageView) {
    if (p.textState !== 'none') return;
    p.textState = 'loading';
    try {
      const [, annots, widgets] = await Promise.all([
        this.ensureGeo(p.index),
        this.engine.getPageAnnotations(this.doc, p.page).toPromise().catch(() => [] as PdfAnnotationObject[]),
        this.engine.getPageAnnoWidgets(this.doc, p.page).toPromise().catch(() => [] as PdfWidgetAnnoObject[]),
      ]);
      p.links = annots.filter((a) => a.type === 2);
      p.widgets = widgets;
      this.buildTextLayer(p);
      this.buildFormLayer(p);
      p.textState = 'done';
    } catch (err) {
      console.warn('text load failed', p.index, err);
      p.textState = 'none';
    }
  }

  private buildTextLayer(p: PageView) {
    const { runs, glyphs } = p.geo!;
    const frag = document.createDocumentFragment();
    for (const run of runs) {
      const t = run.text;
      let i = 0;
      const spans: HTMLSpanElement[] = [];
      while (i < t.length) {
        if (/\s/.test(t[i])) { i++; continue; }
        let j = i;
        while (j < t.length && !/\s/.test(t[j])) j++;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let k = i; k < j; k++) {
          const g = glyphs[run.charIndex + k];
          if (!g || g.isEmpty) continue;
          x0 = Math.min(x0, g.origin.x); y0 = Math.min(y0, g.origin.y);
          x1 = Math.max(x1, g.origin.x + g.size.width); y1 = Math.max(y1, g.origin.y + g.size.height);
        }
        let end = j;
        if (j < t.length && t[j] === ' ') end = j + 1;
        if (isFinite(x0)) {
          const word = t.slice(i, j);
          const hgt = Math.max(1, y1 - y0);
          const fs = hgt * 0.82;
          measureCtx.font = `${fs}px sans-serif`;
          const mw = measureCtx.measureText(word).width || 1;
          const span = h('span', { dataset: { ci: String(run.charIndex + i), n: String(end - i) } }, t.slice(i, end));
          span.style.cssText = `left:${x0}px;top:${y0}px;height:${hgt}px;font-size:${fs}px;line-height:${hgt}px;transform:scaleX(${(x1 - x0) / mw})`;
          spans.push(span);
        }
        i = end;
      }
      if (spans.length && /[\r\n]/.test(t)) spans[spans.length - 1].append('\n');
      frag.append(...spans);
    }
    clear(p.textLayer);
    p.textLayer.append(frag, h('div', { class: 'text-end' }));
  }

  /** HTML inputs over the PDF's form fields; values are kept by the host (sidecar). */
  private buildFormLayer(p: PageView) {
    clear(p.formLayer);
    const ws = (p.widgets ?? []).filter((w) => w.field.type !== PDF_FORM_FIELD_TYPE.PUSHBUTTON && w.field.type !== PDF_FORM_FIELD_TYPE.UNKNOWN && !(w.field.flag & PDF_FORM_FIELD_FLAG.READONLY));
    p.el.classList.toggle('has-forms', ws.length > 0);
    for (const w of ws) {
      const f = w.field;
      const r = w.rect;
      const box = h('div', { class: 'form-field', title: f.alternateName || f.name });
      box.style.cssText = `left:${r.origin.x}px;top:${r.origin.y}px;width:${r.size.width}px;height:${r.size.height}px;`;
      const stored = this.host.formValue(f.name);
      const fs = Math.max(6, Math.min(w.fontSize || r.size.height * 0.6, r.size.height * 0.75));
      let el: HTMLElement;
      switch (f.type) {
        case PDF_FORM_FIELD_TYPE.TEXTFIELD: {
          const multi = !!(f.flag & PDF_FORM_FIELD_FLAG.TEXT_MULTIPLINE);
          const inp = (multi ? h('textarea') : h('input', { type: f.flag & PDF_FORM_FIELD_FLAG.TEXT_PASSWORD ? 'password' : 'text' })) as HTMLInputElement;
          inp.value = typeof stored === 'string' ? stored : f.value ?? '';
          if ('maxLen' in f && f.maxLen) inp.maxLength = f.maxLen;
          inp.style.fontSize = `${fs}px`;
          inp.addEventListener('input', () => this.host.onFormChange(f.name, inp.value));
          el = inp;
          break;
        }
        case PDF_FORM_FIELD_TYPE.CHECKBOX: {
          const inp = h('input', { type: 'checkbox' }) as HTMLInputElement;
          inp.checked = typeof stored === 'boolean' ? stored : isWidgetChecked(w);
          inp.addEventListener('change', () => this.host.onFormChange(f.name, inp.checked));
          el = inp;
          break;
        }
        case PDF_FORM_FIELD_TYPE.RADIOBUTTON: {
          const inp = h('input', { type: 'radio', name: `pp-${this.doc.id}-${f.name}` }) as HTMLInputElement;
          const val = w.exportValue ?? '';
          inp.checked = typeof stored === 'string' ? stored === val : isWidgetChecked(w);
          inp.addEventListener('change', () => { if (inp.checked) this.host.onFormChange(f.name, val); });
          el = inp;
          break;
        }
        case PDF_FORM_FIELD_TYPE.COMBOBOX:
        case PDF_FORM_FIELD_TYPE.LISTBOX: {
          const opts = 'options' in f ? f.options : [];
          const sel = h('select', null, ...opts.map((o, i) => h('option', { value: String(i) }, o.label))) as HTMLSelectElement;
          if (f.type === PDF_FORM_FIELD_TYPE.LISTBOX) sel.size = Math.max(2, Math.min(opts.length, Math.floor(r.size.height / (fs * 1.3))));
          sel.selectedIndex = typeof stored === 'number' ? stored : Math.max(f.type === PDF_FORM_FIELD_TYPE.COMBOBOX ? 0 : -1, opts.findIndex((o) => o.isSelected));
          sel.style.fontSize = `${fs}px`;
          sel.addEventListener('change', () => this.host.onFormChange(f.name, sel.selectedIndex));
          el = sel;
          break;
        }
        default:
          continue;
      }
      el.addEventListener('keydown', (e) => e.stopPropagation());
      box.append(el);
      p.formLayer.append(box);
    }
  }

  /** Re-read form values from the host (after undo/restore). */
  refreshForms() { for (const p of this.pages) if (p.widgets) this.buildFormLayer(p); }

  /** Glyph-accurate rectangles (one per line) for chars [start, end). */
  rectsFor(geo: Geo, start: number, end: number): R[] {
    const { runs, glyphs } = geo;
    const out: R[] = [];
    for (const run of runs) {
      const a = Math.max(start, run.charIndex), b = Math.min(end, run.charIndex + run.charCount);
      if (a >= b) continue;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let k = a; k < b; k++) {
        const g = glyphs[k];
        if (!g || g.isEmpty || g.isSpace) continue;
        x0 = Math.min(x0, g.origin.x); x1 = Math.max(x1, g.origin.x + g.size.width);
        y0 = Math.min(y0, g.origin.y); y1 = Math.max(y1, g.origin.y + g.size.height);
      }
      if (!isFinite(x0)) continue;
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev.y - y0) < 2 && Math.abs(prev.h - (y1 - y0)) < 3 && x0 - (prev.x + prev.w) < 12 && x0 >= prev.x) {
        prev.w = Math.max(prev.x + prev.w, x1) - prev.x;
      } else out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    return out;
  }

  textFor(geo: Geo, start: number, end: number): string {
    return cleanText(geo.chars.slice(start, end).map((c) => c ?? '').join(''));
  }

  /**
   * Page text with whitespace collapsed, plus a map from each normalized char to its char index.
   * Used for regex search and re-anchoring quotes.
   */
  normText(geo: Geo): { text: string; map: number[] } {
    let text = ''; const map: number[] = [];
    let lastSpace = true;
    geo.chars.forEach((c, i) => {
      if (c == null) return;
      if (/[\s\u00ad]/.test(c)) {
        if (!lastSpace) { text += ' '; map.push(i); lastSpace = true; }
      } else { text += c; map.push(i); lastSpace = false; }
    });
    return { text, map };
  }

  /** Read the current DOM selection as per-page char ranges. */
  readSelection(): TextSel[] | null {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!this.root.contains(range.commonAncestorContainer)) return null;
    const out: TextSel[] = [];
    for (const p of this.pages) {
      if (p.textState !== 'done' || !range.intersectsNode(p.textLayer)) continue;
      let start = Infinity, end = -Infinity;
      for (const span of p.textLayer.children as HTMLCollectionOf<HTMLElement>) {
        if (span.tagName !== 'SPAN' || !range.intersectsNode(span)) continue;
        const ci = Number(span.dataset.ci), n = Number(span.dataset.n);
        let a = 0, b = n;
        if (span.contains(range.startContainer)) a = range.startContainer.nodeType === Node.TEXT_NODE ? Math.min(range.startOffset, n) : 0;
        if (span.contains(range.endContainer)) b = range.endContainer.nodeType === Node.TEXT_NODE ? Math.min(range.endOffset, n) : n;
        if (b <= a) continue;
        start = Math.min(start, ci + a); end = Math.max(end, ci + b);
      }
      if (end > start) {
        const rects = this.rectsFor(p.geo!, start, end);
        if (rects.length) out.push({ page: p.index, start, end, rects, text: this.textFor(p.geo!, start, end) });
      }
    }
    return out.length ? out : null;
  }

  private selTimer = 0;
  private pointerDown = false;
  private onSelectionChange = () => {
    if (this.pointerDown) return;
    clearTimeout(this.selTimer);
    this.selTimer = window.setTimeout(() => this.emitSelection(), 180);
  };

  private emitSelection(at?: { x: number; y: number }) {
    if (!this.root.isConnected || this.root.offsetParent === null) return;
    const sel = this.readSelection();
    if (!sel) { this.host.onTextSelected(null, { x: 0, y: 0 }); return; }
    if (!at) {
      const r = document.getSelection()!.getRangeAt(0).getClientRects();
      const last = r[r.length - 1];
      at = last ? { x: last.right, y: last.bottom } : { x: innerWidth / 2, y: innerHeight / 2 };
    }
    this.host.onTextSelected(sel, at);
  }

  private onCopy(e: ClipboardEvent) {
    const sel = this.readSelection();
    if (!sel || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', sel.map((s) => s.text).join('\n'));
    e.preventDefault();
  }

  // ---------- Pointer tools ----------

  private toPage(p: PageView, e: { clientX: number; clientY: number }) {
    const r = p.el.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this.scale, y: (e.clientY - r.top) / this.scale };
  }

  private linkAt(p: PageView, pt: { x: number; y: number }) {
    return p.links?.find((l) => pt.x >= l.rect.origin.x && pt.x <= l.rect.origin.x + l.rect.size.width && pt.y >= l.rect.origin.y && pt.y <= l.rect.origin.y + l.rect.size.height) as (PdfAnnotationObject & { target?: PdfLinkTarget }) | undefined;
  }

  private bindPointer(p: PageView) {
    // ----- Select / highlighter: clicks, moving & resizing the selected annotation -----
    let down: { x: number; y: number } | null = null;
    let drag: { id: string; mode: 'move' | 'resize'; start: { x: number; y: number }; g: SVGGElement | null; ghost?: SVGRectElement; orig: R } | null = null;
    let hoverLink: PdfLinkTarget | null = null;

    p.textLayer.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY };
      this.pointerDown = true;
      const selId = this.host.selectedId();
      if (!selId || e.button !== 0) return;
      const a = this.host.annotations().find((x) => x.id === selId && x.page === p.index);
      if (!a || !MOVABLE.includes(a.type) || (a.type === 'redact' && a.quote)) return;
      const pt = this.toPage(p, e);
      const resize = onResizeHandle(a, pt.x, pt.y);
      if (!resize && hitTest([a], p.index, pt.x, pt.y) !== a) return;
      e.preventDefault();
      p.textLayer.setPointerCapture(e.pointerId);
      const g = p.svg.querySelector<SVGGElement>(`g[data-id="${a.id}"]`);
      drag = { id: a.id, mode: resize ? 'resize' : 'move', start: pt, g, orig: { ...a.rects[0] } };
      if (resize) {
        drag.ghost = s('rect', { class: 'resize-ghost', x: a.rects[0].x, y: a.rects[0].y, width: a.rects[0].w, height: a.rects[0].h });
        p.svg.append(drag.ghost);
      }
    });
    p.textLayer.addEventListener('pointermove', (e) => {
      const pt = this.toPage(p, e);
      if (drag) {
        const dx = pt.x - drag.start.x, dy = pt.y - drag.start.y;
        if (drag.mode === 'move') drag.g?.setAttribute('transform', `translate(${dx},${dy})`);
        else if (drag.ghost) {
          drag.ghost.setAttribute('width', String(Math.max(6, drag.orig.w + dx)));
          drag.ghost.setAttribute('height', String(Math.max(6, drag.orig.h + dy)));
        }
        return;
      }
      if (down) return;
      const anns = this.host.annotations();
      const selId = this.host.selectedId();
      const sel = selId ? anns.find((x) => x.id === selId && x.page === p.index) : undefined;
      const onHandle = !!sel && onResizeHandle(sel, pt.x, pt.y);
      const overSel = !!sel && MOVABLE.includes(sel.type) && hitTest([sel], p.index, pt.x, pt.y) === sel;
      const link = this.linkAt(p, pt);
      p.textLayer.classList.toggle('pointer', !!hitTest(anns, p.index, pt.x, pt.y) || !!link);
      p.textLayer.classList.toggle('move', overSel && !onHandle);
      p.textLayer.classList.toggle('resize', onHandle);
      const target = link?.target ?? null;
      if (target !== hoverLink) { hoverLink = target; this.host.onLinkHover(target, { x: e.clientX, y: e.clientY }); }
    });
    // Touch: a long-press that starts a text selection (or a scroll) ends in pointercancel, not pointerup.
    // Without this the viewer would think the finger is still down and never offer the highlight bar.
    p.textLayer.addEventListener('pointercancel', () => {
      this.pointerDown = false; down = null;
      if (drag) { drag.ghost?.remove(); drag.g?.removeAttribute('transform'); drag = null; }
      this.onSelectionChange();
    });
    p.textLayer.addEventListener('pointerleave', () => { if (hoverLink) { hoverLink = null; this.host.onLinkHover(null, { x: 0, y: 0 }); } });
    p.textLayer.addEventListener('pointerup', (e) => {
      this.pointerDown = false;
      const moved = down ? Math.hypot(e.clientX - down.x, e.clientY - down.y) : 99;
      down = null;
      if (drag) {
        const d = drag; drag = null;
        const pt = this.toPage(p, e);
        const dx = pt.x - d.start.x, dy = pt.y - d.start.y;
        d.ghost?.remove();
        if (moved >= 3) {
          if (d.mode === 'move') this.host.onMove(d.id, dx, dy);
          else this.host.onResize(d.id, { ...d.orig, w: Math.max(6, d.orig.w + dx), h: Math.max(6, d.orig.h + dy) });
          return;
        }
        d.g?.removeAttribute('transform');
      }
      const sel = document.getSelection();
      if (moved < 4 && (!sel || sel.isCollapsed)) {
        const pt = this.toPage(p, e);
        const hit = hitTest(this.host.annotations(), p.index, pt.x, pt.y);
        if (hit) { this.host.onAnnClick(hit, { x: e.clientX, y: e.clientY }); return; }
        const link = this.linkAt(p, pt);
        if (link?.target) { this.host.onLink(link.target); return; }
        this.host.onEmptyClick();
        return;
      }
      setTimeout(() => this.emitSelection({ x: e.clientX, y: e.clientY }), 0);
    });

    // ----- Drawing tools on the tool layer -----
    let stroke: number[][] | null = null;
    let press: number[] | null = null;
    let live: SVGElement | null = null;
    let start: { x: number; y: number } | null = null;
    let poly: number[][] | null = null;
    const color = () => this.host.color();
    const finishPoly = () => {
      if (poly && poly.length >= 3) this.host.onCreate({ type: 'polygon', page: p.index, rects: [], pts: poly, width: this.host.inkWidth() });
      poly = null; live?.remove(); live = null;
    };
    p.toolLayer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.pointerType === 'pen') this.penSeen = true;
      if (e.pointerType === 'touch' && this.penSeen && this.host.tool() === 'ink') return; // palm rejection
      const tool = this.host.tool();
      const pt = this.toPage(p, e);
      if (tool === 'polygon') {
        if (!poly) {
          poly = [[r1(pt.x), r1(pt.y)]];
          live = s('polyline', { class: 'live', stroke: color(), fill: 'none', 'stroke-width': this.host.inkWidth() });
          p.svg.append(live);
        } else {
          const [fx, fy] = poly[0];
          if (poly.length >= 3 && Math.hypot(pt.x - fx, pt.y - fy) < 8 / this.scale + 2) { finishPoly(); return; }
          poly.push([r1(pt.x), r1(pt.y)]);
        }
        live?.setAttribute('points', poly.map((q) => q.join(',')).join(' '));
        e.preventDefault();
        return;
      }
      p.toolLayer.setPointerCapture(e.pointerId);
      if (tool === 'ink') {
        stroke = [[r1(pt.x), r1(pt.y)]];
        press = e.pointerType === 'pen' ? [e.pressure || 0.5] : null;
        live = s('path', { class: 'live', stroke: color(), 'stroke-width': this.host.inkWidth(), fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
        p.svg.append(live);
      } else if (tool === 'box' || tool === 'redact' || tool === 'zoom' || tool === 'ellipse' || tool === 'text' || tool === 'image') {
        start = pt;
        live = tool === 'ellipse' ? s('ellipse', { class: 'live', stroke: color(), fill: 'none', 'stroke-width': this.host.inkWidth() })
          : s('rect', { class: `live ${tool === 'redact' ? 'redact-mark' : tool === 'zoom' ? 'zoom-rect' : ''}`, x: pt.x, y: pt.y, width: 0, height: 0, stroke: color(), fill: color(), 'fill-opacity': tool === 'box' ? 0.1 : 0, 'stroke-width': tool === 'box' ? 2 : 1 });
        p.svg.append(live);
      } else if (tool === 'line' || tool === 'arrow') {
        start = pt;
        live = s('path', { class: 'live', stroke: color(), fill: 'none', 'stroke-width': this.host.inkWidth(), 'stroke-linecap': 'round' });
        p.svg.append(live);
      } else if (tool === 'note') {
        this.host.onCreate({ type: 'note', page: p.index, rects: [{ x: pt.x - NOTE_SIZE / 2, y: pt.y - NOTE_SIZE / 2, w: NOTE_SIZE, h: NOTE_SIZE }] }, true);
      } else if (tool === 'eraser') {
        start = pt;
        this.erase(p, pt);
      } else if (tool === 'edit') {
        this.editAt(p, pt);
      }
      e.preventDefault();
    });
    p.toolLayer.addEventListener('dblclick', (e) => { if (this.host.tool() === 'polygon' && poly) { poly.pop(); finishPoly(); e.preventDefault(); } });
    p.toolLayer.addEventListener('pointermove', (e) => {
      const tool = this.host.tool();
      const pt = this.toPage(p, e);
      if (tool === 'polygon' && poly && live) {
        live.setAttribute('points', [...poly, [pt.x, pt.y]].map((q) => q.join(',')).join(' '));
        return;
      }
      if (tool === 'eraser' && start) { this.erase(p, pt); return; }
      if (!live) return;
      if (stroke) {
        const evs = e.getCoalescedEvents?.() ?? [e];
        for (const ce of evs) {
          const q = this.toPage(p, ce);
          const last = stroke[stroke.length - 1];
          if (Math.hypot(q.x - last[0], q.y - last[1]) > 0.6 / this.scale) { stroke.push([r1(q.x), r1(q.y)]); press?.push(ce.pressure || 0.5); }
        }
        live.setAttribute('d', smoothPath(stroke));
      } else if (start && (tool === 'line' || tool === 'arrow')) {
        let d = `M${start.x},${start.y} L${pt.x},${pt.y}`;
        if (tool === 'arrow') d += ' ' + arrowHead(start.x, start.y, pt.x, pt.y, this.host.inkWidth());
        live.setAttribute('d', d);
      } else if (start) {
        const x = Math.min(start.x, pt.x), y = Math.min(start.y, pt.y), w = Math.abs(pt.x - start.x), hh = Math.abs(pt.y - start.y);
        if (tool === 'ellipse') { live.setAttribute('cx', String(x + w / 2)); live.setAttribute('cy', String(y + hh / 2)); live.setAttribute('rx', String(w / 2)); live.setAttribute('ry', String(hh / 2)); }
        else { live.setAttribute('x', String(x)); live.setAttribute('y', String(y)); live.setAttribute('width', String(w)); live.setAttribute('height', String(hh)); }
      }
    });
    const finish = (e: PointerEvent) => {
      const tool = this.host.tool();
      if (tool === 'polygon') return;
      const pt = this.toPage(p, e);
      if (stroke && stroke.length) {
        const keep = simplifyIdx(stroke, press ? 0.15 : 0.35);
        this.host.onCreate({ type: 'ink', page: p.index, rects: [], ink: [keep.map((i) => stroke![i])], pressure: press ? [keep.map((i) => r2(press![i]))] : undefined, width: this.host.inkWidth() });
      } else if (start) {
        const r = { x: Math.min(start.x, pt.x), y: Math.min(start.y, pt.y), w: Math.abs(pt.x - start.x), h: Math.abs(pt.y - start.y) };
        const big = r.w > 4 && r.h > 4;
        if (tool === 'box' && big) this.host.onCreate({ type: 'box', page: p.index, rects: [r] }, true);
        else if (tool === 'ellipse' && big) this.host.onCreate({ type: 'ellipse', page: p.index, rects: [r], width: this.host.inkWidth() });
        else if (tool === 'redact' && big) this.host.onCreate({ type: 'redact', page: p.index, rects: [r] });
        else if ((tool === 'line' || tool === 'arrow') && Math.hypot(pt.x - start.x, pt.y - start.y) > 4) {
          this.host.onCreate({ type: tool, page: p.index, rects: [], pts: [[r1(start.x), r1(start.y)], [r1(pt.x), r1(pt.y)]], width: this.host.inkWidth() });
        } else if (tool === 'zoom') {
          if (big) this.zoomToRect(p.index, r);
          else this.zoomBy(e.altKey || e.shiftKey ? 1 / 1.5 : 1.5, e);
        } else if (tool === 'text') {
          const rr = big && r.w > 20 ? r : { x: start.x, y: start.y - 10, w: 180, h: 36 };
          this.host.onCreate({ type: 'text', page: p.index, rects: [rr], text: '', fontSize: 12 }, true);
        } else if (tool === 'image') {
          const img = this.host.pendingImage();
          if (img) {
            let w = img.w, hh = img.h;
            if (big) { const k = Math.min(r.w / w, r.h / hh); w *= k; hh *= k; }
            const x = big ? r.x : start.x - w / 2, y = big ? r.y : start.y - hh / 2;
            this.host.onCreate({ type: 'image', page: p.index, rects: [{ x, y, w, h: hh }], img: img.url });
          }
        }
      }
      live?.remove();
      live = null; stroke = null; press = null; start = null;
    };
    p.toolLayer.addEventListener('pointerup', finish);
    p.toolLayer.addEventListener('pointercancel', () => { live?.remove(); live = null; stroke = null; start = null; });
    this.root.addEventListener('keydown', (e) => {
      if (!poly) return;
      if (e.key === 'Enter') { finishPoly(); e.preventDefault(); }
      if (e.key === 'Escape') { poly = null; live?.remove(); live = null; }
    });
  }

  private async editAt(p: PageView, pt: { x: number; y: number }) {
    const geo = await this.ensureGeo(p.index);
    const inside = (r: PdfPageTextRuns['runs'][number]) => pt.x >= r.rect.origin.x - 2 && pt.x <= r.rect.origin.x + r.rect.size.width + 2 && pt.y >= r.rect.origin.y - 4 && pt.y <= r.rect.origin.y + r.rect.size.height + 4;
    const hit = geo.runs.find(inside);
    if (!hit) { this.host.onEditText({ page: p.index, rect: { x: pt.x, y: pt.y - 8, w: 160, h: 16 }, text: '', fontSize: 11 }); return; }
    // PDFium may split one line into several runs: take every run on the same line that touches its neighbours.
    const cy = (r: typeof hit) => r.rect.origin.y + r.rect.size.height / 2;
    const line = geo.runs.filter((r) => Math.abs(cy(r) - cy(hit)) < hit.rect.size.height * 0.5 && r.text.trim())
      .sort((a, b) => a.rect.origin.x - b.rect.origin.x);
    let lo = line.indexOf(hit), hi = lo;
    const gap = (hit.fontSize || hit.rect.size.height) * 1.5;
    while (lo > 0 && line[lo].rect.origin.x - (line[lo - 1].rect.origin.x + line[lo - 1].rect.size.width) < gap) lo--;
    while (hi < line.length - 1 && line[hi + 1].rect.origin.x - (line[hi].rect.origin.x + line[hi].rect.size.width) < gap) hi++;
    const runs = line.slice(lo, hi + 1);
    const rects = runs.flatMap((r) => this.rectsFor(geo, r.charIndex, r.charIndex + r.charCount));
    const all = rects.length ? rects : runs.map((r) => ({ x: r.rect.origin.x, y: r.rect.origin.y, w: r.rect.size.width, h: r.rect.size.height }));
    const x0 = Math.min(...all.map((r) => r.x)), y0 = Math.min(...all.map((r) => r.y));
    const x1 = Math.max(...all.map((r) => r.x + r.w)), y1 = Math.max(...all.map((r) => r.y + r.h));
    const text = runs.map((r) => r.text.replace(/[\r\n]+$/, '')).join('');
    this.host.onEditText({ page: p.index, rect: { x: x0 - 1, y: y0 - 1, w: x1 - x0 + 2, h: y1 - y0 + 2 }, text, fontSize: hit.fontSize || (y1 - y0) * 0.8 });
  }

  private erase(p: PageView, pt: { x: number; y: number }) {
    const hit = hitTest(this.host.annotations(), p.index, pt.x, pt.y, 4);
    if (hit) this.host.onErase(hit.id);
  }

  // ---------- Overlays ----------

  redrawOverlays(pages?: number[]) {
    const anns = this.host.annotations();
    const sel = this.host.selectedId();
    const bms = this.host.bookmarks();
    const targets = pages ? pages.map((i) => this.pages[i]).filter(Boolean) : this.pages;
    for (const p of targets) {
      const live = p.svg.querySelector('.live');
      clear(p.svg);
      for (const [i, r] of this.searchHits.entries()) {
        if (r.pageIndex !== p.index) continue;
        for (const rr of r.rects) p.svg.append(s('rect', { x: rr.origin.x - 1, y: rr.origin.y - 1, width: rr.size.width + 2, height: rr.size.height + 2, class: i === this.searchCurrent ? 'search-hit current' : 'search-hit', rx: 2 }));
      }
      for (const a of anns) if (a.page === p.index) p.svg.append(drawAnnotation(a, a.id === sel));
      if (this.flash?.page === p.index) for (const r of this.flash.rects) p.svg.append(s('rect', { x: r.x - 1, y: r.y - 1, width: r.w + 2, height: r.h + 2, class: this.flash.cls, rx: 2 }));
      for (const b of bms) if (b.page === p.index) p.svg.append(drawBookmark(b.y, p.w, b.title));
      if (live) p.svg.append(live);
    }
  }

  setSearch(hits: SearchResult[], current: number) {
    const touched = new Set([...this.searchHits.map((r) => r.pageIndex), ...hits.map((r) => r.pageIndex)]);
    this.searchHits = hits;
    this.searchCurrent = current;
    this.redrawOverlays([...touched]);
    const cur = hits[current];
    if (cur) {
      const p = this.pages[cur.pageIndex];
      const r = cur.rects[0];
      const top = p.el.offsetTop + r.origin.y * this.scale;
      const left = p.el.offsetLeft + r.origin.x * this.scale;
      if (top < this.root.scrollTop + 40 || top > this.root.scrollTop + this.root.clientHeight - 60) this.root.scrollTop = top - this.root.clientHeight * 0.35;
      if (left < this.root.scrollLeft || left > this.root.scrollLeft + this.root.clientWidth - 40) this.root.scrollLeft = left - 40;
    }
  }

  /** Temporarily mark rectangles (read-aloud word, deep-link target). */
  setFlash(page: number | null, rects: R[] = [], cls = 'flash', scroll = false) {
    const old = this.flash?.page;
    this.flash = page == null ? null : { page, rects, cls };
    this.redrawOverlays([old, page].filter((x): x is number => x != null));
    if (scroll && page != null && rects[0]) {
      const p = this.pages[page];
      const top = p.el.offsetTop + rects[0].y * this.scale;
      if (top < this.root.scrollTop + 40 || top > this.root.scrollTop + this.root.clientHeight - 60) this.root.scrollTop = top - this.root.clientHeight * 0.35;
    }
  }

  clientPointOf(a: Ann): { x: number; y: number } | null {
    const p = this.pages[a.page];
    if (!p) return null;
    const r = p.el.getBoundingClientRect();
    const last = a.rects[a.rects.length - 1];
    if (!last) return null;
    return { x: r.left + (last.x + last.w / 2) * this.scale, y: r.top + (last.y + last.h) * this.scale };
  }

  scrollToAnn(a: Ann) {
    this.goTo(a.page, a.rects[0]?.y ?? 0, false);
  }

  /** Destination y (points from top) for a link target, if it specifies one. */
  destY(page: number, view: { x: number; y: number } | null): number {
    const p = this.pages[page];
    if (!p || !view || !(view.y > 0) || view.y > p.h + 1) return 0;
    return Math.max(0, p.h - view.y);   // PDF user space (bottom-up) → top-down
  }
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Ramer–Douglas–Peucker simplification; returns kept indices. */
function simplifyIdx(pts: number[][], eps: number): number[] {
  const keep = new Set([0, pts.length - 1]);
  const rec = (a: number, b: number) => {
    let idx = -1, max = 0;
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      const dx = bx - ax, dy = by - ay;
      const d = dx || dy ? Math.abs(dy * px - dx * py + bx * ay - by * ax) / Math.hypot(dx, dy) : Math.hypot(px - ax, py - ay);
      if (d > max) { max = d; idx = i; }
    }
    if (idx > 0 && max > eps) { keep.add(idx); rec(a, idx); rec(idx, b); }
  };
  if (pts.length > 2) rec(0, pts.length - 1);
  return [...keep].sort((x, y) => x - y);
}

/** "Smart copy": join hyphenated line breaks, turn line breaks into spaces, drop control chars. */
export function cleanText(raw: string): string {
  return raw
    .replace(/[\u00ad\u200b\u2060\ufeff\ufffe\uffff]/g, '')
    .replace(/(\w)-\r?\n(\w)/g, '$1$2')
    .replace(/\r?\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export { MARKUP, RECT_TYPES };
