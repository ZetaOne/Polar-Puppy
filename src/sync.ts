// Library sync through the user's own Google Drive (hidden app folder), and backup files.
//
// Remote layout (appDataFolder):  library.json        every paper you've read: name, hash, progress, tags…
//                                 doc-<syncId>.json   annotations, bookmarks, notes and form values of one paper
//                                 pdf-<sha256>.pdf    the PDF itself (only with "Also sync PDFs")
//
// A sync: list the folder (one request) → merge library.json → merge every document that changed on
// either side since the last sync → upload what the other side is missing. Merges are three-way against
// the state of the last sync (see syncdata.ts), so devices can work offline and catch up later.

import { idb } from './idb';
import { safeName, uid, now } from './model';
import {
  DocData, LibEntry, changeHooks, emptyDocData, getEntry, listLibrary, loadDocData, putEntry, removeEntry, syncIdOf, writeDocData,
} from './library';
import { getBrowserBackend } from './storage';
import {
  Base, BackupFile, DocBase, SyncDoc, SyncEntry, base64ToBlob, blobToBase64, docBase, docVersion, entryBase, fromSyncDoc,
  isBackup, mergeDocs, mergeEntries, toSyncDoc, toSyncEntry, vhash,
} from './syncdata';
import * as G from './gdrive';
import { dropIndex } from './globalsearch';

/** Google OAuth client ID: built in at deploy time (VITE_GOOGLE_CLIENT_ID), or pasted in Settings. */
export const BUILTIN_CLIENT_ID: string = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '';

export interface SyncHost {
  /** Live data of a document open in a tab (unsaved edits included), or null. */
  openDoc(entryId: string): DocData | null;
  /** Put merged data into an open tab. */
  applyOpen(entryId: string, d: DocData): void;
  /** Entries were added/changed/removed by sync or import. */
  libraryChanged(): void;
  /** The PDF's bytes if this device has them without asking the user (stored copy or permitted file handle). */
  localPdf(e: LibEntry): Promise<Blob | null>;
  /** Settings/signatures for backups. */
  exportExtras(): Promise<Pick<BackupFile, 'settings' | 'signatures' | 'stamps'>>;
  importExtras(b: BackupFile): Promise<void>;
}

export interface Account { name: string; email: string; photo?: string }
export interface SyncConfig { enabled: boolean; clientId?: string; account?: Account; syncPdfs: boolean; lastSync?: string; lastError?: string }
interface SyncMeta { libBase: Base | null; docBases: Record<string, DocBase>; seen: Record<string, string> }

export type SyncStatus = 'off' | 'idle' | 'syncing' | 'needs-auth' | 'offline' | 'error';

let host: SyncHost;
let cfg: SyncConfig = { enabled: false, syncPdfs: false };
let meta: SyncMeta = { libBase: null, docBases: {}, seen: {} };
const dirtyDocs = new Set<string>();
let libDirty = false;
let status: SyncStatus = 'off';
let message = '';
let progress = '';
const listeners = new Set<() => void>();
let remoteFiles = new Map<string, G.DriveFile>();
const noLocalPdf = new Set<string>(); // hashes this device can't upload (checked once per session)

const saveCfg = () => idb.set('kv', 'sync', cfg);
const saveMeta = () => idb.set('kv', 'syncmeta', meta);
const saveDirty = () => idb.set('kv', 'syncdirty', { docs: [...dirtyDocs], lib: libDirty });

export const config = () => cfg;
export const clientId = () => cfg.clientId || BUILTIN_CLIENT_ID;
export const getStatus = () => ({ status, message, progress, lastSync: cfg.lastSync, account: cfg.account, syncPdfs: cfg.syncPdfs, enabled: cfg.enabled });
export function onStatus(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); }
function setStatus(s: SyncStatus, msg = '') {
  status = s; message = msg;
  if (s !== 'syncing') progress = '';
  listeners.forEach((f) => f());
}
function setProgress(p: string) { progress = p; listeners.forEach((f) => f()); }

// ---------------- start-up & scheduling ----------------

let timer: number | undefined;
let running: Promise<void> | null = null;
let again = false;

