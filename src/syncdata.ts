// What gets synced between devices (and saved in backups), and how two copies are merged.
//
// Everything is merged three-way against the "base" — the state both sides agreed on at the last
// sync — so that deletions, undo and edits made on two devices at once all come out right:
//   • changed on one side only   → that side wins
//   • changed on both sides      → the newer edit wins (notes are combined instead, so no text is lost)
//   • deleted on one side, untouched on the other → deleted
//   • deleted on one side, edited on the other    → the edit is kept
// Without a base (first sync, importing a backup) the two copies are simply combined.

import { Ann, Bookmark, FormValues, now } from './model';
import type { DocData, LibEntry } from './library';

/** Short content hash used to tell whether an item changed. */
export function vhash(o: unknown): string {
  const s = JSON.stringify(o) ?? '';
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36) + s.length.toString(36);
}

export type Base = Record<string, string>; // item id → vhash at the last sync

/** Three-way merge of a keyed collection. `newer(a, b)` says whether a is the more recent edit. */
export function merge3<T>(L: T[], R: T[], B: Base | null, key: (t: T) => string, newer: (a: T, b: T) => boolean,
  combine?: (a: T, b: T) => T, ver: (t: T) => string = vhash): T[] {
  const lm = new Map(L.map((x) => [key(x), x])), rm = new Map(R.map((x) => [key(x), x]));
  const out: T[] = [];
  const ids = new Set([...lm.keys(), ...rm.keys()]);
  for (const id of ids) {
    const l = lm.get(id), r = rm.get(id), b = B?.[id];
    if (l && r) {
      const lh = ver(l), rh = ver(r);
      if (lh === rh || rh === b) out.push(l);
      else if (lh === b) out.push(r);
      else out.push(combine ? combine(l, r) : newer(r, l) ? r : l);
    } else if (l) {
      if (b === undefined || ver(l) !== b) out.push(l); // new here, or edited here after the other side deleted it
    } else if (r) {
      if (b === undefined || ver(r) !== b) out.push(r);
    }
  }
  // keep the local order, then new remote items
  const order = new Map([...L, ...R].map((x, i) => [key(x), i]));
  return out.sort((a, b) => order.get(key(a))! - order.get(key(b))!);
}

export const baseOf = <T>(items: T[], key: (t: T) => string): Base => Object.fromEntries(items.map((x) => [key(x), vhash(x)]));

// ---------------- Library entries ----------------

/** The device-independent part of a library entry. */
export interface SyncEntry {
  syncId: string;
  name: string; hash: string; size: number; pageCount: number;
  addedAt: string; openedAt: string; updatedAt: string;
  view?: LibEntry['view']; readSeconds?: number; sessions?: number; pagesSeen?: number[];
  tags?: string[]; meta?: LibEntry['meta']; annCount?: number;
  thumb?: string;
  notebook?: LibEntry['notebook'];
}

export function toSyncEntry(e: LibEntry): SyncEntry {
  return {
    syncId: e.syncId ?? e.id, name: e.name, hash: e.hash, size: e.size, pageCount: e.pageCount,
    addedAt: e.addedAt, openedAt: e.openedAt, updatedAt: e.updatedAt ?? e.openedAt,
    view: e.view, readSeconds: e.readSeconds, sessions: e.sessions, pagesSeen: e.pagesSeen,
    tags: e.tags, meta: e.meta, annCount: e.annCount,
    thumb: e.thumb && e.thumb.length < 60_000 ? e.thumb : undefined,
    notebook: e.notebook,
  };
}

export const entryKey = (e: SyncEntry) => e.syncId;
/** Versioned fields only (the thumbnail is cosmetic and should not count as an edit). */
const entryVersion = (e: SyncEntry) => ({ ...e, thumb: undefined });

/** Both devices changed the same entry: keep the most of each (time read, pages seen) and the latest of the rest. */
function combineEntries(a: SyncEntry, b: SyncEntry): SyncEntry {
  const [nw, old] = a.updatedAt >= b.updatedAt ? [a, b] : [b, a];
  const viewFrom = a.openedAt >= b.openedAt ? a : b;
  return {
    ...old, ...nw,
    view: viewFrom.view, openedAt: viewFrom.openedAt,
    addedAt: a.addedAt < b.addedAt ? a.addedAt : b.addedAt,
    readSeconds: Math.max(a.readSeconds ?? 0, b.readSeconds ?? 0) || undefined,
    sessions: Math.max(a.sessions ?? 0, b.sessions ?? 0) || undefined,
    pagesSeen: [...new Set([...(a.pagesSeen ?? []), ...(b.pagesSeen ?? [])])].sort((x, y) => x - y),
    thumb: nw.thumb ?? old.thumb,
    // notebooks: pages added on both devices are not thrown away; the longer page list wins
    notebook: nw.notebook && old.notebook && old.notebook.pages.length > nw.notebook.pages.length
      ? { ...nw.notebook, pages: [...nw.notebook.pages, ...old.notebook.pages.slice(nw.notebook.pages.length)] } : nw.notebook ?? old.notebook,
  };
}

const entryVer = (e: SyncEntry) => vhash(entryVersion(e));

