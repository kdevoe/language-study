# Word routing

The app reviews words in two ways: flashcards, and reading a word past in an article (a trusted FSRS "Good", see `readerEventMayAdvance`). Until Dec 16 2026 the two ran side by side.
- 88% of the learner's word reviews came from reading, but articles carried at most 2 deck words.
- Only 64 of the 264 words flashcarded that month had been read.

Routing decides, per word, which channel serves it next.

## Stages (`supabase/functions/_shared/wordStage.ts`, tested by `scripts/test-word-stage.mjs`)

A word's stage comes from synced schedule fields: intake status, FSRS stability, reps, lapses, due date and last review. The client's deck and the server's placement list therefore agree with no stored route.

| Stage | Evidence | Reviewed in | Also placed in |
| --- | --- | --- | --- |
| meeting | queued | (not scheduled) | none |
| learning | new card, or stability < 2 days | deck | reading only as target words, inside the article's stretch budget (`docs/reading-ease.md`) |
| consolidating | stability 2–20 days | deck | ハルカ (`<today>` note lists them for her to use) |
| maintained | stability 20+ days | **reading**, from 3 days before due to a grace of 15% of stability (2–7 days) after it; then the deck | reading |
| leech | 3+ lapses and stability < 7 days | **context** for 7 days after its last review (out of the deck), then the deck | reading, glossed; ハルカ |

**Why these stages.** The learner's review log (Dec 16) shows recall on the next flashcard after reading a word past:
- mature words: 88% against 81% predicted;
- mid-stage words: 75% against 78% predicted, but 90% against 77% after a card.

So reading maintains well-known words, and cards build the rest.

## Where it applies

- **Deck** (`src/services/deck.ts`): `isDue` requires `inDeck`. `deckCounts.routedOut` counts due words being reviewed by reading or in context.
- **Articles and long reads** (`process-article`, lexicon path): review words are `pickPlacements`' maintained words (topic-matched first, up to about `targetReview`); targets, leeches and grammar share one stretch budget (`readingEase.ts`). Leeches go in as glossed **context words** (rule 4/5 of the controlled-vocabulary prompt). `metadata.placements` records what was offered (`{id, w, stage}`) and what the rewrite used. The cluster fallback keeps the old stuck floor.
- **Songs**: unglossed placements. Listening isn't a review signal, so for songs this is exposure only.
- **Podcasts**: target words only. A listen doesn't move a schedule, so placing words there for review would do nothing.
- **ハルカ**: `pickTutorWords`, consolidating words and leeches in context, in the fenced `<today>` note.

## Signals

- **Reader lookup:** FSRS Again.
- **Other lookups** (a tap in ハルカ's chat, a podcast transcript, song lyrics or a heading): recorded as lookups, which raise intake priority, but they don't grade. They're often curiosity (`useWordLookup({ grades })`).
- **Once-a-day gate:** reading and flashcards share it, and since Dec 16 it uses the learner's local day.

## Measuring it

`processed_news.metadata.placements` joined with `srs_review_log` shows:
- whether a placed word was read past (source `reader_skip` after the article's `read_at`);
- how its next card went, by stage.

Check before tuning `MATURE_DAYS`, the grace and `CONTEXT_DAYS`:

```sql
select p->>'stage' stage, count(*) offered,
       count(*) filter (where n.metadata->'placements'->'used' ? (p->>'id')) used
from processed_news n, jsonb_array_elements(n.metadata->'placements'->'offered') p
where n.created_at > now() - interval '14 days' group by 1;
```