export async function initSync(h: SyncHost) {
  host = h;
  cfg = { ...cfg, ...((await idb.get<SyncConfig>('kv', 'sync')) ?? {}) };
  meta = { ...meta, ...((await idb.get<SyncMeta>('kv', 'syncmeta')) ?? {}) };
  const d = await idb.get<{ docs: string[]; lib: boolean }>('kv', 'syncdirty');
  d?.docs.forEach((x) => dirtyDocs.add(x)); libDirty = !!d?.lib;

  changeHooks.lib = () => { libDirty = true; saveDirty(); schedule(15_000); };
  changeHooks.doc = (e) => { dirtyDocs.add(syncIdOf(e)); saveDirty(); schedule(6_000); };

  if (!cfg.enabled) { setStatus('off'); return; }
  G.preloadGis();
  if (!G.hasToken()) { setStatus('needs-auth', 'Sign in again to keep syncing.'); return; }
  setStatus('idle');
  schedule(1500);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && stale(30_000)) schedule(500); });
  addEventListener('online', () => schedule(500));
  setInterval(() => { if (!document.hidden && stale(170_000)) schedule(0); }, 60_000);
}

const stale = (ms: number) => !cfg.lastSync || Date.now() - Date.parse(cfg.lastSync) > ms;

/** Sync after `ms` (coalescing repeated requests). */
export function schedule(ms = 0) {
  if (!cfg.enabled) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => { syncNow().catch(() => {}); }, ms);
}

export async function syncNow(full = false): Promise<void> {
  if (!cfg.enabled) return;
  if (running) { again = true; return running; }
  if (!G.hasToken()) { setStatus('needs-auth', 'Sign in again to keep syncing.'); return; }
  if (!navigator.onLine) { setStatus('offline', 'Offline — changes will sync when you are back online.'); return; }
  running = (async () => {
    setStatus('syncing');
    try {
      await runSync(full);
      cfg.lastSync = now(); cfg.lastError = undefined; saveCfg();
      setStatus('idle');
    } catch (e) {
      if (e instanceof G.AuthError) setStatus('needs-auth', 'Sign in again to keep syncing.');
      else if (!navigator.onLine || e instanceof TypeError) setStatus('offline', 'Could not reach Google Drive — will retry.');
      else { cfg.lastError = (e as Error).message; saveCfg(); setStatus('error', (e as Error).message); }
      console.warn('sync', e);
    }
  })();
  try { await running; } finally {
    running = null;
    if (again) { again = false; schedule(2000); }
  }
}

// ---------------- connect / disconnect ----------------

/** Sign in and turn sync on. Call from a click. */
export async function connect(selectAccount = false) {
  const id = clientId();
  if (!id) throw new Error('No Google client ID is configured yet (Settings → Sync).');
  await G.signIn(id, selectAccount ? 'select_account' : '', cfg.account?.email);
  const who = await G.whoAmI();
  const switched = cfg.account && cfg.account.email !== who.email;
  cfg.enabled = true;
  cfg.account = { name: who.name, email: who.email, photo: who.photo };
  if (switched) meta = { libBase: null, docBases: {}, seen: {} }; // another Drive: combine, never delete
  await saveCfg(); await saveMeta();
  setStatus('idle');
  await syncNow(true);
}

/** Get a fresh token after it expired (tokens last an hour). Call from a click. */
export async function reconnect() {
  await G.signIn(clientId(), '', cfg.account?.email);
  setStatus('idle');
  await syncNow();
}

/** Stop syncing on this device. Local data stays; Drive data stays. */
export async function disconnect() {
  await G.signOut();
  cfg = { enabled: false, syncPdfs: cfg.syncPdfs, clientId: cfg.clientId };
  meta = { libBase: null, docBases: {}, seen: {} };
  dirtyDocs.clear(); libDirty = false;
  await Promise.all([saveCfg(), saveMeta(), saveDirty()]);
  setStatus('off');
}

/** Remove everything Polar Puppy stored in this Google account's Drive. */
export async function deleteCloudData() {
  for (const f of await G.listFiles()) await G.remove(f.id);
  meta = { libBase: null, docBases: {}, seen: {} };
  await saveMeta();
}

export async function setSyncPdfs(on: boolean) { cfg.syncPdfs = on; await saveCfg(); if (on) schedule(0); }
export async function setClientId(id: string) { cfg.clientId = id.trim() || undefined; await saveCfg(); }

export async function driveUsage() {
  const w = await G.whoAmI();
  const files = await G.listFiles();
  return { used: files.reduce((n, f) => n + Number(f.size ?? 0), 0), files: files.length, quotaUsed: w.usage, quotaLimit: w.limit };
}

