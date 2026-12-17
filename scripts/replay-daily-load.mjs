/**
 * Replay the daily-load rules over a month of the learner's own deck
 * (docs/review-load.md). Starts from a snapshot of their active words, simulates
 * 30 evenings in which they clear whatever the deck shows (recall drawn from each
 * card's FSRS recall chance), and compares policies:
 *
 *   all     — every due review, 3 new a day (before any limit)
 *   count20 — the Dec limit: 20 reviews a day, new held when reviews fill it
 *   budget  — effort budget + hard quota + new cards by sticking (dailyLoad.ts)
 *   routed  — budget, plus word routing (wordStage.ts): maintained words in their
 *             reading window and leeches in context are reviewed by reading
 *
 * Usage (CSV exports, not committed: they're the learner's data):
 *   node scripts/replay-daily-load.mjs <words.csv> <log.csv> [--seeds 20] [--days 30] [--read 0.5]
 *
 *   words.csv: word_id,intake_status,stability,fsrs_difficulty,due_at,last_reviewed_at,reps,lapses,srs_status,promoted_at
 *              (times in ms epoch)
 *   log.csv:   word_id,source,rating,stability_before,elapsed_days,reviewed_at   (calibrates the budget and
 *              the new-card pass rate)
 *
 * Pure simulation: no network. Reports per-policy averages over the seeds.
 */
import esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? Number(args[i + 1]) : def; };
const [wordsCsv, logCsv] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!wordsCsv || !logCsv) { console.error('usage: node scripts/replay-daily-load.mjs <words.csv> <log.csv> [--seeds N] [--days N] [--read P]'); process.exit(1); }
const SEEDS = opt('seeds', 20), DAYS = opt('days', 30), READ_P = opt('read', 0.5);

