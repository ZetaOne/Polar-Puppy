// The library remembers every PDF you open: where it lives (a file handle), its content hash
// (so moved/renamed files are recognised), where you stopped reading, and its sidecar folder.

import { idb } from './idb';
import { Ann, Sidecar, safeName, sha256, uid, now } from './model';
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
}

export const listLibrary = async () =>
  (await idb.all<LibEntry>('library')).sort((a, b) => b.openedAt.localeCompare(a.openedAt));
export const getEntry = (id: string) => idb.get<LibEntry>('library', id);
export const putEntry = (e: LibEntry) => idb.set('library', e.id, e);
export const removeEntry = (id: string) => idb.del('library', id);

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

export interface DocData { annotations: Ann[]; notes: string; updatedAt: string }

async function readSidecar(b: Backend, e: LibEntry): Promise<(DocData & { notesFile?: File }) | null> {
  const json = await readText(b, `${e.folder}/annotations.json`).catch(() => null);
  if (!json) return null;
  try {
    const s = JSON.parse(json) as Sidecar & { notes?: string };
    const data: DocData & { notesFile?: File } = { annotations: s.annotations ?? [], notes: s.notes ?? '', updatedAt: s.updatedAt };
    // notes.md edited outside the app (newer than the JSON)? Prefer it.
    const md = await b.read(`${e.folder}/notes.md`);
    if (md instanceof File && md.lastModified > Date.parse(s.updatedAt) + 2000) data.notes = await md.text();
    return data;
  } catch {
    return null;
  }
}

/** Load annotations + notes, taking the newest copy between the work folder and browser storage. */
export async function loadDocData(e: LibEntry): Promise<DocData> {
  const [fb, bb] = [await getFolderBackend(), await getBrowserBackend()];
  const a = fb ? await readSidecar(fb, e) : null;
  const b = await readSidecar(bb, e);
  const best = [a, b].filter(Boolean).sort((x, y) => y!.updatedAt.localeCompare(x!.updatedAt))[0];
  return best ?? { annotations: [], notes: '', updatedAt: '' };
}

export function sidecarJson(e: LibEntry, d: DocData): string {
  const s: Sidecar & { notes: string } = {
    app: 'polar-puppy', schema: 1,
    file: { name: e.name, hash: e.hash, size: e.size, pageCount: e.pageCount },
    updatedAt: d.updatedAt,
    annotations: d.annotations,
    notes: d.notes,
  };
  return JSON.stringify(s, null, 2);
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
