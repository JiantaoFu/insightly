/**
 * Tool logic. Cache first: every result is derived once per report and
 * cached (sanitized) for `ttlMs`. Uncached apps are reported as
 * "not_cached" — this server never starts a new analysis.
 */
import { InsightlyClient, NotCachedError, SlimUnavailableError } from './client.js';
import { RateLimitedError } from './limiter.js';
import { TtlCache } from './cache.js';
import { assertSafeOutput, cleanText, collectSensitive, LeakDetector, PrivacyGuardError, SensitiveSource } from './sanitize.js';
import {
  appIdentity, AppIdentity, cleanStoreUrl, comparisonInsights, ComparisonInsights, comparisonUrl, complaintCategories,
  ComplaintCategory, DISCLAIMER, featureRequests, FeatureRequest, isReportId, normalizePlatform, reportUrl,
  sentimentTrend, SentimentTrend, SITE, trendObservations, UpstreamAppReport,
} from './insights.js';

export type ToolResult = Record<string, unknown>;

interface AppBundle {
  app: AppIdentity;
  analyzedAt: string | null;
  trend: SentimentTrend;
  categories: ComplaintCategory[];
  featureRequests: FeatureRequest[];
  observations: { category: string; summary: string }[];
}

export interface ServiceOptions {
  client: InsightlyClient;
  cacheDir?: string | null;
  ttlMs?: number;
}

const NOT_CACHED_MSG =
  'Insightly has no cached report for this app yet. This read-only server never starts new analyses; ' +
  `a human can request one at ${SITE}/app (paid, $1).`;

export class InsightlyService {
  readonly client: InsightlyClient;
  private readonly bundles: TtlCache<AppBundle>;
  private readonly lookups: TtlCache<{ found: boolean; reportId?: string }>;
  private readonly searches: TtlCache<ToolResult[]>;
  private readonly comparisons: TtlCache<ComparisonInsights>;
  private readonly comparisonList: TtlCache<ToolResult[]>;
  /** Epoch ms until which each slim endpoint family is assumed missing (old deploy): avoids re-probing production. */
  private readonly slimDownUntil: Record<'comparisons' | 'apps', number> = { comparisons: 0, apps: 0 };
  /** In-memory only: raw review text/identifiers per comparison, used to scrub its markdown. Never persisted. */
  private readonly comparisonSensitive = new Map<string, { sens: SensitiveSource; exempt: string[] }>();

  constructor(o: ServiceOptions) {
    this.client = o.client;
    const ttl = o.ttlMs ?? 6 * 60 * 60 * 1000;
    const dir = o.cacheDir ?? null;
    this.bundles = new TtlCache<AppBundle>(ttl, 300, dir);
    this.lookups = new TtlCache(24 * 60 * 60 * 1000, 1000, dir);
    this.searches = new TtlCache(ttl, 300, dir);
    this.comparisons = new TtlCache(ttl, 100, dir);
    this.comparisonList = new TtlCache(ttl, 5, dir);
  }

  // ---------------------------------------------------------- resolve ----

  private async resolve(args: { reportId?: string; storeUrl?: string }): Promise<{ reportId: string } | ToolResult> {
    if (args.reportId) {
      if (!isReportId(args.reportId)) return { status: 'invalid_input', message: 'reportId must be a 32-character hex Insightly report id (from find_cached_app).' };
      return { reportId: args.reportId.toLowerCase() };
    }
    if (args.storeUrl) {
      const url = cleanStoreUrl(args.storeUrl);
      if (!url) return { status: 'invalid_input', message: 'storeUrl must be an apps.apple.com or play.google.com app URL.' };
      const key = `lookup:${url}`;
      let hit = this.lookups.get(key);
      if (!hit) {
        hit = await this.client.quickLookup(url);
        this.lookups.set(key, hit, hit.found ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000);
      }
      if (!hit.found || !hit.reportId) return { status: 'not_cached', storeUrl: url, message: NOT_CACHED_MSG };
      return { reportId: hit.reportId };
    }
    return { status: 'invalid_input', message: 'Pass reportId (from find_cached_app) or storeUrl.' };
  }

