/**
 * Derive insights from upstream Insightly report payloads.
 * Every output object is built field-by-field (allowlist); upstream objects
 * are never spread into results. Raw reviews are read only to compute
 * numbers (score + date) and are never copied out.
 */
import { cleanText, LeakDetector, collectSensitive, dropAttributedQuotes } from './sanitize.js';
import { findSection, firstTable, listItems, sections, subHeadings } from './markdown.js';

export const SITE = 'https://insightly.top';
export const DISCLAIMER =
  'Derived insights from an Insightly AI report over a sample of public store reviews. No review text or reviewer identities are included.';

// ---------------------------------------------------------- upstream ----

export interface UpstreamReview {
  score?: number;
  timestamp?: string | number;
  date?: string;
  updated?: string;
  [k: string]: unknown;
}

export interface UpstreamAppReport {
  appDetails?: {
    title?: string;
    developer?: string;
    url?: string;
    score?: number;
    platform?: string;
    reviews?: UpstreamReview[];
    [k: string]: unknown;
  };
  report?: string;
}

export interface UpstreamComparison {
  report?: string;
}

// ------------------------------------------------------------ helpers ----

export const isReportId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/i.test(s);
export const reportUrl = (id: string) => `${SITE}/shared-app-report/${id.toLowerCase()}`;
export const comparisonUrl = (id: string) => `${SITE}/shared-competitor-report/${id.toLowerCase()}`;

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

function reviewDate(r: UpstreamReview): Date | null {
  const v = r.timestamp ?? r.date ?? r.updated;
  if (v === undefined || v === null || v === '') return null;
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

function reviewScore(r: UpstreamReview): number | null {
  const s = Number(r.score);
  return Number.isFinite(s) && s >= 1 && s <= 5 ? Math.round(s) : null;
}

export function normalizePlatform(p: unknown, url?: string): 'ios' | 'android' | 'unknown' {
  const s = String(p || '').toLowerCase();
  if (/ios|app.?store|apple/.test(s) || /apps\.apple\.com/.test(url || '')) return 'ios';
  if (/android|google|play/.test(s) || /play\.google\.com/.test(url || '')) return 'android';
  return 'unknown';
}

/** Store URL without tracking params; only official store hosts are kept. */
export function cleanStoreUrl(u: unknown): string {
  if (typeof u !== 'string') return '';
  try {
    const x = new URL(u);
    if (x.hostname === 'apps.apple.com') return `${x.origin}${x.pathname}`;
    if (x.hostname === 'play.google.com') {
      const id = x.searchParams.get('id');
      return id ? `https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}` : '';
    }
  } catch {
    /* ignore */
  }
  return '';
}

/** Detector for one app report: raw review text + reviewer identifiers. */
export function detectorFor(upstream: unknown, appMeta: string[] = []): LeakDetector {
  return new LeakDetector(collectSensitive(upstream), appMeta);
}

function text(detector: LeakDetector, s: unknown, max?: number): string {
  const c = cleanText(s, max);
  return detector.scrub(detector.blind ? dropAttributedQuotes(c) : c);
}

// ---------------------------------------------------------- sentiment ----

export interface SentimentTrend {
  granularity: 'day' | 'week' | 'month';
  reviewsAnalyzed: number;
  averageRating: number | null;
  ratingDistribution: Record<'1' | '2' | '3' | '4' | '5', number>;
  positivePct: number;
  neutralPct: number;
  negativePct: number;
  firstReviewAt: string | null;
  lastReviewAt: string | null;
  direction: 'improving' | 'declining' | 'stable' | 'insufficient_data';
  changeInAvgRating: number | null;
  buckets: { period: string; reviewCount: number; averageRating: number; positivePct: number; negativePct: number }[];
}

function periodKey(d: Date, g: 'day' | 'week' | 'month'): string {
  const iso = d.toISOString();
  if (g === 'day') return iso.slice(0, 10);
  if (g === 'month') return iso.slice(0, 7);
  // ISO week start (Monday), UTC
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = (x.getUTCDay() + 6) % 7;
  x.setUTCDate(x.getUTCDate() - dow);
  return `week of ${x.toISOString().slice(0, 10)}`;
}

export function sentimentTrend(reviews: UpstreamReview[] = []): SentimentTrend {
  const rows = reviews
    .map((r) => ({ s: reviewScore(r), d: reviewDate(r) }))
    .filter((r): r is { s: number; d: Date | null } => r.s !== null);
  const dist = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } as SentimentTrend['ratingDistribution'];
  rows.forEach((r) => dist[String(r.s) as keyof typeof dist]++);
  const n = rows.length;
  const pct = (k: number) => (n ? round((100 * k) / n, 1) : 0);
  const pos = dist['4'] + dist['5'];
  const neg = dist['1'] + dist['2'];
  const dated = rows.filter((r) => r.d).sort((a, b) => a.d!.getTime() - b.d!.getTime());
  const first = dated[0]?.d ?? null;
  const last = dated[dated.length - 1]?.d ?? null;
  const spanDays = first && last ? (last.getTime() - first.getTime()) / 86400000 : 0;
  const granularity: SentimentTrend['granularity'] = spanDays <= 14 ? 'day' : spanDays <= 120 ? 'week' : 'month';

  const map = new Map<string, number[]>();
  for (const r of dated) {
    const k = periodKey(r.d!, granularity);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(r.s);
  }
  const buckets = [...map.entries()].map(([period, ss]) => ({
    period,
    reviewCount: ss.length,
    averageRating: round(ss.reduce((a, b) => a + b, 0) / ss.length),
    positivePct: round((100 * ss.filter((x) => x >= 4).length) / ss.length, 1),
    negativePct: round((100 * ss.filter((x) => x <= 2).length) / ss.length, 1),
  }));

  // Direction: compare the older half vs the newer half of dated reviews.
  let direction: SentimentTrend['direction'] = 'insufficient_data';
  let change: number | null = null;
  if (dated.length >= 10 && buckets.length >= 2) {
    const half = Math.floor(dated.length / 2);
    const avg = (xs: { s: number }[]) => xs.reduce((a, b) => a + b.s, 0) / xs.length;
    change = round(avg(dated.slice(half)) - avg(dated.slice(0, half)));
    direction = change >= 0.3 ? 'improving' : change <= -0.3 ? 'declining' : 'stable';
  }

  return {
    granularity,
    reviewsAnalyzed: n,
    averageRating: n ? round(rows.reduce((a, b) => a + b.s, 0) / n) : null,
    ratingDistribution: dist,
    positivePct: pct(pos),
    neutralPct: pct(dist['3']),
    negativePct: pct(neg),
    firstReviewAt: first ? first.toISOString() : null,
    lastReviewAt: last ? last.toISOString() : null,
    direction,
    changeInAvgRating: change,
    buckets,
  };
}

