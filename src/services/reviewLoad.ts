// Daily review load: each deck's effort budget, today's effort, whether new
// cards are sticking, and welcome-back — from synced data, so every device
// agrees (docs/review-load.md; rules in dailyLoad.ts).
//
// The budget and the sticking rate come from the learner's own review logs
// (srs_review_log, kanji_review_log); days away from progress_activity
// (database/37, 45). Effort spent on this device since the last fetch is added
// on top until the next one. Refreshed at start-up and on return to the app.

import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { supabase, sessionUserId } from './supabase';
import { localDay } from './activity';
import { send } from './outbox';
import {
  BUDGET, calibrateBudget, cardEffort, daysAway, lastReturn, newCardRate, planSession, welcomeBackOn,
  type DeckKind, type LoggedCard, type Plan, type PlanCard,
} from './dailyLoad';

const DEV_MODE = import.meta.env.VITE_DEV_MODE === 'true';
/** Days of review history the budget is calibrated from. */
const HISTORY_DAYS = 28;
/** Days of young-card reviews the sticking rate looks at. */
const STICKING_DAYS = 14;
/** Below this stability (days) a reviewed card is young (dailyLoad.newCardRate). */
const YOUNG_DAYS = 2;

type Counts = Record<DeckKind, number>;

interface ReviewLoadState {
  /** Local day `serverSpent` and `localSpent` are for. */
  day: string | null;
  /** Each deck's daily effort budget, calibrated from the logs; null until fetched. */
  budget: Record<DeckKind, number | null>;
  /** Young word cards' recent reviews: pass rate and how many (null rate until fetched). */
  young: { pass: number | null; n: number };
  /** Last day before today with any activity, from the server. */
  lastActive: string | null;
  /** The last day before today the learner came back after a break (dailyLoad.lastReturn). */
  returnedOn: string | null;
  /** Effort spent today per deck, from the server's logs when last fetched. */
  serverSpent: Counts;
  /** Effort spent on this device since that fetch. */
  localSpent: Counts;
  /** Review caps the learner set themselves (Settings); null = Auto (the budget alone). */
  limits: Record<DeckKind, number | null>;
  /** Reviews counted against a learner's cap today (cards, not effort), server + local. */
  reviewedToday: Counts;
  /** The open welcome-back period per deck (its log row id), for logging its end. */
  welcome: Record<DeckKind, string | null>;
  /**
   * When today's tally went unchecked (the app opened or came back), or null once
   * a refresh since then has finished. Not saved: every launch starts unchecked.
   */
  uncheckedSince: number | null;
  setLimit: (kind: DeckKind, n: number | null) => void;
  /** A flashcard grade on this device (first grades only; repeats are practice), with its effort. */
  countReview: (kind: DeckKind, effort: number) => void;
}

const zero: Counts = { words: 0, kanji: 0 };

export const useReviewLoadStore = create<ReviewLoadState>()(
  persist(
    (set, get) => ({
      day: null,
      budget: { words: null, kanji: null },
      young: { pass: null, n: 0 },
      lastActive: null,
      returnedOn: null,
      serverSpent: { ...zero },
      localSpent: { ...zero },
      limits: { words: null, kanji: null },
      reviewedToday: { ...zero },
      welcome: { words: null, kanji: null },
      uncheckedSince: Date.now(),
      setLimit: (kind, n) => set({ limits: { ...get().limits, [kind]: n == null ? null : Math.max(0, Math.min(500, Math.round(n))) } }),
      countReview: (kind, effort) => {
        const today = localDay();
        const s = get();
        const fresh = s.day !== today;
        const local = fresh ? { ...zero } : s.localSpent;
        const reviewed = fresh ? { ...zero } : s.reviewedToday;
        set({
          day: today,
          ...(fresh ? { serverSpent: { ...zero } } : {}),
          localSpent: { ...local, [kind]: local[kind] + effort },
          reviewedToday: { ...reviewed, [kind]: reviewed[kind] + 1 },
        });
      },
    }),
    {
      name: 'yugen-review-load',
      // 2: effort budgets replaced the count limit from the median day (Dec 16).
      version: 2,
      migrate: (old) => {
        const o = (old ?? {}) as Partial<ReviewLoadState>;
        return { limits: o.limits ?? { words: null, kanji: null }, welcome: o.welcome ?? { words: null, kanji: null } } as ReviewLoadState;
      },
      storage: createJSONStorage(() => ({
        getItem: (name) => { try { return localStorage.getItem(name); } catch { return null; } },
        setItem: (name, value) => { try { localStorage.setItem(name, value); } catch { /* ignore */ } },
        removeItem: (name) => { try { localStorage.removeItem(name); } catch { /* ignore */ } },
      })),
      partialize: (s) => ({
        day: s.day, budget: s.budget, young: s.young, lastActive: s.lastActive, returnedOn: s.returnedOn,
        serverSpent: s.serverSpent, localSpent: s.localSpent, limits: s.limits, reviewedToday: s.reviewedToday,
        welcome: s.welcome,
      }),
    },
  ),
);

