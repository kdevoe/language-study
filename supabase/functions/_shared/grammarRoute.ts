// Grammar routing: which grammar points go into the learner's reading, which
// become cards, and how their standing reads to ハルカ (docs/grammar-routing.md).
//
// Evidence, strongest first:
//  - a grammar card's schedule (lapses, stability), when the card is tied to a
//    catalogue point (grammar_cards.point_id, database/50);
//  - the learner's own rating in the reader's grammar panel (the slider);
//  - lookups: opening a point records an inferred rating (`auto`): medium once,
//    hard after opens on GRAMMAR_HARD_DAYS separate days. Curiosity looks the
//    same as confusion, so an inferred rating is never shown as the learner's own.
//
// Pure: no Deno, DOM or clock. Shared by the client and the edge functions,
// unit-tested in scripts/test-grammar-route.mjs.

import { GRAMMAR_POINTS } from './grammarCatalogue.ts';

/** user_preferences.grammar_progress, by catalogue point id. */
export interface GrammarRating {
  mastery: 'hard' | 'medium' | 'easy';
  /** Inferred from opening the point, not set by the learner. */
  auto?: boolean;
  /** Distinct days it was opened (inferred ratings only). */
  days?: string[];
}
export type GrammarProgress = Record<string, GrammarRating | undefined>;

/** The schedule fields routing reads from a grammar card. */
export interface GrammarCardView {
  pointId: string | null;
  stability: number | null;
  reps: number;
  lapses: number;
}

/** A card the learner is failing: missed at least once and still weak (stability in days). */
export const STRUGGLING_STABILITY = 7;
/** Grammar point candidates per article; the stretch budget (readingEase.ts) uses at most one. */
export const MAX_ARTICLE_POINTS = 2;

export type GrammarNeed = 'struggling-card' | 'rated-hard' | 'looked-up' | 'new-card';

/** Why a point needs practice now, or null when it doesn't. */
export function needOf(id: string, progress: GrammarProgress, cards: GrammarCardView[]): GrammarNeed | null {
  if (!GRAMMAR_POINTS[id]) return null;
  const rating = progress[id];
  // The learner says they know it: leave it be, whatever else says.
  if (rating && !rating.auto && rating.mastery === 'easy') return null;
  const mine = cards.filter((c) => c.pointId === id);
  if (mine.some((c) => c.lapses > 0 && (c.stability ?? 0) < STRUGGLING_STABILITY)) return 'struggling-card';
  if (rating && !rating.auto && rating.mastery === 'hard') return 'rated-hard';
  if (rating?.auto && rating.mastery === 'hard') return 'looked-up';
  if (mine.some((c) => c.reps > 0 && c.reps <= 3)) return 'new-card';
  return null;
}

const NEED_RANK: Record<GrammarNeed, number> = { 'struggling-card': 0, 'rated-hard': 1, 'looked-up': 2, 'new-card': 3 };

/**
 * Points to work into the next article, most needed first: a card being failed,
 * then the learner's own HARD, then points they keep looking up, then cards
 * still new. Optionally only points at or below the article's JLPT level.
 */
export function pointsForReading(progress: GrammarProgress, cards: GrammarCardView[], opts: { limit?: number; maxLevel?: number } = {}): { id: string; need: GrammarNeed }[] {
  const ids = new Set([...Object.keys(progress), ...cards.map((c) => c.pointId).filter((x): x is string => !!x)]);
  const out: { id: string; need: GrammarNeed; level: number }[] = [];
  for (const id of ids) {
    const need = needOf(id, progress, cards);
    const p = GRAMMAR_POINTS[id];
    if (!need || !p) continue;
    // JLPT levels run 5 (N5, easiest) to 1: an article at N4 can carry N5 and N4 points.
    if (opts.maxLevel != null && p.level < opts.maxLevel) continue;
    out.push({ id, need, level: p.level });
  }
  out.sort((a, b) => (NEED_RANK[a.need] - NEED_RANK[b.need]) || (b.level - a.level) || a.id.localeCompare(b.id));
  return out.slice(0, opts.limit ?? MAX_ARTICLE_POINTS).map(({ id, need }) => ({ id, need }));
}

/**
 * Points that should become cards: the learner rated them HARD, or keeps
 * looking them up, and no card is tied to them yet.
 */
export function pointsNeedingCards(progress: GrammarProgress, cards: GrammarCardView[], limit = 2): string[] {
  const carded = new Set(cards.map((c) => c.pointId).filter(Boolean));
  return Object.entries(progress)
    .filter(([id, r]) => r && GRAMMAR_POINTS[id] && !carded.has(id) && r.mastery === 'hard')
    // Their own HARD first, then by how many days they looked it up.
    .sort(([, a], [, b]) => (Number(!!a!.auto) - Number(!!b!.auto)) || ((b!.days?.length ?? 0) - (a!.days?.length ?? 0)))
    .slice(0, limit)
    .map(([id]) => id);
}

const label = (id: string) => {
  const p = GRAMMAR_POINTS[id];
  return p ? `${p.pattern} (${id})` : id;
};

/**
 * The learner's grammar standing as ハルカ and the dreams read it: their own
 * ratings (HARD, MEDIUM, EASY) apart from what's inferred from lookups, which
 * are a hint, not a verdict.
 */
export function renderGrammarRatings(progress: GrammarProgress): string {
  const entries = Object.entries(progress).filter(([, r]) => r) as [string, GrammarRating][];
  const own = (m: GrammarRating['mastery']) => entries.filter(([, r]) => !r.auto && r.mastery === m).map(([id]) => label(id));
  const hard = own('hard'), medium = own('medium'), easy = own('easy');
  const often = entries.filter(([, r]) => r.auto && r.mastery === 'hard').map(([id]) => label(id));
  const once = entries.filter(([, r]) => r.auto && r.mastery !== 'hard').map(([id]) => label(id));
  const parts: string[] = [];
  if (hard.length || medium.length || easy.length) {
    parts.push(`rated by them — ${[
      hard.length ? `HARD: ${hard.join(', ')}` : '',
      medium.length ? `MEDIUM: ${medium.join(', ')}` : '',
      easy.length ? `EASY: ${easy.join(', ')}` : '',
    ].filter(Boolean).join('; ')}`);
  }
  if (often.length || once.length) {
    parts.push(`looked up in the reader (inferred, not their rating) — ${[
      often.length ? `on several days: ${often.join(', ')}` : '',
      once.length ? `once or twice: ${once.join(', ')}` : '',
    ].filter(Boolean).join('; ')}`);
  }
  return parts.length ? parts.join(' · ') : 'none rated or looked up yet';
}