  private async bundle(reportId: string): Promise<{ b: AppBundle; source: 'cache' | 'insightly' }> {
    const key = `bundle:${reportId}`;
    const hit = this.bundles.get(key);
    if (hit) return { b: hit, source: 'cache' };
    const up: UpstreamAppReport = await this.client.appReport(reportId);
    const app = appIdentity(reportId, up);
    const detector = new LeakDetector(collectSensitive(up), [app.appTitle, app.developer]);
    const reviews = up.appDetails?.reviews || [];
    const trend = sentimentTrend(reviews);
    const b: AppBundle = {
      app,
      analyzedAt: trend.lastReviewAt,
      trend,
      categories: complaintCategories(up, detector, 10),
      featureRequests: featureRequests(up, detector, 10),
      observations: trendObservations(up, detector, 5),
    };
    // Guard against this report's own raw reviews before anything is cached.
    assertSafeOutput(this.shapeOverview(b), detector);
    this.bundles.set(key, b);
    return { b, source: 'insightly' };
  }

  private shapeOverview(b: AppBundle): ToolResult {
    return { app: b.app, trend: b.trend, categories: b.categories, featureRequests: b.featureRequests, observations: b.observations };
  }

  private envelope(b: AppBundle, source: string, data: ToolResult): ToolResult {
    return { status: 'ok', source, reportId: b.app.reportId, reportUrl: b.app.reportUrl, app: b.app, ...data, disclaimer: DISCLAIMER };
  }

  // ------------------------------------------------------------ tools ----

  async getSentimentTrend(args: { reportId?: string; storeUrl?: string }): Promise<ToolResult> {
    return this.guarded(async () => {
      const r = await this.resolve(args);
      if (!('reportId' in r) || typeof r.reportId !== 'string' || 'status' in r) return r;
      const { b, source } = await this.bundle(r.reportId);
      return this.envelope(b, source, {
        trend: b.trend,
        observations: b.observations,
        notes: `Computed from the ${b.trend.reviewsAnalyzed} store reviews Insightly sampled for this report (star rating + date only).`,
      });
    });
  }

  async getComplaintCategories(args: { reportId?: string; storeUrl?: string; limit?: number }): Promise<ToolResult> {
    return this.guarded(async () => {
      const r = await this.resolve(args);
      if (!('reportId' in r) || typeof r.reportId !== 'string' || 'status' in r) return r;
      const { b, source } = await this.bundle(r.reportId);
      return this.envelope(b, source, {
        categories: b.categories.slice(0, args.limit ?? 8),
        mentionBasis: `approxMentions = number of the ${b.trend.reviewsAnalyzed} sampled reviews rated 1-2 stars whose text matches a keyword of the category (rough; computed server-side, text not returned).`,
      });
    });
  }

  async getFeatureRequests(args: { reportId?: string; storeUrl?: string; limit?: number }): Promise<ToolResult> {
    return this.guarded(async () => {
      const r = await this.resolve(args);
      if (!('reportId' in r) || typeof r.reportId !== 'string' || 'status' in r) return r;
      const { b, source } = await this.bundle(r.reportId);
      return this.envelope(b, source, { featureRequests: b.featureRequests.slice(0, args.limit ?? 8) });
    });
  }

  async findCachedApp(args: { query: string; platform?: 'ios' | 'android'; limit?: number }): Promise<ToolResult> {
    return this.guarded(async () => {
      const q = cleanQuery(args.query);
      if (q.length < 2) return { status: 'invalid_input', message: 'query must contain at least 2 letters or digits (app name or developer).' };
      const limit = Math.min(Math.max(args.limit ?? 5, 1), 5);
      const key = `search:${q.toLowerCase()}:${limit}`;
      let rows = this.searches.get(key);
      let source = 'cache';
      if (!rows) {
        rows = await this.searchApps(q, limit);
        this.searches.set(key, rows);
        source = 'insightly';
      }
      // client-side platform filter applies on both the slim and the legacy path
      const filtered = args.platform ? rows.filter((r) => r.platform === args.platform) : rows;
      return {
        status: filtered.length ? 'ok' : 'not_cached',
        source,
        query: q,
        count: filtered.length,
        results: filtered,
        ...(filtered.length ? {} : { message: `No cached Insightly report matches "${q}". ${NOT_CACHED_MSG}` }),
        disclaimer: DISCLAIMER,
      };
    });
  }