interface ActivityDay { day: string; cards: number; kanji: number; app: number; lookups: number; opened: number }

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Fetch the budgets, today's effort, the sticking rate and days away. Keeps the last copy on failure (and throws). */
export async function refreshReviewLoad(): Promise<void> {
  if (DEV_MODE) { useReviewLoadStore.setState({ uncheckedSince: null }); return; }
  // Tried: counts stop waiting on it even when it failed (the last copy stands).
  try { await fetchReviewLoad(); } finally { useReviewLoadStore.setState({ uncheckedSince: null }); }
}

/** FSRS-4.5 recall at grading time, as srs.recallChance (the log has stability and elapsed days). */
const loggedRecall = (stability: number | null, elapsed: number | null): number | null =>
  stability != null && stability > 0 ? Math.pow(1 + (19 / 81) * ((elapsed ?? 0) / stability), -0.5) : null;

/** All rows of a query since `since`, a page at a time (PostgREST returns at most 1000). */
async function since<T>(table: string, cols: string, from: string, filter?: (q: any) => any): Promise<T[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: T[] = [];
  for (let at = 0; ; at += 1000) {
    let q = supabase.from(table).select(cols).gte('reviewed_at', from).order('reviewed_at').range(at, at + 999);
    if (filter) q = filter(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table} fetch failed: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) return out;
  }
}

