// The library remembers every PDF you open: where it lives (a file handle), its content hash
import type { NotebookSpec } from './paper';
// (so moved/renamed files are recognised), where you stopped reading, and its sidecar folder.

import { idb } from './idb';
import { Ann, Bookmark, FormValues, Sidecar, safeName, sha256, uid, now } from './model';
import { Backend, getBrowserBackend, getFolderBackend, readText } from './storage';

export interface ViewState { page: number; offset: number; zoom: number | 'width' | 'page' }

export interface LibEntry {
  id: string;
  name: string;
  hash: string;
  size: number;
  folder: string;               // sub-folder name inside the workspace
  handle?: FileSystemFileHandle;
  addedAt: string;
  openedAt: string;
  pageCount: number;
  view?: ViewState;
  thumb?: string;               // small data: URL
  annCount?: number;
  storedCopy?: boolean;         // original.pdf has been copied into the workspace
  readSeconds?: number;         // total active reading time
  sessions?: number;            // times opened
  pagesSeen?: number[];         // distinct pages viewed
  tags?: string[];              // collections
  meta?: { title?: string; author?: string; subject?: string; keywords?: string };
  textIndexed?: string;         // hash whose text is in the global search index
  syncId?: string;              // identity shared across devices (Drive sync / backups); defaults to id
  updatedAt?: string;           // last local change to the synced fields
  notebook?: NotebookSpec;      // a Polar Puppy notebook: its PDF is generated from this (see paper.ts)
}

/** Hooks the sync engine listens to (set by sync.ts). */
export const changeHooks = { lib: () => {}, doc: (_e: LibEntry) => {} };
export const syncIdOf = (e: LibEntry) => e.syncId ?? e.id;

export const listLibrary = async () =>
  (await idb.all<LibEntry>('library')).sort((a, b) => b.openedAt.localeCompare(a.openedAt));
export const getEntry = (id: string) => idb.get<LibEntry>('library', id);
/** Save an entry. `quiet` is for writes that come from sync/import and must not count as a local change. */
export const putEntry = async (e: LibEntry, quiet = false) => {
  if (!quiet) e.updatedAt = now();
  await idb.set('library', e.id, e);
  if (!quiet) changeHooks.lib();
};
export const removeEntry = async (id: string, quiet = false) => {
  await idb.del('library', id);
  if (!quiet) changeHooks.lib();
};

export type OpenNotice = 'new' | 'same' | 'moved' | 'changed';

/** Find (or create) the library entry for an opened file. */
export async function resolveEntry(file: File, handle?: FileSystemFileHandle, preferId?: string) {
  const bytes = await file.arrayBuffer();
  const hash = await sha256(bytes);
  const entries = await listLibrary();
  let entry: LibEntry | undefined;
  let notice: OpenNotice = 'same';

  if (preferId) {
    entry = entries.find((e) => e.id === preferId);
    if (entry) notice = entry.hash !== hash ? 'changed' : entry.name !== file.name ? 'moved' : 'same';
  }
  if (!entry && handle) {
    for (const e of entries) {
      if (e.handle && (await e.handle.isSameEntry(handle).catch(() => false))) { entry = e; break; }
    }
    if (entry && entry.hash !== hash) notice = 'changed';
  }
  if (!entry) {
    entry = entries.find((e) => e.hash === hash);
    if (entry && entry.name !== file.name) notice = 'moved';
  }
  if (!entry) {
    const id = uid();
    entry = {
      id, name: file.name, hash, size: file.size,
      folder: `${safeName(file.name)}-${id.slice(0, 6)}`,
      addedAt: now(), openedAt: now(), pageCount: 0,
    };
    notice = 'new';
  }
  entry.name = file.name;
  entry.hash = hash;
  entry.size = file.size;
  entry.openedAt = now();
  if (handle) entry.handle = handle;
  await putEntry(entry);
  return { entry, bytes, notice };
}

// ---- Sidecars ----

export interface DocData {
  annotations: Ann[]; notes: string; updatedAt: string;
  bookmarks: Bookmark[]; forms: FormValues; importedRefs: string[] | null;
  /** hash of the PDF the sidecar was written for (to detect a changed PDF) */
  fileHash?: string;
}

