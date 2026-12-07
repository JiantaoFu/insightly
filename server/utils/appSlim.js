/**
 * GET /api/slim/apps?q=...  : cached-report search for API consumers that only
 * need derived data (the insightly-mcp server).
 *
 * Differences from /api/db-analyses (which it replaces for the MCP):
 *  - reads ONLY analysis_reports columns; it never opens a report file from
 *    storage, so there are no appDetails / reviews / userName / appData blobs
 *    to leak (the old endpoint returns each hit's full raw reviews);
 *  - ALWAYS plain-text (ilike on title/developer + BM25): this module has no
 *    embedding/RAG dependency at all, so ENABLE_RAG and `searchMode` are irrelevant.
 * Same contract as the slim comparison endpoints: global /api rate limiter
 * (it is mounted behind app.use('/api', limiter)), page size capped at 50,
 * ETag (Express) + Cache-Control, 5-min memory cache, 503 {code:'unavailable'}
 * with Retry-After. The route itself never answers 404, so a 404 always means
 * "route missing" (older deploy). An unusable query is 400 {code:'invalid_query'}.
 */
import { rankSearchResults } from './search.js';
import { isValidShareId } from './reportLookup.js';
import { SLIM_MAX_LIMIT, SLIM_LIST_CACHE_CONTROL } from './comparisonSlim.js';

export const SLIM_APPS_DEFAULT_LIMIT = 10;
export const SLIM_APPS_MAX_QUERY = 60;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
export const SLIM_APP_COLUMNS = 'hash_url, app_title, developer, platform, app_url, total_reviews, average_rating, timestamp';

/**
 * The term is interpolated into a PostgREST or() filter, so keep it to letters,
 * digits, spaces and . & ' - (no commas, parentheses, %, _, *, quotes of other kinds).
 */
export function cleanSearchQuery(q) {
  const v = Array.isArray(q) ? q[0] : q;
  return String(v ?? '').normalize('NFKC').replace(/[^\p{L}\p{N} .&'-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, SLIM_APPS_MAX_QUERY);
}

export const isUsableQuery = (q) => (q.match(/[\p{L}\p{N}]/gu) || []).length >= 2;

function platformOf(p, url) {
  const v = String(p ?? '').toLowerCase();
  if (v === 'ios' || v === 'android') return v;
  if (/apps\.apple\.com/.test(String(url))) return 'ios';
  if (/play\.google\.com/.test(String(url))) return 'android';
  return 'unknown';
}

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => { const n = typeof v === 'number' ? v : Number(v); return v !== null && v !== '' && Number.isFinite(n) ? n : undefined; };

/** One result: identity, store link, and two numbers. Built field by field. */
export function slimAppRow(row) {
  if (!row || !isValidShareId(row.hash_url)) return null;
  const out = {
    reportId: String(row.hash_url).toLowerCase(),
    appTitle: str(row.app_title),
    developer: str(row.developer),
    platform: platformOf(row.platform, row.app_url),
    storeUrl: /^https?:\/\//.test(String(row.app_url ?? '')) ? str(row.app_url, 500) : '',
  };
  const avg = num(row.average_rating);
  const n = num(row.total_reviews);
  if (avg !== undefined) out.averageRating = Math.round(avg * 100) / 100;
  if (n !== undefined) out.reviewsAnalyzed = n;
  const t = typeof row.timestamp === 'number' ? row.timestamp : Date.parse(row.timestamp);
  if (Number.isFinite(t)) out.analyzedAt = new Date(t).toISOString();
  return out;
}

export function registerSlimAppRoutes(app, { supabase, now = () => Date.now(), logger = console }) {
  const cache = new Map(); // key -> { at, body }; bounded, user-controlled keys

  app.get('/api/slim/apps', async (req, res) => {
    const q = cleanSearchQuery(req.query.q);
    if (!isUsableQuery(q)) {
      res.set('Cache-Control', 'no-store');
      return res.status(400).json({ error: 'q must contain at least 2 letters or digits (app name or developer)', code: 'invalid_query' });
    }
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || SLIM_APPS_DEFAULT_LIMIT, 1), SLIM_MAX_LIMIT);
    const key = `${q.toLowerCase()}:${page}:${limit}`;
    try {
      res.set('Cache-Control', SLIM_LIST_CACHE_CONTROL);
      const hit = cache.get(key);
      if (hit && now() - hit.at < CACHE_TTL_MS) return res.json(hit.body);
      const offset = (page - 1) * limit;
      const { data, error, count } = await supabase
        .from('analysis_reports')
        .select(SLIM_APP_COLUMNS, { count: 'exact' })
        .or(`app_title.ilike.%${q}%,developer.ilike.%${q}%`)
        .order('timestamp', { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) throw error;
      // BM25 over title + developer only (the page is ranked, as db-analyses does)
      const ranked = rankSearchResults((data || []).map((r) => ({ ...r, description: '' })), q);
      const total = count ?? ranked.length;
      const body = {
        query: q,
        results: ranked.map(slimAppRow).filter(Boolean),
        pagination: { total, page, limit, hasMore: offset + limit < total },
      };
      if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(key, { at: now(), body });
      return res.json(body);
    } catch (error) {
      logger.error('Error retrieving slim app search:', error);
      res.set('Cache-Control', 'no-store');
      res.set('Retry-After', '60');
      return res.status(503).json({ error: 'App search temporarily unavailable', code: 'unavailable' });
    }
  });
}
