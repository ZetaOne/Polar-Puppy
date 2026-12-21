import './styles.css';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { PdfActionType, MatchFlag, type PdfDocumentObject, type PdfBookmarkObject, type PdfLinkTarget, type SearchResult } from '@embedpdf/models';
import { engine } from './engine';
import { idb } from './idb';
import { Ann, AnnType, ColorDef, DEFAULT_COLORS, TYPE_LABEL, inkBounds, now, relTime, safeName, sha256, uid } from './model';
import {
  LibEntry, OpenNotice, getEntry, listLibrary, loadDocData, primaryBackend, putEntry, readStoredOriginal, removeEntry, resolveEntry, sidecarJson,
} from './library';
import { chooseFolder, folderState, forgetFolder, getBrowserBackend, getFolderBackend, getFolderHandle, reconnectFolder, supportsFileHandles, supportsFolders, type Backend } from './storage';
import { Viewer, type Tool, type TextSel } from './viewer';
import { buildAnnotatedPdf, buildMarkdown, download } from './exporter';
import { btn, clear, closePopover, debounce, h, icon, modal, modKey, popover, popoverContains, popoverOpen, toast } from './ui';
import { openOrganizer, sourceColor, type OrganizerHost } from './organizer';
import type { OrgSource } from './pdfops';

const BASE = import.meta.env.BASE_URL;

// ======================= Settings =======================

interface Settings {
  theme: 'system' | 'light' | 'dark';
  nightPages: boolean;
  author: string;
  colors: ColorDef[];
  autosavePdf: boolean;
  sidebar: boolean;
  sidebarTab: 'thumbs' | 'outline' | 'annots' | 'search';
  notesPanel: boolean;
  inkWidth: number;
}

const DEFAULTS: Settings = {
  theme: 'system', nightPages: false, author: '', colors: DEFAULT_COLORS, autosavePdf: true,
  sidebar: true, sidebarTab: 'thumbs', notesPanel: false, inkWidth: 2,
};
let settings: Settings = { ...DEFAULTS, ...((await idb.get<Partial<Settings>>('kv', 'settings')) ?? {}) };
const saveSettings = debounce(() => idb.set('kv', 'settings', settings), 300);

const media = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && media.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.classList.toggle('night-pages', settings.nightPages);
}
media.addEventListener('change', applyTheme);
applyTheme();

function toggleTheme() {
  const dark = document.documentElement.dataset.theme === 'dark';
  settings.theme = dark ? 'light' : 'dark';
  saveSettings(); applyTheme(); refreshChrome();
}

// ======================= Session state =======================

interface Session {
  entry: LibEntry;
  bytes: ArrayBuffer;          // original file bytes (never modified)
  doc: PdfDocumentObject;
  viewer: Viewer;
  anns: Ann[];
  notes: string;
  updatedAt: string;
  selected: string | null;
  undo: string[];
  redo: string[];
  dirty: boolean;              // sidecars unsaved
  pdfDirty: boolean;           // annotated PDF out of date
  back: number[];              // navigation history (pages)
  search: { query: string; hits: SearchResult[]; current: number; caseSensitive: boolean; wholeWord: boolean };
}

let S: Session | null = null;
let tool: Tool = 'select';
let color = settings.colors[0].hex;
let saveStatus: 'saved' | 'saving' | 'unsaved' | 'error' = 'saved';
let lastSavedWhere = '';

const app = document.getElementById('app')!;

// ======================= Opening files =======================

const fileInput = h('input', { type: 'file', accept: 'application/pdf,.pdf', hidden: true });
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  fileInput.value = '';
  if (f) openFile(f);
});
document.body.append(fileInput);

async function pickFile(preferId?: string) {
  if (supportsFileHandles) {
    try {
      const [handle] = await window.showOpenFilePicker!({ id: 'polar-puppy-open', types: [{ description: 'PDF documents', accept: { 'application/pdf': ['.pdf'] } }] });
      await openFile(await handle.getFile(), handle, preferId);
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') toast(`Could not open file: ${(e as Error).message}`, 'error');
    }
  } else fileInput.click();
}

async function openFile(file: File, handle?: FileSystemFileHandle, preferId?: string) {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { toast('That is not a PDF file.', 'warn'); return; }
  showLoading(`Opening ${file.name}…`);
  try {
    const { entry, bytes, notice } = await resolveEntry(file, handle, preferId);
    await openDocument(entry, bytes, notice);
  } catch (e) {
    console.error(e);
    toast(`Could not open ${file.name}: ${(e as Error).message ?? e}`, 'error', 6000);
    renderHome();
  }
}

/** Reopen a library entry from its remembered location (or the stored working copy). */
async function openEntry(entry: LibEntry) {
  if (entry.handle) {
    try {
      let perm = (await entry.handle.queryPermission?.({ mode: 'read' })) ?? 'granted';
      if (perm !== 'granted') perm = (await entry.handle.requestPermission?.({ mode: 'read' })) ?? 'denied';
      if (perm === 'granted') {
        const file = await entry.handle.getFile();
        await openFile(file, entry.handle, entry.id);
        return;
      }
    } catch (e) {
      console.warn('handle failed', e);
    }
  }
  const stored = await readStoredOriginal(entry);
  if (stored) {
    showLoading(`Opening ${entry.name}…`);
    try {
      await openDocument(entry, await stored.arrayBuffer(), entry.handle ? 'missing' : 'same');
    } catch (e) {
      toast(`Could not open: ${(e as Error).message}`, 'error'); renderHome();
    }
    return;
  }
  toast(`Can't find “${entry.name}” where it used to be. Please locate it.`, 'warn', 6000);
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
      const msg = JSON.stringify(e ?? '');
      if (code === 4 || /password/i.test(msg)) {
        const p = prompt(attempt ? 'Wrong password. Try again:' : `“${name}” is password-protected. Password:`);
        if (p == null) return null;
        password = p;
      } else throw new Error(typeof e === 'object' && e && 'reason' in e ? (e as { reason: { message?: string } }).reason.message ?? 'cannot open' : String(e));
    }
  }
  return null;
}

async function openDocument(entry: LibEntry, bytes: ArrayBuffer, notice: OpenNotice | 'missing') {
  await closeSession();
  const doc = await openPdf(bytes, entry.name, entry.id);
  if (!doc) { renderHome(); return; }

  entry.pageCount = doc.pageCount;
  const data = await loadDocData(entry);

  // No file handle (Firefox/Safari, or drag-drop without handle): keep a copy so the library can reopen it.
  if (!entry.handle && !entry.storedCopy) {
    try { await (await getBrowserBackend()).write(`${entry.folder}/original.pdf`, new Blob([bytes], { type: 'application/pdf' })); entry.storedCopy = true; }
    catch (e) { console.warn('could not store copy', e); }
  }
  await putEntry(entry);

  const session: Session = {
    entry, bytes, doc, viewer: null as unknown as Viewer, anns: data.annotations, notes: data.notes, updatedAt: data.updatedAt || now(),
    selected: null, undo: [], redo: [], dirty: false, pdfDirty: false, back: [],
    search: { query: '', hits: [], current: -1, caseSensitive: false, wholeWord: false },
  };
  S = session;
  session.viewer = new Viewer(engine, doc, viewerHost);
  renderReader();
  const v = entry.view;
  requestAnimationFrame(() => {
    session.viewer.setZoom(v?.zoom ?? 'width');
    if (v) session.viewer.restore(v.page, v.offset);
    session.viewer.redrawOverlays();
    session.viewer.root.focus({ preventScroll: true });
  });
  history.replaceState(null, '', `#doc=${entry.id}`);
  document.title = `${entry.name} · Polar Puppy`;

  if (notice === 'moved') toast(`Recognised “${entry.name}” (moved or renamed) — your notes are back.`, 'ok', 5000);
  if (notice === 'changed') toast('This PDF changed on disk since last time. Annotations were kept — check that they still line up.', 'warn', 7000);
  if (notice === 'missing') toast('Original file was moved or deleted — opened your saved copy. Use “Locate file” to relink.', 'warn', 7000);
  if (v && v.page > 0) toast(`Welcome back — resumed at page ${v.page + 1}.`, 'info', 2500);

  if (!entry.thumb) makeThumb(session).catch(() => {});
  setSaveStatus(data.updatedAt ? 'saved' : 'saved');
  lastSavedWhere = (await getFolderBackend()) ? 'folder' : 'browser';
  refreshChrome();
}

