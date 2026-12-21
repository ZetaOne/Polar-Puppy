// Minimal promise wrapper around IndexedDB.
// Stores: kv (settings, folder handle), library (document entries), blobs (fallback file storage).

const DB_NAME = 'polar-puppy';
const STORES = ['kv', 'library', 'blobs'] as const;
type Store = (typeof STORES)[number];

let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function run<T>(store: Store, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req.result as T);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export const idb = {
  get: <T>(store: Store, key: string) => run<T | undefined>(store, 'readonly', (s) => s.get(key)),
  set: (store: Store, key: string, val: unknown) => run<void>(store, 'readwrite', (s) => s.put(val, key)),
  del: (store: Store, key: string) => run<void>(store, 'readwrite', (s) => s.delete(key)),
  all: <T>(store: Store) => run<T[]>(store, 'readonly', (s) => s.getAll()),
  keys: (store: Store) => run<string[]>(store, 'readonly', (s) => s.getAllKeys()),
};
