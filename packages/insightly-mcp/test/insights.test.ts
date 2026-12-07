import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comparisonInsights, complaintCategories, featureRequests, sentimentTrend, trendObservations, detectorFor } from '../src/insights.js';
import { collectSensitive, LeakDetector } from '../src/sanitize.js';
import { assertNoLeak, fx } from './helpers.js';

const up = fx('app-report.json');
const det = () => detectorFor(up, ['PhotoVault Demo', 'Fixture Labs']);

test('sentimentTrend: distribution, percentages, weekly buckets, improving direction', () => {
  const t = sentimentTrend(up.appDetails.reviews);
  assert.equal(t.reviewsAnalyzed, 40);
  const sum = Object.values(t.ratingDistribution).reduce((a, b) => a + b, 0);
  assert.equal(sum, 40);
  assert.equal(t.granularity, 'week');
  assert.ok(t.buckets.length >= 10);
  assert.equal(t.buckets.reduce((a, b) => a + b.reviewCount, 0), 40);
  assert.equal(t.direction, 'improving');
  assert.ok(t.changeInAvgRating! > 0.3);
  assert.equal(Math.round(t.positivePct + t.neutralPct + t.negativePct), 100);
  assertNoLeak(t, 'trend');
});

test('sentimentTrend: empty / undated input', () => {
  const t = sentimentTrend([]);
  assert.equal(t.reviewsAnalyzed, 0);
  assert.equal(t.direction, 'insufficient_data');
  assert.equal(sentimentTrend([{ score: 5 }, { score: 1 }]).buckets.length, 0);
});

test('complaintCategories: labels kept, quotes/names/verbatim removed', () => {
  const c = complaintCategories(up, det());
  assert.deepEqual(c.map((x) => x.category), ['Sync & Backup Failures', 'Editor Freezes', 'Price Increase', 'Cellular Upload Stalls']);
  assert.match(c[0].summary, /uploads stall/);
  assert.equal(c[1].summary, '', 'verbatim review copy (no quotes) is dropped by the leak detector');
  assert.match(c[2].summary, /^a reviewer complained/);
  assert.ok(c.every((x) => typeof x.approxMentions === 'number'));
  assert.ok(c[0].approxMentions! > 0);
  assertNoLeak(c, 'categories');
});

test('featureRequests: labels, summaries and sub-items', () => {
  const f = featureRequests(up, det());
  assert.deepEqual(f.map((x) => x.feature), ['Private Album Lock', 'Offline Mode', 'Better Export']);
  assert.deepEqual(f[0].subItems, ['Face ID unlock for the locked album.', 'Hide locked albums from search.']);
  assertNoLeak(f, 'features');
});

test('trendObservations: names scrubbed, quotes removed', () => {
  const o = trendObservations(up, det());
  assert.equal(o.length, 2);
  assert.doesNotMatch(JSON.stringify(o), /mtrain42|cash grab/);
  assertNoLeak(o, 'observations');
});

test('comparisonInsights: table, clusters, opportunities, verdict; Raw Review Spotlight skipped', () => {
  const comps = JSON.parse(fx("comparisons.json").results[0].competitors);
  const d = new LeakDetector(collectSensitive(comps), ['PhotoVault Demo', 'SnapShelf Demo']);
  const c = comparisonInsights(fx('comparison-report.json').report, d);
  assert.deepEqual(c.apps.map((a) => a.appTitle), ['PhotoVault Demo', 'SnapShelf Demo']);
  assert.deepEqual(c.apps[0].positiveThemes, ['Fast search', 'Family albums']);
  assert.deepEqual(c.apps[0].negativeThemes, ['Sync failures'], 'a theme that was only a quote is dropped');
  assert.deepEqual(c.painPointClusters.map((p) => [p.category, p.affectedApps]), [
    ['Sync & Backup Reliability', 'Affects both apps'],
    ['Subscription Price Shock', 'Dominant in SnapShelf Demo'],
  ]);
  assert.deepEqual(c.opportunities.map((o) => [o.rank, o.score]), [[1, 640], [2, 140]]);
  assert.match(c.verdict, /reliable, fairly priced backup app/);
  assert.doesNotMatch(JSON.stringify(c), /BerryPilot|Quinlan|unsaved collage/);
  assertNoLeak(c, 'comparison');
});

test('even without raw reviews, quotes are removed from comparison output', () => {
  const c = comparisonInsights(fx('comparison-report.json').report, new LeakDetector({ reviewTexts: [], identifiers: [] }));
  assert.doesNotMatch(JSON.stringify(c), /vacation album never uploaded|old pictures of my dog/);
});