  /** Slim search when the backend has it; otherwise the legacy db-analyses search (searchMode=text). */
  private async searchApps(q: string, limit: number): Promise<ToolResult[]> {
    if (this.slimAvailable('apps')) {
      try {
        const rows = (await this.client.slimApps(q, limit)).map(shapeSlimAppRow).filter((x): x is ToolResult => !!x);
        assertSafeOutput(rows);
        return rows;
      } catch (e) {
        if (!(e instanceof SlimUnavailableError)) throw e;
        this.noteSlimMissing('apps');
      }
    }
    // Legacy path: every hit carries the app's raw reviews, so shape and leak-check exactly as before.
    const raw = await this.client.searchReports(q, limit);
    const meta = raw.flatMap((x) => {
      const d = (x as { appDetails?: { title?: string; developer?: string } }).appDetails;
      return [String(d?.title ?? ''), String(d?.developer ?? '')];
    }).filter(Boolean);
    const detector = new LeakDetector(collectSensitive(raw), meta);
    const rows = raw.map((x) => shapeSearchRow(x)).filter((x): x is ToolResult => !!x);
    assertSafeOutput(rows, detector);
    return rows;
  }

  async findCachedComparison(args: { query?: string }): Promise<ToolResult> {
    return this.guarded(async () => {
      let rows = this.comparisonList.get('comparisons');
      let source = 'cache';
      if (!rows) {
        rows = await this.loadComparisonList();
        source = 'insightly';
      }
      const q = args.query ? cleanQuery(args.query).toLowerCase() : '';
      const filtered = q
        ? rows.filter((r) => (r.apps as { appTitle: string }[]).some((a) => a.appTitle.toLowerCase().includes(q)))
        : rows;
      return { status: filtered.length ? 'ok' : 'not_cached', source, count: filtered.length, results: filtered.slice(0, 10), disclaimer: DISCLAIMER };
    });
  }

  async compareApps(args: { reportIds?: string[]; comparisonId?: string }): Promise<ToolResult> {
    return this.guarded(async () => {
      if (args.comparisonId) {
        if (!isReportId(args.comparisonId)) return { status: 'invalid_input', message: 'comparisonId must be a 32-character hex id (from find_cached_comparison).' };
        const id = args.comparisonId.toLowerCase();
        let c = this.comparisons.get(`cmp:${id}`);
        let source = 'cache';
        if (!c) {
          const slim = await this.slimDetail(id);
          if (slim) {
            c = slim;
            source = 'insightly';
          }
        }
        if (!c) {
          // Legacy path (backend without the slim endpoints). The comparison endpoint returns markdown only; the raw reviews it was
          // written from come with the comparison list. Load it (1 request, then
          // cached) so names/verbatim runs from those reviews can be scrubbed.
          if (!this.comparisonSensitive.has(id)) await this.loadComparisonList().catch(() => undefined);
          const up = await this.client.comparisonReport(id);
          const known = this.comparisonSensitive.get(id);
          const sens = collectSensitive(up, structuredClone(known?.sens ?? { reviewTexts: [], identifiers: [] }));
          const detector = new LeakDetector(sens, known?.exempt ?? []);
          c = comparisonInsights(up.report || '', detector);
          assertSafeOutput(c, detector);
          this.comparisons.set(`cmp:${id}`, c);
          source = 'insightly';
        }
        return {
          status: 'ok', source, comparisonId: id, reportUrl: comparisonUrl(id),
          apps: c.apps, painPointClusters: c.painPointClusters, opportunities: c.opportunities, verdict: c.verdict,
          disclaimer: DISCLAIMER,
        };
      }
      const ids = [...new Set((args.reportIds || []).map((x) => String(x).toLowerCase()))];
      if (ids.length < 2 || ids.length > 5 || !ids.every(isReportId)) {
        return { status: 'invalid_input', message: 'Pass comparisonId, or 2-5 reportIds (from find_cached_app).' };
      }
      const perApp: ToolResult[] = [];
      let source = 'cache';
      for (const id of ids) {
        try {
          const { b, source: s } = await this.bundle(id);
          if (s === 'insightly') source = 'insightly';
          perApp.push({
            app: b.app,
            averageRating: b.trend.averageRating,
            reviewsAnalyzed: b.trend.reviewsAnalyzed,
            ratingDistribution: b.trend.ratingDistribution,
            positivePct: b.trend.positivePct,
            negativePct: b.trend.negativePct,
            direction: b.trend.direction,
            topComplaintCategories: b.categories.slice(0, 5).map((c) => c.category),
            topFeatureRequests: b.featureRequests.slice(0, 5).map((f) => f.feature),
          });
        } catch (e) {
          if (e instanceof NotCachedError) perApp.push({ app: { reportId: id, reportUrl: reportUrl(id) }, status: 'not_cached', message: e.message });
          else throw e;
        }
      }
      return {
        status: 'ok', source, perApp,
        notes: 'Side-by-side view built from each app\'s own cached report (different sample dates/sizes). For an LLM-written head-to-head analysis, use comparisonId with find_cached_comparison.',
        disclaimer: DISCLAIMER,
      };
    });
  }

