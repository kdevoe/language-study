# Welcome-back reviews

After time away, the review decks used to show every overdue card at once, most overdue first, while new cards kept arriving. A learner coming back met a pile of cards they mostly no longer knew. This eases them back in, and keeps a deck from getting buried in normal use.

## Rules (`src/services/comeback.ts`, tested by `scripts/test-comeback.mjs`)

- **A daily review limit per deck (words, kanji).**
  - By default it's about 1.5× the learner's usual day: the median of their last 14 days with reviews.
  - It's bounded at 20–200 for words and 15–150 for kanji.
  - With fewer than 3 days of history it's 30 words and 20 kanji.
  - Settings can replace it with a number, or put it back on Auto.
- **Reviews beyond the limit wait** for later days. The limit counts reviews done today on any device: the server's count when last fetched, plus grades made on this device since.
- **Welcome-back mode** starts when more than a day's limit is due and either:
  - the learner was away 3+ days, or
  - the backlog is over two usual days.

  While it's on:
  - Reviews come in order of the chance they're still remembered (FSRS retrievability, `recallChance` in `srs.ts`), highest first. After a break the most overdue are the likeliest forgotten. Near-sure cards are quick, and they're the ones a review still saves.
  - New words and kanji pause. No promotion and no daily kanji are added, and any already promoted are held out of the session.
  - It ends by itself once the backlog fits a day again.
- **On any day, new cards wait** when the reviews due fill what's left of the day's limit.
- **A stopping point every 20 cards**: a quiet line under the progress bar. Nothing blocks.

## Where

| Piece | File |
| --- | --- |
| Pace and today's tally | `src/services/reviewLoad.ts`, from `progress_activity` (database/37, 45); fetched in `syncAll` (`sync.ts`) with the pulls |
| Decks | `buildDeck` (`dueDeck.ts`) and `buildKanjiDeck` (`kanjiStore.ts`) apply the limit, order and hold. `selectDeck` / `selectKanjiDeck` take `reviewCap`, `recall`, `holdNew` |
| New cards | `promoteIntakeQueue` (store.ts) and `introduceDaily` (kanjiStore.ts) skip when `holdNew` |
| UI | Home's review card line, 復習's deck rows (TODAY, `· n waiting`), Settings › Daily reviews, `StopPoint` in Flashcards.tsx |
| ハルカ | tutor-chat's `<today>` note says "Back after N days away"; her persona welcomes them back without guilt |
| Logging | `review_comebacks` (database/49, optional): a row per period and deck with the backlog at the start, and its end. The end of 49 has a query for how periods went |

## Open questions

- Are the 1.5× factor and the floors right? Check ~Jan 15 against `review_comebacks`: how many periods clear, and how fast.
- Should the limit setting sync across devices? It's per device today; Auto, the default, agrees everywhere because it comes from the server.
