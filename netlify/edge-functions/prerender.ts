import type { Config, Context } from "@netlify/edge-functions";
import {
  SITE,
  PAGE_CSS,
  applyBody,
  applyHead,
  applyGoneHead,
  applyHeroCopy,
  backendHeaders,
  classifyReportLookup,
  competitorHeading,
  competitorMeta,
  extractSummary,
  FALLBACK_CDN_CACHE,
  FALLBACK_RETRY_AFTER,
  FALLBACK_STATUS,
  NOINDEX_PAGES,
  NOT_FOUND,
  normalizeUrl,
  renderBlogListMain,
  renderBlogPostMain,
  renderNotFoundMain,
  STATIC_PAGES,
  fallbackReason,
  fetchFailure,
  GONE_CSS,
  firstHeading,
  hasMainMarkers,
  isShareId,
  renderAppReportMain,
  renderCompetitorReportMain,
  renderGoneMain,
  renderInsightsMain,
  renderSignInMain,
} from "../edge-lib/prerender-core.js";
import { BLOG_LIST, BLOG_POSTS } from "../edge-lib/blog-posts.js";
import { BLOG_CONTENT } from "../edge-lib/blog-content.js";
import { NOINDEX_FOLLOW, reportIndexability } from "../../server/utils/reportQuality.js";

// Per-request "prerender" for SEO-critical routes.
//
// The site is a Vite SPA: every route used to get the same index.html (home
// title, home description, no body), so to Google every report page looked
// identical. This edge function takes the built index.html (context.next())
// and, per route, rewrites <title>/description/canonical/OG/Twitter and swaps
// the skeleton <main> for real, crawlable content. React then replaces #root
// as usual; report data is embedded as JSON so the SPA renders the same
// content immediately instead of flashing a spinner and fetching it again.
//
// Replaces the old social-cards.ts, which did head-only rewrites for social
// crawler user-agents. This runs for everyone (no UA sniffing / cloaking).
//
// Failure mode: on any backend error/timeout we return the plain SPA shell
// (what the site served before this change) and mark it uncacheable.
//
// Gone reports: only when the backend DEFINITIVELY says a shared report does
// not exist / has expired (404 {code:"not_found"} / 410 {code:"expired"}), or
// the id cannot be a share id at all, we answer 410 with a small noindex
// "expired" page instead of the 200 home shell (which Google treated as a
// duplicate of the home page). See classifyReportLookup().

const BACKEND = Netlify.env.get("PRERENDER_BACKEND") || "https://insightly-5iyw.onrender.com"; // keep in sync with netlify.toml redirects
const BACKEND_TIMEOUT_MS = 10000;
// Shared with Render (server/utils/prerenderRateLimit.js): gives these backend
// calls their own rate-limit budget. Unset -> no header, same as before.
// Never log this value.
const PRERENDER_SECRET = Netlify.env.get("PRERENDER_SHARED_SECRET") || "";

// CDN cache for successful renders (`cache: "manual"` below). Netlify purges
// these on every deploy, so a new index.html / asset hashes always win.
// stale-while-revalidate keeps pages instant even if Render is cold, and only
// one request per URL per window goes to the backend.
const CACHE_REPORT = "public, durable, s-maxage=86400, stale-while-revalidate=604800";
const CACHE_LIST = "public, durable, s-maxage=3600, stale-while-revalidate=86400";
const CACHE_STATIC = "public, durable, s-maxage=86400, stale-while-revalidate=604800";
// Short: re-running an analysis for the same app recreates the report under
// the same id (md5 of the store URL), so a cached 410 must not linger.
const CACHE_GONE = "public, durable, s-maxage=600";

const HOME = {
  title: "Find Your Next Product Idea in Competitors' 1-Star Reviews | Insightly",
  description:
    "Paste any App Store or Google Play link. Get an AI report of what users hate, what they wish existed, and the feature gaps you can build into a business.",
};

