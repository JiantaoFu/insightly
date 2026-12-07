import { z } from 'zod';

const status = z.enum(['ok', 'not_cached', 'invalid_input', 'rate_limited', 'blocked', 'error'])
  .describe('ok = data returned; not_cached = Insightly has no cached report (no analysis is started); rate_limited = client-side or upstream limit, retry later');

export const App = z.object({
  reportId: z.string().describe('Insightly report id (32 hex chars)'),
  reportUrl: z.string().describe('Public Insightly report page'),
  appTitle: z.string().optional(),
  developer: z.string().optional(),
  platform: z.enum(['ios', 'android', 'unknown']).optional(),
  storeUrl: z.string().optional().describe('Official store URL of the app'),
});

const Dist = z.object({ '1': z.number(), '2': z.number(), '3': z.number(), '4': z.number(), '5': z.number() });

export const Trend = z.object({
  granularity: z.enum(['day', 'week', 'month']),
  reviewsAnalyzed: z.number(),
  averageRating: z.number().optional(),
  ratingDistribution: Dist,
  positivePct: z.number().describe('% of sampled reviews rated 4-5'),
  neutralPct: z.number(),
  negativePct: z.number().describe('% of sampled reviews rated 1-2'),
  firstReviewAt: z.string().optional(),
  lastReviewAt: z.string().optional(),
  direction: z.enum(['improving', 'declining', 'stable', 'insufficient_data']),
  changeInAvgRating: z.number().optional().describe('newer half minus older half of the sample'),
  buckets: z.array(z.object({ period: z.string(), reviewCount: z.number(), averageRating: z.number(), positivePct: z.number(), negativePct: z.number() })),
});

const Labelled = z.object({ category: z.string(), summary: z.string() });

const common = {
  status,
  message: z.string().optional(),
  source: z.enum(['cache', 'insightly']).optional().describe('cache = served from local cache, no upstream request'),
  disclaimer: z.string().optional(),
};
const appCommon = { ...common, reportId: z.string().optional(), reportUrl: z.string().optional(), app: App.optional(), storeUrl: z.string().optional() };

export const appInput = {
  reportId: z.string().optional().describe('Insightly report id from find_cached_app (preferred; no lookup quota used)'),
  storeUrl: z.string().optional().describe('App Store (apps.apple.com) or Google Play (play.google.com) URL; resolved against cached reports only'),
};

export const outSentiment = { ...appCommon, trend: Trend.optional(), observations: z.array(Labelled).optional(), notes: z.string().optional() };

export const outComplaints = {
  ...appCommon,
  categories: z.array(z.object({ rank: z.number(), category: z.string(), summary: z.string(), approxMentions: z.number().optional() })).optional(),
  mentionBasis: z.string().optional(),
};

export const outFeatures = {
  ...appCommon,
  featureRequests: z.array(z.object({ rank: z.number(), feature: z.string(), summary: z.string(), subItems: z.array(z.string()) })).optional(),
};

export const outFind = {
  ...common,
  query: z.string().optional(),
  count: z.number().optional(),
  results: z.array(App.extend({ averageRating: z.number().optional(), reviewsAnalyzed: z.number().optional(), analyzedAt: z.string() })).optional(),
};

const CmpApp = z.object({ appTitle: z.string(), developer: z.string(), platform: z.enum(['ios', 'android', 'unknown']), storeUrl: z.string() });
export const outFindComparison = {
  ...common,
  count: z.number().optional(),
  results: z.array(z.object({ comparisonId: z.string(), reportUrl: z.string(), apps: z.array(CmpApp), comparedAt: z.string() })).optional(),
};

export const outCompare = {
  ...common,
  comparisonId: z.string().optional(),
  reportUrl: z.string().optional(),
  apps: z.array(z.object({ appTitle: z.string(), sentiment: z.string(), positiveThemes: z.array(z.string()), negativeThemes: z.array(z.string()) })).optional(),
  painPointClusters: z.array(z.object({ rank: z.number(), category: z.string(), affectedApps: z.string() })).optional(),
  opportunities: z.array(z.object({
    rank: z.number(), category: z.string(), frequency: z.number().optional(), severity: z.number().optional(),
    coverage: z.number().optional(), score: z.number().optional(), affectedApps: z.string(),
  })).optional(),
  verdict: z.string().optional(),
  perApp: z.array(z.object({
    app: App.partial().required({ reportId: true, reportUrl: true }),
    status: z.string().optional(),
    message: z.string().optional(),
    averageRating: z.number().optional(),
    reviewsAnalyzed: z.number().optional(),
    ratingDistribution: Dist.optional(),
    positivePct: z.number().optional(),
    negativePct: z.number().optional(),
    direction: z.string().optional(),
    topComplaintCategories: z.array(z.string()).optional(),
    topFeatureRequests: z.array(z.string()).optional(),
  })).optional(),
  notes: z.string().optional(),
};
