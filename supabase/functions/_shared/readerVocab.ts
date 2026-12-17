// The reader's vocabulary, as the generators see it (docs/vocab-palette-redesign.md).
// Shared by process-article (articles) and generate-song (songs), so a song is
// held to the same level as an article:
//   • buildLexicon — the reader's full KNOWN list (confirmed-easy SRS words, then
//     assumed-known N5/N4 minus anything they graded medium/hard), injected whole
//     as the ALLOWED LIST: the list IS the level.
//   • pickReviewWords — a few struggling words in their pre-due window (or
//     overdue), most urgent first, to slip in where they fit: reading or hearing
//     one in context reinforces it before it becomes a flashcard.
// Katakana-only surfaces are left out of both: loanwords read for free.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { LEARNING_DAYS, LEECH_LAPSES, LEECH_STABILITY, MATURE_DAYS, READING_GRACE_MAX, READING_LEAD_DAYS, forTutor, placementsFor, type Stage } from './wordStage.ts';

export const KATAKANA_ONLY_RE = /^[ァ-ヶヽヾー・゠]+$/;
// Prompt-size safety cap (~4k surfaces ≈ ~9k tokens) — known-first order means the
// cap drops assumed-known tail words, never confirmed-easy ones.
export const LEXICON_MAX_WORDS = 4000;
// Below this the list can't carry a text — callers fall back to their own pipeline.
export const LEXICON_MIN_WORDS = 300;

// Page past supabase's 1000-row response cap (unranged .select() silently truncates).
export async function fetchAllRows<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  const SIZE = 1000;
  for (let from = 0; ; from += SIZE) {
    const { data, error } = await page(from, from + SIZE - 1);
    if (error) throw error;
    out.push(...(data ?? []));
    if ((data ?? []).length < SIZE) break;
  }
  return out;
}

export type EmbeddedEntry = { id: string; jmdict_kanji: { text: string; common: boolean }[]; jmdict_kana: { text: string; common: boolean }[] };

// Preferred display surface for an entry: common kanji > common kana > any kanji
// > any kana. Preferring a common KANA reading over a non-common kanji form keeps
// words whose only kanji spelling is rare (その's 其の, とても's 迚も) in kana,
// instead of feeding an unnatural surface into the vocab palette.
export function pickSurface(e: EmbeddedEntry): string | null {
  const commonOf = (rows: { text: string; common: boolean }[]) =>
    rows.find((r) => r.common)?.text ?? null;
  const anyOf = (rows: { text: string; common: boolean }[]) => rows[0]?.text ?? null;
  return (
    commonOf(e.jmdict_kanji ?? []) ??
    commonOf(e.jmdict_kana ?? []) ??
    anyOf(e.jmdict_kanji ?? []) ??
    anyOf(e.jmdict_kana ?? [])
  );
}

// The lexicon build reads ~1.4k dictionary entries with their spellings plus
// every progress row. When two articles processed in the same second it often
// failed, and the article silently fell back to the looser cluster prompt: 19 of
// 62 articles read in October 2026, at ~14 unknown words each (N2/N1 included)
// against ~4 with the lexicon. So: one shared build per user for a few minutes
// (concurrent calls wait on the same promise), and retries before giving up.
//
// The build also sat on every tapped article's path (seconds on the Nano
// instance, longer when it was busy). So the result is kept per user in
// reader_lexicon (database/47): daily-prep rebuilds it overnight, and a generator
// uses the stored copy for up to a day, minus whatever the learner has graded
// medium/hard since (one small query), so a word they now struggle with never
// stays allowed. A word graded easy since joins at the next rebuild. No stored
// copy (or a stale one) means a live build, which is then stored.
const LEXICON_TTL_MS = 10 * 60_000;
const LEXICON_STORED_TTL_MS = 26 * 3600_000; // daily-prep's nightly rebuild, plus slack
const LEXICON_RETRY_MS = [1000, 3000];
const lexiconCache = new Map<string, { at: number; words: Promise<string[]> }>();

