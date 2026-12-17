/**
 * Dry run: builds the real swap order for a paper trade and has the network simulate it. Nothing is signed and nothing
 * is sent: there is no key here, and the only RPC write-like method used is simulateTransaction (a read).
 *
 * The order is built by Jupiter's swap API (it covers the Pump.fun curve, PumpSwap and the other venues). The simulation
 * runs without signature checks, so it can use public addresses that are not ours:
 *  - buy:  a large, long-lived wallet with SOL stands in as the buyer;
 *  - sell: a wallet that holds the token right now stands in as the seller.
 *
 * Timing follows a real order: it is built when the trader decides and simulated again `landMs` later, when a sent
 * transaction would land. If the price ran past the slippage limit in between, the order fails as it would on chain.
 */
import { WSOL_MINT } from "./dex-programs.ts";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_RENT = 0.00203928;
/** Public exchange wallets used as stand-in buyer; the first one that fits is taken. */
const STAND_INS = [
  "AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2",
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  "H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS",
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9",
];

export interface DryRunOptions {
  /** JSON-RPC call; throws on an error answer. */
  rpc: <T>(method: string, params: unknown[]) => Promise<T>;
  /** Swap API base URLs, tried in order when one is unreachable. */
  swapUrls?: string[];
  fetchFn?: typeof fetch;
  slippageBps?: number;
  priorityLamports?: number;
  /** Time between sending and landing. */
  landBuyMs?: number;
  landSellMs?: number;
  /**
   * A sell that fails is built again at the price of that moment, for this long. A token that just moved to a new pool
   * has no route for a while; a real bot would keep trying instead of writing the position off.
   */
  sellWindowMs?: number;
  /** Pause between those tries once the first few quick ones failed. */
  sellRetryMs?: number;
  /** How often a buy asks for a route before it counts as impossible. */
  routeTries?: number;
  standIns?: string[];
  /** Wait after HTTP 429, per try. */
  retryMs?: number;
}

/**
 * "ok": the order would have gone through. "fail": the network or the market refuses it (slippage, no route, program error).
 * "untested": the check itself could not be done (API down, no stand-in); says nothing about the order.
 */
export type DryResult =
  | { status: "ok"; tokensRaw: bigint; decimals: number; sol: number; feeSol: number; rentSol: number; route: string; buildMs: number; tries: number; waitMs?: number }
  | { status: "fail" | "untested"; why: string; feeSol: number; tries: number };

interface TokenBal { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals?: number } }
interface SimValue { err: unknown; logs?: string[] | null; fee?: number | null; preBalances?: number[] | null; postBalances?: number[] | null; preTokenBalances?: TokenBal[] | null; postTokenBalances?: TokenBal[] | null }
interface Order { tx: string; route: string; ms: number }

class Untested extends Error {}
class Refused extends Error {
  constructor(message: string, readonly feeSol = 0) { super(message); }
}
class NoRoute extends Refused {}

/** Throws unless every signature slot of the serialized transaction is empty. */
export function assertUnsigned(txBase64: string): void {
  const b = Buffer.from(txBase64, "base64");
  const n = b[0] ?? 0;
  if (n < 1 || n > 16 || b.length < 1 + n * 64) throw new Error("transaksi tidak dikenali");
  if (b.subarray(1, 1 + n * 64).some((x) => x !== 0)) throw new Error("transaksi sudah berisi tanda tangan");
}

/** Short Indonesian reason from a simulation error and its logs. */
export function simError(v: { err: unknown; logs?: string[] | null }): string {
  const text = (v.logs ?? []).join("\n"), code = /"Custom":(\d+)/.exec(JSON.stringify(v.err) ?? "")?.[1];
  // Jupiter 6001, Pump.fun 6002/6003, PumpSwap 6004: the price moved past the limit
  if (/slippage/i.test(text) || code === "6001") return "harga bergerak melewati batas slippage";
  if (/insufficient (lamports|funds)/i.test(text)) return "saldo wallet pengganti tidak cukup";
  const named = /Error Message: (.+?)\.?$/m.exec(text)?.[1];
  return (named ?? (typeof v.err === "string" ? v.err : JSON.stringify(v.err)) ?? "ditolak").replace(/[,\r\n]/g, " ").slice(0, 90);
}

