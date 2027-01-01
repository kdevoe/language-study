import { WordDetails } from '../components/WordModal';
import { lookupWord, disambiguateWithLLM, jmdictToWordDetails, fetchEntries } from './jmdict';

export interface ArticleBlock {
  type: 'paragraph' | 'yugen-box';
  /** Raw paragraph text (server-stored shape). Tokenized into `content` client-side. */
  text?: string;
  content?: {
    text: string;
    furigana?: string;
    isInteractive?: boolean;
    /** Dictionary/base form, used for lookup and SRS keying (conjugations collapse here). */
    lemma?: string;
    details?: WordDetails;
    jmdict_entry_id?: string;
  }[];
  /** Tokenizer version that produced `content`; gates client re-enrichment. */
  tokenizerVersion?: number;
  keyword?: string;
  reading?: string;
  description?: string;
}

export interface ArticleSource {
  title: string;
  url: string;
  teaser: string;
}

export interface NewsArticle {
  id: string;
  title: string;
  originalUrl: string;
  blocks: ArticleBlock[];
  date: string;
  readTime: string;
  category: string;
  /** Feed topic id (src/data/feedTopics.ts) — stored on the row for learner memory. */
  topic?: string;
  /** Clustered source articles — passed to process-article for full-text extraction. */
  sources?: ArticleSource[];
  sourceCount?: number;
  /** How much real source material reached Gemini (set by process-article).
   *  Drives the "Full text" badge; absent on legacy articles. */
  sourceKind?: 'full' | 'partial' | 'snippet';
  /** Char count of the source block sent to Gemini. */
  sourceChars?: number;
  /** Long-form grouping (docs/long-form-content-design.md): set when this
   *  article is a PART of a work. Absent on news articles. */
  workId?: string;
  partIndex?: number;
  partCount?: number;
}

/** Where the reader left off in a work (design §5) — persisted to the work row
 *  on scroll (debounced) so reopening pre-scrolls invisibly to the spot. */
export interface WorkReadingPosition {
  partIndex: number;
  blockIndex: number;
  /** Overall 0–1 progress through the whole work, for the Library's progress line. */
  percent?: number;
}

/** One part's processing state, from its processed_news row. */
export interface WorkPartState {
  index: number;
  articleId: string;
  status: string; // ready | pending | failed | read | ...
}

/** A long-form work (imported text / magazine feature) — the Library's unit.
 *  Its parts are regular processed_news rows grouped by work_id. */
export interface LongFormWork {
  id: string;
  title: string;
  /** 'haruka': a long read ハルカ wrote (write-longread). */
  sourceType: 'import' | 'magazine' | 'haruka';
  originUrl: string | null;
  charCount: number;
  partCount: number;
  status: 'active' | 'finished' | 'archived';
  createdAt: string;
  readingPosition?: WorkReadingPosition | null;
  /** Every existing part row for this work (parts not yet JIT-processed are absent). */
  parts?: WorkPartState[];
  /** Part 1's processed_news row id, when it exists. */
  partArticleId?: string;
  /** True when part 1 is processed and openable. */
  partReady?: boolean;
}

/** Deterministic part-row id — must mirror the edge function's partArticleId. */
export const workPartArticleId = (workId: string, partIndex: number) => `lf-${workId}-p${partIndex}`;

import { supabase } from './supabase'
import { captureError } from './monitoring'
import { timeoutAfter } from './foreground'
import type { SearchCorpus } from './archiveSearch'
import { writeListCache } from './listCache'
import { addActivity } from './activity'
import { registerReplay, send, type SendResult } from './outbox'
import { isOffline, offlineFirst, packed, packedTranslation } from './packStore'

// ── Edge Function helper ──────────────────────────────────────────────────────
/** True when the error looks like an expired/invalid auth token (HTTP 401 / JWT). */
function isAuthError(error: any): boolean {
  const status = error?.status ?? error?.context?.status;
  if (status === 401) return true;
  const msg = String(error?.message || '').toLowerCase();
  return msg.includes('jwt') || msg.includes('token') || msg.includes('unauthorized');
}

/** True when a failed edge-function call reflects a transiently-busy upstream
 *  (LLM overloaded/rate-limited) rather than a real bug — process-article maps
 *  these to HTTP 503, and a platform 429/503 counts too. Lets the UI show
 *  "try again in a moment" instead of a generic failure. */
export function isServerBusyError(error: unknown): boolean {
  const e = error as { status?: number; context?: { status?: number }; message?: string } | null;
  const status = e?.status ?? e?.context?.status;
  if (status === 503 || status === 429) return true;
  const msg = String(e?.message || '').toLowerCase();
  return msg.includes('overload') || msg.includes('rate limit') || msg.includes('busy');
}

export async function invokeEdgeFn<T = any>(name: string, body: object, timeoutMs?: number): Promise<T> {
  const run = () => {
    const invocation = supabase.functions.invoke(name, { body });
    return timeoutMs
      ? Promise.race([
          invocation,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`${name} edge fn timed out after ${timeoutMs}ms`)), timeoutMs),
          ),
        ])
      : invocation;
  };

  let { data, error } = (await run()) as { data: any; error: any };

  // Self-heal: a long-idle session may carry an expired token. Refresh once and
  // retry so the call recovers instead of failing until a full page reload.
  if (error && isAuthError(error)) {
    await supabase.auth.refreshSession();
    ({ data, error } = (await run()) as { data: any; error: any });
  }

  if (error) {
    // §0.3: surface real edge-function failures to monitoring. Transient
    // busy-upstream errors (LLM overload → 503/429) are expected and retried
    // by callers — reporting them would just be noise.
    if (!isServerBusyError(error)) {
      captureError(error, { edgeFn: name, status: (error as { status?: number })?.status ?? null });
    }
    throw error;
  }
  return data as T;
}

export async function joinWaitlist(email: string): Promise<{ success: boolean; message?: string }> {
  try {
    const { error } = await supabase.from('waitlist').insert([{ email }]);
    
    if (error) {
      if (error.code === '23505') {
        // Unique violation
        return { success: false, message: "You're already on the waitlist!" };
      }
      throw error;
    }
    
    return { success: true };
  } catch (err: any) {
    console.error("Waitlist error:", err);
    return { success: false, message: err.message || "An error occurred while joining the waitlist." };
  }
}

/** Mark a processed article consumed server-side — `read` on open, `dismissed`
 *  on swipe — and return whether an actual buffer row transitioned. Only `ready`/
 *  `pending` rows move: a raw feed card has no row, and an already-consumed row
 *  won't re-match, so both update 0 rows and return false. The caller uses that to
 *  fire ensureBuffer EXACTLY once per real consumption (guardrail #6: dismissing a
 *  raw card must never trigger production). */
/** Learner memory (database/36): add time spent on an article, and stamp
 *  finished_at the first time the reader reaches its end. */
export async function recordArticleReading(articleId: string, seconds: number, finished: boolean): Promise<void> {
  addActivity('read', seconds);
  if (import.meta.env.VITE_DEV_MODE === 'true') return;
  const { error } = await send({ t: 'rpc', fn: 'record_article_reading', args: {
    p_id: articleId, p_seconds: Math.round(seconds), p_finished: finished,
  } });
  if (error) console.warn('[api] recordArticleReading failed:', error.message);
}

