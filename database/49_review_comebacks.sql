-- ============================================================
-- 49_review_comebacks.sql
-- Welcome-back periods for the review decks (docs/welcome-back-reviews.md).
--
-- After a break, or when a deck's backlog passes about two usual days, the app
-- shows a day's limit of reviews (most likely remembered first) and pauses new
-- cards until the backlog fits a normal day again (src/services/comeback.ts).
-- One row per period and deck: when it started, how big the backlog was, and
-- when it ended. That shows whether people come back and clear it, or drop off.
--
-- APPLY MANUALLY in the Supabase SQL editor. Optional: without it the app works
-- the same, and only these log writes fail (logged in the console, not retried).
-- Idempotent.
-- ============================================================

create table if not exists public.review_comebacks (
  id            uuid primary key,
  user_id       uuid not null references auth.users on delete cascade,
  deck          text not null check (deck in ('words', 'kanji')),
  started_at    timestamptz not null default now(),
  backlog       int not null,
  daily_limit   int not null,
  away_days     int,
  ended_at      timestamptz,
  backlog_left  int
);

alter table public.review_comebacks enable row level security;

do $$ begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'review_comebacks' and policyname = 'Users manage own review comebacks') then
    create policy "Users manage own review comebacks" on public.review_comebacks
      for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;

create index if not exists idx_review_comebacks_user on public.review_comebacks(user_id, started_at desc);

-- How did periods go? (run by hand)
--   select deck, count(*) as periods,
--          count(ended_at) as cleared,
--          percentile_cont(0.5) within group (order by extract(epoch from ended_at - started_at) / 86400) as median_days
--     from public.review_comebacks group by deck;
