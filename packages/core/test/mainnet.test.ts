import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MainnetBook, MainnetTrader, landedSwapPrice, base58, base58Decode, closeAccountTx, dayKey, extendUntil, parseMinutes, parseLossUsd, loadWallet, parseTx, signTx, walletFromSeed, type MainnetWallet } from "../src/index.ts";

// RFC 8032 test vector 1
const SEED = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
const PUB = Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex");
const okSig = (w: MainnetWallet, msg: Buffer, sig: Buffer) =>
  verify(null, msg, createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), base58Decode(w.address)]), format: "der", type: "spki" }), sig);

/** A minimal v0 transaction: `signers` required signatures, keys[0..] = the given addresses, then one more key. */
function fakeTx(keys: string[], required: number): string {
  const msg = Buffer.concat([Buffer.from([0x80, required, 0, 1, keys.length + 1]), ...keys.map(base58Decode), Buffer.alloc(32, 5), Buffer.alloc(32, 9), Buffer.from([0, 0])]);
  return Buffer.concat([Buffer.from([required]), Buffer.alloc(64 * required), msg]).toString("base64");
}
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "mainnet-")); dirs.push(d); return d; };

describe("wallet", () => {
  it("derives the address from the seed (RFC 8032 vector) and signs verifiably", () => {
    const w = walletFromSeed(SEED);
    expect(w.address).toBe(base58(PUB));
    expect(okSig(w, Buffer.from("halo"), w.sign(Buffer.from("halo")))).toBe(true);
    expect(JSON.stringify(w)).not.toContain(SEED.toString("hex").slice(0, 8)); // nothing of the seed is visible on the object
    expect(Object.keys(w).sort()).toEqual(["address", "sign"]);
  });
  it("loads a keypair file and refuses broken ones without echoing their content", () => {
    const d = tmp(), f = join(d, "w.json"), g = join(d, "beda.json"), h = join(d, "rusak.json");
    writeFileSync(f, JSON.stringify([...SEED, ...PUB])); chmodSync(f, 0o440);
    expect(loadWallet(f).address).toBe(base58(PUB));
    writeFileSync(g, JSON.stringify([...SEED, ...Buffer.alloc(32, 1)]));
    expect(() => loadWallet(g)).toThrow(/tidak cocok/);
    writeFileSync(h, "[1,2,3]");
    expect(() => loadWallet(h)).toThrow(/tidak valid/);
    try { loadWallet(h); } catch (e) { expect((e as Error).message).not.toContain("1,2,3"); }
    expect(() => loadWallet(join(d, "nope.json"))).toThrow(/tidak ada/);
  });
  it.skipIf(process.platform === "win32")("refuses a key file that every user can read", () => {
    const d = tmp(), f = join(d, "w.json");
    writeFileSync(f, JSON.stringify([...SEED, ...PUB])); chmodSync(f, 0o644);
    expect(() => loadWallet(f)).toThrow(/chmod/);
  });
});

describe("signing", () => {
  const w = walletFromSeed(SEED), other = base58(Buffer.alloc(32, 7));
  it("signs a transaction whose only signer is the wallet", () => {
    const s = signTx(fakeTx([w.address], 1), w), b = Buffer.from(s.tx, "base64"), p = parseTx(b);
    expect(p.signers).toEqual([w.address]);
    expect(okSig(w, p.message, b.subarray(1, 65))).toBe(true);
    expect(s.sig).toBe(base58(b.subarray(1, 65)));
  });
  it("refuses a transaction paid by someone else, or needing a second signer", () => {
    expect(() => signTx(fakeTx([other], 1), w)).toThrow(/bukan untuk dompet/);
    expect(() => signTx(fakeTx([w.address, other], 2), w)).toThrow(/bukan untuk dompet/);
  });
  it("builds a signed close-account transaction for the wallet", () => {
    const c = closeAccountTx(w, base58(Buffer.alloc(32, 3)), "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", base58(Buffer.alloc(32, 4))), b = Buffer.from(c.tx, "base64"), p = parseTx(b);
    expect(p.signers).toEqual([w.address]);
    expect(okSig(w, p.message, b.subarray(1, 65))).toBe(true);
    expect(p.message.at(-1)).toBe(9); // CloseAccount
  });
});

