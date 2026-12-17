// Daily review load: the learner's pace and today's tally, from synced data
// (docs/welcome-back-reviews.md; rules in comeback.ts).
//
// Pace and "reviewed today" come from progress_activity (database/37, 45), which
// counts the flashcard review logs on the server, so every device agrees. Grades
// made on this device since the last fetch are added on top until the next one.
// Refreshed at start-up and on return to the app (App.tsx).

import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { supabase, sessionUserId } from './supabase';
import { localDay } from './activity';
import { send } from './outbox';
import { dailyLimit, daysAway, lastReturn, reviewLoad, usualPace, type DeckKind, type Load } from './comeback';

const DEV_MODE = import.meta.env.VITE_DEV_MODE === 'true';
/** Days of history fetched for the pace (PACE_DAYS active days usually fit). */
const HISTORY_DAYS = 28;

type Counts = Record<DeckKind, number>;

interface ReviewLoadState {
  /** Local day `serverToday` and `localToday` are for. */
  day: string | null;
  pace: Record<DeckKind, number | null>;
  /** Last day before today with any activity, from the server. */
  lastActive: string | null;
  /** The last day before today the learner came back after a break (comeback.ts lastReturn). */
  returnedOn: string | null;
  serverToday: Counts;
  localToday: Counts;
  /** The learner's own daily limits; null = Auto (from their pace). */
  limits: Record<DeckKind, number | null>;
  /** The open welcome-back period per deck (its log row id), for logging its end. */
  welcome: Record<DeckKind, string | null>;
  /**
   * When today's tally went unchecked (the app opened or came back), or null once
   * a refresh since then has finished. Not saved: every launch starts unchecked.
   */
  uncheckedSince: number | null;
  setLimit: (kind: DeckKind, n: number | null) => void;
  /** A flashcard grade on this device (first grades only; repeats are practice). */
  countReview: (kind: DeckKind) => void;
}

const zero: Counts = { words: 0, kanji: 0 };

export const useReviewLoadStore = create<ReviewLoadState>()(
  persist(
    (set, get) => ({
      day: null,
      pace: { words: null, kanji: null },
      lastActive: null,
      returnedOn: null,
      serverToday: { ...zero },
      localToday: { ...zero },
      limits: { words: null, kanji: null },
      welcome: { words: null, kanji: null },
      uncheckedSince: Date.now(),
      setLimit: (kind, n) => set({ limits: { ...get().limits, [kind]: n == null ? null : Math.max(0, Math.min(500, Math.round(n))) } }),
      countReview: (kind) => {
        const today = localDay();
        const s = get();
        const fresh = s.day !== today;
        const local = fresh ? { ...zero } : s.localToday;
        set({
          day: today,
          ...(fresh ? { serverToday: { ...zero } } : {}),
          localToday: { ...local, [kind]: local[kind] + 1 },
        });
      },
    }),
    {
      name: 'yugen-review-load',
      version: 1,
      storage: createJSONStorage(() => ({
        getItem: (name) => { try { return localStorage.getItem(name); } catch { return null; } },
        setItem: (name, value) => { try { localStorage.setItem(name, value); } catch { /* ignore */ } },
        removeItem: (name) => { try { localStorage.removeItem(name); } catch { /* ignore */ } },
      })),
      partialize: (s) => ({
        day: s.day, pace: s.pace, lastActive: s.lastActive, returnedOn: s.returnedOn, serverToday: s.serverToday,
        localToday: s.localToday, limits: s.limits, welcome: s.welcome,
      }),
    },
  ),
);

interface ActivityDay { day: string; cards: number; kanji: number; app: number; lookups: number; opened: number }

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Fetch the pace, last active day and today's server tally. Keeps the last copy on failure (and throws). */
export async function refreshReviewLoad(): Promise<void> {
  if (DEV_MODE) { useReviewLoadStore.setState({ uncheckedSince: null }); return; }
  // Tried: counts stop waiting on it even when it failed (the last copy stands).
  try { await fetchReviewLoad(); } finally { useReviewLoadStore.setState({ uncheckedSince: null }); }
}

