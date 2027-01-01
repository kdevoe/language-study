# Yūgen News - Task Breakdown

- [x] Project Setup
  - [x] Initialize Vite React TypeScript project
  - [x] Setup global CSS with typography-first variables (Noto Serif JP/Shippori Mincho, earthy tones)
  - [x] Configure routing and base layouts
- [x] Core UI Components
  - [x] Minimalist Top Navigation ("読書家" theme)
  - [x] Reader Component (Invisible UI, pure text focus)
  - [x] Furigana Component (Always, Never, Dynamic display)
  - [x] Context Bottom Sheet/Modal (Word details, Kanji RTK, Grammar)
  - [x] "Yūgen" Context Box (for highlighting grammar/keywords)
- [x] Logic & State
  - [x] Diagnostic Onboarding Quiz (JLPT & RTK baseline)
  - [x] Progress Persistence Service (LocalStorage or IndexedDB for mastery: unseen, hard, ok, known)
  - [x] RTK Scheduler (moves 3 new Kanji to "Study List" every 24h)
- [x] Data Integration
  - [x] RSS/NewsAPI Fetching Logic
  - [x] Mock or real LLM Service for summarizing/rewriting articles (introducing 10% new content)
- [/] Polish & Testing
  - [/] Ensure "Zen-like" aesthetics (animations, typography)
  - [ ] Final visual QA against reference images
- [x] DB incident: app-wide lookup/processing timeouts (2026-05-31, resolved)
  - Root cause (two compounding afternoon changes, fine in the morning):
    1. PR #26 Progress `get_unseen_common_words` — full-corpus query that
       refetch-stormed and ran unbounded (acute trigger).
    2. PR #24 `freq_rank` backfill left ~31.5k dead tuples in `jmdict_entries`,
       sitting just under autovacuum's 20% trigger so it never cleaned —
       bloating every corpus read on the cache-starved free-tier instance (drag).
    - NOT the plan tier: it ran fine before either change shipped.
  - [x] Optimize get_unseen_common_words RPC (order+limit before per-row LATERAL lookups) — database/14
  - [x] Frontend: send only active-level seen words; stop refetch-on-every-word; add RPC timeout
  - [x] Surface silent failures (article tap banner, lookup timeout message)
  - [x] Confirmed FK indexes from database/06 exist in prod (all present)
  - [x] Reclaimed jmdict_entries bloat: VACUUM (FULL, ANALYZE) → 0 dead tuples
  - [x] import_word_frequency.cjs now prints a VACUUM reminder after backfill
  - Recurrence (same day): lookups kept timing out after the above. 24h Observability
    showed an idle DB that spiked Disk IOPS into the instance ceiling + 13MB/s network
    only on app use. Cause: PR #23 removed the skip-if-cached guard in `loadGlobalCache`,
    so `fetchCachedArticlesFromSupabase` ran `select('*')` over the user's ENTIRE
    `processed_news` history (full `content` JSONB) on every session change. The cold
    read pegged IOPS and starved concurrent word lookups into statement timeouts.
  - [x] Bound it: fetch only `id, content` for the 30 most recent articles
    (order by created_at desc). Older articles still open on demand via
    fetchProcessedArticleById. Keeps PR #23's server-completion behavior.
  - [ ] Only if spikes recur under real concurrent load: revisit `jmdict_vocab_candidates`
        (full jmdict_senses scan w/ ILIKE ANY on gloss, runs per process-article) or
        bump compute. Not needed as of resolution.
- [x] Client-side morphological tokenization (kuromoji) — 2026-06-07
  - Replaces buggy LLM tokenization (Gemini Pass 2 + exact-surface Pass 3) that
    split words at arbitrary boundaries (鎮める → 鎮 read ちん, wrong meaning, no JLPT).
  - [x] Phase 1: `src/services/tokenizer.ts` (kuromoji singleton, inflection merge,
        okurigana alignment, content-word classification) + dict self-hosted under
        `public/kuromoji-dict/` (~17 MB, SW/HTTP cached). Shared kana helpers in
        `src/services/furigana.ts`. kuromoji lazy-imported → its own 29 KB-gz chunk.
        Verified: 鎮めて→lemma 鎮める/furi しず; した→する; 〜ている stays split.
  - [x] Phase 2: `src/services/enrich.ts` (`enrichArticle`) — tokenize → batch
        `lookupLemmasBatch` by lemma → attach reading/meaning/JLPT/furigana. Reader
        renders raw text first, swaps in enriched blocks, caches them. Lemma-keyed
        SRS so conjugations collapse and the end-of-article sweep agrees.
  - [x] Phase 3: process-article stores raw `{type, text}` paragraphs; Pass 2/3 deleted
        (one fewer Gemini call, no linking queries). Old content[] articles auto-heal.
  - [x] Phase 4: POS-ranked disambiguation (replaces first-entry-wins), JLPT fallback
        ladder (kanji_jlpt → freq_rank, shown as `≈Nx`), THIRD_PARTY_LICENSES (NAIST
        IPADIC + Apache-2.0) + Settings acknowledgement.
  - [x] Furigana: multi-kanji compounds shown as one reading over the group (大統領 →
        だいとうりょう), not dumped on the first kanji; per-kanji RTK kept. Accuracy
        harness in scripts/furigana-accuracy.mjs (gold set + corpus scan).
  - [x] Heteronyms: curated watchlist (src/data/heteronyms.ts) of ambiguous-reading
        words; enricher batches them into one context-aware LLM call via the
        dictionary-lookup edge fn (type:'readings'), overrides only with an
        in-candidate hiragana reading, caches result. Needs edge fn redeploy.
  - [x] Per-kanji furigana: new `alignReading` (furigana.ts) replaces `alignOkurigana`
        at all call sites. Dictionary-driven backtracking aligner (kana = literal
        anchor, kanji = kanjidic readings + rendaku/gemination variants) finds the
        unique per-kanji split (病院→びょう/いん); falls back to whole-word reading on
        ambiguity or a known jukujikun. Fixes the okurigana-anchor blank bug
        (手当て→て/あ/て, was 手当→""). Data: `src/data/kanjiReadings.ts` +
        `src/data/jukujikun.ts`, generated by scripts/build-furigana-data.mjs from
        kanjidic2 + JmdictFurigana, lazy-loaded (~118 KB gz, own chunks, no LFS).
        Measured 0.004% wrong / 91.6% correct split over 206k words
        (scripts/furigana-align-accuracy.mjs). TOKENIZER_VERSION 3→4 to re-enrich
        cached articles.
