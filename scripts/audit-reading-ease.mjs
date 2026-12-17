/**
 * Reading ease: how much of each article the learner already knows (docs/reading-ease.md).
 *
 * Reading is the app's main way to review a lot of Japanese, so it has to stay
 * easy enough to do a lot of. This tokenizes the learner's recent articles with
 * the reader's tokenizer (kuromoji) and sorts every content word (nouns, verbs,
 * adjectives, adverbs; not particles, numbers, names or katakana loanwords) by
 * what the learner knows:
 *
 *   known    in their known lexicon (reader_lexicon), or a word they've matured (stability 20d+)
 *   glossed  explained in this article's yugen-box
 *   learning in their study (a progress row) but not known yet
 *   unknown  none of the above
 *
 * Coverage = known share of content words. Comfortable extensive reading needs
 * about 95%+; below 90% it's study, not reading.
 *
 * Usage (JSON exports, kept out of the repo: they're the learner's data):
 *   node scripts/audit-reading-ease.mjs <dir> [--dict public/kuromoji-dict]
 *   <dir>/articles.json        [{id, created_at, blocks}]
 *   <dir>/lexicon_forms.json   [{id, kanji[], kana[]}]  every spelling of the known lexicon's entries
 *   <dir>/progress.json        [{word_id, stability, lapses, reps, mastery_level, kanji[], kana[]}]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const kuromoji = require('@sglkc/kuromoji');

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--'));
if (!dir) { console.error('usage: node scripts/audit-reading-ease.mjs <dir> [--dict path]'); process.exit(1); }
const di = args.indexOf('--dict');
const dicPath = di >= 0 ? args[di + 1] : 'public/kuromoji-dict';
const load = (f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'));

const articles = load('articles.json');
const known = new Set();
for (const e of load('lexicon_forms.json')) for (const s of [...(e.kanji ?? []), ...(e.kana ?? [])]) known.add(s);
const learning = new Map();
for (const w of load('progress.json')) {
  const mature = (w.stability ?? 0) >= 20 || w.mastery_level === 'easy';
  for (const s of [...(w.kanji ?? []), ...(w.kana ?? [])]) {
    if (mature) known.add(s);
    else if (!learning.has(s)) learning.set(s, w);
  }
}

const KATAKANA = /^[ァ-ヶヽヾー・゠]+$/;
const CONTENT = new Set(['名詞', '動詞', '形容詞', '副詞', '形容動詞']);
const SKIP_DETAIL = new Set(['非自立', '接尾', '数', '固有名詞', '代名詞', '副詞可能']);

const tokenizer = await new Promise((res, rej) => kuromoji.builder({ dicPath }).build((e, t) => (e ? rej(e) : res(t))));

function classify(a) {
  const glossed = new Set((a.blocks ?? []).filter((b) => b.type === 'yugen-box').map((b) => b.keyword));
  const text = (a.blocks ?? []).filter((b) => b.type === 'paragraph' || b.type === 'heading').map((b) => b.text ?? '').join('\n');
  const n = { known: 0, glossed: 0, learning: 0, unknown: 0, shaky: 0 };
  const unknownWords = [];
  const learningWords = [];
  const targets = new Set(Array.isArray(a.targets) ? a.targets : []);
  let fromTargets = 0;
  for (const t of tokenizer.tokenize(text)) {
    if (!CONTENT.has(t.pos) || SKIP_DETAIL.has(t.pos_detail_1)) continue;
    const lemma = t.basic_form && t.basic_form !== '*' ? t.basic_form : t.surface_form;
    if (KATAKANA.test(lemma) || /^[0-9０-９a-zA-Zａ-ｚＡ-Ｚ]+$/.test(lemma)) continue;
    // する/ある/いる/なる and other light verbs read for free.
    if (['する', 'ある', 'いる', 'なる', 'できる', 'くる', '来る', 'いう', '言う', 'こと', 'もの', 'よう'].includes(lemma)) { n.known++; continue; }
    if (known.has(lemma) || known.has(t.surface_form)) n.known++;
    else if (glossed.has(lemma) || glossed.has(t.surface_form)) n.glossed++;
    else if (learning.has(lemma) || learning.has(t.surface_form)) {
      n.learning++;
      // Shaky: still failing it (stability under 7 days, or never scheduled).
      const w = learning.get(lemma) ?? learning.get(t.surface_form);
      if ((w.stability ?? 0) < 7) n.shaky++;
      learningWords.push(lemma);
      if (targets.has(lemma) || targets.has(t.surface_form)) fromTargets++;
    }
    else { n.unknown++; unknownWords.push(lemma); }
  }
  const total = n.known + n.glossed + n.learning + n.unknown;
  return { ...n, total, boxes: glossed.size, unknownWords, learningWords, fromTargets };
}

const pct = (x, t) => (t ? `${(100 * x / t).toFixed(1)}%` : '–');
const rows = articles.map((a) => ({ a, c: classify(a) })).filter((r) => r.c.total >= 40);
console.log(`\n${rows.length} articles (40+ content words)\n`);
console.log('created           words  known   glossed learning unknown  boxes');
for (const { a, c } of rows) {
  console.log(`${String(a.created_at).slice(0, 16)}  ${String(c.total).padStart(5)}  ${pct(c.known, c.total).padStart(6)}  ${pct(c.glossed, c.total).padStart(6)}  ${pct(c.learning, c.total).padStart(7)}  ${pct(c.unknown, c.total).padStart(6)}  ${String(c.boxes).padStart(5)}`);
}
const sum = (k) => rows.reduce((n, r) => n + r.c[k], 0);
const T = sum('total');
console.log(`\nall: known ${pct(sum('known'), T)}, glossed ${pct(sum('glossed'), T)}, learning ${pct(sum('learning'), T)} (shaky, stability < 7d: ${pct(sum('shaky'), T)}), unknown ${pct(sum('unknown'), T)}`);
console.log(`known + consolidating (learning, stability 7d+): ${pct(sum('known') + sum('learning') - sum('shaky'), T)}`);
const comfy = (r) => (r.c.known + r.c.learning - r.c.shaky) / r.c.total;
console.log(`articles at 95%+ known-or-consolidating: ${rows.filter((r) => comfy(r) >= 0.95).length}/${rows.length}; under 90%: ${rows.filter((r) => comfy(r) < 0.9).length}`);
const news = rows.filter((r) => r.c.total < 300), long = rows.filter((r) => r.c.total >= 300);
const cov = (rs) => pct(rs.reduce((n, r) => n + r.c.known, 0), rs.reduce((n, r) => n + r.c.total, 0));
console.log(`news articles known ${cov(news)} (${news.length}); long reads known ${cov(long)} (${long.length})`);
console.log(`articles at 95%+ known: ${rows.filter((r) => r.c.known / r.c.total >= 0.95).length}/${rows.length}; under 90%: ${rows.filter((r) => r.c.known / r.c.total < 0.9).length}`);
const freq = new Map();
for (const r of rows) for (const w of r.c.unknownWords) freq.set(w, (freq.get(w) ?? 0) + 1);
const lfreq = new Map();
for (const r of rows) for (const w of r.c.learningWords) lfreq.set(w, (lfreq.get(w) ?? 0) + 1);
console.log(`learning words that were the article's offered target words: ${pct(sum('fromTargets'), sum('learning'))}`);
console.log(`most frequent learning: ${[...lfreq].sort((x, y) => y[1] - x[1]).slice(0, 40).map(([w, k]) => `${w}×${k}`).join(' ')}`);
console.log(`most frequent unknown: ${[...freq].sort((x, y) => y[1] - x[1]).slice(0, 30).map(([w, k]) => `${w}×${k}`).join(' ')}\n`);
