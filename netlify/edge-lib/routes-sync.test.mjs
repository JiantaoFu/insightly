// Every client route in src/App.tsx must be served as a page by Netlify.
// Regression guard for /ai-visibility (added to App.tsx + main nav on
// 2026-11-08 without a netlify.toml rule): it fell through to the `/*` rule
// and every direct load got HTTP 404 + "Page Not Found | Insightly".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const appRoutes = [...read('../../src/App.tsx').matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]).filter((p) => p !== '*');

// [[redirects]] blocks in file order (the first match wins on Netlify).
const redirects = read('../../netlify.toml').split('[[redirects]]').slice(1).map((b) => ({
  from: (b.match(/from\s*=\s*"([^"]+)"/) || [])[1],
  status: Number((b.match(/status\s*=\s*(\d+)/) || [])[1]),
}));
const edgePaths = [...read('../edge-functions/prerender.ts').match(/path:\s*\[([\s\S]*?)\]/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

// "/shared-app-report/:shareId" -> sample concrete path "/shared-app-report/x"
const sample = (route) => route.replace(/:[^/]+/g, 'x');
const matches = (pattern, path) => (pattern.endsWith('/*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path);

test('App.tsx routes are found by the route parser', () => {
  assert.ok(appRoutes.length >= 15, `only ${appRoutes.length} routes parsed`);
  assert.ok(appRoutes.includes('/ai-visibility'));
});

test('every App.tsx route is served as a page (not the /* 404 rule)', () => {
  for (const route of appRoutes) {
    const path = sample(route);
    const first = redirects.find((r) => r.from && matches(r.from, path));
    // A netlify.toml 200 rule is required even for edge-handled routes: the edge
    // function's context.next() otherwise gets the /* 404.html shell (noindex head).
    assert.ok(first && first.status === 200 && first.from !== '/*',
      `${route}: first netlify.toml match is ${first?.from} (${first?.status}); add a 200 rule`);
  }
});

test('trailing-slash variant of every edge-handled single-segment page is mapped (gets the 301)', () => {
  for (const p of edgePaths) {
    if (p === '/' || p.endsWith('/') || p.includes('*') || p === '/index.html') continue;
    if (p.split('/').length !== 2) continue; // blog/report children are covered by "/blog/*" etc.
    if (['/chat', '/competitor-insights', '/payment-success', '/payment-cancel', '/account'].includes(p)) continue; // noindex app routes
    assert.ok(edgePaths.includes(`${p}/`) || edgePaths.includes(`${p}/*`), `${p}/ missing from edge config`);
  }
});

// ------------------------------------------------ mixed-case redirects ----
import { caseRedirect, LOWERCASE_PAGES } from './case-redirect.js';
import { BLOG_POSTS } from './blog-posts.js';
const BLOG_SLUG_PATHS = BLOG_POSTS.map((p) => `/blog/${p.slug}`);

test('case-redirect: LOWERCASE_PAGES covers every static App.tsx route', () => {
  for (const r of appRoutes.filter((p) => !p.includes(':'))) assert.ok(LOWERCASE_PAGES.has(r), r);
});

test('case-redirect: 301 targets for mixed-case page URLs, null otherwise', () => {
  const S = 'https://insightly.top';
  const id = '8dfb27c823310914bbd25455c63d115c';
  assert.equal(caseRedirect(`${S}/Blog`), `${S}/blog`);
  assert.equal(caseRedirect(`${S}/BLOG/`), `${S}/blog`);
  assert.equal(caseRedirect(`${S}/For-Teams?utm_source=x`), `${S}/for-teams?utm_source=x`);
  assert.equal(caseRedirect(`${S}/AI-Visibility`), `${S}/ai-visibility`);
  assert.equal(caseRedirect(`${S}/Blog/Find-App-Ideas`), `${S}/blog/find-app-ideas`);
  assert.equal(caseRedirect(`${S}/Shared-App-Report/${id}`), `${S}/shared-app-report/${id}`);
  assert.equal(caseRedirect(`${S}/SHARE/${id.toUpperCase()}`), `${S}/share/${id}`);
  // already lower-case: untouched (prerender's normalizeUrl owns those)
  assert.equal(caseRedirect(`${S}/blog`), null);
  assert.equal(caseRedirect(`${S}/shared-app-report/${id}`), null);
  // unknown pages stay real 404s
  assert.equal(caseRedirect(`${S}/Nope`), null);
  assert.equal(caseRedirect(`${S}/Blog/Not-A-Post`), null);
  assert.equal(caseRedirect(`${S}/Share/SomeThing`), null);
  // never a self-redirect / chain
  for (const u of [`${S}/Blog/`, `${S}/SHARE/${id.toUpperCase()}/`]) assert.equal(caseRedirect(caseRedirect(u)), null, u);
});

test('case-redirect edge pattern: mixed-case paths only, never assets', () => {
  const src = read('../edge-functions/case-redirect.ts');
  const re = new RegExp(src.match(/pattern:\s*"([^"]+)"/)[1]);
  assert.ok(re.test('/Blog') && re.test('/SHARE/abc') && re.test('/Blog/Find-App-Ideas'));
  assert.ok(!re.test('/blog') && !re.test('/assets/index-B7xQ.js') && !re.test('/favicon.svg') && !re.test('/og-image.PNG'));
});

test('bare report-section roots are edge-mapped (a toml /x/* rule also matches /x -> 200 shell otherwise)', () => {
  for (const r of redirects.filter((r) => r.status === 200 && /^\/[^/]+\/\*$/.test(r.from || '') && !(r.from || '').match(/^\/(api|auth|app-store|google-play)\//))) {
    const root = r.from.slice(0, -2);
    if (root === '/blog') continue; // /blog is a real page
    assert.ok(edgePaths.includes(root), `${root} not in edge config: it would get the 200 app shell`);
  }
});

// ---------------------------------------------------------- sitemap ----
import { STATIC_ROUTES } from '../../server/utils/sitemap.js';

test('sitemap static routes are real, lower-case, indexable pages (incl. /ai-visibility)', () => {
  const pages = new Set([...appRoutes.filter((p) => !p.includes(':')), ...BLOG_SLUG_PATHS]);
  for (const r of STATIC_ROUTES) assert.ok(pages.has(r.path), `${r.path} in sitemap but not a page`);
  assert.ok(STATIC_ROUTES.some((r) => r.path === '/ai-visibility'));
});

test('unknown /blog/:slug renders NotFound and does not client-redirect to /blog', () => {
  const post = read('../../src/pages/BlogPostPage.tsx');
  const app = read('../../src/App.tsx');
  const nf = read('../../src/pages/NotFound.tsx');
  assert.match(post, /import NotFound from '\.\/NotFound'/);
  assert.match(post, /if \(!post\)[\s\S]*return <NotFound \/>/);
  assert.doesNotMatch(post, /Navigate/);
  assert.doesNotMatch(post, /to=["']\/blog["']/);
  assert.match(app, /import NotFound from '\.\/pages\/NotFound'/);
  assert.match(app, /path="\*" element={<NotFound \/>}/);
  assert.match(nf, /Page Not Found \| Insightly/);
  assert.match(nf, /noindex/);
});
