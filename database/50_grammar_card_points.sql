-- 50: tie grammar cards to the grammar catalogue (docs/grammar-routing.md).
--
-- A grammar card (database/43) is a rule ハルカ found in the learner's
-- mistakes. When the rule belongs to one of the catalogue's points
-- (supabase/functions/_shared/grammarCatalogue.ts, e.g. 'noni' for 〜のに), the
-- card carries that point's id, so:
--  - articles can work in the points whose cards the learner is failing;
--  - a point they rate HARD or keep looking up becomes a card only if no card
--    covers it yet.
-- Many rules aren't catalogue points (particle choice, relative clauses); those
-- stay null.
--
-- Written by the service role (learner-dream). grammar_cards already has RLS:
-- the learner reads, grades and deletes their own rows.

alter table public.grammar_cards add column if not exists point_id text;
create index if not exists idx_grammar_cards_point on public.grammar_cards(user_id, point_id) where point_id is not null;

-- Cards written before this column: matched by their rule (Dec 16 2026). Run
-- once after the column exists; rules that aren't catalogue points stay null.
update public.grammar_cards set point_id = 'noni'
  where point_id is null and rule ilike '%のに%';
update public.grammar_cards set point_id = 'to_omou'
  where point_id is null and rule ilike '%と思う%';
update public.grammar_cards set point_id = 'node'
  where point_id is null and rule ilike '%ので%';
