// Writes that survive no connection (docs/offline-mode-plan.md, phase 3).
//
// Progress writes used to be fire-and-forget: offline, or on a weak signal, a
// grade, a review log row, a reading position or a play just failed and was lost
// (word schedules survived on the device, but the server, overnight daily-prep,
// ハルカ and other devices never saw them). send() tries a write now; if the
// device is offline or the failure is the network's (no response, 401 while a
// token can't refresh, 408, 429, 5xx), the write is queued in IndexedDB and
// replayed in order once the connection is back. A failure the server meant (a
// bad row, a policy) is returned to the caller as before and never queued.
//
// Order is kept per lane: writes to the same table (or the same rpc) replay in
// the order they were made, and while one is queued, new ones queue behind it,
// so an old grade can't land after a newer one. Lanes don't wait on each other:
// one stuck kanji write held every word grade behind it for a whole morning
// (2026-12-05). Inserts carry a client-made id and replay as insert-or-ignore,
// so a replay never doubles a log row; they have no lane. An op with a `key`
// replaces a queued op with the same key (a reading position: only the latest
// matters). A big upsert is sent in chunks, so no single request is too heavy
// for a slow server to finish.
//
// Flushed on launch before the progress sync pulls (App.tsx), on 'online', when
// the app comes back to the foreground, when a wait ends, and every minute while
// ops are waiting. A write the server keeps failing (5xx, 429) waits longer
// between tries and is dropped only after a day of failures. A network failure
// or timeout also waits (15s, doubling to 5 minutes) but never counts towards
// dropping. A 401 first tries to refresh the login.
//
// Each op carries the account that made it. Signing out keeps the queue (an
// involuntary sign-out used to wipe unsent grades); an op is replayed only
// under its own account, and dropped if another account signs in here.

import { storedSession, supabase } from './supabase';
import { isOffline } from './connectivity';
import { done, openDb, req } from './idb';

type Row = Record<string, unknown>;

export type Op = (
  | { t: 'insert'; table: string; row: Row }
  | { t: 'upsert'; table: string; rows: Row | Row[]; onConflict?: string }
  | { t: 'update'; table: string; patch: Row; match: Record<string, string | number> }
  | { t: 'rpc'; fn: string; args: Row }
  | { t: 'call'; name: string; args: unknown[] }
) & { key?: string; uid?: string; tries?: number; netTries?: number; netFailedAt?: number; failedAt?: number; retryAt?: number };

/**
 * How long server-side failures (5xx, 429) may go on before an op is dropped, so
 * one bad op can't hold its lane for good. Network and auth (401) failures don't
 * count. Between tries the op waits 1, 2, 4, 8, then 10 minutes.
 */
const GIVE_UP_MS = 24 * 60 * 60_000;
const retryDelay = (tries: number) => Math.min(10 * 60_000, 60_000 * 2 ** (tries - 1));
/** An op whose request never gets an answer while the device is online is dropped after this long. */
const NET_GIVE_UP_MS = 3 * 24 * 60 * 60_000;
/** After a network failure or timeout: 15s, 30s, … up to 5 minutes. */
const netDelay = (tries: number) => Math.min(5 * 60_000, 15_000 * 2 ** (tries - 1));
/** Rows per upsert request. */
const CHUNK = 200;

/** A result shaped like supabase-js's: the HTTP status says whether to retry. */
export interface SendResult { error: { message: string } | null; status: number; data?: unknown }

/** Replays for writes that need logic, not one query (registered by their module). */
const handlers = new Map<string, (...args: never[]) => Promise<SendResult>>();
export function registerReplay<A extends unknown[]>(name: string, fn: (...args: A) => Promise<SendResult>): void {
  handlers.set(name, fn as unknown as (...args: never[]) => Promise<SendResult>);
}

/** Told about every op the outbox gives up on (the failure log, phase 4). */
let dropListener: ((op: Op, reason: string) => void) | null = null;
export function onDrop(fn: (op: Op, reason: string) => void): void { dropListener = fn; }

