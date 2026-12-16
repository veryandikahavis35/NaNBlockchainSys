import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { Metrics, SolanaRpcProvider, fakeSignature, fakeWallet, redactUrl, type SignatureNotification } from "../src/index.ts";

const W1 = fakeWallet(1);
const W2 = fakeWallet(2);
const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Minimal Solana-like WS server: logsSubscribe/logsUnsubscribe + push notifications. */
async function fakeWsServer() {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const subs = new Map<number, { ws: WebSocket; wallet: string }>();
  const received: any[] = [];
  let nextSub = 100;
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      received.push(m);
      if (m.method === "logsSubscribe") {
        const id = nextSub++;
        subs.set(id, { ws, wallet: m.params[0].mentions[0] });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: id }));
      } else if (m.method === "logsUnsubscribe") {
        subs.delete(m.params[0]);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: true }));
      }
    });
    ws.on("close", () => {
      for (const [id, s] of subs) if (s.ws === ws) subs.delete(id);
    });
  });
  const port = () => (wss.address() as { port: number }).port;
  const notify = (wallet: string, signature: string, slot: number) => {
    for (const [id, s] of subs) {
      if (s.wallet === wallet) s.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "logsNotification", params: { subscription: id, result: { context: { slot }, value: { signature, err: null, logs: [] } } } }));
    }
  };
  const dropAll = () => { for (const c of wss.clients) c.terminate(); };
  await new Promise<void>((r) => wss.once("listening", () => r()));
  return { wss, subs, received, port, notify, dropAll };
}

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

describe("SolanaRpcProvider websocket", () => {
  it("subscribes one logsSubscribe per wallet at confirmed and delivers notifications", async () => {
    const srv = await fakeWsServer();
    cleanup.push(() => new Promise<void>((r) => srv.wss.close(() => r())));
    const p = new SolanaRpcProvider({ rpcUrl: "http://127.0.0.1:1", wsUrl: `ws://127.0.0.1:${srv.port()}` });
    cleanup.push(() => p.stop());
    const got: SignatureNotification[] = [];
    await p.start([W1, W2], (n) => got.push(n));
    await until(() => srv.subs.size === 2);
    const subMsgs = srv.received.filter((m) => m.method === "logsSubscribe");
    expect(subMsgs.map((m) => m.params)).toEqual([[{ mentions: [W1] }, { commitment: "confirmed" }], [{ mentions: [W2] }, { commitment: "confirmed" }]]);
    srv.notify(W2, fakeSignature(1), 555);
    await until(() => got.length === 1);
    expect(got[0]).toMatchObject({ wallet: W2, signature: fakeSignature(1), slot: 555, err: null });
  });

  it("applies wallet set changes with subscribe/unsubscribe", async () => {
    const srv = await fakeWsServer();
    cleanup.push(() => new Promise<void>((r) => srv.wss.close(() => r())));
    const p = new SolanaRpcProvider({ rpcUrl: "http://127.0.0.1:1", wsUrl: `ws://127.0.0.1:${srv.port()}` });
    cleanup.push(() => p.stop());
    await p.start([W1], () => {});
    await until(() => srv.subs.size === 1);
    await p.setWallets([W2]);
    await until(() => srv.received.some((m) => m.method === "logsUnsubscribe") && [...srv.subs.values()].every((s) => s.wallet === W2) && srv.subs.size === 1);
  });

  it("reconnects after a drop and re-subscribes every wallet", async () => {
    const srv = await fakeWsServer();
    cleanup.push(() => new Promise<void>((r) => srv.wss.close(() => r())));
    const metrics = new Metrics();
    const p = new SolanaRpcProvider({ rpcUrl: "http://127.0.0.1:1", wsUrl: `ws://127.0.0.1:${srv.port()}`, metrics });
    cleanup.push(() => p.stop());
    const statuses: string[] = [];
    const got: SignatureNotification[] = [];
    await p.start([W1, W2], (n) => got.push(n), (s) => statuses.push(s));
    await until(() => srv.subs.size === 2);
    srv.dropAll();
    await until(() => statuses.filter((s) => s === "connected").length === 2, 5000);
    await until(() => srv.subs.size === 2);
    srv.notify(W1, fakeSignature(2), 9);
    await until(() => got.length === 1);
    expect(statuses).toEqual(["connecting", "connected", "disconnected", "connecting", "connected"]);
    expect(metrics.counters.ws_reconnects).toBe(1);
  });
});

describe("SolanaRpcProvider HTTP", () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

  it("sends getSignaturesForAddress with until/before/limit and getTransaction jsonParsed v0", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      return ok(b.method === "getSignaturesForAddress" ? [{ signature: "s", slot: 1, err: null, blockTime: 2, memo: null }] : null);
    }) as typeof fetch;
    const p = new SolanaRpcProvider({ rpcUrl: "http://x", wsUrl: "ws://x", fetchFn, maxRps: 1000 });
    expect(await p.getSignatures(W1, { until: "u", before: "b", limit: 5000 })).toEqual([{ signature: "s", slot: 1, err: null, blockTime: 2 }]);
    expect(await p.getTransaction("sig")).toBeNull();
    expect(bodies[0].params).toEqual([W1, { limit: 1000, commitment: "confirmed", until: "u", before: "b" }]);
    expect(bodies[1].params).toEqual(["sig", { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  });

  it("retries 429 and transient RPC errors, not permanent ones", async () => {
    let calls = 0;
    const seq = [new Response("", { status: 429 }), new Response(JSON.stringify({ error: { code: -32005, message: "behind" } })), ok(7)];
    const p = new SolanaRpcProvider({ rpcUrl: "http://x", wsUrl: "ws://x", maxRps: 1000, fetchFn: (async () => seq[calls++]!) as unknown as typeof fetch });
    expect(await p.rpc("getSlot", [])).toBe(7);
    expect(calls).toBe(3);

    const p2 = new SolanaRpcProvider({ rpcUrl: "http://x", wsUrl: "ws://x", maxRps: 1000, fetchFn: (async () => new Response(JSON.stringify({ error: { code: -32602, message: "invalid param" } }))) as unknown as typeof fetch });
    await expect(p2.rpc("getSlot", [])).rejects.toThrow("invalid param");
  }, 15_000);

  it("raises maxSupportedTransactionVersion once when the node reports a newer version", async () => {
    const versions: number[] = [];
    const fetchFn = (async (_u: string, init: RequestInit) => {
      const v = JSON.parse(String(init.body)).params[1].maxSupportedTransactionVersion;
      versions.push(v);
      if (v < 2) return new Response(JSON.stringify({ error: { code: -32015, message: 'Transaction version (2) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": 2' } }));
      return ok(null);
    }) as typeof fetch;
    const p = new SolanaRpcProvider({ rpcUrl: "http://x", wsUrl: "ws://x", maxRps: 1000, fetchFn });
    expect(await p.getTransaction("sig")).toBeNull();
    expect(await p.getTransaction("sig2")).toBeNull();
    expect(versions).toEqual([1, 2, 2]);
  });

  it("redacts api keys in URLs", () => {
    expect(redactUrl("wss://mainnet.helius-rpc.com/?api-key=abc-123&x=1")).toBe("wss://mainnet.helius-rpc.com/?api-key=***&x=1");
  });
});