/** [entry id, surface], known-first: the stored form, so later gradings can be subtracted. */
type LexiconEntry = [string, string];

/** The reader's known lexicon, known-first: cached per user, retried. Throws if every attempt fails. */
export function buildLexicon(supabase: SupabaseClient, userId: string): Promise<string[]> {
  const hit = lexiconCache.get(userId);
  if (hit && Date.now() - hit.at < LEXICON_TTL_MS) return hit.words;
  const words = (async () => {
    const stored = await storedLexicon(supabase, userId).catch((e) => {
      console.warn('[lexicon] stored copy unavailable, building:', e instanceof Error ? e.message : JSON.stringify(e));
      return null;
    });
    if (stored) return stored;
    return (await rebuildLexicon(supabase, userId)).map(([, w]) => w);
  })();
  lexiconCache.set(userId, { at: Date.now(), words });
  words.catch(() => { if (lexiconCache.get(userId)?.words === words) lexiconCache.delete(userId); });
  return words;
}

/** Build the lexicon live (retried) and store it. daily-prep calls this overnight. */
export async function rebuildLexicon(supabase: SupabaseClient, userId: string): Promise<LexiconEntry[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      const entries = await buildLexiconOnce(supabase, userId);
      const { error } = await supabase.from('reader_lexicon')
        .upsert({ user_id: userId, entries, built_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (error) console.warn('[lexicon] store failed (continuing):', error.message);
      return entries;
    } catch (e) {
      if (attempt >= LEXICON_RETRY_MS.length) throw e;
      console.warn(`[lexicon] build attempt ${attempt + 1} failed, retrying:`, e instanceof Error ? e.message : JSON.stringify(e));
      await new Promise((r) => setTimeout(r, LEXICON_RETRY_MS[attempt]));
    }
  }
}

/** The stored lexicon minus words now graded medium/hard; null when missing or stale. */
async function storedLexicon(supabase: SupabaseClient, userId: string): Promise<string[] | null> {
  const { data, error } = await supabase.from('reader_lexicon')
    .select('entries, built_at').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  const entries = data?.entries as LexiconEntry[] | undefined;
  if (!Array.isArray(entries) || !entries.length) return null;
  if (Date.now() - new Date(data!.built_at).getTime() > LEXICON_STORED_TTL_MS) return null;
  const struggling = new Set((await fetchAllRows<{ word_id: string }>((from, to) =>
    supabase.from('user_word_progress').select('word_id').eq('user_id', userId)
      .in('mastery_level', ['medium', 'hard']).range(from, to))).map((r) => r.word_id));
  return entries.filter(([id]) => !struggling.has(id)).map(([, w]) => w);
}

/** One build of the lexicon. Throws on a query error. */
async function buildLexiconOnce(supabase: SupabaseClient, userId: string): Promise<LexiconEntry[]> {
  const [srsRows, n54Entries] = await Promise.all([
    fetchAllRows<{ word_id: string; mastery_level: string }>((from, to) =>
      supabase.from('user_word_progress').select('word_id, mastery_level').eq('user_id', userId).range(from, to)),
    fetchAllRows<EmbeddedEntry>((from, to) =>
      supabase.from('jmdict_entries').select('id, jmdict_kanji(text, common), jmdict_kana(text, common)').gte('jlpt_level', 4).range(from, to)),
  ]);
  const struggling = new Set(srsRows.filter((r) => r.mastery_level === 'medium' || r.mastery_level === 'hard').map((r) => r.word_id));
  const easyIds = srsRows.filter((r) => r.mastery_level === 'easy').map((r) => r.word_id);
  // Surfaces for confirmed-easy words above N4 (not covered by the N5/N4 fetch).
  const n54ById = new Map(n54Entries.map((e) => [e.id, e]));
  const missingEasy = easyIds.filter((id) => !n54ById.has(id));
  const easyById = new Map<string, EmbeddedEntry>();
  for (let i = 0; i < missingEasy.length; i += 200) {
    const { data, error } = await supabase
      .from('jmdict_entries')
      .select('id, jmdict_kanji(text, common), jmdict_kana(text, common)')
      .in('id', missingEasy.slice(i, i + 200));
    if (error) throw error;   // a silently missing batch made a short, wrong list
    for (const e of (data ?? []) as EmbeddedEntry[]) easyById.set(e.id, e);
  }
  // Known-first order: confirmed-easy leads, then assumed-known N5/N4 — minus words
  // the reader actually graded medium/hard (their own evidence beats the JLPT tag).
  const ordered = [
    ...easyIds.map((id) => easyById.get(id) ?? n54ById.get(id)),
    ...n54Entries.filter((e) => !struggling.has(e.id)),
  ];
  const out: LexiconEntry[] = [];
  const seen = new Set<string>();
  for (const e of ordered) {
    if (!e) continue;
    const s = pickSurface(e);
    if (!s || seen.has(s) || KATAKANA_ONLY_RE.test(s)) continue;
    seen.add(s);
    out.push([String(e.id), s]);
    if (out.length >= LEXICON_MAX_WORDS) break;
  }
  return out;
}

