/**
 * Standalone test runner for the daily review load and welcome-back rules
 * (src/services/comeback.ts, docs/welcome-back-reviews.md).
 *
 *   node scripts/test-comeback.mjs
 *
 * Bundles the pure module with esbuild (as test-deck.mjs does) and asserts with
 * fixed inputs. Exits non-zero on any failure.
 */
import esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import path from 'node:path';

const TMP = path.join('scripts', '.tmp-comeback-bundle.mjs');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  — ${detail}` : ''}`); }
}

await esbuild.build({ entryPoints: ['src/services/comeback.ts'], bundle: true, platform: 'node', format: 'esm', outfile: TMP, logLevel: 'silent' });
const m = await import(pathToFileURL(TMP).href);
rmSync(TMP);

console.log('\nusualPace');
check('median of the active days', m.usualPace([0, 10, 30, 0, 20]) === 20);
check('even count → mean of the middle two', m.usualPace([10, 20, 30, 40]) === 25);
check('too little history → null', m.usualPace([0, 50, 0, 40]) === null);
check('only the last 14 active days count', m.usualPace([...Array(10).fill(500), ...Array(14).fill(20)]) === 20);

console.log('\ndailyLimit');
check('1.5× the usual day', m.dailyLimit('words', 40) === 60);
check('never under the floor', m.dailyLimit('words', 4) === 20 && m.dailyLimit('kanji', 2) === 15);
check('never over the ceiling', m.dailyLimit('words', 1000) === 200 && m.dailyLimit('kanji', 1000) === 150);
check('no history → the default', m.dailyLimit('words', null) === 30 && m.dailyLimit('kanji', null) === 20);
check('the learner\'s own number wins', m.dailyLimit('words', 40, 12) === 12);

console.log('\ndaysAway');
check('yesterday → 0', m.daysAway('2026-12-14', '2026-12-15') === 0);
check('four days ago → 3 away', m.daysAway('2026-12-11', '2026-12-15') === 3);
check('unknown → null', m.daysAway(null, '2026-12-15') === null);

console.log('\nreviewLoad');
{
  const normal = m.reviewLoad({ due: 25, limit: 60, reviewedToday: 0, pace: 40, away: 0 });
  check('a normal day: all shown, nothing waits, new cards come', normal.shown === 25 && normal.waiting === 0 && !normal.welcomeBack && !normal.holdNew, JSON.stringify(normal));

  const busy = m.reviewLoad({ due: 70, limit: 60, reviewedToday: 0, pace: 40, away: 0 });
  check('reviews fill the day: the limit shows, the rest waits, new cards held', busy.shown === 60 && busy.waiting === 10 && busy.holdNew && !busy.welcomeBack, JSON.stringify(busy));

  const backlog = m.reviewLoad({ due: 300, limit: 60, reviewedToday: 0, pace: 40, away: 0 });
  check('a backlog over two usual days starts welcome-back', backlog.welcomeBack && backlog.holdNew && backlog.shown === 60 && backlog.waiting === 240, JSON.stringify(backlog));

  const back = m.reviewLoad({ due: 70, limit: 60, reviewedToday: 0, pace: 40, away: 5 });
  check('back after 3+ days away with more than a day due: welcome-back', back.welcomeBack, JSON.stringify(back));

  const backLight = m.reviewLoad({ due: 30, limit: 60, reviewedToday: 0, pace: 40, away: 5 });
  check('back after a break but it fits a day: no welcome-back', !backLight.welcomeBack && !backLight.holdNew, JSON.stringify(backLight));

  const later = m.reviewLoad({ due: 240, limit: 60, reviewedToday: 45, pace: 40, away: 5 });
  check('reviews done today (any device) count against the limit', later.remaining === 15 && later.shown === 15 && later.waiting === 225, JSON.stringify(later));

  const doneForToday = m.reviewLoad({ due: 0, limit: 60, reviewedToday: 60, pace: 40, away: 0 });
  check('limit reached with nothing due: new cards aren\'t held', !doneForToday.holdNew, JSON.stringify(doneForToday));

  const newUser = m.reviewLoad({ due: 50, limit: m.dailyLimit('words', null), reviewedToday: 0, pace: null, away: null });
  check('no history: the default limit, usual day from it', newUser.shown === 30 && newUser.waiting === 20 && newUser.holdNew, JSON.stringify(newUser));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
