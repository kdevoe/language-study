# Reading ease

Reading is the app's main way to review a lot of Japanese, so it has to stay easy enough to do a lot of. The targets are in `CLAUDE.md` › Learning targets.

## Measuring (`scripts/audit-reading-ease.mjs`)

The script tokenizes articles with the reader's tokenizer. It sorts every content word (nouns, verbs, adjectives, adverbs; not particles, numbers, names or katakana loanwords) into one of four groups:
- **known**: in the learner's known lexicon (`reader_lexicon`), or matured (stability 20 days or more);
- **glossed**: explained in the article's yugen-box;
- **learning**: in their study but not known yet. Words below 7 days' stability are also counted as **shaky**;
- **unknown**: none of the above.

It reports coverage (the share known) per article and overall, which words fill the gap, and how many of those were the app's own target words. The header of the script shows how to export the inputs: recent articles, every spelling of the known lexicon's entries, and progress rows with their spellings. The exports are the learner's data, so keep them out of the repo.

The rewrite eval's fixtures are short (about 60 content words, so one word is 1.6%) and use a frozen allowed list. Use them for regressions, and judge ease on real articles.

## Dec 16 2026

56 articles, before word and grammar routing reached any article:

| | known | glossed | learning (shaky) | unknown |
| --- | --- | --- | --- | --- |
| all | 89.0% | 3.0% | 6.9% (6.1%) | 1.1% |
| news (50) | 91.0% | | | |
| long reads (6) | 85.5% | | | |

- Only 11 of 56 articles reached 95% known, and 21 fell under 90%.
- **Most of the gap is words the model chose, not words the app placed.** Only 20% of the learning words were offered target words.
- **The model goes over the topic-word cap.** A typical news article had 4.5 distinct out-of-list words (8 occurrences in 111 content words) and 1.5 yugen-boxes. The prompt allows 3 topic words and requires a box for each.
- Word routing (#260) and grammar routing (#262) then made it possible to add up to about 10 stretch items to an article: 2–3 targets, about 2 learning review words, 2 glossed failing words and 2 grammar points.

## The stretch budget (`supabase/functions/_shared/readingEase.ts`)

- **One budget per article for everything that stretches:** 3 per news article, 4 per long-read part.
  - Newest flashcards come first, with up to twice as many offered as it should use so it can pick ones that fit.
  - One slot is kept for a grammar point (else a failing word). A long-read part has room for both.
- **Topic words:** 2 per news article and 3 per long-read part, each explained in a box. That's down from 3 for news.
- **Review words in reading are maintained words only.** Learning words are no longer placed as review words (`wordStage.ts`), and the newest of them come only as targets.
- `metadata.usage.stretch` records each article's plan.

Before and after, on the eval (3 runs each; judge scores 4–5 throughout):

| prompt | EVAL-013 (targets) | EVAL-016 (targets + failing words + 2 grammar points) |
| --- | --- | --- |
| before (main) | 89–93% known | 92–95% known |
| with the budget | 91–92% known | 91–95% known |

The two are indistinguishable. Even when offered everything, the model used few of the stretch items, so the budget guards against stacking but isn't what lifts coverage. The real-article data points instead at the model going over the topic-word cap.

## Next

- Check coverage on real articles a few days after deploying. Run the audit against the articles since the deploy.
- The open question is the model's compliance with the allowed list and the topic-word cap. Options:
  - a stronger rule;
  - a repair pass that rephrases sentences carrying uncapped out-of-list words (a post-generation check, which earlier work avoided);
  - surfacing coverage in `metadata`.