describe("MainnetBook", () => {
  const limits = { usd: 3, dailyLossUsd: 10, maxOpen: 1, reserveSol: 0.02 };
  const pos = (key: string) => ({ key, label: "D4CS", mint: "M", name: "", state: "open" as const, at: 0, buySig: null, usd: 3, lamports: 0, sp: 100 });
  it("is OFF after every start, keeps positions and the day's loss on disk", () => {
    const f = join(tmp(), "m.json"); let now = Date.parse("2026-12-18T03:00:00Z");
    const a = new MainnetBook(f, limits, () => now);
    expect(a.refuse(1, 0.03)).toMatch(/mati/);
    a.enabled = true;
    expect(a.refuse(1, 0.03)).toBeNull();
    a.open(pos("k1"));
    expect(a.refuse(1, 0.03)).toMatch(/maksimal 1/);
    expect(a.close("k1", -4)).toBe(false);
    const b = new MainnetBook(f, limits, () => now);
    expect(b.enabled).toBe(false);
    expect(b.data.pnlUsd).toBe(-4);
    b.enabled = true; b.open(pos("k2"));
    expect(new MainnetBook(f, limits, () => now).get("k2")?.key).toBe("k2");
    expect(b.close("k2", -6)).toBe(true); // reaches -10: the close that hits the limit says so
    expect(b.refuse(1, 0.03)).toMatch(/batas rugi harian/);
    now += 24 * 3_600_000; // next WIB day: the limit starts over
    expect(b.refuse(1, 0.03)).toBeNull();
    expect(b.data.pnlUsd).toBe(0);
  });
  it("keeps the $50 goal across restarts and days, reports reaching it once, resets only on request", () => {
    const f = join(tmp(), "m.json"); let now = Date.parse("2026-12-18T03:00:00Z");
    const a = new MainnetBook(f, { ...limits, goalUsd: 50 }, () => now);
    expect(a.goal).toMatchObject({ goalUsd: 50, pnlUsd: 0, trades: 0, reached: null });
    a.open(pos("k1")); a.close("k1", 30); a.close("x", null);
    now += 3 * 24 * 3_600_000;
    const b = new MainnetBook(f, { ...limits, goalUsd: 50 }, () => now);
    expect(b.data.pnlUsd).toBe(0); // the day starts over, the goal does not
    expect(b.goal).toMatchObject({ pnlUsd: 30, trades: 1, wins: 1 });
    b.open(pos("k2")); b.close("k2", -5); expect(b.goalReachedNow).toBe(false);
    b.open(pos("k3")); b.close("k3", 26); expect(b.goalReachedNow).toBe(true);
    b.open(pos("k4")); b.close("k4", 1); expect(b.goalReachedNow).toBe(false);
    expect(b.goal.reached).not.toBeNull();
    const old = b.resetGoal();
    expect(old.pnlUsd).toBe(52);
    const c = new MainnetBook(f, limits, () => now);
    expect(c.goal).toMatchObject({ pnlUsd: 0, trades: 0, reached: null });
    expect(c.data.goalsDone?.[0]?.pnlUsd).toBe(52);
  });
  it("needs the trade plus a fee reserve in the wallet", () => {
    const b = new MainnetBook(join(tmp(), "m.json"), limits); b.enabled = true;
    expect(b.refuse(0.04, 0.03)).toMatch(/kurang/);
    expect(b.refuse(null, 0.03)).toMatch(/tidak terbaca/);
    expect(b.refuse(0.06, 0.03)).toBeNull();
  });
  it("sleep mode: allows one more trade while any limit is left, counts profit, waits for open positions, survives midnight", () => {
    const f = join(tmp(), "m.json"); let now = Date.parse("2026-12-18T16:00:00Z"); // 23:00 WIB
    const b = new MainnetBook(f, { ...limits, dailyLossUsd: 100, maxOpen: 2 }, () => now);
    b.on(); b.open(pos("old1")); b.open(pos("old2"));
    b.startSleep(4);
    expect(b.data.sleep).toMatchObject({ limitUsd: 4, pnlUsd: 0, trades: 0 });
    b.close("old1", -3); expect(b.refuse(1, 0.03)).toMatch(/maksimal 1 selama mode tidur/);
    b.close("old2", 1); // net -2
    now += 2 * 3_600_000; // next WIB day: the daily result starts over, the sleep count does not
    expect(b.refuse(1, 0.03)).toBeNull();
    expect(b.data).toMatchObject({ pnlUsd: 0, sleep: { pnlUsd: -2 } });
    b.open(pos("k1")); b.close("k1", -1); // net -3: $1 left
    expect(b.sleepHit).toBe(false); expect(b.refuse(1, 0.03)).toBeNull();
    b.open(pos("k2")); b.close("k2", -3); // past the limit
    expect(b.sleepHit).toBe(true); expect(b.enabled).toBe(true); expect(b.refuse(1, 0.03)).toMatch(/mode tidur \$4 sudah tercapai/);
    b.off(); expect(b.data.sleep).toBeUndefined(); expect(b.refuse(1, 0.03)).toMatch(/mati/);
    b.on(); expect(b.maxOpen).toBe(2);
    b.startSleep(5); const c = new MainnetBook(f, limits, () => now); // a restart ends it and is OFF
    expect(c.enabled).toBe(false); expect(c.sleepLost?.limitUsd).toBe(5); expect(c.data.sleep).toBeUndefined();
  });
  it("reads the loss limit the way a person types it", () => {
    for (const [s, n] of [["4", 4], ["$4", 4], ["4,5", 4.5], ["4 dollar", 4], ["(4)", 4]] as const) expect(parseLossUsd(s)).toBe(n);
    for (const s of ["", "0", "-4", "abc", "4 5", "99999"]) expect(parseLossUsd(s)).toBeNull();
  });
  it("counts days in WIB", () => {
    expect(dayKey(Date.parse("2026-12-18T16:59:00Z"))).toBe("2026-12-18");
    expect(dayKey(Date.parse("2026-12-18T17:00:00Z"))).toBe("2026-12-19");
  });
});