async function makeThumb(s: Session) {
  const p = s.doc.pages[0];
  const blob = await engine.renderPage(s.doc, p, { scaleFactor: 180 / p.size.width, dpr: 1, imageType: 'image/jpeg', imageQuality: 0.8 }).toPromise();
  s.entry.thumb = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(blob); });
  await putEntry(s.entry);
}

async function closeSession() {
  if (!S) return;
  const s = S;
  persistView.flush();
  if (s.dirty) await saveSidecars();
  if (s.pdfDirty && settings.autosavePdf) await savePdf(false).catch(() => {});
  closePopover();
  s.viewer.destroy();
  engine.closeDocument(s.doc).toPromise().catch(() => {});
  S = null;
}

// ======================= Saving =======================

const persistView = debounce(async () => {
  const s = S;   // capture: the session may close while we await
  if (!s) return;
  s.entry.view = { ...s.viewer.viewState(), zoom: s.viewer.zoom };
  const fresh = (await getEntry(s.entry.id)) ?? s.entry;
  fresh.view = s.entry.view;
  fresh.annCount = s.anns.length;
  fresh.openedAt = now();
  await putEntry({ ...fresh, handle: s.entry.handle ?? fresh.handle, thumb: s.entry.thumb ?? fresh.thumb });
}, 600);

function markChanged(kind: 'ann' | 'notes') {
  if (!S) return;
  S.updatedAt = now();
  S.dirty = true;
  if (kind === 'ann') S.pdfDirty = true;
  setSaveStatus('unsaved');
  saveSidecarsSoon();
  if (kind === 'ann' && settings.autosavePdf) savePdfSoon();
  persistView();
}

const saveSidecarsSoon = debounce(() => { saveSidecars(); }, 800);
const savePdfSoon = debounce(() => { savePdf(false).catch(() => {}); }, 5000);

async function writeAll(backends: Backend[], path: string, data: Blob | string) {
  for (const b of backends) await b.write(path, data);
}

async function ensureOriginal(b: Backend, s: Session) {
  if (!(await b.read(`${s.entry.folder}/original.pdf`))) {
    await b.write(`${s.entry.folder}/original.pdf`, new Blob([s.bytes], { type: 'application/pdf' }));
  }
}

async function saveSidecars() {
  if (!S) return;
  const s = S;
  s.dirty = false;
  setSaveStatus('saving');
  try {
    const primary = await primaryBackend();
    const browser = await getBrowserBackend();
    const targets = primary === browser ? [browser] : [primary, browser]; // mirror JSON in the browser as a safety net
    const data = { annotations: s.anns, notes: s.notes, updatedAt: s.updatedAt };
    const dir = s.entry.folder;
    if (s.anns.length || s.notes.trim()) await ensureOriginal(primary, s);   // "when editing, keep a copy"
    await writeAll(targets, `${dir}/annotations.json`, sidecarJson(s.entry, data));
    await primary.write(`${dir}/notes.md`, s.notes);
    await primary.write(`${dir}/summary.md`, buildMarkdown(s.entry.name, s.notes, s.anns, settings.colors));
    lastSavedWhere = primary.kind;
    if (S === s && !s.dirty) setSaveStatus(s.pdfDirty && settings.autosavePdf ? 'saving' : 'saved');
  } catch (e) {
    console.error(e);
    s.dirty = true;
    setSaveStatus('error');
    toast(`Saving failed: ${(e as Error).message}`, 'error');
  }
}

const annotatedName = (e: LibEntry) => `${safeName(e.name)} (annotated).pdf`;

async function savePdf(explicit: boolean) {
  if (!S) return;
  const s = S;
  savePdfSoon.cancel();
  if (s.dirty) await saveSidecars();
  setSaveStatus('saving');
  try {
    const out = await buildAnnotatedPdf(engine, s.bytes, s.anns, settings.author);
    const primary = await primaryBackend();
    await ensureOriginal(primary, s);
    await primary.write(`${s.entry.folder}/${annotatedName(s.entry)}`, new Blob([out], { type: 'application/pdf' }));
    if (explicit) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      await primary.write(`${s.entry.folder}/versions/annotations-${stamp}.json`, sidecarJson(s.entry, { annotations: s.anns, notes: s.notes, updatedAt: s.updatedAt }));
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
    setSaveStatus('error');
    toast(`Could not write annotated PDF: ${(e as Error).message ?? e}`, 'error');
  }
}

async function downloadAnnotated() {
  if (!S) return;
  try {
    const out = await buildAnnotatedPdf(engine, S.bytes, S.anns, settings.author);
    download(new Blob([out], { type: 'application/pdf' }), annotatedName(S.entry));
  } catch (e) { toast(`Export failed: ${(e as Error).message ?? e}`, 'error'); }
}

function setSaveStatus(st: typeof saveStatus) {
  saveStatus = st;
  const el = document.querySelector('.save-status');
  if (!el) return;
  el.className = `save-status ${st}`;
  const where = lastSavedWhere === 'folder' ? 'working folder' : 'browser';
  el.textContent = st === 'saved' ? `Saved · ${where}` : st === 'saving' ? 'Saving…' : st === 'unsaved' ? 'Unsaved changes' : 'Save failed';
}

addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && S) { persistView.flush(); if (S.dirty) saveSidecars(); } });
addEventListener('beforeunload', (e) => { if (S?.dirty) { saveSidecars(); e.preventDefault(); } });

// ======================= Annotation operations =======================

function snapshot() {
  if (!S) return;
  S.undo.push(JSON.stringify(S.anns));
  if (S.undo.length > 200) S.undo.shift();
  S.redo = [];
}

function pagesOf(...lists: Ann[][]) { return [...new Set(lists.flat().map((a) => a.page))]; }

function undo() {
  if (!S || !S.undo.length) return;
  const before = S.anns;
  S.redo.push(JSON.stringify(S.anns));
  S.anns = JSON.parse(S.undo.pop()!);
  afterAnnChange(pagesOf(before, S.anns));
}
function redo() {
  if (!S || !S.redo.length) return;
  const before = S.anns;
  S.undo.push(JSON.stringify(S.anns));
  S.anns = JSON.parse(S.redo.pop()!);
  afterAnnChange(pagesOf(before, S.anns));
}

function afterAnnChange(pages?: number[]) {
  if (!S) return;
  if (S.selected && !S.anns.some((a) => a.id === S!.selected)) S.selected = null;
  S.viewer.redrawOverlays(pages);
  markChanged('ann');
  renderSidebarBody();
  updateUndoButtons();
}

function createAnn(spec: { type: AnnType; page: number; rects: Ann['rects']; ink?: number[][][]; width?: number; quote?: string; comment?: string }) {
  if (!S) return null;
  snapshot();
  const a: Ann = {
    id: uid(), type: spec.type, page: spec.page, color, rects: spec.rects, quote: spec.quote, comment: spec.comment ?? '',
    created: now(), modified: now(),
  };
  if (spec.type === 'ink') { a.ink = spec.ink; a.width = spec.width; a.rects = [inkBounds(spec.ink!, spec.width ?? 2)]; }
  S.anns.push(a);
  afterAnnChange([a.page]);
  return a;
}

