/**
 * Search-mode switch for /api/db-analyses.
 *
 * Default behaviour is unchanged for the website: when ENABLE_RAG=true, a
 * search first goes through the embedding (RAG) path and falls back to the
 * plain ilike search. Clients that must never cost an embedding call (the
 * insightly-mcp server, scripts) send `searchMode=text`, which is a
 * server-side guarantee: the RAG function is not even invoked.
 */

/** Only an explicit "text" opts out of RAG; anything else keeps the old behaviour. */
export function isTextOnlySearch(searchMode) {
  const v = Array.isArray(searchMode) ? searchMode[0] : searchMode;
  return typeof v === 'string' && v.trim().toLowerCase() === 'text';
}

export function ragAllowed({ env = process.env, searchMode } = {}) {
  return env.ENABLE_RAG === 'true' && !isTextOnlySearch(searchMode);
}

/**
 * Returns the RAG citations for `search`, or null when the RAG path must not
 * be used (disabled, or text-only requested). `ragSearch` is only called when
 * allowed, so text-only requests can never reach the embedding service.
 */
export async function findRagCitations({ search, searchMode, env = process.env, ragSearch }) {
  if (!ragAllowed({ env, searchMode })) return null;
  const { citations } = await ragSearch(search, { write: () => {} });
  return citations || [];
}