export async function markArticleConsumed(
  articleId: string,
  userId: string,
  kind: 'read' | 'dismissed',
): Promise<boolean> {
  // Queued when offline (outbox.ts); a queued move refills nothing now.
  const { data } = await send({ t: 'call', name: 'markArticleConsumed', args: [articleId, userId, kind, new Date().toISOString()] });
  return data === true;
}

async function consumeNow(
  articleId: string,
  userId: string,
  kind: 'read' | 'dismissed',
  now: string,
): Promise<SendResult> {
  const patch = kind === 'read'
    ? { status: 'read', read_at: now }
    : { status: 'dismissed', dismissed_at: now };
  const { data, error, status } = await supabase
    .from('processed_news')
    .update(patch)
    .eq('user_id', userId)
    .eq('id', articleId)
    // Read needs content: a `pending` row is still being written, and marking it
    // read stranded a failed run (only pending rows are marked failed). A swipe
    // still moves a pending buffer slot, so the slot frees and the story never
    // lands `ready` in a buffer the feed hides (process-article keeps the dismissal).
    .in('status', kind === 'read' ? ['ready'] : ['ready', 'pending'])
    .select('id');
  if (error) {
    console.error(`[api] markArticleConsumed(${kind}) failed:`, error);
    return { error, status };
  }
  if ((data?.length ?? 0) > 0) return { error: null, status, data: true }; // a live buffer row moved → caller refills

  // No live buffer row matched: this was a RAW feed card swiped/read before it was
  // ever processed, so the only record of it was in localStorage. Write a tombstone
  // so ensure_buffer_claim's ON CONFLICT never (re)produces this story into the
  // buffer — where it would land `ready` but, being in the client's local seen set,
  // get hidden and wedge the buffer (the issue #31 deadlock). A no-content row is
  // valid (title/content are nullable). This is NOT a buffer move, so it returns
  // false and never triggers production (guardrail #6: only real buffer rows refill).
  const tombstone = kind === 'read'
    ? { id: articleId, user_id: userId, status: 'read', read_at: now }
    : { id: articleId, user_id: userId, status: 'dismissed', dismissed_at: now };
  const { error: tombErr } = await supabase
    .from('processed_news')
    .upsert(tombstone, { onConflict: 'user_id,id', ignoreDuplicates: true });
  if (tombErr) console.warn(`[api] markArticleConsumed(${kind}) tombstone failed:`, tombErr.message);
  return { error: null, status: 200, data: false };
}
registerReplay('markArticleConsumed', consumeNow);

/** Ask the server to top up this user's ready-article buffer. Idempotent and
 *  fire-and-forget: no-ops when the buffer is full or the kill switch is off, and
 *  never throws into the UI (the cron and other triggers catch up regardless). */
export async function ensureBuffer(userId: string): Promise<void> {
  try {
    await invokeEdgeFn('ensure-buffer', { userId }, 20000);
  } catch (e) {
    console.warn('[api] ensureBuffer failed (non-fatal):', e instanceof Error ? e.message : e);
  }
}

export async function saveProcessedArticleToSupabase(article: NewsArticle, userId: string) {
  const { error } = await supabase
    .from('processed_news')
    .upsert({
      id: article.id,
      user_id: userId,
      title: article.title,
      content: article, // The whole article object
      metadata: { date: article.date, category: article.category }
    });
  if (error) console.error("Error syncing to Supabase:", error);
}

/** Fetch a single processed article by id — used to recover articles that
 *  finished processing server-side while the app was closed. */
/**
 * A processed article by id: null when it isn't processed yet, and THROWS when
 * the fetch itself failed. The two must not look alike: a failed fetch read as
 * "not processed" sent the app to re-run the rewrite. Retries once, because the
 * first request after an iOS PWA comes back from the background often fails on
 * a stale connection.
 */
export async function fetchProcessedArticleById(articleId: string, userId: string): Promise<NewsArticle | null> {
  return offlineFirst(`article:${articleId}`, () => fetchProcessedArticleRemote(articleId, userId));
}

// How long an article read may take before it counts as failed. A stalled
// PostgREST otherwise held the tap's spinner up to the client-wide 45s
// (foreground.ts), twice with the retry.
const ARTICLE_READ_TIMEOUT_MS = 12_000;

async function fetchProcessedArticleRemote(articleId: string, userId: string): Promise<NewsArticle | null> {
  for (let attempt = 0; ; attempt++) {
    const { data, error } = await supabase
      .from('processed_news')
      .select('content')
      .eq('id', articleId)
      .eq('user_id', userId)
      .abortSignal(timeoutAfter(ARTICLE_READ_TIMEOUT_MS))
      .maybeSingle();
    if (!error) return (data?.content as NewsArticle) ?? null;
    console.error('Error fetching processed article:', error);
    if (attempt >= 1) throw new Error(`could not fetch article ${articleId}: ${error.message}`);
    await new Promise((r) => setTimeout(r, 800));
  }
}

// Hydrate the local cache with the user's RECENT processed articles only.
// Pulling the full history's `content` JSONB on every load (this runs on each
// auth/session change) cold-reads megabytes off disk, spikes Disk IOPS into the
// instance ceiling, and starves concurrent word lookups into statement timeouts.
// Bounding to the most recent N keeps the "show articles that finished server-side
// while the app was closed" behavior — any older article still opens on demand via
// fetchProcessedArticleById() in handleSelectArticle.
const RECENT_CACHE_LIMIT = 30;

export async function fetchCachedArticlesFromSupabase(userId: string): Promise<Record<string, NewsArticle>> {
  // Only `ready` (fresh, unread) articles hydrate the cache. Pulling read/
  // dismissed history would resurface 2-month-old articles as "fresh" cards —
  // exactly the stale-leftover behavior issue #31 eliminates. The ready set is
  // tiny (≤ buffer depth), so this is also far cheaper than the old 30-row pull.
  const { data, error } = await supabase
    .from('processed_news')
    .select('id, content')
    .eq('user_id', userId)
    .eq('source_type', 'news') // long-form parts live in the Library, not the feed
    .eq('status', 'ready')
    .order('created_at', { ascending: false })
    .limit(RECENT_CACHE_LIMIT);

  if (error) {
    console.error("Error fetching cache from Supabase:", error);
    return {};
  }

  const cache: Record<string, NewsArticle> = {};
  data?.forEach(row => {
    cache[row.id] = row.content;
  });
  return cache;
}

/** The user's fresh, unread server-produced buffer — surfaced at the TOP of the
 *  feed on open so a ready article is always there with no spinner, even when it
 *  isn't in today's raw NewsAPI fetch (the original "invisible cached article"
 *  bug). Bounded and tiny (≤ buffer depth), newest first. */
export async function fetchReadyBufferArticles(userId: string, limit = 10): Promise<NewsArticle[]> {
  // Offline: the offline pack's copy, when there is one. Online, a failed fetch
  // shows none rather than that copy: online the feed doesn't filter ready
  // articles by what was read, so the pack's old ones came back (Dec 2026).
  if (isOffline()) return (await packed<NewsArticle[]>('news')) ?? [];
  return fetchReadyBufferRemote(userId, limit).catch((e) => {
    console.error('[api] fetchReadyBufferArticles failed:', e);
    return [];
  });
}

/** The ready buffer from the server only; throws when the fetch fails. The offline pack builds from this, never from its own copy. */
export async function fetchReadyBufferRemote(userId: string, limit = 10): Promise<NewsArticle[]> {
  const { data, error } = await supabase
    .from('processed_news')
    .select('content')
    .eq('user_id', userId)
    .eq('source_type', 'news') // long-form parts live in the Library, not the feed
    .eq('status', 'ready')
    .order('created_at', { ascending: false })
    .limit(limit)
    .abortSignal(timeoutAfter(ARTICLE_READ_TIMEOUT_MS));
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => r.content as NewsArticle).filter(Boolean);
}