async function fetchReviewLoad(): Promise<void> {
  const today = localDay();
  const from = new Date();
  from.setDate(from.getDate() - HISTORY_DAYS);
  const { data, error } = await supabase.rpc('progress_activity', {
    p_from: isoDay(from), p_tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  // A failed fetch keeps the last copy, and fails the sync step so it's reported.
  if (error) throw new Error(`activity fetch failed: ${error.message}`);
  if (!data) return;
  const days = ((data as { days?: ActivityDay[] }).days ?? []).slice().sort((a, b) => a.day.localeCompare(b.day));
  const before = days.filter((d) => d.day < today);
  const todayRow = days.find((d) => d.day === today);
  const active = before.filter((d) => d.app >= 60 || d.cards + d.kanji + d.lookups + d.opened > 0);
  useReviewLoadStore.setState({
    day: today,
    pace: { words: usualPace(before.map((d) => d.cards)), kanji: usualPace(before.map((d) => d.kanji)) },
    lastActive: active.length ? active[active.length - 1].day : null,
    returnedOn: lastReturn(active.map((d) => d.day)),
    serverToday: { words: todayRow?.cards ?? 0, kanji: todayRow?.kanji ?? 0 },
    localToday: { ...zero },
  });
}

/**
 * Today's tally may be out of date: the app is back after a while away, so the
 * other device may have reviewed meanwhile. A limit's count waits for the refresh.
 */
export function markReviewLoadUnchecked(): void {
  useReviewLoadStore.setState({ uncheckedSince: Date.now() });
}

/** How long a count waits for the tally before showing this device's copy. */
const TALLY_WAIT_MS = 8_000;

/**
 * Whether a count under a limit can show yet: today's tally was refreshed since
 * the app opened or came back, or TALLY_WAIT_MS passed (a slow server shouldn't
 * leave the count blank). Re-renders when the wait runs out.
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

/** The deck's daily limit as it stands (the learner's own, else from their pace). */
export function limitFor(kind: DeckKind): number {
  const s = useReviewLoadStore.getState();
  return dailyLimit(kind, s.pace[kind], s.limits[kind]);
}

/** Today's load for a deck with `due` reviews waiting. */
export function loadFor(kind: DeckKind, due: number): Load {
  const s = useReviewLoadStore.getState();
  const today = localDay();
  const reviewedToday = s.day === today ? s.serverToday[kind] + s.localToday[kind] : 0;
  return reviewLoad({
    due,
    limit: dailyLimit(kind, s.pace[kind], s.limits[kind]),
    reviewedToday,
    away: daysAway(s.lastActive, today),
    // daysAway counts the days between, so +1: back yesterday → 1.
    returnedDaysAgo: s.returnedOn ? (daysAway(s.returnedOn, today) ?? -1) + 1 : null,
    setByLearner: s.limits[kind] != null,
  });
}

/**
 * Log welcome-back periods (database/49_review_comebacks.sql): a row when one
 * starts, its end when the backlog fits a normal day again. Called after the
 * start-up and return syncs with each deck's current backlog.
 */
export async function noteWelcomeBack(kind: DeckKind, due: number): Promise<void> {
  if (DEV_MODE) return;
  const uid = await sessionUserId();
  if (!uid) return;
  const s = useReviewLoadStore.getState();
  const load = loadFor(kind, due);
  const open = s.welcome[kind];
  if (load.welcomeBack && !open) {
    const id = crypto.randomUUID();
    useReviewLoadStore.setState({ welcome: { ...s.welcome, [kind]: id } });
    const { error } = await send({ t: 'insert', table: 'review_comebacks', row: {
      id, user_id: uid, deck: kind, backlog: due, daily_limit: limitFor(kind),
      away_days: daysAway(s.lastActive, localDay()),
    } });
    if (error) console.warn('[review-load] welcome-back log failed:', error.message);
  } else if (!load.welcomeBack && open) {
    useReviewLoadStore.setState({ welcome: { ...s.welcome, [kind]: null } });
    const { error } = await send({ t: 'update', table: 'review_comebacks',
      patch: { ended_at: new Date().toISOString(), backlog_left: due }, match: { id: open } });
    if (error) console.warn('[review-load] welcome-back log failed:', error.message);
  }
}
