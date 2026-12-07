#!/usr/bin/env node
// Local mock of the Insightly backend's read-only endpoints, serving the
// SYNTHETIC leak-bait fixtures in test/fixtures. For MCP Inspector / manual
// testing without touching production:
//   node scripts/fixture-server.mjs            # http://127.0.0.1:8787
//   INSIGHTLY_API_BASE=http://127.0.0.1:8787 node dist/cli.js
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const port = Number(process.env.PORT || 8787);
const fx = (n) => JSON.parse(readFileSync(new URL(`../test/fixtures/${n}`, import.meta.url), 'utf8'));
const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32);
let hits = 0;

createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits++;
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    process.stderr.write(`[fixture-server] #${hits} ${req.method} ${u.pathname}${u.search} -> ${status}\n`);
  };
  if (req.method !== 'GET') return send(405, { error: 'read-only fixture server' });
  switch (u.pathname) {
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
