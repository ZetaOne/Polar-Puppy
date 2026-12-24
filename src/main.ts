import './styles.css';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import {
  PdfActionType, PdfAnnotationSubtype, PdfAnnotationLineEnding, MatchFlag,
  type PdfDocumentObject, type PdfBookmarkObject, type PdfLinkTarget, type SearchResult, type PdfAnnotationObject,
} from '@embedpdf/models';
import { engine } from './engine';
import { idb } from './idb';
import {
  Ann, AnnType, Bookmark, ColorDef, DEFAULT_COLORS, FormValues, MARKUP, R, TYPE_LABEL,
  escapeRegex, fmtDuration, moveAnn, now, refreshBounds, relTime, safeName, sha256, uid,
} from './model';
import {
  DocData, LibEntry, OpenNotice, emptyDocData, getEntry, listLibrary, listVersions, loadDocData, primaryBackend, putEntry,
  readStoredOriginal, readVersion, removeEntry, resolveEntry, sidecarJson, changeHooks, syncIdOf,
} from './library';
import { chooseFolder, folderState, forgetFolder, getBrowserBackend, getFolderBackend, getFolderHandle, reconnectFolder, supportsFileHandles, supportsFolders, type Backend } from './storage';
import { Viewer, type Tool, type TextSel, type ViewerHost, type CreateSpec, type Layout, type Geo } from './viewer';
import { buildPdf, buildMarkdown, buildCsv, download } from './exporter';
import { btn, clear, closePopover, debounce, frost, h, icon, modal, modKey, popover, popoverContains, popoverOpen, toast } from './ui';
import { openOrganizer, sourceColor, type OrganizerHost } from './organizer';
import type { OrgSource } from './pdfops';
import { NOTE_SIZE } from './overlay';
import { openPalette, keyName, prettyKey, type Command } from './palette';
import { ReadAloud, ttsSupported } from './readaloud';
import { indexDocument, searchAll, dropIndex } from './globalsearch';
import { signatureDialog, stampDialog as stampPicker, pickPicture, type PlacedImage } from './signature';
import * as T from './toolsui';
import * as Sync from './sync';
import { syncCard, syncSettings, syncIndicator, backupDialog, importBackupFlow } from './syncui';
import { PAPERS, SIZES, buildNotebookPdf, paperLabel, type NotebookSpec, type PaperId } from './paper';
import { newNotebookDialog, type NotebookChoice } from './notebookui';
import { TOOLS, type SuiteHost } from './suite/tools';

const BASE = import.meta.env.BASE_URL;

// ======================= Settings =======================

type Tint = 'normal' | 'night' | 'sepia' | 'custom';
interface Settings {
  theme: 'system' | 'light' | 'dark';
  tint: Tint;
  tintColor: string;
  author: string;
  colors: ColorDef[];
  autosavePdf: boolean;
  sidebar: boolean;
  sidebarTab: 'thumbs' | 'outline' | 'annots' | 'search';
  notesPanel: boolean;
  inkWidth: number;
  layout: Layout;
  importAnnots: boolean;
  keys: Record<string, string>;
  ttsRate: number;
  ttsVoice: string;
  nightPages?: boolean;      // legacy
}

const DEFAULTS: Settings = {
  theme: 'system', tint: 'normal', tintColor: '#f4ecd8', author: '', colors: DEFAULT_COLORS, autosavePdf: true,
  sidebar: true, sidebarTab: 'thumbs', notesPanel: false, inkWidth: 2, layout: 'single', importAnnots: true, keys: {},
  ttsRate: 1, ttsVoice: '',
};
let settings: Settings = { ...DEFAULTS, ...((await idb.get<Partial<Settings>>('kv', 'settings')) ?? {}) };
// Phones and narrow windows: the sidebar and notes panel float over the page, so start with them closed
// and keep at most one open.
const narrow = matchMedia('(max-width: 900px)');
if (narrow.matches) { settings.sidebar = false; settings.notesPanel = false; }
if (settings.nightPages) { settings.tint = 'night'; delete settings.nightPages; }
const saveSettings = debounce(() => idb.set('kv', 'settings', settings), 300);

const media = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && media.matches);
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.tint = settings.tint;
  root.style.setProperty('--tint', settings.tintColor);
}
media.addEventListener('change', applyTheme);
applyTheme();

function toggleTheme() {
  settings.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  saveSettings(); applyTheme();
  if (view === 'home') renderHome(); else refreshChrome();
}
function setTint(t: Tint) { settings.tint = t; saveSettings(); applyTheme(); }
function cycleTint() { const order: Tint[] = ['normal', 'night', 'sepia', 'custom']; setTint(order[(order.indexOf(settings.tint) + 1) % order.length]); toast(`Page colours: ${settings.tint}`, 'info', 1200); }

// ======================= Sessions (tabs) =======================

interface Session {
  id: string;
  entry: LibEntry;
  bytes: ArrayBuffer;            // original file bytes (never modified)
  doc: PdfDocumentObject;
  viewer: Viewer;
  split: Viewer | null;
  pane: HTMLElement;
  anns: Ann[];
  notes: string;
  bookmarks: Bookmark[];
  forms: FormValues;
  importedRefs: string[] | null;
  updatedAt: string;
  selected: string | null;
  undo: string[];
  redo: string[];
  dirty: boolean;                // sidecars unsaved
  pdfDirty: boolean;             // annotated PDF out of date
  back: number[];
  fwd: number[];
  search: { query: string; hits: SearchResult[]; current: number; caseSensitive: boolean; wholeWord: boolean; regex: boolean };
  savedView: { page: number; offset: number } | null;
  lastActive: number;
  clips: Map<string, string>;    // box annotation id -> geometry signature already written
  tts: ReadAloud | null;
  persistView: ReturnType<typeof debounce<[]>>;
  saveSoon: ReturnType<typeof debounce<[]>>;
  savePdfSoon: ReturnType<typeof debounce<[]>>;
}

const sessions: Session[] = [];
let S: Session | null = null;
let view: 'home' | 'reader' = 'home';
let tool: Tool = 'select';
let shapeTool: Tool = 'box';
let color = settings.colors[0].hex;
/** The pen writes in ink colours (black by default), not the highlighter's meaning colours. */
const PEN_COLORS: ColorDef[] = [{ hex: '#1f2430', label: 'Black ink' }, { hex: '#1c4fd1', label: 'Blue ink' }, { hex: '#d62839', label: 'Red ink' }, { hex: '#2b8a3e', label: 'Green ink' }, { hex: '#7048e8', label: 'Purple ink' }];
let penColor = localStorage.getItem('pp-pen-color') || PEN_COLORS[0].hex;
let pendingImage: PlacedImage | null = null;
let saveStatus: 'saved' | 'saving' | 'unsaved' | 'error' = 'saved';
let lastSavedWhere = '';

const app = document.getElementById('app')!;
const homeEl = h('div', { class: 'home-wrap' });
const readerEl = h('div', { class: 'reader hidden' });
app.replaceChildren(homeEl, readerEl);

// ======================= Opening files =======================

const fileInput = h('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, hidden: true }) as HTMLInputElement;
let inputPreferId: string | undefined;
fileInput.addEventListener('change', async () => {
  const files = [...(fileInput.files ?? [])];
  const prefer = inputPreferId;
  fileInput.value = ''; inputPreferId = undefined;
  for (const f of files) await openFile(f, undefined, prefer);
});
document.body.append(fileInput);

const PDF_PICK = [{ description: 'PDF documents', accept: { 'application/pdf': ['.pdf'] } }];

async function pickFile(preferId?: string) {
  if (supportsFileHandles) {
    try {
      const handles = await window.showOpenFilePicker!({ id: 'polar-puppy-open', multiple: !preferId, types: PDF_PICK });
      for (const handle of handles) await openFile(await handle.getFile(), handle, preferId);
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') toast(`Could not open file: ${(e as Error).message}`, 'error');
    }
  } else { inputPreferId = preferId; fileInput.multiple = !preferId; fileInput.click(); }
}

interface Target { page?: number; annId?: string }

async function openFile(file: File, handle?: FileSystemFileHandle, preferId?: string, target?: Target) {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { toast(`“${file.name}” is not a PDF file.`, 'warn'); return; }
  const loading = showLoading(`Opening ${file.name}…`);
  try {
    const { entry, bytes, notice } = await resolveEntry(file, handle, preferId);
    const open = sessions.find((s) => s.entry.id === entry.id);
    if (open && open.entry.hash === entry.hash) { loading(); activate(open); goToTarget(open, target); return; }
    if (open) await closeTab(open, false);
    await openDocument(entry, bytes, notice, target);
  } catch (e) {
    console.error(e);
    toast(`Could not open ${file.name}: ${(e as Error).message ?? e}`, 'error', 6000);
  } finally { loading(); }
}

/** Reopen a library entry from its remembered location (or the stored working copy). */
async function openEntry(entry: LibEntry, target?: Target) {
  const open = sessions.find((s) => s.entry.id === entry.id);
  if (open) { activate(open); goToTarget(open, target); return; }
  if (entry.notebook) { // rebuilt from its description: works on any device, no file needed
    const loading = showLoading(`Opening ${entry.name}…`);
    try { await openDocument(entry, await notebookBytes(entry), 'same', target); setTool('ink'); }
    catch (e) { toast(`Could not open: ${(e as Error).message}`, 'error'); }
    finally { loading(); }
    return;
  }
  if (entry.handle) {
    try {
      let perm = (await entry.handle.queryPermission?.({ mode: 'read' })) ?? 'granted';
      if (perm !== 'granted') perm = (await entry.handle.requestPermission?.({ mode: 'read' })) ?? 'denied';
      if (perm === 'granted') { await openFile(await entry.handle.getFile(), entry.handle, entry.id, target); return; }
    } catch (e) { console.warn('handle failed', e); }
  }
  const stored = await readStoredOriginal(entry);
  if (stored) {
    const loading = showLoading(`Opening ${entry.name}…`);
    try { await openDocument(entry, await stored.arrayBuffer(), entry.handle ? 'missing' : 'same', target); }
    catch (e) { toast(`Could not open: ${(e as Error).message}`, 'error'); }
    finally { loading(); }
    return;
  }
  if (Sync.config().enabled) {
    const loading = showLoading(`Downloading ${entry.name} from Google Drive…`);
    let blob: Blob | null = null;
    try { blob = await Sync.fetchPdf(entry); } catch (e) { console.warn('fetch pdf', e); }
    if (blob) {
      try { await openDocument(entry, await blob.arrayBuffer(), 'same', target); }
      catch (e) { toast(`Could not open: ${(e as Error).message}`, 'error'); }
      finally { loading(); }
      return;
    }
    loading();
  }
  toast(entry.handle ? `Can't find “${entry.name}” where it used to be. Please locate it.`
    : `“${entry.name}” is in your synced library, but its PDF isn't on this device yet. Choose the file — your notes and highlights will be waiting.`, 'warn', 7000);
  pickFile(entry.id);
}

/** Open PDF bytes in PDFium, asking for a password if needed. Returns null if the user cancels. */
async function openPdf(bytes: ArrayBuffer, name: string, idBase: string = uid()): Promise<PdfDocumentObject | null> {
  let password = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await engine.openDocumentBuffer({ id: `${idBase}-${Date.now()}-${attempt}`, content: bytes.slice(0) }, password ? { password } : undefined).toPromise();
    } catch (e) {
      const code = (e as { reason?: { code?: number } })?.reason?.code ?? (e as { code?: number })?.code;
      if (code === 4 || /password/i.test(JSON.stringify(e ?? ''))) {
        const p = prompt(attempt ? 'Wrong password. Try again:' : `“${name}” is password-protected. Password:`);
        if (p == null) return null;
        password = p;
      } else throw new Error(typeof e === 'object' && e && 'reason' in e ? (e as { reason: { message?: string } }).reason.message ?? 'cannot open' : String(e));
    }
  }
  return null;
}

async function openDocument(entry: LibEntry, bytes: ArrayBuffer, notice: OpenNotice | 'missing', target?: Target) {
  const doc = await openPdf(bytes, entry.name, entry.id);
  if (!doc) return;
  entry.pageCount = doc.pageCount;
  entry.sessions = (entry.sessions ?? 0) + 1;
  const data = await loadDocData(entry);

  // No file handle (Firefox/Safari, or drag-drop without handle): keep a copy so the library can reopen it.
  if (!entry.handle && !entry.storedCopy) {
    try { await (await getBrowserBackend()).write(`${entry.folder}/original.pdf`, new Blob([bytes], { type: 'application/pdf' })); entry.storedCopy = true; }
    catch (e) { console.warn('could not store copy', e); }
  }
  const meta = await engine.getMetadata(doc).toPromise().catch(() => null);
  if (meta) entry.meta = Object.fromEntries(Object.entries({ title: meta.title, author: meta.author, subject: meta.subject, keywords: meta.keywords }).filter(([, v]) => v && String(v).trim())) as LibEntry['meta'];
  await putEntry(entry);

  // Annotations already inside the PDF become editable Polar Puppy annotations.
  let imported = 0;
  if (data.importedRefs === null && settings.importAnnots) {
    const r = await importFromPdf(doc);
    data.annotations.push(...r.anns);
    data.importedRefs = r.refs;
    imported = r.anns.length;
  } else if (data.importedRefs?.length) await removePdfAnnots(doc, new Set(data.importedRefs));

  const s: Session = {
    id: uid(), entry, bytes, doc, viewer: null as unknown as Viewer, split: null, pane: h('div', { class: 'viewer-pane' }),
    anns: data.annotations, notes: data.notes, bookmarks: data.bookmarks, forms: data.forms, importedRefs: data.importedRefs,
    updatedAt: data.updatedAt || now(), selected: null, undo: [], redo: [], dirty: false, pdfDirty: false, back: [], fwd: [],
    search: { query: '', hits: [], current: -1, caseSensitive: false, wholeWord: false, regex: false },
    savedView: null, lastActive: Date.now(), clips: new Map(), tts: null,
    persistView: null as never, saveSoon: null as never, savePdfSoon: null as never,
  };
  s.persistView = debounce(() => { persistView(s); }, 600);
  s.saveSoon = debounce(() => { saveSidecars(s); }, 800);
  s.savePdfSoon = debounce(() => { savePdf(s, false).catch(() => {}); }, 5000);
  s.viewer = new Viewer(engine, doc, makeHost(s, false));
  s.viewer.layoutMode = settings.layout;
  sessions.push(s);
  activate(s, false);
  const v = entry.view;
  requestAnimationFrame(() => {
    s.viewer.setLayout(settings.layout);
    s.viewer.setZoom(v?.zoom ?? 'width');
    if (v) s.viewer.restore(v.page, v.offset);
    s.viewer.redrawOverlays();
    s.viewer.root.focus({ preventScroll: true });
    goToTarget(s, target);
  });

  if (notice === 'moved') toast(`Recognised “${entry.name}” (moved or renamed) — your notes are back.`, 'ok', 5000);
  if (notice === 'missing') toast('Original file was moved or deleted — opened your saved copy. Use “Locate file” to relink.', 'warn', 7000);
  if (imported) toast(`Imported ${imported} existing annotation${imported === 1 ? '' : 's'} from the PDF — they are now editable.`, 'info', 5000);
  else if (v && v.page > 0 && !target) toast(`Welcome back — resumed at page ${v.page + 1}.`, 'info', 2500);
  if (entry.notebook) s.viewer.setFooter(notebookFooter(s)); // notebooks grow page by page: no re-anchoring needed
  else if (notice === 'changed' || (data.fileHash && data.fileHash !== entry.hash && data.annotations.length)) reanchor(s);
  if (imported) fillImportedQuotes(s);

  if (!entry.thumb) makeThumb(s).catch(() => {});
  lastSavedWhere = (await getFolderBackend()) ? 'folder' : 'browser';
  setSaveStatus('saved');
  setTimeout(() => indexDocument(engine, entry, doc, () => sessions.includes(s)).catch(() => {}), 2000);
}

function goToTarget(s: Session, t?: Target) {
  if (!t) return;
  const a = t.annId ? s.anns.find((x) => x.id === t.annId) : undefined;
  if (a) { s.viewer.scrollToAnn(a); select(a.id); setTimeout(() => openAnnEditor(a, false), 80); return; }
  if (t.page != null) jump(t.page);
}

async function makeThumb(s: Session) {
  const p = s.doc.pages[0];
  const blob = await engine.renderPage(s.doc, p, { scaleFactor: 180 / p.size.width, dpr: 1, imageType: 'image/jpeg', imageQuality: 0.8 }).toPromise();
  s.entry.thumb = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(blob); });
  await putEntry(s.entry, true);
}

async function closeTab(s: Session, render = true) {
  s.persistView.flush();
  s.tts?.stop();
  if (s.dirty) await saveSidecars(s);
  if (s.pdfDirty && settings.autosavePdf) await savePdf(s, false).catch(() => {});
  closePopover();
  s.viewer.destroy();
  s.split?.destroy();
  s.pane.remove();
  engine.closeDocument(s.doc).toPromise().catch(() => {});
  const i = sessions.indexOf(s);
  sessions.splice(i, 1);
  if (S === s) {
    S = null;
    const next = [...sessions].sort((a, b) => b.lastActive - a.lastActive)[0];
    if (!render) return;
    if (next) activate(next); else renderHome();
  } else if (render && view === 'reader') renderTabs();
}

// ======================= Import & re-anchoring =======================

const IMPORTABLE: Partial<Record<number, AnnType>> = {
  [PdfAnnotationSubtype.HIGHLIGHT]: 'highlight', [PdfAnnotationSubtype.UNDERLINE]: 'underline', [PdfAnnotationSubtype.STRIKEOUT]: 'strikeout',
  [PdfAnnotationSubtype.SQUIGGLY]: 'squiggly', [PdfAnnotationSubtype.INK]: 'ink', [PdfAnnotationSubtype.TEXT]: 'note',
  [PdfAnnotationSubtype.SQUARE]: 'box', [PdfAnnotationSubtype.CIRCLE]: 'ellipse', [PdfAnnotationSubtype.LINE]: 'line',
  [PdfAnnotationSubtype.POLYGON]: 'polygon', [PdfAnnotationSubtype.FREETEXT]: 'text',
};

const rOf = (r: { origin: { x: number; y: number }; size: { width: number; height: number } }): R => ({ x: r.origin.x, y: r.origin.y, w: r.size.width, h: r.size.height });
const hexOk = (c: unknown, fb: string) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : fb);

