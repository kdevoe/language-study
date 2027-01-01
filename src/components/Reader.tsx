import React, { useState, useEffect } from 'react';
import { useReadingTime } from '../hooks/useReadingTime';
import { useTutorScreen } from './tutor/TutorProvider';
import { FuriganaText, HitWeight } from './FuriganaText';
import type { MasteryLevel } from '../services/store';
import { YugenBox } from './YugenBox';
import { WordModal, WordDetails } from './WordModal';
import {
  rewriteArticleWithGemini,
  requestWorkPart,
  PART_POLL_MS,
  PART_POLL_TRIES,
  isPartInProgressError,
  saveWorkReadingPosition,
  fetchProcessedArticleById,
  isPositionAhead,
  workPartArticleId,
  NewsArticle,
  type WorkReadingPosition,
} from '../services/api';
import { sessionUserId } from '../services/supabase';
import { enrichArticle, isEnriched } from '../services/enrich';
import { useAppStore } from '../services/store';
import { canonicalWordKey } from '../services/wordKey';
import { useWordLookup } from '../hooks/useWordLookup';
import { grammarForTexts, pointOf, pointsTouching, toHit } from '../services/grammar/reader';
import type { GrammarMatch } from '../services/grammar/engine';
import { Bookmark, ChevronDown, Headphones } from 'lucide-react';
import { PodcastSheet } from './PodcastSheet';
import { PartsSheet } from './PartsSheet';
import { muteChromeScroll } from '../services/chromeScroll';


interface ReaderProps {
  initialArticle?: any;
  onComplete?: () => void;
  /** Long-form: swap the Reader to another part (App re-keys by article id),
   *  pre-scrolled to `resumeBlock` (0 = the top). */
  onOpenPart?: (article: NewsArticle, resumeBlock: number) => void;
  /** Long-form しおり: the furthest point read in this work. Saves only move it
   *  forward, so going back to re-read never loses the place. */
  bookmark?: WorkReadingPosition | null;
  onBookmark?: (position: WorkReadingPosition) => void;
  /** Long-form invisible resume: pre-scroll so this block sits mid-screen. */
  resumeBlockIndex?: number;
  /** A podcast episode was requested from this article (App shows a toast). */
  onPodcastQueued?: () => void;
}

const DEV_MODE = import.meta.env.VITE_DEV_MODE === 'true';

async function resolveUserId(): Promise<string | null> {
  if (DEV_MODE) return 'dev-user';
  return sessionUserId();
}

// Minimal shape needed to grade a word: definition details (for a never-seen word)
// and a jmdict id fallback. Article tokens carry more, but this is all grading reads.
type GradeToken = { details?: WordDetails; jmdict_entry_id?: string; lemma?: string; text?: string };

// Deterministic tap-target sizing. Kanji content words (furigana present) are
// the ones users actually look up, so they get the widest hit area; short kana
// tokens are almost always particles/grammatical glue, so they yield to their
// neighbors. Already-mastered words don't need a big target either.
function hitWeightFor(text: string, furigana?: string, mastery?: MasteryLevel): HitWeight {
  const hasKanji = !!furigana && furigana.trim() !== '';
  if (hasKanji) return mastery === 'easy' ? 'mid' : 'hi';
  return [...text].length <= 2 ? 'lo' : 'mid';
}