function updateAnn(id: string, patch: Partial<Ann>, undoable = true) {
  if (!S) return;
  const a = S.anns.find((x) => x.id === id);
  if (!a) return;
  if (undoable) snapshot();
  Object.assign(a, patch, { modified: now() });
  afterAnnChange([a.page]);
}

function deleteAnn(id: string) {
  if (!S) return;
  const a = S.anns.find((x) => x.id === id);
  if (!a) return;
  snapshot();
  S.anns = S.anns.filter((x) => x.id !== id);
  if (S.selected === id) { S.selected = null; closePopover(); }
  afterAnnChange([a.page]);
}

function select(id: string | null) {
  if (!S) return;
  const prev = S.anns.find((a) => a.id === S!.selected);
  S.selected = id;
  const cur = S.anns.find((a) => a.id === id);
  S.viewer.redrawOverlays(pagesOf(prev ? [prev] : [], cur ? [cur] : []));
  document.querySelectorAll('.ann-item.active').forEach((el) => el.classList.remove('active'));
  if (id) document.querySelector(`.ann-item[data-id="${id}"]`)?.classList.add('active');
}

function markupFromSelection(sel: TextSel[], type: AnnType, withComment = false) {
  let last: Ann | null = null;
  for (const s of sel) last = createAnn({ type, page: s.page, rects: s.rects, quote: s.text });
  document.getSelection()?.removeAllRanges();
  closePopover();
  if (last && withComment) openAnnEditor(last, true);
}

// ======================= Viewer host =======================

const viewerHost = {
  annotations: () => S?.anns ?? [],
  selectedId: () => S?.selected ?? null,
  tool: () => tool,
  color: () => color,
  inkWidth: () => settings.inkWidth,
  onCreate(spec: { type: AnnType; page: number; rects: Ann['rects']; ink?: number[][][]; width?: number }, openEditor?: boolean) {
    const a = createAnn(spec);
    if (a && openEditor) { select(a.id); openAnnEditor(a, true); }
  },
  onAnnClick(a: Ann, at: { x: number; y: number }) { select(a.id); openAnnEditor(a, false, at); },
  onEmptyClick() { if (S?.selected) select(null); closePopover(); },
  onErase(id: string) { deleteAnn(id); },
  onPageChange(page: number) {
    const inp = document.querySelector<HTMLInputElement>('.page-input');
    if (inp && document.activeElement !== inp) inp.value = String(page + 1);
    document.querySelectorAll('.thumb.current').forEach((el) => el.classList.remove('current'));
    const t = document.querySelector<HTMLElement>(`.thumb[data-index="${page}"]`);
    if (t) { t.classList.add('current'); if (settings.sidebar && settings.sidebarTab === 'thumbs') t.scrollIntoView({ block: 'nearest' }); }
    persistView();
  },
  onTextSelected(sel: TextSel[] | null, at: { x: number; y: number }) {
    if (!sel) { if (popoverOpen() && document.querySelector('.popover.sel-pop')) closePopover(); return; }
    if (tool === 'highlight') { markupFromSelection(sel, 'highlight'); return; }
    showSelectionToolbar(sel, at);
  },
  onLink(target: PdfLinkTarget) {
    if (!S) return;
    if (target.type === 'destination') jump(target.destination.pageIndex);
    else if (target.action.type === PdfActionType.Goto || target.action.type === PdfActionType.RemoteGoto) jump(target.action.destination.pageIndex);
    else if (target.action.type === PdfActionType.URI) {
      const uri = target.action.uri;
      if (/^(https?|mailto):/i.test(uri) && confirm(`Open link?\n\n${uri}`)) window.open(uri, '_blank', 'noopener');
    }
  },
  onZoomChange(scale: number) {
    const z = document.querySelector('.zoom-label');
    if (z) z.textContent = `${Math.round(scale * 100)}%`;
    persistView();
  },
};

function jump(page: number) {
  if (!S) return;
  S.back.push(S.viewer.current);
  S.viewer.goTo(page);
  document.querySelector('.back-btn')?.classList.remove('hidden');
}
function goBack() {
  if (!S || !S.back.length) return;
  S.viewer.goTo(S.back.pop()!);
  if (!S.back.length) document.querySelector('.back-btn')?.classList.add('hidden');
}

// ======================= Popovers =======================

function colorChips(active: string | null, onPick: (hex: string) => void) {
  return h('div', { class: 'chips' }, ...settings.colors.map((c, i) =>
    h('button', {
      class: `chip ${active?.toLowerCase() === c.hex.toLowerCase() ? 'active' : ''}`, title: `${c.label} (${i + 1})`, 'aria-label': c.label,
      style: `--c:${c.hex}`, type: 'button', onclick: () => onPick(c.hex),
    })));
}

function showSelectionToolbar(sel: TextSel[], at: { x: number; y: number }) {
  const bar = h('div', { class: 'sel-bar' },
    colorChips(null, (hex) => { color = hex; refreshColor(); markupFromSelection(sel, 'highlight'); }),
    h('span', { class: 'sep' }),
    btn('underline', 'Underline', () => markupFromSelection(sel, 'underline')),
    btn('strikeout', 'Strikethrough', () => markupFromSelection(sel, 'strikeout')),
    btn('squiggly', 'Squiggly', () => markupFromSelection(sel, 'squiggly')),
    btn('comment', 'Highlight + comment', () => markupFromSelection(sel, 'highlight', true)),
    btn('copy', 'Copy text', async () => {
      await navigator.clipboard.writeText(sel.map((s) => s.text).join('\n')).catch(() => {});
      toast('Copied (with line breaks cleaned up).', 'ok', 1500); closePopover();
    }),
  );
  popover(bar, at, undefined, 'sel-pop');
}

function openAnnEditor(a: Ann, focusComment: boolean, at?: { x: number; y: number }) {
  if (!S) return;
  const pos = at ?? S.viewer.clientPointOf(a) ?? { x: innerWidth / 2, y: innerHeight / 3 };
  const markup = ['highlight', 'underline', 'strikeout', 'squiggly'].includes(a.type);
  let commentSnap = a.comment ?? '';
  const comment = h('textarea', { class: 'comment', rows: 3, placeholder: 'Add a comment…' }) as HTMLTextAreaElement;
  comment.value = a.comment ?? '';
  const commitComment = debounce(() => updateAnn(a.id, { comment: comment.value }, false), 400);
  comment.addEventListener('input', () => commitComment());
  const closeFromField = () => { closePopover(); S?.viewer.root.focus({ preventScroll: true }); };
  comment.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); closeFromField(); }
  });
  const tags = h('input', { class: 'tags', placeholder: 'tags, comma separated', value: (a.tags ?? []).join(', ') }) as HTMLInputElement;
  tags.addEventListener('change', () => updateAnn(a.id, { tags: tags.value.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean) }));
  tags.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Enter') { tags.dispatchEvent(new Event('change')); e.preventDefault(); closeFromField(); }
  });

  const label = settings.colors.find((c) => c.hex.toLowerCase() === a.color.toLowerCase())?.label;
  const el = h('div', { class: 'ann-editor' },
    h('div', { class: 'row' },
      colorChips(a.color, (hex) => { updateAnn(a.id, { color: hex }); openAnnEditor(S!.anns.find((x) => x.id === a.id)!, false, pos); }),
      h('span', { class: 'grow' }),
      btn('trash', 'Delete (Del)', () => deleteAnn(a.id), { class: 'danger' })),
    markup ? h('div', { class: 'row types' }, ...(['highlight', 'underline', 'strikeout', 'squiggly'] as AnnType[]).map((t) =>
      btn(t, TYPE_LABEL[t], () => { updateAnn(a.id, { type: t }); openAnnEditor(S!.anns.find((x) => x.id === a.id)!, false, pos); }, { class: t === a.type ? 'active' : '' }))) : null,
    a.quote ? h('blockquote', null, a.quote.length > 280 ? a.quote.slice(0, 280) + '…' : a.quote) : null,
    comment, tags,
    h('div', { class: 'meta' }, `${TYPE_LABEL[a.type]}${label ? ` · ${label}` : ''} · page ${a.page + 1}`,
      a.quote ? h('button', { class: 'link', type: 'button', onclick: () => navigator.clipboard.writeText(a.quote!).then(() => toast('Quote copied', 'ok', 1200)) }, 'Copy quote') : null),
  );
  popover(el, pos, () => {
    commitComment.flush();
    if ((a.comment ?? '') !== commentSnap) { commentSnap = a.comment ?? ''; }
  }, 'ann-pop');
  if (focusComment) setTimeout(() => comment.focus(), 0);
}

