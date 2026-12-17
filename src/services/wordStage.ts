// Word routing (deck, reading or context) lives in one place, shared with the edge
// functions that place words in content: supabase/functions/_shared/wordStage.ts
// (pure, no Deno or DOM APIs).
export * from '../../supabase/functions/_shared/wordStage.ts';
