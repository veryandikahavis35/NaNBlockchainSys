/** Rolling-window latency percentiles (last N samples per stage) and counters. */
export class Metrics {
  private readonly samples = new Map<string, number[]>();
  readonly counters: Record<string, number> = {};
  private readonly startedAt = Date.now();
  private dayKey = new Date().toISOString().slice(0, 10);
  private readonly daily: Record<string, number> = {};

  constructor(private readonly window = 1000) {}

  observe(stage: string, ms: number) {
    if (!Number.isFinite(ms) || ms < 0) return;
    let arr = this.samples.get(stage);
    if (!arr) this.samples.set(stage, (arr = []));
    arr.push(ms);
    if (arr.length > this.window) arr.shift();
  }

  inc(name: string, by = 1) {
    this.counters[name] = (this.counters[name] ?? 0) + by;
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dayKey) {
      this.dayKey = today;
      for (const k of Object.keys(this.daily)) delete this.daily[k];
    }
    this.daily[name] = (this.daily[name] ?? 0) + by;
  }

  percentiles(stage: string): { n: number; p50: number; p95: number; p99: number } | null {
    const arr = this.samples.get(stage);
    if (!arr?.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
    return { n: s.length, p50: Math.round(q(0.5)), p95: Math.round(q(0.95)), p99: Math.round(q(0.99)) };
  }

  snapshot() {
    const latency: Record<string, ReturnType<Metrics["percentiles"]>> = {};
    for (const k of this.samples.keys()) latency[k] = this.percentiles(k);
    return { uptimeSec: Math.round((Date.now() - this.startedAt) / 1000), latencyMs: latency, counters: { ...this.counters }, today: { date: this.dayKey, ...this.daily } };
  }
}
