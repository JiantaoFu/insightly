import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { InsightlyClient, VERSION } from './client.js';
import { InsightlyService, ToolResult } from './service.js';
import * as S from './schemas.js';

export { InsightlyClient, InsightlyService, VERSION };
export { UpstreamLimiter } from './limiter.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/** Unknown values are omitted rather than sent as null (portable JSON Schema: no ["number","null"] unions). */
function dropNulls<T>(v: T): T {
  if (Array.isArray(v)) return v.map(dropNulls) as T;
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => [k, dropNulls(x)])) as T;
  }
  return v;
}

function asResult(raw: ToolResult) {
  const out = dropNulls(raw);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }],
    structuredContent: out,
    isError: out.status === 'error' || out.status === 'blocked',
  };
}

export interface CreateServerOptions {
  service: InsightlyService;
  /** Optional per-call log hook (tool name + client name), for usage counting. */
  onCall?: (tool: string, client: string) => void;
  /** Fallback client label when the MCP initialize info is unavailable (stateless HTTP). */
  clientHint?: string;
}

export function createServer({ service, onCall, clientHint }: CreateServerOptions): McpServer {
  const server = new McpServer(
    { name: 'insightly', version: VERSION },
    {
      instructions:
        'Read-only access to Insightly\'s cached AI reports on App Store / Google Play apps. ' +
        'Start with find_cached_app (or pass a store URL). Results are derived insights only; ' +
        'raw review text and reviewer identities are never returned. Uncached apps return status "not_cached" — no new analysis is started.',
    },
  );
  const track = (tool: string) => onCall?.(tool, server.server.getClientVersion()?.name ?? clientHint ?? 'unknown');

  server.registerTool('find_cached_app', {
    title: 'Find a cached Insightly app report',
    description: 'Search Insightly\'s already-analyzed apps by app name or developer. Returns report ids for the other tools. Cached data only (no store scraping).',
    inputSchema: {
      query: z.string().min(2).max(60).describe('App name or developer, e.g. "Tinder"'),
      platform: z.enum(['ios', 'android']).optional(),
      limit: z.number().int().min(1).max(5).optional().describe('Max results (default 5)'),
    },
    outputSchema: S.outFind,
    annotations: READ_ONLY,
  }, async (args) => { track('find_cached_app'); return asResult(await service.findCachedApp(args)); });

  server.registerTool('get_sentiment_trend', {
    title: 'Sentiment trend for an app',
    description: 'Rating distribution, positive/negative share and the trend over time (per day/week/month) for the reviews Insightly sampled, plus the report\'s trend observations.',
    inputSchema: S.appInput,
    outputSchema: S.outSentiment,
    annotations: READ_ONLY,
  }, async (args) => { track('get_sentiment_trend'); return asResult(await service.getSentimentTrend(args)); });

  server.registerTool('get_complaint_categories', {
    title: 'Complaint categories for an app',
    description: 'Ranked user pain-point categories from the cached Insightly report, each with a short paraphrased summary and a rough count of matching 1-2 star reviews.',
    inputSchema: { ...S.appInput, limit: z.number().int().min(1).max(10).optional() },
    outputSchema: S.outComplaints,
    annotations: READ_ONLY,
  }, async (args) => { track('get_complaint_categories'); return asResult(await service.getComplaintCategories(args)); });

  server.registerTool('get_feature_requests', {
    title: 'Feature requests for an app',
    description: 'Most-requested features from the cached Insightly report (paraphrased, no quotes).',
    inputSchema: { ...S.appInput, limit: z.number().int().min(1).max(10).optional() },
    outputSchema: S.outFeatures,
    annotations: READ_ONLY,
  }, async (args) => { track('get_feature_requests'); return asResult(await service.getFeatureRequests(args)); });

  server.registerTool('find_cached_comparison', {
    title: 'Find a cached competitor comparison',
    description: 'List Insightly\'s cached head-to-head competitor comparisons, optionally filtered by app name.',
    inputSchema: { query: z.string().max(60).optional().describe('Filter by app name') },
    outputSchema: S.outFindComparison,
    annotations: READ_ONLY,
  }, async (args) => { track('find_cached_comparison'); return asResult(await service.findCachedComparison(args)); });

  server.registerTool('compare_apps', {
    title: 'Compare competing apps',
    description: 'Either (a) a cached Insightly comparison (comparisonId): per-app sentiment and themes, ranked cross-app pain-point clusters, opportunity scores and verdict; or (b) a side-by-side of 2-5 cached app reports (reportIds).',
    inputSchema: {
      comparisonId: z.string().optional().describe('From find_cached_comparison'),
      reportIds: z.array(z.string()).min(2).max(5).optional().describe('2-5 report ids from find_cached_app'),
    },
    outputSchema: S.outCompare,
    annotations: READ_ONLY,
  }, async (args) => { track('compare_apps'); return asResult(await service.compareApps(args)); });

  return server;
}
