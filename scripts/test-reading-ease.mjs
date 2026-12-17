/**
 * Standalone test runner for the reading-ease budget (supabase/functions/_shared/readingEase.ts,
 * docs/reading-ease.md): everything that stretches the reader shares one budget per article.
 *
 *   node scripts/test-reading-ease.mjs
 *
 * Bundles the pure module with esbuild (as test-deck.mjs does) and asserts with
 * fixed inputs. Exits non-zero on any failure.
 */
import esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import path from 'node:path';

const TMP = path.join('scripts', '.tmp-reading-ease-bundle.mjs');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  — ${detail}` : ''}`); }
}

await esbuild.build({ entryPoints: ['supabase/functions/_shared/readingEase.ts'], bundle: true, platform: 'node', format: 'esm', outfile: TMP, logLevel: 'silent' });
const m = await import(pathToFileURL(TMP).href);
rmSync(TMP);

const total = (p) => p.targets + p.context + p.grammar;
const show = (p) => JSON.stringify(p);

console.log('\nplanStretch — news');
for (const [t, c, g] of [[0, 0, 0], [8, 0, 0], [8, 2, 0], [8, 0, 2], [8, 2, 2], [0, 2, 2], [1, 2, 2], [0, 5, 0], [2, 0, 0]]) {
  const p = m.planStretch({ targets: t, context: c, grammar: g });
  check(`offer ${t}/${c}/${g}: within the budget of ${m.STRETCH_NEWS}`, total(p) <= m.STRETCH_NEWS, show(p));
}
{
  const p = m.planStretch({ targets: 8, context: 0, grammar: 0 });
  check('targets alone take the whole budget', p.targets === m.STRETCH_NEWS, show(p));
  const g = m.planStretch({ targets: 8, context: 2, grammar: 2 });
  check('with grammar and leeches waiting: 2 targets + 1 grammar', g.targets === 2 && g.grammar === 1 && g.context === 0, show(g));
  const c = m.planStretch({ targets: 8, context: 2, grammar: 0 });
  check('leeches but no grammar: 2 targets + 1 context', c.targets === 2 && c.context === 1 && c.grammar === 0, show(c));
  const none = m.planStretch({ targets: 0, context: 2, grammar: 2 });
  check('no targets: grammar 1, context fills the rest', none.grammar === 1 && none.context === 2, show(none));
  check('never more than one grammar point', m.planStretch({ targets: 0, context: 0, grammar: 5 }).grammar === 1);
  check('nothing offered → nothing planned', total(m.planStretch({ targets: 0, context: 0, grammar: 0 })) === 0);
}

console.log('\nplanStretch — long-read part');
{
  const p = m.planStretch({ targets: 8, context: 2, grammar: 2 }, true);
  check(`within the budget of ${m.STRETCH_LONG_PART}`, total(p) <= m.STRETCH_LONG_PART, show(p));
  check('room for a grammar point and a failing word', p.grammar === 1 && p.context === 1 && p.targets === 2, show(p));
}

console.log('\ntopicWordCap');
check('news: 2', m.topicWordCap() === m.TOPIC_WORDS_NEWS && m.TOPIC_WORDS_NEWS === 2);
check('long-read part: 3', m.topicWordCap(true) === 3);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