// ======================= Search =======================

let searchSeq = 0;
async function runSearch(q: string) {
  if (!S) return;
  const s = S;
  s.search.query = q;
  const seq = ++searchSeq;
  if (!q.trim()) { s.search.hits = []; s.search.current = -1; s.viewer.setSearch([], -1); renderSidebarBody(); return; }
  const flags = [s.search.caseSensitive ? MatchFlag.MatchCase : 0, s.search.wholeWord ? MatchFlag.MatchWholeWord : 0].filter(Boolean) as MatchFlag[];
  const status = document.querySelector('.search-count');
  if (status) status.textContent = 'Searching…';
  try {
    const res = await engine.searchAllPages(s.doc, q, { flags }).toPromise();
    if (seq !== searchSeq || S !== s) return;
    s.search.hits = res.results;
    const cur = s.viewer.current;
    s.search.current = res.results.length ? Math.max(0, res.results.findIndex((r) => r.pageIndex >= cur)) : -1;
    s.viewer.setSearch(res.results, s.search.current);
    renderSidebarBody();
  } catch (e) { console.warn(e); }
}
const runSearchSoon = debounce(runSearch, 250);

function stepSearch(d: number) {
  if (!S || !S.search.hits.length) return;
  const n = S.search.hits.length;
  S.search.current = (S.search.current + d + n) % n;
  S.viewer.setSearch(S.search.hits, S.search.current);
  const c = document.querySelector('.search-count');
  if (c) c.textContent = `${S.search.current + 1} / ${n}`;
  document.querySelectorAll('.hit-item.active').forEach((e) => e.classList.remove('active'));
  const item = document.querySelector(`.hit-item[data-i="${S.search.current}"]`);
  item?.classList.add('active'); item?.scrollIntoView({ block: 'nearest' });
}

function openSearch() {
  settings.sidebar = true; settings.sidebarTab = 'search'; saveSettings();
  renderSidebar();
  const inp = document.querySelector<HTMLInputElement>('.search-input');
  const sel = document.getSelection()?.toString().trim();
  if (inp) { if (sel && sel.length < 80) { inp.value = sel; runSearch(sel); } inp.focus(); inp.select(); }
}

// ======================= Organiser: organise / merge / split =======================

const multiInput = h('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, hidden: true }) as HTMLInputElement;
document.body.append(multiInput);

/** Let the user pick one or more PDFs. Resolves [] if cancelled. */
async function pickPdfFiles(): Promise<File[]> {
  if (window.showOpenFilePicker) {
    try {
      const handles = await window.showOpenFilePicker({ id: 'polar-puppy-open', multiple: true, types: [{ description: 'PDF documents', accept: { 'application/pdf': ['.pdf'] } }] });
      return Promise.all(handles.map((x) => x.getFile()));
    } catch (e) {
      if ((e as DOMException).name === 'AbortError') return [];
      throw e;
    }
  }
  return new Promise((resolve) => {
    multiInput.value = '';
    multiInput.onchange = () => resolve([...(multiInput.files ?? [])]);
    multiInput.oncancel = () => resolve([]);
    multiInput.click();
  });
}

/** Open a file as an organiser source; brings along its annotations if it's in the library. */
async function fileToSource(file: File): Promise<OrgSource | null> {
  const bytes = await file.arrayBuffer();
  const doc = await openPdf(bytes, file.name);
  if (!doc) return null;
  const hash = await sha256(bytes);
  const known = (await listLibrary()).find((e) => e.hash === hash);
  const anns = known ? (await loadDocData(known)).annotations : [];
  return { name: file.name, doc, anns, color: '', owned: true };
}

async function filesToSources(files: File[]): Promise<OrgSource[]> {
  const out: OrgSource[] = [];
  for (const f of files) { const s = await fileToSource(f); if (s) out.push(s); }  // one at a time: password prompts
  return out;
}

async function writeSidecarFor(entry: LibEntry, anns: Ann[]) {
  const json = sidecarJson(entry, { annotations: anns, notes: '', updatedAt: now() });
  const targets = new Set<Backend>([await primaryBackend(), await getBrowserBackend()]);
  for (const b of targets) await b.write(`${entry.folder}/annotations.json`, json);
}

const PDF_TYPES = [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }];