function convertPdfAnnot(o: PdfAnnotationObject): Ann | null {
  const type = IMPORTABLE[o.type];
  if (!type) return null;
  const x = o as PdfAnnotationObject & Record<string, unknown>;
  const col = hexOk(x.strokeColor, hexOk(x.color, '#ffd43b'));
  const a: Ann = {
    id: uid(), type, page: o.pageIndex, color: col, rects: [rOf(o.rect)], comment: (o.contents ?? '').trim(), pdfRef: o.id,
    created: (o.created instanceof Date && !isNaN(+o.created) ? o.created : new Date()).toISOString(),
    modified: (o.modified instanceof Date && !isNaN(+o.modified) ? o.modified : new Date()).toISOString(),
  };
  switch (type) {
    case 'highlight': case 'underline': case 'strikeout': case 'squiggly': {
      const segs = (x.segmentRects as Parameters<typeof rOf>[0][] | undefined) ?? [];
      if (segs.length) a.rects = segs.map(rOf);
      a.color = hexOk(x.color, hexOk(x.strokeColor, '#ffd43b'));
      break;
    }
    case 'ink':
      a.ink = ((x.inkList as { points: { x: number; y: number }[] }[]) ?? []).map((l) => l.points.map((p) => [p.x, p.y]));
      a.width = Number(x.strokeWidth) || 2;
      a.color = hexOk(x.color, hexOk(x.strokeColor, '#e03131'));
      refreshBounds(a);
      break;
    case 'note':
      a.rects = [{ x: o.rect.origin.x, y: o.rect.origin.y, w: NOTE_SIZE, h: NOTE_SIZE }];
      a.color = hexOk(x.color, '#ffd43b');
      break;
    case 'box': case 'ellipse':
      a.width = Number(x.strokeWidth) || 1;
      break;
    case 'line': {
      const lp = x.linePoints as { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
      if (!lp) return null;
      a.pts = [[lp.start.x, lp.start.y], [lp.end.x, lp.end.y]];
      const end = (x.lineEndings as { end?: number } | undefined)?.end;
      if (end === PdfAnnotationLineEnding.OpenArrow || end === PdfAnnotationLineEnding.ClosedArrow) a.type = 'arrow';
      a.width = Number(x.strokeWidth) || 1;
      refreshBounds(a);
      break;
    }
    case 'polygon':
      a.pts = ((x.vertices as { x: number; y: number }[]) ?? []).map((p) => [p.x, p.y]);
      if (a.pts.length < 3) return null;
      a.width = Number(x.strokeWidth) || 1;
      refreshBounds(a);
      break;
    case 'text':
      a.text = String(x.contents ?? '');
      a.comment = '';
      a.fontSize = Number(x.fontSize) || 12;
      a.color = hexOk(x.fontColor, '#222222');
      a.bg = hexOk(x.backgroundColor, '');
      break;
  }
  return a;
}

async function importFromPdf(doc: PdfDocumentObject): Promise<{ anns: Ann[]; refs: string[] }> {
  const anns: Ann[] = [], refs: string[] = [];
  for (const p of doc.pages) {
    const list = await engine.getPageAnnotations(doc, p).toPromise().catch(() => [] as PdfAnnotationObject[]);
    for (const o of list) {
      const a = convertPdfAnnot(o);
      if (!a) continue;
      await engine.removePageAnnotation(doc, p, o).toPromise().catch(() => false);
      anns.push(a); refs.push(o.id);
    }
  }
  return { anns, refs };
}

async function removePdfAnnots(doc: PdfDocumentObject, refs: Set<string>) {
  for (const p of doc.pages) {
    const list = await engine.getPageAnnotations(doc, p).toPromise().catch(() => [] as PdfAnnotationObject[]);
    for (const o of list) if (refs.has(o.id)) await engine.removePageAnnotation(doc, p, o).toPromise().catch(() => false);
  }
}

function textInRects(geo: Geo, rects: R[]): string {
  let out = '';
  geo.glyphs.forEach((g, i) => {
    if (!g || g.isEmpty) return;
    const cx = g.origin.x + g.size.width / 2, cy = g.origin.y + g.size.height / 2;
    if (rects.some((r) => cx >= r.x && cx <= r.x + r.w && cy >= r.y - 1 && cy <= r.y + r.h + 1)) out += geo.chars[i] ?? '';
    else if (out && !out.endsWith(' ') && geo.chars[i] && /\s/.test(geo.chars[i])) out += ' ';
  });
  return out.replace(/\s+/g, ' ').trim();
}

async function fillImportedQuotes(s: Session) {
  for (const a of s.anns) {
    if (!a.pdfRef || !MARKUP.includes(a.type) || a.quote) continue;
    const geo = await s.viewer.ensureGeo(a.page).catch(() => null);
    if (geo) a.quote = textInRects(geo, a.rects) || undefined;
  }
  if (S === s) renderSidebarBody();
}

const norm = (t: string) => t.replace(/[\u00ad]/g, '').replace(/-\s+/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The PDF changed: move text highlights to wherever their quoted text is now. */
async function reanchor(s: Session) {
  let moved = 0, lost = 0;
  const v = s.viewer;
  for (const a of s.anns) {
    if (!MARKUP.includes(a.type) && a.type !== 'redact') continue;
    if (!a.quote?.trim()) continue;
    const want = norm(a.quote);
    const geoHere = a.page < v.pageCount ? await v.ensureGeo(a.page) : null;
    if (geoHere && norm(textInRects(geoHere, a.rects)) === want) continue;
    const order = [a.page, ...Array.from({ length: v.pageCount }, (_, i) => i).filter((i) => i !== a.page).sort((x, y) => Math.abs(x - a.page) - Math.abs(y - a.page))];
    let found = false;
    for (const pg of order) {
      if (pg >= v.pageCount) continue;
      const geo = await v.ensureGeo(pg);
      const { text, map } = v.normText(geo);
      const re = new RegExp(a.quote.trim().split(/\s+/).map(escapeRegex).join('[\\s-]*'), 'i');
      const m = re.exec(text);
      if (!m) continue;
      const start = map[m.index], end = map[m.index + m[0].length - 1] + 1;
      const rects = v.rectsFor(geo, start, end);
      if (!rects.length) continue;
      a.page = pg; a.rects = rects; a.modified = now();
      moved++; found = true; break;
    }
    if (!found) { lost++; a.tags = [...new Set([...(a.tags ?? []), 'unanchored'])]; }
  }
  if (moved || lost) {
    redraw(s); markChanged(s, 'ann');
    toast(`This PDF changed since last time. ${moved} highlight${moved === 1 ? '' : 's'} re-attached to their text${lost ? `; ${lost} could not be found (tagged #unanchored)` : ''}.`, lost ? 'warn' : 'ok', 8000);
  } else toast('This PDF changed on disk since last time. Your annotations still line up.', 'info', 5000);
}

// ======================= Saving =======================

async function persistView(s: Session) {
  if (!sessions.includes(s)) return;
  s.entry.view = { ...s.viewer.viewState(), zoom: s.viewer.zoom };
  const fresh = (await getEntry(s.entry.id)) ?? s.entry;
  Object.assign(fresh, {
    view: s.entry.view, annCount: s.anns.length, openedAt: now(), readSeconds: s.entry.readSeconds, pagesSeen: s.entry.pagesSeen,
    sessions: s.entry.sessions, pageCount: s.entry.pageCount, meta: s.entry.meta, textIndexed: s.entry.textIndexed ?? fresh.textIndexed,
    handle: s.entry.handle ?? fresh.handle, thumb: s.entry.thumb ?? fresh.thumb, storedCopy: s.entry.storedCopy || fresh.storedCopy,
  });
  s.entry.tags = fresh.tags;
  await putEntry(fresh);
}

function markChanged(s: Session, kind: 'ann' | 'notes' | 'form') {
  s.updatedAt = now();
  s.dirty = true;
  if (kind !== 'notes') s.pdfDirty = true;
  if (s === S) setSaveStatus('unsaved');
  s.saveSoon();
  if (kind !== 'notes' && settings.autosavePdf) s.savePdfSoon();
  s.persistView();
}

const docData = (s: Session): DocData => ({ annotations: s.anns, notes: s.notes, updatedAt: s.updatedAt, bookmarks: s.bookmarks, forms: s.forms, importedRefs: s.importedRefs });

async function ensureOriginal(b: Backend, s: Session) {
  if (!(await b.read(`${s.entry.folder}/original.pdf`))) await b.write(`${s.entry.folder}/original.pdf`, new Blob([s.bytes], { type: 'application/pdf' }));
}

const clipSig = (a: Ann) => JSON.stringify([a.page, a.rects[0]]);

/** Area boxes are saved as PNG clips next to the notes (clips/<id>.png). */
async function writeClips(s: Session, b: Backend) {
  for (const a of s.anns) {
    if (a.type !== 'box' || s.clips.get(a.id) === clipSig(a)) continue;
    const r = a.rects[0];
    if (r.w < 4 || r.h < 4) continue;
    const blob = await engine.renderPageRect(s.doc, s.doc.pages[a.page], { origin: { x: r.x, y: r.y }, size: { width: r.w, height: r.h } }, { scaleFactor: 2, dpr: 1, imageType: 'image/png' }).toPromise();
    await b.write(`${s.entry.folder}/clips/${a.id}.png`, blob);
    s.clips.set(a.id, clipSig(a));
  }
}

async function saveSidecars(s: Session) {
  s.dirty = false;
  if (s === S) setSaveStatus('saving');
  try {
    const primary = await primaryBackend();
    const browser = await getBrowserBackend();
    const targets = primary === browser ? [browser] : [primary, browser];   // mirror JSON in the browser as a safety net
    const dir = s.entry.folder;
    const editing = s.anns.length || s.notes.trim() || s.bookmarks.length || Object.keys(s.forms).length;
    if (editing) await ensureOriginal(primary, s);   // "when editing, keep a copy"
    for (const b of targets) await b.write(`${dir}/annotations.json`, sidecarJson(s.entry, docData(s)));
    await primary.write(`${dir}/notes.md`, s.notes);
    await writeClips(s, primary).catch((e) => console.warn('clips', e));
    await primary.write(`${dir}/summary.md`, buildMarkdown(s.entry.name, s.notes, s.anns, settings.colors, { bookmarks: s.bookmarks, clipPath: (a) => (a.type === 'box' ? `clips/${a.id}.png` : null) }));
    lastSavedWhere = primary.kind;
    changeHooks.doc(s.entry);
    if (S === s && !s.dirty) setSaveStatus(s.pdfDirty && settings.autosavePdf ? 'saving' : 'saved');
  } catch (e) {
    console.error(e);
    s.dirty = true;
    if (S === s) setSaveStatus('error');
    toast(`Saving failed: ${(e as Error).message}`, 'error');
  }
}

const annotatedName = (e: LibEntry) => `${safeName(e.name)} (annotated).pdf`;

const exportAnns = (s: Session) => s.anns.filter((a) => a.type !== 'redact');
const buildFor = (s: Session, extra: { flatten?: boolean; applyRedactions?: boolean } = {}) =>
  buildPdf(engine, s.bytes, extra.applyRedactions ? s.anns : exportAnns(s), { author: settings.author, forms: s.forms, replaceRefs: s.importedRefs ?? [], ...extra });

async function savePdf(s: Session, explicit: boolean) {
  s.savePdfSoon.cancel();
  if (s.dirty) await saveSidecars(s);
  if (S === s) setSaveStatus('saving');
  try {
    const out = await buildFor(s);
    const primary = await primaryBackend();
    await ensureOriginal(primary, s);
    await primary.write(`${s.entry.folder}/${annotatedName(s.entry)}`, new Blob([out], { type: 'application/pdf' }));
    if (explicit) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      await primary.write(`${s.entry.folder}/versions/annotations-${stamp}.json`, sidecarJson(s.entry, docData(s)));
    }
    s.pdfDirty = false;
    lastSavedWhere = primary.kind;
    if (S === s && !s.dirty) setSaveStatus('saved');
    if (explicit) {
      const where = primary.kind === 'folder' ? `folder “${(await getFolderHandle())?.name}/${s.entry.folder}”` : 'browser storage';
      toast(`Saved to ${where}.`, 'ok');
    }
  } catch (e) {
    console.error(e);
    if (S === s) setSaveStatus('error');
    toast(`Could not write annotated PDF: ${(e as Error).message ?? e}`, 'error');
  }
}

async function downloadPdf(kind: 'annotated' | 'flattened') {
  if (!S) return;
  try {
    const out = await buildFor(S, { flatten: kind === 'flattened' });
    download(new Blob([out], { type: 'application/pdf' }), `${safeName(S.entry.name)} (${kind}).pdf`);
  } catch (e) { toast(`Export failed: ${(e as Error).message ?? e}`, 'error'); }
}

async function applyRedactions() {
  if (!S) return;
  const s = S;
  const n = s.anns.filter((a) => a.type === 'redact').length;
  if (!n) { toast('Mark areas or text with the Redact tool (R) first.', 'warn', 4000); return; }
  if (!confirm(`Create a redacted copy?\n\n${n} marked area${n === 1 ? '' : 's'} will be permanently removed (text and images underneath) and covered with black boxes in a NEW PDF. Your original is not changed.`)) return;
  await orgHost.saveAsNew(`${safeName(s.entry.name)} (redacted).pdf`, async () => ({ bytes: await buildFor(s, { applyRedactions: true }), anns: [] }));
}

function setSaveStatus(st: typeof saveStatus) {
  saveStatus = st;
  const el = document.querySelector('.save-status');
  if (!el) return;
  el.className = `save-status ${st}`;
  const where = lastSavedWhere === 'folder' ? 'working folder' : 'browser';
  el.textContent = st === 'saved' ? `Saved · ${where}` : st === 'saving' ? 'Saving…' : st === 'unsaved' ? 'Unsaved changes' : 'Save failed';
}

addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  for (const s of sessions) { s.persistView.flush(); if (s.dirty) saveSidecars(s); }
});
addEventListener('beforeunload', (e) => { if (sessions.some((s) => s.dirty)) { sessions.forEach((s) => s.dirty && saveSidecars(s)); e.preventDefault(); } });

// Reading statistics: active time (any input in the last 90 s while visible) and pages seen.
let lastInput = Date.now();
for (const ev of ['pointerdown', 'keydown', 'wheel', 'pointermove']) addEventListener(ev, () => (lastInput = Date.now()), { passive: true, capture: true });
setInterval(() => {
  if (!S || view !== 'reader' || document.visibilityState !== 'visible' || Date.now() - lastInput > 90_000) return;
  S.entry.readSeconds = (S.entry.readSeconds ?? 0) + 15;
  const seen = new Set(S.entry.pagesSeen ?? []); seen.add(S.viewer.current);
  S.entry.pagesSeen = [...seen];
  S.persistView();
}, 15_000);

// ======================= Annotation operations =======================

function snapshot(s: Session) {
  s.undo.push(JSON.stringify({ a: s.anns, b: s.bookmarks }));
  if (s.undo.length > 200) s.undo.shift();
  s.redo = [];
}

function pagesOf(...lists: Ann[][]) { return [...new Set(lists.flat().map((a) => a.page))]; }
function redraw(s: Session, pages?: number[]) { s.viewer.redrawOverlays(pages); s.split?.redrawOverlays(pages); }

function restoreState(s: Session, json: string) {
  const before = s.anns;
  const st = JSON.parse(json) as { a: Ann[]; b: Bookmark[] };
  s.anns = st.a; s.bookmarks = st.b;
  afterAnnChange(s, pagesOf(before, s.anns));
  redraw(s);
}
function undo() { const s = S; if (!s?.undo.length) return; s.redo.push(JSON.stringify({ a: s.anns, b: s.bookmarks })); restoreState(s, s.undo.pop()!); }
function redo() { const s = S; if (!s?.redo.length) return; s.undo.push(JSON.stringify({ a: s.anns, b: s.bookmarks })); restoreState(s, s.redo.pop()!); }

function afterAnnChange(s: Session, pages?: number[]) {
  if (s.selected && !s.anns.some((a) => a.id === s.selected)) s.selected = null;
  redraw(s, pages);
  markChanged(s, 'ann');
  if (s === S) { renderSidebarBody(); updateUndoButtons(); }
}

function createAnn(s: Session, spec: CreateSpec): Ann {
  snapshot(s);
  const fixed: Partial<Record<AnnType, string>> = { redact: '#000000', edit: '#000000', text: '#222222', image: '#000000' };
  const a: Ann = { color: fixed[spec.type] ?? (spec.type === 'ink' ? penColor : color), comment: '', created: now(), modified: now(), ...spec, id: uid() } as Ann;
  if (spec.type === 'image' && pendingImage) a.imgKind = pendingImage.kind;
  refreshBounds(a);
  s.anns.push(a);
  afterAnnChange(s, [a.page]);
  return a;
}

function updateAnn(id: string, patch: Partial<Ann>, undoable = true) {
  const s = S; if (!s) return;
  const a = s.anns.find((x) => x.id === id);
  if (!a) return;
  if (undoable) snapshot(s);
  const oldPage = a.page;
  Object.assign(a, patch, { modified: now() });
  refreshBounds(a);
  afterAnnChange(s, [oldPage, a.page]);
}

function deleteAnn(id: string) {
  const s = S; if (!s) return;
  const a = s.anns.find((x) => x.id === id);
  if (!a) return;
  snapshot(s);
  s.anns = s.anns.filter((x) => x.id !== id);
  if (s.selected === id) { s.selected = null; closePopover(); }
  afterAnnChange(s, [a.page]);
}

function select(id: string | null) {
  const s = S; if (!s) return;
  const prev = s.anns.find((a) => a.id === s.selected);
  s.selected = id;
  const cur = s.anns.find((a) => a.id === id);
  redraw(s, pagesOf(prev ? [prev] : [], cur ? [cur] : []));
  document.querySelectorAll('.ann-item.active').forEach((el) => el.classList.remove('active'));
  if (id) document.querySelector(`.ann-item[data-id="${id}"]`)?.classList.add('active');
}

function markupFromSelection(sel: TextSel[], type: AnnType, withComment = false) {
  const s = S; if (!s) return;
  let last: Ann | null = null;
  for (const t of sel) last = createAnn(s, { type, page: t.page, rects: t.rects, quote: t.text });
  document.getSelection()?.removeAllRanges();
  closePopover();
  if (last && withComment) openAnnEditor(last, true);
  if (type === 'redact') toast('Marked for redaction. Use More → Apply redactions to create a redacted copy.', 'info', 4000);
}

// ======================= Viewer host =======================

function makeHost(s: Session, secondary: boolean): ViewerHost {
  return {
    annotations: () => s.anns,
    selectedId: () => s.selected,
    bookmarks: () => s.bookmarks,
    tool: () => tool,
    color: () => (tool === 'ink' ? penColor : color),
    inkWidth: () => settings.inkWidth,
    pendingImage: () => pendingImage,
    formValue: (name) => s.forms[name],
    onFormChange(name, value) { s.forms[name] = value; markChanged(s, 'form'); },
    onCreate(spec, openEditor) {
      const a = createAnn(s, spec);
      if (spec.type === 'image') { pendingImage = null; setTool('select'); select(a.id); return; }
      if (openEditor) { select(a.id); openAnnEditor(a, true); }
    },
    onAnnClick(a, at) { if (s !== S) activate(s); select(a.id); openAnnEditor(a, false, at); },
    onEmptyClick() { if (s.selected) select(null); closePopover(); },
    onErase(id) { deleteAnn(id); },
    onMove(id, dx, dy) {
      const a = s.anns.find((x) => x.id === id); if (!a) return;
      snapshot(s); moveAnn(a, dx, dy); a.modified = now();
      afterAnnChange(s, [a.page]);
    },
    onResize(id, r) {
      const a = s.anns.find((x) => x.id === id); if (!a) return;
      snapshot(s);
      if (a.type === 'image') { const k = a.rects[0].h / a.rects[0].w; r = { ...r, h: r.w * k }; }   // keep aspect ratio
      a.rects = [r]; a.modified = now();
      afterAnnChange(s, [a.page]);
    },
    onEditText(info) {
      const a = createAnn(s, { type: 'edit', page: info.page, rects: [info.rect], text: info.text, fontSize: Math.round(info.fontSize * 10) / 10, quote: info.text });
      select(a.id); openAnnEditor(a, true);
    },
    onPageChange(page) {
      if (secondary || s !== S) { if (!secondary) s.persistView(); return; }
      const inp = document.querySelector<HTMLInputElement>('.page-input');
      if (inp && document.activeElement !== inp) inp.value = String(page + 1);
      document.querySelectorAll('.thumb.current').forEach((el) => el.classList.remove('current'));
      const t = document.querySelector<HTMLElement>(`.thumb[data-index="${page}"]`);
      if (t) { t.classList.add('current'); if (settings.sidebar && settings.sidebarTab === 'thumbs') t.scrollIntoView({ block: 'nearest' }); }
      s.persistView();
    },
    onTextSelected(sel, at) {
      if (!sel) { if (popoverOpen() && document.querySelector('.popover.sel-pop')) closePopover(); return; }
      if (s !== S) activate(s);
      if (tool === 'highlight') { markupFromSelection(sel, 'highlight'); return; }
      if (tool === 'redact') { markupFromSelection(sel, 'redact'); return; }
      showSelectionToolbar(sel, at);
    },
    onLink(target) { followLink(s, target); },
    onLinkHover(target, at) { linkHover(s, target, at); },
    onZoomChange(scale) {
      if (secondary || s !== S) return;
      const z = document.querySelector('.zoom-label');
      if (z) z.textContent = `${Math.round(scale * 100)}%`;
      s.persistView();
    },
  };
}

function linkDest(t: PdfLinkTarget): { page: number; y: number } | { uri: string } | null {
  const fromDest = (d: { pageIndex: number; zoom?: unknown }) => {
    const z = d.zoom as { mode?: number; params?: { x?: number; y?: number } } | undefined;
    return { page: d.pageIndex, y: z?.mode === 1 && typeof z.params?.y === 'number' ? z.params.y : -1 };
  };
  if (t.type === 'destination') return fromDest(t.destination);
  if (t.action.type === PdfActionType.Goto || t.action.type === PdfActionType.RemoteGoto) return fromDest(t.action.destination);
  if (t.action.type === PdfActionType.URI) return { uri: t.action.uri };
  return null;
}

function followLink(s: Session, target: PdfLinkTarget) {
  hideLinkPreview();
  const d = linkDest(target);
  if (!d) return;
  if ('uri' in d) { if (/^(https?|mailto):/i.test(d.uri) && confirm(`Open link?\n\n${d.uri}`)) window.open(d.uri, '_blank', 'noopener'); return; }
  jump(d.page, d.y >= 0 ? s.viewer.destY(d.page, { x: 0, y: d.y }) : 0);
}

// ----- Link hover preview -----
let previewEl: HTMLElement | null = null;
let previewTimer = 0;
let previewSeq = 0;
function hideLinkPreview() { clearTimeout(previewTimer); previewSeq++; previewEl?.remove(); previewEl = null; }
function linkHover(s: Session, target: PdfLinkTarget | null, at: { x: number; y: number }) {
  hideLinkPreview();
  if (!target) return;
  const d = linkDest(target);
  if (!d) return;
  const seq = previewSeq;
  previewTimer = window.setTimeout(async () => {
    const el = h('div', { class: 'link-preview' });
    if ('uri' in d) el.append(icon('link', 14), h('span', null, d.uri));
    else {
      const p = s.doc.pages[d.page];
      if (!p) return;
      const y = d.y >= 0 ? Math.max(0, s.viewer.destY(d.page, { x: 0, y: d.y }) - 20) : 0;
      const hgt = Math.min(p.size.height - y, p.size.width * 0.45);
      const blob = await engine.renderPageRect(s.doc, p, { origin: { x: 0, y }, size: { width: p.size.width, height: Math.max(40, hgt) } }, { scaleFactor: 340 / p.size.width, dpr: Math.min(2, devicePixelRatio), imageType: 'image/webp' }).toPromise().catch(() => null);
      if (seq !== previewSeq || !blob) return;
      const url = URL.createObjectURL(blob);
      el.append(h('div', { class: 'lp-head' }, `Page ${d.page + 1}`), h('img', { src: url, alt: '' }));
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
    if (seq !== previewSeq) return;
    document.body.append(el);
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.min(innerWidth - r.width - 8, at.x + 12)}px`;
    el.style.top = `${at.y + 18 + r.height > innerHeight ? at.y - r.height - 12 : at.y + 18}px`;
    previewEl = el;
  }, 350);
}

// ----- History -----
function jump(page: number, y = 0) {
  const s = S; if (!s) return;
  s.back.push(s.viewer.current);
  s.fwd = [];
  s.viewer.goTo(page, y);
  updateHistoryButtons();
}
function goBack() {
  const s = S; if (!s?.back.length) return;
  s.fwd.push(s.viewer.current);
  s.viewer.goTo(s.back.pop()!);
  updateHistoryButtons();
}
function goForward() {
  const s = S; if (!s?.fwd.length) return;
  s.back.push(s.viewer.current);
  s.viewer.goTo(s.fwd.pop()!);
  updateHistoryButtons();
}
function updateHistoryButtons() {
  document.querySelector('.back-btn')?.classList.toggle('hidden', !S?.back.length);
  document.querySelector('.fwd-btn')?.classList.toggle('hidden', !S?.fwd.length);
}

// ======================= Popovers =======================

function colorChips(active: string | null, onPick: (hex: string) => void, colors: ColorDef[] = settings.colors) {
  return h('div', { class: 'chips' }, ...colors.map((c, i) =>
    h('button', {
      class: `chip ${active?.toLowerCase() === c.hex.toLowerCase() ? 'active' : ''}`, title: colors === settings.colors ? `${c.label} (${i + 1})` : c.label, 'aria-label': c.label,
      style: `--c:${c.hex}`, type: 'button', onclick: () => onPick(c.hex),
    })));
}

const TEXT_COLORS: ColorDef[] = [{ hex: '#222222', label: 'Black' }, { hex: '#c92a2a', label: 'Red' }, { hex: '#1864ab', label: 'Blue' }, { hex: '#2b8a3e', label: 'Green' }, { hex: '#ffffff', label: 'White' }];

function citation(s: Session, page: number, quote?: string) {
  const title = s.entry.meta?.title || s.entry.name.replace(/\.pdf$/i, '');
  const by = s.entry.meta?.author ? `${s.entry.meta.author}, ` : '';
  return `${quote ? `“${quote}” — ` : ''}${by}${title}, p. ${page + 1}`;
}
const deepLink = (s: Session, page: number, annId?: string) => `${location.origin}${location.pathname}#doc=${syncIdOf(s.entry)}&p=${page + 1}${annId ? `&a=${annId}` : ''}`;
const copy = (text: string, msg = 'Copied') => navigator.clipboard.writeText(text).then(() => toast(msg, 'ok', 1500), () => toast('Clipboard not available', 'warn'));

function showSelectionToolbar(sel: TextSel[], at: { x: number; y: number }) {
  const s = S; if (!s) return;
  const text = sel.map((t) => t.text).join(' ');
  const bar = h('div', { class: 'sel-bar' },
    colorChips(null, (hex) => { color = hex; refreshColor(); markupFromSelection(sel, 'highlight'); }),
    h('span', { class: 'sep' }),
    btn('underline', 'Underline (U)', () => markupFromSelection(sel, 'underline')),
    btn('strikeout', 'Strikethrough (S)', () => markupFromSelection(sel, 'strikeout')),
    btn('squiggly', 'Squiggly (~)', () => markupFromSelection(sel, 'squiggly')),
    btn('comment', 'Highlight + comment', () => markupFromSelection(sel, 'highlight', true)),
    btn('redact', 'Mark for redaction (R)', () => markupFromSelection(sel, 'redact')),
    h('span', { class: 'sep' }),
    btn('copy', 'Copy text', () => { copy(text, 'Copied (line breaks cleaned up).'); closePopover(); }),
    btn('quote', 'Copy as citation', () => { copy(citation(s, sel[0].page, text), 'Citation copied'); closePopover(); }),
    btn('search', 'Search for this', () => { closePopover(); openSearch(text.slice(0, 80)); }),
    ttsSupported ? btn('speak', 'Read aloud from here', () => { closePopover(); startReading(sel[0].page); }) : null,
  );
  popover(bar, at, undefined, 'sel-pop');
}

function referencedInNotes(s: Session, id: string) { return s.notes.includes(`#a=${id}`); }

function citeInNotes(a: Ann) {
  const s = S; if (!s) return;
  const q = (a.quote ?? a.text ?? '').trim().replace(/\s+/g, ' ');
  const line = `${q ? `> ${q}\n> ` : ''}— [p. ${a.page + 1}](#a=${a.id})${a.comment ? ` ${a.comment.trim()}` : ''}\n\n`;
  s.notes = s.notes.trim() ? `${s.notes.replace(/\s*$/, '')}\n\n${line}` : line;
  markChanged(s, 'notes');
  if (!settings.notesPanel) toggleNotes(); else renderNotes();
  const ta = document.querySelector<HTMLTextAreaElement>('.notes-text');
  if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); ta.scrollTop = ta.scrollHeight; }
  toast('Added to your notes with a link back.', 'ok', 1800);
}

function showInNotes(id: string) {
  const s = S; if (!s) return;
  if (!settings.notesPanel) toggleNotes();
  const ta = document.querySelector<HTMLTextAreaElement>('.notes-text');
  const i = s.notes.indexOf(`#a=${id}`);
  if (ta && i >= 0) { ta.focus(); ta.setSelectionRange(i, i + 3 + id.length); }
}

function openAnnEditor(a: Ann, focusMain: boolean, at?: { x: number; y: number }) {
  const s = S; if (!s) return;
  const pos = at ?? s.viewer.clientPointOf(a) ?? { x: innerWidth / 2, y: innerHeight / 3 };
  const reopen = () => { const x = s.anns.find((y) => y.id === a.id); if (x) openAnnEditor(x, false, pos); };
  const closeFromField = () => { closePopover(); s.viewer.root.focus({ preventScroll: true }); };
  const fieldKeys = (el: HTMLElement) => el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); closeFromField(); }
  });

  const comment = h('textarea', { class: 'comment', rows: 3, placeholder: 'Add a comment…' }) as HTMLTextAreaElement;
  comment.value = a.comment ?? '';
  const commitComment = debounce(() => updateAnn(a.id, { comment: comment.value }, false), 400);
  comment.addEventListener('input', () => commitComment());
  fieldKeys(comment);
  const tags = h('input', { class: 'tags', placeholder: 'tags, comma separated', value: (a.tags ?? []).join(', ') }) as HTMLInputElement;
  tags.addEventListener('change', () => updateAnn(a.id, { tags: tags.value.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean) }));
  tags.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'Enter') { tags.dispatchEvent(new Event('change')); e.preventDefault(); closeFromField(); } });

  let mainText: HTMLTextAreaElement | null = null;
  const parts: (HTMLElement | null)[] = [];
  const isMarkup = MARKUP.includes(a.type);
  const label = settings.colors.find((c) => c.hex.toLowerCase() === a.color.toLowerCase())?.label;

  if (a.type === 'text' || a.type === 'edit') {
    mainText = h('textarea', { class: 'comment main-text', rows: 3, placeholder: a.type === 'edit' ? 'Replacement text…' : 'Type your text…' }) as HTMLTextAreaElement;
    mainText.value = a.text ?? '';
    const commitText = debounce(() => updateAnn(a.id, { text: mainText!.value }, false), 250);
    mainText.addEventListener('input', () => commitText());
    fieldKeys(mainText);
    const size = h('select', { title: 'Font size' }, ...[8, 9, 10, 11, 12, 14, 16, 18, 24, 32].map((n) => h('option', { value: String(n), selected: Math.round(a.fontSize ?? 12) === n }, `${n} pt`))) as HTMLSelectElement;
    if (![...size.options].some((o) => o.selected)) size.prepend(h('option', { value: String(a.fontSize), selected: true }, `${a.fontSize} pt`));
    size.addEventListener('change', () => updateAnn(a.id, { fontSize: Number(size.value) }));
    parts.push(h('div', { class: 'row' }, colorChips(a.color, (hex) => { updateAnn(a.id, { color: hex }); reopen(); }, TEXT_COLORS), h('span', { class: 'grow' }), size));
    if (a.type === 'text') parts.push(h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'Fill'),
      h('button', { class: `chip none ${a.bg ? '' : 'active'}`, type: 'button', title: 'No fill', onclick: () => { updateAnn(a.id, { bg: '' }); reopen(); } }),
      colorChips(a.bg || null, (hex) => { updateAnn(a.id, { bg: hex }); reopen(); }, [{ hex: '#ffffff', label: 'White' }, ...settings.colors])));
    parts.push(mainText);
    if (a.type === 'edit') parts.push(h('p', { class: 'muted small' }, 'The original text in this box is removed and replaced when the annotated PDF is saved or downloaded.'));
  } else if (isMarkup) {
    parts.push(h('div', { class: 'row' }, colorChips(a.color, (hex) => { updateAnn(a.id, { color: hex }); reopen(); })));
    parts.push(h('div', { class: 'row types' }, ...(MARKUP).map((t) =>
      btn(t, TYPE_LABEL[t], () => { updateAnn(a.id, { type: t }); reopen(); }, { class: t === a.type ? 'active' : '' }))));
  } else if (a.type === 'redact') {
    parts.push(h('p', { class: 'muted small' }, 'Marked for redaction. More → Apply redactions creates a copy with this content permanently removed.'));
  } else if (a.type !== 'image') {
    parts.push(h('div', { class: 'row' }, colorChips(a.color, (hex) => { updateAnn(a.id, { color: hex }); reopen(); })));
    if (a.type !== 'note') {
      const w = h('input', { type: 'range', min: '0.5', max: '10', step: '0.5', value: String(a.width ?? 2), title: 'Line width', class: 'ink-width' }) as HTMLInputElement;
      w.addEventListener('change', () => updateAnn(a.id, { width: Number(w.value) }));
      parts.push(h('label', { class: 'row small muted' }, 'Width ', w));
    }
  }
  if (a.quote && a.type !== 'edit') parts.push(h('blockquote', null, a.quote.length > 280 ? a.quote.slice(0, 280) + '…' : a.quote));
  if (a.type === 'box') {
    const img = h('img', { class: 'clip-preview', alt: 'Area clip' });
    clipUrl(s, a).then((u) => { if (u) img.src = u; });
    parts.push(img);
  }
  const refd = referencedInNotes(s, a.id);
  const el = h('div', { class: 'ann-editor' },
    h('div', { class: 'row' }, h('strong', { class: 'type' }, icon(a.type, 14), TYPE_LABEL[a.type]), label && isMarkup ? h('span', { class: 'lbl' }, label) : null, h('span', { class: 'grow' }),
      btn('notes', 'Cite in notes (with a link back here)', () => citeInNotes(a)),
      btn('share', 'Copy link to this annotation', () => copy(deepLink(s, a.page, a.id), 'Link copied (works in this browser)')),
      btn('trash', 'Delete (Del)', () => deleteAnn(a.id), { class: 'danger' })),
    ...parts,
    a.type === 'text' || a.type === 'edit' ? null : comment,
    tags,
    h('div', { class: 'meta' }, `page ${a.page + 1}${a.pdfRef ? ' · from the PDF' : ''}`,
      refd ? h('button', { class: 'link', type: 'button', onclick: () => showInNotes(a.id) }, '· in your notes') : null,
      a.quote ? h('button', { class: 'link', type: 'button', onclick: () => copy(citation(s, a.page, a.quote), 'Citation copied') }, 'Copy citation') : null),
  );
  popover(el, pos, () => commitComment.flush(), 'ann-pop');
  if (focusMain) setTimeout(() => (mainText ?? comment).focus(), 0);
}

