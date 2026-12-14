// Crawler quality gate for /shared-app-report/<id> pages.
//
// Lives in server/ (the backend may be deployed without netlify/); shared by the edge prerender (netlify/edge-functions/prerender.ts: robots
// noindex,follow + X-Robots-Tag on pages below the gate) and the backend
// sitemap (server/utils/sitemap.js: those URLs are left out). Only crawler
// signals change; the page itself renders exactly the same for people.
//
// Threshold rationale (data pulled 2026-12-14 from production, 2,865
// analysis_reports rows sorted by total_reviews; see
// /workspace/handoffs/insightly-seo-drop/notes.md, "Recovery"):
//   reviews analyzed   reports
//   0-9                     50   (rank 1 = 0 reviews: the report itself says it
//                                 "cannot determine user sentiment")
//   10-49                   33
//   50-99                   24
//   >= 100               2,758   (100 is the Google Play scrape size: ranks
//                                 108..~1,400 are exactly 100; median 104;
//                                 p70+ = 500, the App Store scrape size)
// So 96.3% of reports reached the normal scrape size and the 107 below it are a
// sparse tail of store listings that simply did not have 100 reviews. With n
// reviews the uncertainty of any "share of users who complain about X" is
// roughly +/- 1/sqrt(n): +/-10 points at 100, +/-14 at 50, +/-20 at 25 -- below
// the scrape size the report's "top pain points" rest on a handful of reviews.
// Every report that earned a Search click in Oct-Nov 2026 had >= 100.
export const MIN_REVIEWS_FOR_INDEX = 100;

// Edge-only safety net (the sitemap cannot see report text without opening
// every storage zip): a report whose markdown is shorter than this is an
// empty/failed generation. All sampled real reports were >= 3,700 chars.
export const MIN_REPORT_CHARS_FOR_INDEX = 1500;

export const NOINDEX_FOLLOW = 'noindex,follow';

/**
 * @param {{ reviewsAnalyzed?: number|null, reportChars?: number|null }} m
 * @returns {{ indexable: boolean, reason: string|null }}
 *   Unknown values (null/undefined) never block indexing on their own.
 */
export function reportIndexability({ reviewsAnalyzed, reportChars } = {}) {
  if (Number.isFinite(reviewsAnalyzed) && reviewsAnalyzed < MIN_REVIEWS_FOR_INDEX) {
    return { indexable: false, reason: 'few-reviews' };
  }
  if (Number.isFinite(reportChars) && reportChars < MIN_REPORT_CHARS_FOR_INDEX) {
    return { indexable: false, reason: 'short-report' };
  }
  return { indexable: true, reason: null };
}
