// Flashcard deck selection (#70) — the pure "what do I study now" logic.
//
// The deck draws from two sources (see docs/flashcard-ui-design-70.md, D1):
//   1. Due reviews — active words whose FSRS schedule (#67) has come due
//      (dueAt <= now). Ordered most-overdue first.
//   2. New cards — words just promoted from the intake queue (#68) but never
//      actually studied (promotedTs set, reps still 0). A freshly promoted word
//      is seeded with a FUTURE dueAt, so it would never surface as a "due review"
//      for days; but #68's daily cap IS the Anki-style "new cards today" limit, so
//      a promoted word is meant to be studyable now. Ordered foundation-first.
//
// `reps === 0` means the scheduler has never advanced this word (a read-past or a
// prior flashcard both bump reps), and `promotedTs != null` excludes grandfathered
// known words (the #68 migration set intake_status='active' but left promoted_at
// null), so a returning user's whole back-catalog doesn't land in "new".
//
// Queued words never appear — they aren't scheduled yet.
//
// This module is intentionally pure (no store/Supabase/clock access) so the deck
// ordering is unit-testable with a standalone runner, mirroring intake.ts / srs.ts.

/**
 * The subset of a word's fields the deck cares about. `key` is the wordDatabase
 * key (canonical entry_id post-#39). Everything else mirrors WordData.
 */
export interface DeckEntry {
  key: string;
  jlptLevel: number | null;
  freqRank: number | null;
  dueAt: number | null;
  reps: number | null;
  stability: number | null;
  intakeStatus?: 'queued' | 'active';
  promotedTs: number | null;
}

/** A card in the deck, tagged with which source put it there (drives ordering). */
export interface DeckCard extends DeckEntry {
  kind: 'review' | 'new';
}

/**
 * Active = promoted into FSRS scheduling. An explicit `queued` status always wins
 * (it is unscheduled by definition). A stability-bearing legacy row with NO
 * intake_status is treated as active so grandfathered schedules still surface.
 */
export function isActive(e: DeckEntry): boolean {
  if (e.intakeStatus === 'queued') return false;
  return e.intakeStatus === 'active' || e.stability != null;
}

/** A due review: active and its schedule has come due. */
export function isDue(e: DeckEntry, now: number): boolean {
  return isActive(e) && e.dueAt != null && e.dueAt <= now;
}

/**
 * A new card: promoted from the intake queue (promotedTs set) but never studied
 * (reps still 0). Excludes grandfathered known words (promotedTs null) and words
 * already advanced by reading/flashcards (reps > 0).
 */
export function isNewCard(e: DeckEntry): boolean {
  return isActive(e) && e.promotedTs != null && (e.reps ?? 0) === 0;
}

/**
 * Foundation-first order for NEW cards: easiest JLPT level first (higher number),
 * then most common (lowest freq_rank; nulls last), then a stable key tiebreak.
 * Mirrors intake.ts:compareIntakeItem so intake and the deck agree on "what's
 * foundational".
 */