// ── Long-form works: the Library (docs/long-form-content-design.md, Phase A) ─

interface WorkRow {
  id: string;
  title: string;
  source_type: 'import' | 'magazine' | 'haruka';
  origin_url?: string | null;
  char_count?: number;
  part_count?: number;
  status?: 'active' | 'finished' | 'archived';
  created_at: string;
  reading_position?: WorkReadingPosition | null;
}

function rowToWork(row: WorkRow): LongFormWork {
  return {
    id: row.id,
    // A pasted Markdown import can carry its heading marks into the title ("# Quiet Rooms…").
    title: row.title.replace(/^#+\s*/, ''),
    sourceType: row.source_type,
    originUrl: row.origin_url ?? null,
    charCount: row.char_count ?? 0,
    partCount: row.part_count ?? 1,
    status: row.status ?? 'active',
    createdAt: row.created_at,
    readingPosition: row.reading_position ?? null,
  };
}

/** The user's works (non-archived), newest first, each annotated with whether
 *  its first part is processed and openable. Works are a persistent collection
 *  — a Library, not a feed — so nothing here is dismissed or read-filtered. */
/**
 * The article to open a work at, and the block to pre-scroll to: the saved
 * reading position's part when that part is processed (design §5: opening a
 * work resumes where the reader left off), else part 1 from the top.
 */
export async function fetchWorkResumeArticle(
  work: LongFormWork,
  userId: string,
): Promise<{ article: NewsArticle; resumeBlock: number } | null> {
  if (!work.partReady || !work.partArticleId) return null;
  const pos = work.readingPosition;
  const resumable = !!pos
    && pos.partIndex > 1
    && pos.partIndex <= work.partCount
    && (work.parts ?? []).some(p => p.index === pos.partIndex && p.status !== 'failed' && p.status !== 'pending');
  const targetIndex = resumable ? pos!.partIndex : 1;
  const targetId = targetIndex === 1 ? work.partArticleId : workPartArticleId(work.id, targetIndex);
  let article = await fetchProcessedArticleById(targetId, userId).catch(() => null);
  if (!article && targetIndex !== 1) {
    article = await fetchProcessedArticleById(work.partArticleId, userId).catch(() => null);
  }
  if (!article) return null;
  const resumeBlock = pos && article.partIndex === pos.partIndex ? (pos.blockIndex ?? 0) : 0;
  return { article, resumeBlock };
}

export async function fetchWorks(userId: string): Promise<LongFormWork[]> {
  const [worksRes, partsRes] = await Promise.all([
    supabase
      .from('long_form_works')
      .select('id, title, source_type, origin_url, char_count, part_count, status, created_at, reading_position')
      .eq('user_id', userId)
      .neq('status', 'archived')
      .order('created_at', { ascending: false }),
    supabase
      .from('processed_news')
      .select('id, work_id, part_index, status')
      .eq('user_id', userId)
      .not('work_id', 'is', null),
  ]);
  // Thrown, not an empty list: the caller is showing cached cards and a failed
  // refresh must not wipe them.
  if (worksRes.error) throw worksRes.error;
  if (partsRes.error) console.warn('[api] fetchWorks part lookup failed:', partsRes.error);

  const partsByWork = new Map<string, WorkPartState[]>();
  (partsRes.data ?? []).forEach((p) => {
    if (!p.work_id || typeof p.part_index !== 'number') return;
    const list = partsByWork.get(p.work_id) ?? [];
    list.push({ index: p.part_index, articleId: p.id, status: p.status });
    partsByWork.set(p.work_id, list);
  });

  const works = (worksRes.data ?? []).map((row) => {
    const parts = (partsByWork.get(row.id) ?? []).sort((a, b) => a.index - b.index);
    const first = parts.find((p) => p.index === 1);
    return {
      ...rowToWork(row),
      parts,
      partArticleId: first?.articleId,
      // A part row exists in any non-failed state ⇒ it has content and opens.
      partReady: !!first && first.status !== 'failed' && first.status !== 'pending',
    };
  });
  writeListCache('works', works);
  return works;
}

/** Japanese part text + English original per work, for Library search
 *  (loaded on first search, not with the list). */
export async function fetchWorkSearchText(userId: string): Promise<SearchCorpus> {
  const [worksRes, partsRes] = await Promise.all([
    supabase.from('long_form_works').select('id, origin_url, raw_text').eq('user_id', userId).neq('status', 'archived'),
    supabase
      .from('processed_news')
      .select('work_id, part_index, blocks:content->blocks')
      .eq('user_id', userId)
      .not('work_id', 'is', null),
  ]);
  if (worksRes.error) throw worksRes.error;
  if (partsRes.error) console.warn('[api] work search text: part lookup failed:', partsRes.error);

  const jaByWork = new Map<string, { index: number; text: string }[]>();
  for (const p of partsRes.data ?? []) {
    if (!p.work_id) continue;
    const blocks = (Array.isArray(p.blocks) ? p.blocks : []) as unknown as ArticleBlock[];
    const text = blocks
      .map((b) => b.text ?? b.content?.map((t) => t.text).join('') ?? b.description ?? '')
      .join(' ');
    const list = jaByWork.get(p.work_id) ?? [];
    list.push({ index: p.part_index ?? 0, text });
    jaByWork.set(p.work_id, list);
  }

  const corpus: SearchCorpus = new Map();
  for (const w of worksRes.data ?? []) {
    const ja = (jaByWork.get(w.id) ?? []).sort((a, b) => a.index - b.index).map((p) => p.text).join(' ');
    corpus.set(w.id, { ja, en: [w.raw_text, w.origin_url].filter(Boolean).join('\n') });
  }
  return corpus;
}

/** Delete works. Their part rows go with them (processed_news.work_id cascades);
 *  word progress and study history are keyed separately and stay. */
export async function deleteWorks(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { error } = await supabase.from('long_form_works').delete().in('id', ids);
  if (error) throw error;
}

/** A part is written in pieces, one server run each (about 4 minutes): how long
 *  callers poll requestWorkPart through its "in progress" answer. */
export const PART_POLL_MS = 8000;
export const PART_POLL_TRIES = 75;

/** One later part of a work: returned if it's written, otherwise this starts it
 *  and throws "in progress" (isPartInProgressError) until it's ready. */
export async function requestWorkPart(
  userId: string,
  workId: string,
  partIndex: number,
): Promise<NewsArticle> {
  const res = await invokeEdgeFn<{ success: boolean; article: NewsArticle }>(
    'process-article',
    { userId, workId, partIndex },
  );
  if (!res?.article) throw new Error('Part processing returned no article');
  return res.article;
}

/** True when a failed requestWorkPart just means another invocation is already
 *  generating this part (HTTP 409) — the caller should poll, not error out. */
export function isPartInProgressError(error: unknown): boolean {
  const e = error as { status?: number; context?: { status?: number } } | null;
  return (e?.status ?? e?.context?.status) === 409;
}

/** One part, for the Reader's 目次 sheet. Every part row stores the work's
 *  title, so a part is shown by its opening line instead. */
export interface WorkPartSummary extends WorkPartState {
  opening: string;
}

/** Every existing part row of one work, in order, with each part's opening line. */
export async function fetchWorkParts(workId: string, userId: string): Promise<WorkPartSummary[]> {
  return offlineFirst(`parts:${workId}`, () => fetchWorkPartsRemote(workId, userId));
}

async function fetchWorkPartsRemote(workId: string, userId: string): Promise<WorkPartSummary[]> {
  const { data, error } = await supabase
    .from('processed_news')
    .select('id, part_index, status, first:content->blocks->0')
    .eq('user_id', userId)
    .eq('work_id', workId)
    .order('part_index');
  if (error) throw error;
  return (data ?? [])
    .filter((p) => typeof p.part_index === 'number')
    .map((p) => {
      const b = (p.first ?? {}) as unknown as ArticleBlock;
      const text = b.text ?? b.content?.map((t) => t.text).join('') ?? '';
      return { index: p.part_index as number, articleId: p.id, status: p.status, opening: text.trim() };
    });
}

/** True when `a` is further into the work than `b`. The saved position is the
 *  furthest point read (しおり): going back to re-read never moves it. */
export function isPositionAhead(a: WorkReadingPosition, b: WorkReadingPosition | null | undefined): boolean {
  if (!b) return true;
  return a.partIndex !== b.partIndex ? a.partIndex > b.partIndex : a.blockIndex > b.blockIndex;
}

/** Persist where the reader is in a work (fire-and-forget, caller debounces). */
export async function saveWorkReadingPosition(
  workId: string,
  userId: string,
  position: WorkReadingPosition,
): Promise<void> {
  const { error } = await send({
    t: 'update', table: 'long_form_works', patch: { reading_position: position },
    match: { id: workId, user_id: userId }, key: `reading_position:${workId}`,
  });
  if (error) console.warn('[api] saveWorkReadingPosition failed:', error.message);
}

/** Import pasted text as a new work (BYOC). The server validates length
 *  (300–40,000 chars), enforces the daily guards, saves the work and answers
 *  at once; part 1 is prepared in the background and the Library polls until
 *  it's ready (later parts JIT while reading). `article` is set only by a
 *  server from before that change, which still prepared part 1 inline. */
export async function importPastedText(userId: string, text: string): Promise<{ work: LongFormWork; article: NewsArticle | null }> {
  return runImport(userId, { importText: text });
}

/** Import a URL as a new work: the server fetches the page's full text (Jina)
 *  and then follows the exact paste path. */
export async function importFromUrl(userId: string, url: string): Promise<{ work: LongFormWork; article: NewsArticle | null }> {
  return runImport(userId, { importUrl: url });
}

async function runImport(
  userId: string,
  input: { importText?: string; importUrl?: string },
): Promise<{ work: LongFormWork; article: NewsArticle | null }> {
  const res = await invokeEdgeFn<{ success: boolean; work: WorkRow; article?: NewsArticle }>(
    'process-article',
    { userId, ...input },
  );
  if (!res?.work) throw new Error('Import returned no work');
  return { work: rowToWork(res.work), article: res.article ?? null };
}

/** Prepare a part again in the background (a failed or stalled part 1). The
 *  server answers at once; the Library polls the work until it's ready. */
export async function retryWorkPartInBackground(userId: string, workId: string, partIndex: number): Promise<void> {
  await invokeEdgeFn('process-article', { userId, workId, partIndex, background: true });
}

/** Human-readable message for a failed import, classified by HTTP status. */
export function importErrorMessage(error: unknown): string {
  const e = error as { status?: number; context?: { status?: number } } | null;
  const status = e?.status ?? e?.context?.status;
  if (status === 429) return '本日のインポート上限に達しました。明日また試してください。';
  if (status === 422) return 'このURLからテキストを取得できませんでした。本文を貼り付けてみてください。';
  if (status === 400) return 'テキストは300〜40,000字にしてください。';
  if (isServerBusyError(error)) return 'サーバーが混み合っています。少し待ってからもう一度試してください。';
  return 'インポートに失敗しました。もう一度試してください。';
}

/** Explicit user action on a work: finish (完了) or archive. */
export async function updateWorkStatus(
  workId: string,
  userId: string,
  status: 'active' | 'finished' | 'archived',
): Promise<void> {
  const { error } = await send({ t: 'update', table: 'long_form_works', patch: { status }, match: { id: workId, user_id: userId } });
  if (error) console.error('[api] updateWorkStatus failed:', error);
}

// fetch-raw-news reads several feeds; past this the feed shows what it has (none, or the ready buffer).
const NEWS_FEED_TIMEOUT_MS = 30_000;

export async function fetchNewsFeed(page: number = 1, topics: string[] | null = null): Promise<NewsArticle[]> {
  const devMode = import.meta.env.VITE_DEV_MODE === 'true';
  if (!devMode) {
    // getSession reads the cached session (no /auth/v1/user round-trip), so a
    // slow or hanging auth network call can't stall the whole feed load.
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.user) return [];
  }

  try {
    const { articles } = await invokeEdgeFn<{ articles: NewsArticle[] }>('fetch-raw-news', { page, topics }, NEWS_FEED_TIMEOUT_MS);
    if (!articles || articles.length === 0) {
      console.warn(`[api] News API returned zero results for page ${page}. Check Edge Function logs.`);
      return [];
    }
    console.log(`[api] Received ${articles.length} raw articles for page ${page}`);
    return articles;
  } catch (error) {
    console.error(`[api] Edge Function invocation failed for page ${page}:`, error);
    return [];
  }
}


