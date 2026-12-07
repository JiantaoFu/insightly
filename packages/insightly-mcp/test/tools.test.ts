/**
 * End-to-end: a real MCP client talks to the server over an in-memory
 * transport; the backend is a fake fetch serving leak-bait fixtures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { InsightlyClient } from '../src/client.js';
import { InsightlyService } from '../src/service.js';
import { UpstreamLimiter } from '../src/limiter.js';
import { A, B, C, assertNoLeak, fakeBackend, FakeBackend } from './helpers.js';

async function setup(opts: { maxRequests?: number; slim?: boolean } = {}) {
  const be: FakeBackend = fakeBackend({ slim: opts.slim });
  const limiter = new UpstreamLimiter({ maxRequests: opts.maxRequests ?? 50, minGapMs: 0 });
  const client = new InsightlyClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl: be.fetch, limiter, log: () => {} });
  const service = new InsightlyService({ client, cacheDir: null });
  const calls: string[] = [];
  const server = createServer({ service, onCall: (t, c) => calls.push(`${t}:${c}`) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: 'test-client', version: '1.0.0' });
  await mcp.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp.callTool({ name, arguments: args });
    const sc = r.structuredContent as Record<string, unknown>;
    assert.deepEqual(JSON.parse((r.content as { text: string }[])[0].text), sc, 'text and structured content agree');
    // MCP's own envelope uses content[].text; check the payload it carries and the structured copy.
    assertNoLeak(sc, `${name}(${JSON.stringify(args)})`);
    assertNoLeak({ payload: (r.content as { text: string }[]).map((c) => c.text).join('\n') }, `${name} text`);
    return sc;
  };
  return { be, mcp, call, calls, client, close: () => mcp.close() };
}

test('tools/list: 6 read-only tools with input and output schemas', async () => {
  const s = await setup();
  const { tools } = await s.mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['compare_apps', 'find_cached_app', 'find_cached_comparison', 'get_complaint_categories', 'get_feature_requests', 'get_sentiment_trend']);
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, true, t.name);
    assert.equal(t.annotations?.destructiveHint, false, t.name);
    assert.ok(t.outputSchema, `${t.name} has an output schema`);
  }
  await s.close();
});

test('every tool on leak-bait fixtures returns derived data only', async () => {
  const s = await setup();
  const find = await s.call('find_cached_app', { query: 'PhotoVault' });
  assert.equal(find.status, 'ok');
  const results = find.results as { reportId: string; reportUrl: string; appTitle: string; reviewsAnalyzed: number }[];
  assert.equal(results[0].reportId, A);
  assert.equal(results[0].reportUrl, `https://insightly.top/shared-app-report/${A}`);

  const trend = await s.call('get_sentiment_trend', { reportId: A });
  assert.equal(trend.status, 'ok');
  assert.equal((trend.trend as { direction: string }).direction, 'improving');
  assert.equal(trend.reportUrl, `https://insightly.top/shared-app-report/${A}`);

  const cats = await s.call('get_complaint_categories', { storeUrl: 'https://play.google.com/store/apps/details?id=com.fixture.photovault&hl=en' });
  assert.equal(cats.status, 'ok');
  assert.equal((cats.categories as unknown[]).length, 4);

  const feats = await s.call('get_feature_requests', { reportId: A, limit: 2 });
  assert.equal((feats.featureRequests as unknown[]).length, 2);

  const fc = await s.call('find_cached_comparison', { query: 'snapshelf' });
  assert.equal(fc.status, 'ok');
  assert.equal((fc.results as { comparisonId: string }[])[0].comparisonId, C);

  const cmp = await s.call('compare_apps', { comparisonId: C });
  assert.equal(cmp.status, 'ok');
  assert.equal((cmp.opportunities as unknown[]).length, 2);
  assert.deepEqual((cmp.apps as { appTitle: string }[]).map((a) => a.appTitle), ['PhotoVault Demo', 'SnapShelf Demo'], 'app rows survive a review titled with the app name');

  const side = await s.call('compare_apps', { reportIds: [A, B] });
  assert.equal((side.perApp as unknown[]).length, 2);
  assert.deepEqual(s.calls.map((c) => c.split(':')[1])[0], 'test-client', 'calling client is recorded');
  await s.close();
});

test('uncached app: not_cached, and no generation/scraping endpoint is ever requested', async () => {
  const s = await setup();
  const r = await s.call('get_sentiment_trend', { storeUrl: 'https://apps.apple.com/us/app/unknown-app/id999999999' });
  assert.equal(r.status, 'not_cached');
  assert.match(String(r.message), /never starts new analyses/);
  const r2 = await s.call('get_feature_requests', { reportId: 'f'.repeat(32) });
  assert.equal(r2.status, 'not_cached');
  for (const c of s.be.calls) assert.doesNotMatch(c, /analyze|search-apps|compare-competitors|generate/);
  await s.close();
});

test('invalid input never reaches the backend', async () => {
  const s = await setup();
  // Rejected either by the input schema (MCP error result) or by the service (status invalid_input).
  for (const [name, args] of [
    ['get_sentiment_trend', { reportId: '../../etc/passwd' }],
    ['get_sentiment_trend', { storeUrl: 'https://evil.example/app' }],
    ['get_sentiment_trend', {}],
    ['compare_apps', { reportIds: [A] }],
    ['find_cached_app', { query: '()' }],
  ] as const) {
    const r = await s.mcp.callTool({ name, arguments: args as Record<string, unknown> });
    const sc = r.structuredContent as { status?: string } | undefined;
    assert.ok(r.isError || sc?.status === 'invalid_input', `${name} ${JSON.stringify(args)} rejected`);
  }
  assert.equal(s.be.calls.length, 0);
  await s.close();
});

test('search query is sanitised before it reaches the PostgREST filter (slim and legacy path)', async () => {
  for (const [slim, path, param] of [[true, '/api/slim/apps', 'q'], [false, '/api/db-analyses', 'search']] as const) {
    const s = await setup({ slim });
    await s.call('find_cached_app', { query: 'tinder),id.gt.0,(app_title' });
    const url = new URL(`http://x${s.be.calls.find((c) => c.startsWith(path))}`);
    const q = url.searchParams.get(param);
    assert.equal(q, 'tinder id.gt.0 app title');
    assert.ok(!/[(),]/.test(q!));
    await s.close();
  }
});

test('cache first: repeated calls do not hit the backend again', async () => {
  const s = await setup();
  await s.call('get_sentiment_trend', { reportId: A });
  await s.call('get_complaint_categories', { reportId: A });
  await s.call('get_feature_requests', { reportId: A });
  const again = await s.call('get_sentiment_trend', { reportId: A });
  assert.equal(again.source, 'cache');
  assert.equal(s.be.calls.length, 1);
  await s.close();
});

test('429 from backend: rate_limited, and the circuit stops further upstream calls', async () => {
  const s = await setup();
  s.be.override.set('/api/shared-app-report', () => [429, { error: 'Too many requests' }, { 'retry-after': '120' }]);
  const r = await s.call('get_sentiment_trend', { reportId: A });
  assert.equal(r.status, 'rate_limited');
  const n = s.be.calls.length;
  const r2 = await s.call('get_sentiment_trend', { reportId: B });
  assert.equal(r2.status, 'rate_limited');
  assert.equal(s.be.calls.length, n, 'no request sent while the circuit is open');
  await s.close();
});

test('503 from backend is treated like 429 (slim and legacy search)', async () => {
  const s = await setup();
  s.be.override.set('/api/slim/apps', () => [503, { code: 'unavailable' }, { 'retry-after': '60' }]);
  assert.equal((await s.call('find_cached_app', { query: 'PhotoVault' })).status, 'rate_limited');
  await s.close();
  const l = await setup({ slim: false });
  l.be.override.set('/api/db-analyses', () => [503, 'Service Unavailable']);
  assert.equal((await l.call('find_cached_app', { query: 'PhotoVault' })).status, 'rate_limited');
  await l.close();
});

test('client-side cap: requests beyond the window budget are refused without calling upstream', async () => {
  const s = await setup({ maxRequests: 2 });
  await s.call('get_sentiment_trend', { reportId: A });
  await s.call('get_sentiment_trend', { reportId: B });
  const r = await s.call('find_cached_app', { query: 'other' });
  assert.equal(r.status, 'rate_limited');
  assert.equal(s.be.calls.length, 2);
  await s.close();
});

test('fail-closed: a report whose structure defeats the parsers is blocked, not returned', async () => {
  const s = await setup();
  // Pain-point label is itself a verbatim review sentence, too long to be a label, unquoted.
  s.be.override.set('/api/shared-app-report', () => {
    const base = { appDetails: { title: 'X', developer: 'Y', platform: 'android', url: 'https://play.google.com/store/apps/details?id=x.y', reviews: [{ id: 'r1', userName: 'Secret Person', text: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet', score: 1, timestamp: '2026-10-01T00:00:00Z' }] },
      report: '# Key User Pain Points\n1. **alpha bravo charlie delta echo foxtrot golf:** Secret Person said it.\n\n# Frequently Requested Features\n- **Secret Person wants**: alpha bravo charlie delta echo foxtrot golf hotel' };
    return [200, base];
  });
  const r = await s.mcp.callTool({ name: 'get_complaint_categories', arguments: { reportId: A } });
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, /Secret Person|alpha bravo charlie delta echo foxtrot/);
  await s.close();
});
