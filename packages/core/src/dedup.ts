/**
 * Deduplication: returns true exactly once per key ("claim").
 * Durable guarantee comes from the UNIQUE(event_key) constraint in Postgres;
 * these stores are the fast path and are safe to lose (e.g. Redis flush).
 */
export interface DedupStore {
  /** Atomically claims the key. true = first time seen, false = duplicate. */
  claim(key: string): Promise<boolean>;
  /** Releases a claim so the event can be retried (used when processing fails). */
  release(key: string): Promise<void>;
}

export class InMemoryDedupStore implements DedupStore {
  private readonly seen = new Map<string, number>();
  constructor(
    private readonly ttlMs = 24 * 60 * 60 * 1000,
    private readonly maxEntries = 200_000,
    private readonly now: () => number = Date.now,
  ) {}

  async claim(key: string): Promise<boolean> {
    const t = this.now();
    const exp = this.seen.get(key);
    if (exp !== undefined && exp > t) return false;
    this.seen.set(key, t + this.ttlMs);
    if (this.seen.size > this.maxEntries) {
      // Evict oldest insertion (Map preserves insertion order).
      const first = this.seen.keys().next().value;
      if (first !== undefined) this.seen.delete(first);
    }
    return true;
  }

  async release(key: string): Promise<void> {
    this.seen.delete(key);
  }
}

/** Minimal surface of ioredis used here, so tests can stub it. */
export interface RedisLike {
  set(key: string, value: string, mode: "EX", ttl: number, flag: "NX"): Promise<"OK" | null>;
  del(key: string): Promise<number>;
}

export class RedisDedupStore implements DedupStore {
  constructor(
    private readonly redis: RedisLike,
    private readonly ttlSeconds = 24 * 60 * 60,
    private readonly prefix = "swi:dedup:",
  ) {}

  async claim(key: string): Promise<boolean> {
    const res = await this.redis.set(this.prefix + key, "1", "EX", this.ttlSeconds, "NX");
    return res === "OK";
  }

  async release(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }
}