function compareNew(a: DeckCard, b: DeckCard): number {
  const la = a.jlptLevel ?? Number.NEGATIVE_INFINITY; // unknown level = hardest, last
  const lb = b.jlptLevel ?? Number.NEGATIVE_INFINITY;
  if (la !== lb) return lb - la; // easier (higher number) first
  const fa = a.freqRank ?? Number.POSITIVE_INFINITY;
  const fb = b.freqRank ?? Number.POSITIVE_INFINITY;
  if (fa !== fb) return fa - fb; // most common (lowest rank) first
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Most-overdue-first for DUE reviews; equal due dates fall back to a stable key. */
function compareDue(a: DeckCard, b: DeckCard): number {
  const da = a.dueAt ?? 0;
  const db = b.dueAt ?? 0;
  if (da !== db) return da - db; // earlier due (more overdue) first
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * A word is deck-eligible if it has a JLPT level or a JMDict frequency rank. Words
 * with neither are the un-enriched long tail (kuromoji-parsed fragments, particles,
 * junk that never resolved to a JMDict entry) — showing them as flashcards is noise.
 * A frequency rank lets in real words JLPT never rated, which intake v2's struggle
 * lane promotes (支援, 遺伝子 — docs/intake-v2-spec.md).
 */
export function isEligible(e: DeckEntry): boolean {
  return e.jlptLevel != null || e.freqRank != null;
}

/**
 * Spread new cards evenly through the reviews instead of saving them for the end:
 * with R reviews and N new, new card j goes after ceil((j+1)·R/(N+1)) reviews.
 * The run opens on a review whenever there is one, and with more reviews than new
 * cards it closes on reviews too, so a new card has reviews between it and its
 * repeat (a もう一度 card comes back a few cards later). Each list keeps its own
 * order. Shared by the vocab and kanji decks.
 */
export function mixNewCards<T>(reviews: T[], news: T[]): T[] {
  const out: T[] = [];
  let r = 0;
  news.forEach((card, j) => {
    const upTo = Math.ceil(((j + 1) * reviews.length) / (news.length + 1));
    while (r < upTo) out.push(reviews[r++]);
    out.push(card);
  });
  while (r < reviews.length) out.push(reviews[r++]);
  return out;
}

/** A card in a running session; `repeat` marks a もう一度 card shown again for practice. */
export type SessionCard<T> = T & { repeat?: boolean };

/**
 * Cards that became due after a session opened (the app-open sync and the daily
 * new-card drip land late) join the part of the run still ahead: the card on screen
 * and everything before it stay put, new reviews join the end, and new cards are
 * spread through what's left. Cards already in the run (by key) are ignored.
 *
 * With `dropStale`, cards still ahead that are no longer in `fresh` leave the run:
 * the sync brought a review from another device that pushed them out (Dec 2: the
 * phone re-asked kanji the iPad had graded the night before). Only for decks whose
 * build is the complete due list; もう一度 repeats always stay.
 */
export function mergeArrivals<T extends { kind: 'review' | 'new' }>(
  cur: SessionCard<T>[], index: number, fresh: T[], keyOf: (c: T) => string,
  opts: { dropStale?: boolean } = {},
): SessionCard<T>[] {
  const have = new Set(cur.map(keyOf));
  const added = fresh.filter((c) => !have.has(keyOf(c)));
  const due = new Set(fresh.map(keyOf));
  const head = cur.slice(0, index + 1);
  let rest = cur.slice(index + 1);
  if (opts.dropStale) rest = rest.filter((c) => c.repeat || due.has(keyOf(c)));
  if (added.length === 0 && rest.length === cur.length - head.length) return cur;
  const ahead = [...rest, ...added.filter((c) => c.kind === 'review')];
  return [...head, ...mixNewCards(ahead, added.filter((c) => c.kind === 'new'))];
}

/** Cards between a もう一度 card and its repeat. */
export const REPEAT_GAP = 3;

/**
 * Show the card at `index` again later in the run, after REPEAT_GAP other cards (or
 * at the end when fewer are left). The repeat is practice only: the first grade
 * already set the schedule (scheduling twice in a day undoes the もう一度).
 */
export function queueRepeat<T>(cur: SessionCard<T>[], index: number): SessionCard<T>[] {
  const at = Math.min(index + 1 + REPEAT_GAP, cur.length);
  return [...cur.slice(0, at), { ...cur[index], repeat: true }, ...cur.slice(at)];
}

/** Options for deck assembly. */
export interface DeckOptions {
  /**
   * Daily review ceiling (Anki-style). When set to a non-negative number, only the
   * `reviewCap` MOST-OVERDUE reviews are surfaced; the rest defer to a later day.
   * New cards are unaffected (#68 already paces them upstream). Omit / null = no cap
   * (legacy behaviour). This is the one hard guarantee on daily load: without it, a
   * back-catalog reseed can put review demand permanently above what a user can clear.
   */
  reviewCap?: number | null;
}

/**
 * Build today's ordered deck: due reviews (most overdue first) with the new cards
 * (foundation-first) spread evenly among them (mixNewCards). A word that is both due AND new counts once, as a review
 * (it's already scheduled and urgent). New words are paced upstream by #68; due
 * reviews are bounded by `reviewCap` (opt-in) so a large scheduled backlog can't
 * flood a session. Level-less words are excluded (isEligible).
 */
export function selectDeck(entries: DeckEntry[], now: number, opts: DeckOptions = {}): DeckCard[] {
  const reviews: DeckCard[] = [];
  const news: DeckCard[] = [];
  for (const e of entries) {
    if (!isEligible(e)) continue;
    if (isDue(e, now)) reviews.push({ ...e, kind: 'review' });
    else if (isNewCard(e)) news.push({ ...e, kind: 'new' });
  }
  reviews.sort(compareDue);
  news.sort(compareNew);
  const capped = opts.reviewCap != null && opts.reviewCap >= 0
    ? reviews.slice(0, opts.reviewCap)   // keep the most-overdue `reviewCap`
    : reviews;
  return mixNewCards(capped, news);
}

/** Deck-health tallies for the study dashboard (#73). */
export interface DeckCounts {
  due: number;       // active, scheduled, and come due (total backlog)
  dueShown: number;  // reviews actually surfaced today after `reviewCap` (≤ due)
  new: number;       // promoted but never studied (reps 0) — Anki "new"
  learning: number;  // active + scheduled but neither due nor new (mid-interval)
  active: number;    // total words in FSRS scheduling (due + new + learning)
}

/**
 * Count the deck's health straight from the SAME predicates selectDeck uses, so the
 * dashboard's due/new/learning numbers always agree with what STUDY actually shows
 * (a word that is both due and new counts once, as due — mirroring the deck). When a
 * `reviewCap` is set, `due` stays the true backlog while `dueShown` is what STUDY
 * surfaces today — the dashboard can show "N due (M today)". Pure: the caller
 * projects its WordData into DeckEntry and passes the clock.
 */
export function deckCounts(entries: DeckEntry[], now: number, opts: DeckOptions = {}): DeckCounts {
  const c: DeckCounts = { due: 0, dueShown: 0, new: 0, learning: 0, active: 0 };
  for (const e of entries) {
    if (!isEligible(e) || !isActive(e)) continue;
    c.active++;
    if (isDue(e, now)) c.due++;
    else if (isNewCard(e)) c.new++;
    else c.learning++;
  }
  c.dueShown = opts.reviewCap != null && opts.reviewCap >= 0
    ? Math.min(c.due, opts.reviewCap)
    : c.due;
  return c;
}
