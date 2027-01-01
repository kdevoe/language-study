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

## Long reads in pieces (Dec 31 2026)

ハルカ's piece on re-entry felt right in part 1 and hard in part 2: 86% against 73% known, same prompt and word list. The difference was how long the model thought. With no thinking level set, it sometimes barely thinks (about 1,000 tokens, 20-30s) and then strays from the list.

38 rewrites of four real long-read parts, default setting:

| thinking tokens | drafts | known |
| --- | --- | --- |
| under 3,000 | 6 | 80% |
| 3,000-15,000 | 13 | 86% |
| over 15,000 | 19 | 88% |

High thinking fixes it (90-95%, copper 86%), but a whole part then takes 155-288s, past the 150s an edge function gets. So a part is written in pieces of up to 2,600 source characters (`_shared/longformPieces.ts`), each in its own run, and each later piece is shown the Japanese so far.

| | whole, high | 3 pieces, high | 3 pieces, medium |
| --- | --- | --- | --- |
| known: re-entry 1 / re-entry 2 / I-5 2 / copper 2 | 90 / 93 / 94 / 86% | 93 / 94 / 96 / 88% | 92 / 94 / 96 / 87% |
| pieces over 140s | all | 16 of 36 | 0 of 36 (slowest 114s) |

(3 drafts per cell. An AI judge rated the flow about the same as in drafts written in one go.) Two halves on medium were less even (87% on re-entry 1) and 3 of 24 ran over 140s.

- **Medium doesn't rule out a rushed draft**, so a piece with under 3,000 thinking tokens is tried once more.
- **The part's stretch budget is shared out** between its pieces. Each piece gets its own target words.
- **Tried and dropped:** ranking vocabulary above detail in the prompt, one rule for boxes, an English summary of the previous part, and a list of half-known words allowed sparingly. None made a measurable difference once the model thought enough.
- **News is unchanged.** 25 articles from Dec 18-31 averaged 94% known with another 4% glossed, and high thinking made no difference on four eval sources (92.3% against 91.7%) while nearly doubling the time.
- `metadata.usage.thinkingTokens` is recorded for every article (`usage.pieces` for a long-read part), to spot rushed ones.