/** The network or a passing state failed, not the request: try again later. */
export const isRetryable = (status: number) => status === 0 || status === 401 || status === 408 || status === 429 || status >= 500;

/** Ops in the same lane replay in order; null: independent of everything else. */
function laneOf(op: Op): string | null {
  switch (op.t) {
    case 'insert': return null;
    case 'upsert':
    case 'update': return `t:${op.table}`;
    case 'rpc': return `rpc:${op.fn}`;
    case 'call': return `call:${op.name}`;
  }
}

const currentUid = () => storedSession()?.user.id ?? null;

/**
 * How long one IndexedDB step may take. iOS can leave a connection that was open
 * when it suspended the app dead: its requests never succeed or fail. Unbounded,
 * one such read held the flush, and with it every sync, until the app was killed.
 * A step that times out drops the connection, so the next one opens a new one.
 */
const IDB_MS = 10_000;

let dbPromise: Promise<IDBDatabase | null> | null = null;
const db = () => (dbPromise ??= openDb('yugen-outbox', 1, (d) => d.createObjectStore('ops', { autoIncrement: true }))
  .then((d) => {
    if (d) d.onclose = () => { dbPromise = null; };
    return d;
  }));

function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('IndexedDB did not answer')), IDB_MS); }),
  ]).catch((e) => { dbPromise = null; throw e; });
}

// Kept for this session only: when IndexedDB is unavailable, or didn't take a
// write in time. String ids, so they never collide with IndexedDB's numbers.
let memSeq = 0;
const memory: { id: string; op: Op }[] = [];
/** Ops waiting, per lane (IndexedDB or memory), so new writes keep their place behind them. */
let lanes = new Map<string | null, number>();
let queued = 0;
/**
 * Writes in a lane that are being sent or queued right now. Counted before the
 * first await, so a second write in the lane can't overtake the first while it's
 * in flight (or still being queued after a failure).
 */
const busy = new Map<string, number>();
const hold = (lane: string | null) => { if (lane !== null) busy.set(lane, (busy.get(lane) ?? 0) + 1); };
const release = (lane: string | null) => {
  if (lane === null) return;
  const n = (busy.get(lane) ?? 1) - 1;
  if (n > 0) busy.set(lane, n); else busy.delete(lane);
};
const laneTaken = (lane: string | null) => lane !== null && ((lanes.get(lane) ?? 0) > 0 || (busy.get(lane) ?? 0) > 0);

/** Lanes with saved (IndexedDB) ops at the last read that could see them. */
let savedLanes = new Set<string>();

/**
 * Everything waiting, in replay order, and whether the saved ops are among it.
 * Memory holds writes queued after IndexedDB stopped answering, and new writes
 * keep going there until it's empty (enqueue), so a memory op is always newer
 * than every saved one. While IndexedDB doesn't answer, memory alone (complete:
 * false); the flush then holds back memory ops in a lane that had saved ops,
 * which must go first.
 */
async function read(): Promise<{ ops: { id: IDBValidKey; op: Op }[]; complete: boolean }> {
  let saved: { id: IDBValidKey; op: Op }[];
  try {
    const d = await bounded(db());
    if (!d) return { ops: memory.slice(), complete: true };
    const store = d.transaction('ops').objectStore('ops');
    const [keys, ops] = await bounded(Promise.all([req(store.getAllKeys()), req(store.getAll())]));
    saved = (ops as Op[]).map((op, i) => ({ id: keys[i], op }));
    savedLanes = new Set(saved.map(({ op }) => laneOf(op)).filter((l): l is string => l !== null));
  } catch (e) {
    if (memory.length === 0) throw e;
    return { ops: memory.slice(), complete: false };
  }
  return { ops: [...saved, ...memory], complete: true };
}

