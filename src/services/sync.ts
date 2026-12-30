// The one way the app pulls progress from the server: queued writes go up
// first, then words, kanji and grammar come down side by side, then today's
// new kanji are added. Start-up, coming back to the app and an 'online' event
// each used to start their own, and a token refresh re-ran the whole start-up
// chain, so one resume on a slow server could fire three full pulls at once
// (2026-12-05).
//
// Each pull runs one at a time, and a call made while one runs gets a fresh run
// once it ends: joining the run in flight instead hands back data read before
// the call. On Dec 6 the iPad's first sync (a slow full word pull) read its kanji
// at 05:58; coming back to the app joined that run, so kanji the iPhone graded at
// 06:01 stayed due on the iPad. Kanji and grammar also no longer wait for words.
//
// Every step has a time limit. A step that never settles (iOS can leave a
// request or an IndexedDB call hanging after it suspends the app) is reported
// and let go, so it can't hold every later sync behind it.

import { flushOutbox } from './outbox';
import { useAppStore } from './store';
import { buildKanjiDeck, kanjiDueReviews, useKanjiStore } from './kanjiStore';
import { wordDueReviews } from './dueDeck';
import { markReviewLoadUnchecked, noteWelcomeBack, refreshReviewLoad } from './reviewLoad';
import { useGrammarStore } from './grammarStore';
import { reportFailure, reportSync } from './failures';

const FLUSH_MS = 30_000;
const QUICK_MS = 60_000;
/** A daily full word pull reads every row and may fetch dictionary details. */
const WORDS_MS = 4 * 60_000;
/**
 * How long a word pull counts as running, for the next call to wait on it rather
 * than start another. Longer than WORDS_MS: a slow first full pull, past its time
 * limit but still working, shouldn't get a second full pull beside it on a server
 * already slow. Under store.ts's own limit, so a run started here never rejoins
 * the stuck one there.
 */
const WORDS_STALE_MS = 10 * 60_000;

const TIMED_OUT = Symbol('timed out');

/** `p`, or TIMED_OUT after `ms` (p keeps running; its result is dropped). */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); }),
  ]);
}

/**
 * One run of `fn` per user at a time. A call while one runs gets the next run,
 * started when the current one ends (calls meanwhile share that next run). A run
 * older than `staleMs` no longer counts as running: one that never settles would
 * otherwise hold every later run behind it.
 */
function oneAtATime<T>(fn: (uid: string) => Promise<T>, staleMs: number) {
  let current: { uid: string; run: Promise<T>; at: number } | null = null;
  let next: { uid: string; run: Promise<T> } | null = null;
  const running = (uid: string) => current?.uid === uid && Date.now() - current.at < staleMs;
  const start = (uid: string): Promise<T> => {
    const run = fn(uid).finally(() => { if (current?.run === run) current = null; });
    current = { uid, run, at: Date.now() };
    return run;
  };
  return {
    run(uid: string): Promise<T> {
      if (!running(uid)) return start(uid);
      if (next?.uid === uid) return next.run;
      const waitFor = current!.run.then(() => undefined, () => undefined);
      const after: Promise<T> = within(waitFor, staleMs - (Date.now() - current!.at)).then(() => {
        if (next?.run === after) next = null;
        return start(uid);
      });
      next = { uid, run: after };
      return after;
    },
    busy: running,
    /** How long a call now would wait for the run in flight, at most. */
    waitLeft: (uid: string) => (running(uid) ? staleMs - (Date.now() - current!.at) : 0),
  };
}

type Step<T> = { ok: boolean; ms: number; value?: T; timedOut?: boolean };

/** Run a step under its time limit; a throw or a timeout is a failed step, reported. */
async function step<T>(name: string, p: Promise<T>, ms: number): Promise<Step<T>> {
  const t0 = Date.now();
  try {
    const got = await within(p, ms);
    if (got === TIMED_OUT) {
      reportFailure('sync_stalled', { step: name, ms });
      return { ok: false, ms: Date.now() - t0, timedOut: true };
    }
    return { ok: true, ms: Date.now() - t0, value: got };
  } catch (e) {
    console.warn(`[sync] ${name} failed:`, e);
    reportFailure('sync_failed', { what: name, error: String(e).slice(0, 300), ms: Date.now() - t0 });
    return { ok: false, ms: Date.now() - t0 };
  }
}

const words = oneAtATime((uid) => useAppStore.getState().syncSrsWithSupabase(uid), WORDS_STALE_MS);
const kanji = oneAtATime((uid) => useKanjiStore.getState().sync(uid), QUICK_MS);
const grammar = oneAtATime((uid) => useGrammarStore.getState().sync(uid), QUICK_MS);
const introduce = oneAtATime((uid) => useKanjiStore.getState().introduceDaily(uid, Date.now()), QUICK_MS);

let lastDone = 0;

/** When the app was last put away: a sync it interrupted has step times that count the hours suspended. */
let hiddenAt = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') hiddenAt = Date.now(); });
}

/**
 * After a failed pull, try again on its own: waiting for the next open or return
 * left a deck as it was for hours (Dec 16: a kanji pull failed overnight and the
 * iPad showed yesterday's deck all morning). Backs off; a good sync resets it.
 */