async function clipUrl(s: Session, a: Ann, width = 260): Promise<string | null> {
  const r = a.rects[0];
  if (!r || r.w < 4 || r.h < 4) return null;
  const blob = await engine.renderPageRect(s.doc, s.doc.pages[a.page], { origin: { x: r.x, y: r.y }, size: { width: r.w, height: r.h } }, { scaleFactor: Math.min(3, width / r.w), dpr: Math.min(2, devicePixelRatio), imageType: 'image/webp' }).toPromise().catch(() => null);
  if (!blob) return null;
  const u = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(u), 60_000);
  return u;
}

// ======================= Bookmarks =======================

function addBookmark() {
  const s = S; if (!s) return;
  const st = s.viewer.viewState();
  const sz = s.viewer.pageSize(st.page);
  const y = Math.max(0, Math.round(st.offset * (sz?.h ?? 0)));
  snapshot(s);
  const b: Bookmark = { id: uid(), page: st.page, y, title: `Page ${st.page + 1}`, created: now() };
  s.bookmarks.push(b);
  s.bookmarks.sort((x, z) => x.page - z.page || x.y - z.y);
  afterAnnChange(s, [b.page]);
  settings.sidebar = true; settings.sidebarTab = 'outline'; saveSettings();
  renderSidebar(); renderTopbar();
  setTimeout(() => { const inp = document.querySelector<HTMLInputElement>(`.bm-title[data-id="${b.id}"]`); inp?.focus(); inp?.select(); }, 30);
}

// ======================= Search =======================

let searchSeq = 0;
async function runSearch(q: string) {
  const s = S; if (!s) return;
  s.search.query = q;
  const seq = ++searchSeq;
  if (!q.trim()) { s.search.hits = []; s.search.current = -1; s.viewer.setSearch([], -1); renderSidebarBody(); return; }
  const status = document.querySelector('.search-count');
  if (status) status.textContent = 'Searching…';
  try {
    let results: SearchResult[];
    if (s.search.regex) {
      let re: RegExp;
      try { re = new RegExp(q, s.search.caseSensitive ? 'g' : 'gi'); }
      catch (e) { if (status) status.textContent = `Invalid pattern: ${(e as Error).message}`; return; }
      results = await regexSearch(s, re, () => seq !== searchSeq);
    } else {
      const flags = [s.search.caseSensitive ? MatchFlag.MatchCase : 0, s.search.wholeWord ? MatchFlag.MatchWholeWord : 0].filter(Boolean) as MatchFlag[];
      results = (await engine.searchAllPages(s.doc, q, { flags }).toPromise()).results;
    }
    if (seq !== searchSeq || S !== s) return;
    s.search.hits = results;
    const cur = s.viewer.current;
    s.search.current = results.length ? Math.max(0, results.findIndex((r) => r.pageIndex >= cur)) : -1;
    s.viewer.setSearch(results, s.search.current);
    renderSidebarBody();
  } catch (e) { console.warn(e); }
}
const runSearchSoon = debounce(runSearch, 250);

/** Regular-expression search over each page's text, mapped back to glyph rectangles. */
async function regexSearch(s: Session, re: RegExp, stale: () => boolean): Promise<SearchResult[]> {
  const out: SearchResult[] = [];
  for (let p = 0; p < s.viewer.pageCount; p++) {
    if (stale()) return out;
    const geo = await s.viewer.ensureGeo(p);
    const { text, map } = s.viewer.normText(geo);
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (!m[0]) { re.lastIndex++; continue; }
      const start = map[m.index], end = map[m.index + m[0].length - 1] + 1;
      const rects = s.viewer.rectsFor(geo, start, end).map((r) => ({ origin: { x: r.x, y: r.y }, size: { width: r.w, height: r.h } }));
      const before = text.slice(Math.max(0, m.index - 40), m.index), after = text.slice(m.index + m[0].length, m.index + m[0].length + 60);
      out.push({ pageIndex: p, charIndex: start, charCount: end - start, rects, context: { before, match: m[0], after, truncatedLeft: m.index > 40, truncatedRight: true } } as SearchResult);
      if (out.length > 5000) return out;
    }
  }
  return out;
}

function stepSearch(d: number) {
  const s = S; if (!s?.search.hits.length) return;
  const n = s.search.hits.length;
  s.search.current = (s.search.current + d + n) % n;
  s.viewer.setSearch(s.search.hits, s.search.current);
  const c = document.querySelector('.search-count');
  if (c) c.textContent = `${s.search.current + 1} / ${n}`;
  document.querySelectorAll('.hit-item.active').forEach((e) => e.classList.remove('active'));
  const item = document.querySelector(`.hit-item[data-i="${s.search.current}"]`);
  item?.classList.add('active'); item?.scrollIntoView({ block: 'nearest' });
}

function openSearch(text?: string) {
  if (!S) return;
  settings.sidebar = true; settings.sidebarTab = 'search'; saveSettings();
  renderSidebar(); renderTopbar();
  const inp = document.querySelector<HTMLInputElement>('.search-input');
  const sel = text ?? document.getSelection()?.toString().trim();
  if (inp) { if (sel && sel.length < 120) { inp.value = sel; runSearch(sel); } inp.focus(); inp.select(); }
}

// ======================= Organiser & PDF tools =======================

