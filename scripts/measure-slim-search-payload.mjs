#!/usr/bin/env node
// Measures /api/db-analyses vs /api/slim/apps payloads using the REAL slim route
// handler on top of a fake DB built from a saved db-analyses response. No network;
// prints only sizes and counts.
//   node scripts/measure-slim-search-payload.mjs <saved-db-analyses.json>
import express from 'express';
import { readFileSync } from 'node:fs';
import { registerSlimAppRoutes } from '../server/utils/appSlim.js';

const file = process.argv[2];
if (!file) { console.error('usage: measure-slim-search-payload.mjs <saved-db-analyses.json>'); process.exit(1); }
const saved = JSON.parse(readFileSync(file, 'utf8'));
const hits = saved.results;
let ts = Date.parse('2026-11-01T00:00:00Z');
const rows = hits.map((h) => ({
  hash_url: h.metadata.hashUrl, app_title: h.appDetails.title, developer: h.appDetails.developer, platform: h.metadata.platform,
  app_url: h.metadata.appUrl, total_reviews: h.reviewsSummary?.totalReviews, average_rating: h.reviewsSummary?.averageRating, timestamp: (ts -= 3600e3),
}));
const fakeSupabase = {
  from: () => {
    const q = {};
    const chain = {
      select: () => chain, or: () => chain, order: () => chain, range: (a, b) => { q.r = [a, b]; return chain; },
      then: (res, rej) => Promise.resolve({ data: rows.slice(q.r[0], q.r[1] + 1), count: rows.length, error: null }).then(res, rej),
    };
    return chain;
  },
};
const app = express();
registerSlimAppRoutes(app, { supabase: fakeSupabase, logger: { error() {} } });
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const slimBytes = async (limit) => (await (await fetch(`${base}/api/slim/apps?q=photos&limit=${limit}`)).text()).length;
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
const legacyBytes = (n) => JSON.stringify({ results: hits.slice(0, n), pagination: saved.pagination, sorting: saved.sorting, search: 'photos' }).length;

const out = { hitsInSample: hits.length, reviewsInSample: hits.reduce((a, h) => a + (h.appDetails.reviews?.length || 0), 0), perPage: {} };
for (const n of [5, 50]) {
  const l = legacyBytes(n); const s = await slimBytes(n);
  out.perPage[`limit=${n}`] = { legacyBytes: l, slimBytes: s, reduction: `${(l / s).toFixed(0)}x`, slimPerResultBytes: Math.round(s / n) };
}
server.close();
console.log(JSON.stringify(out, null, 2));
const p5 = out.perPage['limit=5']; const p50 = out.perPage['limit=50'];
console.log(`\nfind_cached_app (limit 5): db-analyses ${kb(p5.legacyBytes)} -> slim ${kb(p5.slimBytes)} (${p5.reduction})`);
console.log(`full page (limit 50):      db-analyses ${kb(p50.legacyBytes)} -> slim ${kb(p50.slimBytes)} (${p50.reduction})`);
