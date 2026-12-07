import http from 'node:http';
import express from 'express';
import {
  slimComparisonRow, slimComparisonDetail, stripRawReviewSections, registerSlimComparisonRoutes,
  SLIM_LIST_CACHE_CONTROL, SLIM_DETAIL_CACHE_CONTROL,
} from '../utils/comparisonSlim.js';

// ---- synthetic data (fake apps, fake reviewers) ------------------------------
const hex = (n) => n.toString(16).padStart(32, '0');
const T0 = Date.parse('2026-11-01T00:00:00Z');
const mkReviews = (tag) => Array.from({ length: 50 }, (_, i) => ({
  id: `${tag}-rev-${i}`,
  userName: `Fake Reviewer ${tag} ${i}`,
  userUrl: `https://example.invalid/u/${tag}/${i}`,
  title: `Synthetic title ${i}`,
  text: `Synthetic review body number ${i} for ${tag} with enough words to look like a real review of the app`,
  score: 1 + (i % 5),
  timestamp: new Date(T0 + i * 86400e3).toISOString(),
}));
const competitor = (name, platform, tag) => ({
  url: platform === 'ios' ? `https://apps.apple.com/us/app/${tag}/id${tag.length}` : `https://play.google.com/store/apps/details?id=fake.${tag}`,
  name, developer: `${name} Inc`, platform, description: 'long description '.repeat(30),
  appData: { reviews: { reviews: mkReviews(tag), averageRating: 3.1 }, details: { blob: 'x'.repeat(2000) } },
});
const ROWS = [1, 2, 3].map((n) => ({
  hash_url: hex(n),
  timestamp: new Date(T0 + n * 3600e3).toISOString(),
  urls: ['u1', 'u2'],
  competitors: JSON.stringify([competitor(`Alpha ${n}`, 'android', `alpha${n}`), competitor(`Beta ${n}`, 'ios', `beta${n}`)]),
  final_report: [
    '# Summary Table (Concise Overview)', '| App | Overall Sentiment |', '| --- | --- |', `| **Alpha ${n}** | Mixed |`, '',
    '# Raw Review Spotlight', '> "Synthetic review body number 3 for alpha1 with enough words" — Fake Reviewer alpha1 3', '### Sub of spotlight', 'verbatim', '',
    '# Cross-App Pain Point Clustering', '#### 1. Sync (Affects both apps)', '',
    '## 2b. Raw Review Spotlight', '- "another quote here that is long enough" — Someone', '',
    '# Conclusion', '### One-Sentence Verdict:', 'Fix sync.',
  ].join('\n'),
}));

function fakeSupabase(rows, { fail = false } = {}) {
  const calls = [];
  const from = (table) => {
    const q = { table, cols: null, filters: {}, range: null };
    const chain = {
      select(cols) { q.cols = cols; return chain; },
      order() { return chain; },
      range(a, b) { q.range = [a, b]; return chain; },
      eq(k, v) { q.filters[k] = v; return chain; },
      async maybeSingle() { calls.push(q); if (fail) return { data: null, error: new Error('db down') }; return { data: rows.find((r) => r.hash_url === q.filters.hash_url) ?? null, error: null }; },
      then(res, rej) {
        calls.push(q);
        if (fail) return Promise.resolve({ data: null, error: new Error('db down') }).then(res, rej);
        const [a, b] = q.range ?? [0, rows.length - 1];
        return Promise.resolve({ data: rows.slice(a, b + 1), count: rows.length, error: null }).then(res, rej);
      },
    };
    return chain;
  };
  return { from, calls };
}

async function withServer(deps, fn) {
  const app = express();
  registerSlimComparisonRoutes(app, { logger: { error() {} }, expirationMs: 24 * 3600e3 * 365, now: () => T0 + 10 * 86400e3, ...deps });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}
const get = async (base, path) => { const r = await fetch(base + path); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not json */ } return { status: r.status, headers: r.headers, text: t, json: j }; };

const FORBIDDEN = /"(reviews|appData|userName|userUrl|text|title|score|details|description|urls|final_report|competitors)"\s*:/;

