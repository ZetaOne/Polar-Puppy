// Continuous-scroll PDF viewer: lazy PDFium rendering, word-level text layer for selection,
// SVG annotation overlays, and pointer tools (pen, note, area box, eraser).
import type { PdfDocumentObject, PdfPageObject, SearchResult, PdfGlyphObject, PdfPageTextRuns, PdfLinkTarget, PdfAnnotationObject } from '@embedpdf/models';
import type { Engine } from './engine';
import { Ann, AnnType, R } from './model';
import { drawAnnotation, hitTest, s, smoothPath, NOTE_SIZE } from './overlay';
import { h, clear } from './ui';

export type Tool = 'select' | 'highlight' | 'ink' | 'note' | 'box' | 'eraser';
export type Zoom = number | 'width' | 'page';

export interface TextSel { page: number; start: number; end: number; rects: R[]; text: string }

export interface ViewerHost {
  annotations(): Ann[];
  selectedId(): string | null;
  tool(): Tool;
  color(): string;
  inkWidth(): number;
  onCreate(a: { type: AnnType; page: number; rects: R[]; ink?: number[][][]; width?: number; quote?: string }, openEditor?: boolean): void;
  onAnnClick(a: Ann, at: { x: number; y: number }): void;
  onEmptyClick(): void;
  onErase(id: string): void;
  onPageChange(page: number): void;
  onTextSelected(sel: TextSel[] | null, at: { x: number; y: number }): void;
  onLink(target: PdfLinkTarget): void;
  onZoomChange(scale: number): void;
}

interface Geo { runs: PdfPageTextRuns['runs']; glyphs: (PdfGlyphObject | null)[]; chars: string[] }

interface PageView {
  index: number;
  page: PdfPageObject;
  w: number; h: number;              // points
  el: HTMLDivElement;
  img: HTMLImageElement;
  svg: SVGSVGElement;
  textLayer: HTMLDivElement;
  toolLayer: HTMLDivElement;
  renderedScale: number;
  rendering: number;                 // generation token
  near: boolean;
  textState: 'none' | 'loading' | 'done';
  geo?: Geo;
  links?: PdfAnnotationObject[];
}

const GAP = 14;
const MIN_Z = 0.25, MAX_Z = 6;

const measureCtx = document.createElement('canvas').getContext('2d')!;