// Copy mirrors COPY.teams in src/pages/Home.tsx.
const TEAMS = {
  title: "Insightly for Teams: Competitive Intelligence from App Reviews",
  description:
    "Give your product and ASO team sentiment trends, feature-gap analysis, and SWOT comparisons built from real competitor app reviews.",
  heading: "Turn Competitor App Reviews Into Your Team’s Competitive Intelligence",
  subtitle:
    "Track what users love and hate about competing apps — sentiment trends, feature-request themes, and SWOT comparisons your product and ASO team can act on every sprint.",
  cta: { label: "Book a Demo", href: "https://calendly.com/jeromyfu-/insightly-top-demo", external: true },
};

// Copy mirrors src/pages/AppInsightsPage.tsx.
const INSIGHTS = {
  title: "Comprehensive App Analysis Archive | Insightly",
  heading: "Comprehensive App Analysis Archive",
  description:
    "Explore our comprehensive database of app analyses. We provide in-depth insights into app performance, user reviews, and developer reputation.",
  pageSize: 15, // must match <DBAnalysesList pageSize={15}> so the SPA can reuse it
};

// /app is the paid "Analyze my app ($1)" entry point.
const ANALYZE = {
  title: "Analyze My App's Reviews ($1) | Insightly",
  description:
    "Paste any App Store or Google Play link and get an AI report of user pain points, requested features, and startup opportunities in minutes.",
};

type BackendResult = { status: number; body: any; failure?: "timeout" | "network" };

async function backendJson(path: string): Promise<BackendResult> {
  try {
    const res = await fetch(`${BACKEND}${path}`, {
      headers: backendHeaders(PRERENDER_SECRET),
      signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: null, failure: fetchFailure(err) as "timeout" | "network" };
  }
}

// classifyReportLookup() takes null for "no response".
const responded = (api: BackendResult | null) => (api && !api.failure ? api : null);

function respond(html: string, origin: Response, cdnCache: string | null, status = 200): Response {
  const headers = new Headers(origin.headers);
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "public, max-age=0, must-revalidate");
  headers.set("netlify-cdn-cache-control", cdnCache || FALLBACK_CDN_CACHE);
  headers.set("x-insightly-prerender", cdnCache ? "rendered" : "fallback");
  return new Response(html, { status, headers });
}

// reason: why we fell back (x-insightly-fallback-reason), e.g. backend-429,
// backend-503, timeout, network, bad-payload, no-match, unexpected-shell, error.
function passthrough(origin: Response, html: string, reason = "no-match"): Response {
  const res = respond(html, origin, null, origin.status);
  res.headers.set("x-insightly-fallback-reason", reason);
  return res;
}

// Backend could not answer for a report page (429 / 5xx / timeout / bad
// payload): 503 + Retry-After + no-store, self canonical. Never a 200 copy of
// the home page (GSC "Soft 404" / "Duplicate without user-selected canonical").
function reportUnavailable(canonicalPath: string, origin: Response, html: string, reason: string): Response {
  html = applyHead(html, {
    title: "Report temporarily unavailable | Insightly",
    description: "This report is temporarily unavailable. Please try again in a moment.",
    canonical: `${SITE}${canonicalPath}`,
    jsonLd: null,
  });
  const res = respond(html, origin, null, FALLBACK_STATUS);
  res.headers.set("x-insightly-fallback-reason", reason);
  res.headers.set("retry-after", FALLBACK_RETRY_AFTER);
  return res;
}

function notFound(origin: Response, html: string): Response {
  html = applyHead(html, { ...NOT_FOUND, canonical: null, robots: "noindex", jsonLd: null });
  html = applyBody(html, { main: renderNotFoundMain(), css: PAGE_CSS + GONE_CSS });
  const res = respond(html, origin, CACHE_GONE, 404);
  res.headers.set("x-insightly-prerender", "not-found");
  res.headers.set("x-robots-tag", "noindex");
  return res;
}

