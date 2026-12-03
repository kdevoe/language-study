import { Reader } from './components/Reader'
import { Feed } from './components/Feed'
import { Library } from './components/Library'
import { Onboarding } from './components/Onboarding'
import { BottomNav, type Tab } from './components/BottomNav'
import { Today, LAST_WORK_KEY, markWorkOpened } from './components/Today'
import { Settings } from './components/Settings'
import { Review, type ReviewSegment } from './components/Review'
import { Listen } from './components/Listen'
import { PodcastPlayer } from './components/PodcastPlayer'
import { Music } from './components/Music'
import { SongPlayer } from './components/SongPlayer'
import { clearCoverCache, type Song } from './services/songs'
import type { PodcastEpisode } from './services/podcasts'
import { LandingPage } from './components/LandingPage'
import { useAppStore } from './services/store'
import { useKanjiStore, hasKanjiDeck } from './services/kanjiStore'
import { useGrammarStore } from './services/grammarStore'
import { supabase, storedSession, sessionUserId } from './services/supabase'
import { checkApproval, forgetApproval } from './services/approval'
import { clearOutbox, flushOutbox } from './services/outbox'
import { clearListCaches, readListCache, writeListCache } from './services/listCache'
import { loadActivity } from './components/ActivityStats'
import { fetchJlptTotals } from './services/jmdict'
import { resetPlaylists } from './services/playlists'
import { unlockSharedAudio } from './services/sharedAudio'
import { useEffect, useState, useCallback, useRef } from 'react'
import { fetchNewsFeed, NewsArticle, LongFormWork, type WorkReadingPosition, requestArticleProcessing, fetchReadyBufferArticles, ensureBuffer, isServerBusyError, updateWorkStatus, fetchWorks, fetchWorkResumeArticle } from './services/api'
import { ChevronLeft } from 'lucide-react'
import { UpdatePrompt } from './components/UpdatePrompt'
import { OpenSettingsContext, PageHeading, type TitleSwitch } from './components/PageHeading'
import { muteChromeScroll, isChromeScrollMuted } from './services/chromeScroll'
import { TutorProvider } from './components/tutor/TutorProvider'
import { TutorPanel, OPEN_WORK_EVENT } from './components/tutor/TutorPanel'
import { TutorEdge } from './components/tutor/TutorEdge'
import { startActivityTracking } from './services/activity'
import { ensureLocalDict } from './services/localDict'
import { clearPack, refreshPackIfStale } from './services/offlinePack'
import { isOffline } from './services/packStore'

const DEV_MODE = import.meta.env.VITE_DEV_MODE === 'true';
// Away this long (and this long since the last pull): re-sync progress on return.
const RESYNC_AWAY_MS = 5 * 60_000;
if (DEV_MODE) console.log('%c🛠 DEV MODE ACTIVE', 'color: #4a5d23; font-weight: bold; font-size: 14px');

