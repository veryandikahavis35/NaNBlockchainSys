export type CheckStatus = "ok" | "down" | "not_configured";

export interface HealthCheck {
  name: string;
  run(): Promise<CheckStatus>;
}

export interface HealthReport {
  status: "ok" | "degraded";
  checks: Record<string, { status: CheckStatus; latencyMs: number; error?: string }>;
  mode: { app: string; liveTrading: false; signing: false };
  ts: string;
}

export async function runChecks(checks: HealthCheck[], appMode: string, timeoutMs = 2000): Promise<HealthReport> {
  const results: HealthReport["checks"] = {};
  await Promise.all(
    checks.map(async (c) => {
      const t0 = performance.now();
      try {
        const status = await Promise.race([
          c.run(),
          new Promise<CheckStatus>((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
        ]);
        results[c.name] = { status, latencyMs: Math.round(performance.now() - t0) };
      } catch (err) {
        results[c.name] = { status: "down", latencyMs: Math.round(performance.now() - t0), error: (err as Error).message };
      }
    }),
  );
  const degraded = Object.values(results).some((r) => r.status === "down");
  return {
    status: degraded ? "degraded" : "ok",
    checks: results,
    mode: { app: appMode, liveTrading: false, signing: false },
    ts: new Date().toISOString(),
  };
}
