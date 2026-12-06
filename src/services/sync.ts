// The one way the app pulls progress from the server: queued writes go up
// first, then words, kanji and grammar come down side by side, then today's
// new kanji are added. One run at a time. Start-up, coming back to the app and
// an 'online' event each used to start their own, and a token refresh re-ran
// the whole start-up chain, so one resume on a slow server could fire three
// full pulls at once (2026-12-05).

import { flushOutbox } from './outbox';
import { useAppStore } from './store';
import { useKanjiStore } from './kanjiStore';
import { useGrammarStore } from './grammarStore';
import { reportFailure } from './failures';

let inFlight: { uid: string; run: Promise<boolean> } | null = null;
let lastDone = 0;
/** A start-up asked to promote while another sync was running: done once that one ends. */
let promoteAfter: string | null = null;

/**
 * Push queued writes, then pull everything. Resolves true when the word sync
 * succeeded. A call while one runs gets that run; with `minGapMs`, a call soon
 * after the last one finished is skipped (resolving true).
 */
export function syncAll(uid: string, opts: { promote?: boolean; minGapMs?: number } = {}): Promise<boolean> {
  if (inFlight?.uid === uid) {
    if (!opts.promote) return inFlight.run;
    // Joining a run that wasn't going to promote: promote once it's done (and only
    // if its word pull worked).
    promoteAfter = uid;
    return inFlight.run.then(async (ok) => {
      if (ok && promoteAfter === uid) {
        promoteAfter = null;
        try { await useAppStore.getState().promoteIntakeQueue(Date.now()); } catch (e) { console.warn('[sync] intake promotion failed:', e); }
      }
      return ok;
    });
  }
  if (opts.minGapMs && Date.now() - lastDone < opts.minGapMs) return Promise.resolve(true);
  const run = (async () => {
    // Writes queued offline go up first, so the pulls can't overwrite them.
    await flushOutbox();
    // The kanji pull runs alongside, not after: a deck opened in the first seconds
    // was built from this device's copy and re-asked kanji another device had
    // graded (Dec 2).
    const kanji = useKanjiStore.getState().sync(uid).catch((e) => console.warn('[sync] kanji failed:', e));
    const grammar = useGrammarStore.getState().sync(uid).catch((e) => console.warn('[sync] grammar failed:', e));
    const started = Date.now();
    const words = useAppStore.getState().syncSrsWithSupabase(uid).then(() => true, (e) => {
      console.warn('[sync] words failed:', e);
      reportFailure('sync_failed', { what: 'words', error: String(e).slice(0, 300), ms: Date.now() - started });
      return false;
    });
    const wordsOk = await words;
    // The daily intake promotion (#68) must see the synced queue and cap; skipped
    // when the pull failed, so another device's batch isn't promoted twice.
    if (wordsOk && (opts.promote || promoteAfter === uid)) {
      promoteAfter = null;
      try { await useAppStore.getState().promoteIntakeQueue(Date.now()); } catch (e) { console.warn('[sync] intake promotion failed:', e); }
    }
    // Today's new kanji wait for the word sync too: its preference pull sets
    // rtkLevel, and introduceDaily puts the deck's level back.
    await kanji;
    try { await useKanjiStore.getState().introduceDaily(uid, Date.now()); } catch (e) { console.warn('[sync] kanji intro failed:', e); }
    await grammar;
    return wordsOk;
  })().finally(() => {
    lastDone = Date.now();
    if (inFlight?.run === run) inFlight = null;
  });
  inFlight = { uid, run };
  return run;
}
