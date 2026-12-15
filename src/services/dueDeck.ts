import { useAppStore, WordData } from './store';
import { selectDeck, mixNewCards, deckCounts, DeckEntry } from './deck';
import { recallChance } from './srs';
import { loadFor } from './reviewLoad';
import type { Load } from './comeback';
import { buildGrammarCards } from './grammarStore';
import type { GrammarCard } from './grammarDeck';

// A card carries the full word (or grammar card) plus which source (due review /
// new) put it here. Grammar cards (docs/grammar-cards-plan.md) share the 単語 session.
export type Card =
  | { type: 'word'; key: string; word: WordData; kind: 'review' | 'new' }
  | { type: 'grammar'; key: string; card: GrammarCard; kind: 'review' | 'new' };

// Snapshot the current due deck from the store: map every word to a DeckEntry,
// run selectDeck, rehydrate each surviving key back to its full WordData, and
// spread today's grammar cards evenly through it.
function wordEntries(db: Record<string, WordData>): DeckEntry[] {
  return Object.entries(db).map(([key, w]) => ({
    key,
    jlptLevel: w.jlptLevel ?? null,
    freqRank: w.freqRank ?? null,
    dueAt: w.dueAt ?? null,
    reps: w.reps ?? null,
    stability: w.stability ?? null,
    intakeStatus: w.intakeStatus,
    promotedTs: w.promotedTs ?? null,
  }));
}

const DAY_MS = 86_400_000;

/** A word's recall chance now (welcome-back order). Unscheduled words rank last. */
function wordRecall(w: WordData | undefined, now: number): number {
  if (!w || w.stability == null || w.dueAt == null) return 0;
  return recallChance({
    stability: w.stability,
    fsrsDifficulty: w.fsrsDifficulty ?? 5,
    dueAt: w.dueAt,
    lastReviewedAt: w.lastReviewedTs ?? w.lastSeenTs ?? w.dueAt - w.stability * DAY_MS,
    reps: w.reps ?? 0,
    lapses: w.lapses ?? 0,
    status: !w.srsStatus || w.srsStatus === 'new' ? 'review' : w.srsStatus,
  }, now);
}

/** Word reviews due now (the whole backlog). */
export function wordDueCount(now = Date.now()): number {
  return deckCounts(wordEntries(useAppStore.getState().wordDatabase), now).due;
}

/** Today's load for the word deck: the limit, what's shown and waiting, welcome-back. */
export function wordLoad(now = Date.now()): Load {
  return loadFor('words', wordDueCount(now));
}

export function buildDeck(): Card[] {
  const db = useAppStore.getState().wordDatabase;
  const now = Date.now();
  const entries = wordEntries(db);
  // Today's limit, and welcome-back's order and new-card pause (comeback.ts).
  const load = loadFor('words', deckCounts(entries, now).due);
  const words: Card[] = selectDeck(entries, now, {
    reviewCap: load.remaining,
    recall: load.welcomeBack ? (e) => wordRecall(db[e.key], now) : null,
    holdNew: load.holdNew,
  }).map((c) => ({ type: 'word', key: c.key, word: db[c.key], kind: c.kind }));
  const grammar: Card[] = buildGrammarCards(now)
    .filter((g) => !(load.holdNew && g.kind === 'new'))
    .map((g) => ({ type: 'grammar', key: `g:${g.card.id}`, card: g.card, kind: g.kind }));
  return mixNewCards(words, grammar);
}

// Size of the due deck right now — REVIEW uses it to pick its opening segment.
export function dueDeckSize(): number {
  return buildDeck().length;
}