const multiInput = h('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, hidden: true }) as HTMLInputElement;
document.body.append(multiInput);

async function pickPdfFiles(multiple = true): Promise<File[]> {
  if (window.showOpenFilePicker) {
    try {
      const handles = await window.showOpenFilePicker({ id: 'polar-puppy-open', multiple, types: PDF_PICK });
      return Promise.all(handles.map((x) => x.getFile()));
    } catch (e) {
      if ((e as DOMException).name === 'AbortError') return [];
      throw e;
    }
  }
  return new Promise((resolve) => {
    multiInput.value = '';
    multiInput.multiple = multiple;
    multiInput.onchange = () => resolve([...(multiInput.files ?? [])]);
    multiInput.oncancel = () => resolve([]);
    multiInput.click();
  });
}

async function fileToSource(file: File): Promise<OrgSource | null> {
  const bytes = await file.arrayBuffer();
  const doc = await openPdf(bytes, file.name);
  if (!doc) return null;
  const hash = await sha256(bytes);
  const known = (await listLibrary()).find((e) => e.hash === hash);
  let anns: Ann[] = [];
  if (known) {
    const d = await loadDocData(known);
    anns = d.annotations;
    if (d.importedRefs?.length) await removePdfAnnots(doc, new Set(d.importedRefs));
  }
  return { name: file.name, doc, anns, color: '', owned: true };
}

async function filesToSources(files: File[]): Promise<OrgSource[]> {
  const out: OrgSource[] = [];
  for (const f of files) { const s = await fileToSource(f); if (s) out.push(s); }   // one at a time: password prompts
  return out;
}

async function writeSidecarFor(entry: LibEntry, anns: Ann[]) {
  const json = sidecarJson(entry, { ...emptyDocData(), annotations: anns, updatedAt: now(), importedRefs: [] });
  const targets = new Set<Backend>([await primaryBackend(), await getBrowserBackend()]);
  for (const b of targets) await b.write(`${entry.folder}/annotations.json`, json);
}

const orgHost: OrganizerHost = {
  pickSources: async () => filesToSources(await pickPdfFiles()),
  filesToSources,

  async saveAsNew(name, build) {
    // Ask where to save first (needs the click's user activation), then build.
    let handle: FileSystemFileHandle | undefined;
    if (window.showSaveFilePicker) {
      try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }] }); }
      catch (e) { if ((e as DOMException).name === 'AbortError') return false; throw e; }
    }
    const { bytes, anns } = await build();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    if (handle) { const w = await handle.createWritable(); await w.write(blob); await w.close(); }
    else download(blob, name);
    const file = handle ? await handle.getFile() : new File([blob], name, { type: 'application/pdf' });
    const { entry, notice } = await resolveEntry(file, handle);
    if (notice === 'new' && anns.length) await writeSidecarFor(entry, anns);
    try { await openDocument(entry, bytes, notice); }
    catch (e) { toast(`Saved, but could not open it here: ${(e as Error).message}`, 'warn'); }
    toast(handle ? `Saved “${file.name}” and opened it.` : `Downloaded “${file.name}” and opened it here.`, 'ok', 4500);
    return true;
  },

  async saveParts(parts) {
    if (window.showDirectoryPicker) {
      let dir: FileSystemDirectoryHandle;
      try { dir = await window.showDirectoryPicker({ id: 'polar-puppy-split', mode: 'readwrite' }); }
      catch (e) { if ((e as DOMException).name === 'AbortError') return false; throw e; }
      for (const p of parts) {
        const bytes = await p.build();
        const fh = await dir.getFileHandle(p.name, { create: true });
        const w = await fh.createWritable(); await w.write(new Blob([bytes], { type: 'application/pdf' })); await w.close();
      }
      toast(`Saved ${parts.length} PDF${parts.length === 1 ? '' : 's'} to “${dir.name}”.`, 'ok', 5000);
    } else {
      for (const p of parts) {
        download(new Blob([await p.build()], { type: 'application/pdf' }), p.name);
        await new Promise((r) => setTimeout(r, 350));
      }
      toast(`Downloaded ${parts.length} PDF${parts.length === 1 ? '' : 's'}.`, 'ok', 5000);
    }
    return true;
  },
};

const toolsHost: T.ToolsHost = {
  engine,
  current: () => (S ? { name: S.entry.name, baseName: safeName(S.entry.name), doc: S.doc, bytes: S.bytes, page: S.viewer.current } : null),
  annotatedBytes: () => buildFor(S!),
  saveAsNew: (name, build) => orgHost.saveAsNew(name, build),
  openPdf: (bytes, name) => openPdf(bytes, name),
  pickPdf: async () => (await pickPdfFiles(false))[0] ?? null,
};

async function organiseCurrent(startWith?: 'split' | 'insert') {
  const s = S; if (!s) return;
  closePopover();
  if (s.dirty) await saveSidecars(s);
  await openOrganizer({
    title: `Organise pages — ${s.entry.name}`, baseName: safeName(s.entry.name),
    sources: [{ name: s.entry.name, doc: s.doc, anns: s.anns, color: sourceColor(0), owned: false }],
    host: orgHost, startWith,
  });
}

async function mergeFromHome(picked?: File[]) {
  try {
    const files = picked?.length ? picked : await pickPdfFiles();
    if (!files.length) return;
    const sources = await filesToSources(files);
    if (!sources.length) return;
    sources.forEach((s, i) => (s.color = sourceColor(i)));
    await openOrganizer({ title: sources.length > 1 ? `Merge ${sources.length} PDFs` : 'Organise pages', baseName: safeName(sources[0].name), sources, host: orgHost });
  } catch (e) { toast(`Could not open: ${(e as Error).message}`, 'error'); }
}

// ======================= PDF tools page =======================

const QUICK_TOOLS: [string, string, string][] = [['merge', 'merge', 'Merge'], ['split', 'split', 'Split'], ['compress', 'zip', 'Compress'], ['to-word', 'word', 'PDF to Word'], ['scan', 'camera', 'Scan'], ['protect', 'lock', 'Protect']];

const suiteHost: SuiteHost = {
  engine,
  async openInReader(file, tool) {
    const { entry, bytes, notice } = await resolveEntry(file);
    const open = sessions.find((s) => s.entry.id === entry.id);
    if (open && open.entry.hash === entry.hash) activate(open); else { if (open) await closeTab(open, false); await openDocument(entry, bytes, notice); }
    if (tool === 'signature') await placeImage('signature');
    else if (tool) setTool(tool);
  },
  organise: (files) => mergeFromHome(files),
  async compare(a, b) {
    const da = await openPdf(await a.arrayBuffer(), a.name); if (!da) return;
    const db = await openPdf(await b.arrayBuffer(), b.name); if (!db) { engine.closeDocument(da).toPromise().catch(() => {}); return; }
    const { openCompare } = await import('./compare');
    openCompare(engine, { name: a.name, doc: da }, { name: b.name, doc: db }, () => { for (const d of [da, db]) engine.closeDocument(d).toPromise().catch(() => {}); });
  },
  scan() {
    import('./suite/scan/scanner').then((m) => m.openScanner({
      onDone: (pdf, name, o) => {
        const file = new File([pdf.slice().buffer as ArrayBuffer], name, { type: 'application/pdf' });
        if (o.ocr) openToolsPage('ocr', [file]);
        else suiteHost.openInReader(file).catch((e) => toast(`Could not open the scan: ${(e as Error).message}`, 'error'));
      },
    })).catch((e) => toast(`Could not open the scanner: ${(e as Error).message}`, 'error'));
  },
  designForm(file) {
    void Promise.all([import('./suite/forms'), file.arrayBuffer()]).then(([m, bytes]) => m.openFormDesigner(engine, { bytes, name: file.name }, {
      onSave: (out, name) => orgHost.saveAsNew(name, async () => ({ bytes: out.slice().buffer as ArrayBuffer, anns: [] })),
    })).catch((e) => toast(`Could not open the form designer: ${(e as Error).message}`, 'error'));
  },
  askPassword: async (name, wrong) => prompt(wrong ? `Wrong password for “${name}”. Try again:` : `“${name}” is password-protected. Password:`),
};

function openToolsPage(tool?: string, files?: File[]) {
  closePopover();
  import('./suite/hub').then((m) => m.openTools(suiteHost, { tool, files })).catch((e) => toast(`Could not open the tools: ${(e as Error).message}`, 'error'));
}

// ======================= Image tools (picture, signature, stamp) =======================

async function placeImage(kind: 'image' | 'signature' | 'stamp') {
  if (!S) return;
  closePopover();
  const img = kind === 'image' ? await pickPicture() : kind === 'signature' ? await signatureDialog() : await stampPicker();
  if (!img) return;
  pendingImage = img;
  setTool('image');
  toast('Click on the page to place it (or drag to set its size). Esc cancels.', 'info', 3500);
}

// ======================= Read aloud =======================

let ttsBar: HTMLElement | null = null;
function startReading(page?: number) {
  const s = S; if (!s) return;
  if (!ttsSupported) { toast('Speech is not available in this browser.', 'warn'); return; }
  if (!s.tts) {
    s.tts = new ReadAloud(s.viewer, (st) => renderTtsBar(s, st));
  }
  s.tts.rate = settings.ttsRate;
  s.tts.voice = speechSynthesis.getVoices().find((v) => v.voiceURI === settings.ttsVoice) ?? null;
  s.tts.start(page ?? s.viewer.current);
}
function renderTtsBar(s: Session, st: 'idle' | 'playing' | 'paused') {
  if (st === 'idle' || s !== S) { ttsBar?.remove(); ttsBar = null; return; }
  if (!ttsBar) { ttsBar = h('div', { class: 'tts-bar' }); document.body.append(ttsBar); }
  clear(ttsBar);
  const rate = h('select', { title: 'Speed' }, ...[0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => h('option', { value: String(r), selected: settings.ttsRate === r }, `${r}×`))) as HTMLSelectElement;
  rate.addEventListener('change', () => { settings.ttsRate = Number(rate.value); saveSettings(); if (s.tts) { s.tts.rate = settings.ttsRate; s.tts.start(s.viewer.current); } });
  ttsBar.append(icon('speak', 16), h('span', null, 'Reading aloud'),
    st === 'playing' ? btn('pause', 'Pause', () => s.tts?.pause()) : btn('play', 'Resume', () => s.tts?.resume()),
    btn('stop', 'Stop', () => s.tts?.stop()), rate);
}

// ======================= Presentation, split view, layout =======================

let presentPrev: { zoom: number | 'width' | 'page'; layout: Layout } | null = null;
async function togglePresentation() {
  const s = S; if (!s) return;
  if (document.body.classList.contains('presenting')) { if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); else exitPresentation(); return; }
  presentPrev = { zoom: s.viewer.zoom, layout: s.viewer.layoutMode };
  document.body.classList.add('presenting');
  closePopover();
  await document.documentElement.requestFullscreen?.().catch(() => {});
  const page = s.viewer.current;
  setTimeout(() => { s.viewer.setLayout('single'); s.viewer.setZoom('page'); s.viewer.goTo(page); s.viewer.root.focus(); }, 150);
}
function exitPresentation() {
  const s = S;
  document.body.classList.remove('presenting');
  if (s && presentPrev) { const page = s.viewer.current; s.viewer.setLayout(presentPrev.layout); s.viewer.setZoom(presentPrev.zoom); s.viewer.goTo(page); }
  presentPrev = null;
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('presenting')) exitPresentation(); });

function toggleSplit() {
  const s = S; if (!s) return;
  if (s.split) { s.split.destroy(); s.split = null; s.pane.classList.remove('split'); }
  else {
    s.split = new Viewer(engine, s.doc, makeHost(s, true));
    s.split.layoutMode = s.viewer.layoutMode;
    s.split.mount(s.pane);
    s.pane.classList.add('split');
    const page = s.viewer.current;
    requestAnimationFrame(() => { s.split!.setLayout(s.viewer.layoutMode); s.split!.setZoom('width'); s.split!.goTo(page); s.split!.redrawOverlays(); });
    toast('Split view: scroll each side independently.', 'info', 2500);
  }
  requestAnimationFrame(() => s.viewer.setZoom(s.viewer.zoom));
  renderTopbar();
}

function setLayout(l: Layout) {
  const s = S; if (!s) return;
  settings.layout = l; saveSettings();
  s.viewer.setLayout(l);
  s.split?.setLayout(l);
  toast(l === 'single' ? 'Single pages' : l === 'spread' ? 'Two-page spread' : 'Book view (cover on its own)', 'info', 1200);
}

// ======================= Views: home / reader =======================

let loadingCount = 0;
function showLoading(msg: string): () => void {
  loadingCount++;
  let el: HTMLElement | null = h('div', { class: 'loading-overlay' }, h('div', { class: 'loading' }, h('img', { src: `${BASE}logo.svg`, alt: '', class: 'loading-logo' }), h('p', null, msg)));
  document.body.append(el);
  return () => { if (el) { el.remove(); el = null; loadingCount--; } };
}

function activate(s: Session, fromUser = true) {
  if (S && S !== s) {
    S.savedView = S.viewer.viewState();
    S.tts?.stop();
    S.pane.classList.add('hidden');
  }
  closePopover();
  hideLinkPreview();
  const wasHome = view === 'home';
  S = s;
  s.lastActive = Date.now();
  view = 'reader';
  homeEl.classList.add('hidden');
  readerEl.classList.remove('hidden');
  if (!readerEl.firstChild) buildReader();
  if (!s.pane.isConnected) { mainEl.append(s.pane); s.viewer.mount(s.pane); }
  s.pane.classList.remove('hidden');
  if (fromUser && (s.savedView || wasHome)) {
    const v = s.savedView ?? s.viewer.viewState();
    requestAnimationFrame(() => { s.viewer.setZoom(s.viewer.zoom); s.viewer.restore(v.page, v.offset); });
  }
  history.replaceState(history.state, '', `#doc=${syncIdOf(s.entry)}`);
  syncBackGuard();
  document.title = `${s.entry.name} · Polar Puppy`;
  renderTabs(); renderTopbar(); renderSidebar(); renderNotes(); applyTool(); updateHistoryButtons();
  checkFolderBanner();
  setSaveStatus(s.dirty ? 'unsaved' : 'saved');
}

function goHome() {
  if (S) { S.savedView = S.viewer.viewState(); S.persistView.flush(); S.tts?.stop(); }
  closePopover();
  renderHome();
}

let homeSeq = 0;
async function renderHome() {
  const seq = ++homeSeq;
  view = 'home';
  readerEl.classList.add('hidden');
  homeEl.classList.remove('hidden');
  history.replaceState(history.state, '', location.pathname + location.search);
  syncBackGuard();
  document.title = 'Polar Puppy — PDF reader & notes';
  const lib = await listLibrary();
  const fstate = await folderState();
  const fh = await getFolderHandle();
  if (seq !== homeSeq || view !== 'home') return; // a newer render (or the reader) took over meanwhile
  // Re-renders (library changes, sync, theme) must not wipe what the user is typing.
  const keep = (sel: string) => {
    const el = homeEl.querySelector<HTMLInputElement>(sel);
    return el ? { value: el.value, focus: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd } : null;
  };
  const keptSearch = keep('.global-search'), keptFilter = keep('.lib-filter');
  const restore = (el: HTMLInputElement, k: ReturnType<typeof keep>) => {
    if (!k) return;
    el.value = k.value;
    if (k.focus) { el.focus({ preventScroll: true }); try { el.setSelectionRange(k.start, k.end); } catch { /* type=search */ } }
  };
  clear(homeEl);

  const allTags = [...new Set(lib.flatMap((e) => e.tags ?? []))].sort();
  let tagFilter: string | null = null;
  const grid = h('div', { class: 'lib-grid' });
  const filter = h('input', { class: 'lib-filter', type: 'search', placeholder: 'Filter by name, title, author or tag…' }) as HTMLInputElement;
  const tagRow = h('div', { class: 'tag-filter' });
  const drawTags = () => {
    clear(tagRow);
    if (!allTags.length) return;
    tagRow.append(icon('tag', 14),
      h('button', { class: `pill ${tagFilter ? '' : 'active'}`, type: 'button', onclick: () => { tagFilter = null; drawTags(); draw(); } }, 'All'),
      ...allTags.map((t) => h('button', { class: `pill ${tagFilter === t ? 'active' : ''}`, type: 'button', onclick: () => { tagFilter = tagFilter === t ? null : t; drawTags(); draw(); } }, `#${t}`)));
  };
  const draw = () => {
    clear(grid);
    const q = filter.value.toLowerCase();
    const items = lib.filter((e) => (!tagFilter || e.tags?.includes(tagFilter)) &&
      `${e.name} ${e.meta?.title ?? ''} ${e.meta?.author ?? ''} ${(e.tags ?? []).map((t) => `#${t}`).join(' ')}`.toLowerCase().includes(q));
    if (!items.length) grid.append(h('p', { class: 'empty' }, lib.length ? 'No matches.' : 'Nothing here yet — open a PDF and it will be remembered here.'));
    for (const e of items) grid.append(libCard(e, () => { lib.splice(lib.indexOf(e), 1); draw(); }, () => { allTags.splice(0, allTags.length, ...new Set(lib.flatMap((x) => x.tags ?? []))); allTags.sort(); drawTags(); draw(); }));
  };
  filter.addEventListener('input', draw);
  restore(filter, keptFilter);
  drawTags(); draw();

  // Global search
  const gq = h('input', { class: 'global-search', type: 'search', placeholder: 'Search inside all your PDFs, notes and highlights…', 'aria-label': 'Search everything' }) as HTMLInputElement;
  const gRegex = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const gResults = h('div', { class: 'global-results hidden' });
  let gSeq = 0;
  const runGlobal = debounce(async () => {
    const q = gq.value.trim();
    const my = ++gSeq;
    if (q.length < 2) { gResults.classList.add('hidden'); clear(gResults); return; }
    gResults.classList.remove('hidden');
    clear(gResults); gResults.append(h('p', { class: 'muted' }, 'Searching…'));
    const res = await searchAll(q, { regex: gRegex.checked });
    if (my !== gSeq) return;
    clear(gResults);
    if (!res.length) { gResults.append(h('p', { class: 'empty' }, 'Nothing found. (Page text is indexed when a PDF is opened.)')); return; }
    const kindLabel = { name: 'File', text: 'Page', note: 'Notes', ann: 'Annotation', bookmark: 'Bookmark' } as const;
    for (const r of res) {
      gResults.append(h('div', { class: 'gr-doc' },
        h('button', { class: 'gr-title', type: 'button', onclick: () => openEntry(r.entry) }, icon('pdf', 16), h('span', null, r.entry.name), h('span', { class: 'badge' }, String(r.total))),
        ...r.hits.map((x) => h('button', { class: 'gr-hit', type: 'button', onclick: () => openEntry(r.entry, { page: x.page, annId: x.annId }) },
          h('span', { class: 'kind' }, `${kindLabel[x.kind]}${x.page != null ? ` p. ${x.page + 1}` : ''}`),
          h('span', { class: 'ctx' }, x.before, h('mark', null, x.match), x.after)))));
    }
  }, 250);
  gq.addEventListener('input', runGlobal);
  gRegex.addEventListener('change', runGlobal);
  if (keptSearch?.value) setTimeout(() => { restore(gq, keptSearch); runGlobal(); }, 0);

  let folderCard: HTMLElement;
  if (!supportsFolders) {
    folderCard = h('div', { class: 'folder-card muted' }, icon('folder'), h('div', null,
      h('strong', null, 'Working copies are kept in browser storage'),
      h('p', null, 'Saving to a real folder on disk needs Chrome, Edge, Brave or Opera. Use Export to download your annotated PDF and notes.')));
  } else if (fstate === 'none') {
    folderCard = h('div', { class: 'folder-card' }, icon('folder'), h('div', null,
      h('strong', null, 'Choose a working folder'),
      h('p', null, 'Polar Puppy keeps a copy of each PDF you edit there, with annotations.json, notes.md, clips and the annotated PDF. Your originals are never changed. Tip: pick a folder inside Dropbox, OneDrive or iCloud to sync your notes across computers.')),
      h('button', { class: 'primary', onclick: async () => { try { await chooseFolder(); toast('Working folder set.', 'ok'); renderHome(); } catch { /* cancelled */ } } }, 'Choose folder'));
  } else {
    folderCard = h('div', { class: `folder-card ${fstate === 'granted' ? 'ok' : 'warn'}` }, icon('folder'), h('div', null,
      h('strong', null, `Working folder: ${fh?.name}`),
      h('p', null, fstate === 'granted' ? 'Connected — copies, notes and annotated PDFs are saved here.' : 'Click Reconnect to allow saving to this folder again (browsers ask once per visit).')),
      fstate !== 'granted' ? h('button', { class: 'primary', onclick: async () => { if (await reconnectFolder()) { toast('Folder reconnected.', 'ok'); renderHome(); } } }, 'Reconnect') : null,
      h('button', { class: 'ghost', onclick: async () => { try { await chooseFolder(); renderHome(); } catch { /* cancelled */ } } }, 'Change'));
  }

  const openDocs = sessions.length ? h('section', { class: 'open-docs' }, h('h2', null, 'Open'),
    h('div', { class: 'row wrap' }, ...sessions.map((s) => h('button', { class: 'open-doc', type: 'button', onclick: () => activate(s) }, icon('book', 16), s.entry.name)))) : null;

  const heroLogo = h('img', { src: `${BASE}logo.svg`, alt: 'Polar Puppy logo: a polar bear cub reading with glasses', class: 'hero-logo' });
  import('./mascot3d').then((m) => heroLogo.isConnected && m.mountMascot(heroLogo)).catch(() => {});
  homeEl.append(frost(), h('div', { class: 'home' },
    h('header', { class: 'home-top' },
      h('div', { class: 'brand' }, h('img', { src: `${BASE}logo.svg`, alt: '', class: 'brand-logo' }), h('span', null, 'Polar Puppy')),
      h('div', { class: 'grow' }),
      btn('command', `Command palette (${modKey}+K)`, () => openCommandPalette()),
      btn('keyboard', 'Keyboard shortcuts (?)', showHelp),
      btn(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 'Toggle light/dark (D)', toggleTheme),
      btn('settings', 'Settings', showSettings)),
    h('section', { class: 'hero' },
      heroLogo,
      h('div', null,
        h('h1', null, 'Read, highlight and take notes on PDFs.'),
        h('p', { class: 'sub' }, 'Runs entirely in your browser with PDFium WebAssembly. Your files never leave this computer.'),
        h('div', { class: 'hero-actions' },
          h('button', { class: 'primary big', onclick: () => pickFile() }, icon('open'), 'Open PDF'),
          h('button', { class: 'ghost big', onclick: () => newNotebookDialog(createNotebook), title: 'A notebook to write in: ruled, double-lined, grid, dotted, music or Cornell paper' }, icon('notebook'), 'New notebook'),
          h('button', { class: 'big shiny', onclick: () => openToolsPage(), title: 'Merge, split, compress, convert, scan, sign, protect and more. Works offline.' }, icon('tools'), 'PDF Tools', h('span', { class: 'new' }, 'new')),
          h('span', { class: 'hint' }, `or drop files anywhere · ${modKey}+O`)),
        h('div', { class: 'quick-tools' }, ...QUICK_TOOLS.map(([id, ic, label]) => h('button', { class: 'qt-chip', type: 'button', onclick: () => openToolsPage(id) }, icon(ic, 15), label)),
          h('button', { class: 'qt-chip more', type: 'button', onclick: () => openToolsPage() }, 'All tools', icon('right', 15))))),
    openDocs,
    h('section', { class: 'gsearch' }, h('div', { class: 'row' }, icon('search'), gq, h('label', { class: 'opt', title: 'Regular expression' }, gRegex, '.*')), gResults),
    folderCard,
    syncCard(),
    h('section', { class: 'recent' },
      h('div', { class: 'recent-head' }, h('h2', null, 'Library'), lib.length > 4 ? filter : null),
      tagRow, grid),
    h('footer', { class: 'home-foot' }, 'Polar Puppy · open source · works offline once loaded · ', h('a', { href: 'https://github.com/embedpdf/embed-pdf-viewer', target: '_blank', rel: 'noopener' }, 'PDFium engine by EmbedPDF'))));
  homeEl.dataset.rendered = String(seq); // lets tests (and anything else) know the fresh home screen is in place
}

function libCard(e: LibEntry, onRemoved: () => void, onTagsChanged: () => void) {
  const pct = e.pageCount ? Math.round((((e.view?.page ?? 0) + 1) / e.pageCount) * 100) : 0;
  const title = e.meta?.title && e.meta.title.toLowerCase() !== e.name.replace(/\.pdf$/i, '').toLowerCase() ? e.meta.title : null;
  const isOpen = sessions.some((s) => s.entry.id === e.id);
  const card = h('div', { class: `lib-card ${isOpen ? 'is-open' : ''}`, tabindex: '0', role: 'button', title: `Open ${e.name}` },
    h('div', { class: 'lib-thumb' }, e.thumb ? h('img', { src: e.thumb, alt: '' }) : icon('md', 34)),
    h('div', { class: 'lib-info' },
      h('div', { class: 'lib-name' }, e.name),
      title || e.meta?.author ? h('div', { class: 'lib-sub' }, [title, e.meta?.author].filter(Boolean).join(' · ')) : null,
      h('div', { class: 'lib-meta' }, `p. ${(e.view?.page ?? 0) + 1} / ${e.pageCount || '?'}`, e.annCount ? ` · ${e.annCount} notes` : '',
        e.readSeconds ? ` · ${fmtDuration(e.readSeconds)} read` : '', ` · ${relTime(e.openedAt)}`),
      e.tags?.length ? h('div', { class: 'tagrow' }, ...e.tags.map((t) => h('span', { class: 'tag' }, `#${t}`))) : null,
      h('div', { class: 'progress' }, h('span', { style: `width:${pct}%` }))),
    h('div', { class: 'lib-actions' },
      btn('tag', 'Tags / collections', (ev) => {
        ev.stopPropagation();
        const v = prompt('Tags for this PDF (comma separated), e.g. thesis, to-read', (e.tags ?? []).join(', '));
        if (v == null) return;
        e.tags = [...new Set(v.split(',').map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))];
        for (const s of sessions) if (s.entry.id === e.id) s.entry.tags = e.tags;
        putEntry(e).then(onTagsChanged);
      }),
      btn('open', 'Locate file (relink a moved PDF)', (ev) => { ev.stopPropagation(); pickFile(e.id); }),
      btn('x', 'Remove from library (files are kept)', async (ev) => {
        ev.stopPropagation();
        const open = sessions.find((s) => s.entry.id === e.id);
        if (open) await closeTab(open, false);
        await removeEntry(e.id); await dropIndex(e.id); onRemoved();
      })),
  );
  card.addEventListener('click', () => openEntry(e));
  card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openEntry(e); });
  return card;
}