const TMP = path.join('scripts', '.tmp-replay-bundle.mjs');
await esbuild.build({
  stdin: { contents: `export * from './src/services/dailyLoad.ts'; export * from './src/services/srs.ts'; export * from './src/services/wordStage.ts';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', outfile: TMP, logLevel: 'silent',
});
const m = await import(pathToFileURL(TMP).href);
rmSync(TMP);

const DAY = 86_400_000;
const csv = (p) => {
  const [head, ...rows] = readFileSync(p, 'utf8').trim().split('\n');
  const cols = head.split(',');
  return rows.map((r) => Object.fromEntries(r.split(',').map((v, i) => [cols[i], v === 'NULL' || v === '' ? null : v])));
};
const num = (v) => (v == null ? null : Number(v));

const words = csv(wordsCsv);
const log = csv(logCsv).filter((r) => r.source === 'flashcard');
const START = Math.max(...log.map((r) => num(r.reviewed_at))) + 2 * 3600_000; // the evening after the last grade

// Budget from the learner's log, as the app computes it (dailyLoad.calibrateBudget).
const byDay = new Map();
for (const r of log) {
  const d = new Date(num(r.reviewed_at)).toISOString().slice(0, 10);
  const s = num(r.stability_before);
  const predicted = s && s > 0 ? Math.pow(1 + (19 / 81) * (num(r.elapsed_days) ?? 0) / s, -0.5) : null;
  const card = { predicted, passed: num(r.rating) > 1, effort: predicted == null ? m.NEW_EFFORT : m.cardEffort({ recall: predicted, isNew: false }) };
  (byDay.get(d) ?? byDay.set(d, []).get(d)).push(card);
}
const days = [...byDay.keys()].sort().slice(-28).map((d) => byDay.get(d));
const BUDGET = m.calibrateBudget('words', days);
const firsts = log.filter((r) => num(r.stability_before) == null).slice(-200);
const NEW_PASS = firsts.length ? firsts.filter((r) => num(r.rating) > 1).length / firsts.length : 0.5;

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

function snapshot() {
  return words.map((w) => ({
    key: w.word_id,
    s: num(w.stability) == null ? null : {
      stability: num(w.stability), fsrsDifficulty: num(w.fsrs_difficulty) ?? 5, dueAt: num(w.due_at),
      lastReviewedAt: num(w.last_reviewed_at) ?? num(w.due_at) - num(w.stability) * DAY,
      reps: num(w.reps) ?? 0, lapses: num(w.lapses) ?? 0, status: w.srs_status ?? 'review',
    },
    isNew: num(w.promoted_at) != null && (num(w.reps) ?? 0) === 0,
  }));
}

function simulate(policy, seed) {
  const rand = rng(seed);
  const deck = snapshot();
  let nextNew = 0;
  let room = true; // nothing waiting after the last session
  const youngGrades = []; // { day, pass }
  const out = [];
  for (let d = 0; d < DAYS; d++) {
    const now = START + d * DAY;
    const routed = policy === 'routed';
    const view = (w) => ({ intakeStatus: 'active', stability: w.s?.stability ?? null, reps: w.s?.reps ?? 0, lapses: w.s?.lapses ?? 0, dueAt: w.s?.dueAt ?? null, lastReviewedAt: w.s?.lastReviewedAt ?? null });
    // Reading: placed words read on READ_P of days. A maintained word read past is
    // its review (pass by recall chance); a leech is glossed, so reading it is
    // exposure only (the reader doesn't grade glossed words) — no credit assumed.
    let readReviews = 0;
    if (routed) {
      for (const w of deck) {
        if (!w.s) continue;
        const r = m.routeOf(view(w), now);
        if (r.route !== 'reading' || rand() > READ_P) continue;
        const pass = rand() < m.recallChance(w.s, now);
        w.s = m.schedule(w.s, pass ? 3 : 1, now);
        readReviews++;
      }
    }
    const due = deck.filter((w) => w.s && w.s.dueAt <= now && (!routed || m.inDeck(view(w), now)));
    const recent = youngGrades.filter((g) => g.day > d - 14);
    const youngPass = recent.length ? recent.filter((g) => g.pass).length / recent.length : null;
    let session; // [{ w, isNew }]
    if (policy === 'all' || policy === 'count20') {
      const reviews = due.sort((a, b) => a.s.dueAt - b.s.dueAt);
      const capped = policy === 'count20' ? reviews.slice(0, 20) : reviews;
      const holdNew = policy === 'count20' && reviews.length >= 20;
      const news = holdNew ? [] : Array.from({ length: 3 }, () => ({ key: `new${nextNew++}`, s: null, isNew: true }));
      session = [...capped.map((w) => ({ w, isNew: false })), ...news.map((w) => { deck.push(w); return { w, isNew: true }; })];
    } else {
      const rate = m.newCardRate(3, youngPass, recent.length, room);
      const fresh = Array.from({ length: rate }, () => ({ key: `new${nextNew++}`, s: null, isNew: true }));
      const cards = new Map(due.map((w) => [w.key, w]));
      fresh.forEach((w) => cards.set(w.key, w));
      const plan = m.planSession({
        reviews: due.map((w) => ({ key: w.key, recall: m.recallChance(w.s, now), isNew: false })),
        news: fresh.map((w) => ({ key: w.key, recall: 0, isNew: true })),
        budget: BUDGET, spentToday: 0,
      });
      session = plan.keys.map((k) => ({ w: cards.get(k), isNew: cards.get(k).isNew && !cards.get(k).s }));
      // New cards not shown today stay promoted for tomorrow, like the app.
      for (const w of fresh) { deck.push(w); }
    }
    let effort = 0, hard = 0, passed = 0;
    for (const { w, isNew } of session) {
      const recall = isNew ? NEW_PASS : m.recallChance(w.s, now);
      effort += m.cardEffort({ recall, isNew });
      if (isNew || recall < m.HARD_RECALL) hard++;
      const pass = rand() < recall;
      if (pass) passed++;
      if (!isNew && w.s && w.s.stability < 2) youngGrades.push({ day: d, pass });
      w.s = m.schedule(w.s, pass ? 3 : 1, now);
      w.isNew = false;
    }
    // Promoted-but-unshown new cards from the budget policies count as due-new next day.
    const backlog = deck.filter((w) => w.s && w.s.dueAt <= now && (!routed || m.inDeck(view(w), now))).length;
    room = backlog === 0;
    out.push({ cards: session.length, effort, hardShare: session.length ? hard / session.length : 0, backlog, pass: session.length ? passed / session.length : 0, readReviews, newShown: session.filter((x) => x.isNew).length });
  }
  return out;
}

const avg = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const pct = (x) => `${Math.round(x * 100)}%`;
console.log(`\nDeck: ${words.length} active words, start ${new Date(START).toISOString().slice(0, 16)}Z; budget ${BUDGET} (calibrated from ${days.length} days); new-card first pass ${pct(NEW_PASS)}; ${SEEDS} seeds × ${DAYS} days; placed words read on ${pct(READ_P)} of days\n`);
console.log('policy    cards/day  effort/day  max effort  hard share  max hard  backlog d1  d7   d14  d30   new/day  read/day  pass');
for (const policy of ['all', 'count20', 'budget', 'routed']) {
  const runs = Array.from({ length: SEEDS }, (_, i) => simulate(policy, 1000 + i));
  const flat = runs.flat();
  const at = (d) => avg(runs.map((r) => r[Math.min(d, DAYS) - 1].backlog));
  console.log(
    `${policy.padEnd(9)} ${avg(flat.map((x) => x.cards)).toFixed(1).padStart(9)}  ${avg(flat.map((x) => x.effort)).toFixed(1).padStart(10)}  ${avg(runs.map((r) => Math.max(...r.map((x) => x.effort)))).toFixed(0).padStart(10)}  ${pct(avg(flat.filter((x) => x.cards).map((x) => x.hardShare))).padStart(10)}  ${pct(avg(runs.map((r) => Math.max(...r.map((x) => x.hardShare))))).padStart(8)}  ${at(1).toFixed(0).padStart(10)}  ${at(7).toFixed(0).padStart(3)}  ${at(14).toFixed(0).padStart(4)}  ${at(30).toFixed(0).padStart(4)}  ${avg(flat.map((x) => x.newShown)).toFixed(1).padStart(7)}  ${avg(flat.map((x) => x.readReviews)).toFixed(1).padStart(8)}  ${pct(avg(flat.filter((x) => x.cards).map((x) => x.pass)))}`,
  );
}
console.log('\nbacklog = due reviews left after the session (for routed: due in the deck). effort: 1 per likely-known card up to 3 per likely-forgotten or new card.\n');
