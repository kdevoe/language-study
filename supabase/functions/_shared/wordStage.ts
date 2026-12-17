// Word routing: which channel serves each word next — the flashcard deck, reading
// (articles, long reads, songs, podcasts) or ハルカ (docs/word-routing.md).
//
// A word's stage comes from evidence both sides already sync (FSRS stability,
// lapses, reps, intake status), so the client's deck and the server's placement
// list always agree without a stored route. Pure: no Deno, DOM, store or clock,
// shared by the client (src/services/wordStage.ts) and the edge functions, and
// unit-tested in scripts/test-word-stage.mjs.
//
// Why these stages (Dec 16 2026, the learner's own review log): on the next
// flashcard after reading a word past, mature words (stability 20d+) recalled 88%
// against 81% predicted — reading is the better review for them — while mid-stage
// words recalled 75% against 78% after reading but 90% against 77% after a card.
// So the deck keeps learning and consolidating, reading takes over maintenance,
// and words the deck keeps failing (leeches) go to context for a while.

export type Stage = 'meeting' | 'learning' | 'consolidating' | 'maintained' | 'leech';

/** Where a word's next review happens right now. */
export type Route = 'deck' | 'reading' | 'context';

const DAY = 86_400_000;

/** Stability (days) below which a word is still being learned. */
export const LEARNING_DAYS = 2;
/** Stability (days) from which reading maintains a word better than a card. */
export const MATURE_DAYS = 20;
/** Lapses that make a still-weak word a leech. */
export const LEECH_LAPSES = 3;
/** A leech is one that's also still weak: below this stability (days). */
export const LEECH_STABILITY = 7;
/** Days a leech spends in context (reading, ハルカ) before it's back in the deck. */
export const CONTEXT_DAYS = 7;
/** Days before a maintained word is due that it's placed in reading. */
export const READING_LEAD_DAYS = 3;
/** Grace after a maintained word's due date for reading to review it: this share of its stability… */
export const READING_GRACE_SHARE = 0.15;
/** …within these bounds (days). Past it, the deck reviews it. */
export const READING_GRACE_MIN = 2;
export const READING_GRACE_MAX = 7;

/** The fields routing reads. Times in ms epoch. */
export interface StageInput {
  intakeStatus?: 'queued' | 'active' | null;
  stability?: number | null;
  reps?: number | null;
  lapses?: number | null;
  dueAt?: number | null;
  lastReviewedAt?: number | null;
}

/** Scheduled for study (the deck's isActive): active, or a legacy row with a schedule. */
export function isStudied(w: StageInput): boolean {
  if (w.intakeStatus === 'queued') return false;
  return w.intakeStatus === 'active' || w.stability != null;
}

export function stageOf(w: StageInput): Stage {
  if (!isStudied(w)) return 'meeting';
  const s = w.stability;
  if ((w.lapses ?? 0) >= LEECH_LAPSES && (s == null || s < LEECH_STABILITY)) return 'leech';
  if (s == null || (w.reps ?? 0) === 0 || s < LEARNING_DAYS) return 'learning';
  if (s >= MATURE_DAYS) return 'maintained';
  return 'consolidating';
}

/** Days after its due date that reading may still review a maintained word. */
export function readingGraceDays(stability: number): number {
  return Math.min(READING_GRACE_MAX, Math.max(READING_GRACE_MIN, stability * READING_GRACE_SHARE));
}

export interface Routing {
  stage: Stage;
  route: Route;
  /** Worth placing in reading now (articles, songs, podcasts draw from these). */
  place: boolean;
  /** When the route goes back to the deck (reading's grace or a leech's time in context), if it's not the deck. */
  until: number | null;
}

/**
 * Where the word's next review happens at `now`:
 *  - maintained, from READING_LEAD_DAYS before due to the grace after: reading
 *    (reading past it is the review; if that doesn't happen in time, the deck);
 *  - leech, for CONTEXT_DAYS after its last review: context (out of the deck,
 *    placed in reading and offered to ハルカ, back to the deck after);
 *  - otherwise the deck. Learning words are also placed in reading: meeting a new
 *    card bare in an article anchors it.
 */
export function routeOf(w: StageInput, now: number): Routing {
  const stage = stageOf(w);
  if (stage === 'maintained' && w.dueAt != null && w.stability != null) {
    const until = w.dueAt + readingGraceDays(w.stability) * DAY;
    if (now >= w.dueAt - READING_LEAD_DAYS * DAY && now < until) {
      return { stage, route: 'reading', place: true, until };
    }
    return { stage, route: 'deck', place: false, until: null };
  }
  if (stage === 'leech') {
    const since = w.lastReviewedAt ?? null;
    const until = since != null ? since + CONTEXT_DAYS * DAY : null;
    if (until != null && now < until) return { stage, route: 'context', place: true, until };
    return { stage, route: 'deck', place: false, until: null };
  }
  if (stage === 'learning') return { stage, route: 'deck', place: (w.reps ?? 0) <= 3, until: null };
  return { stage, route: 'deck', place: false, until: null };
}

/** True when the deck reviews this word (it isn't being reviewed by reading or in context). */
export function inDeck(w: StageInput, now: number): boolean {
  return routeOf(w, now).route === 'deck';
}

/** Placement order: leeches first (they need context most), then new cards, then maintained words by due date. */
const PLACE_RANK: Record<Stage, number> = { leech: 0, learning: 1, maintained: 2, consolidating: 3, meeting: 4 };

export interface Placement<T> {
  item: T;
  stage: Stage;
  /** Leeches get a gloss in reading: they're the ones a bare meeting isn't fixing. */
  gloss: boolean;
}

/**
 * The words to place in reading, most needed first: leeches in context, learning
 * words (≤ 3 reps), maintained words in their reading window, soonest due first.
 */
export function placementsFor<T>(items: T[], view: (t: T) => StageInput, now: number, limit: number): Placement<T>[] {
  const picked: { p: Placement<T>; due: number }[] = [];
  for (const item of items) {
    const w = view(item);
    const r = routeOf(w, now);
    if (!r.place) continue;
    picked.push({ p: { item, stage: r.stage, gloss: r.stage === 'leech' }, due: w.dueAt ?? Number.POSITIVE_INFINITY });
  }
  picked.sort((a, b) => (PLACE_RANK[a.p.stage] - PLACE_RANK[b.p.stage]) || (a.due - b.due));
  return picked.slice(0, limit).map((x) => x.p);
}

/** Words ハルカ can use with the learner: consolidating, and leeches in context. */
export function forTutor(w: StageInput, now: number): boolean {
  const r = routeOf(w, now);
  return r.stage === 'consolidating' || r.route === 'context';
}
