/**
 * Standalone test runner for grammar routing (supabase/functions/_shared/grammarRoute.ts,
 * docs/grammar-routing.md): which points go into reading, which become cards, and
 * how ratings read to ハルカ.
 *
 *   node scripts/test-grammar-route.mjs
 *
 * Bundles the pure module with esbuild (as test-deck.mjs does) and asserts with
 * fixed inputs. Exits non-zero on any failure.
 */
import esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import path from 'node:path';

const TMP = path.join('scripts', '.tmp-grammar-route-bundle.mjs');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  — ${detail}` : ''}`); }
}

await esbuild.build({ entryPoints: ['supabase/functions/_shared/grammarRoute.ts'], bundle: true, platform: 'node', format: 'esm', outfile: TMP, logLevel: 'silent' });
const m = await import(pathToFileURL(TMP).href);
rmSync(TMP);

const card = (pointId, o = {}) => ({ pointId, stability: 30, reps: 5, lapses: 0, ...o });

console.log('\nneedOf');
check('unknown id → none', m.needOf('not_a_point', { not_a_point: { mastery: 'hard' } }, []) === null);
check('card missed and weak → struggling-card', m.needOf('noni', {}, [card('noni', { lapses: 1, stability: 3 })]) === 'struggling-card');
check('card missed but recovered → none', m.needOf('noni', {}, [card('noni', { lapses: 1, stability: 40 })]) === null);
check('their own HARD → rated-hard', m.needOf('node', { node: { mastery: 'hard' } }, []) === 'rated-hard');
check('looked up on several days → looked-up', m.needOf('node', { node: { mastery: 'hard', auto: true, days: ['a', 'b', 'c'] } }, []) === 'looked-up');
check('looked up once → none', m.needOf('node', { node: { mastery: 'medium', auto: true, days: ['a'] } }, []) === null);
check('a card still new → new-card', m.needOf('to_omou', {}, [card('to_omou', { reps: 2, stability: 4 })]) === 'new-card');
check('their own EASY wins over a failing card', m.needOf('noni', { noni: { mastery: 'easy' } }, [card('noni', { lapses: 2, stability: 1 })]) === null);
check('an inferred rating never overrides: auto easy-ish ignored for EASY', m.needOf('noni', { noni: { mastery: 'medium', auto: true } }, [card('noni', { lapses: 1, stability: 2 })]) === 'struggling-card');

console.log('\npointsForReading');
{
  const progress = { node: { mastery: 'hard', auto: true, days: ['a', 'b', 'c'] }, tara: { mastery: 'hard' }, kara: { mastery: 'easy' } };
  const cards = [card('noni', { lapses: 1, stability: 2 }), card('to_omou', { reps: 1, stability: 1 })];
  const got = m.pointsForReading(progress, cards, { limit: 4 }).map((p) => p.id);
  check('ordered: failing card, own HARD, looked up, new card', got.join(',') === 'noni,tara,node,to_omou', got.join(','));
  check('limit 2 by default', m.pointsForReading(progress, cards).length === 2);
  check('EASY points never placed', !got.includes('kara'));
}
{
  const progress = { ni_tsuite: { mastery: 'hard' }, node: { mastery: 'hard' } };
  const got = m.pointsForReading(progress, [], { maxLevel: 4 }).map((p) => p.id);
  check('an N4 article leaves out N3 points', got.join(',') === 'node', got.join(','));
}
check('nothing to practise → empty', m.pointsForReading({}, [card('noni')]).length === 0);

console.log('\npointsNeedingCards');
{
  const progress = {
    node: { mastery: 'hard', auto: true, days: ['a', 'b', 'c'] },
    tara: { mastery: 'hard' },
    noni: { mastery: 'hard' },
    kara: { mastery: 'medium', auto: true, days: ['a'] },
    bogus: { mastery: 'hard' },
  };
  const got = m.pointsNeedingCards(progress, [card('noni')], 5);
  check('own HARD before looked-up', got[0] === 'tara' && got[1] === 'node', got.join(','));
  check('a point with a card is skipped', !got.includes('noni'));
  check('looked up once is not enough', !got.includes('kara'));
  check('ids outside the catalogue are ignored', !got.includes('bogus'));
  check('capped', m.pointsNeedingCards(progress, [], 1).length === 1);
}

console.log('\nrenderGrammarRatings');
{
  const text = m.renderGrammarRatings({
    noni: { mastery: 'hard' }, kara: { mastery: 'easy' },
    node: { mastery: 'hard', auto: true, days: ['a', 'b', 'c'] }, koto_ga_dekiru: { mastery: 'medium', auto: true, days: ['a'] },
  });
  check('own ratings labelled as theirs', text.includes('rated by them') && text.includes('HARD: 〜のに (noni)'));
  check('EASY included', text.includes('EASY: 〜から (kara)'));
  check('lookups labelled as inferred', text.includes('inferred, not their rating') && text.includes('on several days: 〜ので (node)'));
  check('an inferred rating never shows as their HARD', !/HARD: [^;·]*node/.test(text));
  check('once-looked-up listed apart', text.includes('once or twice: 〜ことができる (koto_ga_dekiru)'));
}
check('empty → says so', m.renderGrammarRatings({}) === 'none rated or looked up yet');

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