// ---------------- the sync itself ----------------

const LIB = 'library.json';
const docName = (syncId: string) => `doc-${syncId}.json`;
const pdfName = (hash: string) => `pdf-${hash}.pdf`;
const jsonBlob = (o: unknown) => new Blob([JSON.stringify(o)], { type: 'application/json' });

/** Local document data, or null when this device has none yet. */
async function localDoc(e: LibEntry): Promise<SyncDoc | null> {
  const live = host.openDoc(e.id);
  const d = live ?? (await loadDocData(e));
  if (!live && !d.updatedAt && !d.annotations.length && !d.notes && !d.bookmarks.length) return null;
  return toSyncDoc(syncIdOf(e), d);
}

async function writeLocalDoc(e: LibEntry, d: SyncDoc) {
  const data = fromSyncDoc({ ...d, updatedAt: now() });
  if (host.openDoc(e.id)) host.applyOpen(e.id, data);
  else await writeDocData(e, data);
}

/** Copy the synced fields of `s` onto a local entry, keeping device-only fields (file handle, folder, …). */
function applyEntry(e: LibEntry, s: SyncEntry) {
  Object.assign(e, {
    syncId: s.syncId, name: s.name, hash: s.hash, size: s.size, pageCount: s.pageCount,
    addedAt: s.addedAt, openedAt: s.openedAt, updatedAt: s.updatedAt,
    view: s.view, readSeconds: s.readSeconds, sessions: s.sessions, pagesSeen: s.pagesSeen,
    tags: s.tags, meta: s.meta, annCount: s.annCount, notebook: s.notebook,
  });
  if (!e.thumb && s.thumb) e.thumb = s.thumb;
}

function newLocalEntry(s: SyncEntry, taken: Set<string>): LibEntry {
  const id = taken.has(s.syncId) ? uid() : s.syncId;
  const e: LibEntry = { id, name: s.name, hash: s.hash, size: s.size, folder: `${safeName(s.name)}-${id.slice(0, 6)}`, addedAt: s.addedAt, openedAt: s.openedAt, pageCount: s.pageCount };
  applyEntry(e, s);
  e.thumb = s.thumb;
  return e;
}

/**
 * Merge remote library entries + documents into this device. Shared by Drive sync and backup import.
 * `libBase` null = no common history (import / first sync): entries and annotations are combined, nothing deleted.
 */
async function mergeIntoLocal(remote: SyncEntry[], libBase: Base | null) {
  let local = await listLibrary();
  // Same PDF opened independently on two devices: adopt the remote identity so they become one entry.
  const remoteIds = new Set(remote.map((r) => r.syncId));
  const localIds = new Set(local.map(syncIdOf));
  for (const r of remote) {
    if (localIds.has(r.syncId)) continue;
    const twin = local.find((e) => e.hash === r.hash && !remoteIds.has(syncIdOf(e)) && !(libBase && syncIdOf(e) in libBase));
    if (twin) { twin.syncId = r.syncId; localIds.add(r.syncId); await putEntry(twin, true); }
  }
  local = await listLibrary();
  const openIds = new Set(local.filter((e) => host.openDoc(e.id)).map(syncIdOf));
  let merged = mergeEntries(local.map(toSyncEntry), remote, libBase);
  // never remove a paper that is open in a tab right now
  for (const e of local) if (openIds.has(syncIdOf(e)) && !merged.some((m) => m.syncId === syncIdOf(e))) merged = [...merged, toSyncEntry(e)];

  const bySync = new Map(local.map((e) => [syncIdOf(e), e]));
  const taken = new Set(local.map((e) => e.id));
  let changed = false;
  for (const m of merged) {
    const e = bySync.get(m.syncId);
    if (!e) { const n = newLocalEntry(m, taken); taken.add(n.id); await putEntry(n, true); changed = true; continue; }
    const before = vhash(toSyncEntry(e));
    applyEntry(e, m);
    if (vhash(toSyncEntry(e)) !== before) { await putEntry(e, true); changed = true; }
  }
  const keep = new Set(merged.map((m) => m.syncId));
  const removed: string[] = [];
  for (const e of local) if (!keep.has(syncIdOf(e))) { await removeEntry(e.id, true); await dropIndex(e.id).catch(() => {}); removed.push(syncIdOf(e)); changed = true; }
  if (changed) host.libraryChanged();
  return { merged, removed };
}

