// Minimal promise-based IndexedDB wrapper used to replace the old
// Postgres/Drizzle persistence layer so the app can run fully offline
// inside an Android WebView (no server, no database connection needed).

const DB_NAME = "regieren-local";
const DB_VERSION = 1;

export const STORES = {
  settings: "settings",
  sessions: "sessions",
  messages: "messages",
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is not available in this environment."));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORES.settings)) {
        db.createObjectStore(STORES.settings, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORES.sessions)) {
        db.createObjectStore(STORES.sessions, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORES.messages)) {
        const store = db.createObjectStore(STORES.messages, { keyPath: "id" });
        store.createIndex("sessionId", "sessionId", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local database."));
  });
  return dbPromise;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

export async function idbGet<T>(store: string, key: string): Promise<T | undefined> {
  const db = await openDb();
  const tx = db.transaction(store, "readonly");
  return promisify(tx.objectStore(store).get(key)) as Promise<T | undefined>;
}

export async function idbGetAll<T>(store: string): Promise<T[]> {
  const db = await openDb();
  const tx = db.transaction(store, "readonly");
  return promisify(tx.objectStore(store).getAll()) as Promise<T[]>;
}

export async function idbGetAllByIndex<T>(store: string, index: string, value: string): Promise<T[]> {
  const db = await openDb();
  const tx = db.transaction(store, "readonly");
  return promisify(tx.objectStore(store).index(index).getAll(value)) as Promise<T[]>;
}

export async function idbPut<T>(store: string, value: T): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(store, "readwrite");
  await promisify(tx.objectStore(store).put(value));
}

export async function idbDelete(store: string, key: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(store, "readwrite");
  await promisify(tx.objectStore(store).delete(key));
}

export async function idbClear(store: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(store, "readwrite");
  await promisify(tx.objectStore(store).clear());
}

export async function idbDeleteByIndex(store: string, index: string, value: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(store, "readwrite");
  const idx = tx.objectStore(store).index(index);
  const keys = await promisify(idx.getAllKeys(value));
  await Promise.all((keys as IDBValidKey[]).map((key) => promisify(tx.objectStore(store).delete(key))));
}
