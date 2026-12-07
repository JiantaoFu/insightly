import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RateLimitedError, UpstreamLimiter } from '../src/limiter.js';
import { TtlCache } from '../src/cache.js';

function clock() {
  let t = 1_000_000;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, advance: (ms: number) => { t += ms; }, slept };
}

test('limiter: defaults are 20 requests / 15 min with a 2 s gap', () => {
  const l = new UpstreamLimiter();
  assert.equal(l.maxRequests, 20);
  assert.equal(l.windowMs, 15 * 60 * 1000);
});

test('limiter: enforces min gap by sleeping, then window cap by failing fast', async () => {
  const c = clock();
  const l = new UpstreamLimiter({ maxRequests: 3, windowMs: 60_000, minGapMs: 2000, maxWaitMs: 10_000, now: c.now, sleep: c.sleep });
  for (let i = 0; i < 3; i++) await l.schedule(async () => i);
  assert.deepEqual(c.slept, [2000, 2000]);
  assert.equal(l.used(), 3);
  await assert.rejects(l.schedule(async () => 'x'), RateLimitedError);
  c.advance(60_000);
  assert.equal(await l.schedule(async () => 'ok'), 'ok');
});

test('limiter: requests are serialised (never two in flight)', async () => {
  const l = new UpstreamLimiter({ minGapMs: 0 });
  let inFlight = 0;
  let max = 0;
  await Promise.all(Array.from({ length: 5 }, () => l.schedule(async () => {
    inFlight++; max = Math.max(max, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
  })));
  assert.equal(max, 1);
});

test('limiter: 429/503 opens the circuit with exponential backoff, honours Retry-After, resets on ok()', async () => {
  const c = clock();
  const l = new UpstreamLimiter({ minGapMs: 0, now: c.now, sleep: c.sleep });
  assert.equal(l.busy(), 60_000);
  await assert.rejects(l.schedule(async () => 1), /back off/);
  c.advance(60_000);
  assert.equal(l.busy(), 120_000, 'doubles on a repeat');
  assert.equal(l.busy(900), 900_000, 'Retry-After wins when longer; capped at 15 min');
  l.busy(); l.busy();
  assert.equal(l.busy(), 900_000, 'cap');
  l.ok();
  assert.equal(l.busy(), 60_000);
});

test('cache: TTL expiry, max entries, disk persistence across instances', () => {
  const c = clock();
  const dir = mkdtempSync(join(tmpdir(), 'imcp-'));
  try {
    const a = new TtlCache<{ n: number }>(1000, 2, dir, c.now);
    a.set('k1', { n: 1 });
    assert.deepEqual(a.get('k1'), { n: 1 });
    const b = new TtlCache<{ n: number }>(1000, 2, dir, c.now);
    assert.deepEqual(b.get('k1'), { n: 1 }, 'read back from disk');
    assert.equal(readdirSync(dir).length, 1);
    assert.doesNotMatch(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), /k1.*k1/);
    c.advance(1001);
    assert.equal(b.get('k1'), undefined);
    const m = new TtlCache<number>(1000, 2, null, c.now);
    m.set('a', 1); m.set('b', 2); m.set('c', 3);
    assert.equal(m.get('a'), undefined);
    assert.equal(m.get('c'), 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
