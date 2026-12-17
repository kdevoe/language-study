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

console.log('\nlastReturn');
check('the day back after 3+ days away', m.lastReturn(['2026-12-01', '2026-12-02', '2026-12-06', '2026-12-07']) === '2026-12-06');
check('the latest break wins', m.lastReturn(['2026-12-01', '2026-12-05', '2026-12-06', '2026-12-10']) === '2026-12-10');
check('two days away is not a break', m.lastReturn(['2026-12-01', '2026-12-04', '2026-12-05']) === null);
check('no history → null', m.lastReturn([]) === null && m.lastReturn(['2026-12-01']) === null);

console.log('\nreviewLoad');
{
  const normal = m.reviewLoad({ due: 25, limit: 60, reviewedToday: 0, away: 0 });
  check('a normal day: all shown, nothing waits, new cards come', normal.shown === 25 && normal.waiting === 0 && normal.remaining === null && !normal.limited && !normal.welcomeBack && !normal.holdNew, JSON.stringify(normal));

  const busy = m.reviewLoad({ due: 70, limit: 60, reviewedToday: 0, away: 0 });
  check('more than a limit due without a break: no limit, all shown, new cards come', busy.shown === 70 && busy.waiting === 0 && !busy.limited && !busy.holdNew, JSON.stringify(busy));

  const backlog = m.reviewLoad({ due: 300, limit: 60, reviewedToday: 0, away: 0 });
  check('a big backlog without a break: still no welcome-back (Dec 16)', !backlog.welcomeBack && !backlog.limited && backlog.shown === 300, JSON.stringify(backlog));

  const dec16 = m.reviewLoad({ due: 51, limit: 20, reviewedToday: 20, away: 0 });
  check('Dec 16: 20 done in the morning, 51 due by evening → all 51 shown', dec16.shown === 51 && dec16.waiting === 0, JSON.stringify(dec16));

  const back = m.reviewLoad({ due: 70, limit: 60, reviewedToday: 0, away: 5 });
  check('back after 3+ days away with more than a day due: welcome-back, the limit shows', back.welcomeBack && back.limited && back.holdNew && back.shown === 60 && back.waiting === 10, JSON.stringify(back));

  const backLight = m.reviewLoad({ due: 30, limit: 60, reviewedToday: 0, away: 5 });
  check('back after a break but it fits a day: no welcome-back, no limit', !backLight.welcomeBack && !backLight.limited && !backLight.holdNew, JSON.stringify(backLight));

  const later = m.reviewLoad({ due: 240, limit: 60, reviewedToday: 45, away: 5 });
  check('welcome-back: reviews done today (any device) count against the limit', later.remaining === 15 && later.shown === 15 && later.waiting === 225, JSON.stringify(later));

  const own = m.reviewLoad({ due: 70, limit: 50, reviewedToday: 0, away: 0, setByLearner: true });
  check('a limit the learner set holds on a normal day; reviews fill it, new cards held', own.limited && !own.welcomeBack && own.shown === 50 && own.waiting === 20 && own.holdNew, JSON.stringify(own));

  const ownLight = m.reviewLoad({ due: 10, limit: 50, reviewedToday: 0, away: 0, setByLearner: true });
  check('the learner\'s limit with room left: new cards come', ownLight.limited && ownLight.shown === 10 && !ownLight.holdNew, JSON.stringify(ownLight));

  const doneForToday = m.reviewLoad({ due: 0, limit: 60, reviewedToday: 60, away: 0, setByLearner: true });
  check('limit reached with nothing due: new cards aren\'t held', !doneForToday.holdNew, JSON.stringify(doneForToday));

  const dayTwo = m.reviewLoad({ due: 240, limit: 60, reviewedToday: 0, away: 0, returnedDaysAgo: 1 });
  check('the day after coming back, backlog still over a day: welcome-back goes on', dayTwo.welcomeBack && dayTwo.shown === 60, JSON.stringify(dayTwo));

  const cleared = m.reviewLoad({ due: 40, limit: 60, reviewedToday: 0, away: 0, returnedDaysAgo: 3 });
  check('back recently but the backlog fits a day: it ends', !cleared.welcomeBack && !cleared.limited, JSON.stringify(cleared));

  const longAgo = m.reviewLoad({ due: 240, limit: 60, reviewedToday: 0, away: 0, returnedDaysAgo: 20 });
  check('a return long ago doesn\'t limit a backlog now', !longAgo.welcomeBack && !longAgo.limited, JSON.stringify(longAgo));

  const unknownAway = m.reviewLoad({ due: 500, limit: 30, reviewedToday: 0, away: null });
  check('no history of days away: no welcome-back', !unknownAway.welcomeBack && !unknownAway.limited, JSON.stringify(unknownAway));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
