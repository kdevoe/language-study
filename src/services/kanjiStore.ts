// RTK kanji deck state, in its own small persisted store (localStorage key
// `yugen-kanji`) so it never grows the main `yugen-storage` blob. Holds only the
// introduced kanji (726 at import, 2,200 at most); the review history stays in
// Supabase. Selection and seeding logic lives in kanjiDeck.ts, scheduling in srs.ts.
//
// The deck is "on" once it has rows: the Anki import creates them, and from then on
// the daily drip adds `newKanjiPerDay` kanji in Heisig order. The user's RTK level
// (rtkLevel, which steers article rewriting) follows the deck's highest Heisig number.

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { rtkKanjiList } from '../data/rtkKanji';
import { sessionUserId } from './supabase';
import { useAppStore } from './store';
import { recallChance, scheduleKanji, type Rating } from './srs';
import {
  highestHeisig, kanjiSrsState, kanjiToIntroduce, newKanjiProgress, selectKanjiDeck,
  type KanjiCard, type KanjiProgress,
} from './kanjiDeck';
import { planDeck, useReviewLoadStore, type DeckPlan } from './reviewLoad';
import type { PlanCard } from './dailyLoad';
import { fetchKanjiProgressSince, logKanjiReview, upsertKanjiProgress } from './kanjiApi';

interface KanjiState {
  progress: Record<string, KanjiProgress>;
  newKanjiPerDay: number;
  setNewKanjiPerDay: (n: number) => void;
  /** Pull the server rows, merge last-write-wins, push anything newer locally. Throws when the pull fails. */
  sync: (userId: string) => Promise<{ full: boolean; rows: number }>;
  /** A pull is in flight (not persisted): the deck holds its first card until it lands. */
  syncing: boolean;
  /** Where the last pull left off (server synced_at, ms) and when the last full one ran. */
  cursor: { userId: string; ts: number; fullAt: number } | null;
  /** Add today's new kanji (once per calendar day, deck must already exist). */
  introduceDaily: (userId: string | null, now: number) => Promise<void>;
  review: (kanji: string, rating: Rating, thinkMs: number | null, now: number) => void;
}

async function currentUserId(): Promise<string | null> {
  return sessionUserId();
}

// Keep the app-wide RTK level on the deck's frontier (article rewriting reads it).
function syncRtkLevel(progress: Record<string, KanjiProgress>) {
  const level = highestHeisig(Object.values(progress));
  const app = useAppStore.getState();
  if (level > 0 && app.rtkLevel !== level) app.setRtkLevel(level);
}