async function runSync(full: boolean) {
  setProgress('Checking Google Drive…');
  remoteFiles = new Map();
  const dupes: G.DriveFile[] = [];
  for (const f of (await G.listFiles()).sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime))) {
    if (remoteFiles.has(f.name)) dupes.push(f); else remoteFiles.set(f.name, f);
  }

  // ---- library ----
  const libFile = remoteFiles.get(LIB);
  const libRemoteChanged = !!libFile && meta.seen[LIB] !== libFile.modifiedTime;
  let remoteEntries: SyncEntry[] = [];
  if (libFile && (libRemoteChanged || libDirty || full || !meta.libBase)) {
    remoteEntries = (await G.downloadJson<{ entries: SyncEntry[] }>(libFile.id)).entries ?? [];
    for (const d of dupes.filter((x) => x.name === LIB)) { // two devices created it at once: fold the copies in
      remoteEntries = mergeEntries(remoteEntries, (await G.downloadJson<{ entries: SyncEntry[] }>(d.id)).entries ?? [], null);
      await G.remove(d.id);
    }
  }
  const needLib = !libFile || libRemoteChanged || libDirty || full || !meta.libBase;
  const oldBase = meta.libBase;
  let merged: SyncEntry[];
  if (needLib) {
    libDirty = false;
    const r = await mergeIntoLocal(remoteEntries, meta.libBase);
    merged = r.merged;
    const remoteVer = libFile ? vhash(remoteEntries.map((e) => [e.syncId, e])) : '';
    const mergedVer = vhash(merged.map((e) => [e.syncId, e]));
    if (!libFile || mergedVer !== remoteVer) {
      setProgress('Saving library…');
      const up = await G.upload(LIB, jsonBlob({ app: 'polar-puppy', kind: 'library', version: 1, updatedAt: now(), entries: merged }), libFile?.id);
      remoteFiles.set(LIB, up);
      meta.seen[LIB] = up.modifiedTime;
    } else meta.seen[LIB] = libFile.modifiedTime;
    meta.libBase = entryBase(merged);
    await saveMeta();
    await saveDirty();
  } else {
    merged = (await listLibrary()).map(toSyncEntry);
  }

  // ---- documents ----
  const entries = await listLibrary();
  const bySync = new Map(entries.map((e) => [syncIdOf(e), e]));
  const todo = merged.filter((m) => {
    const f = remoteFiles.get(docName(m.syncId));
    return full || dirtyDocs.has(m.syncId) || !meta.docBases[m.syncId] || (f && meta.seen[f.name] !== f.modifiedTime) || (!f && meta.docBases[m.syncId]);
  });
  let n = 0;
  for (const m of todo) {
    setProgress(`Syncing notes ${++n} / ${todo.length}…`);
    const e = bySync.get(m.syncId);
    if (!e) continue;
    dirtyDocs.delete(m.syncId);
    const f = remoteFiles.get(docName(m.syncId));
    const L = await localDoc(e);
    const R = f ? await G.downloadJson<SyncDoc>(f.id) : null;
    const M = mergeDocs(L, R, meta.docBases[m.syncId] ?? null);
    if (!M) { meta.docBases[m.syncId] = docBase(toSyncDoc(m.syncId, emptyDocData())); continue; } // nothing on either side yet
    if (docVersion(M) !== docVersion(L)) await writeLocalDoc(e, M);
    if (!f || docVersion(M) !== docVersion(R)) {
      const up = await G.upload(docName(m.syncId), jsonBlob(M), f?.id);
      remoteFiles.set(up.name, up);
      meta.seen[up.name] = up.modifiedTime;
    } else meta.seen[f.name] = f.modifiedTime;
    meta.docBases[m.syncId] = docBase(M);
    await saveMeta(); await saveDirty();
  }

  // ---- papers removed from the library on some device ----
  if (oldBase && needLib) {
    const keep = new Set(merged.map((m) => m.syncId));
    for (const id of Object.keys(oldBase)) {
      if (keep.has(id)) continue;
      const f = remoteFiles.get(docName(id));
      if (f) await G.remove(f.id).catch(() => {});
      delete meta.docBases[id]; delete meta.seen[docName(id)];
    }
    await saveMeta();
  }

  // ---- PDFs (optional) ----
  if (cfg.syncPdfs) {
    const all = await listLibrary();
    let k = 0;
    for (const e of all) {
      const name = pdfName(e.hash);
      if (e.notebook || remoteFiles.has(name) || noLocalPdf.has(e.hash)) continue; // notebooks are rebuilt from their description
      const blob = await host.localPdf(e).catch(() => null);
      if (!blob || blob.size > 200 * 1024 * 1024) { noLocalPdf.add(e.hash); continue; }
      setProgress(`Uploading PDF ${++k}: ${e.name}`);
      const up = await G.upload(name, new Blob([blob], { type: 'application/pdf' }));
      remoteFiles.set(name, up);
    }
  }
}

