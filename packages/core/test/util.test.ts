import { describe, expect, it } from "vitest";
import { Metrics, RateLimiter } from "../src/index.ts";

describe("RateLimiter", () => {
  it("allows a burst then spaces requests at the configured rate", async () => {
    const l = new RateLimiter(20, 2);
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 6 }, () => l.acquire()));
    const elapsed = performance.now() - t0;
    // 2 immediate + 4 at 20/s => ~200ms
    expect(elapsed).toBeGreaterThanOrEqual(170);
    expect(elapsed).toBeLessThan(600);
  });
});

describe("Metrics", () => {
  it("computes nearest-rank percentiles over a rolling window", () => {
    const m = new Metrics(100);
    for (let i = 1; i <= 100; i++) m.observe("x", i);
    expect(m.percentiles("x")).toEqual({ n: 100, p50: 50, p95: 95, p99: 99 });
    for (let i = 0; i < 100; i++) m.observe("x", 1000);
    expect(m.percentiles("x")?.p50).toBe(1000);
    m.observe("x", -1);
    expect(m.percentiles("y")).toBeNull();
  });

  it("counts", () => {
    const m = new Metrics();
    m.inc("a");
    m.inc("a", 2);
    expect(m.snapshot().counters.a).toBe(3);
  });
});
