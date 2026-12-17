// Daily review load — the pure rules (docs/review-load.md).
//
// A day's reviews are measured in effort, not cards: a card the learner likely
// remembers costs about 1, one they've likely forgotten or a new card about 3
// (it takes longer and comes back in the session). Each deck gets a daily effort
// budget, learned from the learner's own strain — whether recall slips late in
// a long day compared with what the scheduler predicts — not from how many they
// did, since they clear whatever is shown. Within the budget, a session mixes
// two likely-remembered cards to each hard one (likely forgotten, or new), so a
// pile of hard cards makes a shorter session instead of a run of misses. What
// doesn't fit waits, spread over the next days.
//
// New cards (promotion and today's kanji) follow whether recent new cards are
// sticking: the learner's rate while young cards pass well, tapering to none
// while they don't. Welcome-back (3+ days away) also pauses them and orders the
// pile most-likely-remembered first.
//
// Replaced Dec 16 a count limit from the learner's median day (20, from 13),
// which hid 31 of 51 due words behind a 0 while new words kept coming.
//
// Pure (no store, network or clock), shared by the client (src/services/dailyLoad.ts)
// and daily-prep: unit-tested in scripts/test-daily-load.mjs,
// and run over a month of the learner's own deck in scripts/replay-daily-load.mjs.

export type DeckKind = 'words' | 'kanji';

// ── Effort ──────────────────────────────────────────────────────────────────

/** A new card's effort. */
export const NEW_EFFORT = 3;
/** Effort a review adds as its recall chance falls: 1 at certain, 1 + this at none. */
export const FORGET_EFFORT = 2;
/**
 * Below this recall chance a review counts as hard (it shares the hard quota
 * with new cards). Not 0.5: a coin-flip card is a card the learner doesn't
 * know. On Dec 16 a 0.5 cutoff let freshly forgotten words (stability under
 * half a day, passing 49%, mostly with Hard) count as easy, and a session
 * opened on 7 of them in a row. Cards under ~2 days' stability pass 49-77%.
 */
export const HARD_RECALL = 0.7;

export interface PlanCard {
  key: string;
  /** Recall chance now (FSRS retrievability, 0..1); ignored for a new card. */
  recall: number;
  isNew: boolean;
}

export function cardEffort(c: { recall: number; isNew: boolean }): number {
  return c.isNew ? NEW_EFFORT : 1 + FORGET_EFFORT * (1 - Math.max(0, Math.min(1, c.recall)));
}

export function isHard(c: { recall: number; isNew: boolean }): boolean {
  return c.isNew || c.recall < HARD_RECALL;
}

// ── Budget ──────────────────────────────────────────────────────────────────

/** A deck's daily effort budget: default with no history, and its bounds. */
export const BUDGET: Record<DeckKind, { start: number; min: number; max: number }> = {
  words: { start: 45, min: 20, max: 160 },
  kanji: { start: 40, min: 15, max: 140 },
};
/** A day counts for calibration from this many first grades (thirds of 8+). */
export const CALIBRATE_MIN_CARDS = 24;
/** Late recall this far below early recall (each against prediction) is strain. */
export const STRAIN_SLIP = 0.1;

/** One flashcard grade in the log, in order within its day. */
export interface LoggedCard {
  /** Predicted recall when graded (null when unknown: new cards, kanji). */
  predicted: number | null;
  passed: boolean;
  effort: number;
}

/**
 * Strain on a day: how much worse the last third went than the first, each
 * against its prediction (when known). Null for a day too short to tell.
 */
export function daySlip(cards: LoggedCard[]): number | null {
  if (cards.length < CALIBRATE_MIN_CARDS) return null;
  const third = Math.floor(cards.length / 3);
  const gap = (cs: LoggedCard[]) => {
    const pass = cs.filter((c) => c.passed).length / cs.length;
    const known = cs.filter((c) => c.predicted != null);
    const pred = known.length ? known.reduce((n, c) => n + c.predicted!, 0) / known.length : null;
    return pred == null ? pass : pass - pred;
  };
  // Only when both thirds have predictions are they compared against them.
  const first = cards.slice(0, third);
  const last = cards.slice(-third);
  const predicted = first.every((c) => c.predicted != null) && last.every((c) => c.predicted != null);
  const strip = (cs: LoggedCard[]) => (predicted ? cs : cs.map((c) => ({ ...c, predicted: null })));
  return gap(strip(last)) - gap(strip(first));
}

/**
 * The daily budget from the learner's recent days, oldest first. A day near or
 * over the budget that slipped late shrinks it; one that held up lets it grow
 * toward what that day took. Days well under the budget say nothing.
 */
export function calibrateBudget(kind: DeckKind, days: LoggedCard[][]): number {
  const b = BUDGET[kind];
  let budget = b.start;
  for (const cards of days) {
    const slip = daySlip(cards);
    if (slip == null) continue;
    const effort = cards.reduce((n, c) => n + c.effort, 0);
    if (effort < 0.8 * budget) continue;
    if (slip < -STRAIN_SLIP) budget = Math.min(budget, effort) * 0.9;
    else budget = Math.max(budget, Math.min(effort, budget * 1.25));
    budget = Math.min(b.max, Math.max(b.min, budget));
  }
  return Math.round(budget);
}

// ── New cards ───────────────────────────────────────────────────────────────

/** Young-card pass rate at and above which new cards come at the learner's rate… */
export const STICKING_PASS = 0.7;
/** …and at and below which they stop, while the young cards settle. */
export const NOT_STICKING_PASS = 0.45;
/** Young-card grades needed before the pass rate counts. */
export const STICKING_MIN_GRADES = 15;

