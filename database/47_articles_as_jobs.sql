-- 47: articles as background jobs.
--
-- • reader_lexicon: the reader's known lexicon (readerVocab.buildLexicon), stored
--   per user. daily-prep rebuilds it overnight; process-article and generate-song
--   read it instead of rebuilding it on every tapped article (seconds of SQL on
--   the Nano instance each time). Written by the service role only.
-- • reclaim_stuck_articles(): a processed_news row still `pending` long after any
--   run could still be going (a function killed at its wall clock never writes
--   its row) becomes `failed` with a reason, so the app shows the failure and
--   the retry instead of a spinner. Covers long-form parts too: one had been
--   pending since Nov 11. Every 10 minutes, by pg_cron.
--
-- Safe to re-run. Deploy process-article, ensure-buffer, daily-prep and
-- generate-song with it (they work without it too: a missing table only means
-- a live lexicon build, as before).

-- ── reader_lexicon ───────────────────────────────────────────────────────────
create table if not exists public.reader_lexicon (
  user_id   uuid primary key references auth.users on delete cascade,
  entries   jsonb not null,               -- [[entry_id, surface], ...], known-first
  built_at  timestamptz not null default now()
);
alter table public.reader_lexicon enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'reader_lexicon' and policyname = 'Users can read own lexicon') then
    create policy "Users can read own lexicon" on public.reader_lexicon for select using (auth.uid() = user_id);
  end if;
end $$;

-- ── Stuck pending rows ───────────────────────────────────────────────────────
-- A run's budget is 140s (process-article JOB_BUDGET_MS) inside a 150s wall
-- clock, so 15 minutes is far past any live run. The buffer's own reclaim
-- (ensure_buffer_claim, 5 min, news only) still runs when the buffer refills;
-- this one also reaches parts and taps, and says why. A tapped row (metadata
-- origin 'tap') that an older app marked read at the tap, or a swipe dismissed,
-- while it was still being written counts too while it has no content; a swiped
-- card's tombstone (no origin) is left alone.
drop index if exists public.processed_news_pending_idx;
create index if not exists processed_news_unfinished_idx
  on public.processed_news (created_at)
  where status = 'pending' or (content is null and status in ('read', 'dismissed'));

create or replace function public.reclaim_stuck_articles(p_minutes int default 15)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  n int;
begin
  update processed_news
     set status = 'failed',
         metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
           'error', format('still pending after %s min: the run never finished', p_minutes),
           'failed_stage', 'reclaimed',
           'failedAt', now())
   where (status = 'pending' or (content is null and status in ('read', 'dismissed')))
     and (status = 'pending' or metadata->>'origin' = 'tap')
     and created_at < now() - make_interval(mins => p_minutes);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.reclaim_stuck_articles(int) from public, anon, authenticated;

create extension if not exists pg_cron;
do $$
declare j bigint;
begin
  for j in select jobid from cron.job where jobname = 'reclaim-stuck-articles' loop
    perform cron.unschedule(j);
  end loop;
end $$;
select cron.schedule('reclaim-stuck-articles', '*/10 * * * *', $cron$ select public.reclaim_stuck_articles(); $cron$);

-- ── Verify (after applying) ──────────────────────────────────────────────────
--   select jobname, schedule, active from cron.job where jobname = 'reclaim-stuck-articles';
--   select public.reclaim_stuck_articles();   -- the Nov 11 part becomes failed
--   select user_id, jsonb_array_length(entries), built_at from public.reader_lexicon;  -- after the next daily-prep, or a tap