// ======================= Reader layout =======================

let tabsEl: HTMLElement, sidebarEl: HTMLElement, notesEl: HTMLElement, mainEl: HTMLElement, topbarEl: HTMLElement, bannerEl: HTMLElement;

function buildReader() {
  tabsEl = h('nav', { class: 'tabstrip', 'aria-label': 'Open documents' });
  topbarEl = h('header', { class: 'topbar' });
  sidebarEl = h('aside', { class: 'sidebar' });
  notesEl = h('aside', { class: 'notes-panel' });
  mainEl = h('main', { class: 'main' });
  bannerEl = h('div', { class: 'banner hidden' });
  const center = h('div', { class: 'center' }, bannerEl, mainEl);
  readerEl.append(tabsEl, topbarEl, h('div', { class: 'body' }, sidebarEl, center, notesEl));
  center.addEventListener('pointerdown', closeOverlayPanels);
  // picking a page, heading, hit or note in the floating sidebar takes you there and gets out of the way
  sidebarEl.addEventListener('click', (e) => {
    if (narrow.matches && (e.target as HTMLElement).closest('.thumb, .ol-row, .bm-row, .hit-item, .ann-item')) setTimeout(closeOverlayPanels, 120);
  });
}

function renderTabs() {
  if (!tabsEl) return;
  clear(tabsEl);
  tabsEl.append(btn('home', 'Library', goHome, { class: 'tab-home' }));
  for (const s of sessions) {
    const t = h('div', { class: `doc-tab ${s === S ? 'active' : ''}`, title: s.entry.name, role: 'tab' },
      h('button', { class: 'doc-tab-name', type: 'button', onclick: () => activate(s) }, s.entry.name.replace(/\.pdf$/i, '')),
      btn('x', 'Close tab', (e) => { e.stopPropagation(); closeTab(s); }, { class: 'doc-tab-x' }));
    t.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(s); });
    tabsEl.append(t);
  }
  tabsEl.append(btn('plus', `Open another PDF (${modKey}+O)`, () => pickFile(), { class: 'tab-add' }));
}

async function checkFolderBanner() {
  if (!bannerEl) return;
  if ((await folderState()) !== 'needs-permission') { bannerEl.classList.add('hidden'); return; }
  const fh = await getFolderHandle();
  clear(bannerEl);
  bannerEl.append(icon('plug'), h('span', null, `Working folder “${fh?.name}” is disconnected — changes are being kept in browser storage.`),
    h('button', { class: 'primary small', onclick: async () => {
      if (await reconnectFolder()) {
        bannerEl.classList.add('hidden'); toast('Reconnected — saving to folder.', 'ok');
        for (const s of sessions) { s.dirty = true; await saveSidecars(s); if (settings.autosavePdf) savePdf(s, false); }
      }
    } }, 'Reconnect'));
  bannerEl.classList.remove('hidden');
}

function refreshChrome() { if (S && view === 'reader') { renderTopbar(); applyTool(); renderSidebar(); } }

const SHAPES: [Tool, string][] = [['box', 'Rectangle (B)'], ['ellipse', 'Ellipse'], ['line', 'Line (L)'], ['arrow', 'Arrow (A)'], ['polygon', 'Polygon — click points, double-click or Enter to finish']];

function toolBtn(t: Tool, iconName: string, title: string, extra = '') {
  return btn(iconName, title, () => setTool(tool === t && t !== 'select' ? 'select' : t), { class: `tool ${tool === t ? 'active' : ''} ${extra}`, dataset: { tool: t } });
}

function dropdown(anchor: HTMLElement, items: (HTMLElement | null)[]) {
  const r = anchor.getBoundingClientRect();
  popover(h('div', { class: 'menu' }, ...items), { x: r.left + r.width / 2, y: r.bottom - 4 }, undefined, 'menu-pop');
}
const menuItem = (ic: string, label: string, fn: () => void, hint = '', active = false) =>
  h('button', { class: `menu-item ${active ? 'active' : ''}`, type: 'button', onclick: () => { closePopover(); fn(); } }, icon(ic, 16), h('span', null, label), hint ? h('kbd', null, hint) : null);

function renderTopbar() {
  const s = S; if (!s || !topbarEl) return;
  clear(topbarEl);
  const pageInput = h('input', { class: 'page-input', value: String(s.viewer.current + 1), 'aria-label': 'Page number', inputmode: 'numeric' }) as HTMLInputElement;
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const n = parseInt(pageInput.value, 10); if (n >= 1 && n <= s.doc.pageCount) jump(n - 1); pageInput.blur(); }
    if (e.key === 'Escape') pageInput.blur();
  });
  pageInput.addEventListener('focus', () => pageInput.select());
  const isShape = SHAPES.some(([t]) => t === tool);
  const shapeBtn = btn(isShape ? tool : shapeTool, 'Shapes: rectangle, ellipse, line, arrow, polygon', (e) => dropdown(e.currentTarget as HTMLElement,
    SHAPES.map(([t, label]) => menuItem(t, label, () => { shapeTool = t; setTool(t); }, '', tool === t))), { class: `tool ${isShape ? 'active' : ''}` });
  const insertBtn = btn('image', 'Insert picture, signature or stamp', (e) => dropdown(e.currentTarget as HTMLElement, [
    menuItem('image', 'Picture…', () => placeImage('image')),
    menuItem('signature', 'Signature…', () => placeImage('signature')),
    menuItem('stamp', 'Stamp…', () => placeImage('stamp')),
  ]), { class: `tool ${tool === 'image' ? 'active' : ''}` });

  topbarEl.append(
    h('div', { class: 'tb-group' },
      btn('panelLeft', 'Toggle sidebar ([)', toggleSidebar, { class: settings.sidebar ? 'on' : '' }),
      btn('back', 'Back (Alt+←)', goBack, { class: `back-btn ${s.back.length ? '' : 'hidden'}` }),
      btn('forward', 'Forward (Alt+→)', goForward, { class: `fwd-btn ${s.fwd.length ? '' : 'hidden'}` }),
      h('div', { class: 'doc-title' },
        h('span', { class: 'name', title: s.entry.name }, s.entry.meta?.title || s.entry.name),
        h('span', { class: `save-status ${saveStatus}` }))),
    h('div', { class: 'tb-group tools' },
      toolBtn('select', 'select', 'Select & annotate text (V)'),
      toolBtn('highlight', 'highlight', 'Highlighter: selected text is highlighted instantly (H)'),
      toolBtn('ink', 'ink', 'Pen — pressure-sensitive with a stylus (P)'),
      shapeBtn,
      toolBtn('text', 'text', 'Text box (T)'),
      toolBtn('note', 'note', 'Sticky note (N)'),
      insertBtn,
      toolBtn('edit', 'edit', 'Edit existing text: click a line to replace it (X)'),
      toolBtn('redact', 'redact', 'Redact: select text or drag over an area (R)'),
      toolBtn('eraser', 'eraser', 'Eraser (E)'),
      h('span', { class: 'sep' }),
      h('div', { class: 'tb-colors' }, tool === 'ink'
        ? colorChips(penColor, (hex) => { penColor = hex; localStorage.setItem('pp-pen-color', hex); renderTopbar(); if (S?.selected) updateAnn(S.selected, { color: hex }); }, PEN_COLORS)
        : colorChips(color, (hex) => { color = hex; refreshColor(); if (S?.selected) updateAnn(S.selected, { color: hex }); })),
      ['ink', 'ellipse', 'line', 'arrow', 'polygon'].includes(tool) ? inkWidthControl() : null,
      h('span', { class: 'sep' }),
      btn('undo', `Undo (${modKey}+Z)`, undo, { class: 'undo-btn' }),
      btn('redo', `Redo (${modKey}+Shift+Z)`, redo, { class: 'redo-btn' })),
    h('div', { class: 'tb-group' },
      h('div', { class: 'pager' }, pageInput, h('span', { class: 'of' }, `/ ${s.doc.pageCount}`)),
      h('span', { class: 'sep' }),
      btn('zoomOut', 'Zoom out (-)', () => s.viewer.zoomBy(1 / 1.15), { class: 'wide-only' }),
      h('button', { class: 'zoom-label', title: 'Fit width (0) — click to toggle fit page', type: 'button', onclick: () => s.viewer.setZoom(s.viewer.zoom === 'width' ? 'page' : 'width') }, `${Math.round(s.viewer.scale * 100)}%`),
      btn('zoomIn', 'Zoom in (+)', () => s.viewer.zoomBy(1.15), { class: 'wide-only' }),
      toolBtn('zoom', 'zoom', 'Zoom tool: drag a box to zoom into it; click to zoom in, Alt+click to zoom out (Z)', 'wide-only'),
      h('span', { class: 'sep wide-only' }),
      btn('search', `Search (${modKey}+F)`, () => openSearch()),
      btn('bookmarkAdd', `Bookmark this spot (${modKey}+B)`, addBookmark, { class: 'wide-only' }),
      btn('organise', 'Organise pages: reorder, rotate, delete, merge, split (O)', () => organiseCurrent(), { class: 'wide-only' }),
      btn('save', `Save annotated PDF to working folder (${modKey}+S)`, () => savePdf(s, true), { class: 'wide-only' }),
      btn('notes', 'Notes panel (])', toggleNotes, { class: settings.notesPanel ? 'on' : '' }),
      syncIndicator(),
      btn('settings', 'More', (e) => showMoreMenu(e.currentTarget as HTMLElement))),
  );
  setSaveStatus(saveStatus);
  updateUndoButtons();
}

function inkWidthControl() {
  const r = h('input', { type: 'range', min: '0.5', max: '10', step: '0.5', value: String(settings.inkWidth), class: 'ink-width', title: 'Line width' }) as HTMLInputElement;
  r.addEventListener('input', () => { settings.inkWidth = Number(r.value); saveSettings(); });
  return r;
}

function updateUndoButtons() {
  document.querySelector('.undo-btn')?.toggleAttribute('disabled', !S?.undo.length);
  document.querySelector('.redo-btn')?.toggleAttribute('disabled', !S?.redo.length);
}

function refreshColor() {
  if (tool === 'ink') return; // the toolbar shows ink colours then
  document.querySelectorAll('.tb-colors .chip').forEach((c, i) => c.classList.toggle('active', settings.colors[i]?.hex === color));
}

function setTool(t: Tool) {
  tool = t;
  if (SHAPES.some(([x]) => x === t)) shapeTool = t;
  if (t !== 'image') pendingImage = null;
  closePopover();
  if (!['select', 'highlight', 'redact'].includes(t)) document.getSelection()?.removeAllRanges();
  renderTopbar();
  applyTool();
}

function applyTool() { for (const s of sessions) { s.viewer.root.setAttribute('data-tool', tool); s.split?.root.setAttribute('data-tool', tool); } }

function showMoreMenu(anchor: HTMLElement) {
  const s = S; if (!s) return;
  const sub = (label: string) => h('div', { class: 'menu-label' }, label);
  dropdown(anchor, [
    ...(narrow.matches ? [menuItem('bookmarkAdd', 'Bookmark this spot', addBookmark), h('hr')] : []),
    ...(s.entry.notebook ? [sub('Notebook'),
      menuItem('blank', 'Add page at the end', () => editNotebook(s, { kind: 'insert', at: s.doc.pageCount })),
      menuItem('blank', 'Insert page after this one', () => editNotebook(s, { kind: 'insert', at: s.viewer.current + 1 })),
      menuItem('layers', `Paper of this page: ${paperLabel(s.entry.notebook.pages[s.viewer.current]?.p ?? 'plain')}…`, () => paperMenu(anchor, s.entry.notebook!.pages[s.viewer.current]?.p, (p) => editNotebook(s, { kind: 'paper', at: s.viewer.current, paper: p }))),
      menuItem('pageMinus', 'Delete this page', () => editNotebook(s, { kind: 'delete', at: s.viewer.current })),
      h('hr')] : []),
    sub('Export'),
    menuItem('pdf', 'Download annotated PDF', () => downloadPdf('annotated')),
    menuItem('layers', 'Download flattened PDF (annotations burned in)', () => downloadPdf('flattened')),
    menuItem('md', 'Notes & highlights (Markdown)', () => download(buildMarkdown(s.entry.name, s.notes, s.anns, settings.colors, { bookmarks: s.bookmarks }), `${safeName(s.entry.name)} - notes.md`)),
    menuItem('csv', 'Annotations as CSV (spreadsheet)', () => download(buildCsv(s.anns, settings.colors), `${safeName(s.entry.name)} - annotations.csv`)),
    menuItem('json', 'Annotations (JSON)', () => download(sidecarJson(s.entry, docData(s)), `${safeName(s.entry.name)} - annotations.json`)),
    menuItem('images', 'Pages as images…', () => T.exportImagesDialog(toolsHost)),
    menuItem('redact', 'Apply redactions → new PDF…', applyRedactions),
    h('hr'),
    sub('Pages & tools'),
    menuItem('organise', 'Organise pages…', () => organiseCurrent(), 'O'),
    menuItem('merge', 'Merge with other PDFs…', () => organiseCurrent('insert')),
    menuItem('split', 'Split / extract pages…', () => organiseCurrent('split')),
    menuItem('crop', 'Crop pages…', () => T.cropDialog(toolsHost)),
    menuItem('numbers', 'Page numbers, headers & watermark…', () => T.stampDialog(toolsHost)),
    menuItem('download', 'Compress…', () => T.compressDialog(toolsHost)),
    menuItem('ocr', 'Recognise text (OCR)…', () => T.ocrDialog(toolsHost)),
    menuItem('compare', 'Compare with another PDF…', () => T.compareFlow(toolsHost)),
    menuItem('lock', 'Properties & password…', () => T.propertiesDialog(toolsHost)),
    menuItem('edit', 'Create a fillable form…', async () => {
      closePopover();
      try { const bytes = await buildFor(s); suiteHost.designForm!(new File([bytes], s.entry.name, { type: 'application/pdf' })); }
      catch (e) { toast((e as Error).message, 'error'); }
    }),
    menuItem('tools', 'PDF Tools with this file…', async () => {
      closePopover();
      try { const bytes = await buildFor(s); openToolsPage(undefined, [new File([bytes], s.entry.name.replace(/\.pdf$/i, '') + '.pdf', { type: 'application/pdf' })]); }
      catch (e) { toast((e as Error).message, 'error'); }
    }),
    h('hr'),
    sub('View'),
    menuItem('book', 'Single page', () => setLayout('single'), '', s.viewer.layoutMode === 'single'),
    menuItem('book', 'Two-page spread', () => setLayout('spread'), '', s.viewer.layoutMode === 'spread'),
    menuItem('book', 'Book (cover alone)', () => setLayout('book'), '', s.viewer.layoutMode === 'book'),
    menuItem('splitView', s.split ? 'Close split view' : 'Split view (same document twice)', toggleSplit, '\\'),
    menuItem('present', 'Presentation mode', togglePresentation, 'F5'),
    ttsSupported ? menuItem('speak', 'Read aloud from this page', () => startReading()) : null,
    menuItem('palette', `Page colours: ${settings.tint}`, cycleTint, 'I'),
    menuItem(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 'Light / dark theme', toggleTheme, 'D'),
    h('hr'),
    menuItem('share', 'Copy link to this page', () => copy(deepLink(s, s.viewer.current), 'Link copied (works in this browser)')),
    menuItem('quote', 'Copy citation for this page', () => copy(citation(s, s.viewer.current), 'Citation copied')),
    menuItem('history', 'Versions & restore…', showVersions),
    menuItem('info', 'Document info & reading stats', showDocInfo),
    menuItem('command', 'Command palette', () => openCommandPalette(), `${modKey}+K`),
    menuItem('folder', 'Working folder & settings', showSettings),
    menuItem('keyboard', 'Keyboard shortcuts', showHelp, '?'),
  ]);
}