const orgHost: OrganizerHost = {
  pickSources: async () => filesToSources(await pickPdfFiles()),
  filesToSources,

  async saveAsNew(name, build) {
    // Ask where to save first (needs the click's user activation), then build.
    let handle: FileSystemFileHandle | undefined;
    if (window.showSaveFilePicker) {
      try { handle = await window.showSaveFilePicker({ suggestedName: name, types: PDF_TYPES }); }
      catch (e) { if ((e as DOMException).name === 'AbortError') return false; throw e; }
    }
    const { bytes, anns } = await build();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    if (handle) { const w = await handle.createWritable(); await w.write(blob); await w.close(); }
    else download(blob, name);
    const file = handle ? await handle.getFile() : new File([blob], name, { type: 'application/pdf' });
    const { entry, notice } = await resolveEntry(file, handle);
    if (notice === 'new' && anns.length) await writeSidecarFor(entry, anns);
    await openDocument(entry, bytes, notice === 'new' ? 'new' : notice);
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

async function organiseCurrent(startWith?: 'split' | 'insert') {
  if (!S) return;
  closePopover();
  if (S.dirty) await saveSidecars();
  const s = S;
  await openOrganizer({
    title: `Organise pages — ${s.entry.name}`,
    baseName: safeName(s.entry.name),
    sources: [{ name: s.entry.name, doc: s.doc, anns: s.anns, color: sourceColor(0), owned: false }],
    host: orgHost,
    startWith,
  });
}

async function mergeFromHome() {
  try {
    const files = await pickPdfFiles();
    if (!files.length) return;
    const sources = await filesToSources(files);
    if (!sources.length) return;
    sources.forEach((s, i) => (s.color = sourceColor(i)));
    await openOrganizer({ title: sources.length > 1 ? `Merge ${sources.length} PDFs` : 'Organise pages', baseName: safeName(sources[0].name), sources, host: orgHost });
  } catch (e) {
    toast(`Could not open: ${(e as Error).message}`, 'error');
  }
}

// ======================= Home (library) =======================

function showLoading(msg: string) {
  clear(app);
  app.append(h('div', { class: 'loading' }, h('img', { src: `${BASE}logo.svg`, alt: '', class: 'loading-logo' }), h('p', null, msg)));
}

async function renderHome() {
  await closeSession();
  history.replaceState(null, '', location.pathname + location.search);
  document.title = 'Polar Puppy — PDF reader & notes';
  clear(app);
  const lib = await listLibrary();
  const fstate = await folderState();
  const fh = await getFolderHandle();

  const grid = h('div', { class: 'lib-grid' });
  const filter = h('input', { class: 'lib-filter', type: 'search', placeholder: 'Filter recent PDFs…' }) as HTMLInputElement;
  const draw = () => {
    clear(grid);
    const q = filter.value.toLowerCase();
    const items = lib.filter((e) => e.name.toLowerCase().includes(q));
    if (!items.length) grid.append(h('p', { class: 'empty' }, lib.length ? 'No matches.' : 'Nothing here yet — open a PDF and it will be remembered here.'));
    for (const e of items) {
      const pct = e.pageCount ? Math.round((((e.view?.page ?? 0) + 1) / e.pageCount) * 100) : 0;
      const card = h('div', { class: 'lib-card', tabindex: '0', role: 'button', title: `Open ${e.name}` },
        h('div', { class: 'lib-thumb' }, e.thumb ? h('img', { src: e.thumb, alt: '' }) : icon('md', 34)),
        h('div', { class: 'lib-info' },
          h('div', { class: 'lib-name' }, e.name),
          h('div', { class: 'lib-meta' }, `p. ${(e.view?.page ?? 0) + 1} / ${e.pageCount || '?'}`, e.annCount ? ` · ${e.annCount} notes` : '', ` · ${relTime(e.openedAt)}`),
          h('div', { class: 'progress' }, h('span', { style: `width:${pct}%` }))),
        h('div', { class: 'lib-actions' },
          btn('open', 'Locate file (relink a moved PDF)', (ev) => { ev.stopPropagation(); pickFile(e.id); }),
          btn('x', 'Remove from recent (files are kept)', async (ev) => { ev.stopPropagation(); await removeEntry(e.id); lib.splice(lib.indexOf(e), 1); draw(); })),
      );
      card.addEventListener('click', () => openEntry(e));
      card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openEntry(e); });
      grid.append(card);
    }
  };
  filter.addEventListener('input', draw);
  draw();

  let folderCard: HTMLElement;
  if (!supportsFolders) {
    folderCard = h('div', { class: 'folder-card muted' }, icon('folder'), h('div', null,
      h('strong', null, 'Working copies are kept in browser storage'),
      h('p', null, 'Saving to a real folder on disk needs Chrome, Edge, Brave or Opera. Use Export to download your annotated PDF and notes.')));
  } else if (fstate === 'none') {
    folderCard = h('div', { class: 'folder-card' }, icon('folder'), h('div', null,
      h('strong', null, 'Choose a working folder'),
      h('p', null, 'Polar Puppy keeps a copy of each PDF you edit there, along with annotations.json, notes.md and the annotated PDF. Your originals are never changed.')),
      h('button', { class: 'primary', onclick: async () => { try { await chooseFolder(); toast('Working folder set.', 'ok'); renderHome(); } catch { /* cancelled */ } } }, 'Choose folder'));
  } else {
    folderCard = h('div', { class: `folder-card ${fstate === 'granted' ? 'ok' : 'warn'}` }, icon('folder'), h('div', null,
      h('strong', null, `Working folder: ${fh?.name}`),
      h('p', null, fstate === 'granted' ? 'Connected — copies, notes and annotated PDFs are saved here.' : 'Click Reconnect to allow saving to this folder again (browsers ask once per visit).')),
      fstate !== 'granted' ? h('button', { class: 'primary', onclick: async () => { if (await reconnectFolder()) { toast('Folder reconnected.', 'ok'); renderHome(); } } }, 'Reconnect') : null,
      h('button', { class: 'ghost', onclick: async () => { try { await chooseFolder(); renderHome(); } catch { /* cancelled */ } } }, 'Change'));
  }

  app.append(h('div', { class: 'home' },
    h('header', { class: 'home-top' },
      h('div', { class: 'brand' }, h('img', { src: `${BASE}logo.svg`, alt: '', class: 'brand-logo' }), h('span', null, 'Polar Puppy')),
      h('div', { class: 'grow' }),
      btn('keyboard', 'Keyboard shortcuts (?)', showHelp),
      btn(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 'Toggle light/dark (D)', () => { toggleTheme(); renderHome(); }),
      btn('settings', 'Settings', showSettings)),
    h('section', { class: 'hero' },
      h('img', { src: `${BASE}logo.svg`, alt: 'Polar Puppy logo: a polar bear cub reading with glasses', class: 'hero-logo' }),
      h('div', null,
        h('h1', null, 'Read, highlight and take notes on PDFs.'),
        h('p', { class: 'sub' }, 'Runs entirely in your browser with PDFium WebAssembly. Your files never leave this computer.'),
        h('div', { class: 'hero-actions' },
          h('button', { class: 'primary big', onclick: () => pickFile() }, icon('open'), 'Open PDF'),
          h('button', { class: 'ghost big', onclick: mergeFromHome, title: 'Combine several PDFs, reorder pages, then save as one' }, icon('merge'), 'Merge PDFs'),
          h('span', { class: 'hint' }, `or drop a file anywhere · ${modKey}+O`)))),
    folderCard,
    h('section', { class: 'recent' },
      h('div', { class: 'recent-head' }, h('h2', null, 'Recent'), lib.length > 4 ? filter : null),
      grid),
    h('footer', { class: 'home-foot' }, 'Polar Puppy · open source · ', h('a', { href: 'https://github.com/embedpdf/embed-pdf-viewer', target: '_blank', rel: 'noopener' }, 'PDFium engine by EmbedPDF'))));
}

// ======================= Reader layout =======================

let sidebarEl: HTMLElement, notesEl: HTMLElement, mainEl: HTMLElement, topbarEl: HTMLElement;

function renderReader() {
  if (!S) return;
  clear(app);
  topbarEl = h('header', { class: 'topbar' });
  sidebarEl = h('aside', { class: 'sidebar' });
  notesEl = h('aside', { class: 'notes-panel' });
  mainEl = h('main', { class: 'main' });
  const banner = h('div', { class: 'banner hidden' });
  app.append(h('div', { class: 'reader' }, topbarEl, h('div', { class: 'body' }, sidebarEl, h('div', { class: 'center' }, banner, mainEl), notesEl)));
  S.viewer.mount(mainEl);
  renderTopbar();
  renderSidebar();
  renderNotes();
  applyTool();
  checkFolderBanner(banner);
}

async function checkFolderBanner(banner: HTMLElement) {
  if ((await folderState()) !== 'needs-permission') return;
  const fh = await getFolderHandle();
  clear(banner);
  banner.append(icon('plug'), h('span', null, `Working folder “${fh?.name}” is disconnected — changes are being kept in browser storage.`),
    h('button', { class: 'primary small', onclick: async () => {
      if (await reconnectFolder()) { banner.classList.add('hidden'); toast('Reconnected — saving to folder.', 'ok'); if (S) { S.dirty = true; await saveSidecars(); if (settings.autosavePdf) savePdf(false); } }
    } }, 'Reconnect'));
  banner.classList.remove('hidden');
}

function refreshChrome() { if (S) { renderTopbar(); applyTool(); } }

function toolBtn(t: Tool, iconName: string, title: string) {
  return btn(iconName, title, () => setTool(tool === t && t !== 'select' ? 'select' : t), { class: `tool ${tool === t ? 'active' : ''}`, dataset: { tool: t } });
}

