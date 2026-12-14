// Run: npm run test:prerender
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sanitizeHtml, renderPosts, moduleSource, readPostMap, OUT_FILE } from './build-blog-content.mjs';
import { BLOG_CONTENT } from '../netlify/edge-lib/blog-content.js';
import { BLOG_POSTS } from '../netlify/edge-lib/blog-posts.js';

test('sanitizeHtml: allow-list tags/attrs, safe URLs only, scripts removed', () => {
  const dirty = '<div class="x"><h2 onclick="alert(1)">Hi</h2><script>alert(1)<\/script><style>p{}</style>' +
    '<a href="javascript:alert(1)">bad</a><a href="/app" target="_blank" class="button">ok</a>' +
    '<a href="https://example.com/x?a=1&amp;b=2">ext</a><img src="data:image/png;base64,AAA" alt="d">' +
    '<img src="/blogs/a.webp" alt="A &quot;q&quot;" width="10" height="5" onerror="x()"><iframe src="https://e"></iframe><custom-el>t</custom-el></div>';
  const out = sanitizeHtml(dirty);
  assert.ok(!/<script|<style|<iframe|onclick|onerror|javascript:|class=|target=|data:image/i.test(out), out);
  assert.ok(out.includes('<h2>Hi</h2>'));
  assert.ok(out.includes('<a>bad</a>'), 'unsafe href dropped, text kept');
  assert.ok(out.includes('<a href="/app">ok</a>'));
  assert.ok(out.includes('<a href="https://example.com/x?a=1&amp;b=2" rel="noopener">ext</a>'));
  assert.ok(out.includes('<img src="/blogs/a.webp" alt="A &quot;q&quot;" width="10" height="5" loading="lazy">'));
  assert.ok(out.includes('t') && !out.includes('custom-el'));
  assert.ok(!out.includes('<div'), 'wrapper divs unwrapped');
});

test('blog-content.js: one entry per blog post, full article, one h1, safe', () => {
  assert.deepEqual(Object.keys(BLOG_CONTENT).sort(), BLOG_POSTS.map((p) => p.slug).sort());
  for (const p of BLOG_POSTS) {
    const html = BLOG_CONTENT[p.slug];
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, p.slug);
    assert.ok((html.match(/<h2[\s>]/g) || []).length >= 3, p.slug + ' has section headings');
    assert.ok(html.replace(/<[^>]+>/g, '').length > p.description.length * 5, p.slug + ' is more than the summary');
    assert.ok(!/<script|\son\w+=|javascript:/i.test(html), p.slug);
    for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.match(href, /^(https?:\/\/|\/(?!\/)|#|mailto:)/, p.slug);
  }
});

test('readPostMap matches src/blog/Posts.ts slugs', () => {
  assert.deepEqual(readPostMap().map((p) => p.slug).sort(), BLOG_POSTS.map((p) => p.slug).sort());
});

test('blog-content.js is up to date with src/blog/content/*.tsx', async () => {
  const fresh = moduleSource(await renderPosts());
  assert.equal(readFileSync(OUT_FILE, 'utf8'), fresh, 'run: node scripts/build-blog-content.mjs');
});