export interface ReviewWord {
  entryId: string;
  word: string;
}

/**
 * TARGET words (docs/intake-v2-spec.md, Change 4): the learner's newest flashcards —
 * promoted in the last week and still early (≤ 3 reps) — newest first. An article
 * that uses a couple of them, glossed, puts this week's new cards in context, so
 * reading and the deck reinforce each other. (Easy-refunded cards lose their
 * promoted_at stamp, so already-known words never come back as targets.)
 */
export async function pickTargetWords(supabase: SupabaseClient, userId: string, limit = 8): Promise<ReviewWord[]> {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const { data: rows, error } = await supabase.from('user_word_progress')
    .select('word_id, promoted_at')
    .eq('user_id', userId).eq('intake_status', 'active')
    .gte('promoted_at', since).lte('reps', 3)
    .order('promoted_at', { ascending: false }).limit(limit * 2);
  if (error) throw error;
  const ids = ((rows ?? []) as { word_id: string }[]).map((r) => r.word_id);
  if (!ids.length) return [];
  const { data: entries, error: e2 } = await supabase
    .from('jmdict_entries').select('id, jmdict_kanji(text, common), jmdict_kana(text, common)').in('id', ids);
  if (e2) throw e2;
  const surface = new Map(((entries ?? []) as EmbeddedEntry[]).map((e) => [e.id, pickSurface(e)]));
  const out: ReviewWord[] = [];
  for (const id of ids) {
    const word = surface.get(id);
    if (!word || KATAKANA_ONLY_RE.test(word)) continue;
    out.push({ entryId: id, word });
    if (out.length >= limit) break;
  }
  return out;
}

export interface PlacedWord extends ReviewWord {
  stage: Stage;
  /** Explain it in a yugen-box when used: a leech, which meeting bare hasn't fixed. */
  gloss: boolean;
}

/**
 * Words to place in reading (docs/word-routing.md, wordStage.ts), most needed
 * first: leeches in context (glossed), learning words, and maintained words in
 * their reading window — the ones whose review reading takes over from the deck.
 * Articles, long reads and songs draw their review words from this.
 */