  private slimAvailable(kind: 'comparisons' | 'apps' = 'comparisons'): boolean {
    return Date.now() >= this.slimDownUntil[kind];
  }

  private noteSlimMissing(kind: 'comparisons' | 'apps' = 'comparisons'): void {
    this.slimDownUntil[kind] = Date.now() + 60 * 60 * 1000;
    process.stderr.write(`[insightly-mcp] slim ${kind === 'apps' ? 'app search' : 'comparison'} endpoint not found on this backend; using the legacy endpoint for 1 h\n`);
  }

  /** Slim detail (1 request). Returns null when the backend has no slim endpoints (caller falls back). */
  private async slimDetail(id: string): Promise<ComparisonInsights | null> {
    if (!this.slimAvailable()) return null;
    try {
      const up = await this.client.slimComparison(id);
      const apps = Array.isArray(up.apps) ? up.apps : [];
      const exempt = apps.flatMap((a) => [String((a as { name?: string })?.name ?? ''), String((a as { developer?: string })?.developer ?? '')]).filter(Boolean);
      // No raw reviews are available on this path: LeakDetector is "blind" and the
      // clause-level quote/attribution removal in insights.ts applies.
      const detector = new LeakDetector({ reviewTexts: [], identifiers: [] }, exempt);
      const c = comparisonInsights(typeof up.report === 'string' ? up.report : '', detector);
      assertSafeOutput(c, detector);
      this.comparisons.set(`cmp:${id}`, c);
      return c;
    } catch (e) {
      if (e instanceof SlimUnavailableError) {
        this.noteSlimMissing();
        return null;
      }
      throw e;
    }
  }

  private async loadComparisonList(): Promise<ToolResult[]> {
    if (this.slimAvailable()) {
      try {
        const rows = (await this.client.slimComparisons(30)).map(shapeSlimComparisonRow).filter((r): r is ToolResult => !!r);
        assertSafeOutput(rows);
        this.comparisonList.set('comparisons', rows);
        return rows;
      } catch (e) {
        if (!(e instanceof SlimUnavailableError)) throw e;
        this.noteSlimMissing();
      }
    }
    const raw = await this.client.listComparisons(30);
    for (const x of raw) {
      const id = String((x as { metadata?: { hashUrl?: string } })?.metadata?.hashUrl || '').toLowerCase();
      if (!isReportId(id)) continue;
      let comps: unknown = (x as { competitors?: unknown }).competitors;
      if (typeof comps === 'string') {
        try { comps = JSON.parse(comps); } catch { comps = []; }
      }
      const sens = collectSensitive(comps);
      const exempt = (Array.isArray(comps) ? comps : []).flatMap((c: Record<string, unknown>) => [String(c?.name ?? ''), String(c?.developer ?? '')]).filter(Boolean);
      // app names/developers stay usable in output even if a review title or nickname equals one
      this.comparisonSensitive.set(id, { sens, exempt });
    }
    const allExempt = [...this.comparisonSensitive.values()].flatMap((v) => v.exempt);
    const detector = new LeakDetector(collectSensitive(raw), allExempt);
    const rows = raw.map(shapeComparisonRow).filter((r): r is ToolResult => !!r);
    assertSafeOutput(rows, detector);
    this.comparisonList.set('comparisons', rows);
    return rows;
  }

  /** Map expected failures to structured results; privacy guard failures never leak data. */
  private async guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
    try {
      const out = await fn();
      assertSafeOutput(out); // structural allowlist check on every result (cached or fresh)
      return out;
    } catch (e) {
      if (e instanceof NotCachedError) {
        return e.reason === 'invalid'
          ? { status: 'invalid_input', message: e.message }
          : { status: 'not_cached', message: `${e.message} ${NOT_CACHED_MSG}` };
      }
      if (e instanceof RateLimitedError) return { status: 'rate_limited', message: e.message };
      if (e instanceof PrivacyGuardError) {
        process.stderr.write(`[insightly-mcp] privacy guard blocked a result: ${e.message}\n`);
        return { status: 'blocked', message: 'Result withheld: it would have included review text or reviewer data.' };
      }
      return { status: 'error', message: `Insightly request failed: ${cleanText((e as Error).message, 160)}` };
    }
  }
}

