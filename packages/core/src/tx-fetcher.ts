export interface TxFetcherOptions {
  /** Waits before each attempt of one round (ms). */
  delaysMs?: number[];
  /** A signature still unreadable this long after the first attempt is given up. */
  giveUpMs?: number;
  /** A round failed: the signature stays pending (final = false) or is given up (final = true). */
  onFail?: (sig: string, info: { tries: number; reason: string; final: boolean }) => void;
  /** Read after at least one failed attempt. */
  onRecover?: (sig: string, info: { tries: number; ms: number }) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Reads each signature's transaction exactly once. getTransaction can return null (or fail) shortly after
 * the notification, so a signature counts as done only after it was read: a failed one stays in pending()
 * and the caller passes it to fetch() again later.
 */
export class TxFetcher<T> {
  private readonly done = new Set<string>();
  private readonly inflight = new Set<string>();
  private readonly failed = new Map<string, { since: number; tries: number }>();

  constructor(private readonly get: (sig: string) => Promise<T | null>, private readonly o: TxFetcherOptions = {}) {}

  markDone(sig: string) {
    this.done.add(sig);
  }

  /** Signatures that failed and are waiting for another round. */
  pending(): string[] {
    return [...this.failed.keys()].filter((s) => !this.inflight.has(s));
  }

  /** The transaction, or null when it was already handled, is being fetched now, or could not be read this round. */
  async fetch(sig: string): Promise<T | null> {
    if (this.done.has(sig) || this.inflight.has(sig)) return null;
    this.inflight.add(sig);
    const now = this.o.now ?? Date.now;
    const sleep = this.o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const st = this.failed.get(sig) ?? { since: now(), tries: 0 };
    let reason = "";
    try {
      for (const d of this.o.delaysMs ?? [0, 400, 800, 1500, 2500]) {
        if (d > 0) await sleep(d);
        st.tries++;
        try {
          const tx = await this.get(sig);
          if (tx) {
            this.done.add(sig);
            this.failed.delete(sig);
            if (st.tries > 1) this.o.onRecover?.(sig, { tries: st.tries, ms: now() - st.since });
            return tx;
          }
          reason = "belum tersedia di RPC";
        } catch (e) {
          reason = e instanceof Error ? e.message : String(e);
        }
      }
      const final = now() - st.since >= (this.o.giveUpMs ?? 300_000);
      if (final) {
        this.failed.delete(sig);
        this.done.add(sig);
      } else this.failed.set(sig, st);
      this.o.onFail?.(sig, { tries: st.tries, reason, final });
      return null;
    } finally {
      this.inflight.delete(sig);
    }
  }
}
