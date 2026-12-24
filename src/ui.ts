// Tiny DOM helpers: element builder, icons, toasts, popovers, modal dialogs.
import {
  createElement, FolderOpen, Highlighter, Underline, Strikethrough, PenLine, StickyNote, SquareDashed, Eraser,
  MousePointer2, Undo2, Redo2, Search, ZoomIn, ZoomOut, Sun, Moon, Save, Download, PanelLeft, PanelRight,
  ChevronLeft, ChevronRight, ChevronUp, ChevronDown, X, Trash, Settings, Copy, MessageSquare, LayoutGrid, ListTree,
  House, FolderCog, Keyboard, ArrowLeft, FileDown, Spline, FileBraces, FileText, Library, Plug, MoonStar, Eye,
  NotebookPen, Notebook, FileMinus, Link, Files, Combine, Scissors, RotateCcw, RotateCw, CopyPlus, FilePlus, FileStack, FileOutput, CheckCheck,
  Circle, Minus, MoveUpRight, Pentagon, Type, ImagePlus, Signature, Stamp, TextCursorInput, EyeOff, ScanSearch, Bookmark, BookmarkPlus,
  Command, Columns2, Presentation, Volume2, Pause, Play, Square, Shapes, Plus, Crop, Hash, Info, History, ScanText, GitCompare, Images,
  Lock, Sheet, Quote, Share2, Tag, ArrowRight, BookOpen, Clock, Palette, Layers,
  Cloud, CloudOff, CloudUpload, CloudDownload, RefreshCw, LogOut, DatabaseBackup, ArchiveRestore, CloudCheck, CloudAlert,
  Wrench, FileType, Camera, LockOpen, ShieldCheck, Archive, FileImage, Droplet, Workflow, Upload, FileCode, FileSpreadsheet, FilePen, Package, FileCheck, FileScan, FileX, Snowflake, PawPrint, MountainSnow, Fish, Tent, Sparkles, Wind, Feather, type IconNode,
} from 'lucide';

const ICONS: Record<string, IconNode> = {
  open: FolderOpen, highlight: Highlighter, underline: Underline, strikeout: Strikethrough, squiggly: Spline,
  ink: PenLine, note: StickyNote, box: SquareDashed, eraser: Eraser, select: MousePointer2, undo: Undo2, redo: Redo2,
  search: Search, zoomIn: ZoomIn, zoomOut: ZoomOut, sun: Sun, moon: Moon, save: Save, download: Download,
  panelLeft: PanelLeft, panelRight: PanelRight, left: ChevronLeft, right: ChevronRight, up: ChevronUp, down: ChevronDown,
  x: X, trash: Trash, settings: Settings, copy: Copy, comment: MessageSquare, thumbs: LayoutGrid, outline: ListTree,
  home: House, folder: FolderCog, keyboard: Keyboard, back: ArrowLeft, pdf: FileDown, json: FileBraces, md: FileText,
  library: Library, plug: Plug, night: MoonStar, eye: Eye, notes: NotebookPen, notebook: Notebook, pageMinus: FileMinus, link: Link,
  organise: Files, merge: Combine, split: Scissors, rotL: RotateCcw, rotR: RotateCw, dup: CopyPlus, blank: FilePlus,
  insertPdf: FileStack, extract: FileOutput, selectAll: CheckCheck,
  ellipse: Circle, line: Minus, arrow: MoveUpRight, polygon: Pentagon, text: Type, image: ImagePlus, signature: Signature, stamp: Stamp,
  edit: TextCursorInput, redact: EyeOff, zoom: ScanSearch, bookmark: Bookmark, bookmarkAdd: BookmarkPlus, command: Command, splitView: Columns2,
  present: Presentation, speak: Volume2, pause: Pause, play: Play, stop: Square, shapes: Shapes, plus: Plus, crop: Crop, numbers: Hash,
  info: Info, history: History, ocr: ScanText, compare: GitCompare, images: Images, lock: Lock, csv: Sheet, quote: Quote, share: Share2,
  tag: Tag, forward: ArrowRight, book: BookOpen, clock: Clock, palette: Palette, layers: Layers,
  cloud: Cloud, cloudOff: CloudOff, cloudUp: CloudUpload, cloudDown: CloudDownload, sync: RefreshCw, logout: LogOut,
  backup: DatabaseBackup, restore: ArchiveRestore, cloudOk: CloudCheck, cloudAlert: CloudAlert,
  tools: Wrench, word: FileType, camera: Camera, unlock: LockOpen, shield: ShieldCheck, archive: Archive, fileImage: FileImage,
  droplet: Droplet, workflow: Workflow, upload: Upload, html: FileCode, xlsx: FileSpreadsheet, filePen: FilePen, zip: Package,
  pdfa: FileCheck, scan: FileScan, fileX: FileX, snowflake: Snowflake, paw: PawPrint, mountain: MountainSnow, fish: Fish, tent: Tent,
  sparkles: Sparkles, wind: Wind, feather: Feather,
};

