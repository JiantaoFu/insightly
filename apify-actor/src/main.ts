/**
 * Apify Standby Actor: pay-per-event wrapper around packages/insightly-mcp
 * (built from this monorepo via file:../packages/insightly-mcp — no npm publish).
 *
 * - Serves the six read-only Insightly tools over stateless streamable HTTP at /mcp.
 * - Charges the `tool-call` event once per call that returns status "ok".
 *   not_cached / invalid_input / rate_limited / error / blocked calls are free.
 * - Talks to the Insightly backend through the package's own limiter (<= 50 upstream
 *   requests / 15 min per process) and a 6 h in-memory cache, so a burst of agent
 *   traffic cannot take the backend down. Responsible for NOT adding retries here.
 */
import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { Actor, log } from 'apify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, InsightlyClient, InsightlyService, UpstreamLimiter } from 'insightly-mcp';

await Actor.init();

const baseUrl = process.env.INSIGHTLY_API_BASE_URL || 'https://insightly-5iyw.onrender.com';
const client = new InsightlyClient({ baseUrl, limiter: new UpstreamLimiter({ maxRequests: 50, windowMs: 15 * 60 * 1000 }) });
const inner = new InsightlyService({ client, cacheDir: null });

/** Wraps every service method: after a successful ("ok") result, charge one tool-call event. */
const service = new Proxy(inner, {
    get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== 'function' || !['findCachedApp', 'getSentimentTrend', 'getComplaintCategories', 'getFeatureRequests', 'findCachedComparison', 'compareApps'].includes(String(prop))) {
            return typeof v === 'function' ? v.bind(target) : v;
        }
        return async (...args: unknown[]) => {
            const result = await (v as (...a: unknown[]) => Promise<{ status?: string }>).apply(target, args);
            if (result?.status === 'ok') {
                const charge = await Actor.charge({ eventName: 'tool-call' });
                log.info('charged tool-call', { chargedCount: charge.chargedCount, eventChargeLimitReached: charge.eventChargeLimitReached });
            }
            return result;
        };
    },
}) as InsightlyService;

const readBody = (req: IncomingMessage) => new Promise<unknown>((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : undefined); } catch (e) { reject(e); } });
    req.on('error', reject);
});

const http = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
        // Apify Standby readiness probe
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
        return;
    }
    if (url.pathname !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only)' }, id: null }));
        return;
    }
    try {
        const body = await readBody(req);
        const ua = String(req.headers['user-agent'] || '').replace(/[^\w ./()-]/g, '').slice(0, 60) || 'http-client';
        const server = createServer({ service, clientHint: ua, onCall: (tool, c) => log.info(`tool ${tool} (client: ${c})`) });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => { transport.close(); server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
    } catch (e) {
        log.error('mcp request failed', { error: (e as Error).message });
        if (!res.headersSent) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Bad request' }, id: null }));
        }
    }
});

const port = Number(process.env.ACTOR_WEB_SERVER_PORT || process.env.APIFY_CONTAINER_PORT || 3000);
http.listen(port, () => log.info(`insightly MCP (Apify standby) listening on :${port}/mcp, backend ${baseUrl}`));
process.on('SIGINT', () => process.exit(0));