export async function fetchWordDefinitionQuick(word: string, contextSentence: string, jmdictEntryId?: string): Promise<Partial<WordDetails>> {
  // 1. Try JMDict first (Supabase, or the on-device copy when offline: localDict.ts)
  try {
    let result;

    if (jmdictEntryId) {
      console.log(`📖 JMDict HIT (ID): ${word} [${jmdictEntryId}]`);
      const entries = await fetchEntries([jmdictEntryId]);
      if (entries.length > 0) result = entries[0];
    }

    if (!result) {
      const candidates = await lookupWord(word);

      if (candidates.length === 1) {
        console.log(`📖 JMDict HIT (single): ${word}`);
        result = candidates[0];
      } else if (candidates.length > 1) {
        console.log(`📖 JMDict HIT (${candidates.length} candidates): ${word} → disambiguating via Edge Fn...`);
        result = await disambiguateWithLLM(word, contextSentence, candidates);
      }
    }

    if (result) {
      const details = jmdictToWordDetails(word, result);
      // A JMDict entry with no glosses yields an empty meaning. Don't return that
      // (it strands the modal on a placeholder) — fall through to the Groq edge
      // fn, which produces a real definition.
      if (details.meaning) return { word, ...details };
    }
  } catch (e) {
    console.warn('JMDict lookup failed, falling back to Edge Fn:', e);
  }

  // 2. Fallback: server-side Groq via Edge Function
  console.log(`🌐 Edge Fn FALLBACK (dictionary-lookup) for "${word}"`);
  try {
    const data = await invokeEdgeFn('dictionary-lookup', { word, contextSentence, type: 'definition' }, 8000);
    return data as Partial<WordDetails>;
  } catch (e) {
    console.error('dictionary-lookup Edge Fn failed:', e);
    throw e;
  }
}

/**
 * Batched heteronym reading disambiguation. Sends ambiguous-reading words with
 * their sentence context + candidate readings to the dictionary-lookup edge fn
 * (Groq, server-side key); returns one hiragana reading per item, in order.
 * Returns [] on any failure so the caller keeps the tokenizer's reading.
 */
