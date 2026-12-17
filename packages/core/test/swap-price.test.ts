import { describe, expect, it } from "vitest";
import { WSOL_MINT } from "../src/dex-programs.ts";
import { base58, decodeCurve, swapPrice } from "../src/swap-price.ts";
import type { RpcTransaction } from "../src/types.ts";

const MINT = "M", USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", BTC = "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh";
const curve = (len: number, vTok: bigint, vQuote: bigint, quote?: Buffer, complete = 0) => {
  const b = Buffer.alloc(len); b.writeBigUInt64LE(vTok, 8); b.writeBigUInt64LE(vQuote, 16); b[48] = complete; quote?.copy(b, 83); return b;
};
/** owner, mint, before, after (UI units, 6 decimals); lamports = native change of the pool */
const tx = (bal: [string, string, number, number][], lamports = 0): RpcTransaction => ({
  slot: 1, transaction: { signatures: ["s"], message: { accountKeys: [{ pubkey: "user", signer: true, writable: true }, { pubkey: "pool", signer: false, writable: true }], instructions: [] } },
  meta: {
    err: null, fee: 0, preBalances: [10e9, 5e9], postBalances: [10e9, 5e9 + lamports],
    preTokenBalances: bal.map(([owner, mint, pre], i) => ({ accountIndex: i, mint, owner, uiTokenAmount: { amount: String(Math.round(pre * 1e6)), decimals: 6, uiAmount: pre, uiAmountString: String(pre) } })),
    postTokenBalances: bal.map(([owner, mint, , post], i) => ({ accountIndex: i, mint, owner, uiTokenAmount: { amount: String(Math.round(post * 1e6)), decimals: 6, uiAmount: post, uiAmountString: String(post) } })),
  },
}) as unknown as RpcTransaction;

describe("decodeCurve", () => {
  it("reads the pair: SOL when empty or missing, else the quote mint", () => {
    const key = Buffer.alloc(32, 7);
    expect(decodeCurve(curve(206, 1000n, 30n))).toEqual({ tokenRaw: 1000, quoteRaw: 30, complete: false, quote: WSOL_MINT });
    expect(decodeCurve(curve(81, 1000n, 30n, undefined, 1))).toMatchObject({ complete: true, quote: WSOL_MINT });
    expect(decodeCurve(curve(206, 1000n, 30n, key))!.quote).toBe(base58(key));
    expect(decodeCurve(Buffer.alloc(20))).toBeNull();
  });
  it("encodes keys like Solana does", () => {
    expect(base58(Buffer.alloc(32))).toBe("1".repeat(32));
    expect(base58(Buffer.from("069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001", "hex"))).toBe(WSOL_MINT);
  });
});

describe("swapPrice", () => {
  it("SOL curve: native SOL of the pool", () => {
    expect(swapPrice(tx([["user", MINT, 0, 100], ["pool", MINT, 1000, 900]], 2e9), MINT)).toEqual({ price: 0.02, quote: WSOL_MINT });
  });
  it("pool with wrapped SOL", () => {
    const p = swapPrice(tx([["user", MINT, 100, 0], ["pool", MINT, 900, 1000], ["pool", WSOL_MINT, 50, 49]]), MINT)!;
    expect(p.quote).toBe(WSOL_MINT); expect(p.price).toBeCloseTo(0.01, 9);
  });
  it("pool paired with another token: that token, not the bit of SOL for account rent", () => {
    const p = swapPrice(tx([["user", MINT, 0, 100], ["pool", MINT, 1000, 900], ["pool", USDC, 10, 15]], 2_039_280), MINT)!;
    expect(p.quote).toBe(USDC); expect(p.price).toBeCloseTo(0.05, 9);
  });
  it("no price when it cannot tell: failed tx, plain transfer, two possible pairs", () => {
    const bad = tx([["pool", MINT, 1000, 900]], 2e9); bad.meta!.err = { x: 1 };
    expect(swapPrice(bad, MINT)).toBeNull();
    expect(swapPrice(tx([["user", MINT, 100, 0], ["pool", MINT, 0, 100]]), MINT)).toBeNull();
    expect(swapPrice(tx([["pool", MINT, 1000, 900], ["pool", USDC, 0, 5], ["pool", BTC, 0, 1]]), MINT)).toBeNull();
  });
});