async function recount(): Promise<void> {
  try {
    const { ops, complete } = await read();
    const next = new Map<string | null, number>();
    for (const { op } of ops) next.set(laneOf(op), (next.get(laneOf(op)) ?? 0) + 1);
    if (complete) {
      lanes = next;
      queued = ops.length;
    } else {
      // Only memory could be read: the saved ops it can't see still hold their lanes.
      for (const [lane, n] of lanes) next.set(lane, Math.max(n, next.get(lane) ?? 0));
      lanes = next;
      queued = Math.max(queued, ops.length);
    }
  } catch {
    /* unreadable: keep the last counts */
  }
}

async function enqueue(op: Op): Promise<void> {
  op = { ...op, uid: op.uid ?? currentUid() ?? undefined };
  const inMemory = () => {
    if (op.key) memory.splice(0, memory.length, ...memory.filter((m) => m.op.key !== op.key));
    memory.push({ id: `m${++memSeq}`, op });
  };
  // Once a write is in memory, later ones follow it there until it has gone out:
  // one landing in IndexedDB would replay before it, older over newer.
  if (memory.length > 0) inMemory();
  else {
    try {
      const d = await bounded(db());
      if (!d) inMemory();
      else {
        const tx = d.transaction('ops', 'readwrite');
        const store = tx.objectStore('ops');
        if (op.key) {
          const [keys, ops] = await bounded(Promise.all([req(store.getAllKeys()), req(store.getAll())]));
          (ops as Op[]).forEach((o, i) => { if (o.key === op.key) store.delete(keys[i]); });
        }
        store.add(op);
        await bounded(done(tx));
      }
    } catch (e) {
      // IndexedDB failed or never answered: keep the write for this session rather
      // than lose it. Rarely, the timed-out save lands after all and the write goes
      // out twice: harmless for upserts and the newest-wins tables, a double count
      // for an additive RPC (bump_daily_activity). Better than a lost grade.
      console.warn('[outbox] queued in memory:', e);
      inMemory();
    }
  }
  await recount();
}

async function run(op: Op): Promise<SendResult> {
  try {
    switch (op.t) {
      case 'insert':
        return await supabase.from(op.table).upsert(op.row, { onConflict: 'id', ignoreDuplicates: true });
      case 'upsert':
        return await supabase.from(op.table).upsert(op.rows, op.onConflict ? { onConflict: op.onConflict } : undefined);
      case 'update': {
        let q = supabase.from(op.table).update(op.patch);
        for (const [col, v] of Object.entries(op.match)) q = q.eq(col, v);
        return await q;
      }
      case 'rpc':
        return await supabase.rpc(op.fn, op.args);
      case 'call': {
        const fn = handlers.get(op.name);
        if (!fn) return { error: { message: `no replay for ${op.name}` }, status: 400 };
        return await fn(...(op.args as never[]));
      }
    }
  } catch (e) {
    // A throw (rather than an error result) is the network: no response to judge.
    return { error: { message: e instanceof Error ? e.message : String(e) }, status: 0 };
  }
}

/** A big upsert as several, each small enough to finish on a slow server. */
function chunked(op: Op): Op[] {
  if (op.t !== 'upsert' || !Array.isArray(op.rows) || op.rows.length <= CHUNK) return [op];
  const out: Op[] = [];
  for (let i = 0; i < op.rows.length; i += CHUNK) out.push({ ...op, rows: op.rows.slice(i, i + CHUNK) });
  return out;
}

/**
 * Write now, or queue the write if it can't reach the server. Resolves with an
 * error only when the server refused it (the caller logs it as before), and
 * with `data` when it ran now. An 'insert' row gets its `id` here when it has none.
 */
