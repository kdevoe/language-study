/**
 * Standalone test runner for the daily load (supabase/functions/_shared/dailyLoad.ts,
 * docs/review-load.md): effort, the budget's calibration, new cards by sticking,
 * welcome-back, and today's session.
 *
 *   node scripts/test-daily-load.mjs
 *
 * Bundles the pure module with esbuild (as test-deck.mjs does) and asserts with
 * fixed inputs. Exits non-zero on any failure.
 */
import esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import path from 'node:path';

const TMP = path.join('scripts', '.tmp-daily-load-bundle.mjs');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  — ${detail}` : ''}`); }
}

await esbuild.build({ entryPoints: ['supabase/functions/_shared/dailyLoad.ts'], bundle: true, platform: 'node', format: 'esm', outfile: TMP, logLevel: 'silent' });
const m = await import(pathToFileURL(TMP).href);
rmSync(TMP);

const easy = (key, recall = 0.9) => ({ key, recall, isNew: false });
const hard = (key, recall = 0.3) => ({ key, recall, isNew: false });
const fresh = (key) => ({ key, recall: 0, isNew: true });
const range = (n, f, p = 'k') => Array.from({ length: n }, (_, i) => f(`${p}${i}`));

console.log('\neffort');
check('a sure card costs 1', m.cardEffort(easy('a', 1)) === 1);
check('a forgotten card costs 3', m.cardEffort(hard('a', 0)) === 3);
check('a new card costs 3', m.cardEffort(fresh('a')) === 3);
check('a 50/50 card costs 2', Math.abs(m.cardEffort(easy('a', 0.5)) - 2) < 1e-9);
check('below 70% recall is hard', m.isHard(hard('a', 0.69)) && !m.isHard(easy('a', 0.7)));
check('a coin-flip card is hard (Dec 16: 7 in a row counted easy)', m.isHard({ recall: 0.52, isNew: false }));

console.log('\ndaySlip / calibrateBudget');
const card = (passed, predicted = 0.8, effort = 1.4) => ({ predicted, passed, effort });
const day = (firstPass, lastPass, n = 30, predicted = 0.8) => {
  const t = Math.floor(n / 3);
  return Array.from({ length: n }, (_, i) => {
    const p = i < t ? firstPass : i >= n - t ? lastPass : 0.8;
    return card((i % 10) < Math.round(p * 10), predicted);
  });
};
check('a short day says nothing', m.daySlip(day(0.9, 0.5, 12)) === null);
check('late recall slipping is a negative slip', m.daySlip(day(0.9, 0.5)) < -m.STRAIN_SLIP);
check('steady recall is no slip', Math.abs(m.daySlip(day(0.8, 0.8))) < m.STRAIN_SLIP);
check('slip is measured against predictions', (() => {
  // Last third predicted lower and recalled lower by the same: no strain.
  const n = 30, t = 10;
  const cs = Array.from({ length: n }, (_, i) => i >= n - t
    ? card(i % 2 === 0, 0.5) : card((i * 7919) % 100 < 90, 0.9));
  return m.daySlip(cs) > -m.STRAIN_SLIP;
})());
check('no history: the start budget', m.calibrateBudget('words', []) === m.BUDGET.words.start);
const strained = Array.from({ length: 5 }, () => day(0.9, 0.4, 45));
check('strained full days bring the budget down', m.calibrateBudget('words', strained) < m.BUDGET.words.start);
const strong = Array.from({ length: 5 }, () => day(0.85, 0.85, 50).map((c) => ({ ...c, effort: 1.3 })));
check('full days that hold up let it grow', m.calibrateBudget('words', strong) > m.BUDGET.words.start);
const light = Array.from({ length: 10 }, () => day(0.9, 0.3, 24).map((c) => ({ ...c, effort: 1 })));
check('days well under the budget say nothing', m.calibrateBudget('words', light) === m.BUDGET.words.start);
check('never below the floor', m.calibrateBudget('words', Array.from({ length: 40 }, () => day(0.95, 0.1, 45))) >= m.BUDGET.words.min);
check('never over the ceiling', m.calibrateBudget('words', Array.from({ length: 40 }, () => day(0.9, 0.9, 200).map((c) => ({ ...c, effort: 1.5 })))) <= m.BUDGET.words.max);

console.log('\nnewCardRate');
check('sticking well: the setting', m.newCardRate(3, 0.8, 30) === 3);
check('not sticking: none', m.newCardRate(3, 0.4, 30) === 0);
check('in between: tapered', m.newCardRate(4, 0.575, 30) === 2);
check('too few grades: the setting', m.newCardRate(3, 0.2, 5) === 3);
check('no history: the setting', m.newCardRate(3, null, 0) === 3);
check('nothing waiting: at least one', m.newCardRate(3, 0.3, 30, true) === 1);
check('setting 0 stays 0', m.newCardRate(0, 0.9, 30, true) === 0);