async function fetchReviewLoad(): Promise<void> {
  const today = localDay();
  const from = new Date();
  from.setDate(from.getDate() - HISTORY_DAYS);
  from.setHours(0, 0, 0, 0);
  type WordLog = { rating: number; stability_before: number | null; elapsed_days: number | null; reviewed_at: string };
  type KanjiLog = { rating: number; reviewed_at: string };
  const [activity, words, kanji] = await Promise.all([
    supabase.rpc('progress_activity', { p_from: isoDay(from), p_tz: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    since<WordLog>('srs_review_log', 'rating, stability_before, elapsed_days, reviewed_at', from.toISOString(), (q) => q.eq('source', 'flashcard')),
    since<KanjiLog>('kanji_review_log', 'rating, reviewed_at', from.toISOString()),
  ]);
  // A failed fetch keeps the last copy, and fails the sync step so it's reported.
  if (activity.error) throw new Error(`activity fetch failed: ${activity.error.message}`);

  const dayOf = (iso: string) => isoDay(new Date(iso));
  const byDay = (cards: { day: string; card: LoggedCard }[]) => {
    const m = new Map<string, LoggedCard[]>();
    for (const c of cards) (m.get(c.day) ?? m.set(c.day, []).get(c.day)!).push(c.card);
    return m;
  };
  const wordCards = words.map((r) => {
    const predicted = loggedRecall(r.stability_before, r.elapsed_days);
    return { day: dayOf(r.reviewed_at), card: { predicted, passed: r.rating > 1, effort: cardEffort({ recall: predicted ?? 0, isNew: predicted == null }) } };
  });
  // Kanji logs carry no prior stability: effort from the grade (a miss took longest).
  const kanjiCards = kanji.map((r) => ({
    day: dayOf(r.reviewed_at), card: { predicted: null, passed: r.rating > 1, effort: r.rating === 1 ? 3 : r.rating === 2 ? 2 : 1 },
  }));
  const wordDays = byDay(wordCards);
  const kanjiDays = byDay(kanjiCards);
  const past = (m: Map<string, LoggedCard[]>) => [...m.keys()].filter((d) => d < today).sort().map((d) => m.get(d)!);
  const spent = (m: Map<string, LoggedCard[]>) => (m.get(today) ?? []).reduce((n, c) => n + c.effort, 0);

  const stickFrom = Date.now() - STICKING_DAYS * 86_400_000;
  const young = words.filter((r) => r.stability_before != null && r.stability_before > 0 && r.stability_before < YOUNG_DAYS
    && Date.parse(r.reviewed_at) >= stickFrom);

  const days = (((activity.data ?? {}) as { days?: ActivityDay[] }).days ?? []).slice().sort((a, b) => a.day.localeCompare(b.day));
  const active = days.filter((d) => d.day < today).filter((d) => d.app >= 60 || d.cards + d.kanji + d.lookups + d.opened > 0);
  useReviewLoadStore.setState({
    day: today,
    budget: { words: calibrateBudget('words', past(wordDays)), kanji: calibrateBudget('kanji', past(kanjiDays)) },
    young: { pass: young.length ? young.filter((r) => r.rating > 1).length / young.length : null, n: young.length },
    lastActive: active.length ? active[active.length - 1].day : null,
    returnedOn: lastReturn(active.map((d) => d.day)),
    serverSpent: { words: spent(wordDays), kanji: spent(kanjiDays) },
    localSpent: { ...zero },
    reviewedToday: { words: wordDays.get(today)?.length ?? 0, kanji: kanjiDays.get(today)?.length ?? 0 },
  });
}

/**
 * Today's tally may be out of date: the app is back after a while away, so the
 * other device may have reviewed meanwhile. A count that depends on it waits.
 */
export function markReviewLoadUnchecked(): void {
  useReviewLoadStore.setState({ uncheckedSince: Date.now() });
}

/** How long a count waits for the tally before showing this device's copy. */
const TALLY_WAIT_MS = 8_000;

/**
 * Whether a count that depends on today's tally can show yet: it was refreshed
 * since the app opened or came back, or TALLY_WAIT_MS passed (a slow server
 * shouldn't leave the count blank). Re-renders when the wait runs out.
 */
export function useTallyReady(): boolean {
  const since = useReviewLoadStore((s) => s.uncheckedSince);
  const [, tick] = useState(0);
  const left = since == null ? 0 : TALLY_WAIT_MS - (Date.now() - since);
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => tick((n) => n + 1), left);
    return () => clearTimeout(t);
  }, [since, left > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  return left <= 0;
}

/** The deck's daily effort budget as it stands. */
export function budgetFor(kind: DeckKind): number {
  return useReviewLoadStore.getState().budget[kind] ?? BUDGET[kind].start;
}

function today(kind: DeckKind) {
  const s = useReviewLoadStore.getState();
  const day = localDay();
  const fresh = s.day === day;
  return {
    s, day,
    spent: fresh ? s.serverSpent[kind] + s.localSpent[kind] : 0,
    reviewed: fresh ? s.reviewedToday[kind] : 0,
    away: daysAway(s.lastActive, day),
    // daysAway counts the days between, so +1: back yesterday → 1.
    returnedDaysAgo: s.returnedOn ? (daysAway(s.returnedOn, day) ?? -1) + 1 : null,
  };
}

/** Welcome-back for a deck with these reviews due: back from a break, with more than a day's work. */
export function welcomeBackFor(kind: DeckKind, reviews: PlanCard[]): boolean {
  const t = today(kind);
  const backlog = reviews.reduce((n, c) => n + cardEffort(c), 0);
  return welcomeBackOn(t.away, t.returnedDaysAgo, backlog, budgetFor(kind));
}

export interface DeckPlan extends Plan {
  welcomeBack: boolean;
  /** The count depends on today's tally (something waits, or a cap or welcome-back applies). */
  limited: boolean;
}

/** Today's session for a deck: due reviews and today's new cards, within the budget (dailyLoad.planSession). */
export function planDeck(kind: DeckKind, reviews: PlanCard[], news: PlanCard[]): DeckPlan {
  const t = today(kind);
  const welcomeBack = welcomeBackFor(kind, reviews);
  const cap = t.s.limits[kind];
  const plan = planSession({
    reviews, news, budget: budgetFor(kind), spentToday: t.spent, welcomeBack,
    reviewCap: cap == null ? null : Math.max(0, cap - t.reviewed),
  });
  return { ...plan, welcomeBack, limited: plan.waiting > 0 || welcomeBack || cap != null };
}

/**
 * Words to promote today (the intake cap): the learner's setting, scaled by
 * whether recent new cards are sticking (dailyLoad.newCardRate); none in
 * welcome-back. `room`: nothing is waiting in the deck.
 */
export function newWordsToday(setting: number, room: boolean, welcomeBack: boolean): number {
  if (welcomeBack) return 0;
  const { young } = useReviewLoadStore.getState();
  return newCardRate(setting, young.pass, young.n, room);
}

/**
 * Log welcome-back periods (database/49_review_comebacks.sql): a row when one
 * starts, its end when the backlog fits a day again. Called after the start-up
 * and return syncs with each deck's due reviews.
 */
export async function noteWelcomeBack(kind: DeckKind, reviews: PlanCard[]): Promise<void> {
  if (DEV_MODE) return;
  const uid = await sessionUserId();
  if (!uid) return;
  const s = useReviewLoadStore.getState();
  const on = welcomeBackFor(kind, reviews);
  const open = s.welcome[kind];
  if (on && !open) {
    const id = crypto.randomUUID();
    useReviewLoadStore.setState({ welcome: { ...s.welcome, [kind]: id } });
    const { error } = await send({ t: 'insert', table: 'review_comebacks', row: {
      id, user_id: uid, deck: kind, backlog: reviews.length, daily_limit: budgetFor(kind),
      away_days: daysAway(s.lastActive, localDay()),
    } });
    if (error) console.warn('[review-load] welcome-back log failed:', error.message);
  } else if (!on && open) {
    useReviewLoadStore.setState({ welcome: { ...s.welcome, [kind]: null } });
    const { error } = await send({ t: 'update', table: 'review_comebacks',
      patch: { ended_at: new Date().toISOString(), backlog_left: reviews.length }, match: { id: open } });
    if (error) console.warn('[review-load] welcome-back log failed:', error.message);
  }
}
