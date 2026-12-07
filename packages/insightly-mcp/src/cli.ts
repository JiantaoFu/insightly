#!/usr/bin/env node
/**
 * insightly-mcp — read-only MCP server for Insightly's cached reports.
 *   stdio (default):  npx insightly-mcp
 *   HTTP:             npx insightly-mcp --http [--port 3333] [--host 127.0.0.1]
 */
import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, InsightlyClient, InsightlyService, VERSION } from './server.js';
import { UpstreamLimiter } from './limiter.js';
import { ConfigError, resolveBaseUrl } from './config.js';

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, d?: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

if (flag('help') || flag('h')) {
  process.stderr.write(`insightly-mcp ${VERSION}
Usage: insightly-mcp                       (stdio, the supported mode)
       insightly-mcp --http [--port 3333] [--host 127.0.0.1]   (experimental, local only)
Env:   INSIGHTLY_API_BASE_URL       backend base URL (default https://insightly-5iyw.onrender.com);
                                    https only, http allowed for localhost; INSIGHTLY_API_BASE is a legacy alias
       INSIGHTLY_MCP_MAX_REQUESTS   upstream requests per window (default 20, hard cap 50)
       INSIGHTLY_MCP_WINDOW_MIN     window minutes (default 15, minimum 15)
       INSIGHTLY_MCP_CACHE_DIR      derived-result cache dir (default ~/.cache/insightly-mcp; "off" disables)
       INSIGHTLY_MCP_LOG_FILE       optional JSONL log of tool calls (tool, client, time)
`);
  process.exit(0);
}
if (flag('version')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

const maxRequests = Math.min(50, Math.max(1, Number(process.env.INSIGHTLY_MCP_MAX_REQUESTS) || 20));
// never allow a faster rate than 50 per 15 min (the backend allows 100/IP/15 min, shared with the website)
const windowMin = Math.max(15, Number(process.env.INSIGHTLY_MCP_WINDOW_MIN) || 15);
const cacheEnv = process.env.INSIGHTLY_MCP_CACHE_DIR;
const cacheDir = cacheEnv === 'off' ? null : cacheEnv || join(homedir(), '.cache', 'insightly-mcp');
const logFile = process.env.INSIGHTLY_MCP_LOG_FILE;

let baseUrl: { url: string; from: string };
try {
  baseUrl = resolveBaseUrl(process.env);
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  process.stderr.write(`[insightly-mcp] configuration error: ${e.message}\n`);
  process.exit(2);
}

// One limiter + client + cache per process: all sessions share the budget.
const client = new InsightlyClient({
  baseUrl: baseUrl.url,
  limiter: new UpstreamLimiter({ maxRequests, windowMs: windowMin * 60 * 1000 }),
});
const service = new InsightlyService({ client, cacheDir });
const onCall = (tool: string, clientName: string) => {
  process.stderr.write(`[insightly-mcp] tool ${tool} (client: ${clientName})\n`);
  if (logFile) {
    try {
      appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), tool, client: clientName }) + '\n');
    } catch {
      /* best-effort */
    }
  }
};

process.stderr.write(`[insightly-mcp] ${VERSION} backend=${client.baseUrl}${baseUrl.from === 'default' ? '' : ` (from ${baseUrl.from})`} limit=${maxRequests}/${windowMin}min cache=${cacheDir ?? 'memory-only'}\n`);

if (flag('http')) {
  const port = Number(opt('port', process.env.PORT || '3333'));
  const host = opt('host', '127.0.0.1')!;
  const readBody = (req: IncomingMessage) => new Promise<unknown>((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : undefined);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
  const httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: VERSION, upstreamUsedInWindow: client.limiter.used(), limit: maxRequests }));
      return;
    }
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      // Stateless mode: no server-initiated streams / sessions.
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only)' }, id: null }));
      return;
    }
    try {
      const body = await readBody(req);
      // stateless HTTP: initialize and tools/call hit different server instances, so fall back to the User-Agent
      const ua = String(req.headers['user-agent'] || '').replace(/[^\w ./()-]/g, '').slice(0, 60) || 'http-client';
      const server = createServer({ service, onCall, clientHint: ua });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: `Bad request: ${(e as Error).message}` }, id: null }));
      }
    }
  });
  httpServer.listen(port, host, () => process.stderr.write(`[insightly-mcp] streamable HTTP on http://${host}:${port}/mcp\n`));
} else {
  const server = createServer({ service, onCall });
  await server.connect(new StdioServerTransport());
}