function App() {
  const isOnboarded = useAppStore(state => state.isOnboarded);
  const checkDailyKanji = useAppStore(state => state.checkDailyKanji);
  // The app opens on 今日. 読む holds the news feed and the 本棚, 聞く the 番組 and
  // 音楽; the page title switches between them (PageHeading's titleSwitch).
  const [activeTab, setActiveTab] = useState<Tab>('today');
  const [readSegment, setReadSegment] = useState<'news' | 'shelf'>('news');
  const [listenPage, setListenPage] = useState<'shows' | 'music'>('shows');
  const [showNav, setShowNav] = useState(true);
  // Flashcard focus mode: tapping into a card hides the bottom nav so the card
  // can use that space; Flashcards reports the state up from its card flow.
  const [studyFocus, setStudyFocus] = useState(false);
  // REVIEW's 復習/進捗 segment: null until the user picks one (Review then opens
  // on 復習 when cards are due, else 進捗); remembered for the session after that.
  const [reviewSegment, setReviewSegment] = useState<ReviewSegment | null>(null);
  const [session, setSession] = useState<any>(null);
  const [isInitializing, setIsInitializing] = useState(true);
  const [approvalStatus, setApprovalStatus] = useState<'approved' | 'waitlisted' | 'not_joined' | null>(null);

  // News Hub State
  const [newsView, setNewsView] = useState<'hub' | 'reading'>('hub');
  // Library (書庫) state — long-form works read in the same Reader (a part IS
  // an article), but with their own list/reading view so the news feed and the
  // Library never share navigation state.
  const [libraryView, setLibraryView] = useState<'list' | 'reading'>('list');
  const [activeWork, setActiveWork] = useState<LongFormWork | null>(null);
  const [activeWorkArticle, setActiveWorkArticle] = useState<NewsArticle | null>(null);
  // Invisible resume (design §5): block index the Reader pre-scrolls to when
  // reopening a work at its saved reading position.
  const [workResumeBlock, setWorkResumeBlock] = useState(0);
  // The open work's しおり (furthest point read); the Reader only moves it forward.
  const [workBookmark, setWorkBookmark] = useState<WorkReadingPosition | null>(null);
  // LISTEN (聴く) state: the episode list, or one episode open in the player.
  const [listenView, setListenView] = useState<'list' | 'player'>('list');
  const [activeEpisode, setActiveEpisode] = useState<PodcastEpisode | null>(null);
  const [activeSong, setActiveSong] = useState<Song | null>(null);
  // 音楽: the songs being played through (grid or a list), the list's name, and
  // the list page that's open, so leaving the player lands back on it.
  const [songQueue, setSongQueue] = useState<{ songs: Song[]; context: string | null }>({ songs: [], context: null });
  const [musicListId, setMusicListId] = useState<string | null>(null);
  const [articles, setArticles] = useState<NewsArticle[]>([]);
  const [isLoadingFeed, setIsLoadingFeed] = useState(false);
  const [isReplenishing, setIsReplenishing] = useState(false);
  const [isEndOfFeed, setIsEndOfFeed] = useState(false);
  const [activeArticle, setActiveArticle] = useState<NewsArticle | null>(null);

  const processingArticles = useAppStore(state => state.processingArticles || []);
  const articlesCache = useAppStore(state => state.articlesCache || {});
  const setProcessing = useAppStore(state => state.setProcessing);
  const saveProcessedArticle = useAppStore(state => state.saveProcessedArticle);
  const dismissedArticleIds = useAppStore(state => state.dismissedArticleIds || []);
  const dismissArticle = useAppStore(state => state.dismissArticle);
  const markArticleRead = useAppStore(state => state.markArticleRead);
  // Transient, user-visible message for failures that would otherwise be silent
  // (e.g. an article that does nothing when tapped because processing failed).
  const [actionError, setActionError] = useState<string | null>(null);

  // Daily activity for 進捗: time on screen, listening, decks, ハルカ.
  useEffect(() => { startActivityTracking(); }, []);

  useEffect(() => {
    if (!actionError) return;
    const t = setTimeout(() => setActionError(null), 5000);
    return () => clearTimeout(t);
  }, [actionError]);

  // Rewrites an article the server hasn't processed yet. Real failures throw, so
  // the caller can classify them and show accurate copy. Failures aren't
  // remembered: the only caller is an explicit tap, and a re-tap should retry.
  const handleProcessArticle = useCallback(async (article: NewsArticle, userId: string): Promise<NewsArticle> => {
    try {
      const snippet = article.blocks[0].content?.[0]?.text || '';
      const processedBlocks = await requestArticleProcessing(
        userId,
        article.id!,
        article.title,
        snippet,
        article.sources,
        () => {},
        { topic: article.topic, category: article.category },
      );
      const processed = { ...article, blocks: processedBlocks };
      saveProcessedArticle(article.id!, processed);
      return processed;
    } catch (e) {
      console.error('[process] Failed for article:', article.id, article.title, e);
      throw e;
    }
  }, [saveProcessedArticle]);

  const replenishFeedAtBottom = useCallback(async () => {
    if (isReplenishing || isLoadingFeed || isEndOfFeed || isOffline()) return;
    
    setIsReplenishing(true);
    try {
      const currentPage = Math.floor(articles.length / 20) + 1;
      let newArticles: NewsArticle[] = [];
      
      // Try current and next page if first is full of dupes
      for (let p = currentPage; p < currentPage + 2; p++) {
        const moreNews = await fetchNewsFeed(p, useAppStore.getState().feedTopics);
        if (moreNews.length === 0) {
          setIsEndOfFeed(true);
          break;
        }

        const existingIds = new Set(articles.map(a => a?.id).filter(Boolean));
        const { dismissedArticleIds: dismissed, readArticleIds: read } = useAppStore.getState();
        const seenSet = new Set([...(dismissed || []), ...(read || [])]);

        const filtered = moreNews.filter(a => {
          if (!a || !a.id) return false;
          const isJunk = !a.title || a.title.includes('[Removed]') || a.title.length < 10;
          return !isJunk && !existingIds.has(a.id) && !seenSet.has(a.id);
        });

        if (filtered.length > 0) {
          newArticles = filtered;
          break;
        }
      }

      if (newArticles.length > 0) {
        setArticles(prev => [...prev, ...newArticles]);
      } else {
        setIsEndOfFeed(true); // No unique news found in search depth
      }
    } catch (e) { 
      console.error("Replenishment failure:", e);
      setIsEndOfFeed(true);
    } finally {
      setIsReplenishing(false);
    }
  }, [articles, isReplenishing, isLoadingFeed, isEndOfFeed]);


  const loadHub = async () => {
    setIsLoadingFeed(true);
    setIsEndOfFeed(false);
    try {
      // Who are we? The ready buffer + ensureBuffer are per-user (skipped in dev,
      // which has no real session / server rows).
      const userId = DEV_MODE ? 'dev-user' : await sessionUserId();
      const offline = isOffline();

      // App-open trigger: idempotent safety net so a new/drained user gets a
      // buffer even if no cron/read fired. Fire-and-forget — never blocks the feed.
      if (userId && !DEV_MODE && !offline) ensureBuffer(userId);

      // Offline, the feed is the offline pack's articles (fetchReadyBufferArticles
      // reads it); there are no fresh headlines to fetch.
      const [feed, packedOrReady] = await Promise.all([
        offline ? Promise.resolve([] as NewsArticle[]) : fetchNewsFeed(1, useAppStore.getState().feedTopics),
        userId && !DEV_MODE ? fetchReadyBufferArticles(userId) : Promise.resolve([] as NewsArticle[]),
      ]);

      // Drop articles the user has already read or dismissed so they're never
      // pulled back in as fresh suggestions (e.g. on reopen the same day).
      const { dismissedArticleIds: dismissed, readArticleIds: read } = useAppStore.getState();
      const seen = new Set([...(dismissed || []), ...(read || [])]);

      // Server-produced ready articles go FIRST — they're fresh and instantly
      // openable. They surface even when not in today's raw NewsAPI fetch, fixing
      // the original "processed-but-unread article never appears on open" bug.
      //
      // Do NOT re-filter these through the local `seen` set: the server's `ready`
      // status is authoritative. ensure_buffer_claim only produces a story the
      // user has no row for, and markArticleConsumed flips a row OUT of `ready`
      // the instant it's read/dismissed — so a row that is STILL `ready` is
      // genuinely unread. A ready id CAN sit in the local seen set when a raw
      // headline was swiped before it was ever processed (that dismiss only
      // touched localStorage, leaving no DB row, so the buffer later re-produced
      // it). Filtering it here hid the article AND wedged the buffer full of
      // invisible rows so nothing new ever loaded (issue #31 deadlock).
      // The pack's copy predates this session, though: what was read or
      // dismissed since is still in it, so offline the local marks do filter.
      const readyBuffer = offline ? packedOrReady.filter(a => a && !seen.has(a.id)) : packedOrReady;
      const readyFresh = readyBuffer.filter(a => a && a.id);
      const readyIds = new Set(readyFresh.map(a => a.id));

      const uniqueFeed = Array.from(new Map(feed.map(a => [a.id, a])).values());
      const freshFeed = uniqueFeed.filter(a => a.id && !seen.has(a.id) && !readyIds.has(a.id));

      const combined = [...readyFresh, ...freshFeed];
      setArticles(combined);
      if (combined.length === 0) {
        setIsEndOfFeed(true);
      }

      // Cache the ready articles so they show the READY badge and open instantly.
      if (readyFresh.length > 0) {
        const cache = useAppStore.getState().articlesCache;
        const add: Record<string, NewsArticle> = {};
        readyFresh.forEach(a => { add[a.id] = a; });
        useAppStore.getState().setArticlesCache({ ...add, ...cache });
      }
    } catch (e) { console.error(e); }
    setIsLoadingFeed(false);
  };

  // ── Mid-session buffer surfacing ─────────────────────────────────────────────
  // loadHub only pulls the server's `ready` buffer on open, but the server keeps
  // producing (on every read/dismiss, plus the overnight cron). Without this, a
  // user who reads through the buffer sees nothing new until they reopen the app
  // — exactly the "I swiped everything and it's stuck on raw cards" report. This
  // prepends any freshly-produced ready article into the live feed. Returns true
  // if it added at least one (so the watcher can stop early).
  const articlesRef = useRef<NewsArticle[]>([]);
  articlesRef.current = articles;
  const surfaceReadyBuffer = useCallback(async (): Promise<boolean> => {
    if (DEV_MODE) return false;
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    if (!userId) return false;
    const ready = await fetchReadyBufferArticles(userId);
    if (ready.length === 0) return false;
    const have = new Set(articlesRef.current.map(a => a?.id).filter(Boolean));
    const fresh = ready.filter(a => a && a.id && !have.has(a.id));
    if (fresh.length === 0) return false;
    // Cache so they open instantly and show the READY badge.
    const cache = useAppStore.getState().articlesCache;
    const add: Record<string, NewsArticle> = {};
    fresh.forEach(a => { add[a.id] = a; });
    useAppStore.getState().setArticlesCache({ ...add, ...cache });
    setArticles(prev => {
      const ids = new Set(prev.map(a => a?.id).filter(Boolean));
      const toAdd = fresh.filter(a => !ids.has(a.id));
      return toAdd.length ? [...toAdd, ...prev] : prev;
    });
    return true;
  }, []);

  // A read/dismiss that moves a buffer row triggers server production (~10-20s of
  // Gemini work). Poll a few times afterward to surface the result, then stop.
  // One watcher at a time (ref guard) so rapid swiping doesn't stack timers; it
  // ends early the moment a fresh article lands.
  const readyWatchRef = useRef(false);
  const watchForFreshReady = useCallback(() => {
    if (readyWatchRef.current) return;
    readyWatchRef.current = true;
    let tries = 0;
    const tick = async () => {
      tries++;
      const added = await surfaceReadyBuffer().catch(() => false);
      if (added || tries >= 4) { readyWatchRef.current = false; return; }
      setTimeout(tick, 8000);
    };
    setTimeout(tick, 8000);
  }, [surfaceReadyBuffer]);

  useEffect(() => {
    const initSession = async () => {
      if (DEV_MODE) {
        console.log('[DEV] Skipping auth — loading feed directly');
        setSession({ user: { email: 'dev@yugen.local', id: 'dev-user' } });
        setApprovalStatus('approved');
        setIsInitializing(false);
        loadHub();
        return;
      }

      // Offline or slow to answer: open on the session saved on the device. An
      // expired token can't refresh without a network, and auth-js retries that
      // refresh with backoff for longer than the timeout below, then reports null.
      // The approval check doesn't block the app (it remembers 'approved').
      const openSaved = () => {
        const saved = storedSession();
        if (!saved) return false;
        setSession(saved);
        if (saved.user.email) checkApproval(saved.user.id, saved.user.email).then(setApprovalStatus);
        return true;
      };

      if (isOffline() && openSaved()) {
        setIsInitializing(false);
        return;
      }

      try {
        // 8s timeout only prevents a blank screen on a slow/hung network. It must
        // NOT force-logout: on timeout we leave the session untouched and let the
        // onAuthStateChange INITIAL_SESSION event below deliver the restored
        // session. Throwing it away here was bouncing valid users to re-login.
        const sessionPromise = supabase.auth.getSession();
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Supabase initialization timed out")), 8000)
        );

        const { data } = await Promise.race([sessionPromise, timeoutPromise]) as any;
        // Offline with an expired token, auth-js reports null but keeps the session saved.
        const session = data.session ?? storedSession();
        setSession(session);

        if (session?.user?.email) {
          setApprovalStatus(await checkApproval(session.user.id, session.user.email));
        } else {
          setApprovalStatus(null);
        }
      } catch (err) {
        // Slow/transient init — do NOT clear the session. Open on the saved one;
        // the auth listener replaces it once getSession resolves.
        console.warn("Session init slow; opening the saved session:", err);
        openSaved();
      } finally {
        setIsInitializing(false);
      }
    };

    initSession();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, reported) => {
      // INITIAL_SESSION arrives null when an expired token can't be refreshed offline.
      const session = reported ?? (event === 'INITIAL_SESSION' ? storedSession() : null);
      setSession(session);
      if (event === 'SIGNED_OUT') { clearListCaches(); clearCoverCache(); resetPlaylists(); forgetApproval(); void clearOutbox(); void clearPack(); }
      // IMPORTANT: this callback runs while GoTrue still holds its navigator
      // auth lock. Calling another auth-dependent Supabase fn (rpc, getUser…)
      // inside it would re-enter the lock and deadlock — hanging every later
      // getSession/getUser until timeout. Defer with setTimeout(0) so the lock
      // is released first. (Keep the callback itself synchronous.)
      setTimeout(async () => {
        if (session?.user?.email) {
          setApprovalStatus(await checkApproval(session.user.id, session.user.email));
        } else {
          setApprovalStatus(null);
        }
      }, 0);
    });
    return () => subscription.unsubscribe();
  }, []);

  const loadGlobalCache = async (userId: string) => {
    const { fetchCachedArticlesFromSupabase } = await import('./services/api');
    const serverCache = await fetchCachedArticlesFromSupabase(userId);
    if (Object.keys(serverCache).length === 0) return;
    // Merge server-side completions (e.g. an article that finished processing
    // after the app was closed) into the local cache. Local copies win on
    // overlap so we don't clobber anything saved this session.
    const existingCache = useAppStore.getState().articlesCache;
    useAppStore.getState().setArticlesCache({ ...serverCache, ...existingCache });
  };

  const checkMidnightReset = useCallback(() => {
    const lastReset = useAppStore.getState().lastResetTs;
    const now = new Date();
    // Compare only YYYY-MM-DD
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    
    if (!lastReset || lastReset < todayStart) {
      useAppStore.getState().resetFeedForNewDay(todayStart);
      loadHub(); // Fully fresh start for the new day
    }
  }, [loadHub]);

  // One-time init: runs when user is onboarded + authenticated
  const loadedCacheForUser = useRef<string | null>(null);
  useEffect(() => {
    if (isOnboarded && session) {
      // With an RTK kanji deck, the RTK level follows the deck (kanjiStore); the old
      // blind +3/day only runs for users without one.
      if (!hasKanjiDeck()) checkDailyKanji();
      checkMidnightReset();
      // This effect re-runs on every `session` change (token refresh / tab
      // refocus produce a new session object with the same user id). Only the
      // first run per user should hydrate the processed-article cache — re-pulling
      // the recent-articles `content` JSONB on each refocus was the repeated
      // multi-MB network/Disk-IOPS burst seen in Observability.
      if (loadedCacheForUser.current !== session.user.id) {
        loadedCacheForUser.current = session.user.id;
        loadGlobalCache(session.user.id);
      }
      // Sync first (hydrates remote progress + the new-words/day preference), then run
      // the daily intake promotion (#68) so it sees the up-to-date queue + cap.
      // The kanji deck's pull runs alongside, not after: a deck opened in the first
      // seconds was built from this device's copy and re-asked kanji another device
      // had graded (Dec 2). Today's new kanji still wait for the SRS sync, because its
      // preference pull sets rtkLevel and introduceDaily puts the deck's level back.
      const uid = session.user.id;
      // Writes queued offline go up first, so the sync's pull can't overwrite them.
      const flushed = flushOutbox();
      const kanjiPulled = flushed
        .then(() => useKanjiStore.getState().sync(uid))
        .catch((e) => console.warn('[app] kanji sync failed:', e));
      flushed
        .then(() => useAppStore.getState().syncSrsWithSupabase(uid))
        .then(() => useAppStore.getState().promoteIntakeQueue(Date.now()))
        .catch((e) => console.warn('[app] SRS sync / intake promotion failed:', e))
        .then(() => kanjiPulled)
        .then(() => useKanjiStore.getState().introduceDaily(uid, Date.now()))
        .catch((e) => console.warn('[app] kanji intro failed:', e))
        // Grammar cards ハルカ wrote from the weekly recap; they join the 単語 session.
        .then(() => useGrammarStore.getState().sync(uid))
        .catch((e) => console.warn('[app] grammar sync failed:', e))
        // Warm 進捗 once the start-up syncs are done, so its first open draws at once.
        .then(() => Promise.all([loadActivity('week'), fetchJlptTotals()]))
        .catch((e) => console.warn('[app] progress warm-up failed:', e))
        // Last, so it never queues ahead of start-up: the on-device dictionary for
        // offline word lookups (a one-time ~7.5 MB download, then only on a new build).
        .then(() => ensureLocalDict())
        // Then the offline pack, when it's on and due a refresh.
        .then(() => refreshPackIfStale(uid, useAppStore.getState().offlinePack))
        .catch((e) => console.warn('[app] offline pack refresh failed:', e));
    }
  }, [isOnboarded, session, checkDailyKanji, checkMidnightReset]);

  // Separate effect: load feed if empty (no cascade from articles.length changes)
  useEffect(() => {
    if (isOnboarded && session && articles.length === 0) {
      loadHub();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnboarded, session]);

  // Back in the app after a while away: push what's queued, then pull progress
  // made on other devices. Start-up does this once, but an iOS home-screen app
  // can sit in memory for days, so a morning open never re-pulled and kanji
  // graded on the iPad the night before were still due on the iPhone.
  useEffect(() => {
    const uid = session?.user?.id;
    if (!isOnboarded || !uid) return;
    let hiddenAt = 0;
    let lastSync = Date.now();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
      const now = Date.now();
      if (!hiddenAt || now - hiddenAt < RESYNC_AWAY_MS || now - lastSync < RESYNC_AWAY_MS) return;
      hiddenAt = 0;
      lastSync = now;
      // The three pulls run side by side, so an open deck sees the other device's
      // grades within one request rather than after the slowest one.
      const flushed = flushOutbox();
      const kanjiPulled = flushed
        .then(() => useKanjiStore.getState().sync(uid))
        .catch((e) => console.warn('[app] resume kanji sync failed:', e));
      flushed
        .then(() => useGrammarStore.getState().sync(uid))
        .catch((e) => console.warn('[app] resume grammar sync failed:', e));
      flushed
        .then(() => useAppStore.getState().syncSrsWithSupabase(uid))
        .catch((e) => console.warn('[app] resume SRS sync failed:', e))
        .then(() => kanjiPulled)
        .then(() => useKanjiStore.getState().introduceDaily(uid, Date.now()))
        .catch((e) => console.warn('[app] resume kanji intro failed:', e));
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [isOnboarded, session?.user?.id]);

  useEffect(() => {
    const handleOnline = () => {
      const uid = session?.user?.id;
      if (uid) flushOutbox().then(() => useAppStore.getState().syncSrsWithSupabase(uid));
    };
    // Back online or back in the app: refresh the offline pack if it's due.
    const refreshPack = () => {
      const uid = session?.user?.id;
      if (uid && document.visibilityState === 'visible') {
        void refreshPackIfStale(uid, useAppStore.getState().offlinePack).catch(() => {});
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('online', refreshPack);
    document.addEventListener('visibilitychange', refreshPack);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('online', refreshPack);
      document.removeEventListener('visibilitychange', refreshPack);
    };
  }, [session]);

  // THE SENTINEL: Ensure we always have at least 5 visible articles
  useEffect(() => {
    if (isLoadingFeed || isReplenishing || articles.length === 0) return;
    
    const visibleArticles = articles.filter(a => !(dismissedArticleIds || []).includes(a.id));
    if (visibleArticles.length < 5) {
      // Small delay to let animations settle before pulling another
      const timer = setTimeout(replenishFeedAtBottom, 200);
      return () => clearTimeout(timer);
    }
  }, [articles, dismissedArticleIds, isReplenishing, isLoadingFeed, replenishFeedAtBottom]);

  // RETIRED (issue #31): the client-side JIT pre-processor. The SERVER now owns
  // production via ensureBuffer — it keeps N ready articles in processed_news,
  // under a per-user advisory lock + daily cap. The client is a pure consumer:
  // loadHub surfaces the ready buffer, ensureBuffer is triggered on open/read/
  // dismiss, and handleSelectArticle keeps on-tap processing as a last resort.
  //
  // ⚠️  This client JIT and the server JIT are MUTUALLY EXCLUSIVE: the old effect
  // called process-article directly, bypassing the buffer accounting and daily
  // cap. Re-enabling it alongside the server JIT would mean uncapped production.
  // Do not restore it. (And this branch must not ship until JIT_ENABLED=true is
  // set in prod, else there is no pre-processing at all → spinner on every open.)

  // Tracks the article the user most recently asked to open. On-demand processing
  // takes ~10-20s; by the time it resolves the user may have tapped a different
  // article, opened another, or gone back to browsing the list. A stale resolution
  // must NOT yank them into an article they're no longer waiting for — it just
  // lands in the cache (READY badge) for them to open on their own terms.
  const pendingOpenIdRef = useRef<string | null>(null);

  const openReader = useCallback((article: NewsArticle) => {
    setActiveArticle(article);
    setNewsView('reading');
    setShowNav(true);
    window.scrollTo(0, 0);
    setTimeout(() => replenishFeedAtBottom(), 500);
  }, [replenishFeedAtBottom]);

  const handleSelectArticle = async (article: NewsArticle) => {
    if (!article.id) return;
    // Mark this as the live open request. Any in-flight processing for a PREVIOUS
    // tap will see a changed token when it resolves and decline to navigate.
    pendingOpenIdRef.current = article.id;
    // Reading marks the article read (so it's never pulled back in as a fresh
    // suggestion) but does NOT remove it from the visible feed — the user
    // dismisses it manually when they're done with it.
    markArticleRead(article.id);
    watchForFreshReady(); // reading a buffer article frees a slot → server refills
    // NOTE: do NOT null currentArticle here. The Reader loads its own article by id on
    // mount (keyed by activeArticle.id), so blanking the shared currentArticle only
    // served to flash the article you're currently reading down to a spinner the moment
    // you tapped a different one — before the new article had even finished loading.

    if (articlesCache[article.id]) {
      openReader(articlesCache[article.id]);
      return;
    }

    // A second tap while this article is still loading: the run already under
    // way opens it (pendingOpenIdRef now points at it), so don't start another.
    if ((useAppStore.getState().processingArticles || []).includes(article.id)) return;
    // The card shows its loading state from the tap itself, not after the
    // session check and the server lookup, which can take a few seconds on iOS.
    setProcessing(article.id, true);
    try {
      // Not in the local cache. It may have finished processing on the server
      // while the app was closed — pull it down before starting a fresh run.
      let userId = 'dev-user';
      if (!DEV_MODE) {
        const id = await sessionUserId();
        if (!id) {
          setActionError('You appear to be signed out. Refresh and try again.');
          return;
        }
        userId = id;
      }
      const { fetchProcessedArticleById } = await import('./services/api');
      const fromServer = await fetchProcessedArticleById(article.id, userId);
      if (fromServer) {
        saveProcessedArticle(article.id, fromServer);
        // Cached now; only navigate if the user is still waiting on THIS article.
        if (pendingOpenIdRef.current === article.id) openReader(fromServer);
        return;
      }

      // Genuinely not processed yet — process on demand, then open the Reader.
      const processed = await handleProcessArticle(article, userId);
      if (pendingOpenIdRef.current === article.id) openReader(processed);
    } catch (e) {
      console.error('[select] Failed to open article:', article.id, e);
      const busy = isServerBusyError(e);
      setActionError(
        isOffline()
          ? "This article isn't saved for offline. It opens once you're connected."
          : busy
          ? "The server's busy right now — give it a moment and tap again."
          : "Couldn't load this article. Please try again, or pick another."
      );
    } finally {
      setProcessing(article.id, false);
    }
  };

  const handleDismissAndSync = (id: string) => {
    dismissArticle(id);
    watchForFreshReady(); // dismissing a buffer article frees a slot → server refills
    setTimeout(() => replenishFeedAtBottom(), 100);
  };

  const handleBackToHub = () => {
    setNewsView('hub');
    setShowNav(true);
    surfaceReadyBuffer(); // returning to the feed: pull in anything produced while reading
  };

  // Finish button at the end of the Reader: mark the article done AND remove it
  // from the feed (handleDismissAndSync), then return to the hub.
  const handleFinishArticle = () => {
    if (activeArticle?.id) handleDismissAndSync(activeArticle.id);
    handleBackToHub();
  };

  // ── Library (書庫): long-form works, read in the same Reader ────────────────
  const handleOpenWork = useCallback((work: LongFormWork, article: NewsArticle, resumeBlockIndex = 0) => {
    // Cache first so the Reader's cache path opens it instantly (never re-processes).
    saveProcessedArticle(article.id, article);
    setActiveWork(work);
    try { localStorage.setItem(LAST_WORK_KEY, work.id); } catch { /* storage blocked */ }
    markWorkOpened(work.id);
    setWorkBookmark(work.readingPosition ?? null);
    setActiveWorkArticle(article);
    setWorkResumeBlock(resumeBlockIndex);
    setLibraryView('reading');
    setShowNav(true);
    window.scrollTo(0, 0);
  }, [saveProcessedArticle]);

  // Moving between parts (続きを読む, 前の部, 目次, しおりに戻る): swap the Reader
  // (keyed by article id) to that part, from the top or at the しおり block.
  const handleOpenWorkPart = useCallback((article: NewsArticle, resumeBlock: number) => {
    saveProcessedArticle(article.id, article);
    setActiveWorkArticle(article);
    setWorkResumeBlock(resumeBlock);
    setShowNav(true);
    window.scrollTo(0, 0);
  }, [saveProcessedArticle]);

  const handleBackToLibrary = () => {
    setLibraryView('list');
    setShowNav(true);
  };

  // 完了 on a work: mark it finished — it stays in the Library, re-readable
  // (works are a collection, not a feed; nothing is dismissed).
  const handleFinishWork = () => {
    if (activeWork && session?.user?.id) {
      updateWorkStatus(activeWork.id, session.user.id, 'finished');
    }
    handleBackToLibrary();
  };

  // ── LISTEN (聴く): generated podcasts ─────────────────────────────────────
  const handleOpenEpisode = useCallback((episode: PodcastEpisode) => {
    // Runs inside the opening tap: unlock the shared audio element so the
    // player can start the episode as soon as it loads (services/sharedAudio.ts).
    unlockSharedAudio();
    setActiveEpisode(episode);
    setListenView('player');
    setShowNav(true);
    window.scrollTo(0, 0);
  }, []);

  const handleOpenSong = useCallback((song: Song, queue: Song[] = [song], context: string | null = null) => {
    unlockSharedAudio(); // inside the tap, as for episodes
    setActiveEpisode(null);
    setSongQueue({ songs: queue, context });
    setActiveSong(song);
    setListenView('player');
    setShowNav(true);
    window.scrollTo(0, 0);
  }, []);

  // Next in the queue: the song ended (no tap, and the element is already
  // unlocked and playing, so no unlock clip), or the reader tapped 次の曲.
  const handlePlayQueued = useCallback((song: Song, byTap: boolean) => {
    if (byTap) unlockSharedAudio();
    setActiveSong(song);
    window.scrollTo(0, 0);
  }, []);

  // Reader → PodcastSheet: the episode is made in the background and appears
  // in the LISTEN tab; the shared top toast says so.
  // Switching tabs (bottom nav or a heading's settings button) always lands at the
  // top with the chrome showing; the previous tab's scroll offset never carries over.
  const handleTabChange = useCallback((tab: Tab) => {
    muteChromeScroll();
    window.scrollTo(0, 0);
    setShowNav(true);
    setActiveTab(tab);
  }, []);
  const openSettings = useCallback(() => handleTabChange('settings'), [handleTabChange]);

  // ── 今日: each block hands off to the tab that owns it ─────────────────────
  const showRead = (segment: 'news' | 'shelf') => {
    setReadSegment(segment);
    handleTabChange('read');
  };
  const handleTodayReview = () => {
    setReviewSegment('review');
    handleTabChange('flashcards');
  };
  const handleTodayWork = (work: LongFormWork, article: NewsArticle, resumeBlock = 0) => {
    showRead('shelf');
    handleOpenWork(work, article, resumeBlock);
  };
  const handleTodayArticle = (article: NewsArticle) => {
    showRead('news');
    handleSelectArticle(article);
  };
  const handleTodayEpisode = (episode: PodcastEpisode) => {
    setListenPage('shows');
    handleTabChange('listen');
    handleOpenEpisode(episode);
  };
  const showMusic = (listId: string | null = null) => {
    setListenPage('music');
    setMusicListId(listId);
    setListenView('list');
    handleTabChange('listen');
  };
  const handleTodayPlayList = (queue: Song[], context: string) => {
    setListenPage('music');
    handleTabChange('listen');
    handleOpenSong(queue[0], queue, context);
  };
  // ハルカ's long-read block in the chat (TutorPanel): open that work in 本棚's
  // Reader, or 本棚 itself while part 1 is still being prepared.
  const openWorkById = async (id: string) => {
    const userId = session?.user?.id;
    if (!userId) return;
    try {
      const work = (await fetchWorks(userId)).find((w) => w.id === id);
      const opened = work ? await fetchWorkResumeArticle(work, userId) : null;
      if (work && opened) handleTodayWork(work, opened.article, opened.resumeBlock);
      else showRead('shelf');
    } catch (e) {
      console.warn('[app] open work from chat failed:', e);
      showRead('shelf');
    }
  };
  const openWorkRef = useRef(openWorkById);
  openWorkRef.current = openWorkById;
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (id) void openWorkRef.current(id);
    };
    window.addEventListener(OPEN_WORK_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_WORK_EVENT, onOpen);
  }, []);
  const visibleArticles = (articles || []).filter(a => a && a.id && !(dismissedArticleIds || []).includes(a.id));
  // 今日's two news picks, from the last feed while this launch's feed loads
  // (NewsAPI + the ready buffer can take a while on open). Light copies: a
  // processed pick opens from articlesCache by id, so its blocks aren't kept.
  const [lastNews] = useState(() => readListCache<NewsArticle>('news') ?? []);
  useEffect(() => {
    if (visibleArticles.length === 0) return;
    writeListCache('news', visibleArticles.slice(0, 2).map(a => (articlesCache[a.id] ? { ...a, blocks: [] } : a)));
  }, [articles, dismissedArticleIds]); // eslint-disable-line react-hooks/exhaustive-deps
  const todayNews = visibleArticles.length > 0 || !isLoadingFeed
    ? visibleArticles
    : lastNews.filter(a => !(dismissedArticleIds || []).includes(a.id));
  // The title switches of 読む (ニュース | 本棚) and 聞く (番組 | 音楽); a switch lands at the top.
  const switchPage = (apply: () => void) => { muteChromeScroll(); window.scrollTo(0, 0); apply(); };
  const readTitleSwitch: TitleSwitch = {
    pages: ['news', 'library'],
    onSwitch: (id) => switchPage(() => setReadSegment(id === 'library' ? 'shelf' : 'news')),
  };
  const listenTitleSwitch: TitleSwitch = {
    pages: ['shows', 'music'],
    onSwitch: (id) => switchPage(() => setListenPage(id === 'music' ? 'music' : 'shows')),
  };
  const handlePodcastQueued = useCallback(() => setActionError('聴くタブで作成中'), []);

  const handleBackToListen = () => {
    setListenView('list');
    setShowNav(true);
  };

  // Reading happens inside a tab's own view state; the header back-arrow and
  // chrome-hiding are shared across the reading surfaces (the podcast player
  // included — its transport bar takes the bottom nav's place).
  const isReading =
    (activeTab === 'read' && readSegment === 'news' && newsView === 'reading') ||
    (activeTab === 'read' && readSegment === 'shelf' && libraryView === 'reading') ||
    (activeTab === 'listen' && listenView === 'player');
  const songPlayerOpen = activeTab === 'listen' && listenView === 'player' && listenPage === 'music' && !!activeSong;
  const handleBack =
    activeTab === 'read' && readSegment === 'shelf' ? handleBackToLibrary : activeTab === 'listen' ? handleBackToListen : handleBackToHub;

  // The scroll handler is registered once; it reads the reading state through a ref.
  const isReadingRef = useRef(isReading);
  isReadingRef.current = isReading;

  useEffect(() => {
    let lastScrollY = window.scrollY;
    // Where the current upward run began: reveal after 40px of total upward travel,
    // so a slow scroll up works (a per-frame delta needed a fast flick).
    let upAnchorY = lastScrollY;
    let ticking = false;
    const updateNav = () => {
      const currentScrollY = window.scrollY;
      ticking = false;
      if (isChromeScrollMuted()) {
        lastScrollY = upAnchorY = currentScrollY;
        return;
      }
      const isAtBottom = (window.innerHeight + currentScrollY) >= document.body.offsetHeight - 50;

      if (isAtBottom && isReadingRef.current) {
        // End of an article or part (完了 / 部・完): bring the header back so
        // leaving is one tap away.
        setShowNav(true);
      } else if (currentScrollY <= 50) {
        setShowNav(true);
      } else if (currentScrollY > lastScrollY) {
        setShowNav(false);
        upAnchorY = currentScrollY;
      } else if (upAnchorY - currentScrollY > 40 && !isAtBottom) {
        // Don't pop the nav when bouncing off the bottom of a list.
        setShowNav(true);
      }
      lastScrollY = Math.max(0, currentScrollY);
    };
    const handleScroll = () => {
      if (!ticking) {
        window.requestAnimationFrame(updateNav);
        ticking = true;
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);


  if (isInitializing && !DEV_MODE) {
    return (
      <div style={{ 
        height: '100vh', 
        display: 'flex', 
        flexDirection: 'column',
        justifyContent: 'center', 
        alignItems: 'center',
        backgroundColor: 'var(--bg-color)',
        color: 'var(--text-muted)'
      }}>
        <div className="lucide-spin" style={{ 
          width: '32px', 
          height: '32px', 
          border: '2px solid var(--border-light)', 
          borderTopColor: 'var(--text-main)', 
          borderRadius: '50%',
          marginBottom: '1.5rem'
        }} />
        <span className="serif" style={{ fontSize: '0.9rem', letterSpacing: '0.1em' }}>INITIALIZING</span>
      </div>
    );
  }

  if (!session && !DEV_MODE) return <LandingPage />;
  
  // Whitelist Gate
  if (!DEV_MODE && (approvalStatus === 'waitlisted' || approvalStatus === 'not_joined')) {
    return (
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '2rem', textAlign: 'center', backgroundColor: 'var(--bg-color)', color: 'var(--text-main)' }}>
        <h2 className="serif" style={{ fontSize: '2rem', marginBottom: '1rem' }}>Private Beta</h2>
        <p className="sans" style={{ color: 'var(--text-muted)', marginBottom: '2rem', maxWidth: '400px' }}>
          {approvalStatus === 'waitlisted' 
            ? `Your email (${session?.user?.email}) is on our waitlist. We'll be in touch as soon as we're ready for more testers.`
            : `Your email (${session?.user?.email}) is not yet on our authorized beta list. Please join the waitlist on the landing page.`
          }
        </p>
        <button 
          onClick={() => supabase.auth.signOut()}
          style={{ background: 'none', border: 'none', color: 'var(--text-main)', textDecoration: 'underline', cursor: 'pointer' }}
        >
          Sign out
        </button>
      </div>
    );
  }

  if (!isOnboarded && !DEV_MODE) return <Onboarding />;

  return (
    <OpenSettingsContext.Provider value={openSettings}>
    <TutorProvider>
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <UpdatePrompt />
      {actionError && (
        <div
          role="alert"
          onClick={() => setActionError(null)}
          style={{
            position: 'fixed',
            top: 'max(1rem, env(safe-area-inset-top))',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 1000,
            maxWidth: 'min(90vw, 420px)',
            padding: '0.75rem 1.1rem',
            borderRadius: '14px',
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-light)',
            boxShadow: '0 6px 30px rgba(0,0,0,0.12)',
            color: 'var(--text-main)',
            fontSize: '0.85rem',
            lineHeight: 1.4,
            cursor: 'pointer',
            textAlign: 'center',
          }}
        >
          {actionError}
        </div>
      )}
      {/* Tab pages carry their own heading (PageHeading); only reading
          surfaces get this fixed row, and it holds just the way back. */}
      {isReading && (
        <header
          data-shownav={showNav}
          style={{
            display: 'flex',
            alignItems: 'center',
            padding: 'max(1.5rem, env(safe-area-inset-top)) 1.25rem 1.5rem',
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            backgroundColor: 'var(--chrome-bg, var(--bg-color))',
            zIndex: 10,
            // The song player pins its cover and title into this row, so it stays put there.
            transform: showNav || songPlayerOpen ? 'translateY(0)' : 'translateY(-100%)',
            transition: 'transform 0.4s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.4s',
            opacity: showNav || songPlayerOpen ? 1 : 0
          }}
        >
          <button onClick={handleBack} aria-label="戻る" style={{ background: 'none', border: 'none', color: 'var(--text-main)', cursor: 'pointer', display: 'flex', alignItems: 'center', minHeight: '2.2rem' }}>
            <ChevronLeft size={24} strokeWidth={1.5} />
          </button>
        </header>
      )}

      <main style={{ 
        flex: 1, 
        // Reading: space for the fixed back row. Mirror the header's own
        // `max(1.5rem, safe-area)` top-padding floor — otherwise when the
        // safe-area inset is small/zero, main under-reserves and the first card
        // tucks under the header. Tab pages start with their own heading, so
        // they only clear the status bar; the 3.75rem difference is the
        // PageHeading's height, which keeps Flashcards'
        // min-height math unchanged.
        paddingTop: isReading
          ? 'calc(5rem + max(1.5rem, env(safe-area-inset-top)))'
          : 'calc(1.25rem + max(1.5rem, env(safe-area-inset-top)))',
        paddingRight: '1.25rem',
        paddingBottom: isReading ? '1rem' : '0rem',
        paddingLeft: '1.25rem',
        maxWidth: isReading ? 'var(--reader-col)' : 'var(--page-col)',
        margin: '0 auto', 
        width: '100%' 
      }}>
        {activeTab === 'today' && (
          <Today
            onStartReview={handleTodayReview}
            onOpenWork={handleTodayWork}
            onOpenArticle={handleTodayArticle}
            onShowNews={() => showRead('news')}
            onShowLibrary={() => showRead('shelf')}
            onShowShows={() => { setListenPage('shows'); handleTabChange('listen'); }}
            onOpenEpisode={handleTodayEpisode}
            onShowMusic={() => showMusic()}
            onOpenList={(id) => showMusic(id)}
            onPlayList={handleTodayPlayList}
            news={todayNews}
          />
        )}
        {activeTab === 'read' && readSegment === 'news' && (
          newsView === 'hub' ? (
            <>
            <PageHeading id="news" settingsMark={false} titleSwitch={readTitleSwitch} />
            {/* Same 1.6rem (1rem heading margin + 0.6rem) to the first content as every tab page. */}
            <div style={{ height: '0.6rem' }} />
            <Feed 
              articles={visibleArticles.slice(0, 5)} 
              isLoading={isLoadingFeed} 
              isReplenishing={isReplenishing}
              onSelect={handleSelectArticle} 
              onDismiss={handleDismissAndSync}
              processingIds={processingArticles || []}
              cachedIds={Object.keys(articlesCache)}
              onManualFetch={loadHub}
              isManualFetching={isLoadingFeed}
            />
            </>
          ) : (
            <Reader key={activeArticle?.id} initialArticle={activeArticle} onComplete={handleFinishArticle} onPodcastQueued={handlePodcastQueued} />
          )
        )}
        {activeTab === 'read' && readSegment === 'shelf' && (
          libraryView === 'list' ? (
            <Library onOpenWork={handleOpenWork} titleSwitch={readTitleSwitch} />
          ) : (
            <Reader
              key={activeWorkArticle?.id}
              initialArticle={activeWorkArticle}
              onComplete={handleFinishWork}
              onOpenPart={handleOpenWorkPart}
              bookmark={workBookmark}
              onBookmark={setWorkBookmark}
              resumeBlockIndex={workResumeBlock}
              onPodcastQueued={handlePodcastQueued}
            />
          )
        )}
        {activeTab === 'listen' && (
          listenView === 'player' && listenPage === 'music' && activeSong ? (
            <SongPlayer key={activeSong.id} song={activeSong} queue={songQueue.songs} context={songQueue.context} onPlaySong={handlePlayQueued} />
          ) : listenView === 'player' && activeEpisode ? (
            <PodcastPlayer key={activeEpisode.id} episode={activeEpisode} />
          ) : listenPage === 'shows' ? (
            <Listen onOpenEpisode={handleOpenEpisode} titleSwitch={listenTitleSwitch} />
          ) : (
            <Music onOpenSong={handleOpenSong} titleSwitch={listenTitleSwitch} listId={musicListId} onListChange={setMusicListId} />
          )
        )}
        {activeTab === 'flashcards' && (
          <Review segment={reviewSegment} onSegmentChange={setReviewSegment} onFocusChange={setStudyFocus} />
        )}
        {activeTab === 'settings' && <Settings />}
      </main>
      <BottomNav
        activeTab={activeTab}
        onChange={handleTabChange}
        isVisible={showNav && !isReading && !(activeTab === 'flashcards' && studyFocus)}
      />
      {/* ハルカ, available on every screen: edge swipe, the Home card, ハルカに聞く. */}
      <TutorEdge />
      <TutorPanel />
    </div>
    </TutorProvider>
    </OpenSettingsContext.Provider>
  )
}

export default App