function toggleSidebar() {
  settings.sidebar = !settings.sidebar;
  if (settings.sidebar && narrow.matches && settings.notesPanel) { settings.notesPanel = false; renderNotes(); }
  saveSettings(); renderSidebar(); renderTopbar();
}
function toggleNotes() {
  settings.notesPanel = !settings.notesPanel;
  if (settings.notesPanel && narrow.matches && settings.sidebar) { settings.sidebar = false; renderSidebar(); }
  saveSettings(); renderNotes(); renderTopbar();
}
/** On narrow screens the panels cover the page: close them when the user goes back to reading. */
function closeOverlayPanels() {
  if (!narrow.matches || (!settings.sidebar && !settings.notesPanel)) return;
  if (settings.sidebar) { settings.sidebar = false; renderSidebar(); }
  if (settings.notesPanel) { settings.notesPanel = false; renderNotes(); }
  saveSettings(); renderTopbar();
}

// ======================= Notebooks =======================

const nbTitle = (e: LibEntry) => e.name.replace(/\.pdf$/i, '');

/** A notebook's PDF, rebuilt from its description. When it changed, store it and update the entry. */
async function notebookBytes(entry: LibEntry): Promise<ArrayBuffer> {
  const bytes = buildNotebookPdf(entry.notebook!, nbTitle(entry));
  const hash = await sha256(bytes);
  if (hash !== entry.hash || !entry.storedCopy) {
    Object.assign(entry, { hash, size: bytes.byteLength, pageCount: entry.notebook!.pages.length, textIndexed: undefined, storedCopy: true });
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const targets = new Set<Backend>([await getBrowserBackend()]);
    const fb = await getFolderBackend();
    if (fb) targets.add(fb);
    for (const b of targets) await b.write(`${entry.folder}/original.pdf`, blob).catch((e) => console.warn('notebook copy', e));
    await putEntry(entry);
  }
  return bytes;
}

async function createNotebook(c: NotebookChoice) {
  const size = SIZES[c.size];
  const [w, ht] = c.landscape ? [size.h, size.w] : [size.w, size.h];
  const spec: NotebookSpec = { id: uid(), pages: [{ p: c.paper, w, h: ht }] };
  const title = c.name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Notebook';
  const file = new File([buildNotebookPdf(spec, title)], `${title}.pdf`, { type: 'application/pdf' });
  const { entry } = await resolveEntry(file);
  entry.notebook = spec;
  const bytes = await notebookBytes(entry);
  await openDocument(entry, bytes, 'same');
  setTool('ink');
  toast('Notebook ready — write with the pen. “Add page” is at the end of the notebook.', 'ok', 4500);
}

type NotebookOp = { kind: 'insert'; at: number; paper?: PaperId } | { kind: 'delete'; at: number } | { kind: 'paper'; at: number; paper: PaperId };

/** Add, remove or re-paper a page, keep every annotation on its page, and reopen the notebook in place. */
async function editNotebook(s: Session, op: NotebookOp) {
  const spec = s.entry.notebook;
  if (!spec) return;
  const pages = [...spec.pages];
  let shift: (page: number) => number | null = (p) => p;
  let goTo = op.at;
  if (op.kind === 'insert') {
    const ref = pages[Math.min(Math.max(0, op.at - 1), pages.length - 1)];
    pages.splice(op.at, 0, { ...ref, p: op.paper ?? ref.p });
    shift = (p) => (p >= op.at ? p + 1 : p);
  } else if (op.kind === 'delete') {
    if (pages.length <= 1) { toast('A notebook needs at least one page.', 'warn'); return; }
    const n = s.anns.filter((a) => a.page === op.at).length;
    if (n && !confirm(`Delete page ${op.at + 1} and the ${n} item${n === 1 ? '' : 's'} written on it?`)) return;
    pages.splice(op.at, 1);
    shift = (p) => (p === op.at ? null : p > op.at ? p - 1 : p);
    goTo = Math.min(op.at, pages.length - 1);
  } else {
    if (pages[op.at].p === op.paper) return;
    pages[op.at] = { ...pages[op.at], p: op.paper };
  }
  const remap = <X extends { page: number }>(xs: X[]) => xs.flatMap((x) => { const q = shift(x.page); return q == null ? [] : [{ ...x, page: q }]; });
  s.anns = remap(s.anns);
  s.bookmarks = remap(s.bookmarks);
  s.entry.notebook = { ...spec, pages };
  const bytes = await notebookBytes(s.entry);
  s.dirty = true;
  await saveSidecars(s);
  const hadPdfChanges = s.pdfDirty;
  s.pdfDirty = false; // the annotated copy is rebuilt from the new pages below, not from the old ones
  const at = sessions.indexOf(s);
  await closeTab(s, false);
  await openDocument(s.entry, bytes, 'same', { page: goTo });
  const ns = sessions.find((x) => x.entry.id === s.entry.id);
  if (ns) {
    if (at >= 0 && sessions.indexOf(ns) !== at) { sessions.splice(sessions.indexOf(ns), 1); sessions.splice(at, 0, ns); renderTabs(); }
    if (hadPdfChanges || s.anns.length) { ns.pdfDirty = true; ns.savePdfSoon(); }
  }
  setTool(tool === 'select' ? 'ink' : tool);
}

function paperMenu(anchor: HTMLElement, current: PaperId | undefined, pick: (p: PaperId) => void) {
  dropdown(anchor, [h('div', { class: 'menu-label' }, 'Paper'), ...PAPERS.map((p) => menuItem('layers', p.label, () => pick(p.id), '', p.id === current))]);
}

/** Shown after the last page of a notebook. */
function notebookFooter(s: Session): HTMLElement {
  const more = btn('down', 'Add a page with different paper', (e) => paperMenu(e.currentTarget as HTMLElement, undefined, (p) => editNotebook(s, { kind: 'insert', at: s.doc.pageCount, paper: p })), { class: 'nb-more' });
  return h('div', { class: 'nb-footer' },
    h('div', { class: 'nb-add-group' },
      h('button', { class: 'nb-add', type: 'button', onclick: () => editNotebook(s, { kind: 'insert', at: s.doc.pageCount }) }, icon('blank', 18), 'Add page'),
      more));
}

// ======================= Sidebar =======================

let sidebarBody: HTMLElement;
let thumbIO: IntersectionObserver | null = null;

function renderSidebar() {
  const s = S; if (!s || !sidebarEl) return;
  clear(sidebarEl);
  sidebarEl.classList.toggle('hidden', !settings.sidebar);
  if (!settings.sidebar) return;
  const tab = (id: Settings['sidebarTab'], ic: string, label: string, count?: number) =>
    h('button', { class: `tab ${settings.sidebarTab === id ? 'active' : ''}`, title: label, type: 'button', dataset: { tab: id }, onclick: () => { settings.sidebarTab = id; saveSettings(); renderSidebar(); if (id === 'search') document.querySelector<HTMLInputElement>('.search-input')?.focus(); } },
      icon(ic, 16), h('span', null, label), count ? h('span', { class: 'badge' }, String(count)) : null);
  sidebarBody = h('div', { class: 'sb-body' });
  sidebarEl.append(
    h('div', { class: 'tabs' },
      tab('thumbs', 'thumbs', 'Pages'),
      tab('outline', 'outline', 'Outline', s.bookmarks.length),
      tab('annots', 'highlight', 'Notes', s.anns.length),
      tab('search', 'search', 'Search')),
    sidebarBody);
  renderSidebarBody(true);
}

function renderSidebarBody(full = false) {
  const s = S; if (!s || !settings.sidebar || !sidebarBody) return;
  const badge = sidebarEl.querySelector('.tab[data-tab="annots"] .badge');
  if (badge) badge.textContent = String(s.anns.length);
  else if (s.anns.length && !full) { renderSidebar(); return; }
  const bbadge = sidebarEl.querySelector('.tab[data-tab="outline"] .badge');
  if (bbadge) bbadge.textContent = String(s.bookmarks.length);
  switch (settings.sidebarTab) {
    case 'thumbs': if (full) renderThumbs(); break;
    case 'outline': renderOutline(full); break;
    case 'annots': renderAnnList(); break;
    case 'search': renderSearchPanel(full); break;
  }
}

function renderThumbs() {
  const s = S; if (!s) return;
  thumbIO?.disconnect();
  const list = h('div', { class: 'thumbs' });
  thumbIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target as HTMLElement;
      thumbIO!.unobserve(el);
      const p = s.doc.pages[Number(el.dataset.index)];
      engine.renderPage(s.doc, p, { scaleFactor: 160 / p.size.width, dpr: Math.min(devicePixelRatio, 2), withAnnotations: true, imageType: 'image/webp' }).toPromise()
        .then((b) => { el.querySelector('img')!.src = URL.createObjectURL(b); }).catch(() => {});
    }
  }, { root: sidebarBody, rootMargin: '300px 0px' });
  for (const p of s.doc.pages) {
    const has = s.anns.some((a) => a.page === p.index);
    const bm = s.bookmarks.some((b) => b.page === p.index);
    const t = h('button', { class: `thumb ${p.index === s.viewer.current ? 'current' : ''}`, type: 'button', dataset: { index: String(p.index) }, onclick: () => jump(p.index) },
      h('div', { class: 'thumb-img', style: `aspect-ratio:${p.size.width}/${p.size.height}` }, h('img', { alt: '' })),
      h('span', null, String(p.index + 1), has ? h('i', { class: 'dot' }) : null, bm ? h('i', { class: 'bm' }) : null));
    list.append(t);
    thumbIO.observe(t);
  }
  clear(sidebarBody);
  sidebarBody.append(h('div', { class: 'thumbs-head' }, h('button', { class: 'ghost small', type: 'button', onclick: () => organiseCurrent() }, icon('organise', 14), 'Organise pages')), list);
  requestAnimationFrame(() => list.querySelector('.thumb.current')?.scrollIntoView({ block: 'center' }));
}

let outlineCache: { doc: PdfDocumentObject; items: PdfBookmarkObject[] } | null = null;

async function renderOutline(full: boolean) {
  const s = S; if (!s) return;
  if (!full && document.activeElement?.classList.contains('bm-title')) return;   // don't steal focus while renaming
  const bmBox = h('div', { class: 'my-bookmarks' }, h('div', { class: 'sb-head' }, h('h4', null, 'My bookmarks'), h('span', { class: 'grow' }),
    h('button', { class: 'ghost small', type: 'button', onclick: addBookmark }, icon('bookmarkAdd', 14), 'Add')));
  if (!s.bookmarks.length) bmBox.append(h('p', { class: 'empty small' }, `Press ${modKey}+B to bookmark the spot you are reading.`));
  for (const b of s.bookmarks) {
    const title = h('input', { class: 'bm-title', value: b.title, dataset: { id: b.id }, 'aria-label': 'Bookmark name' }) as HTMLInputElement;
    title.addEventListener('change', () => { b.title = title.value.trim() || `Page ${b.page + 1}`; markChanged(s, 'ann'); redraw(s, [b.page]); });
    title.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') { title.blur(); s.viewer.root.focus(); } });
    bmBox.append(h('div', { class: 'bm-row' },
      h('button', { class: 'bm-go', type: 'button', title: 'Go to bookmark', onclick: () => jump(b.page, b.y) }, icon('bookmark', 14), h('span', { class: 'pg' }, String(b.page + 1))),
      title,
      btn('x', 'Remove bookmark', () => { snapshot(s); s.bookmarks = s.bookmarks.filter((x) => x !== b); afterAnnChange(s, [b.page]); renderOutline(true); })));
  }
  clear(sidebarBody);
  const pdfBox = h('div', { class: 'pdf-outline' }, h('div', { class: 'sb-head' }, h('h4', null, 'Document outline')));
  sidebarBody.append(bmBox, pdfBox);
  if (outlineCache?.doc !== s.doc) {
    const { bookmarks } = await engine.getBookmarks(s.doc).toPromise().catch(() => ({ bookmarks: [] as PdfBookmarkObject[] }));
    outlineCache = { doc: s.doc, items: bookmarks };
  }
  if (S !== s || settings.sidebarTab !== 'outline') return;
  const items = outlineCache.items;
  if (!items.length) { pdfBox.append(h('p', { class: 'empty small' }, 'This PDF has no outline.')); return; }
  const pageOf = (b: PdfBookmarkObject): number | null => {
    const d = b.target ? linkDest(b.target) : null;
    return d && 'page' in d ? d.page : null;
  };
  const build = (list: PdfBookmarkObject[], depth: number): HTMLElement => h('ul', { class: 'outline' }, ...list.map((b) => {
    const pg = pageOf(b);
    const kids = b.children?.length ? build(b.children, depth + 1) : null;
    const li = h('li', null,
      h('div', { class: 'ol-row' },
        kids ? h('button', { class: 'twisty', type: 'button', onclick: (e: Event) => { e.stopPropagation(); li.classList.toggle('collapsed'); } }, icon('down', 14)) : h('span', { class: 'twisty-sp' }),
        h('button', { class: 'ol-title', type: 'button', onclick: () => pg != null && jump(pg) }, h('span', null, b.title), pg != null ? h('span', { class: 'pg' }, String(pg + 1)) : null)),
      kids);
    if (depth > 0 && kids) li.classList.add('collapsed');
    return li;
  }));
  pdfBox.append(build(items, 0));
}

let annFilter: { color: string | null; type: AnnType | null; q: string } = { color: null, type: null, q: '' };

function renderAnnList() {
  const s = S; if (!s) return;
  const keepFocus = document.activeElement?.classList.contains('ann-search');
  clear(sidebarBody);
  const q = h('input', { class: 'ann-search', type: 'search', placeholder: 'Filter notes…', value: annFilter.q }) as HTMLInputElement;
  q.addEventListener('input', () => { annFilter.q = q.value; drawList(); });
  const chips = h('div', { class: 'chips filter' },
    h('button', { class: `chip all ${annFilter.color ? '' : 'active'}`, type: 'button', title: 'All colours', onclick: () => { annFilter.color = null; renderAnnList(); } }, 'All'),
    ...settings.colors.map((c) => h('button', {
      class: `chip ${annFilter.color === c.hex ? 'active' : ''}`, style: `--c:${c.hex}`, title: c.label, type: 'button',
      onclick: () => { annFilter.color = annFilter.color === c.hex ? null : c.hex; renderAnnList(); },
    })));
  const typeSel = h('select', { class: 'type-filter', 'aria-label': 'Filter by type' },
    h('option', { value: '' }, 'All types'),
    ...(Object.keys(TYPE_LABEL) as AnnType[]).filter((t) => s.anns.some((a) => a.type === t)).map((t) => h('option', { value: t, selected: annFilter.type === t }, TYPE_LABEL[t]))) as HTMLSelectElement;
  typeSel.addEventListener('change', () => { annFilter.type = (typeSel.value || null) as AnnType | null; drawList(); });
  const list = h('div', { class: 'ann-list' });
  const drawList = () => {
    clear(list);
    const ql = annFilter.q.toLowerCase();
    const items = s.anns
      .filter((a) => (!annFilter.color || a.color.toLowerCase() === annFilter.color.toLowerCase()) && (!annFilter.type || a.type === annFilter.type))
      .filter((a) => !ql || `${a.quote ?? ''} ${a.text ?? ''} ${a.comment ?? ''} ${(a.tags ?? []).join(' ')}`.toLowerCase().includes(ql))
      .sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
    if (!items.length) {
      list.append(h('p', { class: 'empty' }, s.anns.length ? 'Nothing matches the filter.' : 'Select text to highlight it, or use the pen, shapes, text box, note and area tools. Everything you mark shows up here.'));
      return;
    }
    let page = -1;
    for (const a of items) {
      if (a.page !== page) { page = a.page; list.append(h('div', { class: 'ann-page' }, `Page ${page + 1}`)); }
      const label = MARKUP.includes(a.type) ? settings.colors.find((c) => c.hex.toLowerCase() === a.color.toLowerCase())?.label : undefined;
      const clip = a.type === 'box' || a.type === 'image' ? h('img', { class: 'ann-clip', alt: '' }) as HTMLImageElement : null;
      if (clip && a.type === 'image') clip.src = a.img ?? '';
      else if (clip) clipUrl(s, a, 220).then((u) => { if (u) clip.src = u; });
      const it = h('div', { class: `ann-item ${s.selected === a.id ? 'active' : ''}`, dataset: { id: a.id }, tabindex: '0', style: `--c:${a.color}` },
        h('div', { class: 'ann-head' }, icon(a.type, 14), h('span', null, a.type === 'image' && a.imgKind ? a.imgKind[0].toUpperCase() + a.imgKind.slice(1) : TYPE_LABEL[a.type]), label ? h('span', { class: 'lbl' }, label) : null,
          referencedInNotes(s, a.id) ? h('span', { class: 'ref', title: 'Cited in your notes' }, icon('notes', 12)) : null),
        a.quote ? h('div', { class: 'quote' }, a.quote) : null,
        a.text && a.type === 'text' ? h('div', { class: 'quote' }, a.text) : null,
        a.type === 'edit' ? h('div', { class: 'quote' }, h('del', null, a.quote ?? ''), ' → ', h('ins', null, a.text ?? '')) : null,
        clip,
        a.comment ? h('div', { class: 'cmt' }, a.comment) : null,
        a.tags?.length ? h('div', { class: 'tagrow' }, ...a.tags.map((t) => h('span', { class: 'tag' }, `#${t}`))) : null);
      const open = () => { s.viewer.scrollToAnn(a); select(a.id); setTimeout(() => openAnnEditor(a, false), 60); };
      it.addEventListener('click', open);
      it.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
      list.append(it);
    }
  };
  drawList();
  sidebarBody.append(h('div', { class: 'ann-tools' }, q, h('div', { class: 'row' }, chips, typeSel)), list);
  if (keepFocus) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}

