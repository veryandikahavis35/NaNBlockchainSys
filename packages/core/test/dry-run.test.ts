import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DryRunner, assertUnsigned, simError } from "../src/index.ts";

const W = "So11111111111111111111111111111111111111112", SYS = "11111111111111111111111111111111", MINT = "MintAAA";
const unsigned = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from("msg")]).toString("base64");
const bal = (owner: string, mint: string, amount: number) => ({ owner, mint, uiTokenAmount: { amount: String(amount), decimals: 6 } });
const okBuy = { err: null, fee: 5000, preBalances: [100e9], postBalances: [100e9 - 56_000_000 - 5000 - 2_000_000], preTokenBalances: [], postTokenBalances: [bal("buyer", MINT, 1_000_000)] };

function setup(o: { sims?: object[]; quote?: (n: number) => Response; holders?: { owner: string; amount: number; sys?: boolean }[]; tx?: string } = {}) {
  const methods: string[] = [], bodies: any[] = [], sims = [...(o.sims ?? [])];
  let quotes = 0;
  const holders = o.holders ?? [{ owner: "pool", amount: 9e12, sys: false }, { owner: "h1", amount: 5e6 }, { owner: "h2", amount: 8e6 }];
  const rpc = (async (method: string, params: any[]) => {
    methods.push(method);
    if (method === "getTokenLargestAccounts") return { value: holders.map((h) => ({ address: "acc" + h.owner, amount: String(h.amount) })) };
    if (method === "getMultipleAccounts") return { value: params[0].map((a: string) => {
      const h = holders.find((x) => a === "acc" + x.owner);
      if (h) return { data: { parsed: { info: { owner: h.owner, state: "initialized", tokenAmount: { amount: String(h.amount) } } } } };
      return { lamports: 100e9, owner: holders.find((x) => x.owner === a)?.sys === false ? "program" : SYS };
    }) };
    if (method === "simulateTransaction") return { value: sims.length > 1 ? sims.shift() : sims[0] };
    throw new Error("unexpected " + method);
  }) as <T>(m: string, p: unknown[]) => Promise<T>;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.includes("/quote")) return o.quote?.(++quotes) ?? Response.json({ outAmount: "1", routePlan: [{ swapInfo: { label: "Pump.fun" } }] });
    bodies.push(JSON.parse(String(init!.body)));
    return Response.json({ swapTransaction: o.tx ?? unsigned });
  }) as typeof fetch;
  const d = new DryRunner({ rpc, fetchFn, swapUrls: ["http://x"], landBuyMs: 0, landSellMs: 0, retryMs: 1, sellRetryMs: 2, sellWindowMs: 500, standIns: ["buyer"] });
  return { d, methods, bodies, quotes: () => quotes };
}
const noRoute = () => Response.json({ errorCode: "TOKEN_NOT_TRADABLE", error: "not tradable" }, { status: 400 });