export const mergeEntries = (L: SyncEntry[], R: SyncEntry[], B: Base | null): SyncEntry[] =>
  merge3(L, R, B, entryKey, (a, b) => a.updatedAt > b.updatedAt, combineEntries, entryVer);
export const entryBase = (entries: SyncEntry[]): Base => Object.fromEntries(entries.map((e) => [e.syncId, entryVer(e)]));

// ---------------- Per-document data ----------------

export interface SyncDoc {
  syncId: string;
  fileHash?: string;
  updatedAt: string;
  annotations: Ann[];
  bookmarks: Bookmark[];
  notes: string;
  forms: FormValues;
  importedRefs: string[] | null;
}

export interface DocBase { anns: Base; bms: Base; notes: string; forms: Base }

export const toSyncDoc = (syncId: string, d: DocData): SyncDoc => ({
  syncId, fileHash: d.fileHash, updatedAt: d.updatedAt || now(),
  annotations: d.annotations, bookmarks: d.bookmarks, notes: d.notes, forms: d.forms, importedRefs: d.importedRefs,
});
export const fromSyncDoc = (d: SyncDoc): DocData => ({
  annotations: d.annotations ?? [], bookmarks: d.bookmarks ?? [], notes: d.notes ?? '', forms: d.forms ?? {},
  importedRefs: d.importedRefs ?? null, updatedAt: d.updatedAt, fileHash: d.fileHash,
});

/** Content of a document that matters for syncing (excludes timestamps). */
export const docVersion = (d: SyncDoc | null) => (d ? vhash([d.annotations, d.bookmarks, d.notes, d.forms, d.importedRefs ?? null]) : '');

export function docBase(d: SyncDoc): DocBase {
  return {
    anns: baseOf(d.annotations, (a) => a.id),
    bms: baseOf(d.bookmarks, (b) => b.id),
    notes: vhash(d.notes),
    forms: Object.fromEntries(Object.entries(d.forms).map(([k, v]) => [k, vhash(v)])),
  };
}

function mergeNotes(l: SyncDoc, r: SyncDoc, base: string | undefined): string {
  if (l.notes === r.notes) return l.notes;
  const lh = vhash(l.notes), rh = vhash(r.notes);
  if (base !== undefined && lh === base) return r.notes;
  if (base !== undefined && rh === base) return l.notes;
  if (!l.notes.trim()) return r.notes;
  if (!r.notes.trim()) return l.notes;
  if (l.notes.includes(r.notes)) return l.notes;
  if (r.notes.includes(l.notes)) return r.notes;
  // Edited on two devices: keep both rather than lose writing.
  const [nw, old] = l.updatedAt >= r.updatedAt ? [l, r] : [r, l];
  return `${nw.notes.trimEnd()}\n\n---\n\n*Also written on another device (merged ${new Date().toLocaleString()}):*\n\n${old.notes.trim()}\n`;
}

export function mergeDocs(L: SyncDoc | null, R: SyncDoc | null, B: DocBase | null): SyncDoc | null {
  if (!L) return R;
  if (!R) return L;
  const forms: FormValues = {};
  for (const k of new Set([...Object.keys(L.forms), ...Object.keys(R.forms)])) {
    const l = L.forms[k], r = R.forms[k], b = B?.forms[k];
    if (l !== undefined && r !== undefined) forms[k] = vhash(l) === b ? r : vhash(r) === b ? l : (L.updatedAt >= R.updatedAt ? l : r);
    else if (l !== undefined) { if (b === undefined || vhash(l) !== b) forms[k] = l; }
    else if (r !== undefined) { if (b === undefined || vhash(r) !== b) forms[k] = r; }
  }
  const refs = L.importedRefs || R.importedRefs ? [...new Set([...(L.importedRefs ?? []), ...(R.importedRefs ?? [])])] : null;
  return {
    syncId: L.syncId,
    fileHash: L.updatedAt >= R.updatedAt ? L.fileHash ?? R.fileHash : R.fileHash ?? L.fileHash,
    updatedAt: L.updatedAt >= R.updatedAt ? L.updatedAt : R.updatedAt,
    annotations: merge3(L.annotations, R.annotations, B?.anns ?? null, (a) => a.id, (a, b) => a.modified > b.modified),
    bookmarks: merge3(L.bookmarks, R.bookmarks, B?.bms ?? null, (b) => b.id, (a, b) => a.created > b.created),
    notes: mergeNotes(L, R, B?.notes),
    forms,
    importedRefs: refs,
  };
}

// ---------------- Backup file ----------------

export interface BackupFile {
  app: 'polar-puppy';
  kind: 'backup';
  version: 1;
  exportedAt: string;
  entries: SyncEntry[];
  docs: SyncDoc[];
  /** PDF files by content hash, base64 — only when "include PDFs" was chosen */
  pdfs?: Record<string, string>;
  settings?: Record<string, unknown>;
  signatures?: unknown;
  stamps?: unknown;
}

export function isBackup(o: unknown): o is BackupFile {
  const b = o as BackupFile;
  return !!b && b.app === 'polar-puppy' && b.kind === 'backup' && Array.isArray(b.entries) && Array.isArray(b.docs);
}

export async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}
export const base64ToBlob = (s: string, type = 'application/pdf') => new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))], { type });