// --------------------------------------------------------- categories ----

export interface ComplaintCategory {
  rank: number;
  category: string;
  summary: string;
  approxMentions: number | null;
}

export interface FeatureRequest {
  rank: number;
  feature: string;
  summary: string;
  subItems: string[];
}

const PAIN_PATTERNS = [/pain point/i, /complaint/i, /\bissues?\b/i, /negative/i];
const FEATURE_PATTERNS = [/requested feature/i, /feature request/i, /wish ?list/i, /requested/i];
const TREND_PATTERNS = [/trend/i, /observation/i];
const STOP = new Set(['with', 'from', 'that', 'this', 'their', 'about', 'issues', 'issue', 'problems', 'problem', 'poor', 'lack', 'users', 'user', 'app', 'apps', 'and', 'the', 'for', 'over', 'into', 'more', 'than', 'when', 'after', 'frequent', 'excessive']);

function keywordStems(label: string): string[] {
  return [...new Set(label.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)).map((w) => w.slice(0, 5)))];
}

/**
 * Rough share: how many low-star (1–2★) sampled reviews contain a keyword
 * from the category label. Computed in memory; only the count leaves.
 */
function approxMentions(label: string, reviews: UpstreamReview[]): number | null {
  const stems = keywordStems(label);
  if (!stems.length || !reviews.length) return null;
  let c = 0;
  for (const r of reviews) {
    const s = reviewScore(r);
    const body = typeof r.text === 'string' ? r.text.toLowerCase() : '';
    if (s !== null && s <= 2 && body && stems.some((st) => body.includes(st))) c++;
  }
  return c;
}

export function complaintCategories(up: UpstreamAppReport, detector: LeakDetector, limit = 8): ComplaintCategory[] {
  const sec = findSection(up.report || '', PAIN_PATTERNS);
  if (!sec) return [];
  const reviews = up.appDetails?.reviews || [];
  const out: ComplaintCategory[] = [];
  for (const it of listItems(sec.lines)) {
    const category = text(detector, it.label || it.detail, 90);
    if (!category) continue;
    const summary = it.label ? text(detector, it.detail) : '';
    out.push({ rank: out.length + 1, category, summary, approxMentions: approxMentions(it.label || it.detail, reviews) });
    if (out.length >= limit) break;
  }
  return out;
}