export function cleanQuery(q: unknown): string {
  // db-analyses interpolates the term into a PostgREST or() filter: keep it to letters, digits, spaces, . & ' -
  return String(q ?? '').normalize('NFKC').replace(/[^\p{L}\p{N} .&'-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/** Row from /api/slim/apps: only these fields are read; anything else the server might send is ignored. */
function shapeSlimAppRow(x: unknown): ToolResult | null {
  const r = x as { reportId?: string; appTitle?: string; developer?: string; platform?: string; storeUrl?: string; averageRating?: number; reviewsAnalyzed?: number; analyzedAt?: string };
  const id = String(r?.reportId || '').toLowerCase();
  if (!isReportId(id)) return null;
  const avg = Number(r.averageRating);
  const n = Number(r.reviewsAnalyzed);
  const t = Date.parse(String(r.analyzedAt || ''));
  return {
    reportId: id,
    reportUrl: reportUrl(id),
    appTitle: cleanText(r.appTitle, 120),
    developer: cleanText(r.developer, 120),
    platform: normalizePlatform(r.platform, String(r.storeUrl || '')),
    storeUrl: cleanStoreUrl(r.storeUrl),
    averageRating: r.averageRating != null && Number.isFinite(avg) ? Math.round(avg * 100) / 100 : null,
    reviewsAnalyzed: r.reviewsAnalyzed != null && Number.isFinite(n) ? n : null,
    analyzedAt: Number.isFinite(t) ? new Date(t).toISOString() : '',
  };
}

function shapeSearchRow(x: unknown): ToolResult | null {
  const r = x as { shareLink?: string; appDetails?: Record<string, unknown>; reviewsSummary?: Record<string, unknown>; metadata?: Record<string, unknown>; analysisDate?: string };
  const id = String(r?.metadata?.hashUrl || String(r?.shareLink || '').split('/').pop() || '').toLowerCase();
  if (!isReportId(id)) return null;
  const d = r.appDetails || {};
  const s = r.reviewsSummary || {};
  const avg = Number(s.averageRating);
  const n = Number(s.totalReviews);
  return {
    reportId: id,
    reportUrl: reportUrl(id),
    appTitle: cleanText(d.title, 120),
    developer: cleanText(d.developer, 120),
    platform: normalizePlatform(d.platform ?? r.metadata?.platform, String(d.url || r.metadata?.appUrl || '')),
    storeUrl: cleanStoreUrl(d.url || r.metadata?.appUrl),
    averageRating: Number.isFinite(avg) ? Math.round(avg * 100) / 100 : null,
    reviewsAnalyzed: Number.isFinite(n) ? n : null,
    analyzedAt: cleanText(r.analysisDate, 40),
  };
}

/** Row from /api/slim/comparisons: only id, date and app identity are read; any other field is ignored. */
function shapeSlimComparisonRow(x: unknown): ToolResult | null {
  const r = x as { comparisonId?: string; comparedAt?: string; apps?: { name?: string; developer?: string; platform?: string; url?: string }[] };
  const id = String(r?.comparisonId || '').toLowerCase();
  if (!isReportId(id)) return null;
  const apps = (Array.isArray(r.apps) ? r.apps : []).map((a) => ({
    appTitle: cleanText(a?.name, 120),
    developer: cleanText(a?.developer, 120),
    platform: normalizePlatform(a?.platform, String(a?.url || '')),
    storeUrl: cleanStoreUrl(a?.url),
  })).filter((a) => a.appTitle);
  const t = Date.parse(String(r.comparedAt || ''));
  return { comparisonId: id, reportUrl: comparisonUrl(id), apps, comparedAt: Number.isFinite(t) ? new Date(t).toISOString() : '' };
}

function shapeComparisonRow(x: unknown): ToolResult | null {
  const r = x as { competitors?: unknown; metadata?: { hashUrl?: string; timestamp?: number } };
  const id = String(r?.metadata?.hashUrl || '').toLowerCase();
  if (!isReportId(id)) return null;
  let comps: unknown = r.competitors;
  if (typeof comps === 'string') {
    try {
      comps = JSON.parse(comps);
    } catch {
      comps = [];
    }
  }
  const apps = (Array.isArray(comps) ? comps : []).map((c: Record<string, unknown>) => ({
    appTitle: cleanText(c?.name, 120),
    developer: cleanText(c?.developer, 120),
    platform: normalizePlatform(c?.platform, String(c?.url || '')),
    storeUrl: cleanStoreUrl(c?.url),
  })).filter((a) => a.appTitle);
  const ts = Number(r.metadata?.timestamp);
  return { comparisonId: id, reportUrl: comparisonUrl(id), apps, comparedAt: Number.isFinite(ts) ? new Date(ts).toISOString() : '' };
}
