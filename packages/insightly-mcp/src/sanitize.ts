/**
 * Privacy red line: tool output may contain ONLY derived insights.
 * Never raw review text, reviewer names/usernames, or review IDs.
 *
 * Three layers, all fail-closed:
 *  1. Allowlist: tool outputs are built field-by-field from explicit, typed
 *     values (see insights.ts). Upstream objects are never spread into output.
 *  2. Text cleaning (cleanText): every free-text string that came from an
 *     LLM-written report is stripped of quoted passages, blockquotes, @handles
 *     and "— name" attributions, then length-capped.
 *  3. Leak guard (assertSafeOutput): before a result leaves the server, the
 *     whole object is walked; any forbidden key, or any string that contains a
 *     reviewer name or a 6-word run of any review in the source report,
 *     throws PrivacyGuardError and the tool returns an error instead of data.
 */

export class PrivacyGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrivacyGuardError';
  }
}

/** Keys that may never appear anywhere in tool output (case-insensitive, exact). */
export const FORBIDDEN_KEYS = new Set([
  'text', 'body', 'content', 'comment', 'comments', 'review', 'reviews', 'reviewtext', 'review_text',
  'rawreview', 'rawreviews', 'quote', 'quotes', 'excerpt', 'excerpts', 'snippet', 'snippets',
  'username', 'user_name', 'user', 'users', 'author', 'authorname', 'author_name', 'reviewer',
  'reviewername', 'reviewer_name', 'nickname', 'handle', 'useravatar', 'userimage', 'userurl',
  'reviewid', 'review_id', 'reviewurl', 'replytext', 'replydate', 'criticalreviews', 'appdata',
]);

/** Every key that tool outputs are allowed to use. Anything else throws. */
export const ALLOWED_KEYS = new Set([
  // envelope
  'status', 'message', 'reportId', 'reportUrl', 'comparisonId', 'source', 'notes', 'disclaimer',
  'apps', 'app', 'results', 'count', 'query',
  // app identity (store metadata, not user data)
  'appTitle', 'developer', 'platform', 'storeUrl', 'analyzedAt', 'comparedAt',
  // numbers
  'averageRating', 'reviewsAnalyzed', 'ratingDistribution', '1', '2', '3', '4', '5',
  'period', 'granularity', 'buckets', 'reviewCount', 'positivePct', 'neutralPct', 'negativePct',
  'firstReviewAt', 'lastReviewAt', 'direction', 'changeInAvgRating',
  // derived text
  'category', 'summary', 'rank', 'approxMentions', 'mentionBasis', 'feature', 'subItems',
  'categories', 'featureRequests', 'trend', 'observations', 'sentiment', 'positiveThemes', 'negativeThemes',
  'painPointClusters', 'affectedApps', 'opportunities', 'frequency', 'severity', 'coverage', 'score',
  'verdict', 'topComplaintCategories', 'topFeatureRequests', 'perApp',
]);

const QUOTE_PAIRS: [string, string][] = [['"', '"'], ['“', '”'], ['„', '“'], ['«', '»'], ['「', '」'], ['『', '』']];
const MAX_TEXT = 240;

/** Remove quoted passages of 4+ words (short labels like "Memories" are kept). */
export function stripQuotedPassages(s: string): string {
  let out = s;
  for (const [open, close] of QUOTE_PAIRS) {
    const re = new RegExp(`${escapeRe(open)}([^${escapeRe(open)}${escapeRe(close)}]{1,800})${escapeRe(close)}`, 'g');
    out = out.replace(re, (m, inner: string) => (wordCount(inner) >= 4 || inner.length > 40 ? '[quote removed]' : m));
  }
  // single-quoted passages: 'like this one here'
  out = out.replace(/(^|[\s(])'([^']{1,800})'(?=[\s).,;:!?]|$)/g, (m, pre: string, inner: string) =>
    wordCount(inner) >= 4 ? `${pre}[quote removed]` : m);
  return out;
}

const SPEECH = 'said|says|wrote|writes|complained|complains|called|calls|noted|notes|mentioned|mentions|described|describes|reported|reports|claimed|claims|argued|added|stated|explained|lamented|put it';

