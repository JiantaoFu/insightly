# App Store & Google Play Review Insights (MCP)

A pay-per-call **MCP server for AI agents** that answers: *what do users complain about in app X, which features do they ask for, and how does X compare with its competitors?*

It serves **2,860+ already-analyzed iOS and Android apps and 24 head-to-head competitor comparisons** from [Insightly](https://insightly.top). Every answer is a **derived insight** (sentiment trend, ranked complaint categories, feature requests, opportunity scores) with a link to the full report. **No review text and no reviewer names are ever returned.**

> Data is a cached snapshot (AI analysis of ~500 sampled public reviews per app); many reports date from 2025. It is not a live review feed. Apps without a cached report return `not_cached` and are **free**.

## Tools
| Tool | What it returns |
|---|---|
| `find_cached_app` | Find an analyzed app by name or developer → report id |
| `get_sentiment_trend` | Rating distribution, positive/negative share, trend over time |
| `get_complaint_categories` | Ranked pain-point categories with rough mention counts |
| `get_feature_requests` | Most-requested features (paraphrased) |
| `find_cached_comparison` | List cached competitor comparisons |
| `compare_apps` | A cached comparison, or a side-by-side of 2-5 cached apps |

## Connect (Standby, streamable HTTP)
URL: `https://<your-apify-username>--app-review-insights-mcp.apify.actor/mcp` with header `Authorization: Bearer <APIFY_TOKEN>`.

```json
{ "mcpServers": { "insightly": { "url": "https://<user>--app-review-insights-mcp.apify.actor/mcp",
  "headers": { "Authorization": "Bearer <APIFY_TOKEN>" } } } }
```
Prefer local and free? After the package is on npm: `npx -y insightly-mcp` (stdio, MIT). From a checkout: `npx /path/to/packages/insightly-mcp`.

## Develop / push (monorepo)

This Actor is built from the Insightly repo. It depends on `packages/insightly-mcp` via a `file:` path, not the npm registry, so `apify push` works before any npm publish.

From the **repository root** (the directory that contains `.actor/` and `Dockerfile`):

```bash
# local run (no Apify account needed)
cd apify-actor && npm install && npm run build
ACTOR_WEB_SERVER_PORT=3355 node dist/main.js

# deploy (after `apify login`)
apify push
```


## Pricing
Pay per event: **$0.02 per tool call that returns data** (`status: ok`). `not_cached`, invalid input and errors are not charged.

## Limits
The server is read-only, never scrapes the stores and never starts an analysis. Upstream requests are capped at 50 per 15 minutes with a 6 h cache.