export const emptyDocData = (): DocData => ({ annotations: [], notes: '', updatedAt: '', bookmarks: [], forms: {}, importedRefs: null });

export function parseSidecar(json: string): DocData | null {
  try {
    const s = JSON.parse(json) as Sidecar;
    if (!s || !Array.isArray(s.annotations)) return null;
    return {
      annotations: s.annotations, notes: s.notes ?? '', updatedAt: s.updatedAt ?? '',
      bookmarks: s.bookmarks ?? [], forms: s.forms ?? {}, importedRefs: s.importedRefs ?? null, fileHash: s.file?.hash,
    };
  } catch { return null; }
}

async function readSidecar(b: Backend, e: LibEntry): Promise<(DocData & { notesFile?: File }) | null> {
  const json = await readText(b, `${e.folder}/annotations.json`).catch(() => null);
  if (!json) return null;
  const data = parseSidecar(json);
  if (!data) return null;
  // notes.md edited outside the app (newer than the JSON)? Prefer it.
  const md = await b.read(`${e.folder}/notes.md`);
  if (md instanceof File && md.lastModified > Date.parse(data.updatedAt) + 2000) data.notes = await md.text();
  return data;
}

/** Load annotations + notes, taking the newest copy between the work folder and browser storage. */
export async function loadDocData(e: LibEntry): Promise<DocData> {
  const [fb, bb] = [await getFolderBackend(), await getBrowserBackend()];
  const a = fb ? await readSidecar(fb, e) : null;
  const b = await readSidecar(bb, e);
  const best = [a, b].filter(Boolean).sort((x, y) => y!.updatedAt.localeCompare(x!.updatedAt))[0];
  return best ?? emptyDocData();
}

export function sidecarJson(e: LibEntry, d: DocData): string {
  const s: Sidecar = {
    app: 'polar-puppy', schema: 1,
    file: { name: e.name, hash: e.hash, size: e.size, pageCount: e.pageCount },
    updatedAt: d.updatedAt,
    annotations: d.annotations,
    notes: d.notes,
    bookmarks: d.bookmarks,
    forms: d.forms,
    importedRefs: d.importedRefs ?? undefined,
  };
  return JSON.stringify(s, null, 2);
}

/** Write merged annotations/notes (from sync or a backup) to every place the document's data is kept. */
export async function writeDocData(e: LibEntry, d: DocData) {
  const json = sidecarJson(e, d);
  const fb = await getFolderBackend();
  const bb = await getBrowserBackend();
  for (const b of fb ? [fb, bb] : [bb]) {
    await b.write(`${e.folder}/annotations.json`, json);
    if (b === fb) await b.write(`${e.folder}/notes.md`, d.notes);
  }
}

/** The backend that receives the working copy: work folder if connected, else browser storage. */
export async function primaryBackend(): Promise<Backend> {
  return (await getFolderBackend()) ?? (await getBrowserBackend());
}

/** Read the stored copy of the original (used when the original file moved or no handle exists). */
export async function readStoredOriginal(e: LibEntry): Promise<Blob | null> {
  const fb = await getFolderBackend();
  return (fb && (await fb.read(`${e.folder}/original.pdf`))) || (await (await getBrowserBackend()).read(`${e.folder}/original.pdf`));
}

/** Saved sidecar versions (newest first) from the primary backend. */
export async function listVersions(e: LibEntry): Promise<{ name: string; when: string }[]> {
  const b = await primaryBackend();
  const names = (await b.list(`${e.folder}/versions`)).filter((n) => /^annotations-.*\.json$/.test(n));
  return names.map((name) => {
    const m = name.match(/annotations-(\d{4})-?(\d{2})-?(\d{2})T?(\d{2})-?(\d{2})-?(\d{2})/);
    const when = m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : '';
    return { name, when };
  }).sort((a, b) => b.name.localeCompare(a.name));
}

export async function readVersion(e: LibEntry, name: string): Promise<DocData | null> {
  const b = await primaryBackend();
  const t = await readText(b, `${e.folder}/versions/${name}`);
  return t ? parseSidecar(t) : null;
}
