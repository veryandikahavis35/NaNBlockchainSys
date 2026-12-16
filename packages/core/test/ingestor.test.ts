import { describe, expect, it } from "vitest";
import {
  EventProcessor, InMemoryCheckpointStore, InMemoryDedupStore, InMemoryEventStore, Ingestor, Metrics, MockSolanaProvider,
  buildBuyTx, buildSellTx, buildSolTransferTx, fakeMint, fakeSignature, fakeWallet, walletStream, type ChainEvent,
} from "../src/index.ts";

const W1 = fakeWallet(1);
const W2 = fakeWallet(2);
const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
let n = 0;
const buy = (wallet: string, slot: number) =>
  buildBuyTx({ signature: fakeSignature(++n), slot, wallet, mint: fakeMint(1), program: JUP, lamports: 1_000_000, tokenRaw: 10n });

function setup(opts: { initialHistory?: number } = {}) {
  const provider = new MockSolanaProvider();
  const events = new InMemoryEventStore();
  const checkpoints = new InMemoryCheckpointStore();
  const metrics = new Metrics();
  const seen: { e: ChainEvent; source: string }[] = [];
  const ingestor = new Ingestor({
    provider, events, checkpoints, metrics,
    processor: new EventProcessor({ dedup: new InMemoryDedupStore(), events }),
    onEvent: (e, source) => seen.push({ e, source }),
    notFoundRetries: 2, notFoundDelayMs: 1,
    ...opts,
  });
  const live: Promise<number>[] = [];
  const start = (ws: string[]) => provider.start(ws, (x) => live.push(ingestor.onNotification(x)));
  const settle = () => Promise.all(live);
  return { provider, events, checkpoints, metrics, seen, ingestor, start, settle };
}

describe("Ingestor live path", () => {
  it("hydrates, classifies, stores and reports a live BUY with latency samples", async () => {
    const t = setup();
    await t.start([W1]);
    t.provider.addTransaction(buy(W1, 10));
    await t.settle();
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]).toMatchObject({ source: "live", e: { kind: "buy", wallet: W1 } });
    expect(t.metrics.percentiles("receive_to_stored")?.n).toBe(1);
    expect(t.metrics.counters["events.buy"]).toBe(1);
  });

  it("ignores provider re-deliveries and concurrent duplicates (one getTransaction)", async () => {
    const t = setup();
    await t.start([W1]);
    const sig = t.provider.addTransaction(buy(W1, 11));
    t.provider.redeliver(W1, sig);
    t.provider.redeliver(W1, sig);
    await t.settle();
    t.provider.redeliver(W1, sig);
    await t.settle();
    expect(t.events.events.size).toBe(1);
    expect(t.seen).toHaveLength(1);
    expect(t.provider.calls.getTransaction).toBe(1);
  });

  it("records one event per tracked wallet when a tx touches two of them", async () => {
    const t = setup();
    await t.start([W1, W2]);
    t.provider.addTransaction(buildSolTransferTx({ signature: fakeSignature(++n), slot: 12, wallet: W1, to: W2, lamports: 5 }));
    await t.settle();
    expect(t.seen.map((s) => [s.e.wallet, s.e.kind, s.e.details?.direction]).sort()).toEqual([[W1, "transfer", "out"], [W2, "transfer", "in"]].sort());
  });

  it("retries while the tx is not yet available, then succeeds", async () => {
    const t = setup();
    await t.start([W1]);
    const tx = buy(W1, 13);
    const sig = tx.transaction.signatures[0]!;
    t.provider.hideTransaction(sig);
    setTimeout(() => t.provider.hideTransaction(sig, false), 0);
    t.provider.addTransaction(tx);
    await t.settle();
    expect(t.events.events.size).toBe(1);
  });

  it("a live failure does not throw and is recovered by reconcile", async () => {
    const t = setup();
    await t.ingestor.reconcile(W1); // initialize checkpoint (empty wallet)
    await t.start([W1]);
    t.provider.failNextGetTransaction(1);
    t.provider.addTransaction(buy(W1, 14));
    await t.settle();
    expect(t.events.events.size).toBe(0);
    expect(t.metrics.counters.live_ingest_errors).toBe(1);
    const r = await t.ingestor.reconcile(W1);
    expect(r).toMatchObject({ hydrated: 1, newEvents: 1 });
    expect(t.seen.at(-1)?.source).toBe("backfill");
  });
});