export async function pickPlacements(supabase: SupabaseClient, userId: string, limit: number): Promise<PlacedWord[]> {
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  const DAY = 86_400_000;
  // A superset of every placeable word; placementsFor decides. Learning: few reps, still young.
  // Leech: lapsed and weak. Maintained: due from the lead to the longest grace.
  const { data: rows, error } = await supabase.from('user_word_progress')
    .select('word_id, intake_status, stability, reps, lapses, due_at, last_reviewed_at')
    .eq('user_id', userId)
    // One filter: (studied) AND (placeable). Studied = active, or a legacy row
    // with a schedule; a queued word has no stability and would flood the pull.
    .or(`and(or(intake_status.eq.active,and(intake_status.is.null,stability.not.is.null)),or(${[
      `and(reps.lte.3,or(stability.is.null,stability.lt.${LEARNING_DAYS}))`,
      `and(lapses.gte.${LEECH_LAPSES},stability.lt.${LEECH_STABILITY})`,
      `and(stability.gte.${MATURE_DAYS},due_at.gte."${iso(now - READING_GRACE_MAX * DAY)}",due_at.lte."${iso(now + READING_LEAD_DAYS * DAY)}")`,
    ].join(',')}))`)
    .limit(600);
  if (error) throw error;
  type Row = {
    word_id: string; intake_status: 'queued' | 'active' | null; stability: number | null; reps: number | null;
    lapses: number | null; due_at: string | null; last_reviewed_at: string | null;
  };
  const ms = (t: string | null) => (t ? Date.parse(t) : null);
  // Over-pick: katakana-only words and words without a surface drop out below.
  const picked = placementsFor((rows ?? []) as Row[], (r) => ({
    intakeStatus: r.intake_status, stability: r.stability, reps: r.reps, lapses: r.lapses,
    dueAt: ms(r.due_at), lastReviewedAt: ms(r.last_reviewed_at),
  }), now, limit + 12);
  const ids = picked.map((p) => p.item.word_id);
  if (!ids.length) return [];
  const { data: entries, error: e2 } = await supabase
    .from('jmdict_entries').select('id, jmdict_kanji(text, common), jmdict_kana(text, common)').in('id', ids);
  if (e2) throw e2;
  const surface = new Map(((entries ?? []) as EmbeddedEntry[]).map((e) => [e.id, pickSurface(e)]));
  const out: PlacedWord[] = [];
  for (const p of picked) {
    const word = surface.get(p.item.word_id);
    if (!word || KATAKANA_ONLY_RE.test(word)) continue;
    out.push({ entryId: p.item.word_id, word, stage: p.stage, gloss: p.gloss });
    if (out.length >= limit) break;
  }
  return out;
}

/** Which of the placed words a generated piece actually used (for metadata, to learn what placement does). */
export function placedUsed(placed: { entryId: string; word: string }[], text: string): string[] {
  return placed.filter((p) => text.includes(p.word)).map((p) => p.entryId);
}

/**
 * Words ハルカ can use with the learner (wordStage.forTutor): consolidating words —
 * past the first days, not yet solid, where using a word and hearing it used helps
 * most — and leeches in context. Soonest due first.
 */
export async function pickTutorWords(supabase: SupabaseClient, userId: string, limit: number): Promise<ReviewWord[]> {
  const now = Date.now();
  const { data: rows, error } = await supabase.from('user_word_progress')
    .select('word_id, intake_status, stability, reps, lapses, due_at, last_reviewed_at')
    .eq('user_id', userId).eq('intake_status', 'active')
    .gte('stability', 0).lt('stability', MATURE_DAYS)
    .order('due_at', { ascending: true }).limit(200);
  if (error) throw error;
  type Row = { word_id: string; stability: number | null; reps: number | null; lapses: number | null; due_at: string | null; last_reviewed_at: string | null };
  const ms = (t: string | null) => (t ? Date.parse(t) : null);
  const ids = ((rows ?? []) as Row[])
    .filter((r) => forTutor({ intakeStatus: 'active', stability: r.stability, reps: r.reps, lapses: r.lapses, dueAt: ms(r.due_at), lastReviewedAt: ms(r.last_reviewed_at) }, now))
    .slice(0, limit + 6).map((r) => r.word_id);
  if (!ids.length) return [];
  const { data: entries, error: e2 } = await supabase
    .from('jmdict_entries').select('id, jmdict_kanji(text, common), jmdict_kana(text, common)').in('id', ids);
  if (e2) throw e2;
  const surface = new Map(((entries ?? []) as EmbeddedEntry[]).map((e) => [e.id, pickSurface(e)]));
  const out: ReviewWord[] = [];
  for (const id of ids) {
    const word = surface.get(id);
    if (!word || KATAKANA_ONLY_RE.test(word)) continue;
    out.push({ entryId: id, word });
    if (out.length >= limit) break;
  }
  return out;
}
