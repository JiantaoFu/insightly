/**
 * Thin read-only client for Insightly's existing public endpoints.
 * Only cached-data endpoints are used; nothing here can start a scrape or
 * an LLM analysis (/api/analyze, /api/compare-competitors and the live
 * store search /api/search-apps are deliberately not wrapped).
 */
import { RateLimitedError, UpstreamLimiter } from './limiter.js';
import type { UpstreamAppReport } from './insights.js';

import { DEFAULT_API_BASE, validateBaseUrl } from './config.js';
export { DEFAULT_API_BASE };
export const VERSION = '0.1.0';

export class NotCachedError extends Error {
  constructor(public readonly reason: 'not_found' | 'expired' | 'invalid', message: string) {
    super(message);
    this.name = 'NotCachedError';
  }
}

/** The slim comparison endpoints do not exist on this backend (older deploy). */
export class SlimUnavailableError extends Error {
  constructor() {
    super('slim comparison endpoints not available on this backend');
    this.name = 'SlimUnavailableError';
  }
}

export class UpstreamError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export interface UpstreamCall {
  at: string;
  path: string;
  status: number | 'error';
  ms: number;
}

export interface ClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  limiter?: UpstreamLimiter;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export class InsightlyClient {
  readonly baseUrl: string;
  readonly limiter: UpstreamLimiter;
  readonly calls: UpstreamCall[] = [];
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;

  constructor(o: ClientOptions = {}) {
    this.baseUrl = validateBaseUrl(o.baseUrl || DEFAULT_API_BASE);
    this.fetchImpl = o.fetchImpl || fetch;
    this.limiter = o.limiter || new UpstreamLimiter();
    this.timeoutMs = o.timeoutMs ?? 20000;
    this.log = o.log || ((l) => process.stderr.write(`${l}\n`));
  }

