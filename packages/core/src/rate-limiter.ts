/**
 * Token-bucket limiter shared by all RPC calls, so the app stays under the provider's
 * requests-per-second cap (Helius Free: 10 req/s -> default 8).
 */
export class RateLimiter {
  private tokens: number;
  private last: number;
  private readonly waiters: (() => void)[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private ratePerSec: number,
    private readonly burst = Math.max(1, Math.ceil(ratePerSec)),
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = burst;
    this.last = now();
  }

  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.ratePerSec);
    this.last = t;
  }

  /** Resolves when a request may be sent. FIFO. */
  acquire(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.drain();
    });
  }

  get rate(): number {
    return this.ratePerSec;
  }

  /** Changes the rate (e.g. adaptive backoff after HTTP 429). */
  setRate(ratePerSec: number) {
    this.refill();
    this.ratePerSec = Math.max(0.1, ratePerSec);
  }

  get pending(): number {
    return this.waiters.length;
  }

  private drain() {
    this.refill();
    while (this.waiters.length && this.tokens >= 1) {
      this.tokens -= 1;
      this.waiters.shift()!();
    }
    if (this.waiters.length && !this.timer) {
      const waitMs = Math.max(1, ((1 - this.tokens) / this.ratePerSec) * 1000);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain();
      }, waitMs);
    }
  }
}