describe("Ingestor reconcile (signature checkpoints)", () => {
  it("first sight of a wallet starts from now (no history ingested by default)", async () => {
    const t = setup();
    t.provider.addTransaction(buy(W1, 20));
    const last = t.provider.addTransaction(buy(W1, 21));
    const r = await t.ingestor.reconcile(W1);
    expect(r).toMatchObject({ initialized: true, hydrated: 0 });
    expect(await t.checkpoints.get(walletStream(W1))).toEqual({ slot: 21, signature: last });
    expect(t.events.events.size).toBe(0);
  });

  it("INITIAL_HISTORY ingests the latest N signatures oldest-first", async () => {
    const t = setup({ initialHistory: 2 });
    for (const s of [30, 31, 32]) t.provider.addTransaction(buy(W1, s));
    const r = await t.ingestor.reconcile(W1);
    expect(r).toMatchObject({ initialized: true, hydrated: 2, newEvents: 2 });
    expect(t.seen.map((x) => x.e.slot)).toEqual([31, 32]);
  });

  it("empty wallet gets a sentinel checkpoint; its first tx is later recovered", async () => {
    const t = setup();
    await t.ingestor.reconcile(W1);
    expect(await t.checkpoints.get(walletStream(W1))).toEqual({ slot: 0, signature: "" });
    t.provider.addTransaction(buy(W1, 40)); // not streaming -> missed live
    expect(await t.ingestor.reconcile(W1)).toMatchObject({ signaturesFound: 1, newEvents: 1 });
  });

  it("recovers everything missed during a disconnect, exactly once, in order", async () => {
    const t = setup();
    await t.start([W1, W2]);
    await t.ingestor.reconcileAll([W1, W2]);
    t.provider.addTransaction(buy(W1, 50));
    await t.settle();
    t.provider.disconnect();
    t.provider.addTransaction(buy(W1, 51));
    t.provider.addTransaction(buildSellTx({ signature: fakeSignature(++n), slot: 52, wallet: W1, mint: fakeMint(1), program: JUP, lamports: 9, tokenRaw: 10n }));
    t.provider.addTransaction(buy(W2, 53));
    t.provider.reconnect();
    const reports = await t.ingestor.reconcileAll([W1, W2]);
    expect(reports[0]).toMatchObject({ signaturesFound: 3, alreadyStored: 1, hydrated: 2, newEvents: 2 });
    expect(reports[1]).toMatchObject({ signaturesFound: 1, newEvents: 1 });
    expect(t.events.events.size).toBe(4);
    expect(t.seen.filter((s) => s.source === "backfill").map((s) => [s.e.slot, s.e.kind]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[51, "buy"], [52, "sell"], [53, "buy"]]);
    expect((await t.checkpoints.get(walletStream(W1)))?.slot).toBe(52);
    const again = await t.ingestor.reconcileAll([W1, W2]);
    expect(again.every((r) => r.signaturesFound === 0)).toBe(true);
  });

  it("stops at a failing signature without advancing past it, then resumes", async () => {
    const t = setup();
    await t.ingestor.reconcile(W1);
    const a = t.provider.addTransaction(buy(W1, 60));
    t.provider.addTransaction(buy(W1, 61));
    t.provider.failNextGetTransaction(1); // RPC error on the first (oldest) signature
    const r1 = await t.ingestor.reconcile(W1);
    expect(r1.error).toBeDefined();
    expect((await t.checkpoints.get(walletStream(W1)))?.signature).toBe("");
    const r2 = await t.ingestor.reconcile(W1);
    expect(r2).toMatchObject({ newEvents: 2 });
    expect(t.seen.map((s) => s.e.signature)[0]).toBe(a);
  });

  it("pages through more than 1000 signatures", async () => {
    const t = setup();
    await t.ingestor.reconcile(W1);
    for (let s = 1; s <= 1205; s++) t.provider.addTransaction(buy(W1, 100 + s));
    const r = await t.ingestor.reconcile(W1);
    expect(r).toMatchObject({ signaturesFound: 1205, newEvents: 1205, truncated: false });
    expect(t.seen[0]!.e.slot).toBe(101);
  });

  it("concurrent reconcile calls for one wallet share one pass", async () => {
    const t = setup();
    await t.ingestor.reconcile(W1);
    t.provider.addTransaction(buy(W1, 70));
    const [a, b] = await Promise.all([t.ingestor.reconcile(W1), t.ingestor.reconcile(W1)]);
    expect(a).toBe(b);
    expect(t.events.events.size).toBe(1);
  });
});
