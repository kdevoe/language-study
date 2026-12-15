// Daily review load and welcome-back mode — the pure rules (docs/welcome-back-reviews.md).
//
// Each deck (words, kanji) gets a daily review limit set from the learner's own
// pace: about 1.5× their usual day of flashcard reviews, within bounds. Reviews
// beyond it wait for following days instead of landing as one pile. Welcome-back
// mode turns on after a break (3+ days away) or when the backlog passes about two
// usual days: reviews come most-likely-remembered first, and new cards pause.
// On any day, new cards also wait when the reviews alone fill what's left of the
// limit, the most common way a deck gets buried.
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
/** A backlog over this many usual days starts welcome-back mode too. */
export const BACKLOG_DAYS = 2;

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
  pace: number | null;
  /** Days away before today (daysAway), null when unknown. */
  away: number | null;
}

export interface Load {
  /** Reviews still allowed today. */
  remaining: number;
  /** Reviews the session shows now (≤ remaining). */
  shown: number;
  /** Due reviews beyond today's limit, waiting for later days. */
  waiting: number;
  welcomeBack: boolean;
  /** Leave new cards out (and don't promote or introduce more) today. */
  holdNew: boolean;
}

/** Today's review load for one deck. */
export function reviewLoad(i: LoadInput): Load {
  const remaining = Math.max(0, i.limit - i.reviewedToday);
  const shown = Math.min(i.due, remaining);
  const usual = i.pace ?? i.limit / PACE_FACTOR;
  const welcomeBack = i.due > i.limit
    && (i.due > BACKLOG_DAYS * usual || (i.away != null && i.away >= AWAY_DAYS));
  return {
    remaining,
    shown,
    waiting: i.due - shown,
    welcomeBack,
    // Reviews fill what's left of today: a new card now only adds to tomorrow's pile.
    holdNew: welcomeBack || (i.due > 0 && i.due >= remaining),
  };
}
