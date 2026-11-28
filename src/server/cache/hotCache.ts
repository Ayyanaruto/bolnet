/**
 * A tiny TTL cache for the hottest path.
 *
 * Purpose is latency, not storage: during a demo or a burst of calls about the
 * same crop, the first step of the request path should cost nothing. Durable
 * caching is the SQLite store's job, so this stays deliberately small and
 * forgetful, and is bounded so a long-running instance cannot grow without
 * limit from unique queries.
 */

interface Entry<V> {
  value: V;
  expiresAt: number;
}

export class HotCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 500;
    this.now = options.now ?? Date.now;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;

    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }

    // Re-insert so iteration order tracks recency, which makes the eviction
    // below least-recently-used rather than arbitrary.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Drops everything. Used after a refresh cycle writes new prices. */
  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