function renderTopbar() {
  if (!S) return;
  clear(topbarEl);
  const s = S;
  const pageInput = h('input', { class: 'page-input', value: String(s.viewer.current + 1), 'aria-label': 'Page number', inputmode: 'numeric' }) as HTMLInputElement;
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const n = parseInt(pageInput.value, 10); if (n >= 1 && n <= s.doc.pageCount) jump(n - 1); pageInput.blur(); }
    if (e.key === 'Escape') pageInput.blur();
  });
  pageInput.addEventListener('focus', () => pageInput.select());

  const more = btn('settings', 'More', (e) => showMoreMenu(e.currentTarget as HTMLElement));

  topbarEl.append(
    h('div', { class: 'tb-group' },
      btn('home', 'Library (Esc Esc)', () => renderHome()),
      btn('panelLeft', 'Toggle sidebar ([)', toggleSidebar, { class: settings.sidebar ? 'on' : '' }),
      btn('back', 'Back (Alt+←)', goBack, { class: `back-btn ${s.back.length ? '' : 'hidden'}` }),
      h('div', { class: 'doc-title' },
        h('span', { class: 'name', title: s.entry.name }, s.entry.name),
        h('span', { class: `save-status ${saveStatus}` }))),
    h('div', { class: 'tb-group tools' },
      toolBtn('select', 'select', 'Select & annotate text (V)'),
      toolBtn('highlight', 'highlight', 'Highlighter: selected text is highlighted instantly (H)'),
      toolBtn('ink', 'ink', 'Pen (P)'),
      toolBtn('note', 'note', 'Sticky note (N)'),
      toolBtn('box', 'box', 'Area box for figures (B)'),
      toolBtn('eraser', 'eraser', 'Eraser (E)'),
      h('span', { class: 'sep' }),
      h('div', { class: 'tb-colors' }, colorChips(color, (hex) => { color = hex; refreshColor(); })),
      tool === 'ink' ? inkWidthControl() : null,
      h('span', { class: 'sep' }),
      btn('undo', `Undo (${modKey}+Z)`, undo, { class: 'undo-btn' }),
      btn('redo', `Redo (${modKey}+Shift+Z)`, redo, { class: 'redo-btn' })),
    h('div', { class: 'tb-group' },
      h('div', { class: 'pager' }, pageInput, h('span', { class: 'of' }, `/ ${s.doc.pageCount}`)),
      h('span', { class: 'sep' }),
      btn('zoomOut', 'Zoom out (-)', () => s.viewer.zoomBy(1 / 1.15)),
      h('button', { class: 'zoom-label', title: 'Fit width (0) — click to toggle fit page', type: 'button', onclick: () => s.viewer.setZoom(s.viewer.zoom === 'width' ? 'page' : 'width') }, `${Math.round(s.viewer.scale * 100)}%`),
      btn('zoomIn', 'Zoom in (+)', () => s.viewer.zoomBy(1.15)),
      h('span', { class: 'sep' }),
      btn('search', `Search (${modKey}+F)`, openSearch),
      btn('organise', 'Organise pages: reorder, rotate, delete, merge, split (O)', () => organiseCurrent()),
      btn('save', `Save annotated PDF to working folder (${modKey}+S)`, () => savePdf(true)),
      btn('notes', 'Notes panel (])', toggleNotes, { class: settings.notesPanel ? 'on' : '' }),
      more),
  );
  setSaveStatus(saveStatus);
  updateUndoButtons();
}

function inkWidthControl() {
  const r = h('input', { type: 'range', min: '0.5', max: '8', step: '0.5', value: String(settings.inkWidth), class: 'ink-width', title: 'Pen width' }) as HTMLInputElement;
  r.addEventListener('input', () => { settings.inkWidth = Number(r.value); saveSettings(); });
  return r;
}

function updateUndoButtons() {
  document.querySelector('.undo-btn')?.toggleAttribute('disabled', !S?.undo.length);
  document.querySelector('.redo-btn')?.toggleAttribute('disabled', !S?.redo.length);
}

function refreshColor() {
  document.querySelectorAll('.tb-colors .chip').forEach((c, i) => c.classList.toggle('active', settings.colors[i]?.hex === color));
}

function setTool(t: Tool) {
  tool = t;
  closePopover();
  if (t !== 'select' && t !== 'highlight') document.getSelection()?.removeAllRanges();
  renderTopbar();
  applyTool();
}

function applyTool() { S?.viewer.root.setAttribute('data-tool', tool); }

function showMoreMenu(anchor: HTMLElement) {
  if (!S) return;
  const r = anchor.getBoundingClientRect();
  const item = (ic: string, label: string, fn: () => void, hint = '') =>
    h('button', { class: 'menu-item', type: 'button', onclick: () => { closePopover(); fn(); } }, icon(ic, 16), h('span', null, label), hint ? h('kbd', null, hint) : null);
  const menu = h('div', { class: 'menu' },
    item('pdf', 'Download annotated PDF', downloadAnnotated),
    item('md', 'Export notes & highlights (Markdown)', () => S && download(buildMarkdown(S.entry.name, S.notes, S.anns, settings.colors), `${safeName(S.entry.name)} - notes.md`)),
    h('hr'),
    item('organise', 'Organise pages…', () => organiseCurrent(), 'O'),
    item('merge', 'Merge with other PDFs…', () => organiseCurrent('insert')),
    item('split', 'Split / extract pages…', () => organiseCurrent('split')),
    h('hr'),
    item('json', 'Export annotations (JSON)', () => S && download(sidecarJson(S.entry, { annotations: S.anns, notes: S.notes, updatedAt: S.updatedAt }), `${safeName(S.entry.name)} - annotations.json`)),
    h('hr'),
    item(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 'Light / dark theme', toggleTheme, 'D'),
    item('night', `${settings.nightPages ? 'Normal' : 'Night'} page colours`, toggleNight, 'I'),
    item('folder', 'Working folder & settings', showSettings),
    item('keyboard', 'Keyboard shortcuts', showHelp, '?'),
  );
  popover(menu, { x: r.left + r.width / 2 - 100, y: r.bottom - 4 }, undefined, 'menu-pop');
}

function toggleNight() { settings.nightPages = !settings.nightPages; saveSettings(); applyTheme(); }
function toggleSidebar() { settings.sidebar = !settings.sidebar; saveSettings(); renderSidebar(); renderTopbar(); }
function toggleNotes() { settings.notesPanel = !settings.notesPanel; saveSettings(); renderNotes(); renderTopbar(); }

// ======================= Sidebar =======================

let sidebarBody: HTMLElement;
let thumbIO: IntersectionObserver | null = null;

function renderSidebar() {
  if (!S || !sidebarEl) return;
  clear(sidebarEl);
  sidebarEl.classList.toggle('hidden', !settings.sidebar);
  if (!settings.sidebar) return;
  const tab = (id: Settings['sidebarTab'], ic: string, label: string, count?: number) =>
    h('button', { class: `tab ${settings.sidebarTab === id ? 'active' : ''}`, title: label, type: 'button', onclick: () => { settings.sidebarTab = id; saveSettings(); renderSidebar(); if (id === 'search') document.querySelector<HTMLInputElement>('.search-input')?.focus(); } },
      icon(ic, 16), h('span', null, label), count ? h('span', { class: 'badge' }, String(count)) : null);
  sidebarBody = h('div', { class: 'sb-body' });
  sidebarEl.append(
    h('div', { class: 'tabs' },
      tab('thumbs', 'thumbs', 'Pages'),
      tab('outline', 'outline', 'Outline'),
      tab('annots', 'highlight', 'Notes', S.anns.length),
      tab('search', 'search', 'Search')),
    sidebarBody);
  renderSidebarBody(true);
}

function renderSidebarBody(full = false) {
  if (!S || !settings.sidebar || !sidebarBody) return;
  const badge = sidebarEl.querySelector('.tab:nth-child(3) .badge');
  if (badge) badge.textContent = String(S.anns.length);
  else if (S.anns.length && !full) { renderSidebar(); return; }
  switch (settings.sidebarTab) {
    case 'thumbs': if (full) renderThumbs(); break;
    case 'outline': if (full) renderOutline(); break;
    case 'annots': renderAnnList(); break;
    case 'search': renderSearchPanel(full); break;
  }
}