function renderSearchPanel(full: boolean) {
  const s = S; if (!s) return;
  let inp = sidebarBody.querySelector<HTMLInputElement>('.search-input');
  if (full || !inp) {
    clear(sidebarBody);
    inp = h('input', { class: 'search-input', type: 'search', placeholder: 'Search in document…', value: s.search.query }) as HTMLInputElement;
    const input = inp;
    input.addEventListener('input', () => runSearchSoon(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { if (s.search.query !== input.value) runSearch(input.value); else stepSearch(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { input.value = ''; runSearch(''); s.viewer.root.focus(); }
    });
    const opt = (label: string, key: 'caseSensitive' | 'wholeWord' | 'regex', title: string) => {
      const c = h('input', { type: 'checkbox', checked: s.search[key] }) as HTMLInputElement;
      c.addEventListener('change', () => { s.search[key] = c.checked; runSearch(input.value); });
      return h('label', { class: 'opt', title }, c, label);
    };
    sidebarBody.append(
      h('div', { class: 'search-box' }, input,
        h('div', { class: 'row' }, opt('Aa', 'caseSensitive', 'Match case'), opt('Word', 'wholeWord', 'Whole word'), opt('.*', 'regex', 'Regular expression, e.g. \\d{4}|colou?r'), h('span', { class: 'grow' }),
          btn('up', 'Previous (Shift+Enter)', () => stepSearch(-1)), btn('down', 'Next (Enter)', () => stepSearch(1)))),
      h('div', { class: 'search-count' }),
      h('div', { class: 'hits' }));
  }
  const count = sidebarBody.querySelector('.search-count')!;
  const hits = sidebarBody.querySelector('.hits')!;
  clear(hits);
  count.textContent = s.search.query ? (s.search.hits.length ? `${s.search.current + 1} / ${s.search.hits.length}` : 'No results') : '';
  s.search.hits.slice(0, 500).forEach((r, i) => {
    const it = h('button', { class: `hit-item ${i === s.search.current ? 'active' : ''}`, type: 'button', dataset: { i: String(i) }, onclick: () => { s.search.current = i; stepSearch(0); } },
      h('span', { class: 'pg' }, `p. ${r.pageIndex + 1}`),
      h('span', { class: 'ctx' }, (r.context.truncatedLeft ? '…' : '') + r.context.before, h('mark', null, r.context.match), r.context.after + (r.context.truncatedRight ? '…' : '')));
    hits.append(it);
  });
  if (s.search.hits.length > 500) hits.append(h('p', { class: 'empty' }, `…and ${s.search.hits.length - 500} more`));
}

// ======================= Notes panel =======================

function renderNotes() {
  const s = S; if (!s || !notesEl) return;
  clear(notesEl);
  notesEl.classList.toggle('hidden', !settings.notesPanel);
  if (!settings.notesPanel) return;
  const ta = h('textarea', { class: 'notes-text', placeholder: 'Write your notes in Markdown…\n\nTip: “Insert page link” adds a [p. N] link; “Cite in notes” on an annotation links back to it.', spellcheck: true }) as HTMLTextAreaElement;
  ta.value = s.notes;
  const preview = h('div', { class: 'notes-preview hidden' });
  const words = h('span', { class: 'wc' });
  const updWc = () => { const n = ta.value.trim() ? ta.value.trim().split(/\s+/).length : 0; words.textContent = `${n} word${n === 1 ? '' : 's'}`; };
  ta.addEventListener('input', () => { s.notes = ta.value; updWc(); markChanged(s, 'notes'); });
  updWc();
  let previewing = false;
  const toggleBtn = h('button', { class: 'ghost small', type: 'button' }, 'Preview');
  toggleBtn.addEventListener('click', () => {
    previewing = !previewing;
    toggleBtn.textContent = previewing ? 'Edit' : 'Preview';
    ta.classList.toggle('hidden', previewing);
    preview.classList.toggle('hidden', !previewing);
    if (previewing) {
      const md = s.notes.replace(/\[p\.\s*(\d+)\](?!\()/g, '[p. $1](#p=$1)');
      preview.innerHTML = DOMPurify.sanitize(marked.parse(md, { async: false }) as string);
      preview.querySelectorAll('a').forEach((a) => {
        const href = a.getAttribute('href') ?? '';
        const mp = href.match(/^#p=(\d+)$/);
        const ma = href.match(/^#a=([\w-]+)$/);
        if (mp) a.addEventListener('click', (e) => { e.preventDefault(); jump(Number(mp[1]) - 1); });
        else if (ma) a.addEventListener('click', (e) => {
          e.preventDefault();
          const ann = s.anns.find((x) => x.id === ma[1]);
          if (ann) { s.viewer.scrollToAnn(ann); select(ann.id); setTimeout(() => openAnnEditor(ann, false), 80); } else toast('That annotation was deleted.', 'warn');
        });
        else { a.target = '_blank'; a.rel = 'noopener'; }
      });
    }
  });
  const insertLink = () => {
    const tag = `[p. ${s.viewer.current + 1}]`;
    const sel = document.getSelection()?.toString().trim();
    const text = sel && s.viewer.root.contains(document.getSelection()!.anchorNode) ? `> ${sel.replace(/\s+/g, ' ')} ${tag}\n` : `${tag} `;
    const { selectionStart: a, selectionEnd: b } = ta;
    ta.setRangeText(text, a, b, 'end');
    s.notes = ta.value; updWc(); markChanged(s, 'notes'); ta.focus();
  };
  notesEl.append(
    h('div', { class: 'notes-head' }, h('h3', null, 'Notes'), h('span', { class: 'grow' }), toggleBtn, btn('x', 'Close (])', toggleNotes)),
    h('div', { class: 'notes-tools' },
      h('button', { class: 'ghost small', type: 'button', title: 'Insert a link to the current page (quotes selected text)', onclick: insertLink }, icon('link', 14), 'Insert page link'),
      h('span', { class: 'grow' }), words),
    ta, preview);
}

// ======================= Dialogs =======================

async function showVersions() {
  const s = S; if (!s) return;
  const list = await listVersions(s.entry);
  const body = h('div', { class: 'versions' },
    h('p', { class: 'muted' }, `A snapshot of your annotations, notes and bookmarks is kept each time you press ${modKey}+S. Restoring can be undone with ${modKey}+Z.`),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'button', onclick: async () => { await savePdf(s, true); dlg.close(); showVersions(); } }, 'Save a snapshot now')));
  if (!list.length) body.append(h('p', { class: 'empty' }, 'No snapshots yet.'));
  for (const v of list) {
    const info = h('span', { class: 'muted small' }, '');
    readVersion(s.entry, v.name).then((d) => { if (d) info.textContent = `${d.annotations.length} annotations · ${d.notes.trim() ? d.notes.trim().split(/\s+/).length : 0} words of notes · ${d.bookmarks.length} bookmarks`; });
    body.append(h('div', { class: 'version-row' },
      icon('history', 16), h('div', { class: 'grow' }, h('div', null, v.when ? new Date(v.when).toLocaleString() : v.name), info),
      h('button', { class: 'ghost small', type: 'button', onclick: async () => {
        const d = await readVersion(s.entry, v.name);
        if (!d) { toast('Could not read that snapshot.', 'error'); return; }
        snapshot(s);
        s.anns = d.annotations; s.bookmarks = d.bookmarks;
        if (d.notes !== s.notes && (!s.notes.trim() || confirm('Also replace your current notes with the ones from this snapshot?'))) s.notes = d.notes;
        afterAnnChange(s); redraw(s); renderNotes(); renderSidebar();
        markChanged(s, 'notes');
        toast('Snapshot restored. Undo with Ctrl+Z if needed.', 'ok');
        dlg.close();
      } }, 'Restore')));
  }
  const dlg = modal('Versions', body, { wide: true });
}

async function showDocInfo() {
  const s = S; if (!s) return;
  const meta = await engine.getMetadata(s.doc).toPromise().catch(() => null);
  const e = s.entry;
  const words = (await Promise.all(s.doc.pages.slice(0, 400).map((p) => s.viewer.ensureGeo(p.index).then((g) => g.chars.join('').split(/\s+/).filter(Boolean).length).catch(() => 0)))).reduce((a, b) => a + b, 0);
  const left = Math.max(0, words - (words / s.doc.pageCount) * (s.viewer.current + 1));
  const row = (k: string, v: unknown) => (v || v === 0 ? h('tr', null, h('th', null, k), h('td', null, String(v))) : null);
  modal('Document info', h('div', null,
    h('table', { class: 'info' },
      row('File', e.name), row('Title', meta?.title), row('Author', meta?.author), row('Subject', meta?.subject), row('Keywords', meta?.keywords),
      row('Producer', meta?.producer), row('Pages', s.doc.pageCount), row('Size', `${(e.size / 1048576).toFixed(2)} MB`),
      row('Saved in', `${lastSavedWhere === 'folder' ? 'working folder' : 'browser storage'} / ${e.folder}`)),
    h('h3', null, 'Reading'),
    h('table', { class: 'info' },
      row('Time spent reading', fmtDuration(e.readSeconds ?? 0)), row('Times opened', e.sessions ?? 1),
      row('Pages visited', `${e.pagesSeen?.length ?? 0} of ${s.doc.pageCount}`), row('Words in document', words ? words.toLocaleString() : '—'),
      row('Estimated time left', words ? fmtDuration((left / 230) * 60) : '—'),
      row('Annotations', s.anns.length), row('Bookmarks', s.bookmarks.length), row('Words of notes', s.notes.trim() ? s.notes.trim().split(/\s+/).length : 0))), { wide: true });
}

function showHelp() {
  const groups = new Map<string, Command[]>();
  for (const c of commands()) if (keyFor(c)) { const g = c.group ?? 'General'; if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(c); }
  const fixed: [string, string][] = [
    [`${modKey}+O`, 'Open PDFs (each opens in a tab)'], [`${modKey}+S`, 'Save annotated PDF + snapshot'], [`${modKey}+F`, 'Search'], [`${modKey}+K`, 'Command palette'],
    [`${modKey}+B`, 'Bookmark this spot'], [`${modKey}+Z / ${modKey}+Shift+Z`, 'Undo / redo'], ['Alt+← / Alt+→', 'Back / forward'],
    ['Select text, then H U S ~ R', 'Highlight, underline, strike, squiggly, redact'], ['Del', 'Delete selected annotation'], ['Drag selected', 'Move it; drag its corner to resize'],
    [`${modKey}+wheel / pinch`, 'Zoom at pointer'], ['g g / Shift+G', 'First / last page'], ['Esc', 'Close popup, deselect, back to select tool'],
  ];
  modal('Keyboard shortcuts', h('div', null,
    h('table', { class: 'keys' }, ...fixed.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d)))),
    ...[...groups].map(([g, cs]) => h('div', null, h('h3', null, g), h('table', { class: 'keys' }, ...cs.map((c) => h('tr', null, h('td', null, h('kbd', null, prettyKey(keyFor(c)!))), h('td', null, c.label)))))),
    h('p', { class: 'muted' }, 'Single-key shortcuts can be changed in Settings → Keyboard.'),
    h('h3', null, 'Where is my work saved?'),
    h('p', null, 'Each PDF gets its own sub-folder in your working folder (or in browser storage if none is chosen): ',
      h('code', null, 'original.pdf'), ', ', h('code', null, 'annotations.json'), ', ', h('code', null, 'notes.md'), ', ', h('code', null, 'summary.md'), ', ', h('code', null, 'clips/'),
      ', the annotated PDF, and ', h('code', null, 'versions/'), ' snapshots from each explicit save. Your original file is never modified.')), { wide: true });
}

async function showSettings() {
  const fstate = await folderState();
  const fh = await getFolderHandle();
  const author = h('input', { value: settings.author, placeholder: 'Your name (stored in exported PDF annotations)' }) as HTMLInputElement;
  author.addEventListener('change', () => { settings.author = author.value.trim(); saveSettings(); });
  const theme = h('select', null, ...(['system', 'light', 'dark'] as const).map((t) => h('option', { value: t, selected: settings.theme === t }, t[0].toUpperCase() + t.slice(1)))) as HTMLSelectElement;
  theme.addEventListener('change', () => { settings.theme = theme.value as Settings['theme']; saveSettings(); applyTheme(); refreshChrome(); });
  const tint = h('select', null, ...([['normal', 'Normal'], ['night', 'Night (inverted)'], ['sepia', 'Sepia'], ['custom', 'Custom tint']] as const).map(([v, l]) => h('option', { value: v, selected: settings.tint === v }, l))) as HTMLSelectElement;
  tint.addEventListener('change', () => setTint(tint.value as Tint));
  const tintColor = h('input', { type: 'color', value: settings.tintColor }) as HTMLInputElement;
  tintColor.addEventListener('input', () => { settings.tintColor = tintColor.value; if (settings.tint !== 'custom') { settings.tint = 'custom'; tint.value = 'custom'; } saveSettings(); applyTheme(); });
  const layout = h('select', null, ...([['single', 'Single pages'], ['spread', 'Two-page spread'], ['book', 'Book (cover alone)']] as const).map(([v, l]) => h('option', { value: v, selected: settings.layout === v }, l))) as HTMLSelectElement;
  layout.addEventListener('change', () => { if (S) setLayout(layout.value as Layout); else { settings.layout = layout.value as Layout; saveSettings(); } });
  const check = (label: string, get: () => boolean, set: (v: boolean) => void) => {
    const c = h('input', { type: 'checkbox', checked: get() }) as HTMLInputElement;
    c.addEventListener('change', () => { set(c.checked); saveSettings(); });
    return h('label', { class: 'field check' }, c, h('span', null, label));
  };
  const colorRows = settings.colors.map((c, i) => {
    const pick = h('input', { type: 'color', value: c.hex }) as HTMLInputElement;
    const name = h('input', { value: c.label }) as HTMLInputElement;
    const upd = () => { settings.colors = settings.colors.map((x, j) => (j === i ? { hex: pick.value, label: name.value || x.label } : x)); saveSettings(); refreshChrome(); };
    pick.addEventListener('change', upd); name.addEventListener('change', upd);
    return h('div', { class: 'color-row' }, pick, name, h('span', { class: 'muted' }, `key ${i + 1}`));
  });
  let voiceSel: HTMLElement | null = null;
  if (ttsSupported) {
    const voices = speechSynthesis.getVoices();
    const vs = h('select', null, h('option', { value: '' }, 'System default'), ...voices.map((v) => h('option', { value: v.voiceURI, selected: settings.ttsVoice === v.voiceURI }, `${v.name} (${v.lang})`))) as HTMLSelectElement;
    vs.addEventListener('change', () => { settings.ttsVoice = vs.value; saveSettings(); });
    voiceSel = h('label', { class: 'field' }, h('span', null, 'Read-aloud voice'), vs);
  }
  // Shortcut editor
  const keyTable = h('table', { class: 'keys edit' });
  const drawKeys = () => {
    clear(keyTable);
    for (const c of commands()) {
      if (c.id.startsWith('color.')) continue;
      const k = keyFor(c);
      const b = h('button', { class: 'key-btn', type: 'button', title: 'Click, then press a key' }, k ? prettyKey(k) : '—') as HTMLButtonElement;
      b.addEventListener('click', () => {
        b.textContent = 'Press a key…'; b.classList.add('listening');
        const onKey = (e: KeyboardEvent) => {
          e.preventDefault(); e.stopPropagation();
          removeEventListener('keydown', onKey, true);
          if (e.key === 'Escape') { drawKeys(); return; }
          const name = e.key === 'Backspace' || e.key === 'Delete' ? '' : keyName(e);
          if (name.startsWith('ctrl+')) { toast('Pick a key without Ctrl/⌘ — those are reserved for the browser.', 'warn'); drawKeys(); return; }
          // free the key from any other command
          for (const o of commands()) if (o.id !== c.id && name && keyFor(o) === name) settings.keys[o.id] = '';
          settings.keys[c.id] = name; saveSettings(); drawKeys();
        };
        addEventListener('keydown', onKey, true);
      });
      keyTable.append(h('tr', null, h('td', null, c.group ? h('span', { class: 'muted' }, `${c.group}: `) : null, c.label), h('td', null, b)));
    }
  };
  drawKeys();
  const folderBox = h('div', { class: 'set-folder' },
    !supportsFolders ? h('p', null, 'This browser cannot write to folders on disk. Work is kept in browser storage; use Export to save files.')
      : h('div', null,
        h('p', null, fh ? `Current: “${fh.name}” — ${fstate === 'granted' ? 'connected' : 'needs reconnecting'}` : 'No folder chosen — work is kept in browser storage.'),
        h('div', { class: 'row' },
          h('button', { class: 'primary', onclick: async () => { try { await chooseFolder(); toast('Working folder set.', 'ok'); dlg.close(); for (const s of sessions) { s.dirty = true; saveSidecars(s); } if (view === 'home') renderHome(); } catch { /* cancelled */ } } }, fh ? 'Change folder' : 'Choose folder'),
          fh && fstate !== 'granted' ? h('button', { class: 'ghost', onclick: async () => { if (await reconnectFolder()) { toast('Reconnected', 'ok'); dlg.close(); checkFolderBanner(); } } }, 'Reconnect') : null,
          fh ? h('button', { class: 'ghost', onclick: async () => { await forgetFolder(); toast('Folder forgotten (files on disk are untouched).', 'info'); dlg.close(); if (view === 'home') renderHome(); } }, 'Stop using folder') : null),
        h('p', { class: 'muted small' }, 'Sync: put the working folder inside Dropbox, OneDrive, Google Drive or iCloud Drive and your notes follow you to other computers.')));
  const dlg = modal('Settings', h('div', { class: 'settings' },
    h('h3', null, 'Sync & backup'), syncSettings(),
    h('h3', null, 'Working folder'), folderBox,
    h('h3', null, 'Appearance'),
    h('label', { class: 'field' }, h('span', null, 'Theme'), theme),
    h('label', { class: 'field' }, h('span', null, 'Page colours'), h('div', { class: 'row' }, tint, tintColor)),
    h('label', { class: 'field' }, h('span', null, 'Page layout'), layout),
    h('h3', null, 'Annotations'),
    h('label', { class: 'field' }, h('span', null, 'Author'), author),
    check('Keep the annotated PDF in the working folder up to date automatically', () => settings.autosavePdf, (v) => (settings.autosavePdf = v)),
    check('Import annotations that are already in a PDF (so they can be edited)', () => settings.importAnnots, (v) => (settings.importAnnots = v)),
    h('p', { class: 'muted' }, 'Highlight colours and what they mean:'),
    ...colorRows,
    voiceSel ? h('h3', null, 'Read aloud') : null, voiceSel,
    h('h3', null, 'Keyboard'),
    h('p', { class: 'muted small' }, 'Click a shortcut and press a new key. Backspace removes it. Vim-style keys: j/k pages, g g first page, Shift+G last page.'),
    keyTable,
    h('div', { class: 'row' }, h('button', { class: 'ghost', type: 'button', onclick: () => { settings.keys = {}; saveSettings(); drawKeys(); } }, 'Reset all shortcuts'))), { wide: true });
}

// ======================= Commands, palette & keyboard =======================

const inReader = () => !!S && view === 'reader';

