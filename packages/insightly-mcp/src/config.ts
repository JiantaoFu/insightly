/**
 * Backend base URL configuration.
 *
 * Default: the direct Render URL. Override with INSIGHTLY_API_BASE_URL
 * (INSIGHTLY_API_BASE is accepted as a legacy alias). The value is validated so a
 * typo or a hostile environment cannot send requests over plain http to a remote
 * host, or smuggle credentials/query strings into every request.
 */
export const DEFAULT_API_BASE = 'https://insightly-5iyw.onrender.com';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** Validates and normalises a base URL (no trailing slash). Throws ConfigError. */
export function validateBaseUrl(input: string, source = 'base URL'): string {
  const raw = input.trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${source} is not a valid URL: "${raw.slice(0, 80)}"`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new ConfigError(`${source} must use https (or http for localhost); got "${u.protocol}"`);
  }
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) {
    throw new ConfigError(`${source} must use https; plain http is only allowed for localhost / 127.0.0.1 / [::1] (got host "${u.hostname}")`);
  }
  if (u.username || u.password) throw new ConfigError(`${source} must not contain credentials`);
  if (u.search || u.hash) throw new ConfigError(`${source} must not contain a query string or fragment`);
  if (!u.hostname) throw new ConfigError(`${source} has no host`);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * Picks the base URL: INSIGHTLY_API_BASE_URL, else legacy INSIGHTLY_API_BASE, else the default.
 * Empty values count as unset.
 */
export function resolveBaseUrl(env: Record<string, string | undefined> = process.env): { url: string; from: 'default' | 'INSIGHTLY_API_BASE_URL' | 'INSIGHTLY_API_BASE' } {
  for (const name of ['INSIGHTLY_API_BASE_URL', 'INSIGHTLY_API_BASE'] as const) {
    const v = env[name];
    if (v && v.trim()) return { url: validateBaseUrl(v, name), from: name };
  }
  return { url: DEFAULT_API_BASE, from: 'default' };
}
