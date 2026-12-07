#!/usr/bin/env node
// Local mock of the Insightly backend's read-only endpoints, serving the
// SYNTHETIC leak-bait fixtures in test/fixtures. For MCP Inspector / manual
// testing without touching production:
//   node scripts/fixture-server.mjs            # http://127.0.0.1:8787
//   INSIGHTLY_API_BASE_URL=http://127.0.0.1:8787 node dist/cli.js
// SLIM=off emulates an older backend deploy (slim routes answer with an HTML 404).
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const port = Number(process.env.PORT || 8787);
const fx = (n) => JSON.parse(readFileSync(new URL(`../test/fixtures/${n}`, import.meta.url), 'utf8'));
const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32);
let hits = 0;
let embeddings = 0; // searches that would have used embeddings on a backend with ENABLE_RAG=true
const slim = process.env.SLIM !== 'off';

createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits++;
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    process.stderr.write(`[fixture-server] #${hits} ${req.method} ${u.pathname}${u.search} -> ${status}\n`);
  };
  if (req.method !== 'GET') return send(405, { error: 'read-only fixture server' });
  const slimDetail = /^\/api\/slim\/comparisons\/([0-9a-f]{32})$/i.exec(u.pathname);
  if ((u.pathname.startsWith('/api/slim/')) && !slim) {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end(`<!DOCTYPE html><pre>Cannot GET ${u.pathname}</pre>`);
    process.stderr.write(`[fixture-server] #${hits} GET ${u.pathname} -> 404 (slim off)\n`);
    return;
  }
  if (slimDetail) return slimDetail[1] === C ? send(200, fx('comparison-slim-detail.json')) : send(404, { error: 'Comparison not found', code: 'not_found' });
  switch (u.pathname) {
    case '/api/slim/comparisons':
      return send(200, fx('comparisons-slim.json'));
    case '/api/slim/apps': {
      const q = (u.searchParams.get('q') || '').toLowerCase();
      const all = fx('apps-slim.json');
      all.results = all.results.filter((r) => `${r.appTitle} ${r.developer}`.toLowerCase().includes(q));
      return send(200, all);
    }
    case '/api/shared-app-report': {
      const id = u.searchParams.get('shareId');
      if (id === A) return send(200, fx('app-report.json'));
      if (id === B) return send(200, fx('app-report-2.json'));
      return send(404, { error: 'Report not found', code: 'not_found' });
    }
    case '/api/quick-lookup': {
      const url = u.searchParams.get('url') || '';
      if (url.includes('com.fixture.photovault')) return send(200, { found: true, appTitle: 'PhotoVault Demo', shareLink: `https://insightly.top/shared-app-report/${A}` });
      if (url.includes('id1234567890')) return send(200, { found: true, appTitle: 'SnapShelf Demo', shareLink: `https://insightly.top/shared-app-report/${B}` });
      return send(200, { found: false });
    }
    case '/api/db-analyses': {
      if (u.searchParams.get('searchMode') !== 'text') process.stderr.write(`[fixture-server] WARNING: search without searchMode=text (embeddings run #${++embeddings})\n`);
      const q = (u.searchParams.get('search') || '').toLowerCase();
      const all = fx('search-results.json');
      all.results = all.results.filter((r) => !q || `${r.appDetails.title} ${r.appDetails.developer}`.toLowerCase().includes(q));
      return send(200, all);
    }
    case '/api/db-comparisons':
      return send(200, fx('comparisons.json'));
    case '/api/shared-competitor-report':
      return u.searchParams.get('shareId') === C ? send(200, fx('comparison-report.json')) : send(404, { code: 'not_found' });
    case '/api/__429':
      return send(429, { error: 'Too many requests' });
    default:
      return send(404, { error: 'not a read-only endpoint in this fixture server' });
  }
}).listen(port, '127.0.0.1', () => process.stderr.write(`[fixture-server] http://127.0.0.1:${port} (synthetic fixtures only)\n`));