  private async get<T>(path: string, opts: { lenient404?: boolean } = {}): Promise<{ status: number; body: T }> {
    return this.limiter.schedule(async () => {
      const started = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      let status: number | 'error' = 'error';
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          headers: {
            accept: 'application/json',
            'user-agent': `insightly-mcp/${VERSION} (+https://insightly.top; read-only)`,
            'x-insightly-client': `mcp/${VERSION}`,
          },
          signal: ctrl.signal,
        });
        status = res.status;
        if (res.status === 429 || res.status === 503) {
          const ra = Number(res.headers.get('retry-after'));
          const pause = this.limiter.busy(Number.isFinite(ra) ? ra : undefined);
          await res.text().catch(() => '');
          throw new RateLimitedError(Math.ceil(pause / 1000), `Insightly backend returned ${res.status}; pausing all requests`);
        }
        this.limiter.ok();
        const text = await res.text();
        let body: T;
        try {
          body = JSON.parse(text) as T;
        } catch {
          // an old deploy answers a missing route with Express's HTML 404
          if (opts.lenient404 && res.status === 404) return { status: 404, body: {} as T };
          throw new UpstreamError(res.status, `non-JSON response (${res.status})`);
        }
        return { status: res.status, body };
      } catch (e) {
        if ((e as Error).name === 'AbortError') throw new UpstreamError(0, 'Insightly backend timed out');
        throw e;
      } finally {
        clearTimeout(timer);
        const call: UpstreamCall = { at: new Date().toISOString(), path: path.replace(/([?&](?:url|search)=)[^&]*/g, '$1…'), status, ms: Date.now() - started };
        this.calls.push(call);
        this.log(`[insightly-mcp] upstream GET ${call.path} -> ${call.status} (${call.ms} ms; ${this.limiter.used()}/${this.limiter.maxRequests} in window)`);
      }
    });
  }

  async appReport(reportId: string): Promise<UpstreamAppReport> {
    const { status, body } = await this.get<UpstreamAppReport & { code?: string; error?: string }>(
      `/api/shared-app-report?shareId=${encodeURIComponent(reportId.toLowerCase())}`,
    );
    if (status === 404) throw new NotCachedError('not_found', 'No cached Insightly report with that id.');
    if (status === 410) throw new NotCachedError('expired', 'That Insightly report has expired.');
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return body;
  }

  async quickLookup(storeUrl: string): Promise<{ found: boolean; reportId?: string }> {
    const { status, body } = await this.get<{ found?: boolean; shareLink?: string; error?: string }>(
      `/api/quick-lookup?url=${encodeURIComponent(storeUrl)}`,
    );
    if (status === 400) throw new NotCachedError('invalid', body?.error || 'Not an App Store or Google Play URL.');
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    if (!body.found) return { found: false };
    const id = String(body.shareLink || '').split('/').pop() || '';
    return /^[0-9a-f]{32}$/i.test(id) ? { found: true, reportId: id.toLowerCase() } : { found: false };
  }

  /** Cached-report search (DB title/developer match; no store scraping). */
  async searchReports(query: string, limit: number): Promise<unknown[]> {
    const { status, body } = await this.get<{ results?: unknown[]; error?: string }>(
      // searchMode=text: server-side guarantee that no embedding is computed for this search
      `/api/db-analyses?search=${encodeURIComponent(query)}&limit=${limit}&page=1&searchMode=text`,
    );
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return Array.isArray(body.results) ? body.results : [];
  }

  async listComparisons(limit = 30): Promise<unknown[]> {
    const { status, body } = await this.get<{ results?: unknown[]; error?: string }>(`/api/db-comparisons?limit=${limit}&page=1`);
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return Array.isArray(body.results) ? body.results : [];
  }

  async comparisonReport(id: string): Promise<{ report?: string }> {
    const { status, body } = await this.get<{ report?: string; error?: string }>(
      `/api/shared-competitor-report?shareId=${encodeURIComponent(id.toLowerCase())}`,
    );
    if (status === 404) throw new NotCachedError('not_found', 'No cached Insightly comparison with that id.');
    if (status === 410) throw new NotCachedError('expired', 'That Insightly comparison has expired.');
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return body;
  }

  /** Slim, derived-only cached-app search (no raw reviews). Throws SlimUnavailableError on old deploys (any 404). */
  async slimApps(query: string, limit: number): Promise<unknown[]> {
    const { status, body } = await this.get<{ results?: unknown[]; error?: string; code?: string }>(
      `/api/slim/apps?q=${encodeURIComponent(query)}&limit=${limit}&page=1`,
      { lenient404: true },
    );
    // The route never answers 404 itself (no match is 200 + []), so any 404 means the route is missing.
    if (status === 404) throw new SlimUnavailableError();
    if (status === 400 && body?.code === 'invalid_query') throw new NotCachedError('invalid', body.error || 'invalid query');
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return Array.isArray(body.results) ? body.results : [];
  }

  /** Slim, derived-only comparison list (no raw reviews). Throws SlimUnavailableError on old deploys. */
  async slimComparisons(limit = 30): Promise<unknown[]> {
    const { status, body } = await this.get<{ results?: unknown[]; error?: string }>(`/api/slim/comparisons?limit=${limit}&page=1`, { lenient404: true });
    if (status === 404) throw new SlimUnavailableError();
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return Array.isArray(body.results) ? body.results : [];
  }

  /** Slim comparison detail: app identity + report markdown (spotlight removed server-side). */
  async slimComparison(id: string): Promise<{ comparisonId?: string; apps?: unknown[]; comparedAt?: string; report?: string }> {
    const { status, body } = await this.get<{ code?: string; error?: string; report?: string; apps?: unknown[]; comparedAt?: string; comparisonId?: string }>(
      `/api/slim/comparisons/${encodeURIComponent(id.toLowerCase())}`,
      { lenient404: true },
    );
    if (status === 404) {
      // JSON {code:'not_found'} = the route exists and the comparison does not; anything else = route missing
      if (body?.code === 'not_found') throw new NotCachedError('not_found', 'No cached Insightly comparison with that id.');
      throw new SlimUnavailableError();
    }
    if (status === 410) throw new NotCachedError('expired', 'That Insightly comparison has expired.');
    if (status !== 200) throw new UpstreamError(status, body?.error || `unexpected status ${status}`);
    return body;
  }
}