export function featureRequests(up: UpstreamAppReport, detector: LeakDetector, limit = 8): FeatureRequest[] {
  const sec = findSection(up.report || '', FEATURE_PATTERNS);
  if (!sec) return [];
  const out: FeatureRequest[] = [];
  for (const it of listItems(sec.lines)) {
    const feature = text(detector, it.label || it.detail, 90);
    if (!feature) continue;
    out.push({
      rank: out.length + 1,
      feature,
      summary: it.label ? text(detector, it.detail) : '',
      subItems: it.children.map((c) => text(detector, c, 140)).filter(Boolean).slice(0, 6),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function trendObservations(up: UpstreamAppReport, detector: LeakDetector, limit = 5): { category: string; summary: string }[] {
  const sec = findSection(up.report || '', TREND_PATTERNS);
  if (!sec) return [];
  return listItems(sec.lines)
    .map((it) => ({ category: text(detector, it.label || it.detail, 90), summary: it.label ? text(detector, it.detail) : '' }))
    .filter((x) => x.category)
    .slice(0, limit);
}

// ------------------------------------------------------- app identity ----

export interface AppIdentity {
  reportId: string;
  reportUrl: string;
  appTitle: string;
  developer: string;
  platform: 'ios' | 'android' | 'unknown';
  storeUrl: string;
}

export function appIdentity(reportId: string, up: UpstreamAppReport): AppIdentity {
  const d = up.appDetails || {};
  return {
    reportId: reportId.toLowerCase(),
    reportUrl: reportUrl(reportId),
    appTitle: cleanText(d.title, 120),
    developer: cleanText(d.developer, 120),
    platform: normalizePlatform(d.platform, d.url),
    storeUrl: cleanStoreUrl(d.url),
  };
}

// --------------------------------------------------------- comparison ----

export interface ComparisonInsights {
  apps: { appTitle: string; sentiment: string; positiveThemes: string[]; negativeThemes: string[] }[];
  painPointClusters: { rank: number; category: string; affectedApps: string }[];
  opportunities: { rank: number; category: string; frequency: number | null; severity: number | null; coverage: number | null; score: number | null; affectedApps: string }[];
  verdict: string;
}

const num = (s: unknown) => {
  const n = Number(String(s ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && String(s ?? '').match(/\d/) ? n : null;
};
const splitThemes = (s: string, d: LeakDetector) =>
  s.split(/<br\s*\/?>|•|;/i).map((x) => text(d, x, 90)).filter((x) => x && x !== '-' && !/^\[quote removed\]\.?$/.test(x)).slice(0, 5);

/**
 * Parse a cached competitor comparison report. Skips "Raw Review Spotlight"
 * entirely (verbatim quotes). No raw reviews are available here, so the
 * detector only has whatever the caller collected; quote stripping does the rest.
 */
export function comparisonInsights(markdown: string, detector: LeakDetector): ComparisonInsights {
  const tops = sections(markdown, 1).filter((s) => !/raw review|spotlight|verbatim|quote/i.test(s.title));
  const find = (p: RegExp) => tops.find((s) => p.test(s.title));

  const apps: ComparisonInsights['apps'] = [];
  const summary = find(/summary table|overview/i);
  if (summary) {
    for (const row of firstTable(summary.lines)) {
      const keys = Object.keys(row);
      const k = (p: RegExp) => keys.find((x) => p.test(x));
      const appKey = k(/^app/i) ?? keys[0];
      const appTitle = text(detector, row[appKey], 120);
      if (!appTitle) continue;
      apps.push({
        appTitle,
        sentiment: text(detector, row[k(/sentiment/i) ?? ''] ?? '', 60),
        positiveThemes: splitThemes(row[k(/positive/i) ?? ''] ?? '', detector),
        negativeThemes: splitThemes(row[k(/negative/i) ?? ''] ?? '', detector),
      });
    }
  }

  const painPointClusters: ComparisonInsights['painPointClusters'] = [];
  const cluster = find(/pain point/i);
  if (cluster) {
    for (const h of subHeadings(cluster.lines, 4)) {
      const m = h.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
      const category = text(detector, m ? m[1] : h, 120);
      if (!category) continue;
      painPointClusters.push({ rank: painPointClusters.length + 1, category, affectedApps: text(detector, m ? m[2] : '', 80) });
    }
    if (!painPointClusters.length) {
      for (const it of listItems(cluster.lines).slice(0, 8)) {
        const category = text(detector, it.label || it.detail, 120);
        if (category) painPointClusters.push({ rank: painPointClusters.length + 1, category, affectedApps: '' });
      }
    }
  }

  const opportunities: ComparisonInsights['opportunities'] = [];
  const opp = find(/opportunit/i);
  if (opp) {
    for (const row of firstTable(opp.lines).slice(0, 10)) {
      const keys = Object.keys(row);
      const k = (p: RegExp) => keys.find((x) => p.test(x)) ?? '';
      const category = text(detector, row[k(/pain|cluster|opportunit|theme/i)], 120);
      if (!category) continue;
      opportunities.push({
        rank: num(row[k(/rank/i)]) ?? opportunities.length + 1,
        category,
        frequency: num(row[k(/freq/i)]),
        severity: num(row[k(/sever/i)]),
        coverage: num(row[k(/cover/i)]),
        score: num(row[k(/score/i)]),
        affectedApps: text(detector, row[k(/affect|apps?$/i)], 120),
      });
    }
  }

  let verdict = '';
  const concl = find(/conclusion/i);
  if (concl) {
    const subs = sections(concl.lines.join('\n'), 3);
    const v = subs.find((s) => /verdict/i.test(s.title));
    const body = (v ? v.lines : concl.lines).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).join(' ');
    verdict = text(detector, body, 300);
  }

  return { apps, painPointClusters, opportunities, verdict };
}