const RETRY_MS = [30_000, 2 * 60_000, 5 * 60_000];
let retry: { timer: ReturnType<typeof setTimeout> | null; tries: number } = { timer: null, tries: 0 };

function retryLater(uid: string): void {
  if (retry.timer || retry.tries >= RETRY_MS.length) return;
  retry.timer = setTimeout(() => {
    retry.timer = null;
    void syncAll(uid, { trigger: 'retry' });
  }, RETRY_MS[retry.tries++]);
}

function retryDone(): void {
  if (retry.timer) clearTimeout(retry.timer);
  retry = { timer: null, tries: 0 };
}

/** A start-up asked for the daily intake promotion; done after the next good word pull. */
let promoteFor: string | null = null;

export type SyncTrigger = 'start' | 'resume' | 'online' | 'retry';

/**
 * Push queued writes, then pull everything. Resolves true when the word pull
 * succeeded. With `minGapMs`, a call soon after the last sync finished is
 * skipped (resolving true).
 */
export async function syncAll(
  uid: string,
  opts: { promote?: boolean; minGapMs?: number; trigger?: SyncTrigger } = {},
): Promise<boolean> {
  if (opts.promote) promoteFor = uid;
  if (opts.minGapMs && !words.busy(uid) && Date.now() - lastDone < opts.minGapMs) return true;
  const t0 = Date.now();
  // Back in the app: the other device may have reviewed meanwhile, so a count
  // under a daily limit waits for today's tally (reviewLoad.ts).
  if (opts.trigger === 'resume') markReviewLoadUnchecked();
  // This run stands in for any retry waiting, and a failure now backs off afresh.
  if (opts.trigger !== 'retry') retryDone();

  // Writes queued offline go up first, so the pulls can't overwrite them.
  const flush = await step('flush', flushOutbox(), FLUSH_MS);

  // Side by side: the kanji pull used to wait for the word pull, so a deck opened
  // in the first seconds was built from this device's copy (Dec 2).
  // A call that waits for a run in flight gets that wait on top of its own limit.
  // The review pace and today's tally (reviewLoad.ts) come with them: the
  // promotion and today's new kanji below hold back when reviews fill the day.
  const [k, r, g, w] = await Promise.all([
    step('kanji', kanji.run(uid), QUICK_MS + kanji.waitLeft(uid)),
    step('review load', refreshReviewLoad(), QUICK_MS),
    step('grammar', grammar.run(uid), QUICK_MS + grammar.waitLeft(uid)),
    step('words', words.run(uid), WORDS_MS + words.waitLeft(uid)),
  ]);

  // The daily intake promotion (#68) must see the synced queue and cap; skipped
  // when the pull failed, so another device's batch isn't promoted twice.
  if (w.ok && promoteFor === uid) {
    promoteFor = null;
    await step('promote', useAppStore.getState().promoteIntakeQueue(Date.now()), QUICK_MS);
  }
  // Today's new kanji wait for the word pull too: its preference pull sets
  // rtkLevel, and introduceDaily puts the deck's level back.
  // Only on a deck that just synced: introduced again over another device's
  // graded rows, a new card's newer updatedAt would reset them.
  if (k.value != null) await step('introduce', introduce.run(uid), QUICK_MS + introduce.waitLeft(uid));

  // Log a welcome-back period starting or ending (database/49), once the pulls are in.
  void noteWelcomeBack('words', wordDueReviews()).catch(() => {});
  void noteWelcomeBack('kanji', kanjiDueReviews()).catch(() => {});

  lastDone = Date.now();
  const ok = flush.ok && k.ok && r.ok && g.ok && w.ok;
  if (ok) retryDone();
  else retryLater(uid);
  // Reported: start-up, and any sync that failed, was slow or brought something in.
  // Not every quiet resume: these share the server's 200-a-day cap with failures.
  const ms = Date.now() - t0;
  const brought = (k.value?.rows ?? 0) + (w.value?.rows ?? 0) > 0;
  if (opts.trigger === 'start' || !ok || ms > 20_000 || brought) {
    reportSync({
      trigger: opts.trigger ?? null,
      ms,
      steps: {
        flush: flush.ok ? flush.ms : `failed ${flush.ms}`,
        kanji: k.ok ? k.ms : `failed ${k.ms}`,
        reviewLoad: r.ok ? r.ms : `failed ${r.ms}`,
        grammar: g.ok ? g.ms : `failed ${g.ms}`,
        words: w.ok ? w.ms : `failed ${w.ms}`,
      },
      kanjiPull: k.value ?? null,
      wordPull: w.value ?? null,
      kanjiDue: buildKanjiDeck().length,
      ...(retry.tries > 0 ? { retry: retry.tries } : {}),
      ...(hiddenAt >= t0 ? { interrupted: true } : {}),
    });
  }
  // The day's JLPT label refresh reads every known word's level: after everything
  // else, and never on a server that just failed a sync.
  if (ok) {
    void useAppStore.getState().refreshJlptLabels()
      .catch((e) => reportFailure('labels_failed', { error: String(e).slice(0, 300) }));
  }
  return w.ok;
}
