// Where the main store (`yugen-storage`) is saved: IndexedDB, not localStorage.
//
// localStorage holds about 5 MB per origin on iOS, counted in UTF-16, and the
// word database alone outgrew it (4,000+ words with schedules): every write
// then failed with QuotaExceededError, the store stopped saving, and so did
// everything else sharing the quota, auth-js's refreshed session included.
// IndexedDB allows hundreds of MB.
//
// Migration: the first read finds nothing in IndexedDB and returns the old
// localStorage copy, so the store hydrates from it unchanged. The localStorage
// copy is removed only after a write to IndexedDB has succeeded, and writes
// wait until hydration is done (see markHydrated), so what replaces it always
// carries everything that was in it, words that exist only on this device
// included. With no IndexedDB (or one that refuses) it stays on localStorage.

import type { StateStorage } from 'zustand/middleware';
import { done, openDb, req } from './idb';

const DB = 'yugen-state';
const STORE = 'kv';
/** A read that never answers (seen on iOS after a suspend) falls back to localStorage rather than holding up launch. */
const READ_TIMEOUT_MS = 4000;

let dbPromise: Promise<IDBDatabase | null> | null = null;
const db = () => (dbPromise ??= openDb(DB, 1, (d) => { d.createObjectStore(STORE); }));

let hydrated = false;
/** Writes before hydration would save the defaults over the saved state; the store calls this once it has hydrated. */
export const markHydrated = () => { hydrated = true; };
/** False when the read didn't get an answer: what hydrated may not be the saved state, so this session saves nothing. */
let readAnswered = true;

function legacy(name: string): string | null {
  try { return localStorage.getItem(name); } catch { return null; }
}

async function idbGet(name: string): Promise<string | null | undefined> {
  const d = await db();
  if (!d) return undefined;
  const read = req(d.transaction(STORE, 'readonly').objectStore(STORE).get(name)) as Promise<string | undefined>;
  return Promise.race([
    read.then((v) => v ?? null, () => undefined),
    new Promise<undefined>((r) => setTimeout(() => r(undefined), READ_TIMEOUT_MS)),
  ]);
}

/** Writes in order, so a slow write can't land after a newer one. */
let queue: Promise<void> = Promise.resolve();

export function indexedDbStorage(onLegacyWriteError: (name: string, value: string, e: unknown) => void): StateStorage {
  return {
    getItem: async (name) => {
      const d = await Promise.race([db(), new Promise<'slow'>((r) => setTimeout(() => r('slow'), READ_TIMEOUT_MS))]);
      if (d === 'slow') { readAnswered = false; return legacy(name); }
      if (!d) return legacy(name); // no IndexedDB here: localStorage as before
      const saved = await idbGet(name).catch(() => undefined);
      if (saved !== undefined) return saved ?? legacy(name); // null: nothing in IndexedDB yet, migrate
      // IndexedDB is there but didn't answer. Hydrate from what localStorage has,
      // but don't save over IndexedDB's copy from a state that may not be it.
      readAnswered = false;
      return legacy(name);
    },
    setItem: (name, value) => {
      if (!hydrated || !readAnswered) return;
      queue = queue.then(async () => {
        const d = await db();
        if (d) {
          try {
            const tx = d.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(value, name);
            await done(tx);
            try { localStorage.removeItem(name); } catch { /* blocked: harmless */ }
            return;
          } catch { /* fall through to localStorage */ }
        }
        try { localStorage.setItem(name, value); } catch (e) { onLegacyWriteError(name, value, e); }
      });
      return queue;
    },
    removeItem: async (name) => {
      try { localStorage.removeItem(name); } catch { /* blocked */ }
      const d = await db();
      if (!d) return;
      const tx = d.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(name);
      await done(tx).catch(() => {});
    },
  };
}
