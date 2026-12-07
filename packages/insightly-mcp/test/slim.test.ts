/** Slim comparison + app-search endpoints, fallback to the legacy ones, and the searchMode=text guarantee. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { InsightlyClient } from '../src/client.js';
import { InsightlyService } from '../src/service.js';
import { UpstreamLimiter } from '../src/limiter.js';
import { comparisonInsights } from '../src/insights.js';
import { LeakDetector, dropAttributedQuotes } from '../src/sanitize.js';
import { C, assertNoLeak, fakeBackend, fx } from './helpers.js';

async function setup(opts: { slim?: boolean } = {}) {
  const be = fakeBackend(opts);
  const client = new InsightlyClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl: be.fetch, limiter: new UpstreamLimiter({ maxRequests: 50, minGapMs: 0 }), log: () => {} });
  const service = new InsightlyService({ client, cacheDir: null });
  const server = createServer({ service });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: 'test-client', version: '1.0.0' });
  await mcp.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp.callTool({ name, arguments: args });
    assertNoLeak(r.structuredContent, name);
    return r.structuredContent as Record<string, unknown>;
  };
  return { be, call, close: () => mcp.close() };
}

test('slim backend: compare_apps is one request to /api/slim/comparisons/:id and nothing legacy', async () => {
  const s = await setup();
  const r = await s.call('compare_apps', { comparisonId: C });
  assert.equal(r.status, 'ok');
  assert.deepEqual((r.apps as { appTitle: string }[]).map((a) => a.appTitle), ['PhotoVault Demo', 'SnapShelf Demo']);
  assert.equal((r.opportunities as unknown[]).length, 2);
  assert.deepEqual(s.be.calls, [`/api/slim/comparisons/${C}`]);
  await s.close();
});

test('slim backend: find_cached_comparison uses the slim list; legacy endpoints are never touched', async () => {
  const s = await setup();
  const r = await s.call('find_cached_comparison', { query: 'snapshelf' });
  assert.equal(r.status, 'ok');
  const row = (r.results as { comparisonId: string; reportUrl: string; comparedAt: string; apps: { appTitle: string; platform: string }[] }[])[0];
  assert.equal(row.comparisonId, C);
  assert.equal(row.reportUrl, `https://insightly.top/shared-competitor-report/${C}`);
  assert.equal(row.comparedAt, '2026-11-04T10:00:00.000Z');
  assert.deepEqual(row.apps.map((a) => a.platform), ['android', 'ios']);
  assert.equal(s.be.calls.length, 1);
  assert.match(s.be.calls[0], /^\/api\/slim\/comparisons\?limit=30/);
  assert.ok(!s.be.calls.some((c) => c.includes('/api/db-comparisons') || c.includes('shared-competitor-report')));
  await s.close();
});

test('slim detail is derived-only even in blind mode: the verdict quote and its attribution are gone', async () => {
  const s = await setup();
  const r = await s.call('compare_apps', { comparisonId: C });
  const verdict = String(r.verdict);
  assert.equal(verdict, 'A reliable, fairly priced backup app can win users from both');
  assert.doesNotMatch(JSON.stringify(r), /BerryPilot|quote removed|zoe_k_1987/);
  await s.close();
});

test('slim response with extra raw-review fields: they are ignored, never forwarded', async () => {
  const s = await setup();
  const raw = fx('app-report.json').appDetails.reviews;
  s.be.override.set('/api/slim/comparisons/:id', () => [200, {
    ...fx('comparison-slim-detail.json'), reviews: raw, appData: { reviews: raw }, userName: 'Quinlan Marsh',
    apps: [{ name: 'PhotoVault Demo', developer: 'Fixture Labs', platform: 'android', url: 'https://play.google.com/store/apps/details?id=a.b', reviews: raw, userName: 'zoe_k_1987' }],
  }]);
  s.be.override.set('/api/slim/comparisons', () => [200, { results: [{ comparisonId: C, comparedAt: '2026-11-04T10:00:00Z', apps: [{ name: 'PhotoVault Demo', reviews: raw, text: raw[0].text }], reviews: raw }] }]);
  assert.equal((await s.call('compare_apps', { comparisonId: C })).status, 'ok');
  assert.equal((await s.call('find_cached_comparison', {})).status, 'ok');
  await s.close();
});

test('old deploy (slim routes 404 as HTML): falls back to the legacy endpoints, same answer', async () => {
  const slim = await setup();
  const old = await setup({ slim: false });
  const a = await slim.call('compare_apps', { comparisonId: C });
  const b = await old.call('compare_apps', { comparisonId: C });
  assert.equal(b.status, 'ok');
  assert.deepEqual(b.apps, a.apps);
  assert.deepEqual(b.opportunities, a.opportunities);
  assert.deepEqual(b.painPointClusters, a.painPointClusters);
  assert.deepEqual(old.be.calls, [
    `/api/slim/comparisons/${C} [slim missing]`,
    '/api/db-comparisons?limit=30&page=1',
    `/api/shared-competitor-report?shareId=${C}`,
  ]);
  const list = await old.call('find_cached_comparison', {});
  assert.equal(list.status, 'ok');
  await slim.close(); await old.close();
});

test('after one 404 the slim endpoints are not probed again (protects production)', async () => {
  const s = await setup({ slim: false });
  await s.call('compare_apps', { comparisonId: C });
  await s.call('find_cached_comparison', {});
  await s.call('compare_apps', { reportIds: ['a'.repeat(32), 'b'.repeat(32)] });
  assert.equal(s.be.calls.filter((c) => c.includes('/api/slim/')).length, 1);
  await s.close();
});

test('slim detail 404 with code not_found is a real "not cached", not a fallback', async () => {
  const s = await setup();
  const r = await s.call('compare_apps', { comparisonId: 'd'.repeat(32) });
  assert.equal(r.status, 'not_cached');
  assert.equal(s.be.calls.length, 1, 'no legacy fallback request');
  await s.close();
});

test('slim 429/503 is rate-limited like any other endpoint (no fallback storm)', async () => {
  const s = await setup();
  s.be.override.set('/api/slim/comparisons/:id', () => [503, { code: 'unavailable' }, { 'retry-after': '60' }]);
  assert.equal((await s.call('compare_apps', { comparisonId: C })).status, 'rate_limited');
  assert.equal((await s.call('find_cached_comparison', {})).status, 'rate_limited');
  assert.equal(s.be.calls.length, 1);
  await s.close();
});

test('payload: slim comparison responses are far smaller than the legacy ones (fixtures)', async () => {
  const slim = await setup();
  await slim.call('find_cached_comparison', {});
  await slim.call('compare_apps', { comparisonId: C });
  const legacy = await setup({ slim: false });
  await legacy.call('find_cached_comparison', {});
  await legacy.call('compare_apps', { comparisonId: C });
  const total = (m: Map<string, number>) => [...m.entries()].filter(([k]) => !k.includes('slim missing')).reduce((a, [, v]) => a + v, 0);
  const slimBytes = total(slim.be.bytes);
  const legacyBytes = total(legacy.be.bytes);
  console.log(`# fixtures payload: legacy ${legacyBytes} B -> slim ${slimBytes} B`);
  assert.ok(slimBytes * 5 < legacyBytes, `${slimBytes} vs ${legacyBytes}`);
  await slim.close(); await legacy.close();
});

// ---------------------------------------------------------------- searchMode ----

test('legacy path: every db-analyses search sends searchMode=text; a backend that would embed otherwise runs 0 embeddings', async () => {
  const s = await setup({ slim: false });
  for (const q of ['PhotoVault', 'snap shelf', 'tinder']) await s.call('find_cached_app', { query: q });
  const searches = s.be.calls.filter((c) => c.startsWith('/api/db-analyses'));
  assert.equal(searches.length, 3);
  for (const c of searches) assert.equal(new URL(`http://x${c}`).searchParams.get('searchMode'), 'text', c);
  assert.equal(s.be.embeddingCalls(), 0);
  await s.close();
});

test('control: the fake backend does count a search without searchMode=text as an embedding call', async () => {
  const be = fakeBackend();
  await be.fetch('http://127.0.0.1:1/api/db-analyses?search=x');
  assert.equal(be.embeddingCalls(), 1);
});

test('legacy path: searchMode cannot be overridden through the query text', async () => {
  const s = await setup({ slim: false });
  await s.call('find_cached_app', { query: 'x&searchMode=auto' });
  const u = new URL(`http://x${s.be.calls.find((c) => c.startsWith('/api/db-analyses'))}`);
  assert.deepEqual(u.searchParams.getAll('searchMode'), ['text']);
  await s.close();
});

// ----------------------------------------------------------------- sanitizer ----

test('dropAttributedQuotes removes the clause around a removed quote', () => {
  assert.equal(dropAttributedQuotes('Users say uploads stall. As one reviewer put it, [quote removed].'), 'Users say uploads stall.');
  assert.equal(dropAttributedQuotes('A fine app; as BerryPilot said, [quote removed].'), 'A fine app');
  assert.equal(dropAttributedQuotes('[quote removed]'), '');
  assert.equal(dropAttributedQuotes('No quotes here, honestly.'), 'No quotes here, honestly.');
});

test('blind detector (no raw reviews): comparison markdown with attributed quotes and quote-only cells', () => {
  const md = '# Summary Table\n| App | Overall Sentiment | Key Positive Themes | Key Negative Themes |\n| --- | --- | --- | --- |\n| **X** | Mixed | • Fast | • "the sync stopped working after the last update and my vacation album never uploaded" |\n\n# Conclusion\n### One-Sentence Verdict:\nShip fixes; as Mx_Fan9 wrote, "this app deleted all my photos last night".';
  const c = comparisonInsights(md, new LeakDetector({ reviewTexts: [], identifiers: [] }, ['X']));
  assert.deepEqual(c.apps[0].negativeThemes, []);
  assert.equal(c.verdict, 'Ship fixes');
});

// ------------------------------------------------------------- slim app search ----

test('slim app search: find_cached_app is ONE request to /api/slim/apps; db-analyses is never called', async () => {
  const s = await setup();
  const r = await s.call('find_cached_app', { query: 'PhotoVault' });
  assert.equal(r.status, 'ok');
  assert.equal(r.source, 'insightly');
  const hit = (r.results as Record<string, unknown>[])[0];
  assert.deepEqual(Object.keys(hit).sort(), ['analyzedAt', 'appTitle', 'averageRating', 'developer', 'platform', 'reportId', 'reportUrl', 'reviewsAnalyzed', 'storeUrl']);
  assert.equal(hit.reportId, 'a'.repeat(32));
  assert.equal(hit.reportUrl, `https://insightly.top/shared-app-report/${'a'.repeat(32)}`);
  assert.equal(hit.storeUrl, 'https://play.google.com/store/apps/details?id=com.fixture.photovault');
  assert.equal(hit.averageRating, 2.6);
  assert.equal(hit.reviewsAnalyzed, 40);
  assert.equal(s.be.calls.length, 1);
  assert.match(s.be.calls[0], /^\/api\/slim\/apps\?q=PhotoVault&limit=5&page=1$/);
  assert.equal(s.be.embeddingCalls(), 0);
  await s.close();
});

test('slim app search: platform filter stays client-side; results are cached', async () => {
  const s = await setup();
  const ios = await s.call('find_cached_app', { query: 'demo', platform: 'ios' });
  assert.deepEqual((ios.results as { appTitle: string }[]).map((x) => x.appTitle), ['SnapShelf Demo']);
  const android = await s.call('find_cached_app', { query: 'demo', platform: 'android' });
  assert.deepEqual((android.results as { appTitle: string }[]).map((x) => x.appTitle), ['PhotoVault Demo']);
  assert.equal(android.source, 'cache');
  assert.equal(s.be.calls.length, 1);
  const none = await s.call('find_cached_app', { query: 'demo', platform: 'ios', limit: 5 });
  assert.equal(none.status, 'ok');
  await s.close();
});

test('slim app search: no match is not_cached (200 + [] from the backend), not a fallback', async () => {
  const s = await setup();
  const r = await s.call('find_cached_app', { query: 'zzzzz nothing' });
  assert.equal(r.status, 'not_cached');
  assert.equal(s.be.calls.length, 1);
  await s.close();
});

test('slim app search: extra raw-review fields in the response are ignored, never forwarded', async () => {
  const s = await setup();
  const raw = fx('app-report.json').appDetails.reviews;
  s.be.override.set('/api/slim/apps', () => [200, { results: [{
    reportId: 'a'.repeat(32), appTitle: 'PhotoVault Demo', developer: 'Fixture Labs', platform: 'android', storeUrl: 'https://play.google.com/store/apps/details?id=a.b',
    averageRating: 3, reviewsAnalyzed: 4, analyzedAt: '2026-11-03T00:00:00Z', reviews: raw, appDetails: { reviews: raw }, userName: 'zoe_k_1987', text: raw[0].text,
  }] }]);
  const r = await s.call('find_cached_app', { query: 'photovault' });
  assert.equal(r.status, 'ok');
  assert.equal((r.results as unknown[]).length, 1);
  await s.close();
});

test('slim app search: backend 400 invalid_query -> invalid_input', async () => {
  const s = await setup();
  s.be.override.set('/api/slim/apps', () => [400, { error: 'q must contain at least 2 letters or digits', code: 'invalid_query' }]);
  assert.equal((await s.call('find_cached_app', { query: 'PhotoVault' })).status, 'invalid_input');
  await s.close();
});

test('old deploy (slim apps route 404s as HTML): falls back to db-analyses with searchMode=text and the same rows', async () => {
  const slim = await setup();
  const old = await setup({ slim: false });
  const a = await slim.call('find_cached_app', { query: 'PhotoVault' });
  const b = await old.call('find_cached_app', { query: 'PhotoVault' });
  assert.equal(b.status, 'ok');
  const pick = (r: Record<string, unknown>) => (r.results as Record<string, unknown>[]).map((x) => ({ id: x.reportId, t: x.appTitle, d: x.developer, p: x.platform, u: x.storeUrl, n: x.reviewsAnalyzed }));
  // the fixture legacy handler ignores the search term and returns every report; the slim one filters, so compare the shared ids
  const ids = new Set(pick(a).map((x) => x.id));
  assert.ok(ids.size > 0);
  assert.deepEqual(pick(b).filter((x) => ids.has(x.id)), pick(a));
  assert.equal(old.be.calls.length, 2);
  assert.match(old.be.calls[0], /^\/api\/slim\/apps\?q=PhotoVault.* \[slim missing\]$/);
  assert.match(old.be.calls[1], /^\/api\/db-analyses\?search=PhotoVault&limit=5&page=1&searchMode=text$/);
  assert.equal(old.be.embeddingCalls(), 0);
  await slim.close(); await old.close();
});

test('fallback keeps client-side filtering and probes the slim app route only once per hour', async () => {
  const s = await setup({ slim: false });
  const ios = await s.call('find_cached_app', { query: 'demo', platform: 'ios' });
  assert.deepEqual((ios.results as { appTitle: string }[]).map((x) => x.appTitle), ['SnapShelf Demo']);
  await s.call('find_cached_app', { query: 'photo' });
  await s.call('find_cached_app', { query: 'shelf' });
  assert.equal(s.be.calls.filter((c) => c.includes('/api/slim/apps')).length, 1);
  assert.equal(s.be.calls.filter((c) => c.startsWith('/api/db-analyses')).length, 3);
  await s.close();
});

test('apps and comparisons are probed independently (a deploy may have one but not the other)', async () => {
  const s = await setup();
  s.be.override.set('/api/slim/apps', () => [404, '<html>Cannot GET</html>']);
  const r = await s.call('find_cached_app', { query: 'PhotoVault' });
  assert.equal(r.status, 'ok', 'fell back to db-analyses');
  const c = await s.call('find_cached_comparison', {});
  assert.equal(c.status, 'ok');
  assert.ok(s.be.calls.some((x) => x.startsWith('/api/slim/comparisons?')), 'comparisons still use their slim route');
  assert.ok(!s.be.calls.some((x) => x.startsWith('/api/db-comparisons')));
  await s.close();
});

test('slim app search 429/503 trips the circuit breaker; no fallback request is sent', async () => {
  const s = await setup();
  s.be.override.set('/api/slim/apps', () => [429, { error: 'Too many requests' }, { 'retry-after': '120' }]);
  assert.equal((await s.call('find_cached_app', { query: 'PhotoVault' })).status, 'rate_limited');
  assert.equal((await s.call('find_cached_app', { query: 'other thing' })).status, 'rate_limited');
  assert.equal((await s.call('get_sentiment_trend', { reportId: 'a'.repeat(32) })).status, 'rate_limited');
  assert.equal(s.be.calls.length, 1);
  await s.close();
});

test('payload: slim search vs legacy search on fixtures', async () => {
  const slim = await setup();
  await slim.call('find_cached_app', { query: 'demo' });
  const legacy = await setup({ slim: false });
  await legacy.call('find_cached_app', { query: 'demo' });
  const sb = slim.be.bytes.get('/api/slim/apps') ?? 0;
  const lb = legacy.be.bytes.get('/api/db-analyses') ?? 0;
  console.log(`# fixtures payload (find_cached_app): legacy ${lb} B -> slim ${sb} B`);
  assert.ok(sb * 10 < lb, `${sb} vs ${lb}`);
  await slim.close(); await legacy.close();
});
