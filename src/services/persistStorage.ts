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
/**
 * …unless localStorage has nothing to fall back to (every install since the
 * move), when the slow read is the only copy: keep waiting up to this long.
 * Hydrating from nothing showed onboarding to a signed-in learner.
 */
const ONLY_COPY_TIMEOUT_MS = 30_000;
/** A save that takes longer than this is given up (see setItem). */
const WRITE_TIMEOUT_MS = 15_000;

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

const within = <T,>(p: Promise<T>, ms: number): Promise<T | 'slow'> =>
  Promise.race([p, new Promise<'slow'>((r) => setTimeout(() => r('slow'), ms))]);

async function idbGet(d: IDBDatabase, name: string): Promise<string | null | undefined> {
  const read = req(d.transaction(STORE, 'readonly').objectStore(STORE).get(name)) as Promise<string | undefined>;
  return read.then((v) => v ?? null, () => undefined);
}

/** The saved state, or undefined when IndexedDB didn't answer in time. */
async function readSaved(name: string, ms: number): Promise<string | null | undefined> {
  const work = db().then((d) => (d ? idbGet(d, name) : legacy(name)));
  const got = await within(work.catch(() => undefined), ms);
  return got === 'slow' ? undefined : got;
}

/** Writes in order, so a slow write can't land after a newer one. */
let queue: Promise<void> = Promise.resolve();
/** Resolves once the saves queued so far are done (or given up). */
export const savesDone = (): Promise<void> => queue;
/** The newest state per key not yet handed to a save. */
const unsaved = new Map<string, string>();

export function indexedDbStorage(onLegacyWriteError: (name: string, value: string, e: unknown) => void): StateStorage {
  return {
    getItem: async (name) => {
      // No IndexedDB here: localStorage as before. null from IndexedDB: nothing
      // there yet, migrate from localStorage.
      let saved = await readSaved(name, READ_TIMEOUT_MS);
      if (saved === undefined && legacy(name) == null) saved = await readSaved(name, ONLY_COPY_TIMEOUT_MS);
      if (saved !== undefined) return saved ?? legacy(name);
      // IndexedDB is there but didn't answer. Hydrate from what localStorage has,
      // but don't save over IndexedDB's copy from a state that may not be it.
      readAnswered = false;
      return legacy(name);
    },
    setItem: (name, value) => {
      if (!hydrated || !readAnswered) return;
      // Only the newest state needs saving: a save still waiting picks it up, so
      // a slow IndexedDB doesn't pile up a copy of the whole state per change.
      const waiting = unsaved.has(name);
      unsaved.set(name, value);
      if (waiting) return queue;
      queue = queue.then(async () => {
        const next = unsaved.get(name);
        unsaved.delete(name);
        if (next === undefined) return;
        value = next;
        const d = await within(db(), WRITE_TIMEOUT_MS);
        if (d === 'slow') { dbPromise = null; return; }
        if (d) {
          try {
            const tx = d.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(value, name);
            // A write that never answers (iOS can leave the connection dead after
            // a suspend) held this queue, and every later save, for the session.
            // Drop the connection; the next state change saves the whole state again.
            if (await within(done(tx), WRITE_TIMEOUT_MS) === 'slow') { dbPromise = null; return; }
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