export const useKanjiStore = create<KanjiState>()(
  persist(
    (set, get) => ({
      progress: {},
      newKanjiPerDay: 3,
      syncing: false,
      cursor: null,
      setNewKanjiPerDay: (n) => set({ newKanjiPerDay: Math.min(20, Math.max(0, Math.round(n))) }),

      sync: async (userId) => {
        // Only what changed since the last pull (database/48), with a full pull
        // once a day: only a full one shows what the server is missing.
        const cursor = get().cursor;
        const full = !cursor || cursor.userId !== userId || Date.now() - cursor.fullAt > 24 * 60 * 60 * 1000;
        set({ syncing: true });
        const pulled = await fetchKanjiProgressSince(userId, full ? null : cursor.ts - 2 * 60 * 1000)
          .finally(() => set({ syncing: false }));
        const local = get().progress;
        const merged: Record<string, KanjiProgress> = full ? {} : { ...local };
        const remote = new Map(pulled.rows.map((r) => [r.kanji, r]));
        for (const r of pulled.rows) merged[r.kanji] = r;
        const push: KanjiProgress[] = [];
        for (const l of Object.values(local)) {
          const r = remote.get(l.kanji);
          // Newer here, or missing on the server (which only a full pull can tell):
          // this device's copy stays and goes up.
          if (r ? l.updatedAt > r.updatedAt : full) {
            merged[l.kanji] = l;
            push.push(l);
          }
        }
        set({
          progress: merged,
          cursor: { userId, ts: Math.max(full ? 0 : cursor!.ts, pulled.cursor ?? 0), fullAt: full ? Date.now() : cursor!.fullAt },
        });
        if (push.length > 0) await upsertKanjiProgress(userId, push);
        syncRtkLevel(merged);
        return { full, rows: pulled.rows.length };
      },

      introduceDaily: async (userId, now) => {
        const progress = get().progress;
        const rows = Object.values(progress);
        if (rows.length === 0) return; // no deck yet (nothing imported)
        // Reviews waiting past today's budget, or welcome-back: no new kanji (tried
        // again on the next sync). New ones already introduced fit in the budget's hard slots.
        const plan = planKanji(now).plan;
        if (plan.welcomeBack || plan.waiting > 0) return;
        // Runs after the SRS sync, whose preference pull may have reset rtkLevel.
        syncRtkLevel(progress);
        const picks = kanjiToIntroduce(rows, rtkKanjiList, get().newKanjiPerDay, now);
        if (picks.length === 0) return;
        const added = picks
          .filter((p) => !progress[p.kanji])
          .map((p) => newKanjiProgress(p.kanji, p.heisigNo, now));
        if (added.length === 0) return;
        const next = { ...progress };
        for (const a of added) next[a.kanji] = a;
        set({ progress: next });
        syncRtkLevel(next);
        if (userId && !useAppStore.getState().sandboxMode) await upsertKanjiProgress(userId, added);
      },

      review: (kanji, rating, thinkMs, now) => {
        if (useAppStore.getState().sandboxMode) return;
        const p = get().progress[kanji];
        if (!p) return;
        const sched = scheduleKanji(kanjiSrsState(p), rating, now);
        const updated: KanjiProgress = {
          ...p,
          stability: sched.stability,
          fsrsDifficulty: sched.fsrsDifficulty,
          dueAt: sched.dueAt,
          lastReviewedAt: now,
          intervalDays: sched.intervalDays,
          reps: sched.reps,
          lapses: sched.lapses,
          status: sched.status,
          updatedAt: now,
        };
        set({ progress: { ...get().progress, [kanji]: updated } });
        useAppStore.getState().recordReview(now);
        // Effort as the server counts it from the log (reviewLoad.ts): a miss took longest.
        useReviewLoadStore.getState().countReview('kanji', rating === 1 ? 3 : rating === 2 ? 2 : 1);
        currentUserId().then((uid) => {
          if (!uid) return;
          upsertKanjiProgress(uid, [updated]);
          logKanjiReview(uid, {
            kanji, rating, intervalDays: sched.intervalDays, stabilityAfter: sched.stability, thinkMs, reviewedAt: now,
          });
        });
      },
    }),
    {
      name: 'yugen-kanji',
      version: 1,
      storage: createJSONStorage(() => ({
        getItem: (name) => {
          try { return localStorage.getItem(name); } catch { return null; }
        },
        setItem: (name, value) => {
          // Quota or blocked storage: the server copy is the source of truth and the
          // next sync restores it, so a failed local write is safe to drop.
          try { localStorage.setItem(name, value); } catch { /* ignore */ }
        },
        removeItem: (name) => {
          try { localStorage.removeItem(name); } catch { /* ignore */ }
        },
      })),
      partialize: (s) => ({ progress: s.progress, newKanjiPerDay: s.newKanjiPerDay, cursor: s.cursor }),
    },
  ),
);

const kanjiRecall = (p: KanjiProgress, now: number) => { const st = kanjiSrsState(p); return st ? recallChance(st, now) : 0; };

/** Today's kanji session and its plan: due reviews and new kanji within the budget (dailyLoad.ts). */
function planKanji(now: number): { cards: KanjiCard[]; plan: DeckPlan; reviews: PlanCard[] } {
  const progress = Object.values(useKanjiStore.getState().progress);
  const out = { plan: null as DeckPlan | null, reviews: [] as PlanCard[] };
  const cards = selectKanjiDeck(progress, now, {
    pick: (reviews, fresh) => {
      out.reviews = reviews.map((p) => ({ key: p.kanji, recall: kanjiRecall(p, now), isNew: false }));
      const plan = planDeck('kanji', out.reviews, fresh.map((p) => ({ key: p.kanji, recall: 0, isNew: true })));
      out.plan = plan;
      const isNew = new Set(fresh.map((p) => p.kanji));
      return plan.keys.map((kanji) => ({ kanji, kind: isNew.has(kanji) ? 'new' : 'review' }));
    },
  });
  return { cards, plan: out.plan!, reviews: out.reviews };
}

/** Kanji reviews due now (the whole backlog), with their recall chances. */
export function kanjiDueReviews(now = Date.now()): PlanCard[] {
  return planKanji(now).reviews;
}

/** Today's plan for the kanji deck: what's shown and waiting, welcome-back. */
export function kanjiLoad(now = Date.now()): DeckPlan {
  return planKanji(now).plan;
}

/** Today's kanji session, from the current progress, within today's budget. */
export function buildKanjiDeck(now = Date.now()): KanjiCard[] {
  return planKanji(now).cards;
}

/** Whether the user has a kanji deck at all (imported or started). */
export function hasKanjiDeck(): boolean {
  return Object.keys(useKanjiStore.getState().progress).length > 0;
}
