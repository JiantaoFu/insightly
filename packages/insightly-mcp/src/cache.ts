/**
 * Small TTL cache for DERIVED (already sanitized) results. Optional disk
 * persistence so repeated runs of `npx insightly-mcp` don't re-hit the
 * backend. Raw upstream payloads (which contain review text) are never
 * written to disk.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

interface Entry<T> {
  v: T;
  exp: number;
}

export class TtlCache<T> {
  private readonly mem = new Map<string, Entry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 500,
    private readonly dir: string | null = null,
    private readonly now: () => number = Date.now,
  ) {
    if (dir) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch {
        this.dir = null;
      }
    }
  }

  private file(key: string): string | null {
    return this.dir ? join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`) : null;
  }

  get(key: string): T | undefined {
    const m = this.mem.get(key);
    if (m && m.exp > this.now()) return m.v;
    if (m) this.mem.delete(key);
    const f = this.file(key);
    if (f && existsSync(f)) {
      try {
        const e = JSON.parse(readFileSync(f, 'utf8')) as Entry<T> & { key: string };
        if (e.key === key && e.exp > this.now()) {
          this.mem.set(key, { v: e.v, exp: e.exp });
          return e.v;
        }
      } catch {
        /* corrupt entry: ignore */
      }
    }
    return undefined;
  }

  set(key: string, v: T, ttlMs = this.ttlMs): void {
    const exp = this.now() + ttlMs;
    this.mem.set(key, { v, exp });
    if (this.mem.size > this.maxEntries) this.mem.delete(this.mem.keys().next().value as string);
    const f = this.file(key);
    if (f) {
      try {
        writeFileSync(f, JSON.stringify({ key, exp, v }));
      } catch {
        /* disk cache is best-effort */
      }
    }
  }
}
