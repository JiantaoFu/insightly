import http from 'node:http';
import { readFileSync } from 'node:fs';
import express from 'express';
import { cleanSearchQuery, isUsableQuery, slimAppRow, registerSlimAppRoutes, SLIM_APP_COLUMNS } from '../utils/appSlim.js';
import { SLIM_LIST_CACHE_CONTROL, SLIM_MAX_LIMIT } from '../utils/comparisonSlim.js';

const hex = (n) => n.toString(16).padStart(32, '0');
const T0 = Date.parse('2026-11-01T00:00:00Z');

// ---- synthetic DB rows (fake apps) + synthetic "full" db-analyses hits for the size comparison ----
const APPS = ['Alpha Photos', 'Alpha Notes', 'Beta Tracker', 'Gamma Chat', 'Alpha Maps', 'Delta Fit'];
const ROWS = APPS.map((t, i) => ({
  id: i + 1, hash_url: hex(i + 1), app_title: t, developer: `${t.split(' ')[0]} Labs`, description: 'long description '.repeat(40),
  app_url: i % 2 ? `https://apps.apple.com/us/app/${t.replace(/ /g, '-')}/id${100 + i}` : `https://play.google.com/store/apps/details?id=fake.app${i}`,
  platform: i % 2 ? 'ios' : 'android', app_score: 4.1, icon: 'https://example.invalid/i.png', total_reviews: 100 + i, average_rating: 3.25 + i / 10, timestamp: T0 + i * 3600e3,
}));
const fullHit = (r) => ({
  shareLink: `https://insightly.top/shared-app-report/${r.hash_url}`,
  appDetails: { title: r.app_title, description: r.description, developer: r.developer, url: r.app_url, score: 4.1, icon: r.icon, platform: r.platform,
    reviews: Array.from({ length: 50 }, (_, k) => ({ id: `rev-${r.id}-${k}`, userName: `Fake Reviewer ${r.id} ${k}`, text: `Synthetic review body ${k} for ${r.app_title} with enough words to look real`, score: 1 + (k % 5), timestamp: '2026-10-01T00:00:00Z' })) },
  reviewsSummary: { totalReviews: r.total_reviews, averageRating: r.average_rating, scoreDistribution: { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5 } },
  analysisDate: 'x', metadata: { hashUrl: r.hash_url, appUrl: r.app_url, platform: r.platform },
});

function fakeSupabase(rows, { fail = false } = {}) {
  const calls = [];
  const from = (table) => {
    const q = { table, cols: null, or: null, range: null, opts: null };
    const chain = {
      select(cols, opts) { q.cols = cols; q.opts = opts; return chain; },
      or(f) { q.or = f; return chain; },
      order() { return chain; },
      range(a, b) { q.range = [a, b]; return chain; },
      then(res, rej) {
        calls.push(q);
        if (fail) return Promise.resolve({ data: null, error: new Error('db down') }).then(res, rej);
        const term = /ilike\.%([^%]*)%/.exec(q.or ?? '')?.[1]?.toLowerCase() ?? '';
        const m = rows.filter((r) => `${r.app_title} ${r.developer}`.toLowerCase().includes(term));
        const [a, b] = q.range;
        return Promise.resolve({ data: m.slice(a, b + 1), count: m.length, error: null }).then(res, rej);
      },
    };
    return chain;
  };
  return { from, calls, rpc() { throw new Error('rpc must not be used'); } };
}

async function withServer(deps, fn, { limiter } = {}) {
  const app = express();
  if (limiter) app.use('/api', limiter);
  registerSlimAppRoutes(app, { logger: { error() {} }, ...deps });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}
const get = async (base, path) => { const r = await fetch(base + path); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not json */ } return { status: r.status, headers: r.headers, text: t, json: j }; };
const FORBIDDEN = /"(reviews|appData|userName|userUrl|text|title|score|icon|description|appDetails|reviewsSummary|metadata|shareLink|replyText)"\s*:/;

