import { describe, expect, it } from "vitest";
import { QuotaGuard, SolanaRpcProvider, fetchUsage, isQuotaError, parseUsage } from "../src/index.ts";

const body = (rem: number, extra: object = {}) => ({ creditsRemaining: rem, creditsUsed: 1_000_000 - rem, prepaidCreditsRemaining: 0, prepaidCreditsUsed: 0, creditCycle: { start: "2026-12-24", end: "2027-01-24" }, subscriptionDetails: { creditsLimit: 1_000_000, plan: "free" }, ...extra });
const at = (usedPct: number) => ({ usedPct, left: 0, total: 0, resets: null });

describe("Helius usage", () => {
  it("computes the used share, prepaid credits included", () => {
    expect(parseUsage(body(20_000))).toMatchObject({ left: 20_000, total: 1_000_000, resets: "2027-01-24" });
    expect(parseUsage(body(20_000))!.usedPct).toBeCloseTo(98);
    expect(parseUsage(body(0, { prepaidCreditsRemaining: 1_000_000 }))!.usedPct).toBeCloseTo(50);
    expect(parseUsage({})).toBeNull();
    expect(parseUsage(null)).toBeNull();
  });
  it("sends the key as a header only and never puts it in an error", async () => {
    let url = "", key = "";
    const ok = (async (u: string, i: RequestInit) => { url = u; key = (i.headers as Record<string, string>)["X-Api-Key"]!; return new Response(JSON.stringify(body(500_000))); }) as unknown as typeof fetch;
    expect((await fetchUsage("https://x.test/?api-key=SECRET", "proj", ok)).usedPct).toBeCloseTo(50);
    expect(url).toBe("https://admin-api.helius.xyz/v0/admin/projects/proj/usage");
    expect(key).toBe("SECRET");
    const bad = (async () => new Response("no", { status: 400 })) as unknown as typeof fetch;
    const e = await fetchUsage("https://x.test/?api-key=SECRET", "proj", bad).catch((x: Error) => x.message);
    expect(e).toContain("400"); expect(e).not.toContain("SECRET");
  });
  it("tells an empty quota from an ordinary rate limit", () => {
    expect(isQuotaError(429, "max usage reached")).toBe(true);
    expect(isQuotaError(429, "rate limited")).toBe(false);
    expect(isQuotaError(200, "max usage reached")).toBe(false);
  });
});

describe("QuotaGuard", () => {
  it("warns once at 98% and stops only when no position is open", () => {
    const g = new QuotaGuard(98);
    expect(g.read(at(97.9))).toBeNull(); expect(g.mustStop(0)).toBe(false); expect(g.blocked).toBe(false);
    expect(g.read(at(98))).toBe("warn"); expect(g.read(at(98.4))).toBeNull();
    expect(g.mustStop(2)).toBe(false); expect(g.mustStop(1)).toBe(false); expect(g.mustStop(0)).toBe(true);
    expect(g.blocked).toBe(true);
    expect(g.read(at(1))).toBe("recovered"); expect(g.mustStop(0)).toBe(false);
  });
  it("stops at once when empty and recovers after a quiet time", () => {
    let t = 0; const g = new QuotaGuard(98, 1000, () => t);
    expect(g.hit()).toBe("exhausted"); expect(g.hit()).toBeNull(); expect(g.mustStop(2)).toBe(true);
    t = 900; g.hit(); t = 1500; expect(g.tick()).toBeNull();
    t = 2000; expect(g.tick()).toBe("recovered"); expect(g.blocked).toBe(false);
  });
});

describe("SolanaRpcProvider quota", () => {
  it("reports an empty quota but not a plain 429", async () => {
    for (const [text, n] of [["max usage reached", 1], ["slow down", 0]] as const) {
      let hits = 0;
      const p = new SolanaRpcProvider({ rpcUrl: "http://x", wsUrl: "ws://x", onQuotaExhausted: () => hits++, fetchFn: (async () => new Response(text, { status: 429 })) as unknown as typeof fetch });
      await expect(p.rpc("getSlot", [], 0)).rejects.toThrow("429");
      expect(hits).toBe(n);
    }
  });
});
