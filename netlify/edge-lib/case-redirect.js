// Mixed-case URLs (/Blog, /For-Teams, /SHARE/<id>, ...). Netlify matches
// redirects and edge-function paths case-sensitively, so these fell through to
// the `/*` rule: HTTP 404 + "Page Not Found | Insightly" head, while
// react-router (case-insensitive) still rendered the real page -- a 404 for
// crawlers and a "Page Not Found" page_view in GA. If the lower-cased path is
// a real page, 301 there (trailing slash dropped in the same hop, query kept);
// otherwise leave the request alone so it stays a real 404.
import { BLOG_POSTS } from './blog-posts.js';
import { isShareId } from './prerender-core.js';

// Keep in sync with src/App.tsx (routes-sync.test.mjs checks this).
export const LOWERCASE_PAGES = new Set([
  '/', '/for-teams', '/app', '/app-insights', '/ai-visibility', '/competitor-insights', '/chat',
  '/payment-success', '/payment-cancel', '/account', '/blog', '/privacy', '/login', '/extension',
  '/terms', '/refund',
  ...BLOG_POSTS.map((p) => `/blog/${p.slug}`),
]);
const REPORT_RE = /^\/(shared-app-report|shared-competitor-report|share)\/([^/]+)$/;

export function caseRedirect(href) {
  const url = new URL(href);
  if (!/[A-Z]/.test(url.pathname)) return null;
  const path = url.pathname.replace(/\/+$/, '').toLowerCase() || '/';
  const m = path.match(REPORT_RE);
  if (!LOWERCASE_PAGES.has(path) && !(m && isShareId(m[2]))) return null;
  return `${url.origin}${path}${url.search}`;
}