describe('appSlim', () => {
  describe('query cleaning', () => {
    it('keeps letters, digits, space . & \' - and strips PostgREST/ilike metacharacters', () => {
      expect(cleanSearchQuery('tinder),id.gt.0,(app_title')).to.equal('tinder id.gt.0 app title');
      expect(cleanSearchQuery('50%_off*')).to.equal('50 off');
      expect(cleanSearchQuery("Ben & Jerry's-App")).to.equal("Ben & Jerry's-App");
      expect(cleanSearchQuery(['first', 'second'])).to.equal('first');
      expect(cleanSearchQuery('x'.repeat(200))).to.have.length(60);
      expect(cleanSearchQuery(undefined)).to.equal('');
    });
    it('needs at least two letters or digits', () => {
      for (const q of ['', ' ', '()', 'a', ' a ', '--']) expect(isUsableQuery(cleanSearchQuery(q))).to.equal(false);
      for (const q of ['ab', 'a1', '日本']) expect(isUsableQuery(cleanSearchQuery(q))).to.equal(true);
    });
  });

  it('slimAppRow keeps only identity, store link and two numbers', () => {
    expect(slimAppRow(ROWS[0])).to.deep.equal({
      reportId: hex(1), appTitle: 'Alpha Photos', developer: 'Alpha Labs', platform: 'android',
      storeUrl: 'https://play.google.com/store/apps/details?id=fake.app0', averageRating: 3.25, reviewsAnalyzed: 100,
      analyzedAt: new Date(T0).toISOString(),
    });
    expect(slimAppRow({ ...ROWS[1], total_reviews: null, average_rating: null, timestamp: 'junk', app_url: 'javascript:x', platform: 'weird' }))
      .to.deep.equal({ reportId: hex(2), appTitle: 'Alpha Notes', developer: 'Alpha Labs', platform: 'unknown', storeUrl: '' });
    expect(slimAppRow({ hash_url: '../x' })).to.equal(null);
  });

  describe('GET /api/slim/apps', () => {
    it('returns derived fields only; no review text, usernames, appDetails/appData or description', async () => {
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const r = await get(base, '/api/slim/apps?q=alpha');
        expect(r.status).to.equal(200);
        expect(r.json.results.map((x) => x.appTitle).sort()).to.deep.equal(['Alpha Maps', 'Alpha Notes', 'Alpha Photos']);
        for (const x of r.json.results) expect(Object.keys(x).sort()).to.deep.equal(['analyzedAt', 'appTitle', 'averageRating', 'developer', 'platform', 'reportId', 'reviewsAnalyzed', 'storeUrl']);
        expect(r.json.pagination).to.deep.equal({ total: 3, page: 1, limit: 10, hasMore: false });
        expect(r.text).to.not.match(FORBIDDEN);
        expect(r.text).to.not.match(/long description|Fake Reviewer|Synthetic review/);
      });
    });

    it('is always plain-text: only analysis_reports columns, even with ENABLE_RAG=true and any searchMode', async () => {
      const prev = process.env.ENABLE_RAG;
      process.env.ENABLE_RAG = 'true';
      try {
        const sb = fakeSupabase(ROWS);
        await withServer({ supabase: sb }, async (base) => {
          for (const mode of ['', '&searchMode=auto', '&searchMode=rag', '&searchMode=text']) {
            const r = await get(base, `/api/slim/apps?q=beta${mode}`);
            expect(r.status).to.equal(200);
          }
          expect(sb.calls).to.have.length(1, 'repeat served from cache');
          const [c] = sb.calls;
          expect(c.table).to.equal('analysis_reports');
          expect(c.cols).to.equal(SLIM_APP_COLUMNS);
          expect(c.or).to.equal('app_title.ilike.%beta%,developer.ilike.%beta%');
        });
      } finally {
        if (prev === undefined) delete process.env.ENABLE_RAG; else process.env.ENABLE_RAG = prev;
      }
    });

    it('module has no embedding/RAG/storage dependency; index.js mounts it behind the /api rate limiter', () => {
      const mod = readFileSync(new URL('../utils/appSlim.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(mod).to.not.match(/embedding|ENABLE_RAG|performRagSearch|getReportFromStorage|storage|searchMode/i);
      const idx = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
      expect(idx.indexOf("app.use('/api', (req, res, next) => {")).to.be.greaterThan(0);
      expect(idx.indexOf('registerSlimAppRoutes(app')).to.be.greaterThan(idx.indexOf("app.use('/api', (req, res, next) => {"));
    });

    it('inherits whatever /api limiter is mounted before it (429 after the budget)', async () => {
      let n = 0;
      const limiter = (req, res, next) => (++n > 2 ? res.status(429).send('Too many requests, please try again later.') : next());
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        expect((await get(base, '/api/slim/apps?q=alpha')).status).to.equal(200);
        expect((await get(base, '/api/slim/apps?q=beta')).status).to.equal(200);
        expect((await get(base, '/api/slim/apps?q=gamma')).status).to.equal(429);
      }, { limiter });
    });

    it('ETag + Cache-Control, 304 on a conditional request', async () => {
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const r = await get(base, '/api/slim/apps?q=alpha');
        expect(r.headers.get('cache-control')).to.equal(SLIM_LIST_CACHE_CONTROL);
        expect(r.headers.get('etag')).to.be.a('string');
        const status = await new Promise((resolve) => http.get(`${base}/api/slim/apps?q=alpha`, { headers: { 'if-none-match': r.headers.get('etag') } }, (res) => { res.resume(); resolve(res.statusCode); }));
        expect(status).to.equal(304);
      });
    });

    it('pagination: cap 50, junk params tolerated, hasMore/total', async () => {
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const big = await get(base, '/api/slim/apps?q=labs&limit=9999&page=-3');
        expect(big.json.pagination.limit).to.equal(SLIM_MAX_LIMIT);
        expect(big.json.pagination.page).to.equal(1);
        const p1 = await get(base, '/api/slim/apps?q=labs&limit=4&page=1');
        expect(p1.json.results).to.have.length(4);
        expect(p1.json.pagination).to.deep.equal({ total: 6, page: 1, limit: 4, hasMore: true });
        const p2 = await get(base, '/api/slim/apps?q=labs&limit=4&page=2');
        expect(p2.json.results).to.have.length(2);
        expect(p2.json.pagination.hasMore).to.equal(false);
      });
    });

    it('memory cache: repeats are served without the DB for 5 minutes; bounded size', async () => {
      const sb = fakeSupabase(ROWS);
      let t = T0;
      await withServer({ supabase: sb, now: () => t }, async (base) => {
        await get(base, '/api/slim/apps?q=Alpha');
        await get(base, '/api/slim/apps?q=alpha');
        expect(sb.calls).to.have.length(1);
        t += 6 * 60 * 1000;
        await get(base, '/api/slim/apps?q=alpha');
        expect(sb.calls).to.have.length(2);
        for (let i = 0; i < 260; i++) await get(base, `/api/slim/apps?q=zz${i}`);
        await get(base, '/api/slim/apps?q=alpha');
        expect(sb.calls.length).to.be.greaterThan(262);
      });
    });

    it('no match is 200 with an empty list (never 404: 404 means "route missing" to clients)', async () => {
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const r = await get(base, '/api/slim/apps?q=nothingmatches');
        expect(r.status).to.equal(200);
        expect(r.json.results).to.deep.equal([]);
        expect(r.json.pagination.total).to.equal(0);
      });
    });

    it('unusable query -> 400 invalid_query, no-store, no DB call', async () => {
      const sb = fakeSupabase(ROWS);
      await withServer({ supabase: sb }, async (base) => {
        for (const q of ['', 'a', '()', '%25%25']) {
          const r = await get(base, `/api/slim/apps?q=${q}`);
          expect(r.status).to.equal(400);
          expect(r.json.code).to.equal('invalid_query');
          expect(r.headers.get('cache-control')).to.equal('no-store');
        }
        expect((await get(base, '/api/slim/apps')).status).to.equal(400);
        expect(sb.calls).to.have.length(0);
      });
    });

    it('DB failure -> 503 {code:unavailable} with Retry-After and no-store', async () => {
      await withServer({ supabase: fakeSupabase(ROWS, { fail: true }) }, async (base) => {
        const r = await get(base, '/api/slim/apps?q=alpha');
        expect(r.status).to.equal(503);
        expect(r.json.code).to.equal('unavailable');
        expect(r.headers.get('retry-after')).to.equal('60');
        expect(r.headers.get('cache-control')).to.equal('no-store');
      });
    });

    it('slim results are at least 20x smaller than the db-analyses hits they replace', async () => {
      const full = JSON.stringify({ results: ROWS.map(fullHit) }).length;
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const slim = (await get(base, '/api/slim/apps?q=labs&limit=50')).text.length;
        console.log(`      synthetic payload: db-analyses ${full} B -> slim ${slim} B (${(full / slim).toFixed(0)}x smaller)`);
        expect(slim * 20).to.be.lessThan(full);
      });
    });
  });
});
