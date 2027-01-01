// Writing a long-read part in pieces (docs/reading-ease.md › Long reads in pieces).
//
// The rewrite keeps to the reader's word list only when the model thinks it
// through, and a whole part takes longer than one invocation may run (150s on
// Supabase's Free plan): at the default setting some drafts skipped the thinking
// (71% known words against ~92%), and with more of it a part took 155-288s. So a
// part is written in pieces of ~2-2.5k source characters, each in its own
// invocation, and each later piece is shown the Japanese written so far.
//
// Pure: shared by process-article and scripts/test-longform-pieces.mjs.
import type { StretchPlan } from './readingEase.ts';

/** Most source characters in one piece (3 pieces for a usual 6-7.8k part). */
export const PIECE_MAX_CHARS = 2600;

export interface Block { type: string; text?: string; keyword?: string; reading?: string; description?: string }

/** Progress on a part, kept in the pending row's metadata between invocations. */
export interface PartDraft {
  /** Length of the source it was written from: a draft of another text is dropped. */
  sourceChars: number;
  /** How many pieces the part has. */
  count: number;
  /** The finished pieces, in order. */
  pieces: Block[][];
  // deno-lint-ignore no-explicit-any
  continuity?: any;
  // deno-lint-ignore no-explicit-any
  usage: any[];
  /** Last sign of life (ms): a run that stopped writing this has died. */
  at: number;
}

/** Split an over-long paragraph at sentence boundaries. */
export function splitAtSentences(p: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const s of p.split(/(?<=[.!?。！？])\s+/)) {
    if (cur && cur.length + s.length + 1 > max) { out.push(cur); cur = ''; }
    cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

/** A part's source as pieces of roughly equal size, split between paragraphs.
 *  Deterministic: every invocation of a part recomputes the same split. */
export function splitIntoPieces(source: string): string[] {
  const paras = source.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    .flatMap((p) => (p.length > PIECE_MAX_CHARS ? splitAtSentences(p, PIECE_MAX_CHARS) : [p]));
  const total = paras.reduce((n, p) => n + p.length, 0);
  const count = Math.min(paras.length, Math.ceil(total / PIECE_MAX_CHARS));
  if (count <= 1) return [source];
  const out: string[][] = Array.from({ length: count }, () => []);
  let before = 0;
  for (const p of paras) {
    // By the paragraph's midpoint, so the pieces stay balanced.
    out[Math.min(count - 1, Math.floor(((before + p.length / 2) / total) * count))].push(p);
    before += p.length;
  }
  return out.filter((ps) => ps.length > 0).map((ps) => ps.join('\n\n'));
}

/** The saved draft, if it belongs to this source and split; otherwise a fresh one. */
export function resumeDraft(saved: unknown, sourceChars: number, count: number): PartDraft {
  const d = saved as PartDraft | null | undefined;
  if (d && typeof d === 'object' && d.sourceChars === sourceChars && d.count === count && Array.isArray(d.pieces) && d.pieces.length < count) {
    return { ...d, usage: Array.isArray(d.usage) ? d.usage : [] };
  }
  return { sourceChars, count, pieces: [], usage: [], at: 0 };
}

const share = (n: number, index: number, count: number) => Math.floor(n / count) + (index < n % count ? 1 : 0);

/** One piece's share of the part's stretch budget: the pieces add up to the part's plan. */
export function pieceStretch(plan: StretchPlan, index: number, count: number): StretchPlan {
  return {
    targets: share(plan.targets, index, count),
    context: index === 0 ? plan.context : 0,
    grammar: index === 0 ? plan.grammar : 0,
    budget: plan.budget,
  };
}

/** Topic words a piece may use; at least one, since each piece has its own subject matter. */
export function pieceTopicCap(cap: number, index: number, count: number): number {
  return Math.max(1, share(cap, index, count));
}

/** Target words offered to a piece: its own slice (two per one it may use), so pieces don't repeat them. */
export function pieceTargets(words: string[], plan: StretchPlan, index: number, count: number): string[] {
  let from = 0;
  for (let i = 0; i < index; i++) from += pieceStretch(plan, i, count).targets * 2;
  return words.slice(from, from + pieceStretch(plan, index, count).targets * 2);
}

/** The text so far and the words it explained, for the next piece's prompt. */
export function writtenSoFar(pieces: Block[][]): { text: string; explained: string[] } {
  const blocks = pieces.flat();
  return {
    text: blocks.filter((b) => b.type === 'paragraph' && typeof b.text === 'string').map((b) => b.text).join('\n\n'),
    explained: blocks.filter((b) => b.type === 'yugen-box' && typeof b.keyword === 'string').map((b) => b.keyword as string),
  };
}

/** The finished part: the pieces in order, without a second box for the same word. */
export function joinPieces(pieces: Block[][]): Block[] {
  const seen = new Set<string>();
  return pieces.flat().filter((b) => {
    if (b.type !== 'yugen-box' || !b.keyword) return true;
    if (seen.has(b.keyword)) return false;
    seen.add(b.keyword);
    return true;
  });
}