- [/] Server-side JIT article production — always 1+ ready on open (issue #31)
  - Plan: docs/plan_overnight_ready_article.md. Server owns production via
    idempotent `ensureBuffer(userId)`; client becomes a pure consumer. N=2 buffer,
    daily cap M=15, 5-min stale-pending reclaim, kill switch off by default.
  - [x] Step 1: schema migration `database/16_server_jit_buffer.sql` (manual-apply) —
        adds status (pending|ready|read|dismissed|failed) + read_at/dismissed_at/
        retry_count to processed_news, backfills existing → ready, partial index on
        active (user_id,status) + (user_id,created_at) for the daily-cap count.
  - [/] Step 2: server JIT core (no triggers wired yet). All 7 guardrails.
        - [x] PK fix: processed_news → composite (user_id, id) so per-user articles
              don't collide on the story-derived id (database/17, manual-apply).
              process-article upsert now sets status='ready' + onConflict 'user_id,id'.
        - [x] `ensure_buffer_claim(user_id, candidates, N, M, reclaim_min)` RPC
              (database/17): advisory-lock txn → reclaim stale pending → count
              ready+pending + produced24h → bounded deficit → claim pending via
              ON CONFLICT, returns {buffer,produced24h,deficit,reclaimed,claimed}.
              (supabase-js can't hold a txn, so the locked core lives in PG.)
        - [x] `ensure-buffer` Edge Function: kill switch (JIT_ENABLED off by default,
              N=2/M=15/reclaim=5 env-overridable) → cheap pre-check (skip RSS when
              full) → fetch-raw-news candidates → RPC claim → process-article per
              slot (outside lock) → mark failed on error → one structured log line.
              JWT-derives userId (cron sends service key + body userId). deno check clean.
        - [x] Data-reality audit (docs/audit_buffer_readiness.sql): single-user
              beta (756 rows, 1 user), confirms clean-slate + M=15/N=2 + PK assumption.
        - [x] Corrective migration database/18_buffer_clean_slate.sql — resets the
              backfilled `ready` history → `read` so the buffer starts empty (16's
              `ready` backfill made deficit perpetually 0). One-shot, pre-go-live.
        - [x] APPLIED database/17 + 18, deployed ensure-buffer (v2) + process-article (v27).
        - [x] ISOLATED GATE PASSED (2026-06-13, JIT_ENABLED=true, cap bumped to 30):
              empty buffer → produced exactly 2; repeat calls → reason:full, produced:0
              (idempotent, no runaway). Guardrails #1/#2/#3/#7 + idempotency proven live.
        - [x] Verified on Vercel preview, then SHIPPED to prod (PR #44 → main 0213b73,
              deploy success). JIT_ENABLED=true confirmed live before merge.
        - [ ] Post-ship: clear stale client localStorage for the true fresh experience;
              consider JIT_DAILY_CAP 30 → 15.
  - [x] Step 3: server-owned read/dismiss — api.markArticleConsumed (direct RLS
        update, .in('status',['ready','pending']) so only a live buffer row moves,
        exactly once; raw cards & already-consumed no-op = guardrail #6) + api.ensureBuffer.
        store.syncConsumed wires markArticleRead/dismissArticle to both (fire-and-forget).
  - [x] Step 4: client consumer — api.fetchReadyBufferArticles surfaces ready rows at
        TOP of feed in loadHub (fixes invisible-cached-article bug); ensureBuffer fired
        on open; fetchCachedArticlesFromSupabase now filters status='ready' (no stale
        leftovers); client JIT effect REMOVED; redundant saveProcessedArticle Supabase
        mirror REMOVED; on-tap fallback kept. build + lint clean (no new errors).
        ⚠️ MUTUALLY EXCLUSIVE with server JIT — do not merge until JIT_ENABLED=true in prod.
  - [x] HOTFIX (2026-06-13): buffer-wedge deadlock. Server had 2 `ready` articles
        (healthy, under cap) but the feed showed nothing new. Cause: loadHub
        re-filtered server `ready` rows through the LOCAL seen set; swiping a raw
        headline before it's processed only wrote localStorage (no DB row), so the
        buffer re-produced that story → it landed `ready` but was hidden as "seen"
        → buffer stuck full at N → server stopped producing. Fix: (1) App.tsx
        loadHub trusts server `ready` status, no longer seen-filters the buffer;
        (2) api.markArticleConsumed writes a dismissed/read TOMBSTONE when no live
        buffer row matched, so ensure_buffer_claim's ON CONFLICT never re-produces
        a swiped raw headline. Self-heals existing stuck buffers on next open.
  - [x] Step 5: overnight cron — pg_cron + pg_net → ensure-buffer for active users
        (study_history in last 14 days), service-role key via Vault. Retire daily-feed.
        Cron adds overnight/daily-fresh seeding + bootstrap for non-opening users
        (event-driven app-open/read/dismiss refill already shipped in Steps 3/4).
        - [x] database/19_overnight_cron.sql (manual-apply): enables pg_cron+pg_net;
              jit_refill_active_users(active_days,max_users,timeout) reads the PUBLIC
              anon key from Vault (jit_anon_key) + hardcoded public URL, fans out ONE
              pg_net POST/active user to ensure-buffer (idempotent, fire-and-forget);
              nightly cron 'jit-overnight-refill' @ 09:00 UTC; defensively unschedules
              any daily-feed pg_cron job. ensure-buffer keeps verify_jwt=true; anon key
              is just the gateway pass (body userId is authoritative).
        - [x] daily-feed/index.ts marked DEPRECATED (banner); pg_cron schedule removed
              by 19. Dashboard-scheduled daily-feed (if any) must be disabled by hand.
        - [x] APPLY (your steps): (1) select vault.create_secret('<ANON_KEY>','jit_anon_key');
              (2) run database/19 in SQL editor; (3) smoke-test select jit_refill_active_users().
        - [x] After cron verified live: delete the daily-feed Edge Function deployment.
              (2026-07-19: cron.job shows jit-overnight-refill @ 0 9 * * * active;
              daily-feed deleted.)
- [x] Progress bucketing + sync fixes (2026-06-27): words wrongly in "Other"/Ungraded
      and lost on reinstall. Investigation traced one symptom to four distinct issues:
  - Root symptom: common N5–N4 words sat in Progress "Other" because their cached
    record had `jlptLevel == null`. JLPT data existed in JMDict the whole time
    (verified: 会社=N5, 道=N5, …); records stored read-past as "Implicitly parsed
    context" were never backfilled (write-once + jlptLevel never persisted).
  - [x] PR #85 — JLPT backfill (drains "Other") + seed difficulty for seen-but-
        ungraded words. `fetchJlptByEntryIds` (official→kanji→freq, shared
        fetchKanjiJlpt/deriveJlpt); Reader self-heals null jlptLevel on grade.
  - [x] PR #86 — reconcile locally-graded words up to the server (fill server nulls,
        never overwrite) + harden upsertWordProgressBatch (bad lastSeenTs no longer
        aborts the whole batch).
  - [x] PR #87 — rehydrate the word cache from the server after a wipe
        (`fetchDetailsByEntryIds`): Progress survives reinstall/cleared cache. Sync
        previously only UPDATED existing local words, never ADDED server-only ones.
  - [x] PR #88 — ROOT CAUSE of the partial restore: `fetchUserWordProgress` had no
        pagination, so PostgREST silently capped it at ~1000 rows. A 2210-word
        account only synced ~1000 — which throttled SRS sync, backfill, reconcile,
        AND rehydration. Now pages via `.range()`. (Affected any 1000+ word account.)
  - Verified end-to-end: Progress "Other" 1297→342; server ungraded 331→0
    (2210/2210 graded); reinstall rebuilds ~2200 words.
  - [ ] Known gap: words with no jmdictEntryId (proper nouns / tokenizer fragments,
        ~577) are never synced, so a reinstall still loses them. Future work: back
        them up via a string word_id (the table already allows it).
- [x] #67 FSRS scheduling engine (Phase D, 2026-07-11): real spaced-repetition
      due-dates on top of the coarse `difficulty` signal. Design + decisions in
      docs/fsrs-engine-design-67.md.
  - [x] src/services/srs.ts — pure `schedule(state,rating,now)` wrapping ts-fsrs
        (FSRS-6, request_retention 0.85, deterministic) + `ratingForReaderEvent`
        + `seedSrsFromDifficulty` (seeds initial stability from difficulty 1..10).
  - [x] scripts/test-srs.mjs (`npm run test:srs`) — 18/18 standalone assertions
        (esbuild-bundled, no framework): first review, monotonic growth, Again
        lapse, D3 early-vs-due gain, seed gradient.
  - [x] database/23_fsrs_scheduling.sql — scheduling columns + idx_uwp_due partial
        index + append-only srs_review_log; one-time backfill from difficulty +
        last_seen_at. APPLY BY HAND in Supabase, then vacuum analyze the table.
  - [x] store.applyDifficultyEvent scheduling arm — read-past="Good", lookup=
        "Again"; reading ALWAYS advances the schedule (push self-limited by FSRS
        early-review math → shrinks the flashcard deck). Persist v5→v6 eager seed.
  - [x] api.ts — scheduling columns in fetch/upsert (partial upsert never nulls a
        schedule) + logSrsReviewToSupabase.
  - [x] wordPriority.ts — dueAt/stability on WordSignal + compareByDue comparator
        (provided; #72 wires compareStuck's callers over to it).
  - Verified: 18/18 tests, tsc -b, full vite build (ts-fsrs bundles), 0 new lint.
  - [ ] APPLY (your step): run database/23_fsrs_scheduling.sql in the Supabase SQL
        editor, then `vacuum analyze public.user_word_progress;`.
- [/] Study-pacing flood fix — "flashcards augment reading" (see docs/study-pacing-flood-fix.md)
  - Symptom: Study tab opened to ~1400 due at once. Cause: #67 seed anchored due_at
    at last_seen_at, so the whole seed-on-sight back-catalog came due together; #68's
    D2 grandfather kept it all `active`. NOT a queue-cap bug.
  - Model (Policy F): easy (difficulty ≤ 3) → stay active, forward-reseeded FAR OUT;
    medium+ → back to the intake queue (drip 3/day). No hard review cap (it only hides
    genuinely-due cards); the natural cap is small inflow via the reseed + pre-due window.
  - [x] audit-reseed.cjs — read-only policy sweep over real data (683 easy→SRS ~10/day,
        1943→queue).
  - [x] srs.ts — seedForwardFromHistory / estimateStability (now-anchored, exposure-boosted,
        deterministic spread).
  - [x] pacing.ts — decidePacing (Policy F) + isActiveForPacing + spreadFractionForKey.
  - [x] store.resetStudyPacing + api.resetStudyPacingBatch (batched, writes nulls);
        Settings → "Rebalance Flashcard Deck" button (confirm-gated).
  - [x] deck.ts — latent, default-OFF reviewCap primitive (dueShown vs due).
  - [x] Pre-due surfacing window: wordPriority.ts (preDueUrgency / selectPreDueFloor,
        window = 12% of interval, 1–21d) + process-article/index.ts (interval_days, floor
        by pre-due urgency).
  - Verified: test-srs 36, test-deck 32, test-pacing 15, test-wordpriority 25,
        test-intake 14 — all green; tsc clean; 0 new lint.
  - [ ] ACTIVATE (your step): deploy process-article, then Settings → Rebalance Flashcard
        Deck. No new DB column (reuses user_word_progress scheduling columns).
- [x] Morning-empty-deck fix + in-card grade strip (Jul 13)
  - Symptom: 0 cards at 9:36am, then a single NEW card (出口) that was just read.
    Verified against prod data: 出口 was a WordModal mastery-tap promotion (by
    design); the daily batch never ran (rolling 24h gate — phone last promoted
    12:17pm Jul 12); and Jul 11's 3 promoted words (reps 0 server-side) were
    invisible because rehydrate dropped promotedTs/intakeStatus/schedule fields.
  - [x] store.promoteIntakeQueue — gate by LOCAL CALENDAR DAY (sameLocalDay), not
        rolling 24h; count words already promoted today (promotedTs, rides the
        sync — cross-device + manual modal promotions) against newWordsPerDay;
        only deck-eligible (JLPT-leveled) queued words may win slots.
  - [x] store.checkDailyKanji — same calendar-day gate (same drift bug).
  - [x] syncSrsWithSupabase rehydrate — carry stability/dueAt/reps/lapses/
        srsStatus/intervalDays/fsrsDifficulty/lastReviewedTs/intakeStatus/promotedTs
        so cross-device promotions surface in the deck.
  - [x] Flashcards.tsx — constant card height (min(540px,62vh) both faces); the 4
        grade buttons now live INSIDE the back face as a hairline-divided bottom
        strip (no height change on flip); empty-deck snapshot rebuilds when the
        async app-open promotion lands.
  - Verified: all 5 test runners green (122 total), tsc -b + vite build clean,
    0 new lint; Playwright walkthrough (front → flip → grade → next card).
  - [x] Grade-strip restyle (variant A): floating white capsule pills, grade color
        carried ONLY by a soft tinted shadow (no dots, no divider grid); JLPT tag
        de-pilled to plain text so it doesn't read as a fifth button.
  - [x] D3 revision (Policy F): a modal mastery-tap no longer fast-tracks a word
        into the deck. Hard/medium record the grade and STAY QUEUED (daily
        foundation-first cap seeds from the grade at promotion); EASY activates
        into far-out maintenance via decidePacing (promotedTs null → never a
        "new" card, doesn't spend a daily slot). Was how 出口 jumped the queue.
- [x] Discover mode (#113) — Study-tab triage of unseen words (Jul 14)
  - Entry: offered only once the due deck is done (empty-deck and deck-complete
    states show "Discover new words"; needs a known JLPT level). Batches of 20
    from get_intake_candidates (entry-id keyed, foundation-first: lowest JLPT
    level with unseen words, most common first) — NOT get_unseen_common_words,
    which returns no entry_id so grades couldn't sync.
  - [x] store.gradeDiscoverWord — materialises an entry-id-keyed record (same
        template as a promotion win; the flip counts as an exposure) then applies
        the Policy F split: EASY → far-out maintenance (decidePacing keep-active,
        promotedTs null — never a "new" card, no daily slot); MEDIUM/HARD →
        intake queue with the grade recorded, exits via the daily cap exactly
        like a med/hard grade from reading. Sync always writes intakeStatus
        (row doesn't exist server-side yet); logs mastery_change source:discover.
  - [x] Flashcards.tsx — shared FlipSurface extraction (due deck + Discover use
        the same card); Discover header/progress bar; Hard/Medium/Easy pills
        (captions "study soon"/"known" instead of interval previews); batch
        summary with "Discover more" / Done; graded words excluded on refetch.
  - [x] furiganaSegments fix — an EMPTY furiganaMap fell into the partial-map
        healing path (per-char identity segments), so map-less words (all
        Discover cards, promoted intake words) never showed their reading on
        reveal. Empty map now falls through to the whole-word reading fallback.
  - Verified: Playwright walkthrough (empty state → Discover → flip → grade
    Easy/Hard/Medium → store records correct: easy active/promotedTs null/due
    +40d, med/hard queued no schedule → Progress buckets show them → deck stays
    empty → re-entry excludes graded → batch summary → Done). All 5 test
    runners green (122), tsc + vite build clean, 0 new lint in touched files.
- [x] Discover polish + furigana repair (#115, Jul 14)
  - [x] Discover pills label-only (dropped "study soon"/"known" captions).
  - [x] Discover cards align furigana via alignReading (same as enrichment) and
        persist the map on the materialised record.
  - [x] Wired up loadReadingData() at app bootstrap — #36's per-kanji aligner was
        never loaded at runtime, so alignReading silently degraded to
        alignOkurigana app-wide (意味/病院 showed one grouped reading).
  - [x] One-shot "Re-align Furigana" in Settings → Advanced (mirrors Rebalance):
        recomputes the stored furiganaMap back-catalog locally (furiganaMap never
        syncs to user_word_progress); self-hides via lastFuriganaRealignTs.
- [x] Study focus mode + 完了 finish card + Progress donut polish (Jul 14)
  - [x] Progress: JLPT labels inside the mini donuts (count removed), 'Other'
        level dropped from the selector, level row space-evenly (edge gap ==
        inter-donut gap), detail donut shows total word count (percent-seen
        removed), thicker ring, larger legend text.
  - [x] Flashcards focus mode: first tap into a card hides the bottom nav and
        the card grows into the space (min(660px, 74vh)); tap outside the card
        exits; in-card taps stopPropagation so grading never exits; focus
        releases on session end / unmount.
  - [x] 完了 finish card replaces the plain deck-complete text: same flip
        surface, front 完了 / COMPLETE, back お疲れさま + session cards /
        reviews today / day streak + compact "Discover new words" pill.
  - Verified: Playwright walkthrough (seed deck → focus on tap → outside-tap
    exit → re-focus → grade 8/8 → finish card flip → Discover launch with live
    candidates → focus re-entry). tsc clean.
- [x] Path-forward Phases 0–1: hardening + learning-loop quality (Jul 18)
  - [x] 0.2 Gemini output validated before persisting in process-article (#118):
        parseBlocks-style structural check inside the retry loop; a bad
        generation regenerates instead of writing a client-crashing article.
  - [x] 1.3 Real token/cost telemetry (#127): usageMetadata logged per article
        and persisted to processed_news.metadata->'usage' (SQL-aggregatable).
  - [x] 1.1 Concept↔SRS strong matching (#123, closes #103): concepts extracted
        on every article; reverse user_word_progress ⋈ jmdict_senses gloss match
        (client-side over the pre-due pool, no migration); matched studied words
        lead clusters past the JLPT-tag gate; review floor concept-aligned.
  - [x] 0.4 localStorage bounded (#119, closes #54): id lists capped at 1000 +
        quota evict-and-retry so a full quota can't silently drop grades.
  - [x] 0.3 Error monitoring (#126): DSN-gated lazy Sentry + root ErrorBoundary
        (no more white screens); invokeEdgeFn + quota failures report. LIVE in
        prod — VITE_SENTRY_DSN set in Vercel + .env, verified in the bundle.
  - [x] 1.4 Correctness batch (#121): buildFuriganaMap extracted to _shared +
        46-assert fixture runner (test:furigana; round-trip invariant incl.
        jukujikun); intake candidate fetch retries once; grade pills use
        reviewWord's exact new-card predicate (due-but-ungraded showed wrong
        intervals).
  - [x] 1.2 Local-only word gap (#124): entry-less graded words sync under their
        surface key and rehydrate after reinstall (word_id has no FK — no
        migration); healing pass keeps retrying links each session.
  - [x] 0.5 PWA service worker (#125): vite-plugin-pwa prompt mode, update
        banner (hourly + foreground checks), offline kuromoji via CacheFirst,
        /api/* excluded from SPA fallback. Verified serving at /sw.js in prod.
  - [x] Manual follow-ups (done 2026-07-19): deployed process-article +
        dictionary-lookup; verified jit-overnight-refill cron live and
        deleted daily-feed; beta users notified to hard-refresh once for
        the first SW; closed #71/#72 (shipped in #97). Phase 0 fully done.
- [/] Phase 2.2 Customizable feed topics (#10) + source-fullness audit (Jul 19)
  - [x] Read-only audit of processed_news source_kind (n=255 tracked rows,
        2026-W25→W29): snippet tier fully eliminated (0%) since #49/#57, but
        only ~35-45%/week land `full`; ~55-65% stall at `partial` (median
        ~870 chars). Root cause identified: EXTRACT_TEASER_THRESHOLD=600 in
        process-article skips Jina extraction for any teaser ≥600 chars, while
        fetch-raw-news TEASER_CAP=800 ships description-teasers up to 800 —
        so the 600-1500-char band (all Guardian-style feeds) never gets
        upgraded to a full body. Every partial row sits in that skip band.
  - [x] Sourcing fix applied (same session): process-article now extracts
        whenever a source body < FULL_SOURCE_CHARS (1500), not < 600 —
        converts the stranded partial band to full at ≤4 Jina calls/article;
        fullBody now requires a ≥1500-char body (short Jina stubs no longer
        count). Lead-source cap raised 2500→4500 (LEAD_SOURCE_CHAR_CAP;
        corroborating sources stay 2500, total stays 7000) since truncating
        the lead costs real facts; fetch-raw-news FULLTEXT_BODY_CAP matched
        to 4500. Watch metadata->'usage' token telemetry (1.3) + re-run the
        database/20 audit query after a week to confirm partial→full shift.
  - [x] Curated topic catalog, 15 topics: world, technology, science,
        business, sports, culture, health, japan, ai, space, gaming,
        climate, food, travel, politics. 26 new feeds added across
        BBC/Guardian/NPR desks + Verge AI, TechCrunch AI, NASA, Polygon,
        Japan Times. Pool auto-scales per-feed depth (POOL_TARGET=132) so
        selecting every topic doesn't grow the clustering prompt. All feed
        URLs verified 200 (redirect targets canonicalized).
  - [x] fetch-raw-news accepts `topics` (sanitized against catalog; empty/
        unknown → world+technology+science defaults = pre-#10 behavior).
  - [x] ensure-buffer reads user_preferences.feed_topics and passes it, so
        server-produced JIT buffer articles honor the selection (cron too).
  - [x] Client: feedTopics in store (null = never chosen) synced via
        upsertUserPreferences + rehydrated in syncSrsWithSupabase; App.tsx
        passes topics on both fetchNewsFeed paths; Settings "Feed Topics"
        toggle-chip card (at least one topic enforced). UI chosen over
        checklist/feed-strip/bilingual variants.
  - [x] Verified in-browser (Playwright, dev mode): chips render, toggles
        update + persist across reload, last-topic guard holds. Caught in
        verification: feedTopics missing from persist partialize (selection
        silently lost on reload) — fixed. tsc clean.
  - [x] APPLY (done 2026-07-19): database/26_feed_topics.sql run; fetch-raw-
        news + ensure-buffer + process-article deployed. Verified live:
        feed_topics column present (existing row null → defaults),
        topics=null → World/Technology defaults, topics=[japan,ai] →
        Japan 15 + AI 25 cards. process-article sourcing fix will show in
        source_kind of the next JIT-produced articles — re-run the
        database/20 audit query after ~a week (expect partial ≪ 65%).
  - [ ] Note: custom free-text topics deliberately deferred to #11 (RSS
        management) — Google News RSS query feeds ship headline-only teasers
        behind redirect URLs that Jina can't extract, which would reintroduce
        the snippet tier the sourcing work just eliminated.
  - [ ] Manual follow-ups: supabase functions deploy process-article +
        dictionary-lookup; verify jit-overnight-refill cron then delete
        daily-feed; close #71/#72 (shipped in #97); beta users hard-refresh
        once for the first SW.
- [x] JLPT vocab tag cleanup (2026-07-19): audit (docs/jlpt_vocab_audit.md) found
      ~16% of jlpt_level tags were homograph/homophone junk (はい tagged via 肺,
      顔=かんばせ as N5) and 45 real N5 words overwritten to N1-N3 (会う, 来る,
      する, 頭). enrich_jlpt.cjs rewritten: single best entry per deck word,
      reading-corroborated kanji matches, easiest-level-wins, kana-primary
      scoring, overrides file, dry-run + diff. Applied: 8,596 → 7,767 tagged
      (N5 827 → 705). user_word_progress repaired (fix_progress_rows.cjs:
      10 junk rows deleted, 26 remapped/merged preserving streaks — 万 kept its
      33 sightings) with client tombstones + persist v8 migration so stale
      caches can't resurrect them.
  - [ ] Manual follow-ups: re-run database/15_backfill_unseen_difficulty.sql
        (re-seed unseen difficulty from corrected tags); hard-refresh PWA after
        deploy; re-run fix_progress_rows.cjs if any tombstoned rows resurrect.
  - [x] Homophone attribution fix (follow-up, same day): pickBestEntry now
        prefers kana-primary (uk/no-kanji) entries for kana lemmas — freq-rank
        tiebreak had credited する to 擦る (×155), いる to 射る (×43), なる to
        生る (×108); rows remapped server-side, persist v9 drops local copies
        once (RECOVERABLE_WORD_IDS, not tombstoned — real words). Sync now
        refreshes JLPT labels daily from the server (stale 来る/先 showed as
        N1). なる pinned to 成る in the enricher (生る keeps its legit N3 tag).
- [x] Feed mixing + language fixes (2026-07-19, follow-up to #10/#129):
  - User report: three Space articles in a row + a Spanish headline. Traced:
    rerankByRichness was topic-blind and NASA is the only full-text feed in
    most selections → every tier-2 card was Space and ensure-buffer claims in
    list order; NASA's main feed also carries Spanish-language releases.
  - fetch-raw-news now round-robins across TOPICS first (richness orders
    within each topic queue — post-extraction-fix it's only a Jina-cost
    optimization); domainOf collapses subdomains to the registrable domain
    (science.nasa.gov = www.nasa.gov); isValidItem drops non-English titles
    via a Spanish stopword screen (≥3 distinct hits; "Los Angeles"/"El Paso"
    safe). 12 behavior asserts in scratch harness.
  - Deployed + verified live: 12-topic selection serves a perfect 1-per-topic
    cycle (Space once per cycle, richest card leading); space-only pool has
    0 Spanish titles while the English twin of the filtered release remains.
- [x] Long-form Phase A: BYOC paste import + 書庫 Library tab (#38/#58, Aug 8)
  - Design: docs/long-form-content-design.md (approved 2026-08-08). A work's
    parts are regular processed_news rows; Phase A ships single-part works
    only (300–10,000 chars, no chunking).
  - [x] database/27_long_form_works.sql: long_form_works table + RLS,
        processed_news source_type/work_id/part_index columns,
        ensure_buffer_claim recounted on source_type='news' only.
        ⚠ APPLY IN SUPABASE **BEFORE** deploying frontend + edge functions
        (client feed queries filter on source_type).
  - [x] process-article: importText input path — length guards, 3-imports/24h
        server guard (429 errorKind import_limit), work row created after a
        successful generation (no orphan works), part saved ready with
        grouping columns; shared personalization engine untouched.
  - [x] ensure-buffer: pre-check counts filter source_type='news' (works never
        consume the news buffer or its daily cap).
  - [x] api.ts: LongFormWork type, fetchWorks (part-ready annotation),
        importPastedText, importErrorMessage, updateWorkStatus; feed cache /
        ready-buffer queries exclude non-news rows.
  - [x] Library.tsx (書庫): filter pills (すべて/インポート/雑誌), flat
        news-card-style list (active first, finished after, 完了 badge),
        importing placeholder card, + button bottom-sheet with live char
        count → part estimate and CTA gating; auto-opens the Reader on
        import success. BottomNav gains the 5th LIBRARY tab (flex widths).
  - [x] App.tsx: library list/reading view state; works read in the SAME
        Reader (a part is an article — cached via saveProcessedArticle before
        open); 完了 marks the work finished (stays re-readable, no dismissal).
  - Verified: tsc + vite build clean, lint at pre-existing baseline; Playwright
    dev-mode walkthrough (5 tabs → Library empty state → sheet: short/valid/
    over-cap estimates + CTA disabled states → news feed regression OK).
    Full import flow needs database/27 applied + `supabase functions deploy
    process-article ensure-buffer`. (Applied + deployed 2026-08-08; migration
    renumbered 26→27 after rebasing over #129's database/26_feed_topics.sql.)
- [x] Long-form Phase B: chunking, multi-part reader, URL import (#38/#58, Aug 8)
  - Design doc §3–§5 + §7 (docs/long-form-content-design.md). No new migration:
    continuity/reading_position columns shipped with database/27.
  - [x] rewritePrompt.ts: `longform` variant — adapt-don't-summarize framing,
        ~1 output paragraph per ~900 source chars (clamped 3–12), continuity
        injection (summary + pinned proper-noun renderings + style note),
        mid-work parts end without a wrap-up. News prompt verified
        byte-identical across all 10 news fixtures.
  - [x] process-article: paste cap raised to 40,000 chars (soft-warn 20k in
        the sheet); deterministic paragraph-boundary chunking into balanced
        ~10k-char parts (headings preferred, sentence-split fallback for
        wall-of-text pastes); `importUrl` path via Jina (12s timeout, 422
        import_fetch_failed, over-cap pages truncated at a paragraph
        boundary); `{workId, partIndex}` JIT part path — pending-claim row
        (準備中 in the Library, 409 while fresh, failed on error → retry),
        idempotent ready-part return, continuity extracted from the previous
        part's generated Japanese and persisted per work; guards: 3 imports +
        15 parts per rolling 24h.
  - [x] Reader.tsx: 第N部/全M部 meta chip; section break replaces 完了
        between parts (部・完 + overall % + words-met recap + 続きを読む /
        preparing spinner / retry); JIT-prepares part N+1 past 60% scroll
        (poll-through-409); invisible resume — reading position saved
        debounced on scroll (part+block+percent onto the work row), reopening
        pre-scrolls the first unread block to mid-screen.
  - [x] Library.tsx: 貼り付け/URL sheet tabs, live part estimate
        (約N字 → 全X部) + 20k soft warning, resume-aware card open (saved
        part first, part 1 fallback), in-progress cards show 第N部・全M部 +
        thin bottom-edge progress line.
  - [x] App.tsx: onNextPart swaps the keyed Reader to the next part;
        resumeBlockIndex plumbed from the Library.
  - [x] #6 minimal slice (required by design §7 before Phase B testing):
        sandboxMode store flag + Settings toggle (Advanced) — recordWordSeen /
        applyDifficultyEvent / setWordMastery / reviewWord / gradeDiscoverWord
        all no-op while on (local + server), persisted with a loud warning.
  - [x] Eval harness: `longform` fixture passthrough, ±3 paragraph tolerance
        for longform, output cap 16384→32768 (longform outputs truncated);
        new fixtures EVAL-011 (part 1, lexicon reused from EVAL-010) and
        EVAL-012 (part 2 + continuity). Live runs: both clean — fidelity 5/5,
        jlpt 4/5, naturalness 3/5 (lexicon circumlocutions, same tradeoff as
        the news lexicon path), review 2/2, continuity part opens mid-story
        with no re-introduction. Rule 7 tightened after paren-aside flags.
  - Verified: build + lint at baseline, news prompts byte-identical,
    Playwright dev walkthrough (sheet tabs, estimates incl. 全3部 at 25k +
    soft warn, over-cap CTA disable, URL validation, sandbox toggle + all
    five write-gates). Ship: `supabase functions deploy process-article`
    (ensure-buffer unchanged), then merge frontend. Multi-part end-to-end
    needs a real account — test with Sandbox Study Mode ON.
- [x] Nav: fold Progress into REVIEW (prep for podcasts' LISTEN tab, docs/podcast-design.md §6.1)
  - [x] STUDY → REVIEW label; PROGRESS tab removed. Rail: NEWS · LIBRARY · REVIEW · SETTINGS
        (SETTINGS is swapped for LISTEN in the podcasts PR).
  - [x] Review.tsx: 復習 | 進捗 segmented control (Seen/Discover pill style) over
        Flashcards and Progress; due-count badge on 復習; opens on 復習 when cards are
        due, else 進捗; explicit choice remembered by App for the session. Both panes
        stay mounted once visited so switching never re-snapshots the deck.
  - [x] Focus mode hides the segmented control along with the nav.
  - [x] Progress `embedded` drops its page title; deck snapshot moved to services/dueDeck.ts.
  - Verified: build + lint clean on touched files; Playwright dev walkthrough (empty deck →
    進捗 default, seeded deck badge 8 → 7 after a grade, focus hides control + nav,
    segment switch keeps card position, choice remembered across tab switches).
- [x] Generated podcasts v1 (#12) — docs/podcast-design.md (§10 = what shipped), mockup docs/mockups/listen.html
  - [x] P0 spike (scripts/spike-podcast.mjs): ElevenLabs v3 vs v4 on our Japanese content → v4 (faster, 7–20 dB cleaner);
        designed voices (Voice Design) over library voices; 7-persona rotating cast incl. 関西弁/博多弁
  - [x] Backend (DEPLOYED 2026-10-09): migration 28 (podcast_episodes + private `podcasts` bucket), ELEVENLABS_API_KEY
        secret, generate-podcast (script → voice in two invocations; article/digest/topic/text/url sources)
  - [x] Frontend: LISTEN tab replaces SETTINGS; Listen.tsx list + create sheet + daily digest on first visit;
        PodcastPlayer.tsx synced transcript, tap-to-lookup, seek, speed, listen-first, Media Session, resume
  - [x] useWordLookup hook extracted from Reader (Reader migrated, re-verified)
  - [ ] Follow-ups: mini-player (store audio slice), pg_cron digest pre-generation, lexicon for topic/text
        episodes, listening mastery, podcast eval fixtures
- [x] Podcast from an article / long-form part + create-sheet redesign (2026-10-10) — mockup docs/mockups/podcast-create.html
  - [x] Reader headphone icon (news + long-form parts) → PodcastSheet with the article as source (`kind: 'article'`,
        no backend change; parts are processed_news rows); toast 聴くタブで作成中
  - [x] PodcastSheet shared by LISTEN + Reader: grouped layout (source slider + hero input / ＋ リクエスト / length + 作る),
        fixed source-pane height, 作る lifts when ready; optional request → `instructions` (≤300 chars, prompt
        unchanged when empty)
  - [x] SliderToggle extracted from Settings (4 copies migrated; Vocab Use now reactive) and used for LISTEN filters
  - [x] useScrollLock: sheets + WordModal no longer let the page behind scroll
  - [x] docs/design-system.md (approved) + CLAUDE.md pointer
  - [x] Deploy generate-podcast (instructions field) — deployed 2026-10-10
  - [ ] Design drift follow-ups (design-system.md §8): black + buttons, Library filter pills, REVIEW toggle, olive token
- [x] Top row + adaptive labels (2026-10-10) — mockup docs/mockups/top-row.html, design-system.md §6.9–6.10
  - [x] No global header on tab pages: one PageHeading per tab (title + slider-lines settings mark); reading keeps a
        back-arrow-only row; LISTEN/LIBRARY + moves to the end of the search row (34px)
  - [x] Adaptive labels: English default, Japanese when the reader learns the word (easy in wordDatabase — vocab,
        not level); staged (LIBRARY 本棚 → 書庫, LISTEN 聞く → 聴く gated on RTK 聴); sticky `labelStages`; ~4.5s switch event on page titles, nav
        follows; Settings → Interface Language
  - [x] Tap a page title → its word card (本棚/書庫 rarely appear in news, so this is where they get graded)
  - [x] index.html notranslate (Chrome was auto-translating the Japanese UI)
- [x] Archive organize: LISTEN + LIBRARY (2026-10-10) — mockup docs/mockups/archive-organize.html, design-system.md §6.8
  - [x] Shared ArchiveList: month groups (newest open, older collapsed with a summary line), replaces the filter rows
  - [x] Search (services/archiveSearch.ts): Japanese + English, case/width/kana-folded; body text loaded on first
        search (episode scripts + source; work parts + raw import); body hits show an EN/JA excerpt
  - [x] Swipe left to delete (long swipe deletes outright), long-press → select mode + bulk delete, 5s undo toast
  - [x] deleteEpisodes (row + MP3) / deleteWorks (parts cascade); LISTEN list limit 50 → 900
  - [x] database/29_archive_delete.sql applied to prod 2026-10-10 (storage delete policy for own podcast audio)
- [x] Long-form part navigation (2026-10-10) — mockup docs/mockups/longform-section-nav.html
  - [x] 第N部 chip → 目次 sheet (ready / 準備する / 準備中 / もう一度 / locked rows; rows show each part's opening line)
  - [x] しおり = furthest point (saves only move forward); しおりに戻る pill while behind it; 前の部 + 目次 links under 続きを読む / 完了
  - [x] Card progress edge (LIBRARY / LISTEN) → --accent-primary; slate blue was too loud (design-system.md §2, §6.5, §6.11)
  - [x] Reader chrome: header reveals after 40px of cumulative upward scroll (was 40px in one frame = fast flick only),
        always shown near the top and at the end of an article/part, and not hidden by the long-form resume pre-scroll
  - [x] Tab switch (bottom nav / settings) scrolls to top and keeps the nav showing (services/chromeScroll.ts)
- [x] UI polish (2026-10-10): News first card 1.6rem below the heading; settings mark centred over the archive +;
      Japanese nav labels 0.78rem in a fixed 1rem line (design-system.md §6.9, §6.10)
- [x] 今日 home tab (2026-10-11) — mockup docs/mockups/home-today.html, design-system.md §6.12
  - [x] Tabs 今日 · 読む · 聞く · 復習; the app opens on 今日; News + 本棚 merge into 読む (ニュース | 本棚 segment)
  - [x] 今日: cards due (→ 復習), 続きを読む (last-opened work at its しおり), 今日の漢字, new podcast, two news picks
  - [x] Settings mark only on 今日; shared Segment component (REVIEW migrated)
  - [x] Title switch replaces 読む's segment: ニュース | 本棚 in the heading, active 2rem / others 1.2rem at 50% (mockup docs/mockups/title-type.html #1)
  - [x] 聞く gets the same switch: 番組 (podcasts) | 音楽 (近日公開 placeholder)
  - [x] 今日 hides the review card when nothing is due
  - [ ] Verify JMDict entry ids for 今日 / 読む / 番組 / 音楽 and add them to UI_LABELS (matched by surface until then)
  - [x] 音楽 page (music)
  - [x] 音楽 lists: shelf with すべての曲, リストに追加 sheet, list page + picker, queue with auto-advance (database/34_playlists.sql)
  - [x] Progress ring replaces 本棚's `2 / 5` and 番組's `4 / 12分`: the total inside a hairline ring that fills as you read or listen, soft slate once finished (mockup docs/mockups/progress-ring.html #1, no unit)
  - [x] Home + 音楽 polish (docs/mockups/home-music-polish.html): 今日 → Home (house icon, ホーム), larger card text, a recent-list block; song ＋ moves to the 曲 row, larger kickers; list play is the lifted circle
- [x] Podcast freeze at ~5:11 (2026-10-12): long episodes are voiced in ~1,900-char pieces and the MP3s were
      joined byte-for-byte, each with its own ID3 tag and Xing/Info length header. Safari took the first piece's
      length as the episode's, so the element "ended" at ~5 min while audio played on (frozen highlight/clock,
      lock screen −0:00). services/mp3.ts strips tags + header frames: server-side for new renders
      (_shared/elevenlabs.ts), in the audio cache, and as a one-time source swap in the player for stored episodes
  - [ ] Deploy generate-podcast (`supabase functions deploy generate-podcast`) so new episodes are clean at source
- [x] Long-form import failures (2026-10-12): an import held one request open through the whole Gemini
      rewrite of part 1, so iOS backgrounding / screen lock or a slow, retried generation failed it. Now the
      server saves the work and answers 202 at once; part 1 runs through the JIT part path (now accepting
      partIndex 1) in its own invocation (EdgeRuntime.waitUntil self-call). The Library polls every 5s while a
      part 1 is preparing; a failed or stalled (>6 min) part 1 shows 失敗 · タップで再試行 and retries in the
      background (`background: true`).
  - [ ] Deploy process-article (`supabase functions deploy process-article`) after the web app is live
- [x] Song queue stopped after one song with the phone locked (2026-10-12): the hand-off unmounted the player
      and fetched/signed the next song before playing; iOS suspends the page once audio stops, so it never
      finished. SongPlayer now prepares the next song while one plays and, on 'ended' (hidden page),
      lock-screen ⏭, a countdown end, or locking mid-countdown, swaps the source and plays inside the event;
      the next player adopts the element without resetting it
- [/] Grammar as a first-class study item (#43, plan: docs/grammar-plan.md)
  - [x] Plan, mockup (docs/mockups/grammar.html), sources research
  - [x] JLPT checklist N3–N1 (docs/grammar/jlpt-checklist.tsv) matched to NINJAL (docs/grammar/ninjal-match.tsv)
  - [x] Phase 0: rule engine + 21 starter rules + test harness (docs/grammar/phase0-report.md)
  - [/] Phase 1: tap → grammar panel in the reader
    - [x] Catalogue of 95 points: 81 N5–N4, 8 N3 news staples (によると, について…), 6 casual forms; one rule + entry each (harness checks every example; NINJAL recall 95%, report in docs/grammar/phase1-report.md)
    - [x] Reader matching at open, grammar-first taps, PATTERNS rows, 。 sheet list, lit span, taller panel, local EASY/MEDIUM/HARD
    - [x] dictionary-lookup: grammar-point insight + point names in the word insight (needs deploy)
    - [ ] Not rule-able from tokens alone (left out): particle senses (に place/time/target, と "and"/quote), 〜がる and 〜方 (tokenized as one word)
    - [ ] NINJAL (CC BY 4.0) attribution in the app (no credits screen yet)
- [/] RTK kanji deck: a second study deck imported from Anki (plan: docs/rtk-kanji-deck-plan.md, mockup: docs/mockups/kanji-deck.html)
  - [x] Anki data audit (726 kanji since the Feb 2026 restart, 3,506 reviews) + FSRS replay test (import keeps Anki's schedule)
  - [x] Decisions: 復習 opens on two deck rows (B); card back = kanji, keyword, readings, components, known words with furigana; grading = slider set from thinking time, tap the card to move on (both decks)
  - [x] Phase 1: migration (database/35, applied), kanjiDeck.ts + scripts/test-kanji-deck.mjs (25 checks), scripts/import-anki-rtk.mjs (imported: 726 kanji, 3,506 reviews, due dates match Anki)
  - [x] Phase 2: deck rows, kanji session (card back from src/data/rtkKanjiInfo.ts), grade slider from thinking time + tap to move on (both decks), daily new-kanji drip, rtkLevel from the deck, New kanji / day in Settings
  - [x] Phase 3: Home 復習 card with both counts
  - [ ] Components miss primitives that aren't kanji (掛 shows "finger · soil", not "finger · ivy")
  - [ ] New kanji / day is per device (kanji store), not synced to user_preferences
- [x] Flashcard feel: the study card as lifted paper with a pile underneath, a quiet press / flip / lift-away, bigger kanji, slider raised and caption removed (both decks; StudyCard.tsx, mockups docs/mockups/flashcard-feel.html → flashcard-feel-2.html variant C)
- [x] Welcome-back reviews (Dec 15, docs/welcome-back-reviews.md): per-deck daily review limit from the
      learner's own pace (1.5× their usual day from progress_activity, 20/15 floor, Settings Auto or a number);
      reviews beyond it wait; welcome-back mode (3+ days away, or a backlog over two usual days) orders by recall
      chance and pauses new words/kanji; new cards also wait when reviews fill the day; stopping point every
      20 cards; Home line and TODAY/waiting on the deck rows; ハルカ told about a break; scripts/test-comeback.mjs
  - [ ] APPLY (optional): database/49_review_comebacks.sql (welcome-back period log); deploy tutor-chat
  - [ ] Check ~Jan 15: periods started vs cleared, days to clear (query at the end of 49)
- [/] Intake v2: learn the words you meet, one level up (docs/intake-v2-spec.md; July audit docs/srs-usage-audit-2026-07-18.md)
  - [x] Diagnosis (Oct 18): N5 89% solid, but intake spent Jul–Oct on the rare N5 tail; 88 of 222 new cards first-graded Easy; 771 N4/N3 words met in reading parked; lexicon articles had no new-words slot
  - [x] One score per word (need, exposure, usefulness, level fit around a working level), top N win, no quotas; junk gate (dictionary's own level, no dates/affixes/unranked katakana); scripts/test-intake.mjs 35 checks
  - [x] Easy first-grade refund + same-day top-up (budget 4× cap); deck admits JLPT-unrated ranked words
  - [x] Hygiene: seen/lookup sync sends intake_status; progress upsert retries once
  - [x] Target words: newest cards offered to lexicon rewrites (EVAL-013: 2 used, known share 55% vs 56% baseline)
  - [x] Target words unglossed (Oct 19): no yugen-box for this week's new cards, so reading past one means something
  - [x] Read-past refund (Oct 19, Change 3b): a new card read past without a lookup frees its slot like an Easy
        first grade; logged as mastery_change refund 'read_past'
  - [ ] Check read-past refunds (~Nov 1): next flashcard grade of refunded words; many Again → one-tap 知ってる? check card
  - [ ] APPLY (your step): database/39_intake_v2.sql (RPCs + NULL intake_status backfill)
  - [x] New words / day stays 3 (Settings stepper)
  - [x] Change 5: grammar signal, built as an implicit rating (first open → medium, 3 days of opens → hard; a hand rating wins), since the slider already existed
  - [-] Change 6: dropped. 進捗's level donuts already show solid share per level; nightly level_snapshots keep the history
  - [x] Overnight prep: daily-prep edge fn + crons (08:30 UTC intake, 09:40 UTC digest podcast); intake runs server-side in the learner's timezone before the news refill, so articles carry the new words; the client adopts server promotions
  - [x] ハルカ struggle rule: a word marked wrong in ≥2 tutor threads in 30 days gets chosen (max 3 a night). No UI and no undo (decided Oct 18): a word you already know gets graded Easy and refunds its slot
  - [x] Target words in podcasts (script prompt) and songs (first review words)
  - [ ] APPLY (your step): database/40_overnight_prep.sql, deploy daily-prep, process-article, generate-podcast, generate-song
  - [ ] Later: grammar points scheduled like words (needs design: what's a grammar "card"?)
  - [ ] Re-audit ~Nov 1 against the spec's acceptance criteria
- [ ] Tutorial mode: first-run hints for non-obvious gestures (tap the card to move on, the thinking-time default, swipe to dismiss in the feed)
- [/] ハルカ agent: tutor + learner memory + news editor (branch feat/haruka-agent; docs/tutor-agent-design.md,
      docs/learner-memory-design.md, mockup docs/mockups/tutor.html, design-system §6.17)
  - [x] database/36_learner_memory.sql — signals (finished_at, read time, topic, summary, pick reason, song
        plays, synced grammar ratings), tutor threads/messages, notes, digests, versioned profiles, briefs,
        learner_events view, nightly/weekly dream + 30-day transcript crons (**apply by hand**)
  - [x] learner-dream edge fn: nightly Haiku (digest, guarded profile version, tomorrow's brief), weekly Sonnet prune
  - [x] fetch-raw-news: Haiku editor for the buffer (memory-aware shortlist → full text → pick, variety first,
        keyed Jina → web_fetch), cached in news_editor_runs; Groq clustering removed (client feed: no-LLM grouping)
  - [x] tutor-chat edge fn: Sonnet (TUTOR_MODEL), streaming, tools (lookup, text, deck offer, usage, notes,
        preferences, history search, grammar-rating suggestion, podcast request), cached prompt, recap
  - [x] UI: side panel, hand-side edge swipe + nav drag-up fallback, Home card, ハルカに聞く in word/grammar/
        sentence panels, screen context (Reader, both decks front-only, podcast, song), audio pause, recap
  - [x] Settings › ハルカ: edge, corrections, aside language, "What ハルカ knows" with delete + forget everything
  - [x] Chat 間 (Oct 17): suggestion row removed; 2.2rem between speakers, paragraphs of one turn close;
        keyboard up → the draft is the outgoing bubble at the end of the thread (iOS's form bar can't be hidden;
        mockup docs/mockups/tutor-keyboard.html, B + C)
  - [ ] Deploy learner-dream, tutor-chat, fetch-raw-news, ensure-buffer, process-article; test edge swipe in the
        installed PWA; read real conversations before merge
  - [ ] Later: level check on replies, request_content long reads, voice (tutor doc §9)
  - [x] Weekly recap (Oct 20; mockup docs/mockups/weekly-recap.html, A): the Sunday dream writes 2-3 recurring
        patterns from her recasts + flashcard misses (learner-dream/recap.ts, database/41 weekly_recaps; examples
        checked against what the learner wrote). Sunday's opener is the teaser; the chat shows one block that
        opens the report in a sheet; ハルカ has it in memory for the week
  - [ ] Weekly recap: apply migration 41, deploy learner-dream + tutor-chat, read the first one (Sun Oct 25)
- [x] Edge-function auth hardening (2026-10-17): `_shared/auth.ts` resolves the caller (service role / cron
      via x-cron-secret / signed-in user); a user acts only for themselves, body.userId only from service or
      cron. Closed: process-article, dictionary-lookup, fetch-raw-news open to anyone with the anon key (and
      process-article writing as any body userId); ensure-buffer / learner-dream trusting body.userId with the
      anon key; audio-cleanup and retired daily-feed callable by anyone. Groq disambiguation moved server-side
      (VITE_GROQ_API_KEY no longer used by the client)
  - [x] Rollout (Oct 17): CRON_SECRET + Vault `cron_secret` set; database/38_cron_secret.sql applied; the 7
        functions deployed; anon-key-only and no-token calls get 401 on all 7, service role passes
  - [ ] Check Oct 18 cron logs: 09:00 ensure-buffer refill and 10:00 audio-cleanup return 2xx
  - [x] Groq dropped (Oct 17, #196): translation, readings, disambiguation, definition fallback and process-article's
        concept extraction moved to Haiku with thinking off (`quickHaiku` in _shared/claude.ts); deployed and
        checked live
  - [x] Groq key revoked (it was in production bundles from Apr 2 to Oct 17); GROQ_API_KEY secret unset;
        VITE_GROQ_API_KEY removed from Vercel and the local .env
  - [x] Security posture written into CLAUDE.md › Security (secrets, caller auth, RLS, cost caps, prompt injection)
  - [x] Prompt injection (2026-10-17): `_shared/untrusted.ts` fence + data rule in the rewrite, continuity, concepts,
        editor, podcast, song, dream, tutor (screen notes, get_text / search_history results, recap) and dictionary
        prompts; renderMemory fenced; tutor rules (tools only from the learner's own words, no links or personal data);
        request_content → tap-to-confirm content_offer; podcast daily cap (PODCASTS_PER_DAY, default 10); rewrite
        output scrub (URLs / emails); scripts/eval-prompt-injection.mjs (5 cases, rewrite)
  - [ ] Deploy process-article, dictionary-lookup, fetch-raw-news, learner-dream, tutor-chat, generate-podcast,
        generate-song; run `node scripts/eval-prompt-injection.mjs` with GEMINI_API_KEY
  - [x] Extend the injection eval to podcast scripts
  - [ ] Extend the injection eval to the tutor (planted instructions in get_text)
  - [x] ハルカ web research (quarantined): `research` tool → Haiku + web_search (allowed news / encyclopedia /
        travel domains, ≤3 searches) with no other tools, reporting ≤5 short facts → `_shared/researchFilter.ts`
        deterministic checks (shape, links / contacts, text aimed at the agent or reader, source must be a page the
        search returned) → fenced `<research>`; direct-write tools blocked once a research result is back in the
        turn; cap TUTOR_RESEARCH_PER_DAY (default 50, rolling 24h); `node scripts/eval-research-filter.mjs` (offline)
  - [x] Research used more widely: ハルカ looks things up on her own (article follow-ups, the learner's plans,
        specific things they mention, her own uncertain facts, name readings). Lookups run in the background
        (EdgeRuntime.waitUntil): she says 「調べておくね」 and keeps talking; the checked facts land as a <research>
        note appended to the thread; the panel polls (research_status) and, if the chat is quiet and the learner
        isn't typing, asks for a `followup` turn where she shares them (no direct writes, no new lookups in it).
        Article screen notes carry the story's date; topic podcasts research the topic first; the nightly dream
        sees the unopened articles waiting in the feed, ties at least one opener to one, picks 0-2 lookups and
        writes openers from them (brief.research, shown to ハルカ as <research> in memory)
  - [x] Rollout: tutor-chat, learner-dream, generate-podcast deployed Oct 17. First live lookup failed: 8 of the
        allowed domains (NHK, Mainichi, Asahi, Kyodo, BBC, Reuters, AP) block Anthropic's crawler and the API
        rejects the whole request. Switched to the open web minus a blocklist (social, forums, Q&A, content farms);
        a domain the API names as unreadable is dropped and the call retried once
  - [ ] Try a live general question (e.g. this weekend's F1 race), then a planted page, and check the
        `[research] withheld:` logs
  - [ ] Follow-ups: audit RLS + storage policies; api/news.ts is an unused, unauthenticated NewsAPI proxy (remove);
        local dev against functions needs DEV_ALLOW_ANON=true in the functions env file
- [x] Provider fallback (2026-10-24): Gemini's prepaid credits ran out and every article and podcast script
      failed (402 RESOURCE_EXHAUSTED). `_shared/llm.ts`: Gemini jobs (rewrite, continuity, podcast script) fall
      back to Claude Sonnet; Claude helpers (callTool, complete, quickHaiku, grammar insight) fall back to Gemini
      Flash. Failed article rows now keep `metadata.error` (ensure-buffer, long-read parts)
  - [ ] Not covered yet: ハルカ's chat turns, web research, song cover art
- [/] Offline mode (docs/offline-mode-plan.md, 2026-10-25)
  - [x] Phase 2, the dictionary on the device (`feat/offline-dictionary`):
    - `scripts/build-jmdict-offline.mjs` builds `public/jmdict/` (11 shards, 7.5 MB gzipped, LFS).
    - `services/localDict.ts` imports it into IndexedDB after the start-up syncs.
    - `jmdict.ts` falls back to it when the device is offline or Supabase fails.
    - Offline disambiguation uses pickBestEntry, narrowed to the word's own reading for kana taps.
    - `scripts/test-local-dict.mjs` checks it.
    - Rerun the build after a JMDict import or a JLPT retag.
  - [x] Phase 1 (#232): opens offline. It uses the saved session when an expired token can't refresh (`storedSession()`), and remembers approval (`services/approval.ts`).
  - [x] Phase 3 (`feat/offline-sync`): `services/outbox.ts` queues writes that can't reach the server (IndexedDB), and replays them in order on reconnect, before the progress sync pulls. `sessionUserId()` keeps writers working offline.
  - [ ] Pre-existing, seen while testing: the App start-up sync chain reruns on every session object change (TOKEN_REFRESHED and the like)
  - [x] Phase 4 (`feat/offline-pack`): Settings → オフライン → Keep for offline. `services/offlinePack.ts` packs news, next long-read parts, unfinished episodes and songs (audio pinned); loaders read it offline via `offlineFirst` (`services/packStore.ts`).
  - [x] Phase 5 (`feat/offline-states`): offline states in existing UI (`hooks/useOnline.ts`, `NEEDS_CONNECTION`), no new UI.
  - [x] Phase 6 (`feat/offline-states`): pack pre-translates sentences via `dictionary-lookup` `translate_batch` (own articles only, 10 articles/day, saved on the row).
  - [ ] Real iPhone airplane-mode check (cold launch >1 h after last online use)
- [/] Robustness, phase 3: articles as background jobs (#254, `fix/articles-as-jobs`)
  - [x] A tap claims the row `pending`, answers 202, writes in a service-role self-call. The app polls the row's status. Any failure → `failed` with `metadata.error` and `failed_stage`.
  - [x] 140s budget per run (provider calls abort, no retry or Sonnet fallback without room to finish). `metadata.timings` per stage, to tune it.
  - [x] 30 taps/day cap (`article_limit`), the Reader's id-less rewrite included. Read is marked only once an article opens.
  - [x] Lexicon stored per user (`reader_lexicon`), rebuilt by daily-prep. ensure-buffer slots run side by side.
  - [ ] Apply `database/47` (reader_lexicon, 10-minute reclaim of rows pending 15+ min), deploy process-article, ensure-buffer, daily-prep, generate-song, then merge
  - [ ] After a week: read `metadata.timings` and `failed_stage` to tune the budget
- [/] Claude 5.6 and podcast scripts on Opus (`feat/claude-5-6-podcast-opus`, 2026-12-25)
  - [x] Sonnet 5.5 → 5.6 and Opus 5.5 → 5.6 (`_shared/models.ts`). Background tool calls stay at high effort (5.6 defaults to medium); ハルカ's chat takes the default.
  - [x] ハルカ's chat drops only the thinking that no longer matches when a photo, preference or memory changes mid-thread (`prefix_mismatch_behavior: 'drop_block'`). Without it 5.6 refuses every later turn.
  - [x] Podcast scripts: Gemini Flash → Claude Opus, Gemini behind it; turn count sized to short turns (docs/podcast-design.md §10)
  - [ ] Deploy tutor-chat, learner-dream, write-longread, generate-song, generate-podcast, process-article, fetch-raw-news, dictionary-lookup
- [x] Sync: repeated dictionary lookups (2026-12-30)
  - Article taps failed for a few minutes while the database was too slow to answer. Every sync's repair pass looked up all queued words (ungraded on purpose, ~1,200) and never finished with them; about 78,000 dictionary batches since March.
  - [x] Repair pass: only words missing a level, reading or link, or active and ungraded; one that can't be repaired is asked about again after a day or a restart
  - [x] Daily JLPT label refresh: level fields only, after a good sync instead of inside it; a failed lookup no longer saves a guessed level
  - [x] `app_failures`: `article_open` (which stage failed), `labels_failed`, `update_ready` (one per page load); sync rows carry word-step `phases` and `interrupted`
  - [ ] Compare sync times after a few days: `select at, device, detail->>'ms', detail->'wordPull'->'phases' from app_failures where kind = 'sync' order by at desc`
  - [ ] Apply `database/49_review_comebacks.sql` (optional; until then its writes are logged as `outbox_drop`)
- [x] Long reads: research cut off at the output limit (Dec 31 2026)
  - 8 of 19 scheduled long reads (Oct 28 - Dec 26) failed with "not enough material (0 notes, 0 chars)". The research call hit `max_tokens` (12,000) while writing its report, and the half-written report read as an empty dossier.
  - [x] Limit raised to 20,000; a cut-off report is dropped and asked for again, shorter. Six failed topics rerun: 25-32 notes each.
  - [ ] Watch Friday's run (`longread_jobs`)
- [x] Long reads written in pieces (docs/reading-ease.md › Long reads in pieces)
  - [x] Parts split into ~3 pieces, each its own run on medium thinking, later ones shown the Japanese so far; progress kept on the pending row, so a retry resumes
  - [x] The Reader prepares the next part when a part opens (a part takes about 3-4 minutes)
  - [x] ハルカ's announcement waits for part 1 across runs: a 300s wait was killed at 150s, so the Dec 2 and 16 pieces were never announced
  - [ ] Deploy process-article + write-longread; regenerate re-entry part 2
  - [ ] After a week: `audit-reading-ease.mjs` on the new long reads, and check `usage.pieces` for rushed pieces
- [x] Late results taking over the screen (Dec 31 2026)
  - Part 1's word linking finished after part 2 was opened and replaced it: part 2 sat on "Initializing feed..." for good.
  - [x] Reader, long reads, chat links, popups and written articles open or change something only if the learner is still there; an article that took a while turns READY instead of opening once they've touched the screen
  - [x] READY shows on a headline written after the feed loaded (also checked on coming back to the app); new cards don't push down the ones on screen
  - [x] An app update no longer reloads in the middle of an article, a player or a card session
  - [x] `npm run test:screens`: 7 cases, 6 of which fail on the code before this
  - [ ] Run the tests on every change (GitHub Actions); run-throughs of review, listening, import and sync; random tapping on a slow server
  - [ ] Podcasts stuck in `scripting`/`voicing` are never marked failed (5 since Nov 16)
  - [ ] Backups: `.github/workflows` and `scripts/backup.sh` exist only on the Mac, so the daily backup has never run on GitHub
