#!/usr/bin/env node
// Measures legacy vs slim comparison payloads using the REAL route handlers
// (server/utils/comparisonSlim.js) on top of a fake DB fed from saved samples.
// Nothing is sent over the network and nothing from the samples is printed
// except sizes and app names.
//   node scripts/measure-comparison-payload.mjs <samples-dir>
// <samples-dir> needs comps.json (a saved /api/db-comparisons response) and
// optionally comp1.json (a saved /api/shared-competitor-report response for the
// first comparison in comps.json).
import express from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { registerSlimComparisonRoutes } from '../server/utils/comparisonSlim.js';

const dir = process.argv[2];
if (!dir) { console.error('usage: measure-comparison-payload.mjs <samples-dir>'); process.exit(1); }
const comps = JSON.parse(readFileSync(join(dir, 'comps.json'), 'utf8'));
const reportFile = join(dir, 'comp1.json');
const report1 = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')).report : '';

const rows = comps.results.map((r, i) => ({
  hash_url: r.metadata.hashUrl, timestamp: r.metadata.timestamp, competitors: r.competitors, urls: r.urls,
  final_report: i === 0 ? report1 : `# Summary Table (Concise Overview)\n\n# Conclusion\n### One-Sentence Verdict:\n(sample report not saved)`,
}));
const fakeSupabase = {
  from: () => {
    const q = { eq: {}, range: null };
    const chain = {
      select: () => chain, order: () => chain, range: (a, b) => { q.range = [a, b]; return chain; },
      eq: (k, v) => { q.eq[k] = v; return chain; },
      maybeSingle: async () => ({ data: rows.find((r) => r.hash_url === q.eq.hash_url) ?? null, error: null }),
      then: (res, rej) => Promise.resolve({ data: rows, count: comps.pagination?.total ?? rows.length, error: null }).then(res, rej),
    };
    return chain;
  },
};
const app = express();
registerSlimComparisonRoutes(app, { supabase: fakeSupabase, expirationMs: 1e15, logger: { error() {} } });
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const size = async (p) => { const r = await fetch(base + p); return { status: r.status, bytes: (await r.text()).length, cc: r.headers.get('cache-control') }; };

const legacyListBytes = JSON.stringify({ results: comps.results, pagination: comps.pagination, sorting: comps.sorting }).length;
const legacyReportBytes = JSON.stringify({ report: report1 }).length;
const slimList = await size('/api/slim/comparisons?limit=30');
const slimDetail = await size(`/api/slim/comparisons/${rows[0].hash_url}`);
server.close();

const n = rows.length;
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
const out = {
  comparisonsInSample: n,
  apps: rows.flatMap((r) => JSON.parse(r.competitors).map((c) => c.name)),
  legacy: { dbComparisonsListBytes: legacyListBytes, perComparisonBytes: Math.round(legacyListBytes / n), sharedCompetitorReportBytes: legacyReportBytes },
  slim: { listBytes: slimList.bytes, listCacheControl: slimList.cc, detailBytes: slimDetail.bytes, detailCacheControl: slimDetail.cc },
  mcpFlow: {
    find_cached_comparison: { legacyBytes: legacyListBytes, slimBytes: slimList.bytes, reduction: `${(legacyListBytes / slimList.bytes).toFixed(0)}x` },
    compare_apps_by_id: { legacyBytes: legacyListBytes + legacyReportBytes, slimBytes: slimDetail.bytes, reduction: `${((legacyListBytes + legacyReportBytes) / slimDetail.bytes).toFixed(0)}x`, legacyRequests: 2, slimRequests: 1 },
  },
  projection24Comparisons: { legacyListBytesApprox: Math.round((legacyListBytes / n) * 24), slimListBytesApprox: Math.round((slimList.bytes / n) * 24) },
};
console.log(JSON.stringify(out, null, 2));
console.log(`\nlist (${n} comparisons): legacy ${kb(legacyListBytes)} -> slim ${kb(slimList.bytes)} (${(legacyListBytes / slimList.bytes).toFixed(0)}x)`);
console.log(`compare_apps by id: legacy ${kb(legacyListBytes + legacyReportBytes)} in 2 requests -> slim ${kb(slimDetail.bytes)} in 1 request`);
console.log(`projected for all 24 comparisons: legacy list ~${kb(out.projection24Comparisons.legacyListBytesApprox)} -> slim list ~${kb(out.projection24Comparisons.slimListBytesApprox)}`);
