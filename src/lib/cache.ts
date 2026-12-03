// A cache that expires and has a ceiling.
//
// The market data layer used to cache in a plain Map described as holding
// results "for the lifetime of the server process". That is fine for a page
// somebody opens, runs a backtest on, and closes. It is wrong for a process
// that stays up all day, in two separate ways.
//
// Stale reads. The live snapshot asks for the window `isoDaysAgo(1100)` to
// `todayIso()`, and the cache key is the symbol plus those two dates. Both
// dates only change when the UTC calendar day rolls over. So a process that
// fetches SPY at 00:05 UTC serves that same answer for the next 23 hours and
// 55 minutes, and the key does not roll until 7pm Eastern, which is after the
// US close. Every bar printed during the session is invisible until the next
// day. The page looks live, the `asOf` timestamp moves, and the prices do not.
//
// Unbounded growth. Nothing was ever deleted. Each symbol on each new UTC day
// is a new key holding roughly 1,100 bars, and the old keys stay forever. A
// process that runs all day for a few weeks across a handful of symbols keeps
// every one of them.
//
// So: a time to live per entry, and a hard cap with least recently used
// eviction. Counters come with it, because a cache you cannot see the hit rate
// of is a cache you cannot tune.

export type CacheStats = {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  /** Entries dropped because they were past their time to live. */
  expired: number;
  /** Entries dropped to stay under maxEntries. */
  evicted: number;
  /** Writes that replaced a key already present. */
  replaced: number;
};

type Entry<T> = {
  value: T;
  storedAt: number;
  expiresAt: number;
};

/**
 * A bounded cache whose entries expire.
 *
 * Recency is the insertion order of the backing Map: a hit deletes and
 * reinserts the key, which moves it to the end, so the first key the iterator
 * yields is always the least recently used one.
 *
 * `now` is injectable so the tests can move time without sleeping.
 */
export class TtlCache<T> {
  private map = new Map<string, Entry<T>>();
  private hits = 0;
  private misses = 0;
  private expiredCount = 0;
  private evictedCount = 0;
  private replacedCount = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`TtlCache needs a positive integer maxEntries, got ${maxEntries}`);
    }
  }

  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (this.now() >= entry.expiresAt) {
      this.map.delete(key);
      this.expiredCount += 1;
      this.misses += 1;
      return undefined;
    }
    // Refresh recency so this key is not the next one evicted.
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`TtlCache needs a positive ttlMs, got ${ttlMs}`);
    }
    if (this.map.has(key)) {
      this.map.delete(key);
      this.replacedCount += 1;
    }
    const at = this.now();
    this.map.set(key, { value, storedAt: at, expiresAt: at + ttlMs });
    this.evictOverflow();
  }

  /**
   * How much longer the entry stays valid, in milliseconds, or null when the
   * key is absent or already past its time to live. Reading this does not
   * count as a hit, because the health endpoint asks and is not a caller.
   */
  ageOf(key: string): { ageMs: number; remainingMs: number } | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    const at = this.now();
    if (at >= entry.expiresAt) return null;
    return { ageMs: at - entry.storedAt, remainingMs: entry.expiresAt - at };
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  /** Drop everything already past its time to live. Returns how many went. */
  prune(): number {
    const at = this.now();
    let dropped = 0;
    for (const [key, entry] of this.map) {
      if (at >= entry.expiresAt) {
        this.map.delete(key);
        dropped += 1;
      }
    }
    this.expiredCount += dropped;
    return dropped;
  }

  stats(): CacheStats {
    return {
      size: this.map.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      expired: this.expiredCount,
      evicted: this.evictedCount,
      replaced: this.replacedCount
    };
  }

  private evictOverflow(): void {
    while (this.map.size > this.maxEntries) {
      // Prefer dropping something already dead over something still useful.
      const dead = this.firstExpiredKey();
      const victim = dead ?? this.map.keys().next().value;
      if (victim === undefined) return;
      this.map.delete(victim);
      if (dead !== undefined) this.expiredCount += 1;
      else this.evictedCount += 1;
    }
  }

  private firstExpiredKey(): string | undefined {
    const at = this.now();
    for (const [key, entry] of this.map) {
      if (at >= entry.expiresAt) return key;
    }
    return undefined;
  }
}
