const DB_NAME = 'SonoraLocalDB';
const DB_VERSION = 2;
const STORE_TRACKS = 'tracks';
const STORE_BLOBS = 'blobs';
const STORE_META = 'meta';

let dbPromise = null;

function stripBlob(record) {
  if (!record || typeof record !== 'object') return record;
  const { blob: _blob, ...meta } = record;
  return meta;
}

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction;

      if (!db.objectStoreNames.contains(STORE_TRACKS)) {
        db.createObjectStore(STORE_TRACKS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }

      if (event.oldVersion > 0 && event.oldVersion < 2 && tx) {
        const tracksStore = tx.objectStore(STORE_TRACKS);
        const blobsStore = tx.objectStore(STORE_BLOBS);
        const cursorReq = tracksStore.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const record = cursor.value;
          if (record && record.blob !== undefined) {
            blobsStore.put({ id: record.id, blob: record.blob });
            cursor.update(stripBlob(record));
          }
          cursor.continue();
        };
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('No se pudo abrir la base de datos local'));
    };

    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('Base de datos bloqueada por otra pestaña'));
    };
  });
  return dbPromise;
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      return await navigator.storage.persist();
    }
  } catch {
    // Ignore on unsupported browsers
  }
  return false;
}

export async function getAllTracksMeta() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_TRACKS, 'readonly');
    const store = tx.objectStore(STORE_TRACKS);
    const req = store.getAll();
    req.onsuccess = () => {
      const tracks = (req.result || []).map(stripBlob);
      tracks.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
      resolve(tracks);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getTrackBlob(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_BLOBS, STORE_TRACKS], 'readonly');
    const blobsStore = tx.objectStore(STORE_BLOBS);
    const tracksStore = tx.objectStore(STORE_TRACKS);

    const blobReq = blobsStore.get(id);
    blobReq.onsuccess = () => {
      if (blobReq.result?.blob) {
        resolve(blobReq.result.blob);
        return;
      }
      // Fallback for legacy v1 records if still present in tracks store
      const legacyReq = tracksStore.get(id);
      legacyReq.onsuccess = () => resolve(legacyReq.result?.blob ?? null);
      legacyReq.onerror = () => reject(legacyReq.error);
    };
    blobReq.onerror = () => reject(blobReq.error);
  });
}

export async function saveTrack(record) {
  const db = await openDb();
  const { blob, ...meta } = record;
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_TRACKS, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_TRACKS).put(meta);
    if (blob) {
      tx.objectStore(STORE_BLOBS).put({ id: meta.id, blob });
    }
    tx.oncomplete = () => resolve(meta);
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateTrackDuration(id, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return;
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_TRACKS, 'readwrite');
    const store = tx.objectStore(STORE_TRACKS);
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const existing = getReq.result;
      if (!existing) return;
      if (existing.duration && Math.abs(existing.duration - duration) < 1) return;
      existing.duration = Math.round(duration);
      store.put(existing);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function deleteTrack(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_TRACKS, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_TRACKS).delete(id);
    tx.objectStore(STORE_BLOBS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getMeta(key, fallback) {
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_META, 'readonly');
    const req = tx.objectStore(STORE_META).get(key);
    req.onsuccess = () => {
      resolve(req.result !== undefined ? req.result.value : fallback);
    };
    req.onerror = () => resolve(fallback);
  });
}

export async function setMeta(key, value) {
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}
