import type { Config } from "@netlify/edge-functions";
import { caseRedirect } from "../edge-lib/case-redirect.js";

// 301 mixed-case page URLs to their lower-case form (see edge-lib/case-redirect.js).
// Unknown paths return undefined, so Netlify continues to the normal 404.
export default (request: Request) => {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const location = caseRedirect(request.url);
  if (!location) return;
  return new Response(null, {
    status: 301,
    headers: { location, "cache-control": "public, max-age=3600", "x-insightly-case-redirect": "1" },
  });
};

// Only paths with an upper-case letter and no dot (so never /assets/*.js etc.).
export const config: Config = {
  pattern: "^/[^.]*[A-Z][^.]*$",
};