export function cleanText(input: unknown, max = MAX_TEXT): string {
  if (typeof input !== 'string') return '';
  let s = input
    .replace(/<br\s*\/?>/gi, '; ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s*>.*$/gm, '') // blockquotes
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\$\$[^$]*\$\$/g, '');
  s = stripQuotedPassages(s);
  s = s
    .replace(/(^|\s)@[A-Za-z0-9_.-]{2,}/g, '$1') // @handles
    .replace(/\s[—–-]{1,2}\s*(?:user|reviewer|by)?\s*[A-Z][\w.]*(?:\s[A-Z][\w.]*)?\s*(?:\(\d★?\)|,\s*\d★)?\s*$/u, '') // trailing "— Jane D."
    .replace(/\b(?:user|reviewer)\s+[A-Za-z0-9_.-]+\s+(?:said|wrote|writes|says)\b/gi, 'a reviewer said')
    // reviewer attributions that the LLM report may carry over (names not always in the sampled reviews)
    .replace(/\b(Reviewers|Users|Customers|People)\s+(?:like|such as|including)\s+[^\s,;.]+(?:\s+(?:and|&)\s+[^\s,;.]+)?/g, '$1')
    .replace(new RegExp(`(^|[\\s(])(?:[A-Za-z][\\w.-]*\\d{2,}|[\\w.-]*_[\\w.-]+|[A-Z][a-z]+\\s[A-Z][a-z]*\\.?)(?=\\s+(?:${SPEECH})\\b)`, 'g'), '$1a reviewer')
    .replace(/(^|[\s(])(?=[\w.-]*_)(?=[\w.-]*\d)[A-Za-z][\w.-]*/g, '$1a reviewer') // handle-like tokens (underscore + digit) anywhere
    .replace(/\s+/g, ' ')
    .replace(/^[\s:;,.–—-]+/, '')
    .trim();
  if (s.length > max) s = s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
  return s;
}

/**
 * For text derived WITHOUT the raw reviews at hand (nothing to check names
 * against): remove the whole clause around every removed quote, so attributions
 * like "as BerryPilot said, [quote removed]" disappear with the quote.
 */
export function dropAttributedQuotes(s: string): string {
  const out = s
    .replace(/(^|[.!?;:—–]\s+|\s[—–-]\s+)([^.!?;:—–[]*?\[quote removed\][.!?)]*)/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/[\s;:,—–-]+$/, '')
    .trim();
  return out;
}

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ------------------------------------------------------------ leak guard ----

export interface SensitiveSource {
  /** Raw review bodies from the upstream report (never output). */
  reviewTexts: string[];
  /** Reviewer display names / usernames / review IDs from upstream. */
  identifiers: string[];
}

export function emptySensitive(): SensitiveSource {
  return { reviewTexts: [], identifiers: [] };
}

/** Collect review text and reviewer identifiers from any upstream object. */
export function collectSensitive(upstream: unknown, into: SensitiveSource = emptySensitive()): SensitiveSource {
  const TEXT_KEYS = new Set(['text', 'body', 'content', 'comment', 'review', 'reviewtext', 'title', 'replytext']);
  const ID_KEYS = new Set(['username', 'user_name', 'author', 'authorname', 'reviewer', 'reviewername', 'nickname',
    'id', 'reviewid', 'review_id', 'userurl', 'userimage', 'url']);
  const ALWAYS_ID_KEYS = new Set(['username', 'user_name', 'reviewer', 'reviewername', 'authorname', 'nickname', 'reviewid', 'review_id']);
  const walk = (v: unknown, inReviews: boolean) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, inReviews));
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (typeof x === 'string' || typeof x === 'number') {
        const sx = String(x).trim();
        if (inReviews && TEXT_KEYS.has(lk) && sx.length >= 12) into.reviewTexts.push(sx);
        else if ((inReviews && ID_KEYS.has(lk)) || ALWAYS_ID_KEYS.has(lk)) {
          if (sx.length >= 3) into.identifiers.push(sx);
        }
      } else if (x && typeof x === 'object' && lk === 'author') {
        walk({ author: (x as Record<string, unknown>).name ?? '' }, true);
      }
      walk(x, inReviews || lk === 'reviews' || lk === 'criticalreviews');
    }
  };
  walk(upstream, false);
  return into;
}