// ---------------------------------------------------------------- trader against a fake chain
const MINT = base58(Buffer.alloc(32, 11)), ACC = base58(Buffer.alloc(32, 12)), TOKEN_PROG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", WS = "So11111111111111111111111111111111111111112";
interface Chain { tokens: bigint; lamports: number; height: number; sent: Map<string, number>; txs: Map<string, { err: unknown; pre: number; post: number; preT: bigint; postT: bigint }>; plan: ("land" | "fail" | "drop" | "lost")[] }
interface V2 { back: number | null; calls: string[]; executed: string[] } // back: SOL (lamports) a sell of everything returns, null = cannot be sold
function fakeChain(w: MainnetWallet, c: Chain, v2?: V2) {
  const orders = new Map<number, bigint>(); // order id -> tokens it sells
  const rpc = async <T,>(m: string, p: unknown[]): Promise<T> => {
    const r = (x: unknown) => x as T;
    if (m === "getBalance") return r({ value: c.lamports });
    if (m === "getTokenAccountsByOwner") return r({ value: [{ pubkey: ACC, account: { owner: TOKEN_PROG, data: { parsed: { info: { tokenAmount: { amount: String(c.tokens), decimals: 6 } } } } } }] });
    if (m === "getLatestBlockhash") return r({ value: { blockhash: base58(Buffer.alloc(32, 8)), lastValidBlockHeight: c.height + 150 } });
    if (m === "getBlockHeight") { c.height += 60; return r(c.height); }
    if (m === "sendTransaction") {
      const b = Buffer.from(p[0] as string, "base64"), sig = base58(b.subarray(1, 65));
      if (!c.sent.has(sig)) {
        const what = c.plan.shift() ?? "land", msg = parseTx(b).message, isClose = msg.at(-1) === 9 && msg[0] === 1;
        const pre = c.lamports, preT = c.tokens;
        if (what === "land" || what === "lost") {
          if (isClose) c.lamports += 2_039_280 - 5000;
          else if (c.tokens === 0n) { c.lamports -= 30_000_000 + 505_000 + 2_039_280; c.tokens = 1_000_000_000n; }
          else { const amt = orders.get(b.readUInt32LE(b.length - 40)) ?? c.tokens; c.lamports += Math.round((33_000_000 * Number(amt)) / 1e9) - 505_000; c.tokens -= amt; }
          if (what === "land") c.txs.set(sig, { err: null, pre, post: c.lamports, preT, postT: c.tokens });
          else c.txs.set("hidden" + sig, { err: null, pre, post: c.lamports, preT, postT: c.tokens }); // landed, but its status cannot be read
        } else if (what === "fail") { c.lamports -= 505_000; c.txs.set(sig, { err: { InstructionError: [0, { Custom: 6001 }] }, pre, post: c.lamports, preT, postT: c.tokens }); }
      }
      c.sent.set(sig, (c.sent.get(sig) ?? 0) + 1);
      return r(sig);
    }
    if (m === "getSignatureStatuses") { if (c.txs.has("hidden" + (p[0] as string[])[0]!)) throw new Error("RPC sibuk"); const t = c.txs.get((p[0] as string[])[0]!); return r({ value: [t ? { err: t.err, confirmationStatus: "confirmed" } : null] }); }
    if (m === "getTransaction") {
      const t = c.txs.get(p[0] as string) ?? c.txs.get("hidden" + (p[0] as string)); if (!t) return r(null);
      const bal = (n: bigint) => [{ mint: MINT, owner: w.address, uiTokenAmount: { amount: String(n), decimals: 6 } }];
      return r({ meta: { err: t.err, fee: 505_000, preBalances: [t.pre], postBalances: [t.post], preTokenBalances: bal(t.preT), postTokenBalances: bal(t.postT), logMessages: t.err ? ["Program log: slippage"] : [] }, transaction: { message: { accountKeys: [{ pubkey: w.address }] } } });
    }
    throw new Error("rpc " + m);
  };
  let quoted = 0n; // token amount of the last sell quote
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const body = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
    if (v2 && url.includes("/swap/v1/")) return new Response(JSON.stringify({ errorCode: "TOKEN_NOT_TRADABLE", error: "not tradable" }), { status: 400 });
    if (v2 && url.endsWith("/execute")) { v2.executed.push((JSON.parse(String(init?.body)) as { requestId: string }).requestId); return body({ status: "Success" }); }
    if (v2) {
      const p = new URL(url).searchParams, sell = p.get("outputMint") === WS, amt = p.get("amount")!;
      v2.calls.push(`${sell ? "jual" : "beli"}${p.get("taker") ? "+dompet" : ""}`);
      if (sell && v2.back === null) return new Response(JSON.stringify({ error: "Failed to get quotes" }), { status: 400 });
      const t = Buffer.from(fakeTx([w.address], 1), "base64"), id = Math.floor(Math.random() * 2 ** 32); t.writeUInt32LE(id, t.length - 40);
      orders.set(id, sell ? BigInt(amt) : 0n);
      return body({ inputMint: p.get("inputMint"), outputMint: p.get("outputMint"), inAmount: amt, outAmount: sell ? String(v2.back) : "1000000000", router: "metis", requestId: "r" + v2.calls.length, lastValidBlockHeight: String(c.height + 150), ...(p.get("taker") ? { transaction: t.toString("base64") } : {}) });
    }
    if (url.includes("/quote")) { if (!url.includes(`inputMint=${WS}`)) quoted = BigInt(/amount=(\d+)/.exec(url)![1]!); return body({ outAmount: "1", routePlan: [{ swapInfo: { label: "Pump.fun" } }] }); }
    const tx = Buffer.from(fakeTx([w.address], 1), "base64"), id = Math.floor(Math.random() * 2 ** 32); tx.writeUInt32LE(id, tx.length - 40); // fresh message per order
    orders.set(id, quoted);
    return body({ swapTransaction: tx.toString("base64"), lastValidBlockHeight: c.height + 150 });
  }) as typeof fetch;
  return new MainnetTrader({ rpc, wallet: w, fetchFn, pollMs: 1, retryMs: 4, sellWindowMs: 200, landTimeoutMs: 50 });
}
const chain = (plan: Chain["plan"] = []): Chain => ({ tokens: 0n, lamports: 1e9, height: 1000, sent: new Map(), txs: new Map(), plan });