/**
 * New cards today: the learner's setting, scaled by how well recent new cards
 * are sticking — the pass rate over the last two weeks of young cards' reviews
 * (stability under 2 days, not counting a new card's first flip, which is a
 * first meeting more than a test). With nothing waiting, at least one: a deck
 * with room never stops growing.
 */
export function newCardRate(setting: number, youngPass: number | null, youngGrades: number, room = false): number {
  if (setting <= 0) return 0;
  if (youngPass == null || youngGrades < STICKING_MIN_GRADES) return setting;
  const f = (youngPass - NOT_STICKING_PASS) / (STICKING_PASS - NOT_STICKING_PASS);
  return Math.max(room ? 1 : 0, Math.round(setting * Math.max(0, Math.min(1, f))));
}

// ── Welcome-back ────────────────────────────────────────────────────────────

/** Days away (before today) that start welcome-back. */
export const AWAY_DAYS = 3;
/** Days after a return that welcome-back can last, while more than a day's budget is due. */
export const RETURN_DAYS = 14;

/** Whole days between the last active day before today and today, minus one (yesterday → 0). Null if none known. */
export function daysAway(lastActive: string | null, today: string): number | null {
  if (!lastActive) return null;
  const ms = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${lastActive}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round(ms / 86_400_000) - 1);
}

/**
 * The last day (before today) the learner came back after AWAY_DAYS+ days away:
 * an active day whose previous active day was that far back. Days are YYYY-MM-DD,
 * oldest first. Null when there's no such break in the history.
 */
export function lastReturn(activeDays: string[]): string | null {
  for (let i = activeDays.length - 1; i > 0; i--) {
    const gap = daysAway(activeDays[i - 1], activeDays[i]);
    if (gap != null && gap >= AWAY_DAYS) return activeDays[i];
  }
  return null;
}

/** Back today after a break, or back recently with more than a day's work still due. */
export function welcomeBackOn(away: number | null, returnedDaysAgo: number | null, backlogEffort: number, budget: number): boolean {
  const back = (away != null && away >= AWAY_DAYS) || (returnedDaysAgo != null && returnedDaysAgo <= RETURN_DAYS);
  return back && backlogEffort > budget;
}

// ── Today's session ─────────────────────────────────────────────────────────

/** Hard cards (likely forgotten, or new) per session: one in three. */
export const HARD_SHARE = 1 / 3;
/** A session of only hard cards still takes this many, so a hard pile moves. */
export const MIN_HARD = 3;

export interface PlanInput {
  /** Due reviews. */
  reviews: PlanCard[];
  /** New cards allowed today, in the order to show them. */
  news: PlanCard[];
  budget: number;
  /** Effort already spent today in this deck (any device). */
  spentToday: number;
  /** A cap on reviews the learner set themselves (Settings), less today's; null for none. */
  reviewCap?: number | null;
  welcomeBack?: boolean;
}

export interface Plan {
  /** Today's session, in order: two likely-remembered cards to each hard one. */
  keys: string[];
  /** Reviews in it. */
  shown: number;
  /** Due reviews left for later days. */
  waiting: number;
  /** About how many days the waiting reviews spread over, at this budget. */
  spreadDays: number;
  /** Effort of today's session. */
  effort: number;
  /** New cards in it. */
  newShown: number;
}

/**
 * Today's session within what's left of the budget. Likely-remembered reviews
 * come surest first, so a session opens on cards the learner knows; hard
 * reviews most salvageable first, and new cards after hard reviews in the hard
 * slots. The first card always fits, so a day with any budget left shows something.
 */
export function planSession(i: PlanInput): Plan {
  let left = Math.max(0, i.budget - i.spentToday);
  const easy = i.reviews.filter((c) => !isHard(c)).sort((a, b) => b.recall - a.recall);
  const hard = i.reviews.filter((c) => isHard(c)).sort((a, b) => b.recall - a.recall);
  // Welcome-back: new cards wait, whatever today's rate.
  const learning = [...hard, ...(i.welcomeBack ? [] : i.news)];
  const keys: string[] = [];
  let shown = 0, newShown = 0, hardCount = 0, effort = 0, sinceHard = 0;
  const capLeft = () => i.reviewCap == null || shown < i.reviewCap;
  const fits = (c: PlanCard) => keys.length === 0 ? left > 0 : cardEffort(c) <= left + 0.25;
  const take = (c: PlanCard) => {
    keys.push(c.key);
    const e = cardEffort(c);
    left -= e;
    effort += e;
    if (c.isNew) newShown++; else shown++;
    if (isHard(c)) { hardCount++; sinceHard = 0; } else sinceHard++;
  };
  for (;;) {
    const hardRoom = hardCount + 1 <= Math.max(MIN_HARD, Math.floor((keys.length + 1) * HARD_SHARE));
    const nextHard = learning[0];
    const hardOk = nextHard && hardRoom && (nextHard.isNew || capLeft()) && fits(nextHard);
    // Two easy, then a hard one; with no easy left, hard ones only within the quota.
    if (hardOk && (sinceHard >= 2 || easy.length === 0)) { take(learning.shift()!); continue; }
    if (easy.length && capLeft() && fits(easy[0])) { take(easy.shift()!); continue; }
    if (hardOk) { take(learning.shift()!); continue; }
    break;
  }
  const waitingCards = [...easy, ...hard.filter((c) => learning.includes(c))];
  const waitingEffort = waitingCards.reduce((n, c) => n + cardEffort(c), 0);
  return {
    keys,
    shown,
    waiting: waitingCards.length,
    // Each later day also has its own reviews coming due: about half a day's
    // budget goes to the backlog.
    spreadDays: waitingCards.length ? Math.max(1, Math.ceil(waitingEffort / (i.budget * 0.5))) : 0,
    effort,
    newShown,
  };
}
