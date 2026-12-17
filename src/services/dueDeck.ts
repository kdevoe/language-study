import { useAppStore, wordRecallOf, WordData } from './store';
import { selectDeck, mixNewCards, deckEntry, DeckEntry, type DeckCard } from './deck';
import { planDeck, type DeckPlan } from './reviewLoad';
import type { PlanCard } from './dailyLoad';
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
  return Object.entries(db).map(([key, w]) => deckEntry(key, w));
}

/** Today's word session and its plan: due reviews and new cards within the budget (dailyLoad.ts). */
function planWords(now: number): { cards: DeckCard[]; plan: DeckPlan; reviews: PlanCard[] } {
  const db = useAppStore.getState().wordDatabase;
  const out = { cards: [] as DeckCard[], plan: null as DeckPlan | null, reviews: [] as PlanCard[] };
  out.cards = selectDeck(wordEntries(db), now, {
    pick: (reviews, news) => {
      out.reviews = reviews.map((c) => ({ key: c.key, recall: (db[c.key] ? wordRecallOf(db[c.key], now) : 0), isNew: false }));
      const plan = planDeck('words', out.reviews, news.map((c) => ({ key: c.key, recall: 0, isNew: true })));
      out.plan = plan;
      const byKey = new Map([...reviews, ...news].map((c) => [c.key, c]));
      return plan.keys.map((k) => byKey.get(k)!);
    },
  });
  return { cards: out.cards, plan: out.plan!, reviews: out.reviews };
}

/** Word reviews due now (the whole backlog), with their recall chances. */
export function wordDueReviews(now = Date.now()): PlanCard[] {
  return planWords(now).reviews;
}

/** Today's plan for the word deck: what's shown and waiting, welcome-back. */
export function wordLoad(now = Date.now()): DeckPlan {
  return planWords(now).plan;
}

export function buildDeck(): Card[] {
  const db = useAppStore.getState().wordDatabase;
  const now = Date.now();
  const { cards, plan } = planWords(now);
  const words: Card[] = cards.map((c) => ({ type: 'word', key: c.key, word: db[c.key], kind: c.kind }));
  // New grammar cards wait, like new words, while reviews are waiting or after a break.
  const holdNew = plan.welcomeBack || plan.waiting > 0;
  const grammar: Card[] = buildGrammarCards(now)
    .filter((g) => !(holdNew && g.kind === 'new'))
    .map((g) => ({ type: 'grammar', key: `g:${g.card.id}`, card: g.card, kind: g.kind }));
  return mixNewCards(words, grammar);
}

// Size of the due deck right now — REVIEW uses it to pick its opening segment.
export function dueDeckSize(): number {
  return buildDeck().length;
}