export function Reader({ initialArticle, onComplete, onOpenPart, bookmark, onBookmark, resumeBlockIndex, onPodcastQueued }: ReaderProps) {
  
  const [loading, setLoading] = useState(false);
  const [loadingStep, setLoadingStep] = useState<string>("Initializing feed...");
  const [loadingArticleTitle, setLoadingArticleTitle] = useState<string>("");
  
  const [clickedWords, setClickedWords] = useState<Set<string>>(new Set());
  // Companion podcast (design-system §6.2): the headphone icon opens the
  // create sheet with this article as the source; it darkens once requested.
  const [podcastSheetOpen, setPodcastSheetOpen] = useState(false);
  const [podcastQueued, setPodcastQueued] = useState(false);
  // Word / sentence lookup (WordModal) — shared with the podcast player. A
  // looked-up word counts as clicked so grade-on-visible skips it.
  const lookup = useWordLookup({
    onWordTouched: (key) => setClickedWords(prev => new Set(prev).add(key)),
    grades: true,
  });

  // ── Grade-on-visible ──────────────────────────────────────────────────────
  // A word is graded ('skip') once it has been FULLY on screen (no partial clip)
  // for a short dwell, so reading is tracked wherever the reader leaves off — not
  // only on reaching the end. Replaces the old end-of-article sweep, which graded
  // every word whether or not it was ever scrolled into view.
  const DWELL_MS = 500; // must stay fully visible this long to count as "read"
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const visObserverRef = React.useRef<IntersectionObserver | null>(null);
  const dwellTimersRef = React.useRef<Map<string, number>>(new Map());
  const gradedRef = React.useRef<Set<string>>(new Set());
  const gradedArticleIdRef = React.useRef<string | null>(null);
  // Richest token per gradeable lemma in the current article (carries details /
  // jmdict id so a never-seen word can be stored and JLPT-seeded).
  const wordPayloadsRef = React.useRef<Map<string, GradeToken>>(new Map());
  // Latest clickedWords / grader for the observer callbacks, mirrored into refs so
  // the observer never has to re-subscribe.
  const clickedWordsRef = React.useRef(clickedWords);
  const gradeRef = React.useRef<(key: string) => void>(() => {});

  const segmenter = React.useMemo(() => {
    try {
      return new (Intl as any).Segmenter('ja-JP', { granularity: 'word' });
    } catch { return null; }
  }, []);
  
  // Narrow, per-field subscriptions so the Reader re-renders ONLY when something it
  // actually renders changes. The old selector-less `useAppStore()` subscribed to the
  // whole store, so any background `articlesCache` write (the server buffer surfacing a
  // freshly-produced article mid-session) re-rendered the open Reader for nothing.
  // `articlesCache` is read imperatively in `loadArticle` (once, at open) — it needs no
  // reactive subscription. Actions are stable references in Zustand, so subscribing to
  // them never triggers a re-render.
  const currentArticle = useAppStore(s => s.currentArticle);
  const wordDatabase = useAppStore(s => s.wordDatabase);
  const readerFontSize = useAppStore(s => s.readerFontSize);
  const readerFontWeight = useAppStore(s => s.readerFontWeight);
  const saveWordDefinition = useAppStore(s => s.saveWordDefinition);
  const recordWordSeen = useAppStore(s => s.recordWordSeen);
  const applyDifficultyEvent = useAppStore(s => s.applyDifficultyEvent);
  const setCurrentArticle = useAppStore(s => s.setCurrentArticle);
  const saveProcessedArticle = useAppStore(s => s.saveProcessedArticle);

  // Keep the observer's view of mutable state fresh without re-creating it.
  clickedWordsRef.current = clickedWords;

  // ── Long-form parts (docs/long-form-content-design.md §3, §5) ─────────────
  // A part is a regular article whose content carries workId/partIndex/partCount.
  // Everything below is inert for news articles (workId absent).
  const workId: string | undefined = currentArticle?.workId;
  const partIndex: number = currentArticle?.partIndex ?? 1;
  const partCount: number = currentArticle?.partCount ?? 1;
  const hasNextPart = !!workId && partIndex < partCount;

  const [nextPartState, setNextPartState] = useState<'idle' | 'preparing' | 'ready' | 'failed'>('idle');
  const nextPartArticleRef = React.useRef<NewsArticle | null>(null);
  const jitFiredRef = React.useRef<string | null>(null); // article id JIT already fired for
  const retriedRef = React.useRef<string | null>(null);  // article id a failed JIT was retried for
  const nextPartStateRef = React.useRef(nextPartState);
  nextPartStateRef.current = nextPartState;
  const posSaveTimerRef = React.useRef<number | null>(null);

  // JIT-prepare part N+1, as soon as this part opens: it takes about 4 minutes
  // to write. Tried again at ~60% if that failed (opened offline). Idempotent
  // per open part; polls through a server 409 (another invocation generating).
  const prepareNextPart = React.useCallback(async () => {
    if (!workId || !hasNextPart || !currentArticle?.id) return;
    if (jitFiredRef.current === currentArticle.id) return;
    jitFiredRef.current = currentArticle.id;
    const nextId = `lf-${workId}-p${partIndex + 1}`;
    const cached = useAppStore.getState().articlesCache[nextId];
    if (cached) {
      nextPartArticleRef.current = cached;
      setNextPartState('ready');
      return;
    }
    const userId = await resolveUserId();
    if (!userId) return;
    setNextPartState('preparing');
    const attempt = async (triesLeft: number): Promise<void> => {
      try {
        const article = await requestWorkPart(userId, workId, partIndex + 1);
        nextPartArticleRef.current = article;
        useAppStore.getState().saveProcessedArticle(article.id, article);
        setNextPartState('ready');
      } catch (e) {
        if (isPartInProgressError(e) && triesLeft > 0) {
          setTimeout(() => attempt(triesLeft - 1), PART_POLL_MS);
          return;
        }
        console.warn('[Reader] next-part preparation failed:', e);
        setNextPartState('failed');
      }
    };
    attempt(PART_POLL_TRIES);
  }, [workId, hasNextPart, partIndex, currentArticle?.id]);

  const retryNextPart = () => {
    jitFiredRef.current = null;
    setNextPartState('idle');
    prepareNextPart();
  };

  // The scroll effect reads the しおり through refs so a new bookmark doesn't
  // re-register it.
  const bookmarkRef = React.useRef(bookmark ?? null);
  bookmarkRef.current = bookmark ?? null;
  const onBookmarkRef = React.useRef(onBookmark);
  onBookmarkRef.current = onBookmark;

  // ── Part navigation: 目次 sheet, 前の部, しおりに戻る ─────────────────────
  const [partsSheetOpen, setPartsSheetOpen] = useState(false);
  const [partsUserId, setPartsUserId] = useState<string | null>(null);
  useEffect(() => { if (workId) resolveUserId().then(setPartsUserId); }, [workId]);

  const [openingPart, setOpeningPart] = useState(false);
  const openPart = async (index: number, resume = false) => {
    if (!workId || openingPart) return;
    const id = workPartArticleId(workId, index);
    let article: NewsArticle | null = useAppStore.getState().articlesCache[id] ?? null;
    if (!article) {
      const userId = await resolveUserId();
      if (!userId) return;
      setOpeningPart(true);
      article = await fetchProcessedArticleById(id, userId).catch(() => null);
      setOpeningPart(false);
    }
    if (!article || !mountedRef.current) return; // left while it loaded: stay where they went
    setPartsSheetOpen(false);
    const mark = bookmarkRef.current;
    onOpenPart?.(article, resume && mark?.partIndex === index ? mark.blockIndex : 0);
  };

  // しおりに戻る: only while reading a part before the しおり, and not once this
  // part's end is on screen (its break already offers the way forward).
  const endRef = React.useRef<HTMLDivElement | null>(null);
  const [endInView, setEndInView] = useState(false);
  useEffect(() => {
    const el = endRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setEndInView(entry.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  });
  // Time on the article and reaching its end feed learner memory (database/36).
  useReadingTime(loading ? undefined : currentArticle?.id, endInView && !loading);

  // Lookups made while this article is open name it in the study log.
  const articleId = currentArticle?.id;
  const articleTitle = currentArticle?.title;
  useEffect(() => {
    if (!articleId) return;
    useAppStore.getState().setReadingArticle({ id: articleId, title: articleTitle ?? '' });
    return () => useAppStore.getState().setReadingArticle(null);
  }, [articleId, articleTitle]);

  // ハルカ sees the article and the paragraph on screen when she opens here.
  useTutorScreen(() => {
    if (!currentArticle?.id || loading) return null;
    const els = Array.from(document.querySelectorAll<HTMLElement>('[data-block-idx]'));
    const mid = window.innerHeight * 0.45;
    const at = els.find((el) => el.getBoundingClientRect().bottom > mid) ?? els[els.length - 1];
    const paraNo = at ? els.indexOf(at) + 1 : 0;
    const paraText = at?.textContent?.trim().slice(0, 400) ?? '';
    const title = currentArticle.title ?? '';
    const shortTitle = title.length > 12 ? `${title.slice(0, 12)}…` : title;
    const part = workId ? `, part ${partIndex} of ${partCount} of a long read`
      : currentArticle.date ? `, a news story dated ${currentArticle.date}` : '';
    return {
      screen: 'reader',
      chip: paraNo ? `${shortTitle} · 段落${paraNo}` : shortTitle,
      detail: `They are reading "${title}" (article id ${currentArticle.id}${part}).${paraText ? ` Paragraph ${paraNo} on screen: 「${paraText}」` : ''}`,
    };
  });
  const behindBookmark = !!workId && !!bookmark && partIndex < bookmark.partIndex;

  // Quiet serif links under a part's end: back one part, and the 目次.
  const linkStyle: React.CSSProperties = { background: 'none', border: 'none', cursor: 'pointer', fontSize: '0.92rem', color: 'var(--text-muted)', padding: '0.3rem 0.2rem' };
  const partLinks = workId && partCount > 1 ? (
    <div style={{ display: 'flex', justifyContent: 'center', gap: '1.6rem', marginTop: '1.4rem' }}>
      {partIndex > 1 && <button className="serif" onClick={() => openPart(partIndex - 1)} style={linkStyle}>前の部</button>}
      <button className="serif" onClick={() => setPartsSheetOpen(true)} style={linkStyle}>目次</button>
    </div>
  ) : null;

  // Scroll: fire the JIT trigger past ~60%, and persist the reading position
  // (debounced) so reopening the work resumes invisibly (design §5).
  useEffect(() => {
    if (!workId || !currentArticle) return;
    const totalBlocks: number = currentArticle.blocks?.length ?? 0;
    const checkJit = () => {
      const progress = (window.scrollY + window.innerHeight) / Math.max(1, document.documentElement.scrollHeight);
      if (progress > 0.6 && hasNextPart && nextPartStateRef.current === 'failed' && retriedRef.current !== currentArticle.id) {
        retriedRef.current = currentArticle.id;
        jitFiredRef.current = null;
        prepareNextPart();
      }
    };
    const onScroll = () => {
      checkJit();
      if (posSaveTimerRef.current) clearTimeout(posSaveTimerRef.current);
      posSaveTimerRef.current = window.setTimeout(async () => {
        // First block still (partly) on screen = the reader's spot.
        const els = Array.from(contentRef.current?.querySelectorAll<HTMLElement>('[data-block-idx]') ?? []);
        if (els.length === 0) return;
        const at = els.find((el) => el.getBoundingClientRect().bottom > 120) ?? els[els.length - 1];
        const blockIndex = Number(at.dataset.blockIdx) || 0;
        const percent = Math.min(1, ((partIndex - 1) + (totalBlocks > 0 ? blockIndex / totalBlocks : 0)) / partCount);
        const position = { partIndex, blockIndex, percent };
        // The saved position is the しおり (furthest point): re-reading an earlier
        // part or paragraph leaves it where it is.
        if (!isPositionAhead(position, bookmarkRef.current)) return;
        bookmarkRef.current = position;
        onBookmarkRef.current?.(position);
        const userId = await resolveUserId();
        if (userId) saveWorkReadingPosition(workId, userId, position);
      }, 1500);
    };
    // (Position saves stay scroll-driven so a quick open/close can't overwrite a
    // saved spot with block 0.)
    if (hasNextPart) prepareNextPart();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (posSaveTimerRef.current) clearTimeout(posSaveTimerRef.current);
    };
  }, [workId, currentArticle, hasNextPart, partIndex, partCount, prepareNextPart]);

  // Invisible resume (design §5): once this part's content is up, pre-scroll so
  // the first unread block sits mid-screen — a little read text above for
  // context, no marker. Runs once per article id (enrichment swaps keep the spot).
  const resumedForIdRef = React.useRef<string | null>(null);
  useEffect(() => {
    if (!currentArticle || currentArticle.id !== initialArticle?.id) return;
    if (!resumeBlockIndex || resumeBlockIndex <= 0) return;
    if (resumedForIdRef.current === currentArticle.id) return;
    resumedForIdRef.current = currentArticle.id;
    requestAnimationFrame(() => {
      const els = Array.from(contentRef.current?.querySelectorAll<HTMLElement>('[data-block-idx]') ?? []);
      if (els.length === 0) return;
      const el = els.find((e) => Number(e.dataset.blockIdx) >= resumeBlockIndex) ?? els[els.length - 1];
      const y = el.getBoundingClientRect().top + window.scrollY - window.innerHeight * 0.35;
      // Not a user scroll: keep the header up so the way back stays in reach.
      muteChromeScroll();
      window.scrollTo({ top: Math.max(0, y) });
    });
  }, [currentArticle, initialArticle?.id, resumeBlockIndex]);

  // Grade one word as a 'skip' (read past without a lookup). Idempotent per article
  // session, and a no-op for words the reader tapped (those go through the click path).
  const gradeWordByKey = (key: string) => {
    if (gradedRef.current.has(key)) return;
    if (clickedWordsRef.current.has(key)) return;
    const token = wordPayloadsRef.current.get(key);
    if (!token) return;
    const details = token.details;
    const entryId = details?.jmdictEntryId || token.jmdict_entry_id;
    // Only an entry id makes a token dictionary-linked. Fallback details from a
    // partially-failed enrichment (reading-only, empty meaning, no entry id) must
    // not be trusted here: grading off them stored degraded records — conjugated
    // reading, blank meaning, no JLPT (→ stuck in Progress's "Other") — that can
    // never sync. While the article isn't fully enriched the link may still
    // arrive, so defer: leave the word un-marked and it grades correctly once
    // enrichment swaps in linked tokens and it scrolls into view again.
    const linked = !!entryId;
    if (!linked) {
      const blocks = useAppStore.getState().currentArticle?.blocks;
      if (blocks && !isEnriched(blocks)) return;
    }
    gradedRef.current.add(key);
    const jlptLevel = details?.jlptLevel;
    // Make sure a never-seen word exists before grading it (read latest store state).
    const existing = useAppStore.getState().wordDatabase[key];
    const surface = details?.word ?? token.lemma ?? token.text ?? key;
    if (!existing) {
      saveWordDefinition(key, linked && details
        ? { reading: details.reading, meaning: details.meaning, surface, jlptLevel: details.jlptLevel, jlptDerived: details.jlptDerived, freqRank: details.freqRank, furiganaMap: details.furiganaMap, pos: details.pos, jmdictEntryId: entryId }
        : { reading: details?.reading || '...', meaning: 'Implicitly parsed context', surface, furiganaMap: details?.furiganaMap, jmdictEntryId: entryId });
    } else if (linked && details && existing.jlptLevel == null && details.jlptLevel != null) {
      // Self-heal: the word was first stored before enrichment linked it (so it had
      // no JLPT and sat in Progress's "Other"). Now that we have dictionary details,
      // patch in the level and full definition.
      saveWordDefinition(key, { reading: details.reading, meaning: details.meaning, surface, jlptLevel: details.jlptLevel, jlptDerived: details.jlptDerived, freqRank: details.freqRank, furiganaMap: details.furiganaMap, pos: details.pos, jmdictEntryId: entryId });
    }
    recordWordSeen(key, true);
    // A word this article explains in a yugen-box was read with its meaning beside
    // it: exposure, not a recall, so it isn't graded. That's how leeches are placed
    // (docs/word-routing.md): meeting one glossed re-teaches it, and only a later
    // bare meeting or card says whether it stuck.
    const glossed = (useAppStore.getState().currentArticle?.blocks ?? [])
      .some((b) => b.type === 'yugen-box' && (b.keyword === surface || b.keyword === token.lemma || b.keyword === details?.word));
    if (glossed) return;
    // Count the read either way, but only seed a difficulty when the word is
    // dictionary-linked (entry id present). A wholly unlinkable word stays
    // ungraded rather than being guessed as hard.
    if (linked) applyDifficultyEvent(key, 'skip', jlptLevel);
  };
  gradeRef.current = gradeWordByKey;

  // Stable ref callback so re-renders don't churn observation. Reads each word's key
  // from data-grade-key, so one shared function serves every word element.
  const observeWord = React.useCallback((el: HTMLElement | null) => {
    if (el) visObserverRef.current?.observe(el);
  }, []);

  const mountedRef = React.useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);


  // Tokenize + dictionary-link the article on the client, then swap in the
  // enriched blocks and cache them. Runs in the background so the raw text shows
  // immediately (sub-second flash on the very first session, then dict-cached).
  const enrichInBackground = (article: any) => {
    if (!article || isEnriched(article.blocks)) return;
    enrichArticle(article.blocks)
      .then((blocks) => {
        const enriched = { ...article, blocks };
        if (article.id) saveProcessedArticle(article.id, enriched);
        // Only if this article is still the open one. Each part or article has its
        // own Reader, so this can land after the learner moved on; checked against
        // this Reader's own state, it replaced the article being read with the one
        // before it, and the new Reader sat on its loading screen (Dec 31 2026).
        if (useAppStore.getState().currentArticle?.id === article.id) setCurrentArticle(enriched);
      })
      .catch((e) => console.warn('[Reader] enrichment failed:', e));
  };

  const loadArticle = async () => {
    // 1. Check Cache first for instant return. Read imperatively — the Reader has no
    // reactive subscription to articlesCache (see the store hooks above).
    const articlesCache = useAppStore.getState().articlesCache;
    if (initialArticle?.id && articlesCache[initialArticle.id]) {
      const cached = articlesCache[initialArticle.id];
      setCurrentArticle(cached);
      setLoading(false);
      enrichInBackground(cached);
      return;
    }

    // 2. Atomic state clearing
    setCurrentArticle(null);
    setLoading(true);
    setLoadingStep("Initializing reader...");
    setLoadingArticleTitle(initialArticle?.title || "読書家");
    setClickedWords(new Set());
    lookup.clearSelection();
    

      
      
    // Use the specific article passed from the Hub
    const selectedRaw = initialArticle;

    if (selectedRaw) {
      setLoadingArticleTitle(selectedRaw.title);
      // Snippet for rewriting (limit to first block for speed)
      const snippet = selectedRaw.blocks?.[0]?.content?.[0]?.text || '';
      const rewrittenBlocks = await rewriteArticleWithGemini(
        selectedRaw.title, snippet, (step) => setLoadingStep(step)
      );
      const processed = { ...selectedRaw, blocks: rewrittenBlocks };
      if (!mountedRef.current) return; // the learner moved on
      setCurrentArticle(processed);
      // 3. Save to cache for next time
      if (selectedRaw.id) saveProcessedArticle(selectedRaw.id, processed);
      // 4. Tokenize + dictionary-link on the client, then swap in enriched blocks.
      enrichInBackground(processed);
    } else {
      // Emergency Fallback
      setLoading(false);
    }
    setLoading(false);
  };

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  // Each Reader instance is keyed to one article (App keys <Reader> by id), so load
  // THIS article on mount. Keying the load off `initialArticle.id` — rather than the
  // global `currentArticle` being null — means the feed no longer has to blank the
  // shared currentArticle to trigger a load, which used to flash the article you were
  // reading down to a spinner the instant you tapped a different one.
  useEffect(() => {
    if (currentArticle?.id !== initialArticle?.id) loadArticle();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialArticle?.id]);

  // Build the gradeable-word payload map for the article: the richest token per
  // lemma (details/jmdict id win), so a word can be stored and JLPT-seeded on grade.
  // Rebuilds when enrichment swaps in linked blocks.
  useEffect(() => {
    const map = new Map<string, GradeToken>();
    currentArticle?.blocks.forEach(b => {
      if (b.content) b.content.forEach(w => {
        if (!w.isInteractive && !w.furigana) return;
        // Canonical key: entry_id when linked (collapses conjugations/variants of one
        // entry), else lemma/surface. Matches the grade-key and clickedWords sets.
        const key = canonicalWordKey({ jmdictEntryId: w.details?.jmdictEntryId || w.jmdict_entry_id, lemma: w.lemma, word: w.details?.word, text: w.text });
        const existing = map.get(key);
        if (!existing || (!existing.details && (w.details || w.jmdict_entry_id))) map.set(key, w);
      });
    });
    wordPayloadsRef.current = map;
  }, [currentArticle]);

  // Watch every fully-visible word; grade it once it has dwelled on screen. This is
  // the sole grading path — words never scrolled into view stay ungraded by design.
  useEffect(() => {
    if (!currentArticle) return;

    // Reset session state only when the article itself changes, so a mid-read
    // enrichment swap (same id, new object) doesn't re-grade what's already done.
    const id = currentArticle.id ?? null;
    if (gradedArticleIdRef.current !== id) {
      gradedArticleIdRef.current = id;
      gradedRef.current = new Set();
    }
    const timers = dwellTimersRef.current; // stable across this effect's lifetime
    timers.forEach((t) => clearTimeout(t));
    timers.clear();

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.gradeKey;
        if (!key) continue;
        // threshold 1.0 => the whole word box is inside the viewport (no partial clip).
        const fullyVisible = entry.isIntersecting && entry.intersectionRatio >= 0.999;
        if (fullyVisible) {
          if (gradedRef.current.has(key)) { observer.unobserve(el); continue; }
          if (!timers.has(key)) {
            const timer = window.setTimeout(() => {
              timers.delete(key);
              gradeRef.current(key);
              observer.unobserve(el); // graded — stop watching this word
            }, DWELL_MS);
            timers.set(key, timer);
          }
        } else {
          // Scrolled away before the dwell completed — didn't actually read it.
          const timer = timers.get(key);
          if (timer) { clearTimeout(timer); timers.delete(key); }
        }
      }
    }, { threshold: [1.0] });

    visObserverRef.current = observer;
    // Observe words already in the DOM; observeWord handles ones mounted later.
    contentRef.current?.querySelectorAll<HTMLElement>('[data-grade-key]').forEach((el) => observer.observe(el));

    return () => {
      observer.disconnect();
      visObserverRef.current = null;
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, [currentArticle]);

  // ── Grammar points (#43) ──────────────────────────────────────────────────
  // Matched per paragraph at open, over the block's text (its items joined), so a
  // display piece's own offsets say which points it belongs to. Not stored with
  // the article: the rules change faster than articles get re-enriched.
  const [grammarByBlock, setGrammarByBlock] = useState<GrammarMatch[][]>([]);
  useEffect(() => {
    if (!currentArticle) return;
    let cancelled = false;
    const texts = currentArticle.blocks.map((b) =>
      b.type === 'paragraph' ? (b.content?.map((c) => c.text).join('') ?? b.text ?? null) : null,
    );
    grammarForTexts(texts)
      .then((m) => { if (!cancelled) setGrammarByBlock(m); })
      .catch((e) => console.warn('[grammar] matching failed; reading without it:', e));
    return () => { cancelled = true; };
  }, [currentArticle]);

  // Whole-article text handed to the sentence translator for context.
  const articleContext = currentArticle?.blocks.map(b => b.content?.map(c => c.text).join('')).join('\n') || '';

  const renderParagraph = (block: any, blockIdx: number) => {
    // Before client enrichment finishes, a block may carry only raw text — render
    // it as one segment so the text (and sentence-tap) work during the brief flash.
    const content: any[] = block.content ?? (block.text ? [{ text: block.text }] : []);

    // 1. Group tokens into sentences, noting each token's offset in the block text
    // (where grammar matches are measured).
    const matches = grammarByBlock[blockIdx] ?? [];
    const lit = lookup.litSpan?.block === blockIdx ? lookup.litSpan : null;
    const offsetOf = new Map<object, number>();
    const sentences: any[][] = [];
    let currentSent: any[] = [];
    let off = 0;
    content.forEach((seg: any) => {
      offsetOf.set(seg, off);
      off += seg.text.length;
      currentSent.push(seg);
      if (seg.text.match(/[。！？\n]/)) {
        sentences.push(currentSent);
        currentSent = [];
      }
    });
    if (currentSent.length > 0) sentences.push(currentSent);

    return sentences.map((sentTokens, sIdx) => {
      const sentText = sentTokens.map(t => t.text).join('');
      const sentenceId = `${blockIdx}-${sIdx}`;
      const sentStart = offsetOf.get(sentTokens[0]) ?? 0;
      const hitFor = (m: GrammarMatch) => toHit(m, blockIdx, sentText, sentStart);
      const sentPoints = matches.filter(m => m.start >= sentStart && m.start < sentStart + sentText.length).map(hitFor);
      // The part of the piece at [start, start + length) inside the open point's span.
      const litRange = (start: number, length: number): [number, number] | undefined => {
        if (!lit || lit.end <= start || start + length <= lit.start) return undefined;
        return [Math.max(lit.start, start) - start, Math.min(lit.end, start + length) - start];
      };
      const withLit = (text: string, start: number) => {
        const r = litRange(start, text.length);
        return r ? <>{text.slice(0, r[0])}<span className="grammar-lit">{text.slice(r[0], r[1])}</span>{text.slice(r[1])}</> : text;
      };

      // Render a run of non-interactive text, turning sentence-ending marks
      // (。！？) into tap targets that translate the whole sentence. Single-tap on
      // a word stays word-lookup; tapping the period is the non-conflicting way to
      // pull up the sentence (the double-tap gesture loses to the word's onClick).
      const renderText = (text: string, keyBase: string) =>
        text.split(/([。！？])/).filter(s => s !== '').map((part, idx) =>
          /[。！？]/.test(part) ? (
            <span
              key={`${keyBase}-p${idx}`}
              onClick={(e) => lookup.translateSentence(sentText, sentenceId, e, articleContext, sentPoints)}
              style={{ cursor: 'pointer', padding: '0 0.25em', margin: '0 -0.1em' }}
            >
              {part}
            </span>
          ) : (
            <span key={`${keyBase}-t${idx}`}>{part}</span>
          ),
        );

      return (
        <span 
          key={sentenceId} 
          className={lookup.activeHighlightId === sentenceId ? 'sentence-highlight' : ''}
          onDoubleClick={(e) => lookup.translateSentence(sentText, sentenceId, e, articleContext, sentPoints)}
        >
          {sentTokens.map((segment, j) => {
            if (segment.furigana || segment.isInteractive) {
              // Canonical key (entry_id when linked, else lemma/surface) — must match
              // the payload map and clickedWords so grading dedups correctly.
              const gradeKey = canonicalWordKey({ jmdictEntryId: segment.details?.jmdictEntryId || segment.jmdict_entry_id, lemma: segment.lemma, word: segment.details?.word, text: segment.text });
              return (
                // Inline wrapper carries the grade key and is the intersection target,
                // so "fully visible for a dwell" grades this word (see grade-on-visible).
                <span key={`${sentenceId}-${j}`} ref={observeWord} data-grade-key={gradeKey} style={{ display: 'inline' }}>
                  <FuriganaText
                    word={segment.text}
                    furigana={segment.furigana}
                    hitWeight={hitWeightFor(segment.text, segment.furigana, wordDatabase[gradeKey]?.mastery)}
                    isSelected={lookup.activeHighlightId === `${sentenceId}-${j}`}
                    lit={litRange(offsetOf.get(segment) ?? 0, segment.text.length)}
                    onClick={(e) => {
                      const tid = `${sentenceId}-${j}`;
                      const start = offsetOf.get(segment) ?? 0;
                      const end = start + segment.text.length;
                      const patterns = pointsTouching(matches, start, end).map(hitFor);
                      // Look up by lemma (鎮める) when we have it, not the surface form (鎮めて).
                      const word = segment.lemma ?? segment.text;
                      // A word wholly inside a point (なりません, 前 in 〜前に) opens the
                      // point first, with the word one tap away.
                      const point = pointOf(matches, start, end);
                      if (point) lookup.openGrammar(hitFor(point), e, tid, { word: segment.details?.word ?? word, details: segment.details, jmdictEntryId: segment.jmdict_entry_id, sentText, patterns });
                      else if (segment.details) lookup.openWord(segment.details as WordDetails, sentText, e, tid, patterns);
                      else lookup.lookupWord(word, sentText, e, tid, segment.jmdict_entry_id, patterns);
                    }}
                  />
                </span>
              );
            }
            if (segmenter) {
              const words = Array.from((segmenter as any).segment(segment.text));
              const segStart = offsetOf.get(segment) ?? 0;
              return words.map((w: any, index: number) => {
                if (!w.isWordLike) return <span key={`${sentenceId}-${j}-${index}`}>{renderText(w.segment, `${sentenceId}-${j}-${index}`)}</span>;
                const isWide = [...w.segment].length > 2;
                const start = segStart + w.index;
                const end = start + w.segment.length;
                const tid = `${sentenceId}-${j}-${index}`;
                return (
                  <span
                    key={tid}
                    className={lookup.activeHighlightId === tid ? 'word-highlight' : ''}
                    onClick={(e) => {
                      // Grammar glue (ば, ので, います) opens its point; anything else
                      // looks the piece up as before.
                      const point = pointOf(matches, start, end);
                      if (point) lookup.openGrammar(hitFor(point), e, tid);
                      else lookup.lookupWord(w.segment, sentText, e, tid, undefined, pointsTouching(matches, start, end).map(hitFor));
                    }}
                    style={{
                      cursor: 'pointer',
                      position: 'relative',
                      ...(isWide
                        ? { paddingLeft: '0.15em', paddingRight: '0.15em', marginLeft: '-0.15em', marginRight: '-0.15em', zIndex: 2 }
                        : { zIndex: 1 }),
                    }}
                  >
                    {withLit(w.segment, start)}
                  </span>
                );
              });
            }
            return <span key={`${sentenceId}-${j}`}>{renderText(segment.text, `${sentenceId}-${j}`)}</span>;
          })}
        </span>
      );
    });
  };

  // Render content only when the loaded article IS this Reader's article. On mount the
  // shared `currentArticle` may still hold the PREVIOUS article for a frame (until the
  // load effect runs) — gating on identity shows this article's loading state instead
  // of briefly flashing the old article's text under the new one.
  if (loading || !currentArticle || currentArticle.id !== initialArticle?.id) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', minHeight: '60vh', textAlign: 'center', padding: '0 2rem' }}>
        <div className="lucide-spin" style={{ color: 'var(--text-main)', marginBottom: '1.5rem', width: '32px', height: '32px', border: '3px solid var(--border-light)', borderTopColor: 'var(--text-main)', borderRadius: '50%' }} />
        <h2 className="serif fade-in" style={{ fontSize: '1.25rem', color: 'var(--text-main)', marginBottom: '1rem' }}>{loadingArticleTitle || '読書家'}</h2>
        <div className="fade-in" style={{ padding: '1rem 1.5rem', backgroundColor: 'var(--bg-card)', borderRadius: '16px', width: '100%', maxWidth: '400px' }}>
          <p style={{ color: 'var(--text-main)', fontSize: '0.9rem', fontWeight: 600, fontFamily: 'monospace' }}>{loadingStep}</p>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* key pins the fade-in to the article identity: `enrichInBackground` swaps in a
          NEW currentArticle object (same id) once readings are linked, mid-read. Keying
          by id lets React reconcile in place across that swap — the furigana appears
          without remounting, so the `fade-in` animation never replays as a flash. The
          animation plays only on a genuine open (the loading → loaded branch flip). */}
      <div key={currentArticle.id} ref={contentRef} className="reading-content fade-in" style={{ paddingBottom: 0, fontSize: `calc(${readerFontSize || 18}px * var(--reader-scale))`, fontWeight: readerFontWeight || 500 }}>
        <div style={{ marginBottom: '3rem' }}>
          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '1rem' }}>
            <span style={{ backgroundColor: 'var(--bg-card)', padding: '0.2rem 0.6rem', borderRadius: '4px' }}>{currentArticle.category}</span>
            {partCount > 1 && (
              <button
                onClick={() => setPartsSheetOpen(true)}
                aria-label="目次を開く"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', background: 'none', border: 'none', padding: '0.2rem 0', cursor: 'pointer', fontSize: 'inherit', color: 'inherit' }}
              >
                第{partIndex}部 / 全{partCount}部
                <ChevronDown size={13} strokeWidth={1.5} />
              </button>
            )}
            <span>{currentArticle.readTime}</span>
            <button
              onClick={() => setPodcastSheetOpen(true)}
              aria-label="ポッドキャストにする"
              style={{ marginLeft: 'auto', background: 'none', border: 'none', padding: '0.25rem', cursor: 'pointer', display: 'flex', alignItems: 'center', color: podcastQueued ? 'var(--text-main)' : 'var(--text-muted)', transition: 'color 0.4s cubic-bezier(0.4, 0, 0.2, 1)' }}
            >
              <Headphones size={20} strokeWidth={1.5} />
            </button>
          </div>
          <h1 className="serif" style={{ fontSize: '2.5rem', lineHeight: 1.3, marginBottom: '2rem', color: 'var(--text-main)' }}>
            {currentArticle.title}
          </h1>
          <div style={{ width: '40px', height: '1px', backgroundColor: 'var(--text-muted)', marginBottom: '2rem' }} />
        </div>

        {currentArticle.blocks.map((block, i) => {
          // data-block-idx anchors long-form resume (invisible pre-scroll) and
          // the debounced reading-position save.
          if (block.type === 'paragraph') return <p key={i} data-block-idx={i} style={{ lineHeight: 2.2 }}>{renderParagraph(block, i)}</p>;
          if (block.type === 'yugen-box') return <YugenBox key={i} keyword={block.keyword!} reading={block.reading} description={block.description!} />;
          return null;
        })}

        {hasNextPart ? (
          /* Section break (design §5): replaces the 完了 capsule between parts —
             a quiet 部・完 line, overall percent, words-met recap, then the next
             part in the finish-button style (spinner while it JIT-prepares). */
          <div ref={endRef} style={{ textAlign: 'center', marginTop: '4rem', marginBottom: 'calc(2rem + env(safe-area-inset-bottom))' }}>
            <div className="serif" style={{ fontSize: '1.25rem', color: 'var(--text-main)', marginBottom: '0.7rem' }}>第{partIndex}部・完</div>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', lineHeight: 1.8 }}>
              {/* Overall progress is the furthest point, so re-reading part 1 doesn't say 25%. */}
              作品全体の約{Math.round(Math.max(partIndex / partCount, bookmark?.percent ?? 0) * 100)}%を読みました
              {(gradedRef.current.size + clickedWords.size) > 0 && (
                <><br />この部で出会った言葉 {gradedRef.current.size + clickedWords.size}語</>
              )}
            </div>
            <div style={{ width: '40px', height: '1px', backgroundColor: 'var(--text-muted)', margin: '1.8rem auto' }} />
            {nextPartState === 'ready' && nextPartArticleRef.current ? (
              <button
                onClick={() => onOpenPart?.(nextPartArticleRef.current!, 0)}
                style={{
                  backgroundColor: 'transparent',
                  color: 'var(--text-main)',
                  padding: '0.75rem 2.5rem',
                  borderRadius: '100px',
                  fontWeight: 600,
                  border: '1px solid var(--border-light)',
                  cursor: 'pointer'
                }}
              >
                <span className="serif" style={{ fontSize: '1.1rem', verticalAlign: 'middle' }}>続きを読む</span>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginLeft: '0.7rem', verticalAlign: 'middle' }}>第{partIndex + 1}部へ</span>
              </button>
            ) : nextPartState === 'failed' ? (
              <button
                onClick={retryNextPart}
                style={{
                  backgroundColor: 'transparent',
                  color: 'var(--text-muted)',
                  padding: '0.75rem 2.5rem',
                  borderRadius: '100px',
                  fontWeight: 600,
                  border: '1px solid var(--border-light)',
                  cursor: 'pointer'
                }}
              >
                <span className="serif" style={{ fontSize: '1.1rem', verticalAlign: 'middle' }}>もう一度準備する</span>
              </button>
            ) : (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.6rem', color: 'var(--text-muted)', fontSize: '0.85rem', padding: '0.75rem 1.5rem' }}>
                <span className="lucide-spin" style={{ width: '14px', height: '14px', border: '2px solid var(--border-light)', borderTopColor: 'var(--text-muted)', borderRadius: '50%', display: 'inline-block' }} />
                第{partIndex + 1}部を準備中…
              </div>
            )}
            {partLinks}
          </div>
        ) : (
          /* Finish capsule: marks the article/work done. */
          <div ref={endRef} style={{ textAlign: 'center', marginTop: '4rem', marginBottom: 'calc(2rem + env(safe-area-inset-bottom))' }}>
             <button
               onClick={() => onComplete?.()}
               style={{
                 backgroundColor: 'transparent',
                 color: 'var(--text-muted)',
                 padding: '0.75rem 2.5rem',
                 borderRadius: '100px',
                 fontWeight: 600,
                 border: '1px solid var(--border-light)',
                 cursor: 'pointer'
               }}
             >
               <span className="serif" style={{ fontSize: '1.25rem', verticalAlign: 'middle' }}>完了</span>
             </button>
             {partLinks}
          </div>
        )}
      </div>

      <WordModal {...lookup.modalProps} />
      <PodcastSheet
        open={podcastSheetOpen}
        onClose={() => setPodcastSheetOpen(false)}
        onCreated={() => { setPodcastQueued(true); onPodcastQueued?.(); }}
        article={{ id: currentArticle.id, title: partCount > 1 ? `${currentArticle.title}（第${partIndex}部）` : currentArticle.title }}
      />
      {workId && partCount > 1 && (
        <>
          <PartsSheet
            open={partsSheetOpen}
            onClose={() => setPartsSheetOpen(false)}
            userId={partsUserId}
            workId={workId}
            workTitle={currentArticle.title}
            partIndex={partIndex}
            partCount={partCount}
            bookmark={bookmark ?? null}
            nextPartState={nextPartState}
            onPrepareNext={retryNextPart}
            onOpenPart={openPart}
          />
          {/* しおりに戻る: a white pill (design-system §6.11), only while behind the しおり. */}
          <button
            onClick={() => openPart(bookmark!.partIndex, true)}
            aria-hidden={!(behindBookmark && !endInView)}
            tabIndex={behindBookmark && !endInView ? 0 : -1}
            style={{
              position: 'fixed', left: '50%', bottom: 'calc(1.4rem + env(safe-area-inset-bottom))', zIndex: 30,
              // Hidden = slid past the bottom edge: its own height plus its bottom
              // offset (incl. the safe area) plus room for the shadow.
              transform: `translate(-50%, ${behindBookmark && !endInView ? '0' : 'calc(100% + 1.4rem + env(safe-area-inset-bottom) + 2rem)'})`,
              pointerEvents: behindBookmark && !endInView ? 'auto' : 'none',
              transition: 'transform 0.4s cubic-bezier(0.22, 1, 0.36, 1)',
              display: 'flex', alignItems: 'center', gap: '0.55rem', whiteSpace: 'nowrap',
              padding: '0.6rem 1.3rem', border: 'none', borderRadius: '100px', cursor: 'pointer',
              backgroundColor: 'var(--bg-pure)', color: 'var(--text-main)', boxShadow: '0 6px 30px rgba(0,0,0,0.12)',
            }}
          >
            <Bookmark size={15} strokeWidth={1.5} color="var(--text-muted)" />
            <span className="serif" style={{ fontSize: '0.95rem' }}>しおりに戻る</span>
            {bookmark && <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>第{bookmark.partIndex}部</span>}
          </button>
        </>
      )}
    </>
  );
}
