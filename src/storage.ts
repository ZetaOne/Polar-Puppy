// Where working copies, annotations and notes are written.
//
//  1. "folder"  – a real folder on disk chosen by the user (File System Access API, Chromium browsers)
//  2. "browser" – the browser's private storage (OPFS, or IndexedDB where OPFS can't write)
//
// Both expose the same tiny path-based API. Every document gets its own sub-folder:
//   <workspace>/<name>-<id6>/original.pdf, annotations.json, notes.md, summary.md,
//                            <name> (annotated).pdf, versions/annotations-<stamp>.json

import { idb } from './idb';

export interface Backend {
  kind: 'folder' | 'browser';
  label: string;
  write(path: string, data: Blob | string): Promise<void>;
  read(path: string): Promise<Blob | null>;
  /** File names directly inside a directory path. */
  list(dir: string): Promise<string[]>;
}

class DirBackend implements Backend {
  constructor(public kind: 'folder' | 'browser', public label: string, private root: FileSystemDirectoryHandle) {}

  private async dir(parts: string[], create: boolean): Promise<FileSystemDirectoryHandle | null> {
    let d = this.root;
    for (const p of parts) {
      try { d = await d.getDirectoryHandle(p, { create }); } catch { return null; }
    }
    return d;
  }

  async write(path: string, data: Blob | string) {
    const parts = path.split('/');
    const name = parts.pop()!;
    const d = (await this.dir(parts, true))!;
    const fh = await d.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
  }

  async read(path: string) {
    const parts = path.split('/');
    const name = parts.pop()!;
    const d = await this.dir(parts, false);
    if (!d) return null;
    try { return await (await d.getFileHandle(name)).getFile(); } catch { return null; }
  }

  async list(dir: string) {
    const d = await this.dir(dir.split('/').filter(Boolean), false);
    if (!d) return [];
    const out: string[] = [];
    for await (const [name, handle] of (d as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) if (handle.kind === 'file') out.push(name);
    return out;
  }
}

class IdbBackend implements Backend {
  kind = 'browser' as const;
  label = 'Browser storage';
  async write(path: string, data: Blob | string) {
    await idb.set('blobs', path, typeof data === 'string' ? new Blob([data], { type: 'text/plain' }) : data);
  }
  async read(path: string) {
    return (await idb.get<Blob>('blobs', path)) ?? null;
  }
  async list(dir: string) {
    const pre = dir.replace(/\/?$/, '/');
    return (await idb.keys('blobs')).map(String).filter((k) => k.startsWith(pre) && !k.slice(pre.length).includes('/')).map((k) => k.slice(pre.length));
  }
}

export const supportsFolders = typeof window.showDirectoryPicker === 'function';
export const supportsFileHandles = typeof window.showOpenFilePicker === 'function';

let browserBackend: Backend | null = null;

/** Private browser storage: OPFS when it supports writable streams, else IndexedDB. */
export async function getBrowserBackend(): Promise<Backend> {
  if (browserBackend) return browserBackend;
  try {
    const canWrite = typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype;
    if (canWrite && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      const d = await root.getDirectoryHandle('polar-puppy', { create: true });
      browserBackend = new DirBackend('browser', 'Browser storage', d);
      navigator.storage.persist?.().catch(() => {});
      return browserBackend;
    }
  } catch { /* fall through */ }
  browserBackend = new IdbBackend();
  return browserBackend;
}

// ---- Working folder (user-chosen) ----

export type FolderState = 'none' | 'granted' | 'needs-permission';

export async function getFolderHandle(): Promise<FileSystemDirectoryHandle | undefined> {
  return idb.get<FileSystemDirectoryHandle>('kv', 'workFolder');
}

export async function folderState(): Promise<FolderState> {
  const h = await getFolderHandle();
  if (!h) return 'none';
  const p = (await h.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
  return p === 'granted' ? 'granted' : 'needs-permission';
}

/** Must be called from a user gesture. */
export async function chooseFolder(): Promise<FileSystemDirectoryHandle | null> {
  if (!window.showDirectoryPicker) return null;
  const h = await window.showDirectoryPicker({ id: 'polar-puppy-work', mode: 'readwrite' });
  await idb.set('kv', 'workFolder', h);
  return h;
}

/** Must be called from a user gesture. */
export async function reconnectFolder(): Promise<boolean> {
  const h = await getFolderHandle();
  if (!h) return false;
  const p = (await h.requestPermission?.({ mode: 'readwrite' })) ?? 'granted';
  return p === 'granted';
}

export async function forgetFolder() {
  await idb.del('kv', 'workFolder');
}

/** The folder backend if one is chosen and permitted. */
export async function getFolderBackend(): Promise<Backend | null> {
  const h = await getFolderHandle();
  if (!h) return null;
  if ((await folderState()) !== 'granted') return null;
  return new DirBackend('folder', h.name, h);
}

export async function readText(b: Backend, path: string): Promise<string | null> {
  const blob = await b.read(path);
  return blob ? blob.text() : null;
}
