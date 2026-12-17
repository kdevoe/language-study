// Daily review load and welcome-back mode — the pure rules (docs/welcome-back-reviews.md).
//
// A daily review limit applies only on the way back from a break, or when the
// learner sets one. Welcome-back mode turns on after 3+ days away with more than
// a day's limit due, and stays on for the days after the return while the backlog
// is still over a day's limit: the limit (about 1.5× their usual day of flashcard reviews,
// within bounds) shows that many, most-likely-remembered first, the rest wait for
// following days, and new cards pause. A limit the learner sets holds every day,
// and new cards wait when the reviews alone fill what's left of it.
//
// On a normal day there's no automatic limit (Dec 16): a backlog trigger and an
// everyday limit of 20 hid 31 of 51 due words from a learner who studies daily.
//
// Pure (no store, network or clock) so it's unit-tested in scripts/test-comeback.mjs.

export type DeckKind = 'words' | 'kanji';

/** Floor, ceiling and the no-history default of each deck's daily review limit. */
export const LIMIT_BOUNDS: Record<DeckKind, { min: number; max: number; fallback: number }> = {
  words: { min: 20, max: 200, fallback: 30 },
  kanji: { min: 15, max: 150, fallback: 20 },
};

/** The limit is this many times the usual day. */
export const PACE_FACTOR = 1.5;
/** Active days the usual pace looks back over. */
export const PACE_DAYS = 14;
/** Fewer active days than this: too little history, use the default. */
export const MIN_ACTIVE_DAYS = 3;
/** Days away (before today) that start welcome-back mode when reviews are waiting. */
export const AWAY_DAYS = 3;

/**
 * The usual day of reviews: the median over the last PACE_DAYS days that had
 * any (oldest first in, zeros ignored). Null with too little history.
 */
export function usualPace(daily: number[]): number | null {
  const active = daily.filter((n) => n > 0).slice(-PACE_DAYS);
  if (active.length < MIN_ACTIVE_DAYS) return null;
  const s = [...active].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The deck's daily review limit: the learner's own setting, else from their pace. */
export function dailyLimit(kind: DeckKind, pace: number | null, setting: number | null = null): number {
  if (setting != null && Number.isFinite(setting)) return Math.max(0, Math.round(setting));
  const b = LIMIT_BOUNDS[kind];
  if (pace == null) return b.fallback;
  return Math.min(b.max, Math.max(b.min, Math.round(pace * PACE_FACTOR)));
}

/** Days after a return from a break that welcome-back can still be on (while the backlog lasts). */
export const RETURN_DAYS = 14;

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

/** Whole days between the last active day before today and today, minus one (yesterday → 0). Null if none known. */
export function daysAway(lastActive: string | null, today: string): number | null {
  if (!lastActive) return null;
  const ms = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${lastActive}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round(ms / 86_400_000) - 1);
}

export interface LoadInput {
  /** Reviews due now in this deck (the whole backlog). */
  due: number;
  limit: number;
  /** Reviews already done today, on every device. */
  reviewedToday: number;
  /** Days away before today (daysAway), null when unknown. */
  away: number | null;
  /** Days since an earlier return from a break (lastReturn), null when none. */
  returnedDaysAgo?: number | null;
  /** The learner set the limit themselves (Settings): it holds every day. */
  setByLearner?: boolean;
}

export interface Load {
  /** Reviews still allowed today; null when no limit applies today. */
  remaining: number | null;
  /** Reviews the session shows now (≤ remaining). */
  shown: number;
  /** Due reviews beyond today's limit, waiting for later days. */
  waiting: number;
  welcomeBack: boolean;
  /** A limit applies today (welcome-back, or the learner's own). */
  limited: boolean;
  /** Leave new cards out (and don't promote or introduce more) today. */
  holdNew: boolean;
}

/** Today's review load for one deck. */
export function reviewLoad(i: LoadInput): Load {
  // Back today after a break, or back recently and the backlog isn't cleared yet.
  const back = (i.away != null && i.away >= AWAY_DAYS)
    || (i.returnedDaysAgo != null && i.returnedDaysAgo <= RETURN_DAYS);
  const welcomeBack = i.due > i.limit && back;
  const limited = welcomeBack || !!i.setByLearner;
  if (!limited) return { remaining: null, shown: i.due, waiting: 0, welcomeBack, limited, holdNew: false };
  const remaining = Math.max(0, i.limit - i.reviewedToday);
  const shown = Math.min(i.due, remaining);
  return {
    remaining,
    shown,
    waiting: i.due - shown,
    welcomeBack,
    limited,
    // Reviews fill what's left of today: a new card now only adds to tomorrow's pile.
    holdNew: welcomeBack || (i.due > 0 && i.due >= remaining),
  };
}
