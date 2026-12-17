// Reading ease: how much an article may stretch the reader (docs/reading-ease.md,
// targets in CLAUDE.md › Learning targets).
//
// Reading is the app's main way to review a lot of Japanese, so it has to stay
// easy enough to do a lot of: about 95% of an article's content words known.
// Everything that deliberately stretches the reader — their newest flashcards
// (target words), words they keep failing (context words, glossed), a grammar
// point — shares ONE budget per article, instead of each feature adding its own.
// Words they nearly know (maintained, reviewed by reading) aren't a stretch and
// sit outside it. Topic words the story can't do without are capped separately
// (each is glossed).
//
// Measured Dec 16 2026 (scripts/audit-reading-ease.mjs): news 91% known, long
// reads 85.5%, 11 of 56 articles at 95%+, while target, review, context words
// and grammar points could add up to ~10 stretch items to a 110-word article.
//
// Pure: shared by process-article and the eval harness; tested in
// scripts/test-reading-ease.mjs.

/** Known share of content words an article aims for. */
export const TARGET_KNOWN_SHARE = 0.95;

/** Stretch items per article: a news article, and a long-read part (longer, so a little more). */
export const STRETCH_NEWS = 3;
export const STRETCH_LONG_PART = 4;

/** Out-of-list topic words (each glossed) a story may use: news, and a long-read part. */
export const TOPIC_WORDS_NEWS = 2;
export const TOPIC_WORDS_LONG_PART = 3;

export interface StretchOffer {
  /** Newest flashcards available (unglossed: meeting them bare is the practice). */
  targets: number;
  /** Words they keep failing, available (glossed in a yugen-box). */
  context: number;
  /** Grammar points available. */
  grammar: number;
}

export interface StretchPlan {
  /** How many of each the article should use. */
  targets: number;
  context: number;
  grammar: number;
  budget: number;
}

/**
 * Split an article's stretch budget. Newest flashcards come first (reading them
 * is what makes a new card stick), keeping one slot for either a grammar point
 * or a failing word when there is one; a long-read part has room for both.
 */
export function planStretch(offer: StretchOffer, longform = false): StretchPlan {
  const budget = longform ? STRETCH_LONG_PART : STRETCH_NEWS;
  const others = (offer.grammar > 0 ? 1 : 0) + (offer.context > 0 ? 1 : 0);
  // Room for one "other" in news, two in a long-read part; the rest go to targets.
  const reserve = Math.min(others, longform ? 2 : 1);
  const targets = Math.min(offer.targets, budget - reserve);
  let left = budget - targets;
  const grammar = Math.min(offer.grammar, left > 0 ? 1 : 0);
  left -= grammar;
  const context = Math.min(offer.context, left);
  left -= context;
  return { targets, context, grammar, budget };
}

/** Out-of-list topic words allowed (each glossed). */
export function topicWordCap(longform = false): number {
  return longform ? TOPIC_WORDS_LONG_PART : TOPIC_WORDS_NEWS;
}
