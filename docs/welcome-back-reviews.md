# Welcome-back reviews

After time away, the review decks used to show every overdue card at once, most overdue first, while new cards kept arriving. A learner coming back met a pile of cards they mostly no longer knew. This eases them back in.

On a normal day there's no automatic limit (changed Dec 16). An everyday limit from the learner's pace (20 words, from a median of 13) plus a "backlog over two usual days" trigger hid 31 of 51 due words from someone studying daily, and the deck read 0 while they waited.

## Rules (`src/services/comeback.ts`, tested by `scripts/test-comeback.mjs`)

- **A daily review limit per deck (words, kanji), only when coming back from a break or set by the learner.**
  - Auto: about 1.5× the learner's usual day (the median of their last 14 days with reviews), applied only in welcome-back mode.
  - It's bounded at 20–200 for words and 15–150 for kanji.
  - With fewer than 3 days of history it's 30 words and 20 kanji.
  - Settings can replace it with a number, which then holds every day, or put it back on Auto.
- **Reviews beyond the limit wait** for later days. The limit counts reviews done today on any device: the server's count when last fetched, plus grades made on this device since. On returning to the app the count under a limit waits (up to 8s, shown as –) for that tally, so the other device's reviews don't make it flip.
- **Welcome-back mode** is on while more than a day's limit is due and either:
  - the learner was away 3+ days before today, or
  - they came back from such a break in the last 14 days (`lastReturn`, from the server's activity days, so both devices agree) and the backlog isn't cleared yet.

  While it's on:
  - Reviews come in order of the chance they're still remembered (FSRS retrievability, `recallChance` in `srs.ts`), highest first. After a break the most overdue are the likeliest forgotten. Near-sure cards are quick, and they're the ones a review still saves.
  - New words and kanji pause. No promotion and no daily kanji are added, and any already promoted are held out of the session.
  - It ends by itself once the backlog fits a day again.
- **Under a limit, new cards wait** when the reviews due fill what's left of it.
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