const raw = (l: TokenBal[] | null | undefined, owner: string, mint: string) =>
  (l ?? []).filter((x) => x.owner === owner && x.mint === mint).reduce((a, x) => a + BigInt(x.uiTokenAmount.amount), 0n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DryRunner {
  private readonly o: Required<DryRunOptions>;
  private buyer: { address: string; at: number } | null = null;

  constructor(o: DryRunOptions) {
    this.o = {
      swapUrls: ["https://lite-api.jup.ag/swap/v1", "https://api.jup.ag/swap/v1"], fetchFn: fetch, slippageBps: 1500,
      priorityLamports: 500_000, landBuyMs: 1500, landSellMs: 1500, sellWindowMs: 120_000, sellRetryMs: 3000, routeTries: 6, standIns: STAND_INS, retryMs: 2000, ...o,
    };
  }

  /** Buys `sol` SOL worth of the token. */
  async buy(mint: string, sol: number): Promise<DryResult> {
    const lamports = BigInt(Math.round(sol * 1e9));
    return this.guard(1, async () => {
      const t0 = Date.now(), user = await this.standInBuyer();
      const order = await this.buildWhenListed(WSOL_MINT, mint, lamports, user);
      const buildMs = Date.now() - t0;
      await sleep(Math.max(0, this.o.landBuyMs - order.ms));
      const v = await this.simulate(order.tx, user, WSOL_MINT, 0n);
      const feeSol = (v.fee ?? 0) / 1e9;
      const tokensRaw = raw(v.postTokenBalances, user, mint) - raw(v.preTokenBalances, user, mint);
      // A wrapped-SOL account he already had is emptied and closed by the swap: that SOL is his, not a refund of the order.
      const old = (v.preTokenBalances ?? []).some((x) => x.owner === user && x.mint === WSOL_MINT) ? Number(raw(v.preTokenBalances, user, WSOL_MINT)) / 1e9 + TOKEN_RENT : 0;
      const paid = v.preBalances && v.postBalances ? (v.preBalances[0]! - v.postBalances[0]!) / 1e9 + old : NaN;
      if (tokensRaw <= 0n) throw new Refused("token tidak diterima", feeSol);
      const rentSol = paid - sol - feeSol;
      // New token account and first-time program accounts cost about 0.002-0.004 SOL; more means the order takes more than asked.
      if (!(rentSol < 0.01)) throw new Refused("SOL yang keluar lebih besar dari ordernya", feeSol);
      const decimals = (v.postTokenBalances ?? []).find((x) => x.mint === mint)?.uiTokenAmount.decimals ?? 6;
      return { status: "ok", tokensRaw, decimals, sol, feeSol, rentSol: Math.max(0, rentSol), route: order.route, buildMs, tries: 1 };
    });
  }

  /** Sells `tokensRaw` base units of the token. `waitMs` in the result: how long it took until an order could be built that went through. */
  async sell(mint: string, tokensRaw: bigint): Promise<DryResult> {
    const used = new Set<string>(), start = Date.now();
    let fees = 0, last: DryResult = { status: "untested", why: "tidak dicoba", feeSol: 0, tries: 0 };
    for (let i = 1; ; i++) {
      const began = Date.now();
      last = await this.guard(i, async () => {
        const t0 = Date.now(), h = await this.standInSeller(mint, tokensRaw, used);
        used.add(h.owner);
        const amount = h.amount < tokensRaw ? h.amount : tokensRaw;
        const order = await this.build(mint, WSOL_MINT, amount, h.owner, false); // proceeds stay wrapped: exact even if he has other SOL
        const buildMs = Date.now() - t0;
        await sleep(Math.max(0, this.o.landSellMs - buildMs));
        const v = await this.simulate(order.tx, h.owner, mint, amount);
        const feeSol = (v.fee ?? 0) / 1e9;
        const got = raw(v.postTokenBalances, h.owner, WSOL_MINT) - raw(v.preTokenBalances, h.owner, WSOL_MINT);
        if (got <= 0n) throw new Refused("SOL tidak diterima", feeSol);
        // a stand-in with less than our amount sells all of his; the proceeds are scaled to our size
        const sol = (Number(got) / 1e9) * (Number(tokensRaw) / Number(amount));
        const decimals = (v.preTokenBalances ?? []).find((x) => x.mint === mint)?.uiTokenAmount.decimals ?? 6;
        return { status: "ok" as const, tokensRaw, decimals, sol, feeSol, rentSol: 0, route: order.route, buildMs, tries: i };
      });
      if (last.status === "ok") return { ...last, feeSol: last.feeSol + fees, waitMs: began - start };
      fees += last.feeSol;
      const pause = i < 4 ? this.o.retryMs / 4 : this.o.sellRetryMs;
      if (Date.now() - start + pause > this.o.sellWindowMs) break;
      await sleep(pause);
    }
    return { ...last, feeSol: fees };
  }

  private async guard(tries: number, run: () => Promise<DryResult>): Promise<DryResult> {
    try { return await run(); } catch (e) {
      const why = ((e as Error).message || String(e)).replace(/[,\r\n]/g, " ").slice(0, 120);
      return e instanceof Refused ? { status: "fail", why, feeSol: e.feeSol, tries } : { status: "untested", why, feeSol: 0, tries };
    }
  }

  /** A system wallet with enough SOL. */
  private async standInBuyer(): Promise<string> {
    if (this.buyer && Date.now() - this.buyer.at < 3_600_000) return this.buyer.address;
    const r = await this.o.rpc<{ value: ({ lamports: number; owner: string } | null)[] }>("getMultipleAccounts", [this.o.standIns, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    for (const [i, a] of r.value.entries()) {
      if (!a || a.owner !== SYSTEM_PROGRAM || a.lamports < 5e9) continue;
      const address = this.o.standIns[i]!;
      this.buyer = { address, at: Date.now() };
      return address;
    }
    throw new Untested("tidak ada wallet pengganti untuk simulasi beli");
  }

  /** The smallest listed holder with enough tokens that is a wallet able to pay the fee (the biggest ones are pools and vaults). */
  private async standInSeller(mint: string, want: bigint, used: Set<string>): Promise<{ owner: string; amount: bigint }> {
    const la = await this.o.rpc<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint, { commitment: "processed" }]);
    const accs = la.value.filter((a) => BigInt(a.amount) > 0n);
    if (!accs.length) throw new Untested("tidak ada pemegang token untuk simulasi jual");
    const inf = await this.o.rpc<{ value: ({ data: { parsed?: { info?: { owner?: string; state?: string; tokenAmount?: { amount: string } } } } } | null)[] }>("getMultipleAccounts", [accs.map((a) => a.address), { encoding: "jsonParsed", commitment: "processed" }]);
    const hs = inf.value.flatMap((a) => { const i = a?.data?.parsed?.info; return i?.owner && i.state !== "frozen" ? [{ owner: i.owner, amount: BigInt(i.tokenAmount?.amount ?? "0") }] : []; }).filter((h) => h.amount > 0n);
    const own = hs.length ? await this.o.rpc<{ value: ({ lamports: number; owner: string } | null)[] }>("getMultipleAccounts", [hs.map((h) => h.owner), { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "processed" }]) : { value: [] };
    const ok = hs.filter((_h, i) => { const a = own.value[i]; return a && a.owner === SYSTEM_PROGRAM && a.lamports > 8_000_000; }).sort((a, b) => (a.amount < b.amount ? -1 : 1));
    const fresh = ok.filter((x) => !used.has(x.owner)), list = fresh.length ? fresh : ok; // the last one may be selling himself
    const h = list.find((x) => x.amount >= want) ?? list.at(-1);
    if (!h) throw new Untested("tidak ada pemegang token untuk simulasi jual");
    return h;
  }

  /** A token seconds old may not be known to the router yet: ask again for a few seconds, as a real bot would. */
  private async buildWhenListed(input: string, output: string, amount: bigint, user: string): Promise<Order> {
    for (let i = 1; ; i++) {
      try { return await this.build(input, output, amount, user, true); } catch (e) {
        if (!(e instanceof NoRoute) || i >= this.o.routeTries) throw e;
        await sleep(this.o.retryMs / 2.5);
      }
    }
  }

  private async build(input: string, output: string, amount: bigint, user: string, wrap: boolean): Promise<Order> {
    const t0 = Date.now();
    const q = await this.api<{ outAmount?: string; routePlan?: { swapInfo?: { label?: string } }[] }>(
      `/quote?inputMint=${input}&outputMint=${output}&amount=${amount}&slippageBps=${this.o.slippageBps}&restrictIntermediateTokens=true`);
    const s = await this.api<{ swapTransaction?: string }>("/swap", {
      quoteResponse: q, userPublicKey: user, wrapAndUnwrapSol: wrap, prioritizationFeeLamports: this.o.priorityLamports,
    });
    if (!s.swapTransaction) throw new Untested("order kosong dari Jupiter");
    assertUnsigned(s.swapTransaction);
    return { tx: s.swapTransaction, route: (q.routePlan ?? []).map((r) => r.swapInfo?.label ?? "?").join(" > ").replace(/,/g, " "), ms: Date.now() - t0 };
  }

  private async api<T>(path: string, body?: unknown): Promise<T> {
    let why = "";
    for (let i = 0; i < 6; i++) {
      const base = this.o.swapUrls[i % this.o.swapUrls.length]!;
      let res: Response;
      try {
        res = await this.o.fetchFn(base + path, { ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000) });
      } catch (e) { why = `Jupiter tidak terhubung (${(e as Error).message})`; continue; }
      if (res.status === 429 || res.status >= 500) { why = `Jupiter HTTP ${res.status}`; await res.body?.cancel(); await sleep(this.o.retryMs); continue; }
      const j = (await res.json().catch(() => ({}))) as T & { errorCode?: string; error?: string };
      if (res.ok) return j;
      const code = `${j.errorCode ?? ""} ${typeof j.error === "string" ? j.error : ""}`.trim();
      if (/NOT_TRADABLE|NO_ROUTES|COULD_NOT_FIND_ANY_ROUTE|no routes? found/i.test(code)) throw new NoRoute("tidak ada rute untuk token ini");
      throw new Untested(`Jupiter HTTP ${res.status} ${code}`.trim());
    }
    throw new Untested(why);
  }

  /** Runs the order on the current state of the chain. Signatures are not checked, so none are needed. */
  private async simulate(tx: string, user: string, mint: string, needs: bigint): Promise<SimValue> {
    const r = await this.o.rpc<{ value: SimValue }>("simulateTransaction", [tx, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
    const v = r.value;
    if (v.err === null || v.err === undefined) return v;
    const why = simError(v);
    // The stand-in itself is unsuitable: no statement about the order.
    if (why.startsWith("saldo wallet") || ["InvalidAccountForFee", "AccountNotFound", "InsufficientFundsForFee"].includes(String(v.err))) throw new Untested(`wallet pengganti tidak cocok (${why})`);
    if (needs > 0n && v.preTokenBalances && raw(v.preTokenBalances, user, mint) < needs) throw new Untested("wallet pengganti sudah menjual tokennya");
    throw new Refused(why, (v.fee ?? 0) / 1e9);
  }
}
