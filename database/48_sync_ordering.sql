-- Sync robustness, phase 2 + 4 (Dec 2026): the server keeps the newest write.
--
-- Until now each device decided on its own what was newest and the server took
-- whatever arrived last. A write that waited in a phone's outbox for hours, or a
-- device that hadn't pulled yet, overwrote newer work from the other device
-- (kanji graded on the iPad still due on the phone, Dec 2–5). Now:
--
--   user_word_progress
--     • Grade, schedule, intake and the chosen marker change only with a newer
--       `schedule_updated_at` (the client sends the time of the grade or review),
--       or a newer last_reviewed_at (what the app before this change sends).
--       A write without one (reading a word, the reconcile push, a promotion)
--       can still fill a row that was never graded, give a never-scheduled row
--       its first schedule, promote a queued word, set a chosen marker that
--       wasn't set, or give a row its first intake status.
--     • Exposure merges: times_seen and last_seen_at only go up; streak follows
--       the newer last_seen_at.
--   user_kanji_progress, grammar_cards
--     • A write older than the row (by the client's updated_at) is skipped.
--
-- Server jobs (service role: daily-prep, ハルカ) are not filtered.
--
-- `synced_at` (server time, every insert/update) lets a device pull only rows
-- changed since its last sync instead of all of them.
--
-- Phase 4: `app_failures`, a small log the app writes when it gives up on
-- something (a dropped write, a failed pull), so failures show up in data.
--
-- Apply by hand in the SQL editor. Idempotent.

-- ── user_word_progress ──────────────────────────────────────────────────────
alter table public.user_word_progress
  add column if not exists schedule_updated_at timestamptz,
  add column if not exists synced_at timestamptz;

-- Existing rows: their last review is their schedule's time.
update public.user_word_progress
  set schedule_updated_at = last_reviewed_at
  where schedule_updated_at is null and last_reviewed_at is not null;
update public.user_word_progress set synced_at = now() where synced_at is null;
alter table public.user_word_progress alter column synced_at set default now();
alter table public.user_word_progress alter column synced_at set not null;

create index if not exists idx_uwp_user_synced on public.user_word_progress(user_id, synced_at);

create or replace function public.uwp_keep_newest()
returns trigger language plpgsql as $$
declare
  newer boolean;
  new_clock timestamptz;
  old_clock timestamptz;
begin
  new.synced_at := now();
  if tg_op = 'INSERT' or current_user in ('service_role', 'postgres', 'supabase_admin') then
    return new;
  end if;

  -- Exposure only grows.
  new.times_seen := greatest(coalesce(old.times_seen, 0), coalesce(new.times_seen, 0));
  if new.last_seen_at is null or (old.last_seen_at is not null and new.last_seen_at < old.last_seen_at) then
    new.last_seen_at := old.last_seen_at;
    new.streak := old.streak;
  end if;

  -- The clock is schedule_updated_at, or a later last_reviewed_at: the app
  -- before this change sends no clock, but its reviews carry their time there.
  -- A column the write didn't send arrives as the old value, so it never counts.
  new_clock := greatest(new.schedule_updated_at, new.last_reviewed_at);
  old_clock := greatest(old.schedule_updated_at, old.last_reviewed_at);
  newer := new_clock is not null and (old_clock is null or new_clock > old_clock);
  if newer then
    new.schedule_updated_at := new_clock;
  end if;
  -- A never-graded row takes a grade from anyone, and a never-scheduled one its
  -- first schedule (a promotion, which carries no clock: a device that hadn't
  -- pulled could otherwise promote over a word the other one already reviewed).
  if not newer and old.stability is null
     and ((old.schedule_updated_at is null and old.difficulty is null) or new.stability is not null) then
    newer := true;
  end if;

  if not newer then
    new.mastery_level := old.mastery_level;
    new.difficulty := old.difficulty;
    new.stability := old.stability;
    new.fsrs_difficulty := old.fsrs_difficulty;
    new.due_at := old.due_at;
    new.last_reviewed_at := old.last_reviewed_at;
    new.interval_days := old.interval_days;
    new.reps := old.reps;
    new.lapses := old.lapses;
    new.srs_status := old.srs_status;
    new.schedule_updated_at := old.schedule_updated_at;
    -- Promotion (queued → active) and a first status still go through.
    if not (old.intake_status is null
            or (old.intake_status is distinct from 'active' and new.intake_status = 'active')) then
      new.intake_status := old.intake_status;
      new.promoted_at := old.promoted_at;
    end if;
    -- A chosen marker can be set, not cleared or moved, without a newer clock.
    if not (old.chosen_at is null and new.chosen_at is not null) then
      new.chosen_at := old.chosen_at;
      new.chosen_by := old.chosen_by;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists uwp_keep_newest on public.user_word_progress;
create trigger uwp_keep_newest
  before insert or update on public.user_word_progress
  for each row execute function public.uwp_keep_newest();

-- ── user_kanji_progress ─────────────────────────────────────────────────────
alter table public.user_kanji_progress add column if not exists synced_at timestamptz;
update public.user_kanji_progress set synced_at = now() where synced_at is null;
alter table public.user_kanji_progress alter column synced_at set default now();
alter table public.user_kanji_progress alter column synced_at set not null;
create index if not exists idx_ukp_user_synced on public.user_kanji_progress(user_id, synced_at);

-- Shared by kanji and grammar: skip a client write older than the row.
create or replace function public.keep_newest_by_updated_at()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE'
     and current_user not in ('service_role', 'postgres', 'supabase_admin')
     and new.updated_at is not null and old.updated_at is not null
     and new.updated_at < old.updated_at then
    return null; -- an older write: keep the row as it is
  end if;
  if tg_table_name = 'user_kanji_progress' then
    new.synced_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists ukp_keep_newest on public.user_kanji_progress;
create trigger ukp_keep_newest
  before insert or update on public.user_kanji_progress
  for each row execute function public.keep_newest_by_updated_at();

-- ── grammar_cards ───────────────────────────────────────────────────────────
drop trigger if exists grammar_cards_keep_newest on public.grammar_cards;
create trigger grammar_cards_keep_newest
  before update on public.grammar_cards
  for each row execute function public.keep_newest_by_updated_at();

-- ── app_failures (phase 4) ──────────────────────────────────────────────────
create table if not exists public.app_failures (
  id         uuid default gen_random_uuid() primary key,
  user_id    uuid references auth.users not null default auth.uid(),
  at         timestamptz not null default now(),
  kind       text not null check (char_length(kind) <= 40),   -- 'outbox_drop', 'sync_failed', …
  detail     jsonb not null default '{}'::jsonb check (pg_column_size(detail) <= 4000),
  device     text check (char_length(device) <= 120)
);

alter table public.app_failures enable row level security;

drop policy if exists "Users insert own failures" on public.app_failures;
create policy "Users insert own failures"
  on public.app_failures for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users read own failures" on public.app_failures;
create policy "Users read own failures"
  on public.app_failures for select
  using (auth.uid() = user_id);

create index if not exists idx_app_failures_user_at on public.app_failures(user_id, at desc);

-- At most 200 a day per user, so a looping client can't fill the table.
create or replace function public.app_failures_cap()
returns trigger language plpgsql as $$
begin
  if (select count(*) from public.app_failures
      where user_id = new.user_id and at > now() - interval '1 day') >= 200 then
    return null;
  end if;
  return new;
end;
$$;

drop trigger if exists app_failures_cap on public.app_failures;
create trigger app_failures_cap
  before insert on public.app_failures
  for each row execute function public.app_failures_cap();

-- Old entries go after 90 days (with the other nightly cleanups).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('app-failures-retention')
      where exists (select 1 from cron.job where jobname = 'app-failures-retention');
    perform cron.schedule('app-failures-retention', '45 10 * * *',
      $q$delete from public.app_failures where at < now() - interval '90 days'$q$);
  end if;
end $$;
