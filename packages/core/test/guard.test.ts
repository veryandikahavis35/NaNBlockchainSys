import { describe, expect, it } from "vitest";
import {
  EventProcessor, InMemoryCheckpointStore, InMemoryDedupStore, InMemoryEventStore, InMemoryGapStore, Ingestor, Metrics, MockSolanaProvider,
  RateLimiter, SolanaRpcProvider, buildBuyTx, checkWalletAddress, fakeMint, fakeSignature, fakeWallet, walletStream, type ThrottleInfo,
} from "../src/index.ts";

const W1 = fakeWallet(1);
const W2 = fakeWallet(2);
const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
let n = 10_000;
const buy = (wallet: string, slot: number) =>
  buildBuyTx({ signature: fakeSignature(++n), slot, wallet, mint: fakeMint(1), program: JUP, lamports: 1, tokenRaw: 1n });

function setup(max = 5) {
  let clock = 1_000_000;
  const provider = new MockSolanaProvider();
  const events = new InMemoryEventStore();
  const checkpoints = new InMemoryCheckpointStore();
  const gaps = new InMemoryGapStore();
  const throttles: ThrottleInfo[] = [];
  const ingestor = new Ingestor({
    provider, events, checkpoints, gaps, metrics: new Metrics(),
    processor: new EventProcessor({ dedup: new InMemoryDedupStore(), events }),
    maxTxPerMinute: max, throttleCooldownMs: 60_000, now: () => clock,
    onThrottle: (t) => throttles.push(t),
  });
  const live: Promise<number>[] = [];
  return {
    provider, events, checkpoints, gaps, throttles, ingestor, live,
    tick: (ms: number) => { clock += ms; },
    start: (ws: string[]) => provider.start(ws, (x) => live.push(ingestor.onNotification(x))),
    settle: () => Promise.all(live),
  };
}

describe("hyperactive-wallet guard", () => {
  it("throttles a wallet above N tx/min without affecting other wallets", async () => {
    const t = setup(5);
    await t.ingestor.reconcileAll([W1, W2]);
    await t.start([W1, W2]);
    for (let i = 0; i < 9; i++) t.provider.addTransaction(buy(W1, 100 + i));
    t.provider.addTransaction(buy(W2, 200));
    await t.settle();
    expect(t.throttles).toEqual([expect.objectContaining({ phase: "start", wallet: W1, txPerMinute: 6 })]);
    expect((await t.events.recent({ wallet: W1 })).length).toBe(5);
    expect((await t.events.recent({ wallet: W2 })).length).toBe(1);
    expect(t.ingestor.throttledWallets()[0]).toMatchObject({ wallet: W1, dropped: 4 });
    expect(await t.ingestor.reconcile(W1)).toMatchObject({ skipped: true });
  });

  it("after cooldown: skips ahead, records the gap, resumes normally", async () => {
    const t = setup(3);
    await t.ingestor.reconcile(W1);
    await t.start([W1]);
    for (let i = 0; i < 6; i++) t.provider.addTransaction(buy(W1, 300 + i));
    await t.settle();
    const head = t.provider.addTransaction(buy(W1, 310));
    t.tick(61_000);
    const r = await t.ingestor.reconcile(W1);
    expect(r.skipped).toBeUndefined();
    expect(r.signaturesFound).toBe(0); // checkpoint skipped ahead to head
    expect((await t.checkpoints.get(walletStream(W1)))?.signature).toBe(head);
    expect(t.gaps.gaps).toHaveLength(1);
    expect(t.gaps.gaps[0]).toMatchObject({ wallet: W1, toSignature: head, droppedNotifications: 4 });
    expect(t.gaps.gaps[0]!.reason).toMatch(/hyperactive/);
    expect(t.throttles.map((x) => x.phase)).toEqual(["start", "end"]);
    t.provider.addTransaction(buy(W1, 320));
    await t.settle();
    expect(t.ingestor.throttledWallets()).toEqual([]);
  });

  it("is off when maxTxPerMinute = 0", async () => {
    const t = setup(0);
    await t.start([W1]);
    for (let i = 0; i < 50; i++) t.provider.addTransaction(buy(W1, 400 + i));
    await t.settle();
    expect(t.events.events.size).toBe(50);
    expect(t.throttles).toHaveLength(0);
  });
});

describe("adaptive RPC rate", () => {
  it("cuts the rate on 429 and never below 1 req/s", async () => {
    let calls = 0;
    const fetchFn = (async () => (++calls <= 2 ? new Response("", { status: 429, headers: { "retry-after": "0" } }) : new Response(JSON.stringify({ result: 1 })))) as unknown as typeof fetch;
    const p = new SolanaRpcProvider({ rpcUrl: "http://x", wsUrl: "ws://x", maxRps: 10, fetchFn });
    expect(p.currentRps).toBe(10);
    expect(await p.rpc("getSlot", [])).toBe(1);
    expect(p.currentRps).toBeCloseTo(4.9, 5); // 10 -> 7 -> 4.9 (retries are >1 s apart, so both count)
  }, 20_000);

  it("RateLimiter.setRate floors at 0.1", () => {
    const l = new RateLimiter(5);
    l.setRate(0);
    expect(l.rate).toBe(0.1);
  });
});

describe("checkWalletAddress", () => {
  const rpcWith = (value: unknown) => ({ rpc: async () => ({ value }) }) as never;
  it("accepts system-owned wallets and empty accounts", async () => {
    expect(await checkWalletAddress(W1, rpcWith({ owner: "11111111111111111111111111111111", executable: false, lamports: 5 }))).toMatchObject({ ok: true, kind: "wallet", lamports: 5 });
    expect(await checkWalletAddress(W1, rpcWith(null))).toMatchObject({ ok: true, kind: "new_wallet" });
  });
  it("rejects token mints, programs, other accounts and bad input", async () => {
    expect(await checkWalletAddress(W1, rpcWith({ owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, lamports: 1 }))).toMatchObject({ ok: false, kind: "token_mint_or_account" });
    expect(await checkWalletAddress(W1, rpcWith({ owner: "BPFLoaderUpgradeab1e11111111111111111111111", executable: true, lamports: 1 }))).toMatchObject({ ok: false, kind: "program" });
    expect(await checkWalletAddress(W1, rpcWith({ owner: W2, executable: false, lamports: 1 }))).toMatchObject({ ok: false, kind: "other_account" });
    expect(await checkWalletAddress("0xabc")).toMatchObject({ ok: false, kind: "invalid" });
  });
});