export async function send(op: Op): Promise<{ error: { message: string } | null; data?: unknown }> {
  if (op.t === 'insert' && op.row.id == null) op = { ...op, row: { ...op.row, id: crypto.randomUUID() } };
  const parts = chunked(op);
  const lane = laneOf(op);
  // Whether a write in this lane is already waiting or under way: then this one
  // queues behind it. Decided before the first await.
  const behind = isOffline() || laneTaken(lane);
  hold(lane);
  let refused: { message: string } | null = null;
  let data: unknown;
  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (behind || isOffline()) {
        // Everything from here on queues, in order.
        for (const rest of parts.slice(i)) await enqueue(rest).catch((e) => console.warn('[outbox] could not queue a write:', e));
        return { error: refused };
      }
      const res = await run(part);
      if (!res.error) { data = res.data; continue; }
      if (isRetryable(res.status)) {
        // The failed part waits as if a flush had tried it; the rest queue behind it.
        const now = Date.now();
        const net = res.status === 0 || res.status === 401;
        const wait = net ? netDelay(1) : retryDelay(1);
        const failed: Op = net
          ? { ...part, netTries: 1, netFailedAt: now, retryAt: now + wait }
          : { ...part, tries: 1, failedAt: now, retryAt: now + wait };
        for (const rest of [failed, ...parts.slice(i + 1)]) await enqueue(rest).catch((e) => console.warn('[outbox] could not queue a write:', e));
        scheduleFlush(wait);
        return { error: refused };
      }
      refused = res.error;
    }
    return { error: refused, data };
  } finally {
    release(lane);
    // Anything that queued behind this write can go now.
    if (queued > 0 && !isOffline()) void flushOutbox();
  }
}

let flushing: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let timerAt = 0;

/** Flush again when the earliest wait ends (an earlier wake-up wins). */
function scheduleFlush(inMs: number) {
  if (typeof window === 'undefined') return;
  const at = Date.now() + Math.max(1000, inMs);
  if (timer && timerAt <= at) return;
  if (timer) clearTimeout(timer);
  timerAt = at;
  timer = setTimeout(() => { timer = null; void flushOutbox(); }, at - Date.now());
}

let refreshing: Promise<boolean> | null = null;
/** One login refresh at a time; true when it gave a working session. */
function refreshLogin(): Promise<boolean> {
  return (refreshing ??= supabase.auth.refreshSession()
    .then(({ data, error }) => !error && !!data.session)
    .catch(() => false)
    .finally(() => { refreshing = null; }));
}