function renderThumbs() {
  if (!S) return;
  const s = S;
  thumbIO?.disconnect();
  const list = h('div', { class: 'thumbs' });
  const urls: string[] = [];
  thumbIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target as HTMLElement;
      thumbIO!.unobserve(el);
      const p = s.doc.pages[Number(el.dataset.index)];
      engine.renderPage(s.doc, p, { scaleFactor: 160 / p.size.width, dpr: Math.min(devicePixelRatio, 2), withAnnotations: true, imageType: 'image/webp' }).toPromise()
        .then((b) => { const u = URL.createObjectURL(b); urls.push(u); el.querySelector('img')!.src = u; }).catch(() => {});
    }
  }, { root: sidebarBody, rootMargin: '300px 0px' });
  for (const p of s.doc.pages) {
    const has = s.anns.some((a) => a.page === p.index);
    const t = h('button', { class: `thumb ${p.index === s.viewer.current ? 'current' : ''}`, type: 'button', dataset: { index: String(p.index) }, onclick: () => jump(p.index) },
      h('div', { class: 'thumb-img', style: `aspect-ratio:${p.size.width}/${p.size.height}` }, h('img', { alt: '' })),
      h('span', null, String(p.index + 1), has ? h('i', { class: 'dot' }) : null));
    list.append(t);
    thumbIO.observe(t);
  }
  clear(sidebarBody);
  sidebarBody.append(h('div', { class: 'thumbs-head' }, h('button', { class: 'ghost small', type: 'button', onclick: () => organiseCurrent() }, icon('organise', 14), 'Organise pages')), list);
  requestAnimationFrame(() => list.querySelector('.thumb.current')?.scrollIntoView({ block: 'center' }));
}