export async function fetchHeteronymReadings(
  items: { surface: string; sentence: string; candidates: string[] }[],
): Promise<string[]> {
  if (items.length === 0) return [];
  try {
    const { readings } = await invokeEdgeFn<{ readings: string[] }>(
      'dictionary-lookup', { type: 'readings', items }, 12000,
    );
    return Array.isArray(readings) ? readings : [];
  } catch (e) {
    console.warn('Heteronym disambiguation failed (keeping tokenizer readings):', e);
    return [];
  }
}

/** What an insight or translation says when it can't be fetched offline. The
 *  word panel shows it muted, and it's never saved as the word's note. */
export const NEEDS_CONNECTION = '接続が必要です';

/** A grammar point named to the insight prompt (#43): the catalogue's pattern and meaning. */
export interface InsightPoint { pattern: string; meaning: string }

/** `points`: the grammar points this word takes part in, so the AI names them the
 *  same way the panel's PATTERNS rows do. */
export async function fetchWordGrammarInsight(word: string, contextSentence: string, points?: InsightPoint[]): Promise<string> {
  if (isOffline()) return NEEDS_CONNECTION;
  try {
    console.log(`🌐 Edge Fn (dictionary-lookup grammar) for "${word}"`);
    const { insight } = await invokeEdgeFn<{ insight: string }>('dictionary-lookup', {
      word, contextSentence, type: 'grammar', ...(points?.length ? { points } : {}),
    }, 12000);
    return insight || 'Grammar analysis unavailable.';
  } catch (e) {
    console.error('Grammar insight Edge Fn failed:', e);
    return isOffline() ? NEEDS_CONNECTION : 'Grammar analysis unavailable.';
  }
}

/** The grammar panel's insight (#43): what `point` does in this sentence. `span`
 *  is the matched text (なければなりません). */
export async function fetchGrammarPointInsight(span: string, contextSentence: string, point: InsightPoint): Promise<string> {
  if (isOffline()) return NEEDS_CONNECTION;
  try {
    const { insight } = await invokeEdgeFn<{ insight: string }>('dictionary-lookup', {
      word: span, contextSentence, type: 'grammar', point,
    }, 12000);
    return insight || 'Grammar analysis unavailable.';
  } catch (e) {
    console.error('Grammar point insight Edge Fn failed:', e);
    return isOffline() ? NEEDS_CONNECTION : 'Grammar analysis unavailable.';
  }
}

export async function fetchWordDefinition(word: string, contextSentence: string): Promise<WordDetails> {
  try {
    console.log(`🌐 Edge Fn FALLBACK (dictionary-lookup deep) for "${word}"`);
    const data = await invokeEdgeFn('dictionary-lookup', { word, contextSentence, type: 'definition' });
    return data as WordDetails;
  } catch (e) {
    console.error('dictionary-lookup Edge Fn failed:', e);
    return { word, reading: 'Error', meaning: 'Failed to look up word.' };
  }
}

/** The offline pack's translations for one of the user's articles: the server
 *  translates the sentences found in it (one call, capped per day) and keeps
 *  them on the row. Empty on any failure, including the daily cap. */
export async function fetchArticleTranslations(articleId: string, sentences: string[]): Promise<Record<string, string>> {
  try {
    const { translations } = await invokeEdgeFn<{ translations?: Record<string, string> }>('dictionary-lookup', {
      type: 'translate_batch', articleId, sentences,
    }, 60000);
    return translations ?? {};
  } catch (e) {
    console.warn('[api] article translations failed:', e instanceof Error ? e.message : e);
    return {};
  }
}

export async function fetchSentenceTranslation(sentence: string, contextArticle: string): Promise<string> {
  const saved = await packedTranslation(sentence); // made with the offline pack, used online too
  if (saved) return saved;
  if (isOffline()) return NEEDS_CONNECTION;
  try {
    console.log(`🌐 Edge Fn (dictionary-lookup translation)`);
    const { translation } = await invokeEdgeFn<{ translation: string }>('dictionary-lookup', {
      word: sentence, contextSentence: contextArticle.substring(0, 300), type: 'translation',
    });
    return translation || 'Translation unavailable.';
  } catch (e) {
    console.error('Translation Edge Fn failed:', e);
    return isOffline() ? NEEDS_CONNECTION : 'Translation unavailable.';
  }
}

export async function rewriteArticleWithGemini(
  title: string,
  snippet: string,
  onProgress?: (status: string) => void
): Promise<ArticleBlock[]> {
  // This is now handled server-side. Invoke the Edge Function.
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return mockArticles[0].blocks;

  onProgress?.('Sending to server for processing...');
  try {
    const result = await invokeEdgeFn<{ blocks: ArticleBlock[] }>('process-article', {
      userId: user.id,
      title,
      snippet,
    });
    onProgress?.('Done.');
    return result.blocks;
  } catch (e) {
    console.error('process-article Edge Fn failed:', e);
    return mockArticles[0].blocks;
  }
}

/**
 * Have the server write an article the user tapped, and wait for it. The tap is
 * a job: process-article claims the row as `pending`, answers at once (202) and
 * writes the article in its own invocation, then marks the row `ready`, or
 * `failed` with the reason in metadata.error. The row's status is the answer;
 * a lost answer to the call (iOS drops requests when the app goes to the
 * background) just means watching the row. Throws ArticleJobError for a failed run.
 */
export async function requestArticleProcessing(
  userId: string,
  articleId: string,
  title: string,
  snippet: string,
  sources?: ArticleSource[],
  onProgress?: (status: string) => void,
  meta?: { topic?: string; category?: string },
): Promise<ArticleBlock[]> {
  onProgress?.('Processing article on server...');
  const tappedAt = Date.now();
  try {
    const res = await invokeEdgeFn<{ blocks?: ArticleBlock[]; pending?: boolean }>('process-article', {
      userId,
      articleId,
      title,
      snippet,
      sources,
      ...meta,
      background: true,
    }, PROCESS_START_TIMEOUT_MS);
    // Already written (or a server from before jobs, answering with the article).
    if (res?.blocks?.length) {
      onProgress?.('Done.');
      return res.blocks;
    }
  } catch (e) {
    if (!isDroppedCall(e)) throw e;
    // The claim may not have landed: an older row (a failed run, a placeholder)
    // isn't this run's answer.
    const blocks = await watchArticleRow(userId, articleId, tappedAt);
    onProgress?.('Done.');
    return blocks;
  }
  const blocks = await watchArticleRow(userId, articleId);
  onProgress?.('Done.');
  return blocks;
}

/** A run that ended `failed` on the server; the message is its reason. */
export class ArticleJobError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ArticleJobError';
  }
}

// The claim answers in a second or two; the article itself is watched on its row.
const PROCESS_START_TIMEOUT_MS = 20_000;
const PROCESS_POLL_MS = 3000;
// A run has 140s of budget inside the function's 150s wall clock (process-article);
// a row still pending well after that belongs to a run that died (database/47
// marks it failed later).
const PROCESS_DEAD_MS = 3 * 60_000;
// A lost call may not have reached the claim: no row by then means it never started.
const PROCESS_NO_ROW_MS = 15_000;
// Server and phone clocks differ: a row stamped this much before the tap still counts as this run's.
const CLOCK_SLACK_MS = 30_000;
const POLL_MISSES_MAX = 5;