describe("MainnetTrader", () => {
  const w = walletFromSeed(SEED);
  it("buys once, reads what the wallet paid and got", async () => {
    const c = chain(), t = fakeChain(w, c), r = await t.buy(MINT, 0.03);
    expect(r).toMatchObject({ status: "ok", tokensRaw: 1_000_000_000n, lamports: -(30_000_000 + 505_000 + 2_039_280) });
    expect(c.sent.size).toBe(1);
  });
  it("a buy that cannot land any more is a failure, and is not re-built", async () => {
    const c = chain(["drop"]), r = await fakeChain(w, c).buy(MINT, 0.03);
    expect(r.status).toBe("fail");
    expect(c.sent.size).toBe(1); // re-sent maybe, but always the same signed transaction
    expect(c.tokens).toBe(0n);
  });
  it("a buy refused on chain twice costs both fees", async () => {
    const c = chain(["fail", "fail"]), r = await fakeChain(w, c).buy(MINT, 0.03);
    expect(r).toMatchObject({ status: "fail", lamports: -1_010_000 });
    expect((r as { why: string }).why).toMatch(/slippage.*2x/);
    expect(c.sent.size).toBe(2);
  });
  it("after a slippage failure a fresh order is bought, its fee counted", async () => {
    const c = chain(["fail"]), r = await fakeChain(w, c).buy(MINT, 0.03);
    expect(r).toMatchObject({ status: "ok", tokensRaw: 1_000_000_000n, lamports: -(30_000_000 + 505_000 + 2_039_280) - 505_000 });
    expect(c.sent.size).toBe(2);
    const clean = await fakeChain(w, chain()).buy(MINT, 0.03); // the failed try changes the price paid per token not at all
    expect(r.status === "ok" && landedSwapPrice(r)).toBe(clean.status === "ok" && landedSwapPrice(clean));
  });
  it("a token V1 does not route is bought and sold through Swap V2", async () => {
    const c = chain(), v2: V2 = { back: 29_000_000, calls: [], executed: [] }, t = fakeChain(w, c, v2);
    expect(await t.buy(MINT, 0.03)).toMatchObject({ status: "ok", tokensRaw: 1_000_000_000n, route: "metis" });
    expect(v2.calls).toEqual(["beli+dompet", "jual"]); // the way back is checked before paying
    expect(v2.executed).toEqual(["r1"]);
    expect(c.sent.size).toBe(1);
    expect(await t.sell(MINT)).toMatchObject({ status: "ok", tries: 1 });
    expect(c.tokens).toBe(0n);
  });
  it("a token that cannot be sold, or only at a big loss, is not bought", async () => {
    const c = chain();
    expect(await fakeChain(w, c, { back: null, calls: [], executed: [] }).buy(MINT, 0.03)).toMatchObject({ status: "fail", why: expect.stringMatching(/tidak bisa dijual/), lamports: 0 });
    expect(await fakeChain(w, c, { back: 15_000_000, calls: [], executed: [] }).buy(MINT, 0.03)).toMatchObject({ status: "fail", why: expect.stringMatching(/rugi 50%/), lamports: 0 });
    expect(c.sent.size).toBe(0);
  });
  it("no second order when the trade is no longer wanted", async () => {
    const c = chain(["fail"]), r = await fakeChain(w, c).buy(MINT, 0.03, () => false);
    expect(r).toMatchObject({ status: "fail", lamports: -505_000 });
    expect(c.sent.size).toBe(1);
  });
  it("sells everything, retries after a failure, and closes the empty account", async () => {
    const c = chain(), t = fakeChain(w, c);
    await t.buy(MINT, 0.03);
    c.plan.push("fail");
    const s = await t.sell(MINT);
    expect(s).toMatchObject({ status: "ok", tries: 2, lamports: 33_000_000 - 505_000 - 505_000 });
    expect(s.status === "ok" && s.closed?.lamports).toBe(2_039_280 - 5000);
    expect(c.tokens).toBe(0n);
  });
  it("a sell that landed unseen is read back, not sold twice", async () => {
    const c = chain(), t = fakeChain(w, c);
    await t.buy(MINT, 0.03);
    c.plan.push("lost");
    const s = await t.sell(MINT);
    expect(s.status).toBe("ok");
    expect([...c.sent.keys()].length).toBe(3); // buy, the one sell, the close
  });
  it("sells a share and keeps the rest, without closing the account", async () => {
    const c = chain(), t = fakeChain(w, c);
    await t.buy(MINT, 0.03);
    const s = await t.sellPart(MINT, 0.25);
    expect(s).toMatchObject({ status: "ok", tokensRaw: -250_000_000n, lamports: 8_250_000 - 505_000, closed: null });
    expect(c.tokens).toBe(750_000_000n);
    const r = await t.sellPart(MINT, 0.5); // half of what is left
    expect(r).toMatchObject({ status: "ok", tokensRaw: -375_000_000n });
    const all = await t.sell(MINT);
    expect(all).toMatchObject({ status: "ok", tokensRaw: -375_000_000n });
    expect(all.status === "ok" && all.closed).toBeTruthy();
    expect(c.tokens).toBe(0n);
  });
  it("a share that landed unseen is not sold again", async () => {
    const c = chain(), t = fakeChain(w, c);
    await t.buy(MINT, 0.03);
    c.plan.push("lost");
    const s = await t.sellPart(MINT, 0.4);
    expect(s.status).toBe("ok");
    expect(c.tokens).toBe(600_000_000n);
    expect([...c.sent.keys()].length).toBe(2); // buy and the one partial sell, no close
  });
  it("a share after a failure is retried at the same amount", async () => {
    const c = chain(), t = fakeChain(w, c);
    await t.buy(MINT, 0.03);
    c.plan.push("fail");
    const s = await t.sellPart(MINT, 0.1);
    expect(s).toMatchObject({ status: "ok", tries: 2, tokensRaw: -100_000_000n });
    expect(c.tokens).toBe(900_000_000n);
  });
  it("an empty wallet has nothing to sell", async () => {
    expect((await fakeChain(w, chain()).sellPart(MINT, 0.5)).status).toBe("empty");
    expect((await fakeChain(w, chain()).sell(MINT)).status).toBe("empty");
  });
  it("gives up selling after the window and reports why", async () => {
    const c = chain(), t = fakeChain(w, c);
    await t.buy(MINT, 0.03);
    c.plan.push(...Array(50).fill("fail"));
    const s = await t.sell(MINT);
    expect(s.status).toBe("fail");
    expect(c.tokens).toBe(1_000_000_000n);
  });
});

