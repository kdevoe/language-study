# Grammar routing

Grammar moves between the same channels as words (`docs/word-routing.md`): the 単語 deck's grammar cards, reading, and ハルカ. Until Dec 16 2026 the channels didn't talk to each other:
- A grammar card came only from a mistake ハルカ saw, and nothing tied it to the reader's grammar catalogue.
- Points the learner looked up again and again never became cards.
- Articles never practised a point the learner was failing.
- ハルカ saw the ratings inferred from lookups mixed in with the learner's own, as if the learner had set them all.

## Evidence (`supabase/functions/_shared/grammarRoute.ts`, tested by `scripts/test-grammar-route.mjs`)

Strongest first:
1. **A grammar card's schedule.** This counts only when the card is tied to a catalogue point (`grammar_cards.point_id`, database/50). A card missed at least once and still under 7 days' stability is being failed.
2. **The learner's own rating** (the slider in the reader's grammar panel). EASY means leave it alone, whatever else says.
3. **Lookups.** Opening a point records an inferred rating: medium once, hard after opens on 3 separate days. Curiosity and confusion look the same here, so it's shown as inferred, never as the learner's verdict.

## Where it goes

| Need | Reading | Cards | ハルカ |
| --- | --- | --- | --- |
| a card being failed | placed first | (has one) | sees the card in her memory |
| own HARD | placed | a card from the catalogue, if none covers it | "rated by them — HARD" |
| looked up on 3+ days | placed | a card from the catalogue, if none covers it | "looked up … (inferred)" |
| a card still new (≤ 3 reps) | placed | (has one) | |
| own EASY | never | never | "rated by them — EASY" |

- **Reading** (`process-article`, `pickGrammarPoints`): up to 2 points, at or below the article's JLPT level.
  - They go in as a GRAMMAR PRACTICE line: use each once or twice where the story calls for it, with no gloss (the learner can tap the point in the text), and never bend the facts.
  - `metadata.grammarPlacements` records what was offered and why.
  - Eval: EVAL-015 is EVAL-013 plus 〜のに and 〜ので. Both runs used both points; scores were fid 4/jlpt 5/nat 4, then 5/5/5. The baseline EVAL-013 stays at 5/5/4.
- **Cards** (`learner-dream`, weekly with the recap):
  - Recap rules are tagged with a catalogue point when one fits. Most particle and word-choice rules aren't catalogue points and stay untagged.
  - `writePointCards` then makes up to 2 cards for HARD or looked-up points that no card covers. The cards are built from the catalogue entry, and the wrong choice is a near miss (a bad connection, or the point's easily-confused partner).
  - The sentences pass the same checks and the same Haiku judge as recap cards.
- **ハルカ**: `renderGrammarRatings` (via `learner.grammarRatings`) splits "rated by them" (HARD/MEDIUM/EASY) from "looked up in the reader (inferred)". The dream is told lookups are a hint only.

## State on Dec 16 2026

- There are 9 grammar cards. 3 match a catalogue point (〜のに, 〜と思う, 〜ので) and are backfilled by migration 50. The other 6 (particles, relative clauses, 〜方) aren't catalogue points.
- Only one point had ever been opened (〜ことができる, once). For now, reading placements come mostly from cards; lookups will matter as they build up.

## Not done

- **Reader encounters don't grade grammar cards.** Reading past a sentence that uses a point is a weak signal for grammar (the meaning carries without it), and the engine runs on the client only. A tap on the point in the reader already records a lookup.
