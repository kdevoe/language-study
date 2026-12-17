/**
 * Standalone test runner for word routing (supabase/functions/_shared/wordStage.ts,
 * docs/word-routing.md): which channel reviews each word next.
 *
 *   node scripts/test-word-stage.mjs
 *
 * Bundles the pure module with esbuild (as test-deck.mjs does) and asserts with
 * fixed inputs. Exits non-zero on any failure.
 */
import esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import path from 'node:path';

const TMP = path.join('scripts', '.tmp-word-stage-bundle.mjs');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  — ${detail}` : ''}`); }
}

await esbuild.build({ entryPoints: ['supabase/functions/_shared/wordStage.ts'], bundle: true, platform: 'node', format: 'esm', outfile: TMP, logLevel: 'silent' });
const m = await import(pathToFileURL(TMP).href);
rmSync(TMP);

const DAY = 86_400_000;
const now = Date.parse('2026-12-16T19:00:00Z');
const w = (o) => ({ intakeStatus: 'active', reps: 3, lapses: 0, ...o });

console.log('\nstageOf');
check('queued → meeting', m.stageOf({ intakeStatus: 'queued', stability: 5 }) === 'meeting');
check('new card (reps 0) → learning', m.stageOf(w({ reps: 0, stability: 0.5 })) === 'learning');
check('young (stability < 2d) → learning', m.stageOf(w({ stability: 1.2 })) === 'learning');
check('2–20d → consolidating', m.stageOf(w({ stability: 8 })) === 'consolidating');
check('20d+ → maintained', m.stageOf(w({ stability: 45 })) === 'maintained');
check('3 lapses and weak → leech', m.stageOf(w({ stability: 1.5, lapses: 3 })) === 'leech');
check('3 lapses but recovered → not a leech', m.stageOf(w({ stability: 12, lapses: 3 })) === 'consolidating');
check('legacy row with a schedule, no status → studied', m.stageOf({ stability: 30, reps: 5 }) === 'maintained');

console.log('\nrouteOf: maintained');
{
  const due = now + 2 * DAY;
  const r = m.routeOf(w({ stability: 40, dueAt: due }), now);
  check('due in 2 days → reading, placed', r.route === 'reading' && r.place, JSON.stringify(r));
  const early = m.routeOf(w({ stability: 40, dueAt: now + 10 * DAY }), now);
  check('due in 10 days → deck (not yet), not placed', early.route === 'deck' && !early.place);
  const grace = m.routeOf(w({ stability: 40, dueAt: now - 4 * DAY }), now);
  check('4 days overdue, grace 6d (15% of 40) → still reading', grace.route === 'reading', JSON.stringify(grace));
  const past = m.routeOf(w({ stability: 40, dueAt: now - 8 * DAY }), now);
  check('past the grace → deck', past.route === 'deck' && !past.place);
  const shortGrace = m.routeOf(w({ stability: 21, dueAt: now - 3.5 * DAY }), now);
  check('grace has a floor of 2 days and scales: 21d → 3.15d, so 3.5d overdue → deck', shortGrace.route === 'deck', JSON.stringify(shortGrace));
  check('grace is capped at 7 days', m.readingGraceDays(400) === 7 && m.readingGraceDays(5) === 2);
}

console.log('\nrouteOf: leech');
{
  const fresh = m.routeOf(w({ stability: 1, lapses: 4, dueAt: now - DAY, lastReviewedAt: now - 2 * DAY }), now);
  check('leech reviewed 2 days ago → context, placed, glossed', fresh.route === 'context' && fresh.place, JSON.stringify(fresh));
  const back = m.routeOf(w({ stability: 1, lapses: 4, dueAt: now - DAY, lastReviewedAt: now - 8 * DAY }), now);
  check('after 7 days in context → back to the deck', back.route === 'deck');
  const unknown = m.routeOf(w({ stability: 1, lapses: 4, dueAt: now - DAY, lastReviewedAt: null }), now);
  check('no review time → deck (never parked indefinitely)', unknown.route === 'deck');
}

console.log('\nrouteOf: the rest');
check('learning → deck, not placed (targets carry the newest, in the stretch budget)', (() => { const r = m.routeOf(w({ reps: 1, stability: 1 }), now); return r.route === 'deck' && !r.place; })());
check('learning with many reps → deck, not placed', !m.routeOf(w({ reps: 6, stability: 1.5 }), now).place);
check('consolidating → deck, not placed', (() => { const r = m.routeOf(w({ stability: 8, dueAt: now }), now); return r.route === 'deck' && !r.place; })());
check('queued → deck route but never placed', !m.routeOf({ intakeStatus: 'queued' }, now).place);
check('inDeck mirrors the route', !m.inDeck(w({ stability: 40, dueAt: now }), now) && m.inDeck(w({ stability: 8, dueAt: now }), now));
check('ハルカ gets consolidating words and leeches in context', m.forTutor(w({ stability: 8 }), now) && m.forTutor(w({ stability: 1, lapses: 3, lastReviewedAt: now - DAY }), now) && !m.forTutor(w({ stability: 40, dueAt: now + 30 * DAY }), now));

console.log('\nplacementsFor');
{
  const items = [
    { id: 'mature-late', s: w({ stability: 40, dueAt: now + 2 * DAY }) },
    { id: 'mature-soon', s: w({ stability: 40, dueAt: now - DAY }) },
    { id: 'new', s: w({ reps: 0, stability: 0.5 }) },
    { id: 'leech', s: w({ stability: 1, lapses: 5, lastReviewedAt: now - DAY }) },
    { id: 'solid', s: w({ stability: 8, dueAt: now }) },
  ];
  const p = m.placementsFor(items, (x) => x.s, now, 10);
  check('order: leech, maintained soonest first; learning and consolidating left out', p.map((x) => x.item.id).join(',') === 'leech,mature-soon,mature-late', p.map((x) => x.item.id).join(','));
  check('only the leech is glossed', p.filter((x) => x.gloss).map((x) => x.item.id).join() === 'leech');
  check('limit holds', m.placementsFor(items, (x) => x.s, now, 2).length === 2);
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