describe("landedSwapPrice", () => {
  it("leaves the fee and the new account's rent out of the entry price", () => {
    // paid 0.0325 SOL in all: 0.03 swap + 0.0005 fee + 0.00203928 rent, for 1000 tokens (6 decimals)
    const buy = { lamports: -(30_000_000 + 505_000 + 2_039_280), tokensRaw: 1_000_000_000n, decimals: 6, costLamports: 505_000 + 2_039_280 };
    expect(landedSwapPrice(buy)).toBeCloseTo(0.03 / 1000, 12);
    // a sell: got 0.033 SOL minus the 0.0005 fee
    expect(landedSwapPrice({ lamports: 33_000_000 - 505_000, tokensRaw: -1_000_000_000n, decimals: 6, costLamports: 505_000 })).toBeCloseTo(0.033 / 1000, 12);
    expect(landedSwapPrice({ lamports: -5000, tokensRaw: 0n, decimals: 6, costLamports: 5000 })).toBeNull();
  });
});

describe("/perpanjang", () => {
  it("adds to the planned sell, stacks, and stops 2 hours after the buy", () => {
    const M = 60_000, at = 1_000 * M;
    expect(extendUntil({ at }, at + 4 * M, 5, at + M)).toEqual({ until: at + 9 * M, capped: false });
    expect(extendUntil({ at, extUntil: at + 9 * M }, null, 5, at + 6 * M).until).toBe(at + 14 * M);
    expect(extendUntil({ at }, at + 4 * M, 5, at + 10 * M).until).toBe(at + 15 * M);
    expect(extendUntil({ at, extUntil: at + 100 * M }, null, 60, at + 90 * M)).toEqual({ until: at + 120 * M, capped: true });
  });
  it("reads the minutes", () => {
    expect(["5", "(5)", "5 menit", "2,5", "0.5"].map(parseMinutes)).toEqual([5, 5, 5, 2.5, 0.5]);
    expect(["", "0", "-3", "61", "abc", "5 6"].map(parseMinutes)).toEqual([null, null, null, null, null, null]);
  });
});
