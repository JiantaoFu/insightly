# App Review Insights MCP

A pay-per-call **MCP server for AI agents** that answers: *what do users complain about in app X, which features do they ask for, and how does X compare with its competitors?*

It serves **2,800+ already-analyzed iOS and Android apps and 24 head-to-head competitor comparisons** from [Insightly](https://insightly.top). Every answer is a **derived insight** (sentiment trend, ranked complaint categories, feature requests, opportunity scores) with a link to the full report. **No review text and no reviewer names are ever returned.**

> **Data is a cached snapshot.** Each report is an Insightly AI analysis of a sample of about 500 public store reviews, and most analyses are 2025 snapshots. This is not a live or real-time review feed. Apps without a cached report return `not_cached`, and those calls are free.

## Tools
| Tool | What it returns |
|---|---|
| `find_cached_app` | Find an analyzed app by name or developer and get its report id |
| `get_sentiment_trend` | Rating distribution, positive/negative share, trend over time |
| `get_complaint_categories` | Ranked pain-point categories with rough mention counts |
| `get_feature_requests` | Most-requested features (paraphrased) |
| `find_cached_comparison` | List cached competitor comparisons |
| `compare_apps` | A cached comparison, or a side-by-side of 2-5 cached apps |

## Connect (Standby, streamable HTTP)
MCP endpoint: `https://insightly-app--app-review-insights-mcp.apify.actor/mcp`

Send your Apify API token in the `Authorization` header:

```json
{
  "mcpServers": {
    "app-review-insights": {
      "url": "https://insightly-app--app-review-insights-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer <APIFY_TOKEN>" }
    }
  }
}
```

Clients that only accept a command can use `mcp-remote`:

```json
{
  "mcpServers": {
    "app-review-insights": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://insightly-app--app-review-insights-mcp.apify.actor/mcp", "--header", "Authorization: Bearer <APIFY_TOKEN>"]
    }
  }
}
```

## Pricing
Pay per event: **$0.02 per tool call that returns data** (`status: ok`). Calls that return `not_cached`, invalid input or an error are not charged.

## Limits
The server is read-only. It never scrapes the stores and never starts a new analysis. Upstream requests are capped at 50 per 15 minutes, with a 6 hour cache.

## Source
Built from the Insightly monorepo: the Actor wrapper is in `apify-actor/`, and it uses `packages/insightly-mcp` (MIT). Run `apify push` from the repository root.
