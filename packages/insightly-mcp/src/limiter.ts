/**
 * Client-side protection for the shared production backend (Render's limit
 * is 100 req / IP / 15 min, and report pages on insightly.top 503 when the
 * backend is overloaded — see the 2026-12-06 17:59 PT incident).
 *
 * - Sliding window: at most `maxRequests` upstream calls per `windowMs`
 *   (default 20 / 15 min, far under the backend limit).
 * - One request in flight at a time, with `minGapMs` between requests.
 * - Circuit breaker: any 429/503 pauses ALL upstream calls for
 *   max(Retry-After, base) and doubles the pause on repeats (cap 15 min).
 * - Never sleeps long inside a tool call: if the next slot is more than
 *   `maxWaitMs` away, the call fails fast with RateLimitedError.
 */

export class RateLimitedError extends Error {
  constructor(public readonly retryAfterSec: number, reason: string) {
    super(`${reason}; retry in ~${retryAfterSec}s`);
    this.name = 'RateLimitedError';
  }
}

export interface LimiterOptions {
  maxRequests?: number;
  windowMs?: number;
  minGapMs?: number;
  maxWaitMs?: number;
  basePauseMs?: number;
  maxPauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class UpstreamLimiter {
  readonly maxRequests: number;
  readonly windowMs: number;
  private readonly minGapMs: number;
  private readonly maxWaitMs: number;
  private readonly basePauseMs: number;
  private readonly maxPauseMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private stamps: number[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private pausedUntil = 0;
  private consecutiveBusy = 0;

  constructor(o: LimiterOptions = {}) {
    this.maxRequests = o.maxRequests ?? 20;
    this.windowMs = o.windowMs ?? 15 * 60 * 1000;
    this.minGapMs = o.minGapMs ?? 2000;
    this.maxWaitMs = o.maxWaitMs ?? 10000;
    this.basePauseMs = o.basePauseMs ?? 60000;
    this.maxPauseMs = o.maxPauseMs ?? 15 * 60 * 1000;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Requests made in the current window (for status/logging). */
  used(): number {
    const t = this.now();
    this.stamps = this.stamps.filter((s) => t - s < this.windowMs);
    return this.stamps.length;
  }

  /** Run `fn` (one upstream HTTP call) under the limits. Serialised. */
  schedule<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      let t = this.now();
      if (t < this.pausedUntil) {
        throw new RateLimitedError(Math.ceil((this.pausedUntil - t) / 1000), 'Insightly backend asked us to back off (429/503)');
      }
      this.used();
      let wait = 0;
      if (this.stamps.length >= this.maxRequests) wait = this.stamps[0] + this.windowMs - t;
      const last = this.stamps[this.stamps.length - 1];
      if (last !== undefined) wait = Math.max(wait, last + this.minGapMs - t);
      if (wait > this.maxWaitMs) {
        throw new RateLimitedError(Math.ceil(wait / 1000), `client-side limit of ${this.maxRequests} upstream requests per ${Math.round(this.windowMs / 60000)} min reached`);
      }
      if (wait > 0) await this.sleep(wait);
      t = this.now();
      this.stamps.push(t);
      return fn();
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** Report an upstream 429/503: pause everything (exponential, capped). */
  busy(retryAfterSec?: number): number {
    this.consecutiveBusy++;
    const exp = this.basePauseMs * 2 ** (this.consecutiveBusy - 1);
    const ra = retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 0;
    const pause = Math.min(this.maxPauseMs, Math.max(exp, ra));
    this.pausedUntil = this.now() + pause;
    return pause;
  }

  ok(): void {
    this.consecutiveBusy = 0;
  }
}
