/**
 * Screen tests: the real app in a browser against a fake server whose replies
 * come late or out of order. Each case is a bug the learner met.
 *
 *   npm run test:screens            # all
 *   npm run test:screens -- popup   # cases whose name matches
 *
 * Needs Google Chrome. Nothing reaches Supabase: the project URL is fake and
 * every request to it is answered here.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const D = ROOT + 'public/kuromoji-dict/';
const DEV_PORT = 5291; // dev mode: no sign-in
const SIGNED_PORT = 5292; // signed in, for what dev mode skips
const servers = [
  [DEV_PORT, 'true'],
  [SIGNED_PORT, 'false'],
].map(([port, dev]) =>
  spawn(process.execPath, [ROOT + 'node_modules/vite/bin/vite.js', '--port', String(port), '--strictPort'], {
    cwd: ROOT,
    stdio: 'ignore',
    env: {
      ...process.env,
      VITE_DEV_MODE: dev,
      VITE_SUPABASE_URL: 'https://yugen-test.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'test',
      VITE_SENTRY_DSN: '',
    },
  }),
);
process.on('exit', () => servers.forEach((p) => p.kill()));
const b = await chromium.launch({ channel: 'chrome', headless: true });
const W = '11111111-1111-4111-8111-111111111111';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const long = 'これは長い記事の文です。宇宙船が地球へ帰ってきました。'.repeat(14);
const art = (i) => ({
  id: `lf-${W}-p${i}`,
  title: '試験の記事',
  originalUrl: '',
  blocks: Array.from({ length: 10 }, (_, k) => ({ type: 'paragraph', text: `第${i}部の段落${k}。` + long })),
  date: new Date().toISOString(),
  readTime: '9分',
  category: 'ハルカ',
  workId: W,
  partIndex: i,
  partCount: 2,
});
const raw = (i) => ({
  id: `news-${i}`,
  title: `Headline number ${i} about the world`,
  originalUrl: 'https://x.test/' + i,
  date: '2026-12-31',
  readTime: '3',
  category: 'World',
  blocks: [{ type: 'paragraph', content: [{ text: 'Snippet ' + i }] }],
});
const done = (i) => ({ ...raw(i), blocks: [{ type: 'paragraph', text: `ニュース${i}の本文。` + long }] });
const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': '*',
  'access-control-expose-headers': '*',
};
async function open(port, st, auth) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await page.route(/kuromoji-dict/, (r) =>
    r.fulfill({
      path: D + r.request().url().split('/').pop().split('?')[0],
      headers: { 'content-type': 'application/octet-stream' },
    }),
  );
  await page.route(/supabase\.co/, async (r) => {
    const q = r.request(),
      u = q.url();
    if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    const obj = (q.headers()['accept'] ?? '').includes('object');
    const j = (x, s = 200) =>
      r
        .fulfill({ status: s, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(x) })
        .catch(() => {});
    if (u.includes('check_is_approved')) return j('approved');
    if (u.includes('/auth/v1/user')) return j(st.user);
    if (/jmdict|lookup/i.test(u) && st.hold) await st.hold;
    if (u.includes('fetch-raw-news')) return j({ articles: [1, 2, 3, 4, 5, 6, 7].map(raw) });
    if (u.includes('/functions/v1/process-article')) {
      const d = q.postDataJSON();
      if (d.workId && st.part2) return j({ success: true, article: art(2) });
      if (d.workId) return j({ error: 'x', errorKind: 'part_in_progress' }, 409);
      st.gen = (st.gen ?? 0) + 1;
      await wait(6000);
      return j({ success: true, blocks: done(+d.articleId.split('-')[1]).blocks });
    }
    if (u.includes('/functions/')) return j({});
    if (u.includes('long_form_works') && q.method() === 'GET')
      return j([
        {
          id: W,
          title: '試験の記事',
          source_type: 'haruka',
          origin_url: null,
          char_count: 14000,
          part_count: 2,
          status: 'active',
          created_at: new Date().toISOString(),
          reading_position: null,
        },
      ]);
    if (u.includes('processed_news') && q.method() === 'GET') {
      if (u.includes('status=eq.ready') && u.includes('source_type=eq.news'))
        return j((st.ready ?? []).map((content) => ({ content })));
      if (u.includes('work_id') || u.includes(W)) {
        if (st.slowWork && u.includes('content')) await wait(4000);
        const row = { id: `lf-${W}-p1`, work_id: W, part_index: 1, status: 'ready', content: art(1) };
        return j(obj ? row : [row]);
      }
      return j(obj ? null : []);
    }
    return j(obj ? null : []);
  });
  await page.goto(`http://localhost:${port}/`);
  await page.evaluate(
    async ([auth, ref]) => {
      await new Promise((r) => {
        const d = indexedDB.deleteDatabase('yugen-state');
        d.onsuccess = d.onerror = d.onblocked = () => r();
      });
      localStorage.setItem(
        'yugen-storage',
        JSON.stringify({ state: { isOnboarded: true, jlptLevel: 4, rtkLevel: 900 }, version: 7 }),
      );
      if (auth) localStorage.setItem(`sb-${ref}-auth-token`, JSON.stringify(auth));
    },
    [auth, 'yugen-test'],
  );
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('nav button').length > 0, null, { timeout: 25000 });
  await wait(2500);
  const p = {
    page,
    st,
    txt: () => page.evaluate(() => document.body.innerText),
    nav: async (n) => {
      await page.evaluate(
        (n) => [...document.querySelectorAll('nav button')].find((x) => x.textContent.includes(n))?.click(),
        n,
      );
      await wait(700);
    },
    tap: (t) =>
      page.evaluate((t) => {
        const e = [...document.querySelectorAll('main *, body *')]
          .filter((x) => x.textContent.includes(t))
          .reverse()
          .sort((a, b) => a.textContent.length - b.textContent.length)[0];
        e?.click();
        return !!e;
      }, t),
    titles: async () => ((await p.txt()).match(/Headline number \d+/g) ?? []).map((x) => x.slice(16)),
  };
  return p;
}
const T = {
  'part 1 finishing late leaves part 2 open': async (port) => {
    let rel;
    const st = { part2: true, hold: new Promise((r) => (rel = r)) };
    const p = await open(port, st);
    await p.tap('試験の記事');
    await wait(3500);
    st.hold = null;
    await p.page.evaluate(() =>
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('続きを読む'))?.click(),
    );
    await wait(3000);
    const was = (await p.txt()).includes('第2部の段落0');
    rel();
    await wait(5000);
    const t = await p.txt();
    return [was && t.includes('第2部の段落') && !t.includes('Initializing'), was ? '' : 'setup failed'];
  },
  'an article written after you left the tab stays closed': async (port) => {
    const st = {};
    const p = await open(port, st);
    await p.nav('READ');
    await p.tap('Headline number 2');
    await wait(1500);
    await p.nav('LISTEN');
    await wait(8000);
    await p.nav('READ');
    const t = await p.txt();
    return [
      st.gen === 1 && t.includes('Headline number 1') && !t.includes('ニュース2の本文') && t.includes('READY'),
      'gen ' + st.gen,
    ];
  },
  'an article written while you browse the list stays closed': async (port) => {
    const st = {};
    const p = await open(port, st);
    await p.nav('READ');
    await p.tap('Headline number 2');
    await wait(1500);
    await p.page.mouse.move(200, 400);
    await p.page.mouse.wheel(0, 200);
    await wait(8000);
    const t = await p.txt();
    return [st.gen === 1 && !t.includes('ニュース2の本文') && t.includes('READY'), 'gen ' + st.gen];
  },
  'an article you waited for opens': async (port) => {
    const st = {};
    const p = await open(port, st);
    await p.nav('READ');
    await p.tap('Headline number 2');
    await wait(9000);
    return [(await p.txt()).includes('ニュース2の本文'), 'gen ' + st.gen];
  },
  'a long read loading slowly does not pull you back': async (port) => {
    const st = { slowWork: true };
    const p = await open(port, st);
    await p.tap('試験の記事');
    await wait(800);
    await p.nav('REVIEW');
    await wait(7000);
    const t = await p.txt();
    return [!t.includes('第1部の段落'), ''];
  },
  'a closed popup stays closed': async (port) => {
    let rel;
    const st = { hold: new Promise((r) => (rel = r)) };
    const p = await open(port, st);
    await p.tap('試験の記事');
    await wait(3500);
    const at = await p.page.evaluate(() => {
      const e = [...document.querySelectorAll('.reading-content span')].filter((x) => x.textContent === '。')[0];
      if (!e) return null;
      const r = e.getClientRects()[0];
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!at) return [false, 'no sentence end found'];
    const modal = () =>
      p.page.evaluate(() =>
        [...document.querySelectorAll('p')].some(
          (e) => !e.closest('.reading-content') && e.textContent.includes('段落0'),
        ),
      );
    await p.page.mouse.click(at.x, at.y);
    await wait(1000);
    const was = await modal();
    for (const y of [800, 40, 420]) {
      if (!(await modal())) break;
      await p.page.mouse.click(8, y);
      await wait(900);
    }
    const closed = !(await modal());
    st.hold = null;
    rel();
    await wait(4000);
    return [was && closed && !(await modal()), `opened ${was}, closed ${closed}`];
  },
  'READY shows on a headline written meanwhile; cards do not move': async (port, ap) => {
    const user = {
      id: '22222222-2222-4222-8222-222222222222',
      email: 't@example.test',
      aud: 'authenticated',
      role: 'authenticated',
      app_metadata: {},
      user_metadata: {},
      created_at: '2026-01-01T00:00:00Z',
    };
    const e = (s) => Buffer.from(JSON.stringify(s)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 86400;
    const auth = {
      access_token: `${e({ alg: 'HS256', typ: 'JWT' })}.${e({ sub: user.id, exp, role: 'authenticated', email: user.email })}.x`,
      refresh_token: 'r',
      token_type: 'bearer',
      expires_in: 86400,
      expires_at: exp,
      user,
    };
    const st = { user };
    const p = await open(ap, st, auth);
    await p.nav('READ');
    await wait(1500);
    const before = await p.titles();
    st.ready = [done(2), done(9)];
    const vis = (v) =>
      p.page.evaluate((v) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
        document.dispatchEvent(new Event('visibilitychange'));
      }, v);
    await vis('hidden');
    await wait(16000);
    await vis('visible');
    await wait(4000);
    const after = await p.titles();
    const t = await p.txt();
    return [
      before.length >= 5 && before.slice(0, 5).join() === after.slice(0, 5).join() && t.includes('READY'),
      `before ${before} after ${after} ready ${t.includes('READY')}`,
    ];
  },
};

const only = process.argv[2];
const warm = await b.newPage();
for (const port of [DEV_PORT, SIGNED_PORT]) {
  for (let i = 0; ; i++) {
    try {
      await warm.goto(`http://localhost:${port}/`);
      break;
    } catch (e) {
      if (i > 30) throw e;
      await wait(500);
    }
  }
  await wait(2500); // first load compiles the app
}
await warm.close();
const results = await Promise.all(
  Object.entries(T)
    .filter(([n]) => !only || n.includes(only))
    .map(async ([name, run]) => {
      try {
        const [ok, note] = await run(DEV_PORT, SIGNED_PORT);
        return { ok, line: `${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && note ? ` (${note})` : ''}` };
      } catch (e) {
        return { ok: false, line: `ERROR ${name}: ${String(e).slice(0, 200)}` };
      }
    }),
);
console.log(results.map((r) => r.line).join('\n'));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
await Promise.race([b.close(), wait(3000)]);
process.exit(failed || !results.length ? 1 : 0);
