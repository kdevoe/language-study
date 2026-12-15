// Daily review load: the learner's pace and today's tally, from synced data
// (docs/welcome-back-reviews.md; rules in comeback.ts).
//
// Pace and "reviewed today" come from progress_activity (database/37, 45), which
// counts the flashcard review logs on the server, so every device agrees. Grades
// made on this device since the last fetch are added on top until the next one.
// Refreshed at start-up and on return to the app (App.tsx).

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { supabase, sessionUserId } from './supabase';
import { localDay } from './activity';
import { send } from './outbox';
import { dailyLimit, daysAway, reviewLoad, usualPace, type DeckKind, type Load } from './comeback';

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
  serverToday: Counts;
  localToday: Counts;
  /** The learner's own daily limits; null = Auto (from their pace). */
  limits: Record<DeckKind, number | null>;
  /** The open welcome-back period per deck (its log row id), for logging its end. */
  welcome: Record<DeckKind, string | null>;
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
      serverToday: { ...zero },
      localToday: { ...zero },
      limits: { words: null, kanji: null },
      welcome: { words: null, kanji: null },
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
        day: s.day, pace: s.pace, lastActive: s.lastActive, serverToday: s.serverToday,
        localToday: s.localToday, limits: s.limits, welcome: s.welcome,
      }),
    },
  ),
);

interface ActivityDay { day: string; cards: number; kanji: number; app: number; lookups: number; opened: number }

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Fetch the pace, last active day and today's server tally. Keeps the last copy on failure. */
export async function refreshReviewLoad(): Promise<void> {
  if (DEV_MODE) return;
  const today = localDay();
  const from = new Date();
  from.setDate(from.getDate() - HISTORY_DAYS);
  const { data, error } = await supabase.rpc('progress_activity', {
    p_from: isoDay(from), p_tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  if (error || !data) {
    if (error) console.warn('[review-load] activity fetch failed:', error.message);
    return;
  }
  const days = ((data as { days?: ActivityDay[] }).days ?? []).slice().sort((a, b) => a.day.localeCompare(b.day));
  const before = days.filter((d) => d.day < today);
  const todayRow = days.find((d) => d.day === today);
  const active = before.filter((d) => d.app >= 60 || d.cards + d.kanji + d.lookups + d.opened > 0);
  useReviewLoadStore.setState({
    day: today,
    pace: { words: usualPace(before.map((d) => d.cards)), kanji: usualPace(before.map((d) => d.kanji)) },
    lastActive: active.length ? active[active.length - 1].day : null,
    serverToday: { words: todayRow?.cards ?? 0, kanji: todayRow?.kanji ?? 0 },
    localToday: { ...zero },
  });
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
    pace: s.pace[kind],
    away: daysAway(s.lastActive, today),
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