/** True if the PDF for this entry is in Drive (as of the last sync). */
export const cloudHasPdf = (e: LibEntry) => cfg.enabled && remoteFiles.has(pdfName(e.hash));

/** Download a synced PDF into browser storage so it can be opened on this device. */
export async function fetchPdf(e: LibEntry): Promise<Blob | null> {
  if (!cfg.enabled || !G.hasToken()) return null;
  let f = remoteFiles.get(pdfName(e.hash));
  if (!f) { try { for (const x of await G.listFiles()) remoteFiles.set(x.name, x); } catch { return null; } f = remoteFiles.get(pdfName(e.hash)); }
  if (!f) return null;
  const blob = new Blob([await G.download(f.id)], { type: 'application/pdf' });
  await (await getBrowserBackend()).write(`${e.folder}/original.pdf`, blob);
  const fresh = (await getEntry(e.id)) ?? e;
  fresh.storedCopy = true; e.storedCopy = true;
  await putEntry(fresh, true);
  return blob;
}

// ---------------- backup files ----------------

export async function exportBackup(includePdfs: boolean, onProgress?: (s: string) => void): Promise<Blob> {
  const entries = await listLibrary();
  const docs: SyncDoc[] = [];
  const pdfs: Record<string, string> = {};
  let i = 0;
  for (const e of entries) {
    onProgress?.(`Collecting ${++i} / ${entries.length}…`);
    const d = await localDoc(e);
    if (d) docs.push(d);
    if (includePdfs && !pdfs[e.hash]) {
      const b = await host.localPdf(e).catch(() => null);
      if (b) pdfs[e.hash] = await blobToBase64(b);
    }
  }
  const file: BackupFile = {
    app: 'polar-puppy', kind: 'backup', version: 1, exportedAt: now(),
    entries: entries.map(toSyncEntry), docs, ...(includePdfs ? { pdfs } : {}), ...(await host.exportExtras()),
  };
  return new Blob([JSON.stringify(file)], { type: 'application/json' });
}

/** Restore a backup by merging it into this device (nothing here is deleted or overwritten blindly). */
export async function importBackup(file: File, onProgress?: (s: string) => void): Promise<{ papers: number; docs: number; pdfs: number }> {
  let data: unknown;
  try { data = JSON.parse(await file.text()); } catch { throw new Error('That file is not a Polar Puppy backup.'); }
  if (!isBackup(data)) throw new Error('That file is not a Polar Puppy backup.');
  onProgress?.('Merging library…');
  const { merged } = await mergeIntoLocal(data.entries, null);
  const entries = await listLibrary();
  const bySync = new Map(entries.map((e) => [syncIdOf(e), e]));
  let docs = 0, pdfs = 0;
  for (const r of data.docs) {
    const e = bySync.get(r.syncId);
    if (!e) continue;
    const L = await localDoc(e);
    const M = mergeDocs(L, { ...emptyDocDataSync(r.syncId), ...r }, null);
    if (M && docVersion(M) !== docVersion(L)) { await writeLocalDoc(e, M); docs++; }
  }
  if (data.pdfs) {
    const bb = await getBrowserBackend();
    for (const e of entries) {
      const b64 = data.pdfs[e.hash];
      if (!b64 || e.storedCopy) continue;
      onProgress?.(`Restoring ${e.name}…`);
      await bb.write(`${e.folder}/original.pdf`, base64ToBlob(b64));
      e.storedCopy = true; await putEntry(e, true); pdfs++;
    }
  }
  await host.importExtras(data);
  // everything imported counts as a local change for Drive
  libDirty = true; for (const m of merged) dirtyDocs.add(m.syncId); await saveDirty(); schedule(1000);
  host.libraryChanged();
  return { papers: data.entries.length, docs, pdfs };
}

const emptyDocDataSync = (syncId: string): SyncDoc => toSyncDoc(syncId, emptyDocData());
