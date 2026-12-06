// A small log of what the app gave up on (database/48's app_failures): a write
// the outbox dropped, a sync that failed. Until now these only reached the
// device's console, so "is it getting worse?" had no answer and a lost grade
// was found only when a card came back. Written straight to the table, never
// through the outbox (a log entry about a failing outbox mustn't queue behind
// it); one that can't be written is let go. At most 30 a session here, 200 a
// day on the server.

import { supabase, storedSession } from './supabase';
import { onDrop, type Op } from './outbox';

const PER_SESSION = 30;
let sent = 0;
/** Sync reports have their own budget, so a chatty session can't crowd out a real failure. */
const SYNC_REPORTS_PER_SESSION = 8;
let syncSent = 0;

const device = () => {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent;
  const kind = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : 'desktop';
  const standalone = typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches;
  return `${kind}${standalone ? ' app' : ' browser'} ${__BUILD__}`;
};

export function reportFailure(kind: string, detail: Record<string, unknown>): void {
  if (!storedSession()?.user.id || sent >= PER_SESSION) return;
  sent++;
  write(kind, detail);
}

/**
 * What a sync did on this device: its build, what it pulled, how long each step
 * took, and the kanji count it ended on. Without it a device's state could only
 * be guessed from the server ("13 due here, 15 on the iPad", 2026-12-06).
 */
export function reportSync(detail: Record<string, unknown>): void {
  if (!storedSession()?.user.id || syncSent >= SYNC_REPORTS_PER_SESSION) return;
  syncSent++;
  write('sync', detail);
}

function write(kind: string, detail: Record<string, unknown>): void {
  const uid = storedSession()?.user.id;
  if (!uid) return;
  void supabase.from('app_failures')
    .insert({ user_id: uid, kind, detail, device: device() })
    .then(({ error }) => { if (error) console.warn('[failures] not logged:', error.message); }, () => {});
}

/** What a dropped op was, without its rows (they can be big and hold learner data). */
function describe(op: Op): Record<string, unknown> {
  switch (op.t) {
    case 'insert': return { t: op.t, table: op.table };
    case 'upsert': return { t: op.t, table: op.table, rows: Array.isArray(op.rows) ? op.rows.length : 1 };
    case 'update': return { t: op.t, table: op.table };
    case 'rpc': return { t: op.t, fn: op.fn };
    case 'call': return { t: op.t, name: op.name };
  }
}

onDrop((op, reason) => reportFailure('outbox_drop', { ...describe(op), reason: reason.slice(0, 300), tries: op.tries ?? 0 }));
