// Read-only connectivity check for the configured provider and Telegram. Prints no secrets.
// Usage: npm run check:connect
import WebSocket from "ws";
import { SolanaRpcProvider, loadConfig } from "@swi/core";

const c = loadConfig();
const out: Record<string, unknown> = {};
if (c.SOLANA_PROVIDER === "rpc") {
  const p = new SolanaRpcProvider({ rpcUrl: c.SOLANA_RPC_URL!, wsUrl: c.SOLANA_WS_URL!, maxRps: 2 });
  try {
    const t0 = performance.now();
    const slot = await p.rpc<number>("getSlot", [{ commitment: "confirmed" }], 1);
    out.rpc = { ok: true, slot, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    out.rpc = { ok: false, error: (e as Error).message.replace(/api-key=[^&\s"]+/gi, "api-key=***") };
  }
  out.ws = await new Promise((resolve) => {
    const t0 = performance.now();
    const ws = new WebSocket(c.SOLANA_WS_URL!);
    const done = (v: unknown) => { ws.terminate(); resolve(v); };
    const timer = setTimeout(() => done({ ok: false, error: "timeout" }), 10_000);
    ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe" })));
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.id === 1) { clearTimeout(timer); done(m.error ? { ok: false, error: m.error.message } : { ok: true, ms: Math.round(performance.now() - t0) }); }
    });
    ws.on("error", (e) => { clearTimeout(timer); done({ ok: false, error: e.message.replace(/api-key=[^&\s"]+/gi, "api-key=***") }); });
  });
}
if (c.TELEGRAM_BOT_TOKEN) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${c.TELEGRAM_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(10_000) });
    const j = (await r.json()) as { ok: boolean; result?: { username: string }; description?: string };
    out.telegram = j.ok ? { ok: true, bot: "@" + j.result!.username } : { ok: false, error: j.description };
  } catch (e) {
    out.telegram = { ok: false, error: (e as Error).message };
  }
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
