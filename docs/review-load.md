# Daily review load

How many flashcards each deck (words, kanji) shows a day, in what order, and when new cards come.

## History

- **Before Dec 2026:** every due card showed at once, most overdue first, while new cards kept arriving. After a break that was a pile of cards the learner mostly no longer knew.
- **Early Dec:** a count limit from the learner's median day (20 words) plus a backlog trigger. It hid 31 of 51 due words from someone studying daily, and the deck read 0 while they waited.
- **Dec 16 (#259):** the limit was dropped except after a break. That released 56 cards in one evening, many of them hard.
- **Dec 16, this design:** the learner clears whatever is shown, so how many they do says nothing about what they can take. What wears them down is **hard cards**: new ones, and ones they've forgotten. So a day is measured in effort, not cards, and its size comes from strain, not volume.

## Rules (`supabase/functions/_shared/dailyLoad.ts`, tested by `scripts/test-daily-load.mjs`)

Shared by the app (`src/services/dailyLoad.ts` re-exports it) and the overnight `daily-prep`.

- **Effort.**
  - A review costs 1 + 2 × (1 − recall chance): 1 for a sure card, 3 for a forgotten one. Below a 70% recall chance it counts as hard (Dec 16: a 50% cutoff let 18 coin-flip cards open a session in a row).
  - A new card costs 3.
  - Recall chance is the FSRS-4.5 curve (`srs.recallChance`). On 600 of the learner's grades it was better calibrated than ts-fsrs's own (Brier 0.172 vs 0.177). ts-fsrs predicted 66% for cards recalled 50%.
- **The budget.** Each deck has a daily effort budget.
  - Defaults: 45 for words and 40 for kanji. Bounds: 20–160 and 15–140.
  - It's calibrated from the last 28 days of the learner's flashcard log (`calibrateBudget`).
    - Only days of 24+ cards that came near the budget count.
    - On such a day, if recall in the last third fell more than 10 points below the first third (each measured against its prediction, when known), the budget shrinks to 90% of what that day took.
    - If recall held, the budget grows toward what that day took, by up to 25%.
  - Kanji logs have no prior stability, so kanji strain is raw pass rate, and effort is counted from the grade (a miss 3, Hard 2, else 1).
- **Today's session** (`planSession`).
  - Within what's left of the budget, after effort already spent today on any device.
  - **Two likely-remembered cards to each hard one.** A card is hard if it's new or its recall chance is below 50%.
    - Easy reviews come surest first, so a session opens on known cards.
    - Hard reviews come most salvageable first, then new cards in the hard slots.
    - When only hard cards are due, at least 3 are still shown, so the pile moves.
  - **What doesn't fit waits.** Home says so in one line: "あと12枚は2日に分けて。"
- **New cards** (`newCardRate`) follow whether recent ones are sticking.
  - The signal is the pass rate on young cards' reviews (stability under 2 days) over the last two weeks, not counting a new card's first flip.
  - At 70% or above, new cards come at the learner's setting. At 45% or below, none. In between, tapered.
  - With nothing waiting, at least one. A deck with room keeps growing.
  - Kanji introductions follow the same idea more simply: none while reviews are waiting or in welcome-back.
  - On Dec 16 the learner's young cards passed 47%, so new words drop to about none until those settle.
- **Welcome-back** is on when the learner is back from 3+ days away (or came back from such a break in the last 14 days) and more than a day's budget is due. While it's on:
  - New cards pause.
  - It ends by itself once the backlog fits a day.
- **The learner's own number** (Settings › Daily reviews) caps reviews every day, on top of the budget. Auto shows the budget in easy cards.
- **A stopping point every 20 cards**: a quiet line under the progress bar. Nothing blocks.

## Measured (`scripts/replay-daily-load.mjs`)

The replay simulates 30 evenings, 20 seeds, starting from the learner's real deck (1,366 active words, Dec 16). Each evening the learner clears whatever is shown, and recall is drawn from FSRS.

| policy | cards/day | effort/day (max) | hard share (max) | waiting on day 7 / 14 / 30 | new/day |
| --- | --- | --- | --- | --- | --- |
| everything due + 3 new | 36 | 61 (92) | 19% (38%) | 0 / 0 / 0 | 3.0 |
| count limit 20 | 20 | 36 (42) | 31% (90%) | 74 / 53 / 31 | 0.0 |
| effort budget | 28 | 49 (50) | 20% (33%) | 69 / 66 / 11 | 1.4 |
| budget + word routing | 21 | 35 (50) | 25% (34%) | 1 / 0 / 2 | 0.9 |

The budget caps the worst day (92 → 50) and the worst mix (90% hard → a third). Word routing (`docs/word-routing.md`) keeps the backlog from building: maintained words get reviewed by reading.

Run it with exports of `user_word_progress` and `srs_review_log` (the header of the script says how). The CSVs are the learner's data, so keep them out of the repo.

## Where

| Piece | File |
| --- | --- |
| Rules | `supabase/functions/_shared/dailyLoad.ts` |
| Budgets, today's effort, sticking rate, days away | `src/services/reviewLoad.ts`, from `srs_review_log`, `kanji_review_log` and `progress_activity`. Fetched in `syncAll` (`sync.ts`) |
| Decks | `buildDeck` (`dueDeck.ts`) and `buildKanjiDeck` (`kanjiStore.ts`) call `planDeck` through `selectDeck` / `selectKanjiDeck`'s `pick` |
| New cards | `promoteIntakeQueue` (store.ts, `newWordsToday`), `introduceDaily` (kanjiStore.ts), and `daily-prep`'s `newWordRate` (same rules, server-side) |
| UI | Home's review card line, 復習's deck rows (TODAY, `· n waiting`), Settings › Daily reviews, `StopPoint` in Flashcards.tsx |
| ハルカ | tutor-chat's `<today>` note says "Back after N days away" |
| Logging | `review_comebacks` (database/49, optional): a row per welcome-back period and deck |

## Open questions

- Check the budget against real sessions in about two weeks. Does the calibrated budget move, and do late-session misses drop?
- The young-card thresholds (45% / 70%) are first guesses. If new words stay at none for more than a week, look at why young cards fail, not just at the threshold.