export function icon(name: keyof typeof ICONS | string, size = 18): SVGElement {
  const node = ICONS[name] ?? X;
  return createElement(node, { width: size, height: size, 'stroke-width': 1.9, class: 'icon' } as never);
}

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, unknown> & { class?: string; style?: string; dataset?: Record<string, string> };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'style') el.setAttribute('style', String(v));
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children) if (c != null && c !== false) el.append(c);
  return el;
}

/** Icon button with tooltip. */
export function btn(iconName: string, title: string, onClick: (e: MouseEvent) => void, extra: Attrs = {}) {
  const b = h('button', { title, 'aria-label': title, type: 'button', ...extra, class: `icon-btn ${extra.class ?? ''}`, onclick: onClick }, icon(iconName));
  return b;
}

export function clear(el: Element) { while (el.firstChild) el.firstChild.remove(); }

// ---- Toasts ----
let toastHost: HTMLElement | null = null;
export function toast(msg: string, kind: 'info' | 'ok' | 'warn' | 'error' = 'info', ms = 3500) {
  if (!toastHost) { toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(toastHost); }
  const t = h('div', { class: `toast toast-${kind}` }, msg);
  toastHost.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
  return t;
}

// ---- Floating popover (one at a time) ----
let currentPop: { el: HTMLElement; onClose?: () => void } | null = null;
export function closePopover() {
  if (!currentPop) return;
  const p = currentPop; currentPop = null;
  p.el.remove(); p.onClose?.();
}
export function popover(content: HTMLElement, anchor: { x: number; y: number }, onClose?: () => void, cls = '') {
  closePopover();
  const el = h('div', { class: `popover ${cls}` }, content);
  document.body.append(el);
  const r = el.getBoundingClientRect();
  const x = Math.max(8, Math.min(anchor.x - r.width / 2, innerWidth - r.width - 8)); // never off the left edge on phones
  let y = anchor.y + 10;
  if (y + r.height > innerHeight - 8) y = Math.max(8, anchor.y - r.height - 14);
  el.style.left = `${x}px`; el.style.top = `${y}px`;
  currentPop = { el, onClose };
  return el;
}
export const popoverOpen = () => !!currentPop;
export const popoverContains = (n: Node) => !!currentPop?.el.contains(n);

// ---- Modal dialog ----
export function modal(title: string, body: HTMLElement, opts: { wide?: boolean } = {}) {
  const dlg = h('dialog', { class: `modal ${opts.wide ? 'wide' : ''}` },
    h('header', null, h('h2', null, title), btn('x', 'Close', () => dlg.close())),
    body);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: number | undefined;
  const f = (...a: A) => { clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); };
  f.flush = (...a: A) => { clearTimeout(t); fn(...a); };
  f.cancel = () => clearTimeout(t);
  return f;
}

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? '⌘' : 'Ctrl';

/** Snowflakes and ice rings drifting in the page's empty side margins (hidden when there is no margin). */
export function frost(): HTMLElement {
  const side = (k: number) => h('div', { class: `frost-col frost-${k ? 'r' : 'l'}` }, ...Array.from({ length: 11 }, (_, i) => {
    const n = i + k * 11;
    const style = `--x:${18 + ((n * 37) % 66)}%;--y:${3 + ((i * 89) / 11) + ((n * 13) % 5)}%;--sz:${[16, 22, 30, 40, 54][n % 5]}px;--dur:${14 + (n % 7) * 3}s;--del:${-((n * 7) % 13)}s;--rot:${(n % 2 ? 1 : -1) * (90 + (n % 4) * 45)}deg`;
    return n % 3 === 1 ? h('span', { class: 'ring', style }) : h('span', { class: 'flake', style }, icon('snowflake', 24));
  }));
  return h('div', { class: 'frost', 'aria-hidden': 'true' }, side(0), side(1));
}
