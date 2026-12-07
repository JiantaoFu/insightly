/**
 * "Slim" comparison payloads for API consumers that only need derived data
 * (the insightly-mcp server). The full /api/db-comparisons rows carry every
 * competitor's raw reviews (userName, review text, ids): ~50 KB per comparison.
 * Nothing in these slim shapes can contain a review: they are built field by
 * field from names/ids/dates and the (already public) report markdown, with the
 * verbatim "Raw Review Spotlight" sections removed.
 */
import { isValidShareId, decideCompetitorReport } from './reportLookup.js';

export const SLIM_DEFAULT_LIMIT = 30;
export const SLIM_MAX_LIMIT = 50;
export const SLIM_LIST_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=600';
export const SLIM_DETAIL_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';
const SLIM_LIST_TTL_MS = 5 * 60 * 1000;

export function parseCompetitors(raw) {
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return []; }
  }
  return Array.isArray(v) ? v : [];
}

function platformOf(c) {
  const p = String(c?.platform ?? '').toLowerCase();
  if (p === 'ios' || p === 'android') return p;
  const url = String(c?.url ?? '');
  if (/apps\.apple\.com/.test(url)) return 'ios';
  if (/play\.google\.com/.test(url)) return 'android';
  return 'unknown';
}

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

export function slimApps(competitors) {
  return parseCompetitors(competitors).map((c) => ({
    name: str(c?.name),
    developer: str(c?.developer),
    platform: platformOf(c),
    url: str(c?.url, 500),
  }));
}

function isoTime(ts) {
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** One list item. Only ids, dates and app names/developers/platform/url. */
export function slimComparisonRow(row) {
  if (!row || !isValidShareId(row.hash_url)) return null;
  return {
    comparisonId: String(row.hash_url).toLowerCase(),
    comparedAt: isoTime(row.timestamp),
    apps: slimApps(row.competitors),
  };
}

/**
 * Removes markdown sections that quote reviews verbatim ("Raw Review
 * Spotlight", "Review Quotes", ...). A section runs from its heading to the next
 * heading of the same or a higher level.
 */
export function stripRawReviewSections(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const out = [];
  let skipLevel = 0;
  const bad = /raw review|spotlight|verbatim|review quotes?|user quotes?|representative quotes?/i;
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      const level = m[1].length;
      if (skipLevel && level <= skipLevel) skipLevel = 0;
      if (!skipLevel && bad.test(m[2])) { skipLevel = level; continue; }
    }
    if (!skipLevel) out.push(line);
  }
  return out.join('\n');
}

export function slimComparisonDetail(row, report) {
  const base = slimComparisonRow(row);
  if (!base) return null;
  return { ...base, report: stripRawReviewSections(report) };
}

/**
 * Registers GET /api/slim/comparisons (paginated list) and
 * GET /api/slim/comparisons/:id (detail with report markdown).
 * Dependencies are injected so the handlers can be tested with a fake DB.
 */
export function registerSlimComparisonRoutes(app, { supabase, comparisonCache, expirationMs, now = () => Date.now(), logger = console }) {
  let listCache = null; // { key, at, body }

  app.get('/api/slim/comparisons', async (req, res) => {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || SLIM_DEFAULT_LIMIT, 1), SLIM_MAX_LIMIT);
      const key = `${page}:${limit}`;
      res.set('Cache-Control', SLIM_LIST_CACHE_CONTROL);
      if (listCache && listCache.key === key && now() - listCache.at < SLIM_LIST_TTL_MS) {
        return res.json(listCache.body);
      }
      const offset = (page - 1) * limit;
      const { data, error, count } = await supabase
        .from('comparison_reports')
        .select('hash_url, timestamp, competitors', { count: 'exact' })
        .order('timestamp', { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) throw error;
      const body = {
        results: (data || []).map(slimComparisonRow).filter(Boolean),
        pagination: { total: count ?? (data || []).length, page, limit, hasMore: offset + limit < (count ?? 0) },
      };
      listCache = { key, at: now(), body };
      return res.json(body);
    } catch (error) {
      logger.error('Error retrieving slim comparisons:', error);
      res.set('Cache-Control', 'no-store');
      res.set('Retry-After', '60');
      return res.status(503).json({ error: 'Comparisons temporarily unavailable', code: 'unavailable' });
    }
  });

  app.get('/api/slim/comparisons/:id', async (req, res) => {
    const id = req.params.id;
    const send = (status, body) => {
      if (status !== 200) res.set('Cache-Control', 'no-store');
      if (status === 503) res.set('Retry-After', '60');
      return res.status(status).json(body);
    };
    if (!isValidShareId(id)) return send(404, { error: 'Comparison not found', code: 'not_found' });

    let row = 'error';
    let entry = null;
    const cached = comparisonCache?.get?.(id);
    if (cached) {
      row = 'present';
      entry = { hash_url: id, timestamp: cached.timestamp, competitors: cached.competitors, final_report: cached.finalReport };
    } else {
      try {
        const { data, error } = await supabase
          .from('comparison_reports')
          .select('hash_url, timestamp, competitors, final_report')
          .eq('hash_url', id)
          .maybeSingle();
        if (error) logger.error('Error fetching slim comparison:', id, error);
        else { row = data ? 'present' : 'absent'; entry = data; }
      } catch (e) {
        logger.error('Error fetching slim comparison:', id, e);
      }
    }
    const decision = decideCompetitorReport({ row, timestamp: entry?.timestamp, now: now(), expirationMs });
    if (!decision.serve) return send(decision.status, decision.body);
    const detail = slimComparisonDetail({ ...entry, hash_url: id }, entry.final_report);
    res.set('Cache-Control', SLIM_DETAIL_CACHE_CONTROL);
    return res.json(detail);
  });
}