export class Viewer {
  readonly root: HTMLDivElement;      // scroll container
  private stack: HTMLDivElement;
  private pages: PageView[] = [];
  private io: IntersectionObserver;
  scale = 1;
  zoom: Zoom = 'width';
  current = 0;
  private searchHits: SearchResult[] = [];
  private searchCurrent = -1;
  private scrollRaf = 0;
  private ro: ResizeObserver;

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
    textLayer.style.width = `${w}px`;
    textLayer.style.height = `${hh}px`;
    const toolLayer = h('div', { class: 'tool-layer' });
    const label = h('div', { class: 'page-num' }, String(page.index + 1));
    el.append(img, svg, textLayer, toolLayer, label);
    const pv: PageView = { index: page.index, page, w, h: hh, el, img, svg, textLayer, toolLayer, renderedScale: 0, rendering: 0, near: false, textState: 'none' };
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
    }
    this.stack.style.setProperty('--scale', String(this.scale));
  }

  // ---------- Zoom & navigation ----------

  fitScale(mode: 'width' | 'page'): number {
    const maxW = Math.max(...this.pages.map((p) => p.w));
    const availW = Math.max(200, this.root.clientWidth - 40);
    const sw = availW / maxW;
    if (mode === 'width') return Math.min(sw, 2.5);
    const cur = this.pages[this.current] ?? this.pages[0];
    return Math.min(sw, (this.root.clientHeight - GAP * 2) / cur.h);
  }

  setZoom(z: Zoom, anchor?: { clientX: number; clientY: number }) {
    const prev = this.scale;
    const next = typeof z === 'number' ? z : this.fitScale(z);
    this.zoom = z;
    const scale = Math.min(MAX_Z, Math.max(MIN_Z, next));
    // Keep the point under the anchor (or the viewport top) fixed.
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

  private onWheel(e: WheelEvent) {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    this.zoomBy(Math.exp(-e.deltaY * 0.0025), e);
  }

  private pageAtY(y: number): number {
    let lo = 0, hi = this.pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pages[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1;
    }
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

  /** Position for resume: page + fraction within page. */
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
      if (gen !== p.rendering || !p.near && Math.abs(p.index - this.current) > 8) return;
      const old = p.img.src;
      p.img.src = URL.createObjectURL(blob);
      if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
      p.renderedScale = scale;
    } catch (err) {
      if (gen === p.rendering) console.warn('render failed', p.index, err);
    }
  }

  // ---------- Text layer ----------

  private async loadText(p: PageView) {
    if (p.textState !== 'none') return;
    p.textState = 'loading';
    try {
      const [runs, glyphs, annots] = await Promise.all([
        this.engine.getPageTextRuns(this.doc, p.page).toPromise(),
        this.engine.getPageGlyphs(this.doc, p.page).toPromise(),
        this.engine.getPageAnnotations(this.doc, p.page).toPromise().catch(() => [] as PdfAnnotationObject[]),
      ]);
      const chars: string[] = [];
      for (const r of runs.runs) for (let i = 0; i < r.text.length; i++) chars[r.charIndex + i] = r.text[i];
      p.geo = { runs: runs.runs, glyphs: glyphs as (PdfGlyphObject | null)[], chars };
      p.links = annots.filter((a) => a.type === 2);
      this.buildTextLayer(p);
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
        // word [i, j)
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let k = i; k < j; k++) {
          const g = glyphs[run.charIndex + k];
          if (!g || g.isEmpty) continue;
          x0 = Math.min(x0, g.origin.x); y0 = Math.min(y0, g.origin.y);
          x1 = Math.max(x1, g.origin.x + g.size.width); y1 = Math.max(y1, g.origin.y + g.size.height);
        }
        let end = j;
        if (j < t.length && t[j] === ' ') end = j + 1;  // include one trailing space for natural copy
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

  /** Glyph-accurate rectangles (one per line) for chars [start, end). */
  private rectsFor(p: PageView, start: number, end: number): R[] {
    const { runs, glyphs } = p.geo!;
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
      // merge runs on the same visual line
      if (prev && Math.abs(prev.y - y0) < 2 && Math.abs(prev.h - (y1 - y0)) < 3 && x0 - (prev.x + prev.w) < 12 && x0 >= prev.x) {
        prev.w = Math.max(prev.x + prev.w, x1) - prev.x;
      } else out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    return out;
  }

  private textFor(p: PageView, start: number, end: number): string {
    const raw = p.geo!.chars.slice(start, end).map((c) => c ?? '').join('');
    return cleanText(raw);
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
        const rects = this.rectsFor(p, start, end);
        if (rects.length) out.push({ page: p.index, start, end, rects, text: this.textFor(p, start, end) });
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

  private bindPointer(p: PageView) {
    // Clicks on the text layer (select / highlight tools)
    let down: { x: number; y: number; t: number } | null = null;
    p.textLayer.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; this.pointerDown = true; });
    p.textLayer.addEventListener('pointerup', (e) => {
      this.pointerDown = false;
      const moved = down ? Math.hypot(e.clientX - down.x, e.clientY - down.y) : 99;
      down = null;
      const sel = document.getSelection();
      if (moved < 4 && (!sel || sel.isCollapsed)) {
        const pt = this.toPage(p, e);
        const hit = hitTest(this.host.annotations(), p.index, pt.x, pt.y);
        if (hit) { this.host.onAnnClick(hit, { x: e.clientX, y: e.clientY }); return; }
        const link = p.links?.find((l) => pt.x >= l.rect.origin.x && pt.x <= l.rect.origin.x + l.rect.size.width && pt.y >= l.rect.origin.y && pt.y <= l.rect.origin.y + l.rect.size.height);
        if (link && (link as { target?: PdfLinkTarget }).target) { this.host.onLink((link as { target: PdfLinkTarget }).target); return; }
        this.host.onEmptyClick();
        return;
      }
      setTimeout(() => this.emitSelection({ x: e.clientX, y: e.clientY }), 0);
    });
    p.textLayer.addEventListener('pointermove', (e) => {
      if (down) return;
      const pt = this.toPage(p, e);
      const over = !!hitTest(this.host.annotations(), p.index, pt.x, pt.y) ||
        !!p.links?.some((l) => pt.x >= l.rect.origin.x && pt.x <= l.rect.origin.x + l.rect.size.width && pt.y >= l.rect.origin.y && pt.y <= l.rect.origin.y + l.rect.size.height);
      p.textLayer.classList.toggle('pointer', over);
    });

    // Drawing tools on the tool layer
    let stroke: number[][] | null = null;
    let live: SVGPathElement | SVGRectElement | null = null;
    let start: { x: number; y: number } | null = null;
    p.toolLayer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const tool = this.host.tool();
      const pt = this.toPage(p, e);
      p.toolLayer.setPointerCapture(e.pointerId);
      if (tool === 'ink') {
        stroke = [[r1(pt.x), r1(pt.y)]];
        live = s('path', { class: 'live', stroke: this.host.color(), 'stroke-width': this.host.inkWidth(), fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
        p.svg.append(live);
      } else if (tool === 'box') {
        start = pt;
        live = s('rect', { class: 'live', x: pt.x, y: pt.y, width: 0, height: 0, stroke: this.host.color(), fill: this.host.color(), 'fill-opacity': 0.1, 'stroke-width': 2 });
        p.svg.append(live);
      } else if (tool === 'note') {
        const r = { x: pt.x - NOTE_SIZE / 2, y: pt.y - NOTE_SIZE / 2, w: NOTE_SIZE, h: NOTE_SIZE };
        this.host.onCreate({ type: 'note', page: p.index, rects: [r] }, true);
      } else if (tool === 'eraser') {
        start = pt;
        this.erase(p, pt);
      }
      e.preventDefault();
    });
    p.toolLayer.addEventListener('pointermove', (e) => {
      const tool = this.host.tool();
      if (tool === 'eraser' && start) { this.erase(p, this.toPage(p, e)); return; }
      if (!live) return;
      const pt = this.toPage(p, e);
      if (stroke) {
        const evs = e.getCoalescedEvents?.() ?? [e];
        for (const ce of evs) {
          const q = this.toPage(p, ce);
          const last = stroke[stroke.length - 1];
          if (Math.hypot(q.x - last[0], q.y - last[1]) > 0.6 / this.scale) stroke.push([r1(q.x), r1(q.y)]);
        }
        live.setAttribute('d', smoothPath(stroke));
      } else if (start) {
        const x = Math.min(start.x, pt.x), y = Math.min(start.y, pt.y);
        live.setAttribute('x', String(x)); live.setAttribute('y', String(y));
        live.setAttribute('width', String(Math.abs(pt.x - start.x))); live.setAttribute('height', String(Math.abs(pt.y - start.y)));
      }
    });
    const finish = (e: PointerEvent) => {
      const tool = this.host.tool();
      if (stroke && stroke.length) {
        this.host.onCreate({ type: 'ink', page: p.index, rects: [], ink: [simplify(stroke, 0.35)], width: this.host.inkWidth() });
      } else if (tool === 'box' && start && live) {
        const pt = this.toPage(p, e);
        const r = { x: Math.min(start.x, pt.x), y: Math.min(start.y, pt.y), w: Math.abs(pt.x - start.x), h: Math.abs(pt.y - start.y) };
        if (r.w > 4 && r.h > 4) this.host.onCreate({ type: 'box', page: p.index, rects: [r] }, true);
      }
      live?.remove();
      live = null; stroke = null; start = null;
    };
    p.toolLayer.addEventListener('pointerup', finish);
    p.toolLayer.addEventListener('pointercancel', () => { live?.remove(); live = null; stroke = null; start = null; });
  }

  private erase(p: PageView, pt: { x: number; y: number }) {
    const hit = hitTest(this.host.annotations(), p.index, pt.x, pt.y, 4);
    if (hit) this.host.onErase(hit.id);
  }

  // ---------- Overlays ----------

  redrawOverlays(pages?: number[]) {
    const anns = this.host.annotations();
    const sel = this.host.selectedId();
    const targets = pages ? pages.map((i) => this.pages[i]).filter(Boolean) : this.pages;
    for (const p of targets) {
      const live = p.svg.querySelector('.live');
      clear(p.svg);
      for (const [i, r] of this.searchHits.entries()) {
        if (r.pageIndex !== p.index) continue;
        for (const rr of r.rects) p.svg.append(s('rect', { x: rr.origin.x - 1, y: rr.origin.y - 1, width: rr.size.width + 2, height: rr.size.height + 2, class: i === this.searchCurrent ? 'search-hit current' : 'search-hit', rx: 2 }));
      }
      for (const a of anns) if (a.page === p.index) p.svg.append(drawAnnotation(a, a.id === sel));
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

  /** Client position of an annotation (for anchoring popovers). */
  clientPointOf(a: Ann): { x: number; y: number } | null {
    const p = this.pages[a.page];
    if (!p) return null;
    const r = p.el.getBoundingClientRect();
    const last = a.rects[a.rects.length - 1] ?? (a.ink ? { x: a.ink[0][0][0], y: a.ink[0][0][1], w: 0, h: 0 } : null);
    if (!last) return null;
    return { x: r.left + (last.x + last.w / 2) * this.scale, y: r.top + (last.y + last.h) * this.scale };
  }

  scrollToAnn(a: Ann) {
    const y = a.rects[0]?.y ?? a.ink?.[0]?.[0]?.[1] ?? 0;
    this.goTo(a.page, y, false);
  }
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Ramer–Douglas–Peucker simplification for ink strokes. */
function simplify(pts: number[][], eps: number): number[][] {
  if (pts.length < 3) return pts;
  let idx = 0, max = 0;
  const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i];
    const dx = bx - ax, dy = by - ay;
    const d = dx || dy ? Math.abs(dy * px - dx * py + bx * ay - by * ax) / Math.hypot(dx, dy) : Math.hypot(px - ax, py - ay);
    if (d > max) { max = d; idx = i; }
  }
  if (max <= eps) return [pts[0], pts[pts.length - 1]];
  return [...simplify(pts.slice(0, idx + 1), eps).slice(0, -1), ...simplify(pts.slice(idx), eps)];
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