/** Replay queued writes, each lane in order. Safe to call any time. */
export function flushOutbox(): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    let nextWake = Infinity;
    try {
      const blocked = new Set<string>();
      let triedRefresh = false;
      // New writes can land while this runs; pass again until a pass finds nothing to do.
      for (let pass = 0; pass < 5; pass++) {
        let progressed = false;
        const { ops: waiting, complete } = await read();
        if (!complete) {
          for (const l of savedLanes) blocked.add(l);
          nextWake = Math.min(nextWake, Date.now() + 30_000); // look again for IndexedDB
        }
        for (const { id, op } of waiting) {
          if (isOffline()) return;
          // Read per op: the account can change while a flush runs.
          const uid = currentUid();
          if (!uid) return; // signed out: keep everything for when this account is back
          const lane = laneOf(op);
          if (lane !== null && blocked.has(lane)) continue;
          if (op.uid && op.uid !== uid) {
            // Made under another account on this device: never replay it under this one.
            await remove(id);
            continue;
          }
          if (op.retryAt && Date.now() < op.retryAt) {
            nextWake = Math.min(nextWake, op.retryAt);
            if (lane !== null) blocked.add(lane);
            continue;
          }
          // A send() in this lane is under way: it goes first, and flushes after.
          if (lane !== null && (busy.get(lane) ?? 0) > 0) { blocked.add(lane); continue; }
          hold(lane);
          let res: SendResult;
          try {
            res = await run(op);
            if (res.error && res.status === 401 && !triedRefresh) {
              triedRefresh = true;
              if (await refreshLogin()) res = await run(op);
            }
          } finally {
            release(lane);
          }
          if (!res.error) {
            await remove(id);
            progressed = true;
            continue;
          }
          const now = Date.now();
          if (res.status === 0 || res.status === 401) {
            // No connection, the request timed out, or a login that can't refresh
            // yet: wait and try again, without spending a try. Counting 401s dropped
            // every write made while a device's login had lapsed (an iPad's kanji
            // grades, 2026-12).
            const netTries = (op.netTries ?? 0) + 1;
            const netFailedAt = op.netFailedAt ?? now;
            const retryAt = now + netDelay(netTries);
            // Offline or signed out, every lane would fail the same way: stop here.
            if (isOffline() || res.status === 401) {
              await replace(id, { ...op, netTries, netFailedAt, retryAt });
              nextWake = Math.min(nextWake, retryAt);
              return;
            }
            // Online but this request never answers (it times out every time, or a
            // replay handler throws): hold only its lane, and give up after days,
            // not never.
            if (now - netFailedAt < NET_GIVE_UP_MS) {
              await replace(id, { ...op, netTries, netFailedAt, retryAt });
              nextWake = Math.min(nextWake, retryAt);
              if (lane !== null) blocked.add(lane);
              continue;
            }
            drop(op, `gave up after ${netTries} tries over ${Math.round((now - netFailedAt) / 86_400_000)} days without an answer: ${res.error.message}`);
            await remove(id);
            progressed = true;
            continue;
          }
          if (isRetryable(res.status)) {
            const tries = (op.tries ?? 0) + 1;
            const failedAt = op.failedAt ?? now;
            if (now - failedAt < GIVE_UP_MS) {
              const retryAt = now + retryDelay(tries);
              await replace(id, { ...op, tries, failedAt, retryAt });
              nextWake = Math.min(nextWake, retryAt);
              if (lane !== null) blocked.add(lane);
              continue;
            }
            drop(op, `gave up after a day of server failures (${tries} tries): ${res.error.message}`);
          } else {
            drop(op, `refused (${res.status}): ${res.error.message}`);
          }
          await remove(id);
          progressed = true;
        }
        if (!progressed) break;
      }
    } catch (e) {
      console.warn('[outbox] flush failed:', e);
      // Most likely IndexedDB didn't answer (its connection is dropped now): try again soon.
      nextWake = Math.min(nextWake, Date.now() + 30_000);
    } finally {
      await recount();
      flushing = null;
      if (nextWake < Infinity) scheduleFlush(nextWake - Date.now());
    }
  })();
  return flushing;
}

function drop(op: Op, reason: string) {
  console.warn(`[outbox] dropped a write (${op.t} ${laneOf(op) ?? ('table' in op ? op.table : '')}): ${reason}`);
  try { dropListener?.(op, reason); } catch { /* the log is best-effort */ }
}

async function replace(id: IDBValidKey, op: Op): Promise<void> {
  if (typeof id === 'string') {
    const m = memory.find((x) => x.id === id);
    if (m) m.op = op;
    return;
  }
  const d = await bounded(db());
  if (!d) return;
  const tx = d.transaction('ops', 'readwrite');
  tx.objectStore('ops').put(op, id);
  await bounded(done(tx));
}

async function remove(id: IDBValidKey): Promise<void> {
  if (typeof id === 'string') {
    const i = memory.findIndex((x) => x.id === id);
    if (i >= 0) memory.splice(i, 1);
    return;
  }
  const d = await bounded(db());
  if (!d) return;
  const tx = d.transaction('ops', 'readwrite');
  tx.objectStore('ops').delete(id);
  await bounded(done(tx));
}

/** How many writes are waiting (for checks and tests). */
export async function pendingWrites(): Promise<number> {
  await recount();
  return queued;
}

/** Writes held only in memory (IndexedDB stopped answering): a reload would lose them. */
export const writesOnlyInMemory = () => memory.length > 0;

/** Whether writes to this table are still waiting to reach the server. */
export const hasPending = (table: string) => (lanes.get(`t:${table}`) ?? 0) > 0;

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { void flushOutbox(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void flushOutbox();
  });
  window.setInterval(() => { if (queued > 0) void flushOutbox(); }, 60_000);
  // Ops left from an earlier session keep their place ahead of new writes.
  void recount();
}
