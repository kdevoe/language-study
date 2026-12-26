// Centralized LLM model identifiers — the single bump point per model (issue #64).
//
// Every edge function imports its model strings from here so there is exactly one
// place to change when a model is bumped.
//
// Pinning notes:
// - GEMINI_FLASH was previously the floating `gemini-3-flash-preview` alias. The
//   gemini-3-flash line never shipped a stable/dated build, so we moved to the
//   stable `gemini-3.5-flash` — a reproducible, non-preview identifier. Bumped to
//   the stable `gemini-3.8-flash` in Oct 2026. The flash-vs-pro / per-task
//   comparison still belongs to the eval harness in issue #65; this is the
//   single line to change when that lands.

/** Gemini — article rewriting (process-article). */
export const GEMINI_FLASH = 'gemini-3.8-flash';

/** Claude — grammar insight, and (thinking off, via quickHaiku) translation, readings,
 *  disambiguation, definition fallback and article concept extraction. Anthropic IDs
 *  carry no date suffix. */
export const CLAUDE_HAIKU = 'claude-haiku-5-5';

/** Claude — the weekly deep dream (learner-dream mode 'weekly'), recaps and grammar cards. */
export const CLAUDE_SONNET = 'claude-sonnet-5-6';

/** Claude — song writing (generate-song): style description, lyrics, cover prompt. */
export const CLAUDE_OPUS = 'claude-opus-5-6';

/** Claude — podcast scripts (generate-podcast), Gemini Flash behind it. Won a blind
 *  comparison with Sonnet 5.6 and Gemini 3.8 Flash on 2026-12-25 (docs/podcast-design.md). */
export const PODCAST_SCRIPT_MODEL = CLAUDE_OPUS;

/** Claude — ハルカ's chat turns (tutor-chat). One line to switch to Haiku after
 *  measuring on real transcripts (docs/tutor-agent-design.md §8). */
export const TUTOR_MODEL = CLAUDE_SONNET;

/** Claude — ハルカ's quarantined web search (_shared/lookup.ts, _shared/research.ts):
 *  reads raw search results and pages with no tools but web search / fetch and its report. */
export const RESEARCH_MODEL = CLAUDE_HAIKU;

/** Claude — ハルカ's long reads (write-longread): choosing the topic and writing the source. */
export const LONGREAD_MODEL = CLAUDE_SONNET;

/** Claude — the news editor (fetch-raw-news) and the nightly dream. */
export const NEWS_EDITOR = CLAUDE_HAIKU;
export const DREAM_MODEL = CLAUDE_SONNET;

/** $ per million tokens (prompts ≤100k), for the usage telemetry stored on rows.
 *  Cache writes bill at 1.25× input; cache reads at 0.1× on Haiku, 0.05× on
 *  Sonnet and Opus 5.6. Dec 2026 pricing. */
export const CLAUDE_PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  [CLAUDE_HAIKU]: { in: 0.10, out: 0.50, cacheRead: 0.01 },
  [CLAUDE_SONNET]: { in: 2, out: 10, cacheRead: 0.10 },
  [CLAUDE_OPUS]: { in: 4, out: 20, cacheRead: 0.20 },
};

/** Claude web search: $10 per 1,000 searches, on top of tokens. */
export const WEB_SEARCH_USD = 0.01;

/** ElevenLabs — podcast dialogue TTS (generate-podcast). v4 won the P0 spike over
 *  v3: ~35% faster generation and a 7–20 dB lower noise floor on every voice
 *  (docs/podcast-design.md "Spike results"). */
export const ELEVEN_DIALOGUE_MODEL = 'eleven_v4';

/** ElevenLabs — song generation (generate-song). v2.5 takes chunked composition
 *  plans with lyrics and returns per-phrase timestamps. */
export const ELEVEN_MUSIC_MODEL = 'music_v2_5';

/** Gemini — song cover art (generate-song). */
export const GEMINI_IMAGE = 'gemini-3.1-flash-image';