describe("dry run", () => {
  it("has no way to sign or send", () => {
    const src = readFileSync(new URL("../src/dry-run.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/sendTransaction|sendRawTransaction|secretKey|privateKey|Keypair|\.sign\(/);
    expect(() => assertUnsigned(unsigned)).not.toThrow();
    expect(() => assertUnsigned(Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 7), Buffer.from("m")]).toString("base64"))).toThrow(/tanda tangan/);
    expect(() => assertUnsigned("")).toThrow();
  });

  it("refuses an order that already carries a signature before simulating it", async () => {
    const { d, methods } = setup({ sims: [okBuy], tx: Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 7)]).toString("base64") });
    expect(await d.buy(MINT, 0.056)).toMatchObject({ status: "untested" });
    expect(methods).not.toContain("simulateTransaction");
  });

  it("reports tokens, fee and rent of a buy", async () => {
    const { d, methods } = setup({ sims: [okBuy] });
    const r = await d.buy(MINT, 0.056);
    expect(r).toMatchObject({ status: "ok", tokensRaw: 1_000_000n, decimals: 6, feeSol: 0.000005, route: "Pump.fun" });
    expect(r.status === "ok" && r.rentSol).toBeCloseTo(0.002, 6);
    expect(new Set(methods)).toEqual(new Set(["getMultipleAccounts", "simulateTransaction"]));
  });

  it("is not misled by wrapped SOL the stand-in already had", async () => {
    const had = 3_000_000_000, rent = 2_039_280;
    const { d } = setup({ sims: [{ ...okBuy, postBalances: [okBuy.postBalances[0]! + had + rent], preTokenBalances: [bal("buyer", W, had)] }] });
    const r = await d.buy(MINT, 0.056);
    expect(r.status === "ok" && r.rentSol).toBeCloseTo(0.002, 6);
  });

  it("refuses an order that takes more SOL than asked", async () => {
    const { d } = setup({ sims: [{ ...okBuy, postBalances: [99e9] }] });
    expect(await d.buy(MINT, 0.056)).toMatchObject({ status: "fail", why: expect.stringContaining("lebih besar") });
  });

  it("counts slippage as a failed order that still costs the fee", async () => {
    const { d } = setup({ sims: [{ err: { InstructionError: [6, { Custom: 6001 }] }, logs: [], fee: 5000 }] });
    expect(await d.buy(MINT, 0.056)).toMatchObject({ status: "fail", why: "harga bergerak melewati batas slippage", feeSol: 0.000005 });
  });

  it("asks again for a route when the token is brand new, and gives up after the limit", async () => {
    const late = setup({ sims: [okBuy], quote: (n) => (n < 3 ? noRoute() : Response.json({ routePlan: [] })) });
    expect((await late.d.buy(MINT, 0.056)).status).toBe("ok");
    const never = setup({ sims: [okBuy], quote: noRoute });
    expect(await never.d.buy(MINT, 0.056)).toMatchObject({ status: "fail", why: "tidak ada rute untuk token ini", feeSol: 0 });
    expect(never.quotes()).toBe(6);
  });

  it("calls it untested, not failed, when the API is down or rate limited", async () => {
    const { d } = setup({ quote: () => new Response("x", { status: 429 }) });
    expect(await d.buy(MINT, 0.056)).toMatchObject({ status: "untested", why: "Jupiter HTTP 429" });
  });

  it("sells through an ordinary holder, never a pool, and scales when he has less", async () => {
    const sim = { err: null, fee: 5000, preTokenBalances: [], postTokenBalances: [bal("h1", W, 50_000_000), bal("h2", W, 50_000_000)] };
    const a = setup({ sims: [sim] });
    expect(await a.d.sell(MINT, 4_000_000n)).toMatchObject({ status: "ok", sol: 0.05 });
    expect(a.bodies[0].userPublicKey).toBe("h1");
    const b = setup({ sims: [sim] });
    expect(await b.d.sell(MINT, 16_000_000n)).toMatchObject({ status: "ok", sol: 0.1 });
    expect(b.bodies[0].userPublicKey).toBe("h2");
  });

  it("tries another holder when the first one has just sold, and adds the fees of real failures", async () => {
    const good = { err: null, fee: 5000, preTokenBalances: [], postTokenBalances: [bal("h2", W, 50_000_000)] };
    const gone = setup({ sims: [{ err: { InstructionError: [3, { Custom: 6025 }] }, fee: 5000, preTokenBalances: [bal("h1", MINT, 0)] }, good] });
    expect(await gone.d.sell(MINT, 4_000_000n)).toMatchObject({ status: "ok", tries: 2, feeSol: 0.000005 });
    expect(gone.bodies.map((x) => x.userPublicKey)).toEqual(["h1", "h2"]);
    const slip = setup({ sims: [{ err: { InstructionError: [3, { Custom: 6001 }] }, fee: 5000, preTokenBalances: [bal("h1", MINT, 5e6)] }, good] });
    expect(await slip.d.sell(MINT, 4_000_000n)).toMatchObject({ status: "ok", tries: 2, feeSol: 0.00001 });
  });

  it("keeps trying a sell until a route shows up, and records the price of that moment", async () => {
    const good = { err: null, fee: 5000, preTokenBalances: [], postTokenBalances: [bal("h1", W, 30_000_000), bal("h2", W, 30_000_000)] };
    const late = setup({ sims: [good], quote: (n) => (n < 12 ? noRoute() : Response.json({ routePlan: [{ swapInfo: { label: "Pump.fun Amm" } }] })) });
    const r = await late.d.sell(MINT, 4_000_000n);
    expect(r).toMatchObject({ status: "ok", tries: 12, sol: 0.03, feeSol: 0.000005, route: "Pump.fun Amm" });
    expect(r.status === "ok" && r.waitMs).toBeGreaterThan(5);
    const never = setup({ sims: [good], quote: noRoute }), t = Date.now();
    expect(await never.d.sell(MINT, 4_000_000n)).toMatchObject({ status: "fail", why: "tidak ada rute untuk token ini", feeSol: 0 });
    expect(Date.now() - t).toBeLessThan(1000);
    expect(never.quotes()).toBeGreaterThan(5);
  });

  it("names the program's own error", () => {
    expect(simError({ err: {}, logs: ["Program log: AnchorError thrown in x.rs:1. Error Code: Overflow. Error Number: 6024. Error Message: Overflow."] })).toBe("Overflow");
  });
});