console.log('\nwelcome-back');
check('daysAway: yesterday → 0', m.daysAway('2026-12-15', '2026-12-16') === 0);
check('daysAway: 4 days back → 3', m.daysAway('2026-12-12', '2026-12-16') === 3);
check('lastReturn finds the day after a break', m.lastReturn(['2026-12-01', '2026-12-02', '2026-12-08', '2026-12-09']) === '2026-12-08');
check('lastReturn: no break → null', m.lastReturn(['2026-12-07', '2026-12-08', '2026-12-09']) === null);
check('3 days away with more than a day due → on', m.welcomeBackOn(3, null, 80, 45));
check('3 days away, a day\'s work or less → off', !m.welcomeBackOn(3, null, 40, 45));
check('back 5 days ago, backlog still over → on', m.welcomeBackOn(0, 5, 80, 45));
check('back 20 days ago → off', !m.welcomeBackOn(0, 20, 80, 45));
check('daily learner, big pile → off (the budget alone spreads it)', !m.welcomeBackOn(0, null, 200, 45));

console.log('\nplanSession');
{
  const p = m.planSession({ reviews: range(20, easy), news: [], budget: 45, spentToday: 0 });
  check('fits under the budget: all shown, none waiting', p.shown === 20 && p.waiting === 0 && p.spreadDays === 0);
}
{
  const p = m.planSession({ reviews: range(60, easy), news: [], budget: 45, spentToday: 0 });
  check('over the budget: some wait', p.shown > 0 && p.waiting > 0 && p.shown + p.waiting === 60);
  check('effort stays near the budget', p.effort <= 45.25, `effort ${p.effort}`);
  check('waiting reviews spread over days', p.spreadDays >= 1);
}
{
  const reviews = [...range(30, easy, 'e'), ...range(30, hard, 'h')];
  const p = m.planSession({ reviews, news: [], budget: 60, spentToday: 0 });
  const kinds = p.keys.map((k) => k[0]);
  const hardShare = kinds.filter((k) => k === 'h').length / kinds.length;
  check('hard cards at most about a third', hardShare <= 0.36, `share ${hardShare.toFixed(2)}`);
  check('never three hard cards in a row', !kinds.join('').includes('hhh'));
  check('first card is an easy one', kinds[0] === 'e');
}
{
  const p = m.planSession({ reviews: range(30, hard), news: [], budget: 45, spentToday: 0 });
  check('only hard cards: a small session still moves', p.shown >= m.MIN_HARD && p.shown <= 6, `shown ${p.shown}`);
}
{
  const reviews = [easy('a', 0.95), easy('b', 0.72), easy('c', 0.8)];
  const p = m.planSession({ reviews, news: [], budget: 45, spentToday: 0 });
  check('easy reviews surest first, so a session opens on known cards', p.keys.join('') === 'acb');
}
{
  const reviews = [hard('x', 0.1), hard('y', 0.6), ...range(10, easy)];
  const p = m.planSession({ reviews, news: [], budget: 45, spentToday: 0 });
  check('hard reviews most salvageable first', p.keys.indexOf('y') < p.keys.indexOf('x'));
}
{
  const p = m.planSession({ reviews: range(6, easy), news: range(3, fresh, 'n'), budget: 45, spentToday: 0 });
  check('new cards fill hard slots when there\'s room', p.newShown === 3);
  const back = m.planSession({ reviews: range(6, easy), news: range(3, fresh, 'n'), budget: 45, spentToday: 0, welcomeBack: true });
  check('welcome-back holds new cards', back.newShown === 0);
}
{
  const p = m.planSession({ reviews: [...range(4, hard, 'h'), ...range(10, easy)], news: range(3, fresh, 'n'), budget: 45, spentToday: 0 });
  const hi = p.keys.findIndex((k) => k.startsWith('n'));
  check('hard reviews before new cards in the hard slots', p.keys.filter((k) => k.startsWith('h')).every((k) => p.keys.indexOf(k) < hi) || hi === -1);
}
{
  const p = m.planSession({ reviews: range(20, easy), news: [], budget: 45, spentToday: 40 });
  check('effort spent today counts against the budget', p.shown < 8 && p.shown >= 1);
  const done = m.planSession({ reviews: range(20, easy), news: [], budget: 45, spentToday: 50 });
  check('budget spent: nothing more today', done.shown === 0 && done.waiting === 20);
}
{
  const p = m.planSession({ reviews: range(40, easy), news: [], budget: 200, spentToday: 0, reviewCap: 10 });
  check('the learner\'s cap holds under a big budget', p.shown === 10 && p.waiting === 30);
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