/**
 * Wait for the article's row to leave `pending`: its blocks, or the run's failure.
 * `since` is set when the tap's call went unanswered, so the claim may never have
 * landed: then a failure or a row without content counts only if it's from this
 * run (stamped after the tap), and is otherwise waited out like a pending one.
 */
async function watchArticleRow(userId: string, articleId: string, since?: number): Promise<ArticleBlock[]> {
  const started = Date.now();
  let misses = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, PROCESS_POLL_MS));
    const { data, error } = await supabase.from('processed_news')
      .select('status, created_at, error:metadata->>error, failed_at:metadata->>failedAt, cid:content->>id')
      .eq('id', articleId).eq('user_id', userId)
      .abortSignal(timeoutAfter(ARTICLE_READ_TIMEOUT_MS))
      .maybeSingle();
    if (error) {
      if (++misses >= POLL_MISSES_MAX) throw new Error(`could not check article ${articleId}: ${error.message}`);
      continue;
    }
    misses = 0;
    const row = data as { status: string; created_at: string; error: string | null; failed_at: string | null; cid: string | null } | null;
    const waited = Date.now() - started;
    if (!row) {
      if (waited > PROCESS_NO_ROW_MS) throw new Error('process-article never started');
      continue;
    }
    const hasContent = !!row.cid;
    const stamped = Date.parse(row.failed_at ?? row.created_at);
    const thisRun = since === undefined || stamped > since - CLOCK_SLACK_MS;
    if (row.status === 'failed' && thisRun) throw new ArticleJobError(row.error || 'process-article failed');
    if (row.status !== 'failed' && row.status !== 'pending' && hasContent) {
      const blocks = (await fetchProcessedArticleRemote(articleId, userId))?.blocks;
      if (blocks?.length) return blocks;
    }
    // Pending, or an older row this run hasn't replaced yet.
    if (waited > PROCESS_DEAD_MS) {
      throw new ArticleJobError(row.status === 'pending' || !thisRun
        ? 'process-article timed out'
        : `article ${articleId} is ${row.status} with no content`);
    }
  }
}

/** The request itself was lost (no response), as opposed to the server answering with an error. */
function isDroppedCall(e: unknown): boolean {
  const name = (e as { name?: string })?.name ?? '';
  const msg = e instanceof Error ? e.message : String(e);
  const status = (e as { context?: { status?: number } })?.context?.status;
  return name === 'FunctionsFetchError' || status === 504 || status === 546
    || /Failed to fetch|Load failed|network|NetworkError|timed out/i.test(msg);
}

/** User-facing message for an article that couldn't be opened. */
export async function articleErrorMessage(error: unknown): Promise<string> {
  if (isOffline()) return "This article isn't saved for offline. It opens once you're connected.";
  let kind = '';
  try {
    kind = (await (error as { context?: Response } | null)?.context?.clone().json())?.errorKind ?? '';
  } catch {
    // body wasn't JSON
  }
  if (kind === 'article_limit') return "That's today's limit for new articles. More tomorrow.";
  if (kind === 'unauthorized') return 'You appear to be signed out. Refresh and try again.';
  if (isServerBusyError(error)) return "The server's busy right now — give it a moment and tap again.";
  return "Couldn't load this article. Please try again, or pick another.";
}


const mockArticles: NewsArticle[] = [
  {
    id: '1',
    title: '「間」の美学：空白が語る日本文化',
    originalUrl: 'https://example.com/ma-aesthetics',
    date: new Date().toISOString(),
    readTime: '12分で読める',
    category: '文化考察',
    blocks: [
      {
        type: 'paragraph',
        content: [
          { text: '日本文化の根底には、形あるものと同じくらい、形なきものが重要視されるという考え方があります。それが「' },
          { text: '間', furigana: 'ま', isInteractive: true, details: { word: '間', reading: 'MA', meaning: 'Space, interval, pause. The negative space or silence that gives shape to the whole.', grammarNote: 'A critical concept in Japanese aesthetics.' } },
          { text: '」です。建築、庭園、音楽、器具、日常の' },
          { text: '言葉', furigana: 'ことば', isInteractive: true, details: { word: '言葉', reading: 'KO-TO-BA', meaning: 'Word, language, or speech. In Japanese aesthetics, the word often carries the weight of "Koto-dama" (the spirit of language).', grammarNote: 'Refers to both individual words and the concept of language in general. Often used to describe the "power of words" (kotodama).' } },
          { text: 'の中に、この静かな空白が息づいています。' },
        ]
      },
      {
        type: 'yugen-box',
        keyword: '幽玄',
        reading: 'Yūgen',
        description: '言葉に尽くせない深遠な趣. かすかな兆しの中に美を感じ取る感性.'
      },
      {
        type: 'paragraph',
        content: [
          { text: '現代のデジタル化された生活の中でも、この「間」の意識は重要性を増しています。情報の洪水から離れ、意識的に空白の時間を作ることで、私たちの心には再び新鮮な風が吹き抜けるようになります。' }
        ]
      }
    ]
  }
];



/**
 * Every word-progress row for the user, or null when any page failed. Never a
 * partial set: the sync treats a word missing here as missing on the server and
 * pushes this device's copy up, so a page that timed out on a slow server used
 * to re-upload thousands of words over other devices' grades.
 */
export async function fetchUserWordProgress(userId: string): Promise<Record<string, any> | null> {
  return (await fetchWordProgressSince(userId, null))?.rows ?? null;
}

/**
 * Word-progress rows changed since `since` (ms; null: all of them), with the
 * newest `synced_at` seen, the cursor for the next pull (database/47). null
 * when any page failed.
 */
export async function fetchWordProgressSince(
  userId: string, since: number | null,
): Promise<{ rows: Record<string, any>; cursor: number | null } | null> {
  const progress: Record<string, any> = {};
  let cursor: number | null = null;
  // PostgREST caps a select at ~1000 rows. A heavy user has more word-progress
  // rows than that, so an unpaginated fetch silently returned only the first
  // 1000 — which capped SRS sync, the JLPT/difficulty backfill, AND the
  // post-wipe rehydration at 1000 words. Page through the full set.
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    let query = supabase
      .from('user_word_progress')
      .select('*')
      .eq('user_id', userId);
    if (since != null) query = query.gt('synced_at', new Date(since).toISOString());
    const { data, error } = await query
      .order('word_id')
      .range(from, from + PAGE - 1);

    if (error) {
      console.error("Error fetching word progress:", error);
      return null;
    }

    (data || []).forEach(row => {
      if (row.synced_at) cursor = Math.max(cursor ?? 0, new Date(row.synced_at).getTime());
      progress[row.word_id] = {
        mastery: row.mastery_level,
        difficulty: row.difficulty ?? null,
        timesSeen: row.times_seen,
        streak: row.streak,
        lastSeenTs: new Date(row.last_seen_at).getTime(),
        // FSRS scheduling (#67) — null until the word has been scheduled.
        stability: row.stability ?? null,
        fsrsDifficulty: row.fsrs_difficulty ?? null,
        dueAt: row.due_at ? new Date(row.due_at).getTime() : null,
        lastReviewedTs: row.last_reviewed_at ? new Date(row.last_reviewed_at).getTime() : null,
        intervalDays: row.interval_days ?? null,
        reps: row.reps ?? 0,
        lapses: row.lapses ?? 0,
        srsStatus: row.srs_status ?? null,
        // Intake queue (#68) — 'queued' waits; 'active' is on the FSRS schedule.
        intakeStatus: row.intake_status ?? null,
        promotedTs: row.promoted_at ? new Date(row.promoted_at).getTime() : null,
        chosenTs: row.chosen_at ? new Date(row.chosen_at).getTime() : null,
        chosenBy: row.chosen_by ?? null,
        // When the grade/schedule last changed, on whichever device (database/47).
        scheduleTs: row.schedule_updated_at ? new Date(row.schedule_updated_at).getTime() : null,
      };
    });

    if (!data || data.length < PAGE) break; // last page
  }
  return { rows: progress, cursor };
}

