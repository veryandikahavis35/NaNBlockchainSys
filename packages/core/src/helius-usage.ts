/**
 * Watches the Helius credit quota. On 2026-12-24 the credits ran out while two real positions were open and the bot could
 * no longer sell. From `warnPct` used credits: warn at once, keep trading until no real position is open, then stop buying.
 * When Helius refuses because the quota is empty: stop buying at once.
 */
export interface HeliusUsage { usedPct: number; left: number; total: number; resets: string | null }

/** Helius' answer when the credits are gone (an ordinary rate limit has another text). */
export const isQuotaError = (status: number, text: string) => status === 429 && /max usage/i.test(text);

/** Parses GET /v0/admin/projects/{id}/usage; null when the numbers are missing. */
export function parseUsage(j: unknown): HeliusUsage | null {
  const o = (j ?? {}) as { creditsRemaining?: unknown; prepaidCreditsRemaining?: unknown; prepaidCreditsUsed?: unknown; creditCycle?: { end?: unknown }; subscriptionDetails?: { creditsLimit?: unknown } };
  const limit = o.subscriptionDetails?.creditsLimit, rem = o.creditsRemaining;
  if (typeof limit !== "number" || typeof rem !== "number" || !(limit > 0)) return null;
  const n = (x: unknown) => (typeof x === "number" && x > 0 ? x : 0);
  const left = rem + n(o.prepaidCreditsRemaining), total = limit + n(o.prepaidCreditsRemaining) + n(o.prepaidCreditsUsed);
  return { left, total, usedPct: Math.min(100, Math.max(0, (1 - left / total) * 100)), resets: typeof o.creditCycle?.end === "string" ? o.creditCycle.end : null };
}

/** Reads the usage of the project the key belongs to. Errors never contain the key. */
export async function fetchUsage(rpcUrl: string, projectId: string, fetchFn: typeof fetch = fetch): Promise<HeliusUsage> {
  const key = new URL(rpcUrl).searchParams.get("api-key");
  if (!key) throw new Error("alamat RPC tidak berisi api-key");
  const r = await fetchFn(`https://admin-api.helius.xyz/v0/admin/projects/${encodeURIComponent(projectId)}/usage`, { headers: { "X-Api-Key": key }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 400 ? " (project ID tidak cocok dengan key)" : ""}`);
  const u = parseUsage(await r.json());
  if (!u) throw new Error("jawaban tidak dikenal");
  return u;
}

export type QuotaEvent = "warn" | "exhausted" | "recovered";
export class QuotaGuard {
  usage: HeliusUsage | null = null;
  exhausted = false;
  private low = false;
  private lastHit = 0;
  constructor(readonly warnPct = 98, private readonly quietMs = 300_000, private readonly now = () => Date.now()) {}
  /** A new usage reading. */
  read(u: HeliusUsage): QuotaEvent | null {
    this.usage = u;
    const was = this.low;
    this.low = u.usedPct >= this.warnPct;
    if (this.low && !was) return "warn";
    return was && !this.low && !this.exhausted ? "recovered" : null;
  }
  /** Helius refused a call because the quota is empty. */
  hit(): QuotaEvent | null {
    this.lastHit = this.now();
    if (this.exhausted) return null;
    this.exhausted = true;
    return "exhausted";
  }
  /** Called regularly: the quota is back once Helius has refused nothing for a while. */
  tick(): QuotaEvent | null {
    if (!this.exhausted || this.now() - this.lastHit < this.quietMs) return null;
    this.exhausted = false;
    return this.low ? null : "recovered";
  }
  /** Buying may not be switched on (again). */
  get blocked(): boolean { return this.exhausted || this.low; }
  /** Buying has to be switched off now: at once when empty, otherwise only when no real position is open. */
  mustStop(openPositions: number): boolean { return this.exhausted || (this.low && openPositions === 0); }
}
