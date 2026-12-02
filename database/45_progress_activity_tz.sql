-- 45: progress_activity() checked its time zone against pg_timezone_names,
-- which reads the whole zone database from disk on every call: about 1s of
-- each 進捗 load, and statement timeouts once the Nano instance was busy
-- (Dec 2: 1,432 calls averaging 2.4s, the largest load on the database).
-- Same function, with the zone checked through AT TIME ZONE instead.

create or replace function public.progress_activity(p_from date, p_tz text default 'UTC')
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  uid   uuid := auth.uid();
  tz    text := coalesce(nullif(p_tz, ''), 'UTC');
  today date;
  since timestamptz;
  days  jsonb;
  streak int := 0;
  d     date;
  active date[];
begin
  if uid is null then return null; end if;
  -- An unknown zone name falls back to UTC. AT TIME ZONE checks it against the
  -- in-memory zone cache; pg_timezone_names reads every zone file on disk
  -- (~1s each call, and past the 8s statement timeout on a busy Nano).
  begin
    perform now() at time zone tz;
  exception when others then
    tz := 'UTC';
  end;
  today := (now() at time zone tz)::date;
  since := p_from::timestamp at time zone tz;   -- local midnight starting p_from

  with ev as (
    select (listened_at at time zone tz)::date as day, 'podcasts' as k from public.podcast_episodes
     where user_id = uid and listened_at is not null and listened_at >= since
    union all
    select (played_at at time zone tz)::date, 'songs' from public.song_plays
     where user_id = uid and played_at >= since
    union all
    select (reviewed_at at time zone tz)::date, 'cards' from public.srs_review_log
     where user_id = uid and source = 'flashcard' and reviewed_at >= since
    union all
    select (reviewed_at at time zone tz)::date, 'kanji' from public.kanji_review_log
     where user_id = uid and source = 'flashcard' and reviewed_at >= since
    union all
    select (created_at at time zone tz)::date, 'lookups' from public.study_history
     where user_id = uid and action = 'lookup' and created_at >= since
    union all
    select (read_at at time zone tz)::date, 'opened' from public.processed_news
     where user_id = uid and read_at is not null and read_at >= since
    union all
    select (finished_at at time zone tz)::date, 'finished' from public.processed_news
     where user_id = uid and finished_at is not null and finished_at >= since
  ),
  counts as (
    select day,
           count(*) filter (where k = 'podcasts') as podcasts,
           count(*) filter (where k = 'songs')    as songs,
           count(*) filter (where k = 'cards')    as cards,
           count(*) filter (where k = 'kanji')    as kanji,
           count(*) filter (where k = 'lookups')  as lookups,
           count(*) filter (where k = 'opened')   as opened,
           count(*) filter (where k = 'finished') as finished
      from ev group by day
  ),
  merged as (
    select coalesce(a.day, c.day) as day,
           coalesce(a.app_seconds, 0) as app, coalesce(a.read_seconds, 0) as read,
           coalesce(a.listen_seconds, 0) as listen, coalesce(a.review_seconds, 0) as review,
           coalesce(a.chat_seconds, 0) as chat, coalesce(a.chat_turns, 0) as turns,
           coalesce(c.podcasts, 0) as podcasts, coalesce(c.songs, 0) as songs,
           coalesce(c.cards, 0) as cards, coalesce(c.kanji, 0) as kanji,
           coalesce(c.lookups, 0) as lookups, coalesce(c.opened, 0) as opened,
           coalesce(c.finished, 0) as finished
      from (select * from public.daily_activity where user_id = uid and day >= p_from) a
      full join counts c on c.day = a.day
  )
  select coalesce(jsonb_agg(to_jsonb(m) order by m.day), '[]'::jsonb) into days from merged m;

  -- Streak: consecutive days with any study, ending today, or yesterday so a
  -- streak isn't shown as broken before today's first session. Active days
  -- over the last year are collected in one pass, then walked back.
  select coalesce(array_agg(distinct x), '{}') into active from (
    select day as x from public.daily_activity where user_id = uid and day > today - 400 and (app_seconds >= 60 or chat_turns > 0)
    union all
    select (reviewed_at at time zone tz)::date from public.srs_review_log where user_id = uid and reviewed_at > now() - interval '400 days'
    union all
    select (reviewed_at at time zone tz)::date from public.kanji_review_log where user_id = uid and reviewed_at > now() - interval '400 days'
    union all
    select (created_at at time zone tz)::date from public.study_history where user_id = uid and action = 'lookup' and created_at > now() - interval '400 days'
    union all
    select (read_at at time zone tz)::date from public.processed_news where user_id = uid and read_at > now() - interval '400 days'
  ) s;
  d := case when today = any(active) then today else today - 1 end;
  while d = any(active) loop
    streak := streak + 1;
    d := d - 1;
  end loop;

  return jsonb_build_object('today', today, 'days', days, 'streak', streak);
end;
$$;