/**
 * FSRS scheduling fields (#67), all optional. Included in an upsert only when
 * present, so a caller that just touches difficulty never nulls out a word's
 * existing schedule (PostgREST upsert only updates the columns it's given).
 */
export interface SrsSyncFields {
  stability?: number | null;
  fsrsDifficulty?: number | null;
  dueAt?: number | null;          // ms epoch
  lastReviewedTs?: number | null; // ms epoch
  intervalDays?: number | null;
  reps?: number | null;
  lapses?: number | null;
  srsStatus?: string | null;
}

// Map the SRS sync fields that are actually present onto snake_case columns
// (ms → ISO for the two timestamps). Absent fields are omitted, not nulled.
function srsColumns(p: SrsSyncFields): Record<string, unknown> {
  const cols: Record<string, unknown> = {};
  if (p.stability !== undefined) cols.stability = p.stability;
  if (p.fsrsDifficulty !== undefined) cols.fsrs_difficulty = p.fsrsDifficulty;
  if (p.dueAt !== undefined) cols.due_at = p.dueAt == null ? null : new Date(p.dueAt).toISOString();
  if (p.lastReviewedTs !== undefined) cols.last_reviewed_at = p.lastReviewedTs == null ? null : new Date(p.lastReviewedTs).toISOString();
  if (p.intervalDays !== undefined) cols.interval_days = p.intervalDays;
  if (p.reps !== undefined) cols.reps = p.reps;
  if (p.lapses !== undefined) cols.lapses = p.lapses;
  if (p.srsStatus !== undefined) cols.srs_status = p.srsStatus;
  return cols;
}

export async function upsertWordProgressToSupabase(
  userId: string,
  wordId: string,
  progress: { mastery: string; difficulty?: number | null; timesSeen: number; streak: number; lastSeenTs: number }
    & SrsSyncFields
    // Intake queue (#68). Present-only, like the SRS fields: a caller that just touches
    // difficulty (a normal grade) omits these, so an upsert never nulls a word's
    // intake_status/promoted_at. Set them only when promoting (queued → active).
    & { intakeStatus?: string | null; promotedTs?: number | null }
    // Chosen marker (database/40), present-only like the intake fields.
    & { chosenTs?: number | null; chosenBy?: string | null }
    // When this grade or schedule change happened. Without it the server keeps
    // the row's grade, schedule and intake as they are (database/47): reading a
    // word sends exposure only, so a device that hasn't pulled yet can't put its
    // stale grade over another device's newer one.
    & { scheduleTs?: number }
) {
  const row = {
    user_id: userId,
    word_id: wordId,
    mastery_level: progress.mastery,
    difficulty: progress.difficulty ?? null,
    times_seen: progress.timesSeen,
    streak: progress.streak,
    last_seen_at: new Date(progress.lastSeenTs).toISOString(),
    ...srsColumns(progress),
    ...(progress.intakeStatus !== undefined ? { intake_status: progress.intakeStatus } : {}),
    ...(progress.promotedTs !== undefined
      ? { promoted_at: progress.promotedTs == null ? null : new Date(progress.promotedTs).toISOString() }
      : {}),
    ...(progress.chosenTs !== undefined
      ? { chosen_at: progress.chosenTs == null ? null : new Date(progress.chosenTs).toISOString(), chosen_by: progress.chosenBy ?? null }
      : {}),
    ...(progress.scheduleTs !== undefined ? { schedule_updated_at: new Date(progress.scheduleTs).toISOString() } : {}),
  };
  // Through the outbox: a dropped write here loses a grade silently (a card rated
  // Again stayed unscheduled server-side and vanished on the next rehydrate), so a
  // network failure queues it until the connection is back.
  const { error } = await send({ t: 'upsert', table: 'user_word_progress', rows: row });
  if (error) console.error(`Error syncing progress for ${wordId}:`, error);
}

/** Per-JLPT-level progress (intake_level_progress RPC, database/39). */
export interface LevelProgressRow { level: number; total: number; solid: number; met: number }

export async function fetchLevelProgress(): Promise<LevelProgressRow[]> {
  const { data, error } = await supabase.rpc('intake_level_progress');
  if (error) throw error;
  return (data as LevelProgressRow[] | null) ?? [];
}

/**
 * The dictionary's own level, frequency band and the learner's lookup count for
 * each word waiting in the intake queue (intake_queue_signals RPC, database/39).
 */
export async function fetchIntakeSignals(): Promise<Map<string, { level: number | null; freq: number | null; lookups: number }>> {
  const { data, error } = await supabase.rpc('intake_queue_signals');
  if (error) throw error;
  const out = new Map<string, { level: number | null; freq: number | null; lookups: number }>();
  for (const r of (data as Array<{ id: string; level: number | null; freq: number | null; lookups: number }> | null) ?? []) {
    out.set(r.id, { level: r.level ?? null, freq: r.freq ?? null, lookups: r.lookups ?? 0 });
  }
  return out;
}

/**
 * Append a precise FSRS review record (rating + before/after state) to
 * srs_review_log. Distinct from logStudyEventToSupabase (the coarse UX log):
 * this is the scheduler-input audit trail for #67, used later for FSRS tuning.
 */
export async function logSrsReviewToSupabase(
  userId: string,
  wordId: string,
  entry: {
    rating: number;
    source: 'reader_skip' | 'reader_click' | 'flashcard';
    stabilityBefore?: number | null;
    stabilityAfter?: number | null;
    difficultyBefore?: number | null;
    difficultyAfter?: number | null;
    scheduledDays?: number | null;
    elapsedDays?: number | null;
  }
) {
  const { error } = await send({ t: 'insert', table: 'srs_review_log', row: {
    user_id: userId,
    word_id: wordId,
    rating: entry.rating,
    source: entry.source,
    stability_before: entry.stabilityBefore ?? null,
    stability_after: entry.stabilityAfter ?? null,
    difficulty_before: entry.difficultyBefore ?? null,
    difficulty_after: entry.difficultyAfter ?? null,
    scheduled_days: entry.scheduledDays ?? null,
    elapsed_days: entry.elapsedDays ?? null,
    // When it happened, not when it reached the server: a review that waited in
    // the outbox overnight was filed under the next day.
    reviewed_at: new Date().toISOString(),
  } });

  if (error) console.error(`Error logging SRS review for ${wordId}:`, error);
}

/**
 * Upsert many word-progress rows in a single request. Used by the one-time
 * backfill so repairing hundreds of words is one round-trip, not a write burst.
 */