function commands(): Command[] {
  const R = inReader;
  const toolCmd = (t: Tool, label: string, key?: string): Command => ({ id: `tool.${t}`, group: 'Tools', label, key, when: R, run: () => setTool(tool === t && t !== 'select' ? 'select' : t) });
  return [
    toolCmd('select', 'Select', 'v'), toolCmd('highlight', 'Highlighter', 'h'), toolCmd('ink', 'Pen', 'p'), toolCmd('box', 'Rectangle', 'b'),
    toolCmd('ellipse', 'Ellipse'), toolCmd('line', 'Line', 'l'), toolCmd('arrow', 'Arrow', 'a'), toolCmd('polygon', 'Polygon'),
    toolCmd('text', 'Text box', 't'), toolCmd('note', 'Sticky note', 'n'), toolCmd('edit', 'Edit existing text', 'x'), toolCmd('redact', 'Redact', 'r'),
    toolCmd('eraser', 'Eraser', 'e'), toolCmd('zoom', 'Zoom tool', 'z'),
    { id: 'insert.image', group: 'Insert', label: 'Picture…', when: R, run: () => placeImage('image') },
    { id: 'insert.signature', group: 'Insert', label: 'Signature…', when: R, run: () => placeImage('signature') },
    { id: 'insert.stamp', group: 'Insert', label: 'Stamp…', when: R, run: () => placeImage('stamp') },
    ...settings.colors.map((c, i): Command => ({ id: `color.${i}`, group: 'Colour', label: c.label, key: String(i + 1), when: R, run: () => { color = c.hex; refreshColor(); if (S?.selected) updateAnn(S.selected, { color }); } })),
    { id: 'nav.next', group: 'Navigate', label: 'Next page', key: 'j', when: R, run: () => S!.viewer.step(1) },
    { id: 'nav.prev', group: 'Navigate', label: 'Previous page', key: 'k', when: R, run: () => S!.viewer.step(-1) },
    { id: 'nav.last', group: 'Navigate', label: 'Last page', key: 'shift+g', when: R, run: () => jump(S!.doc.pageCount - 1) },
    { id: 'nav.first', group: 'Navigate', label: 'First page', when: R, run: () => jump(0) },
    { id: 'nav.back', group: 'Navigate', label: 'Back', when: R, run: goBack },
    { id: 'nav.forward', group: 'Navigate', label: 'Forward', when: R, run: goForward },
    { id: 'nav.bookmark', group: 'Navigate', label: 'Bookmark this spot', when: R, run: addBookmark },
    { id: 'zoom.in', group: 'View', label: 'Zoom in', key: '+', when: R, run: () => S!.viewer.zoomBy(1.15) },
    { id: 'zoom.out', group: 'View', label: 'Zoom out', key: '-', when: R, run: () => S!.viewer.zoomBy(1 / 1.15) },
    { id: 'zoom.width', group: 'View', label: 'Fit width', key: '0', when: R, run: () => S!.viewer.setZoom('width') },
    { id: 'zoom.page', group: 'View', label: 'Fit page', key: '9', when: R, run: () => S!.viewer.setZoom('page') },
    { id: 'view.single', group: 'View', label: 'Single pages', when: R, run: () => setLayout('single') },
    { id: 'view.spread', group: 'View', label: 'Two-page spread', when: R, run: () => setLayout('spread') },
    { id: 'view.book', group: 'View', label: 'Book layout (cover alone)', when: R, run: () => setLayout('book') },
    { id: 'view.split', group: 'View', label: 'Toggle split view', key: '\\', when: R, run: toggleSplit },
    { id: 'view.present', group: 'View', label: 'Presentation mode', key: 'F5', when: R, run: togglePresentation },
    { id: 'view.sidebar', group: 'View', label: 'Toggle sidebar', key: '[', when: R, run: toggleSidebar },
    { id: 'view.notes', group: 'View', label: 'Toggle notes panel', key: ']', when: R, run: toggleNotes },
    { id: 'view.theme', group: 'View', label: 'Light / dark theme', key: 'd', run: toggleTheme },
    { id: 'view.tint', group: 'View', label: 'Cycle page colours (night, sepia, tint)', key: 'i', when: R, run: cycleTint },
    { id: 'view.read', group: 'View', label: 'Read aloud from this page', when: () => R() && ttsSupported, run: () => startReading() },
    { id: 'doc.organise', group: 'Document', label: 'Organise pages', key: 'o', when: R, run: () => organiseCurrent() },
    { id: 'doc.merge', group: 'Document', label: 'Merge with other PDFs', when: R, run: () => organiseCurrent('insert') },
    { id: 'doc.split', group: 'Document', label: 'Split / extract pages', when: R, run: () => organiseCurrent('split') },
    { id: 'doc.crop', group: 'Document', label: 'Crop pages', when: R, run: () => T.cropDialog(toolsHost) },
    { id: 'doc.stamp', group: 'Document', label: 'Page numbers, headers & watermark', when: R, run: () => T.stampDialog(toolsHost) },
    { id: 'doc.compress', group: 'Document', label: 'Compress', when: R, run: () => T.compressDialog(toolsHost) },
    { id: 'doc.ocr', group: 'Document', label: 'Recognise text (OCR)', when: R, run: () => T.ocrDialog(toolsHost) },
    { id: 'doc.compare', group: 'Document', label: 'Compare with another PDF', when: R, run: () => T.compareFlow(toolsHost) },
    { id: 'doc.props', group: 'Document', label: 'Properties & password', when: R, run: () => T.propertiesDialog(toolsHost) },
    { id: 'doc.redact', group: 'Document', label: 'Apply redactions → new PDF', when: R, run: applyRedactions },
    { id: 'doc.versions', group: 'Document', label: 'Versions & restore', when: R, run: showVersions },
    { id: 'doc.info', group: 'Document', label: 'Document info & reading stats', when: R, run: showDocInfo },
    { id: 'doc.link', group: 'Document', label: 'Copy link to this page', when: R, run: () => copy(deepLink(S!, S!.viewer.current), 'Link copied') },
    { id: 'doc.cite', group: 'Document', label: 'Copy citation for this page', when: R, run: () => copy(citation(S!, S!.viewer.current), 'Citation copied') },
    { id: 'export.pdf', group: 'Export', label: 'Download annotated PDF', when: R, run: () => downloadPdf('annotated') },
    { id: 'export.flat', group: 'Export', label: 'Download flattened PDF', when: R, run: () => downloadPdf('flattened') },
    { id: 'export.md', group: 'Export', label: 'Notes & highlights as Markdown', when: R, run: () => download(buildMarkdown(S!.entry.name, S!.notes, S!.anns, settings.colors, { bookmarks: S!.bookmarks }), `${safeName(S!.entry.name)} - notes.md`) },
    { id: 'export.csv', group: 'Export', label: 'Annotations as CSV', when: R, run: () => download(buildCsv(S!.anns, settings.colors), `${safeName(S!.entry.name)} - annotations.csv`) },
    { id: 'export.images', group: 'Export', label: 'Pages as images', when: R, run: () => T.exportImagesDialog(toolsHost) },
    { id: 'app.open', group: 'App', label: 'Open PDF…', run: () => pickFile() },
    { id: 'app.notebook', group: 'App', label: 'New notebook…', run: () => newNotebookDialog(createNotebook) },
    { id: 'nb.add', group: 'Notebook', label: 'Add page at the end', when: () => !!S?.entry.notebook, run: () => S && editNotebook(S, { kind: 'insert', at: S.doc.pageCount }) },
    { id: 'nb.insert', group: 'Notebook', label: 'Insert page after this one', when: () => !!S?.entry.notebook, run: () => S && editNotebook(S, { kind: 'insert', at: S.viewer.current + 1 }) },
    { id: 'nb.delete', group: 'Notebook', label: 'Delete this page', when: () => !!S?.entry.notebook, run: () => S && editNotebook(S, { kind: 'delete', at: S.viewer.current }) },
    { id: 'app.tools', group: 'App', label: 'PDF Tools…', run: () => openToolsPage() },
    ...TOOLS.filter((t) => !t.needs || (t.needs === 'scan' ? suiteHost.scan : suiteHost.designForm)).map((t) => ({ id: `tool.${t.id}`, group: 'Tools', label: `${t.title}…`, run: () => openToolsPage(t.id) })),
    { id: 'app.merge', group: 'App', label: 'Merge PDFs…', run: () => mergeFromHome() },
    { id: 'app.images', group: 'App', label: 'Images to PDF…', run: () => T.imagesToPdfDialog(toolsHost) },
    { id: 'app.home', group: 'App', label: 'Library (home)', run: goHome },
    { id: 'app.closeTab', group: 'App', label: 'Close this tab', when: R, run: () => S && closeTab(S) },
    { id: 'app.nextTab', group: 'App', label: 'Next tab', when: () => sessions.length > 1, run: () => cycleTab(1) },
    { id: 'app.prevTab', group: 'App', label: 'Previous tab', when: () => sessions.length > 1, run: () => cycleTab(-1) },
    { id: 'app.settings', group: 'App', label: 'Settings', run: showSettings },
    { id: 'sync.now', group: 'Sync', label: 'Sync now (Google Drive)', when: () => Sync.config().enabled, run: () => Sync.syncNow() },
    { id: 'sync.settings', group: 'Sync', label: 'Sign in with Google / sync settings', run: showSettings },
    { id: 'sync.backup', group: 'Sync', label: 'Back up library to a file', run: backupDialog },
    { id: 'sync.restore', group: 'Sync', label: 'Restore library from a backup file', run: importBackupFlow },
    { id: 'app.help', group: 'App', label: 'Keyboard shortcuts', key: '?', run: showHelp },
  ];
}

function keyFor(c: Command): string | undefined {
  const o = settings.keys[c.id];
  return o === undefined ? c.key : o || undefined;
}

function cycleTab(d: number) {
  if (!S || sessions.length < 2) return;
  activate(sessions[(sessions.indexOf(S) + d + sessions.length) % sessions.length]);
}

function openCommandPalette() {
  closePopover();
  openPalette(commands().filter((c) => !c.id.startsWith('color.')).map((c) => ({ ...c, key: keyFor(c) ? prettyKey(keyFor(c)!) : undefined })), (q) => {
    const out: Command[] = [];
    const s = S;
    if (s && view === 'reader') {
      const n = q.match(/^(?:p(?:age)?\.?\s*)?(\d+)$/i);
      if (n && +n[1] >= 1 && +n[1] <= s.doc.pageCount) out.push({ id: 'goto', group: 'Go to', label: `Page ${n[1]}`, run: () => jump(+n[1] - 1) });
      if (q.length >= 2) {
        const ql = q.toLowerCase();
        for (const b of s.bookmarks) if (b.title.toLowerCase().includes(ql)) out.push({ id: `bm.${b.id}`, group: 'Bookmark', label: `${b.title} · p. ${b.page + 1}`, run: () => jump(b.page, b.y) });
        for (const a of s.anns) {
          const t = `${a.quote ?? a.text ?? ''} ${a.comment ?? ''}`;
          if (t.toLowerCase().includes(ql)) out.push({ id: `ann.${a.id}`, group: TYPE_LABEL[a.type], label: `${t.trim().slice(0, 80)} · p. ${a.page + 1}`, run: () => goToTarget(s, { annId: a.id }) });
          if (out.length > 12) break;
        }
        out.push({ id: 'search', group: 'Search', label: `Find “${q}” in this document`, run: () => openSearch(q) });
      }
    }
    for (const t of sessions) if (q.length >= 2 && t !== s && t.entry.name.toLowerCase().includes(q.toLowerCase())) out.push({ id: `tab.${t.id}`, group: 'Tab', label: t.entry.name, run: () => activate(t) });
    return out;
  });
}

let gPending = 0;
addEventListener('keydown', (e) => {
  if (document.body.classList.contains('organizing') || document.body.classList.contains('comparing') || document.querySelector('dialog[open]')) return;
  const t = e.target as HTMLElement;
  const typing = t.closest('input, textarea, select, [contenteditable]');
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  const lower = k.toLowerCase();
  if (mod && lower === 'o') { e.preventDefault(); pickFile(); return; }
  if (mod && lower === 'k') { e.preventDefault(); openCommandPalette(); return; }
  const s = view === 'reader' ? S : null;

  // Presentation mode: arrows/space step one page at a time.
  if (s && document.body.classList.contains('presenting') && !typing) {
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(k)) { e.preventDefault(); s.viewer.goTo(s.viewer.current + 1); return; }
    if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(k)) { e.preventDefault(); s.viewer.goTo(s.viewer.current - 1); return; }
    if (k === 'Home') { s.viewer.goTo(0); return; }
    if (k === 'End') { s.viewer.goTo(s.doc.pageCount - 1); return; }
  }
  if (!s) {
    if (typing || mod || e.altKey) return;
    const c = commands().find((x) => keyFor(x) === keyName(e) && (!x.when || x.when()));
    if (c) { e.preventDefault(); c.run(); }
    return;
  }
  if (mod && lower === 's') { e.preventDefault(); savePdf(s, true); return; }
  if (mod && lower === 'f') { e.preventDefault(); openSearch(); return; }
  if (mod && lower === 'b') { e.preventDefault(); addBookmark(); return; }
  if (mod && k === 'PageDown') { e.preventDefault(); cycleTab(1); return; }
  if (mod && k === 'PageUp') { e.preventDefault(); cycleTab(-1); return; }
  if (typing) return;
  if (mod && lower === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && lower === 'y') { e.preventDefault(); redo(); return; }
  if (e.altKey && k === 'ArrowLeft') { e.preventDefault(); goBack(); return; }
  if (e.altKey && k === 'ArrowRight') { e.preventDefault(); goForward(); return; }
  if (mod || e.altKey) return;
  const sel = s.viewer.readSelection();
  if (sel) {
    const kind: Record<string, AnnType> = { h: 'highlight', u: 'underline', s: 'strikeout', '~': 'squiggly', r: 'redact' };
    if (kind[k === '~' ? '~' : lower]) { markupFromSelection(sel, kind[k === '~' ? '~' : lower]); return; }
  }
  if (k === 'Escape') {
    if (popoverOpen()) closePopover();
    else if (s.tts && s.tts.state !== 'idle') s.tts.stop();
    else if (s.selected) select(null);
    else if (tool !== 'select') setTool('select');
    else if (s.search.hits.length) { s.search.hits = []; s.search.query = ''; s.search.current = -1; s.viewer.setSearch([], -1); renderSidebarBody(true); }
    return;
  }
  if ((k === 'Delete' || k === 'Backspace') && s.selected) { e.preventDefault(); deleteAnn(s.selected); return; }
  if (s.selected && k.startsWith('Arrow')) {
    const a = s.anns.find((x) => x.id === s.selected);
    if (a && a.type !== 'highlight' && !MARKUP.includes(a.type)) {
      e.preventDefault();
      const d = e.shiftKey ? 10 : 1;
      const [dx, dy] = k === 'ArrowLeft' ? [-d, 0] : k === 'ArrowRight' ? [d, 0] : k === 'ArrowUp' ? [0, -d] : [0, d];
      snapshot(s); moveAnn(a, dx, dy); a.modified = now(); afterAnnChange(s, [a.page]);
      return;
    }
  }
  // vim-style "g g"
  const name = keyName(e);
  if (name === 'g') {
    if (Date.now() - gPending < 600) { gPending = 0; jump(0); return; }
    gPending = Date.now();
    if (!commands().some((c) => keyFor(c) === 'g')) return;
  }
  const c = commands().find((x) => keyFor(x) === name && (!x.when || x.when()));
  if (c) { e.preventDefault(); c.run(); }
});

document.addEventListener('pointerdown', (e) => {
  const t = e.target as Node;
  if (popoverOpen() && !popoverContains(t) && !(t as HTMLElement).closest?.('.text-layer, .tool-layer')) closePopover();
}, true);

addEventListener('dragover', (e) => { e.preventDefault(); if (!document.body.classList.contains('organizing')) document.body.classList.add('dragging'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', async (e) => {
  e.preventDefault();
  if (document.body.classList.contains('organizing')) return;
  document.body.classList.remove('dragging');
  const items = [...(e.dataTransfer?.items ?? [])].filter((i) => i.kind === 'file');
  // Collect handles synchronously (DataTransfer items expire after the first await).
  const entries = items.map((i) => ({ file: i.getAsFile(), handle: i.getAsFileSystemHandle?.() }));
  const images: File[] = [];
  for (const { file, handle: hp } of entries) {
    if (!file) continue;
    if (/^image\//.test(file.type)) { images.push(file); continue; }
    let handle: FileSystemFileHandle | undefined;
    try { const hnd = await hp; if (hnd?.kind === 'file') handle = hnd as FileSystemFileHandle; } catch { /* no handle */ }
    await openFile(file, handle);
  }
  if (images.length) T.imagesToPdfDialog(toolsHost, images);
});

// "Open with" from the OS when installed as an app (Chromium launch queue).
(window as unknown as { launchQueue?: { setConsumer(cb: (p: { files: FileSystemFileHandle[] }) => void): void } }).launchQueue?.setConsumer(async (params) => {
  for (const handle of params.files ?? []) await openFile(await handle.getFile(), handle);
});

// Offline support: cache the app shell after the first visit.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  addEventListener('load', () => navigator.serviceWorker.register(`${BASE}sw.js`).catch((e) => console.warn('service worker', e)));
}

// ======================= Sync (Google Drive) & backups =======================

/** Find a library entry by local id, or by the id shared across synced devices (deep links). */
async function findEntry(id: string): Promise<LibEntry | undefined> {
  return (await getEntry(id)) ?? (await listLibrary()).find((e) => syncIdOf(e) === id);
}

const syncHost: Sync.SyncHost = {
  openDoc(id) {
    const s = sessions.find((x) => x.entry.id === id);
    return s ? docData(s) : null;
  },
  applyOpen(id, d) {
    const s = sessions.find((x) => x.entry.id === id);
    if (!s) return;
    s.anns = d.annotations; s.bookmarks = d.bookmarks; s.forms = d.forms; s.importedRefs = d.importedRefs; s.updatedAt = d.updatedAt;
    const ta = s === S ? document.querySelector<HTMLTextAreaElement>('.notes-text') : null;
    const typing = !!ta && document.activeElement === ta && ta.value !== s.notes;
    if (!typing) s.notes = d.notes; // don't yank text out from under the cursor; it syncs on the next round
    if (s.selected && !s.anns.some((a) => a.id === s.selected)) s.selected = null;
    redraw(s); s.viewer.refreshForms(); s.split?.refreshForms();
    if (s === S) { renderSidebarBody(); if (!typing) renderNotes(); updateUndoButtons(); }
    s.dirty = true; s.saveSoon();
  },
  libraryChanged: debounce(() => {
    if (view !== 'home') return;
    const a = document.activeElement;
    if (a instanceof HTMLInputElement && homeEl.contains(a) && a.value) return; // mid-search: refresh later
    renderHome();
  }, 400),
  async localPdf(e) {
    const s = sessions.find((x) => x.entry.id === e.id);
    if (s) return new Blob([s.bytes], { type: 'application/pdf' });
    const stored = await readStoredOriginal(e);
    if (stored) return stored;
    if (e.handle && (await e.handle.queryPermission?.({ mode: 'read' })) === 'granted') return e.handle.getFile();
    return null;
  },
  async exportExtras() {
    const { colors, keys, author, layout, tint, tintColor, theme, importAnnots, ttsRate } = settings;
    return {
      settings: { colors, keys, author, layout, tint, tintColor, theme, importAnnots, ttsRate },
      signatures: (await idb.get<string[]>('kv', 'signatures')) ?? [],
      stamps: (await idb.get<string[]>('kv', 'stamps')) ?? [],
    };
  },
  async importExtras(b) {
    const s = (b.settings ?? {}) as Partial<Settings>;
    if (s.colors?.length) settings.colors = s.colors;
    if (s.keys) settings.keys = { ...s.keys, ...settings.keys };
    if (s.author && !settings.author) settings.author = s.author;
    saveSettings(); refreshChrome();
    for (const k of ['signatures', 'stamps'] as const) {
      const incoming = Array.isArray(b[k]) ? (b[k] as string[]) : [];
      if (!incoming.length) continue;
      const mine = (await idb.get<string[]>('kv', k)) ?? [];
      await idb.set('kv', k, [...new Set([...mine, ...incoming])].slice(0, 12));
    }
  },
};

// ======================= Back button =======================
// The app is a single page, so the browser's (or phone's) Back button would leave it. While anything sits on top
// of the home screen (a PDF, PDF Tools, the organiser, a dialog…) keep one extra history entry. Back then steps
// back inside the app: it closes the dialog, goes from a tool to the tools list, from PDF Tools or the reader to
// the home screen. Only Back on the home screen leaves the site.
const OVERLAYS = '.suite, .organizer, .compare, .fd, .scan';
const awayFromHome = () => view !== 'home' || popoverOpen() || !!document.querySelector(`${OVERLAYS}, dialog[open]`);
let skipPop = false, lastBackAt = -1e9;
function syncBackGuard() {
  if (skipPop) return;
  const guarded = history.state?.ppGuard === 1;
  if (awayFromHome() && !guarded) { history.replaceState({ ppBase: 1 }, '', location.href); history.pushState({ ppGuard: 1 }, '', location.href); }
  else if (!awayFromHome() && guarded) { skipPop = true; history.back(); } // closed from the UI: drop the spare entry
}
function stepBack() {
  const dlg = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].pop();
  if (dlg) { dlg.close(); return; }
  if (popoverOpen()) { closePopover(); return; }
  // Full-screen views each go back on Escape (a tool to the tools list, PDF Tools to home, and so on).
  const top = [...document.querySelectorAll<HTMLElement>(OVERLAYS)].pop();
  if (top) { top.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return; }
  if (view === 'reader') goHome();
}
addEventListener('popstate', (e) => {
  if (skipPop) { skipPop = false; lastBackAt = performance.now(); syncBackGuard(); return; }
  // Only a step back onto our own base entry is Back; a new #doc=… typed or pasted in also lands here (state null)
  if (!(e.state as { ppBase?: number } | null)?.ppBase) { syncBackGuard(); return; }
  lastBackAt = performance.now();
  stepBack();
  syncBackGuard();
});
// After a reload the browser keeps our marks on the entry; start afresh from it.
if (history.state?.ppGuard || history.state?.ppBase) history.replaceState(null, '', location.href);
new MutationObserver(() => syncBackGuard()).observe(document.body, { childList: true });

// ======================= Boot =======================

// Deep links pasted into an already-open app (#doc=<id>&p=<page>&a=<annotation>).
addEventListener('hashchange', async () => {
  if (performance.now() - lastBackAt < 800) return; // Back inside the app, not a pasted link
  const params = new URLSearchParams(location.hash.slice(1));
  const id = params.get('doc');
  if (!id) return;
  const target: Target = { page: params.get('p') ? Number(params.get('p')) - 1 : undefined, annId: params.get('a') ?? undefined };
  const e = await findEntry(id);
  if (e) openEntry(e, target); else toast('That link points to a PDF that is not in this browser’s library.', 'warn', 6000);
});

(async function boot() {
  const params = new URLSearchParams(location.hash.slice(1));
  const id = params.get('doc');
  const target: Target = { page: params.get('p') ? Number(params.get('p')) - 1 : undefined, annId: params.get('a') ?? undefined };
  const t = target.page != null || target.annId ? target : undefined;
  await Sync.initSync(syncHost);
  await renderHome();
  if (id) {
    const e = await findEntry(id);
    if (!e) { if (t) toast('That link points to a PDF that is not in this browser’s library.', 'warn', 6000); return; }
    // Reopen after a refresh if the browser still grants access without a prompt.
    if (e.handle && (await e.handle.queryPermission?.({ mode: 'read' })) === 'granted') { openEntry(e, t); return; }
    if (!e.handle && e.storedCopy) { openEntry(e, t); return; }
    if (t) toast(`Click “${e.name}” to open the linked page (the browser needs your permission).`, 'info', 7000);
  }
})();

