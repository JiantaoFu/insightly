import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

export const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

export const A = 'a'.repeat(32);
export const B = 'b'.repeat(32);
export const C = 'c'.repeat(32);

/** Paths the server is allowed to request. Anything else fails the test. */
export const ALLOWED_PATHS = ['/api/shared-app-report', '/api/quick-lookup', '/api/db-analyses', '/api/db-comparisons', '/api/shared-competitor-report'];

export interface FakeBackend {
  fetch: typeof fetch;
  calls: string[];
  /** Override a path's response: (url) => [status, body, headers?] */
  override: Map<string, (u: URL) => [number, unknown, Record<string, string>?]>;
}

export function fakeBackend(): FakeBackend {
  const calls: string[] = [];
  const override = new Map<string, (u: URL) => [number, unknown, Record<string, string>?]>();
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    calls.push(u.pathname + u.search);
    if (!ALLOWED_PATHS.includes(u.pathname)) throw new Error(`server requested a non-allowlisted path: ${u.pathname}`);
    const o = override.get(u.pathname);
    let status = 200;
    let body: unknown;
    let headers: Record<string, string> = {};
    if (o) [status, body, headers = {}] = o(u);
    else if (u.pathname === '/api/shared-app-report') {
      const id = u.searchParams.get('shareId');
      if (id === A) body = fx('app-report.json');
      else if (id === B) body = fx('app-report-2.json');
      else [status, body] = [404, { error: 'Report not found', code: 'not_found' }];
    } else if (u.pathname === '/api/quick-lookup') {
      const url = u.searchParams.get('url') || '';
      body = url.includes('com.fixture.photovault')
        ? { found: true, appTitle: 'PhotoVault Demo', shareLink: `https://insightly.top/shared-app-report/${A}` }
        : { found: false };
    } else if (u.pathname === '/api/db-analyses') body = fx('search-results.json');
    else if (u.pathname === '/api/db-comparisons') body = fx('comparisons.json');
    else if (u.pathname === '/api/shared-competitor-report') {
      if (u.searchParams.get('shareId') === C) body = fx('comparison-report.json');
      else [status, body] = [404, { code: 'not_found' }];
    }
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  }) as typeof fetch;
  return { fetch: f, calls, override };
}

/** Every sensitive string in all fixtures: review text, titles, user names, authors, ids, reply text. */
export function sensitiveStrings(): { texts: string[]; ids: string[] } {
  const texts = new Set<string>();
  const ids = new Set<string>();
  const walk = (v: unknown, inReviews = false) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, inReviews));
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (inReviews && typeof x === 'string') {
          if (['text', 'title', 'replyText'].includes(k)) texts.add(x);
          if (['userName', 'id', 'userImage'].includes(k)) ids.add(x);
        }
        if (k === 'author' && x && typeof x === 'object') ids.add(String((x as { name: string }).name));
        if (k === 'competitors' && typeof x === 'string') walk(JSON.parse(x), false);
        walk(x, inReviews || k === 'reviews');
      }
    }
  };
  for (const f of ['app-report.json', 'app-report-2.json', 'search-results.json', 'comparisons.json']) walk(fx(f));
  return { texts: [...texts], ids: [...ids] };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Fails if `output` contains any review text (6-word run), reviewer id/name, or a forbidden key. */
export function assertNoLeak(output: unknown, label = 'output'): void {
  const json = JSON.stringify(output);
  const n = ` ${norm(json)} `;
  const { texts, ids } = sensitiveStrings();
  for (const t of texts) {
    const w = norm(t).split(' ');
    for (let i = 0; i + 6 <= w.length; i++) {
      const g = w.slice(i, i + 6).join(' ');
      assert.ok(!n.includes(` ${g} `), `${label} leaks review text: "${g}"`);
    }
  }
  for (const id of ids) assert.ok(!n.includes(` ${norm(id)} `), `${label} leaks reviewer identifier/review id: "${id}"`);
  const keys = new Set<string>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.add(k.toLowerCase()); walk(x); }
  };
  walk(output);
  for (const bad of ['text', 'reviews', 'username', 'user_name', 'author', 'reviewer', 'reviewid', 'review_id', 'body', 'content', 'replytext', 'userimage', 'appdata'])
    assert.ok(!keys.has(bad), `${label} has forbidden key "${bad}"`);
}