function gone(shareId: string, reportType: "app" | "competitor", reason: string, origin: Response, html: string): Response {
  html = applyGoneHead(html);
  html = applyBody(html, {
    main: renderGoneMain({ reportType }),
    css: PAGE_CSS + GONE_CSS,
    // Lets the SPA render the same expired view on its first render (no spinner, no refetch).
    data: { kind: "report-gone", shareId, reportType, reason },
  });
  const res = respond(html, origin, CACHE_GONE, 410);
  res.headers.set("x-insightly-prerender", `gone:${reason}`);
  res.headers.set("x-robots-tag", "noindex");
  return res;
}

async function renderAppReport(shareId: string, origin: Response, html: string) {
  const api = isShareId(shareId)
    ? await backendJson(`/api/shared-app-report?shareId=${encodeURIComponent(shareId)}`)
    : null;
  const lookup = classifyReportLookup(shareId, responded(api), (b: any) => !!b.appDetails);
  if (lookup.result === "gone") return gone(shareId, "app", lookup.reason!, origin, html);
  if (lookup.result !== "ok") return reportUnavailable(`/shared-app-report/${shareId}`, origin, html, fallbackReason(api));
  const { appDetails, report } = api!.body;
  const appName = appDetails.title || "App";
  // Same title/description rule as ShareReportView.tsx (updateMetadata).
  const title = `${appName} Review Analysis Report | Insightly`;
  const description =
    extractSummary(String(report || "")) ||
    `AI-powered review analysis for ${appName}: user sentiment, key pain points and feature requests mined from app store reviews.`;
  // Crawler quality gate (server/utils/reportQuality.js): thin reports
  // stay fully usable for people but ask search engines not to index them
  // (links are still followed). The backend sitemap leaves the same ones out.
  const quality = reportIndexability({
    reviewsAnalyzed: Array.isArray(appDetails.reviews) ? appDetails.reviews.length : null,
    reportChars: String(report || "").trim().length,
  });
  html = applyHead(html, {
    title,
    description,
    robots: quality.indexable ? undefined : NOINDEX_FOLLOW,
    // /share/:id is the pre-Feb-2025 path for the same report: keep serving
    // it (it is in Google's index), canonicalised to /shared-app-report/:id.
    canonical: `${SITE}/shared-app-report/${shareId}`,
    ogType: "article",
    image: appDetails.icon || undefined,
    imageAlt: `${appName} icon`,
    twitterCard: appDetails.icon ? "summary" : undefined,
    jsonLd: null,
  });
  html = applyBody(html, {
    main: renderAppReportMain({ appDetails, report }),
    css: PAGE_CSS,
    // Only the review fields ShareReportView/ReviewPreview/CSV export use.
    data: {
      kind: "app-report",
      shareId,
      report,
      appDetails: {
        ...appDetails,
        reviews: Array.isArray(appDetails.reviews)
          ? appDetails.reviews.map((r: any) => ({
            id: r?.id, score: r?.score, userName: r?.userName, text: r?.text, timestamp: r?.timestamp,
          }))
          : appDetails.reviews,
      },
    },
  });
  const res = respond(html, origin, CACHE_REPORT, 200);
  if (!quality.indexable) {
    res.headers.set("x-robots-tag", "noindex, follow");
    res.headers.set("x-insightly-quality", quality.reason!);
  }
  return res;
}

async function renderCompetitorReport(shareId: string, origin: Response, html: string) {
  const api = isShareId(shareId)
    ? await backendJson(`/api/shared-competitor-report?shareId=${encodeURIComponent(shareId)}`)
    : null;
  const lookup = classifyReportLookup(shareId, responded(api), (b: any) => !!b.report);
  if (lookup.result === "gone") return gone(shareId, "competitor", lookup.reason!, origin, html);
  if (lookup.result !== "ok") return reportUnavailable(`/shared-competitor-report/${shareId}`, origin, html, fallbackReason(api));
  const report = String(api!.body.report);
  // Title/description built only from facts in the report (app names, ranked
  // pain points / negative themes); falls back to the old heading-based copy.
  const meta = competitorMeta(report);
  const { title, description } = meta;
  const heading = competitorHeading(report, meta);
  html = applyHead(html, {
    title,
    description,
    canonical: `${SITE}/shared-competitor-report/${shareId}`,
    ogType: "article",
    jsonLd: null,
  });
  html = applyBody(html, {
    main: renderCompetitorReportMain({ report, heading }),
    css: PAGE_CSS,
    data: { kind: "competitor-report", shareId, report },
  });
  // Competitor reports live only in the backend's in-memory cache and vanish
  // on a backend restart: cache for an hour, not a day.
  return respond(html, origin, CACHE_LIST, 200);
}