async function renderOutline() {
  if (!S) return;
  const s = S;
  clear(sidebarBody);
  sidebarBody.append(h('p', { class: 'empty' }, 'Loading…'));
  const { bookmarks } = await engine.getBookmarks(s.doc).toPromise().catch(() => ({ bookmarks: [] as PdfBookmarkObject[] }));
  if (S !== s || settings.sidebarTab !== 'outline') return;
  clear(sidebarBody);
  if (!bookmarks.length) { sidebarBody.append(h('p', { class: 'empty' }, 'This PDF has no outline.')); return; }
  const pageOf = (b: PdfBookmarkObject): number | null => {
    const t = b.target;
    if (!t) return null;
    if (t.type === 'destination') return t.destination.pageIndex;
    if (t.action.type === PdfActionType.Goto) return t.action.destination.pageIndex;
    return null;
  };
  const build = (items: PdfBookmarkObject[], depth: number): HTMLElement => h('ul', { class: 'outline' }, ...items.map((b) => {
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
  sidebarBody.append(build(bookmarks, 0));
}

let annFilter: { color: string | null; type: AnnType | null; q: string } = { color: null, type: null, q: '' };

function renderAnnList() {
  if (!S) return;
  const s = S;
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
    ...(Object.keys(TYPE_LABEL) as AnnType[]).map((t) => h('option', { value: t, selected: annFilter.type === t }, TYPE_LABEL[t]))) as HTMLSelectElement;
  typeSel.addEventListener('change', () => { annFilter.type = (typeSel.value || null) as AnnType | null; drawList(); });
  const list = h('div', { class: 'ann-list' });
  const drawList = () => {
    clear(list);
    const ql = annFilter.q.toLowerCase();
    const items = s.anns
      .filter((a) => (!annFilter.color || a.color.toLowerCase() === annFilter.color.toLowerCase()) && (!annFilter.type || a.type === annFilter.type))
      .filter((a) => !ql || `${a.quote ?? ''} ${a.comment ?? ''} ${(a.tags ?? []).join(' ')}`.toLowerCase().includes(ql))
      .sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
    if (!items.length) {
      list.append(h('p', { class: 'empty' }, s.anns.length ? 'Nothing matches the filter.' : 'Select text to highlight it, or use the pen, note and area tools. Everything you mark shows up here.'));
      return;
    }
    let page = -1;
    for (const a of items) {
      if (a.page !== page) { page = a.page; list.append(h('div', { class: 'ann-page' }, `Page ${page + 1}`)); }
      const label = settings.colors.find((c) => c.hex.toLowerCase() === a.color.toLowerCase())?.label;
      const it = h('div', { class: `ann-item ${s.selected === a.id ? 'active' : ''}`, dataset: { id: a.id }, tabindex: '0', style: `--c:${a.color}` },
        h('div', { class: 'ann-head' }, icon(a.type, 14), h('span', null, TYPE_LABEL[a.type]), label ? h('span', { class: 'lbl' }, label) : null),
        a.quote ? h('div', { class: 'quote' }, a.quote) : null,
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
}

function renderSearchPanel(full: boolean) {
  if (!S) return;
  const s = S;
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
    const opt = (label: string, key: 'caseSensitive' | 'wholeWord') => {
      const c = h('input', { type: 'checkbox', checked: s.search[key] }) as HTMLInputElement;
      c.addEventListener('change', () => { s.search[key] = c.checked; runSearch(input.value); });
      return h('label', { class: 'opt' }, c, label);
    };
    sidebarBody.append(
      h('div', { class: 'search-box' }, input,
        h('div', { class: 'row' }, opt('Match case', 'caseSensitive'), opt('Whole word', 'wholeWord'), h('span', { class: 'grow' }),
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
  if (!S || !notesEl) return;
  const s = S;
  clear(notesEl);
  notesEl.classList.toggle('hidden', !settings.notesPanel);
  if (!settings.notesPanel) return;
  const ta = h('textarea', { class: 'notes-text', placeholder: 'Write your notes in Markdown…\n\nTip: “Insert page link” adds a [p. N] link you can click in Preview.', spellcheck: true }) as HTMLTextAreaElement;
  ta.value = s.notes;
  const preview = h('div', { class: 'notes-preview hidden' });
  const words = h('span', { class: 'wc' });
  const updWc = () => { const n = ta.value.trim() ? ta.value.trim().split(/\s+/).length : 0; words.textContent = `${n} word${n === 1 ? '' : 's'}`; };
  ta.addEventListener('input', () => { s.notes = ta.value; updWc(); markChanged('notes'); });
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
        const m = a.getAttribute('href')?.match(/^#p=(\d+)$/);
        if (m) a.addEventListener('click', (e) => { e.preventDefault(); jump(Number(m[1]) - 1); });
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
    s.notes = ta.value; updWc(); markChanged('notes'); ta.focus();
  };
  notesEl.append(
    h('div', { class: 'notes-head' }, h('h3', null, 'Notes'), h('span', { class: 'grow' }), toggleBtn, btn('x', 'Close (])', toggleNotes)),
    h('div', { class: 'notes-tools' },
      h('button', { class: 'ghost small', type: 'button', title: 'Insert a link to the current page (quotes selected text)', onclick: insertLink }, icon('link', 14), 'Insert page link'),
      h('span', { class: 'grow' }), words),
    ta, preview);
}

// ======================= Dialogs =======================

function showHelp() {
  const rows: [string, string][] = [
    [`${modKey}+O`, 'Open a PDF'], [`${modKey}+S`, 'Save annotated PDF + snapshot to working folder'], [`${modKey}+F`, 'Search'],
    [`${modKey}+Z / ${modKey}+Shift+Z`, 'Undo / redo'], ['V H P N B E', 'Tools: select, highlighter, pen, note, area, eraser'],
    ['1 – 5', 'Pick colour'], ['Select text', 'Colour = highlight · U / S / ~ = underline, strike, squiggly'],
    ['Del', 'Delete selected annotation'], ['+ / − / 0 / 9', 'Zoom in / out / fit width / fit page'], [`${modKey}+wheel`, 'Zoom at pointer'],
    ['J / K', 'Next / previous page'], ['Alt+←', 'Back after following a link'], ['[ / ]', 'Toggle sidebar / notes'],
    ['D / I', 'Dark theme / night page colours'], ['Esc', 'Close popup, deselect, back to select tool'], ['O', 'Organise pages (reorder, rotate, merge, split)'], ['?', 'This help'],
  ];
  modal('Keyboard shortcuts', h('div', null,
    h('table', { class: 'keys' }, ...rows.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d)))),
    h('h3', null, 'Where is my work saved?'),
    h('p', null, 'Each PDF gets its own sub-folder in your working folder (or in browser storage if none is chosen): ',
      h('code', null, 'original.pdf'), ', ', h('code', null, 'annotations.json'), ', ', h('code', null, 'notes.md'), ', ', h('code', null, 'summary.md'), ', the annotated PDF, and ',
      h('code', null, 'versions/'), ' snapshots from each explicit save. Your original file is never modified.')), { wide: true });
}

async function showSettings() {
  const fstate = await folderState();
  const fh = await getFolderHandle();
  const author = h('input', { value: settings.author, placeholder: 'Your name (stored in exported PDF annotations)' }) as HTMLInputElement;
  author.addEventListener('change', () => { settings.author = author.value.trim(); saveSettings(); });
  const theme = h('select', null, ...(['system', 'light', 'dark'] as const).map((t) => h('option', { value: t, selected: settings.theme === t }, t[0].toUpperCase() + t.slice(1)))) as HTMLSelectElement;
  theme.addEventListener('change', () => { settings.theme = theme.value as Settings['theme']; saveSettings(); applyTheme(); refreshChrome(); });
  const autosave = h('input', { type: 'checkbox', checked: settings.autosavePdf }) as HTMLInputElement;
  autosave.addEventListener('change', () => { settings.autosavePdf = autosave.checked; saveSettings(); });
  const colorRows = settings.colors.map((c, i) => {
    const pick = h('input', { type: 'color', value: c.hex }) as HTMLInputElement;
    const name = h('input', { value: c.label }) as HTMLInputElement;
    const upd = () => {
      settings.colors = settings.colors.map((x, j) => (j === i ? { hex: pick.value, label: name.value || x.label } : x));
      saveSettings(); refreshChrome();
    };
    pick.addEventListener('change', upd); name.addEventListener('change', upd);
    return h('div', { class: 'color-row' }, pick, name, h('span', { class: 'muted' }, `key ${i + 1}`));
  });
  const folderBox = h('div', { class: 'set-folder' },
    !supportsFolders ? h('p', null, 'This browser cannot write to folders on disk. Work is kept in browser storage; use Export to save files.')
      : h('div', null,
        h('p', null, fh ? `Current: “${fh.name}” — ${fstate === 'granted' ? 'connected' : 'needs reconnecting'}` : 'No folder chosen — work is kept in browser storage.'),
        h('div', { class: 'row' },
          h('button', { class: 'primary', onclick: async () => { try { await chooseFolder(); toast('Working folder set.', 'ok'); dlg.close(); if (S) { S.dirty = true; saveSidecars(); } else renderHome(); } catch { /* cancelled */ } } }, fh ? 'Change folder' : 'Choose folder'),
          fh && fstate !== 'granted' ? h('button', { class: 'ghost', onclick: async () => { if (await reconnectFolder()) { toast('Reconnected', 'ok'); dlg.close(); } } }, 'Reconnect') : null,
          fh ? h('button', { class: 'ghost', onclick: async () => { await forgetFolder(); toast('Folder forgotten (files on disk are untouched).', 'info'); dlg.close(); if (!S) renderHome(); } }, 'Stop using folder') : null)));
  const dlg = modal('Settings', h('div', { class: 'settings' },
    h('h3', null, 'Working folder'), folderBox,
    h('h3', null, 'Appearance'), h('label', { class: 'field' }, h('span', null, 'Theme'), theme),
    h('h3', null, 'Annotations'),
    h('label', { class: 'field' }, h('span', null, 'Author'), author),
    h('label', { class: 'field check' }, autosave, h('span', null, 'Keep the annotated PDF in the working folder up to date automatically')),
    h('p', { class: 'muted' }, 'Highlight colours and what they mean:'),
    ...colorRows), { wide: true });
}

// ======================= Keyboard & drag-drop =======================

addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  const typing = t.closest('input, textarea, select, [contenteditable]');
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  if (mod && k.toLowerCase() === 'o') { e.preventDefault(); pickFile(); return; }
  if (!S) { if (!typing && k === '?') showHelp(); if (!typing && k.toLowerCase() === 'd' && !mod) { toggleTheme(); renderHome(); } return; }
  if (mod && k.toLowerCase() === 's') { e.preventDefault(); savePdf(true); return; }
  if (mod && k.toLowerCase() === 'f') { e.preventDefault(); openSearch(); return; }
  if (typing) return;
  if (mod && k.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && k.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (e.altKey && k === 'ArrowLeft') { e.preventDefault(); goBack(); return; }
  if (mod || e.altKey) return;
  const sel = S.viewer.readSelection();
  if (sel) {
    if (k.toLowerCase() === 'h') { markupFromSelection(sel, 'highlight'); return; }
    if (k.toLowerCase() === 'u') { markupFromSelection(sel, 'underline'); return; }
    if (k.toLowerCase() === 's') { markupFromSelection(sel, 'strikeout'); return; }
    if (k === '~') { markupFromSelection(sel, 'squiggly'); return; }
  }
  switch (k) {
    case 'Escape':
      if (popoverOpen()) closePopover();
      else if (S.selected) select(null);
      else if (tool !== 'select') setTool('select');
      else if (S.search.hits.length) { S.search.hits = []; S.viewer.setSearch([], -1); }
      return;
    case 'Delete': case 'Backspace': if (S.selected) { e.preventDefault(); deleteAnn(S.selected); } return;
    case '+': case '=': S.viewer.zoomBy(1.15); return;
    case '-': case '_': S.viewer.zoomBy(1 / 1.15); return;
    case '0': S.viewer.setZoom('width'); return;
    case '9': S.viewer.setZoom('page'); return;
    case '[': toggleSidebar(); return;
    case ']': toggleNotes(); return;
    case '?': showHelp(); return;
  }
  const lower = k.toLowerCase();
  const tools: Record<string, Tool> = { v: 'select', h: 'highlight', p: 'ink', n: 'note', b: 'box', e: 'eraser' };
  if (tools[lower]) { setTool(tool === tools[lower] && lower !== 'v' ? 'select' : tools[lower]); return; }
  if (/^[1-9]$/.test(k) && settings.colors[Number(k) - 1]) {
    color = settings.colors[Number(k) - 1].hex; refreshColor();
    if (S.selected) updateAnn(S.selected, { color });
    return;
  }
  if (lower === 'j') { S.viewer.goTo(S.viewer.current + 1); return; }
  if (lower === 'k') { S.viewer.goTo(S.viewer.current - 1); return; }
  if (lower === 'd') { toggleTheme(); return; }
  if (lower === 'i') { toggleNight(); return; }
  if (lower === 'o') { organiseCurrent(); return; }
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
  const item = [...(e.dataTransfer?.items ?? [])].find((i) => i.kind === 'file');
  if (!item) return;
  const handlePromise = item.getAsFileSystemHandle?.();
  const file = item.getAsFile();
  let handle: FileSystemFileHandle | undefined;
  try { const hnd = await handlePromise; if (hnd?.kind === 'file') handle = hnd as FileSystemFileHandle; } catch { /* no handle */ }
  if (file) openFile(file, handle);
});

// PWA-ish: let the OS "Open with" hand us files when installed (Chromium launch queue).
(window as unknown as { launchQueue?: { setConsumer(cb: (p: { files: FileSystemFileHandle[] }) => void): void } }).launchQueue?.setConsumer(async (params) => {
  const handle = params.files?.[0];
  if (handle) openFile(await handle.getFile(), handle);
});

// ======================= Boot =======================

(async function boot() {
  const m = location.hash.match(/doc=([\w-]+)/);
  if (m) {
    const e = await getEntry(m[1]);
    // Reopen after a refresh if the browser still grants access without a prompt.
    if (e?.handle && (await e.handle.queryPermission?.({ mode: 'read' })) === 'granted') { showLoading(`Opening ${e.name}…`); openEntry(e); return; }
    if (e && !e.handle && e.storedCopy) { showLoading(`Opening ${e.name}…`); openEntry(e); return; }
  }
  renderHome();
})();

