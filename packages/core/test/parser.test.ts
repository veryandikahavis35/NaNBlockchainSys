import { describe, expect, it } from "vitest";
import {
  WSOL_MINT, USDC_MINT, buildBuyTx, buildFailedTx, buildSellTx, buildSolTransferTx, buildTokenReceiveTx,
  fakeMint, fakeSignature, fakeWallet, parseTransaction, type RpcTransaction,
} from "../src/index.ts";

const W = fakeWallet(1);
const OTHER = fakeWallet(2);
const MINT = fakeMint(1);
const MINT2 = fakeMint(2);
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const UNKNOWN_PROGRAM = fakeWallet(55);
const opts = { provider: "test" };
const base = (i: number) => ({ signature: fakeSignature(i), slot: 1000 + i, wallet: W, blockTime: 1_765_000_000 });

describe("parseTransaction", () => {
  it("BUY: SOL out, token in, known venue", () => {
    const [e, ...rest] = parseTransaction(buildBuyTx({ ...base(1), mint: MINT, program: PUMP, lamports: 500_000_000, tokenRaw: 1_000_000n }), W, opts);
    expect(rest).toHaveLength(0);
    expect(e).toMatchObject({ kind: "buy", slot: 1001, providerTs: 1_765_000_000_000, eventIndex: 0 });
    expect(e!.details).toMatchObject({
      mint: MINT, tokenDelta: "1000000", tokenDecimals: 6, quote: "SOL", quoteDelta: "-500000000",
      feeLamports: 5000, feePayer: true, signer: true, venues: ["Pump.fun"], confidence: "high",
    });
  });

  it("SELL: token out, SOL in (fee excluded from proceeds)", () => {
    const [e] = parseTransaction(buildSellTx({ ...base(2), mint: MINT, program: JUP, lamports: 700_000_000, tokenRaw: 400n, remaining: 600n }), W, opts);
    expect(e!.kind).toBe("sell");
    expect(e!.details).toMatchObject({ tokenDelta: "-400", quoteDelta: "700000000", venues: ["Jupiter v6"] });
  });

  it("SELL into a persistent wSOL account counts wSOL as SOL", () => {
    const [e] = parseTransaction(buildSellTx({ ...base(3), mint: MINT, program: JUP, lamports: 300_000_000, tokenRaw: 1n, viaWsol: true }), W, opts);
    expect(e!.kind).toBe("sell");
    expect(e!.details).toMatchObject({ quote: "SOL", quoteDelta: "300000000", solDeltaExFee: "0" });
    expect(e!.details!.mint).not.toBe(WSOL_MINT);
  });

  it("same balance pattern WITHOUT a known venue is never called a BUY", () => {
    const tx = buildBuyTx({ ...base(4), mint: MINT, program: UNKNOWN_PROGRAM, lamports: 1, tokenRaw: 1n });
    const [e] = parseTransaction(tx, W, opts);
    expect(e!.kind).toBe("unknown");
    expect(e!.details!.confidence).toBe("low");
    expect(e!.details!.reasons!.join(" ")).toMatch(/without a known swap venue/);
  });

  it("SOL transfer out with counterparty", () => {
    const [e] = parseTransaction(buildSolTransferTx({ ...base(5), to: OTHER, lamports: 1_000_000 }), W, opts);
    expect(e!.kind).toBe("transfer");
    expect(e!.details).toMatchObject({ direction: "out", counterparty: OTHER, quoteDelta: "-1000000", confidence: "high" });
  });

  it("incoming SPL transfer resolves the sender's wallet, not its token account", () => {
    const [e] = parseTransaction(buildTokenReceiveTx({ ...base(6), from: OTHER, mint: MINT, tokenRaw: 5n }), W, opts);
    expect(e!.kind).toBe("transfer");
    expect(e!.details).toMatchObject({ direction: "in", counterparty: OTHER, mint: MINT, tokenDelta: "5", signer: false, feePayer: false });
  });

  it("failed transaction", () => {
    const [e] = parseTransaction(buildFailedTx({ ...base(7), program: JUP }), W, opts);
    expect(e!.kind).toBe("failed");
    expect(e!.details!.reasons![0]).toMatch(/InstructionError/);
  });

  it("token-to-token swap emits SELL + BUY with medium confidence", () => {
    const tx = buildSellTx({ ...base(8), mint: MINT, program: JUP, lamports: 0, tokenRaw: 10n });
    tx.meta!.postTokenBalances!.push({ accountIndex: 5, mint: MINT2, owner: W, uiTokenAmount: { amount: "77", decimals: 9 } });
    const evs = parseTransaction(tx, W, opts);
    expect(evs.map((e) => [e.kind, e.eventIndex, e.details?.mint])).toEqual([["sell", 0, MINT], ["buy", 1, MINT2]]);
    expect(evs.every((e) => e.details?.confidence === "medium")).toBe(true);
  });

  it("USDC-quoted buy uses USDC as the quote leg", () => {
    const tx = buildBuyTx({ ...base(9), mint: MINT, program: JUP, lamports: 0, tokenRaw: 3n });
    tx.meta!.preTokenBalances!.push({ accountIndex: 4, mint: USDC_MINT, owner: W, uiTokenAmount: { amount: "2000000", decimals: 6 } });
    tx.meta!.postTokenBalances!.push({ accountIndex: 4, mint: USDC_MINT, owner: W, uiTokenAmount: { amount: "0", decimals: 6 } });
    const [e] = parseTransaction(tx, W, opts);
    expect(e!.kind).toBe("buy");
    expect(e!.details).toMatchObject({ quote: USDC_MINT, quoteDelta: "-2000000", quoteDecimals: 6 });
  });

  it("SOL -> USDC swap is labelled quote-to-quote, not BUY/SELL", () => {
    const tx = buildBuyTx({ ...base(12), mint: USDC_MINT, program: JUP, lamports: 1_000_000_000, tokenRaw: 150_000_000n });
    const [e] = parseTransaction(tx, W, opts);
    expect(e!.kind).toBe("unknown");
    expect(e!.details!.reasons!.join(" ")).toMatch(/quote-to-quote/);
  });

  it("missing meta -> unknown", () => {
    const tx = buildBuyTx({ ...base(10), mint: MINT, program: JUP, lamports: 1, tokenRaw: 1n });
    const noMeta: RpcTransaction = { ...tx, meta: null };
    expect(parseTransaction(noMeta, W, opts)[0]!.kind).toBe("unknown");
  });

  it("wallet mentioned but no balance change -> unknown", () => {
    const tx = buildSolTransferTx({ ...base(11), to: OTHER, lamports: 1 });
    const [e] = parseTransaction(tx, fakeWallet(77), opts);
    expect(e!.kind).toBe("unknown");
    expect(e!.details!.reasons).toContain("no balance change for wallet");
  });
});