async function renderInsights(origin: Response, html: string) {
  html = applyHead(html, {
    title: INSIGHTS.title,
    description: INSIGHTS.description,
    canonical: `${SITE}/app-insights`,
    jsonLd: null,
  });
  const api = await backendJson(
    `/api/db-analyses?page=1&limit=${INSIGHTS.pageSize}&sortBy=timestamp&sortOrder=desc`,
  );
  if (api.failure || api.status !== 200 || !Array.isArray(api.body?.results)) {
    // Head is still right; body falls back to the nav-only shell.
    const res = respond(html, origin, null, 200);
    res.headers.set("x-insightly-fallback-reason", fallbackReason(api));
    return res;
  }
  const results = api.body.results.filter((r: any) => r?.appDetails && r?.metadata?.hashUrl);
  const items = results.map((r: any) => ({
    hashUrl: r.metadata.hashUrl,
    title: r.appDetails.title || "App",
    developer: r.appDetails.developer || "",
    platform: r.appDetails.platform || "",
    icon: r.appDetails.icon || "",
    avgRating: r.reviewsSummary?.averageRating,
  }));
  // Slim copy for the SPA (the raw API payload carries every review: ~1.5 MB).
  const slim = results.map((r: any) => ({
    shareLink: `${SITE}/shared-app-report/${r.metadata.hashUrl}`,
    appDetails: {
      title: r.appDetails.title,
      description: String(r.appDetails.description || "").slice(0, 400),
      developer: r.appDetails.developer,
      icon: r.appDetails.icon,
      url: r.appDetails.url,
      platform: r.appDetails.platform,
    },
    reviewsSummary: r.reviewsSummary,
    analysisDate: r.analysisDate,
    metadata: r.metadata,
  }));
  html = applyBody(html, {
    main: renderInsightsMain({
      title: INSIGHTS.heading,
      intro: INSIGHTS.description,
      items,
      total: api.body.pagination?.total,
    }),
    css: PAGE_CSS,
    data: { kind: "db-analyses", pageSize: INSIGHTS.pageSize, results: slim, pagination: api.body.pagination },
  });
  return respond(html, origin, CACHE_LIST, 200);
}