export async function upsertWordProgressBatch(
  userId: string,
  rows: { wordId: string; mastery: string; difficulty: number | null; timesSeen: number; streak: number; lastSeenTs: number }[]
) {
  if (rows.length === 0) return;
  // last_seen_at is NOT NULL: a bad lastSeenTs (0/NaN/undefined) would make
  // `new Date(ts).toISOString()` throw and abort the ENTIRE batch, so a single
  // legacy row could silently sink every other write. Coerce to a valid instant.
  const payload = rows
    .filter(r => r.wordId)
    .map(r => {
      const ts = Number.isFinite(r.lastSeenTs) && r.lastSeenTs > 0 ? r.lastSeenTs : Date.now();
      return {
        user_id: userId,
        word_id: r.wordId,
        mastery_level: r.mastery,
        difficulty: r.difficulty ?? null,
        times_seen: r.timesSeen ?? 0,
        streak: r.streak ?? 0,
        last_seen_at: new Date(ts).toISOString(),
      };
    });
  if (payload.length === 0) return;

  const { error } = await send({ t: 'upsert', table: 'user_word_progress', rows: payload });

  if (error) console.error('Error batch-syncing word progress:', error);
}

/**
 * Re-send whole word rows (grade, schedule, intake) with their own clocks: the
 * sync's repair for schedules this device has newer than the server.
 */
export async function pushWordSchedules(
  userId: string,
  words: { wordId: string; w: { mastery: string; difficulty?: number | null; timesSeen: number; streak: number; lastSeenTs: number }
    & SrsSyncFields & { intakeStatus?: string | null; promotedTs?: number | null; scheduleTs?: number | null } }[],
) {
  const rows = words.filter(({ wordId }) => wordId).map(({ wordId, w }) => {
    const seen = Number.isFinite(w.lastSeenTs) && w.lastSeenTs > 0 ? w.lastSeenTs : Date.now();
    const clock = Math.max(w.scheduleTs ?? 0, w.lastReviewedTs ?? 0) || seen;
    return {
      user_id: userId,
      word_id: wordId,
      mastery_level: w.mastery,
      difficulty: w.difficulty ?? null,
      times_seen: w.timesSeen ?? 0,
      streak: w.streak ?? 0,
      last_seen_at: new Date(seen).toISOString(),
      stability: w.stability ?? null,
      fsrs_difficulty: w.fsrsDifficulty ?? null,
      due_at: w.dueAt == null ? null : new Date(w.dueAt).toISOString(),
      last_reviewed_at: w.lastReviewedTs == null ? null : new Date(w.lastReviewedTs).toISOString(),
      interval_days: w.intervalDays ?? null,
      reps: w.reps ?? 0,
      lapses: w.lapses ?? 0,
      srs_status: w.srsStatus ?? null,
      intake_status: 'active', // only active words are re-sent (store.ts)
      promoted_at: w.promotedTs == null ? null : new Date(w.promotedTs).toISOString(),
      schedule_updated_at: new Date(clock).toISOString(),
    };
  });
  if (rows.length === 0) return;
  const { error } = await send({ t: 'upsert', table: 'user_word_progress', rows });
  if (error) console.error('Error re-sending word schedules:', error);
}

/** A word's full re-classified state after a study-pacing reset (forward-reseed / re-queue). */
export interface PacingResetRow {
  wordId: string;
  mastery: string;
  difficulty: number | null;
  timesSeen: number;
  streak: number;
  lastSeenTs: number;
  intakeStatus: string | null;
  promotedTs: number | null;
  stability: number | null;
  fsrsDifficulty: number | null;
  dueAt: number | null;          // ms epoch
  lastReviewedTs: number | null; // ms epoch
  intervalDays: number | null;
  reps: number | null;
  lapses: number | null;
  srsStatus: string | null;
}

/**
 * Persist a study-pacing reset (the flood fix) — one bulk write per chunk. UNLIKE the
 * present-only upserts elsewhere, this one WRITES nulls: re-queuing a word must clear
 * its synthetic schedule (stability/due_at/… → null), and forward-reseeding writes a
 * fresh schedule, so every scheduling column is set explicitly. Chunked so a 2000+
 * word back-catalog is a handful of round-trips, not one giant payload. See
 * docs/study-pacing-flood-fix.md.
 */
export async function resetStudyPacingBatch(userId: string, rows: PacingResetRow[]) {
  const CHUNK = 500;
  const now = Date.now(); // a deliberate re-schedule: newer than anything on the server
  for (let i = 0; i < rows.length; i += CHUNK) {
    const payload = rows.slice(i, i + CHUNK)
      .filter((r) => r.wordId)
      .map((r) => {
        const ts = Number.isFinite(r.lastSeenTs) && r.lastSeenTs > 0 ? r.lastSeenTs : Date.now();
        return {
          user_id: userId,
          word_id: r.wordId,
          mastery_level: r.mastery,
          difficulty: r.difficulty,
          times_seen: r.timesSeen ?? 0,
          streak: r.streak ?? 0,
          last_seen_at: new Date(ts).toISOString(),
          intake_status: r.intakeStatus,
          promoted_at: r.promotedTs == null ? null : new Date(r.promotedTs).toISOString(),
          stability: r.stability,
          fsrs_difficulty: r.fsrsDifficulty,
          due_at: r.dueAt == null ? null : new Date(r.dueAt).toISOString(),
          last_reviewed_at: r.lastReviewedTs == null ? null : new Date(r.lastReviewedTs).toISOString(),
          interval_days: r.intervalDays,
          reps: r.reps ?? 0,
          lapses: r.lapses ?? 0,
          srs_status: r.srsStatus,
          schedule_updated_at: new Date(now).toISOString(),
        };
      });
    if (payload.length === 0) continue;
    const { error } = await send({ t: 'upsert', table: 'user_word_progress', rows: payload });
    if (error) { console.error('Error syncing study-pacing reset:', error); return; }
  }
}

export async function logStudyEventToSupabase(
  userId: string, 
  wordId: string, 
  action: 'seen' | 'lookup' | 'mastery_change',
  metadata?: any
) {
  const { error } = await send({ t: 'insert', table: 'study_history', row: {
    user_id: userId,
    word_id: wordId,
    action,
    metadata,
  } });
    
  if (error) console.error(`Error logging study event for ${wordId}:`, error);
}

export async function fetchUserPreferences(userId: string) {
  const { data, error } = await supabase
    .from('user_preferences')
    .select('*')
    .eq('user_id', userId)
    .single();
    
  if (error && error.code !== 'PGRST116') { // PGRST116 = no rows
    console.error('Error fetching preferences:', error);
    return null;
  }
  return data;
}

export async function upsertUserPreferences(
  userId: string,
  prefs: {
    jlpt_level?: number | null;
    rtk_level?: number | null;
    study_mode?: string;
    vocab_mode?: string;
    furigana_mode?: string;
    reading_intensity?: string;
    target_paragraphs_full?: number;
    target_paragraphs_partial?: number;
    target_paragraphs_snippet?: number;
    new_words_per_day?: number;
    feed_topics?: string[];
    song_frequency?: 'off' | 'every_other_day' | 'daily';
    song_styles?: string[];
    podcast_cast?: string[];
    podcast_personas?: Record<string, string>;
    song_cover_style?: string | null;
    grammar_progress?: Record<string, { mastery: 'hard' | 'medium' | 'easy'; auto?: boolean; days?: string[] }>;
    /** IANA zone, so overnight jobs know the learner's "today" (database/40). */
    timezone?: string;
    tutor_hand?: 'right' | 'left';
    tutor_prefs?: { correction?: string; asides?: string };
  }
) {
  const { error } = await send({ t: 'upsert', table: 'user_preferences', rows: { user_id: userId, ...prefs } });
  if (error) console.error('Error upserting preferences:', error);
}