const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function shingles(s: string, n: number): Set<string> {
  const w = norm(s).split(' ').filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}

export const SHINGLE_WORDS = 6;

const GENERIC_IDS = new Set(['a google user', 'google user', 'anonymous', 'user', 'reviewer', 'unknown']);

export class LeakDetector {
  private readonly grams = new Set<string>();
  private exempt: string[] = [];
  /** True when built from no raw reviews at all (e.g. slim comparison data): name/quote heuristics are all we have. */
  readonly blind: boolean;
  private readonly shortTexts: string[] = [];
  private readonly ids: string[];

  /**
   * @param exempt app metadata (title, developer) that may legitimately appear
   *   in output even if a reviewer happens to use it as a name.
   */
  constructor(src: SensitiveSource, exempt: string[] = []) {
    this.blind = src.reviewTexts.length === 0 && src.identifiers.length === 0;
    for (const t of src.reviewTexts) {
      const g = shingles(t, SHINGLE_WORDS);
      if (g.size === 0) {
        const n = norm(t);
        if (n.length >= 12) this.shortTexts.push(n); // short reviews: match whole text
      }
      g.forEach((x) => this.grams.add(x));
    }
    const ex = exempt.map(norm).filter(Boolean);
    this.exempt = ex.sort((a, b) => b.length - a.length);
    // a review title like "Google Photos" must not block the app's own name
    this.shortTexts = this.shortTexts.filter((t) => !ex.some((e) => e.includes(t)));
    this.ids = [...new Set(src.identifiers.map((s) => norm(s)))]
      .filter((s) => s.length >= 3 && !GENERIC_IDS.has(s) && !ex.some((e) => ` ${e} `.includes(` ${s} `)))
      .sort((a, b) => b.length - a.length);
  }

  /** Returns a reason string if `s` leaks review text or an identifier. */
  check(s: string): string | null {
    const n = norm(s);
    if (!n) return null;
    for (const g of shingles(s, SHINGLE_WORDS)) if (this.grams.has(g)) return `contains a ${SHINGLE_WORDS}-word run of a review`;
    let rest = ` ${n} `;
    for (const e of this.exempt) rest = rest.split(` ${e} `).join('   ');
    for (const t of this.shortTexts) if (rest.includes(t)) return 'contains a full review';
    const padded = ` ${n} `;
    for (const id of this.ids) if (padded.includes(` ${id} `)) return 'contains a reviewer identifier';
    return null;
  }

  /**
   * Used while assembling output: replaces reviewer identifiers with
   * "a reviewer", and drops the whole string ('') if it still reproduces
   * review text.
   */
  scrub(s: string): string {
    let out = s;
    for (const id of this.ids) {
      const pattern = id.split(' ').map(escapeRe).join('[^\\p{L}\\p{N}]+');
      out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'giu'), 'a reviewer');
    }
    return this.check(out) ? '' : out;
  }
}

/**
 * Final gate. Walks the output; throws on any forbidden/unknown key or any
 * leaking string. Fails closed: the caller turns this into a tool error.
 */
export function assertSafeOutput(output: unknown, detector?: LeakDetector, path = '$'): void {
  if (Array.isArray(output)) {
    output.forEach((x, i) => assertSafeOutput(x, detector, `${path}[${i}]`));
    return;
  }
  if (output && typeof output === 'object') {
    for (const [k, v] of Object.entries(output as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (FORBIDDEN_KEYS.has(lk)) throw new PrivacyGuardError(`forbidden key "${k}" at ${path}`);
      if (!ALLOWED_KEYS.has(k)) throw new PrivacyGuardError(`key "${k}" at ${path} is not on the output allowlist`);
      assertSafeOutput(v, detector, `${path}.${k}`);
    }
    return;
  }
  if (typeof output === 'string' && detector) {
    const why = detector.check(output);
    if (why) throw new PrivacyGuardError(`string at ${path} ${why}`);
  }
}