export default async (request: Request, context: Context) => {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const url = new URL(request.url);
  // One URL per page: 301 trailing slash / upper-case share id / /index.html (query kept; no loops).
  const preferred = normalizeUrl(request.url);
  if (preferred) {
    return new Response(null, {
      status: 301,
      headers: { location: preferred, "cache-control": "public, max-age=3600", "x-insightly-prerender": "redirect" },
    });
  }
  const path = url.pathname || "/";

  const origin = await context.next();
  const type = origin.headers.get("content-type") || "";
  if (!type.includes("text/html")) return origin;
  let html = await origin.text();
  if (!hasMainMarkers(html)) return passthrough(origin, html, "unexpected-shell"); // leave it alone

  try {
    if (path === "/") {
      // Query strings (?ref=producthunt) canonicalise to the bare home URL.
      html = applyHead(html, { ...HOME, canonical: `${SITE}/` });
      return respond(html, origin, CACHE_STATIC);
    }
    if (path === "/for-teams") {
      html = applyHead(html, { title: TEAMS.title, description: TEAMS.description, canonical: `${SITE}/for-teams` });
      html = applyHeroCopy(html, TEAMS);
      return respond(html, origin, CACHE_STATIC);
    }
    if (path === "/app") {
      html = applyHead(html, { ...ANALYZE, canonical: `${SITE}/app`, jsonLd: null });
      // Logged-out view (what crawlers get); logged-in users see the analyzer once React loads.
      html = applyBody(html, { main: renderSignInMain({ heading: "Analyze my app ($1)" }), css: PAGE_CSS });
      return respond(html, origin, CACHE_STATIC);
    }
    if (path === "/app-insights") {
      return await renderInsights(origin, html);
    }
    if (path === "/blog") {
      html = applyHead(html, { title: BLOG_LIST.title, description: BLOG_LIST.description, canonical: `${SITE}/blog`, jsonLd: null });
      html = applyBody(html, { main: renderBlogListMain({ ...BLOG_LIST, posts: BLOG_POSTS }), css: PAGE_CSS });
      return respond(html, origin, CACHE_STATIC);
    }
    if (path.startsWith("/blog/")) {
      const post = BLOG_POSTS.find((p) => `/blog/${p.slug}` === path);
      if (!post) return notFound(origin, html); // was a 200 home shell (soft 404)
      // Full article body (generated from src/blog/content/*.tsx by
      // scripts/build-blog-content.mjs); falls back to title + summary.
      const content = (BLOG_CONTENT as Record<string, string>)[post.slug];
      html = applyHead(html, {
        title: `${post.title} | Insightly Blog`,
        description: post.description,
        canonical: `${SITE}/blog/${post.slug}`,
        ogType: "article",
        image: `${SITE}${post.banner}`,
        jsonLd: null,
      });
      html = applyBody(html, { main: renderBlogPostMain(post, content), css: PAGE_CSS });
      return respond(html, origin, CACHE_STATIC);
    }
    if (STATIC_PAGES[path]) {
      const page = STATIC_PAGES[path];
      html = applyHead(html, { title: page.title, description: page.description, canonical: `${SITE}${path}`, jsonLd: null });
      // Own visible heading/intro instead of the home page's hero copy (duplicate body text).
      html = applyHeroCopy(html, { heading: page.heading, subtitle: page.description, cta: null });
      return respond(html, origin, CACHE_STATIC);
    }
    if (NOINDEX_PAGES[path]) {
      html = applyHead(html, { title: NOINDEX_PAGES[path], description: HOME.description, canonical: null, robots: "noindex", jsonLd: null });
      const res = respond(html, origin, CACHE_STATIC);
      res.headers.set("x-robots-tag", "noindex");
      return res;
    }

    const [section, id, ...rest] = path.split("/").filter(Boolean);
    // Single path segment only. Ids that are not md5 share ids (e.g. the
    // Feb-2025 /share/<url-encoded store URL> links) never reach the backend:
    // classifyReportLookup() reports them as gone.
    if (!id || rest.length) return notFound(origin, html);
    if (section === "shared-app-report" || section === "share") return await renderAppReport(id, origin, html);
    if (section === "shared-competitor-report") return await renderCompetitorReport(id, origin, html);
  } catch (err) {
    console.error("prerender failed", path, err);
    return passthrough(origin, html, "error");
  }
  return passthrough(origin, html);
};

export const config: Config = {
  path: [
    "/", "/for-teams", "/app", "/app-insights", "/ai-visibility", "/shared-app-report/*", "/shared-competitor-report/*", "/share/*",
    "/blog", "/blog/*", "/privacy", "/terms", "/refund", "/extension", "/index.html",
    // bare section roots: netlify.toml's /shared-app-report/* (and /share/*) also matches these and served
    // a 200 home shell (soft 404 / duplicate); the edge answers them 404 + noindex
    "/shared-app-report", "/shared-competitor-report", "/share",
    "/login", "/account", "/chat", "/competitor-insights", "/payment-success", "/payment-cancel",
    // trailing-slash variants (Netlify matches paths exactly) so they get the 301
    "/for-teams/", "/app/", "/app-insights/", "/ai-visibility/", "/blog/", "/privacy/", "/terms/", "/refund/", "/extension/", "/login/",
    "/shared-app-report/", "/shared-competitor-report/",
  ],
  cache: "manual",
};