describe('comparisonSlim', () => {
  it('slimComparisonRow keeps only id, date and app identity', () => {
    const r = slimComparisonRow(ROWS[0]);
    expect(r).to.deep.equal({
      comparisonId: hex(1),
      comparedAt: ROWS[0].timestamp,
      apps: [
        { name: 'Alpha 1', developer: 'Alpha 1 Inc', platform: 'android', url: 'https://play.google.com/store/apps/details?id=fake.alpha1' },
        { name: 'Beta 1', developer: 'Beta 1 Inc', platform: 'ios', url: 'https://apps.apple.com/us/app/beta1/id5' },
      ],
    });
    expect(slimComparisonRow({ hash_url: '../x' })).to.equal(null);
    expect(slimComparisonRow({ hash_url: hex(1), competitors: 'not json' }).apps).to.deep.equal([]);
  });

  it('stripRawReviewSections removes spotlight sections at any level, with their subsections', () => {
    const out = stripRawReviewSections(ROWS[0].final_report);
    expect(out).to.not.match(/Spotlight|verbatim|another quote|Fake Reviewer/i);
    expect(out).to.include('# Cross-App Pain Point Clustering');
    expect(out).to.include('#### 1. Sync (Affects both apps)');
    expect(out).to.include('Fix sync.');
  });

  it('slimComparisonDetail has report markdown but no review fields', () => {
    const d = slimComparisonDetail(ROWS[0], ROWS[0].final_report);
    expect(Object.keys(d).sort()).to.deep.equal(['apps', 'comparedAt', 'comparisonId', 'report']);
  });

  describe('GET /api/slim/comparisons', () => {
    it('returns a paginated summary list without raw reviews or appData, with cache headers', async () => {
      const sb = fakeSupabase(ROWS);
      await withServer({ supabase: sb }, async (base) => {
        const r = await get(base, '/api/slim/comparisons?limit=2&page=1');
        expect(r.status).to.equal(200);
        expect(r.headers.get('cache-control')).to.equal(SLIM_LIST_CACHE_CONTROL);
        expect(r.headers.get('etag')).to.be.a('string');
        expect(r.json.results).to.have.length(2);
        expect(r.json.pagination).to.deep.equal({ total: 3, page: 1, limit: 2, hasMore: true });
        expect(r.text).to.not.match(FORBIDDEN);
        expect(r.text).to.not.match(/Fake Reviewer|Synthetic review body|rev-\d/);
        // fetch() hides 304s, so use http for the conditional request
        const status = await new Promise((resolve) => http.get(base + '/api/slim/comparisons?limit=2&page=1', { headers: { 'if-none-match': r.headers.get('etag') } }, (res) => { res.resume(); resolve(res.statusCode); }));
        expect(status).to.equal(304);
      });
    });

    it('selects only the columns it needs and serves repeats from a 5-minute memory cache', async () => {
      const sb = fakeSupabase(ROWS);
      let t = T0;
      await withServer({ supabase: sb, now: () => t }, async (base) => {
        await get(base, '/api/slim/comparisons');
        await get(base, '/api/slim/comparisons');
        expect(sb.calls).to.have.length(1);
        expect(sb.calls[0].cols).to.equal('hash_url, timestamp, competitors');
        t += 6 * 60 * 1000;
        await get(base, '/api/slim/comparisons');
        expect(sb.calls).to.have.length(2);
      });
    });

    it('clamps limit to 50 and tolerates junk paging params', async () => {
      const sb = fakeSupabase(ROWS);
      await withServer({ supabase: sb }, async (base) => {
        const r = await get(base, '/api/slim/comparisons?limit=9999&page=-3');
        expect(r.json.pagination.limit).to.equal(50);
        expect(r.json.pagination.page).to.equal(1);
      });
    });

    it('DB failure -> 503 with code unavailable, Retry-After, no-store', async () => {
      await withServer({ supabase: fakeSupabase(ROWS, { fail: true }) }, async (base) => {
        const r = await get(base, '/api/slim/comparisons');
        expect(r.status).to.equal(503);
        expect(r.json.code).to.equal('unavailable');
        expect(r.headers.get('retry-after')).to.equal('60');
        expect(r.headers.get('cache-control')).to.equal('no-store');
      });
    });
  });

  describe('GET /api/slim/comparisons/:id', () => {
    it('returns derived detail only (report markdown minus spotlight), cacheable', async () => {
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const r = await get(base, `/api/slim/comparisons/${hex(2)}`);
        expect(r.status).to.equal(200);
        expect(r.headers.get('cache-control')).to.equal(SLIM_DETAIL_CACHE_CONTROL);
        expect(Object.keys(r.json).sort()).to.deep.equal(['apps', 'comparedAt', 'comparisonId', 'report']);
        expect(r.json.comparisonId).to.equal(hex(2));
        expect(r.json.report).to.include('Fix sync.');
        expect(r.text).to.not.match(FORBIDDEN);
        expect(r.text).to.not.match(/Spotlight|Fake Reviewer|Synthetic review body/);
      });
    });

    it('uses the in-memory comparison cache before the DB', async () => {
      const sb = fakeSupabase([]);
      const cache = new Map([[hex(9), { timestamp: ROWS[0].timestamp, competitors: JSON.parse(ROWS[0].competitors), finalReport: ROWS[0].final_report }]]);
      await withServer({ supabase: sb, comparisonCache: cache }, async (base) => {
        const r = await get(base, `/api/slim/comparisons/${hex(9)}`);
        expect(r.status).to.equal(200);
        expect(r.json.apps).to.have.length(2);
        expect(sb.calls).to.have.length(0);
      });
    });

    it('unknown / malformed id -> 404 JSON with code not_found (distinguishable from a missing route)', async () => {
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        for (const id of [hex(77), 'nope', '..%2F..%2Fetc']) {
          const r = await get(base, `/api/slim/comparisons/${id}`);
          expect(r.status).to.equal(404);
          expect(r.json.code).to.equal('not_found');
          expect(r.headers.get('cache-control')).to.equal('no-store');
        }
      });
    });

    it('expired -> 410, DB error -> 503', async () => {
      await withServer({ supabase: fakeSupabase(ROWS), expirationMs: 1000 }, async (base) => {
        expect((await get(base, `/api/slim/comparisons/${hex(1)}`)).status).to.equal(410);
      });
      await withServer({ supabase: fakeSupabase(ROWS, { fail: true }) }, async (base) => {
        const r = await get(base, `/api/slim/comparisons/${hex(1)}`);
        expect(r.status).to.equal(503);
        expect(r.headers.get('retry-after')).to.equal('60');
      });
    });
  });

  describe('payload size', () => {
    it('slim list is at least 20x smaller than the full db-comparisons rows', async () => {
      const full = JSON.stringify({ results: ROWS.map((r) => ({ shareLink: 'x', competitors: r.competitors, urls: r.urls, comparisonDate: 'x', metadata: { hashUrl: r.hash_url, timestamp: r.timestamp } })) }).length;
      await withServer({ supabase: fakeSupabase(ROWS) }, async (base) => {
        const slim = (await get(base, '/api/slim/comparisons')).text.length;
        console.log(`      synthetic payload: full ${full} B -> slim list ${slim} B (${(full / slim).toFixed(0)}x smaller)`);
        expect(slim * 20).to.be.lessThan(full);
      });
    });
  });
});
