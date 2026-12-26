/**
 * MAINNET: real swaps with the bot's own wallet. Approved by the user on 2026-12-18 as stage 3 (signer + risk limits),
 * for one target only, OFF after every start and switched on by the user from Telegram. The rest of the project stays
 * no-signing (loadConfig still refuses LIVE_TRADING_ENABLED / SIGNING_ENABLED for the API and worker).
 *
 * Safety rules kept in this file:
 *  - The secret key is read from a file the user made on the VPS. It is held only inside a closure that signs;
 *    it is never logged, returned, sent anywhere or written back.
 *  - A transaction is signed only when the bot's wallet is its single signer and pays its fee.
 *  - A buy is never sent twice: a buy whose fate is unknown counts as possibly bought until the wallet shows otherwise.
 */
import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { WSOL_MINT } from "./dex-programs.ts";
import { base58 } from "./swap-price.ts";
import { simError } from "./dry-run.ts";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Decode(s: string): Buffer {
  let n = 0n;
  for (const ch of s) { const i = B58.indexOf(ch); if (i < 0) throw new Error("alamat tidak valid"); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0; for (const ch of s) { if (ch !== "1") break; zeros++; }
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

// ---------------------------------------------------------------- wallet

export interface MainnetWallet {
  readonly address: string;
  /** ed25519 signature of `message`. */
  sign(message: Buffer): Buffer;
}

/** Wallet from an ed25519 secret (32-byte seed). The seed stays inside the returned closure. */
export function walletFromSeed(seed: Uint8Array): MainnetWallet {
  if (seed.length !== 32) throw new Error("kunci dompet tidak valid");
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]), format: "der", type: "pkcs8" });
  const pub = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x!, "base64url");
  const address = base58(pub);
  return Object.freeze({ address, sign: (m: Buffer) => edSign(null, m, key) });
}

/**
 * Loads a Solana keypair file (JSON array of 64 numbers: seed + public key), as written by `solana-keygen` or
 * deploy/buat-dompet.sh. Refuses a file that other users of the machine can read, or whose two halves do not match.
 * Errors never contain the file's content.
 */
export function loadWallet(path: string): MainnetWallet {
  if (!existsSync(path)) throw new Error(`file dompet tidak ada (${path})`);
  if (process.platform !== "win32" && (statSync(path).mode & 0o007) !== 0) throw new Error("file dompet bisa dibaca semua user: jalankan chmod 440");
  let arr: unknown;
  try { arr = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("file dompet tidak bisa dibaca"); }
  if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) throw new Error("isi file dompet tidak valid");
  const bytes = Uint8Array.from(arr as number[]);
  const w = walletFromSeed(bytes.subarray(0, 32));
  if (base58(bytes.subarray(32, 64)) !== w.address) throw new Error("file dompet rusak: kunci publik tidak cocok");
  bytes.fill(0);
  return w;
}

// ---------------------------------------------------------------- transactions

function readU16(b: Buffer, o: number): [number, number] {
  let v = 0, s = 0, i = o;
  for (;;) { const x = b[i++]!; v |= (x & 0x7f) << s; if (!(x & 0x80)) break; s += 7; if (s > 14) throw new Error("transaksi tidak dikenali"); }
  return [v, i];
}
const writeU16 = (n: number): Buffer => { const out: number[] = []; let v = n; for (;;) { const x = v & 0x7f; v >>= 7; if (v) out.push(x | 0x80); else { out.push(x); break; } } return Buffer.from(out); };

/** Layout of a serialized transaction: signature slots, the message and its required signers. */
export function parseTx(tx: Buffer): { sigCount: number; sigStart: number; message: Buffer; required: number; signers: string[] } {
  const [sigCount, sigStart] = readU16(tx, 0);
  const msgStart = sigStart + sigCount * 64;
  if (sigCount < 1 || msgStart >= tx.length) throw new Error("transaksi tidak dikenali");
  const message = tx.subarray(msgStart);
  let o = message[0]! & 0x80 ? 1 : 0; // versioned message: one prefix byte
  const required = message[o]!;
  o += 3;
  const [nKeys, k0] = readU16(message, o);
  if (required < 1 || required > nKeys || k0 + nKeys * 32 > message.length) throw new Error("transaksi tidak dikenali");
  const signers = Array.from({ length: required }, (_, i) => base58(message.subarray(k0 + i * 32, k0 + (i + 1) * 32)));
  return { sigCount, sigStart, message, required, signers };
}

/** Signs a transaction built by the swap API. Only if the wallet is its one and only signer (and so its fee payer). */
export function signTx(txBase64: string, w: MainnetWallet): { tx: string; sig: string } {
  const tx = Buffer.from(txBase64, "base64");
  const p = parseTx(tx);
  if (p.required !== 1 || p.sigCount !== 1 || p.signers[0] !== w.address) throw new Error("transaksi bukan untuk dompet bot ini: tidak ditandatangani");
  const sig = w.sign(p.message);
  sig.copy(tx, p.sigStart);
  return { tx: tx.toString("base64"), sig: base58(sig) };
}

/** A signed legacy transaction that closes an empty token account and gives its rent back to the wallet. */
export function closeAccountTx(w: MainnetWallet, account: string, tokenProgram: string, blockhash: string): { tx: string; sig: string } {
  const keys = [w.address, account, tokenProgram].map(base58Decode);
  if (keys.some((k) => k.length !== 32) || base58Decode(blockhash).length !== 32) throw new Error("alamat tidak valid");
  const ix = Buffer.concat([Buffer.from([2]), writeU16(3), Buffer.from([1, 0, 0]), writeU16(1), Buffer.from([9])]); // CloseAccount(account, dest = owner, owner)
  const message = Buffer.concat([Buffer.from([1, 0, 1]), writeU16(3), ...keys, base58Decode(blockhash), writeU16(1), ix]);
  const sig = w.sign(message);
  return { tx: Buffer.concat([writeU16(1), sig, message]).toString("base64"), sig: base58(sig) };
}

// ---------------------------------------------------------------- trading

export interface MainnetOptions {
  rpc: <T>(method: string, params: unknown[]) => Promise<T>;
  wallet: MainnetWallet;
  swapUrls?: string[];
  fetchFn?: typeof fetch;
  slippageBps?: number;
  priorityLamports?: number;
  /** How long a sell keeps being rebuilt and sent before it gives up for now. */
  sellWindowMs?: number;
  /** Pause between polls of a sent transaction, and between re-sends. */
  pollMs?: number;
  /** Last resort when the block height cannot be read: a transaction not seen after this long counts as not landed. */
  landTimeoutMs?: number;
  retryMs?: number;
  /** Buy orders at most, when a landed buy failed on slippage (nothing bought, only its fee). */
  buyTries?: number;
  /** Jupiter Swap V2, used when V1 has no route for a token. */
  orderUrl?: string;
  /** A token V1 does not route is bought only if selling it right back would lose at most this share. */
  maxRoundTrip?: number;
}

/** What one landed transaction did to the wallet. */
export interface Landed {
  sig: string; lamports: number; tokensRaw: bigint; decimals: number; route: string;
  /** Part of `lamports` that did not go into the swap: network fee and the rent of accounts the tx created. */
  costLamports: number;
}
/** SOL per token actually paid (or received) in the swap of a landed tx, fee and account rent left out; null if not readable. */
export function landedSwapPrice(l: Pick<Landed, "lamports" | "tokensRaw" | "decimals" | "costLamports">): number | null {
  const tok = Math.abs(Number(l.tokensRaw)) / 10 ** l.decimals, sol = (Math.abs(l.lamports) + (l.lamports < 0 ? -l.costLamports : l.costLamports)) / 1e9;
  return tok > 0 && sol > 0 ? sol / tok : null;
}
export type BuyResult =
  | ({ status: "ok" } & Landed)
  /** Refused or failed on chain; `lamports` = what it cost (fee), 0 when nothing landed. */
  | { status: "fail"; why: string; sig: string | null; lamports: number }
  /** Sent, but whether it landed could not be told: treat as possibly bought. */
  | { status: "unknown"; why: string; sig: string };
export type SellResult =
  | ({ status: "ok"; tries: number; closed: Landed | null } & Landed)
  | { status: "empty" }
  | { status: "fail"; why: string; tries: number; lamports: number };

class NoRoute extends Error {}
/** An unsigned order. `requestId`: from Swap V2, so Jupiter's /execute also sends it. */
interface Order { tx: string; route: string; lastValid: number | null; requestId?: string }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface TokenBal { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals?: number } }
interface TxMeta { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[]; logMessages?: string[] }

export class MainnetTrader {
  private readonly o: Required<MainnetOptions>;
  constructor(o: MainnetOptions) {
    this.o = { swapUrls: ["https://lite-api.jup.ag/swap/v1", "https://api.jup.ag/swap/v1"], fetchFn: fetch, slippageBps: 1500, priorityLamports: 500_000, sellWindowMs: 120_000, pollMs: 1500, landTimeoutMs: 90_000, retryMs: 2000, buyTries: 2, orderUrl: "https://api.jup.ag/swap/v2", maxRoundTrip: 0.25, ...o };
  }
  get address(): string { return this.o.wallet.address; }

  async balanceSol(): Promise<number> {
    const r = await this.o.rpc<{ value: number }>("getBalance", [this.address, { commitment: "confirmed" }]);
    return r.value / 1e9;
  }

  /** The wallet's token accounts for a mint: address, program, raw amount. */
  async tokenAccounts(mint: string): Promise<{ address: string; program: string; amount: bigint; decimals: number }[]> {
    const r = await this.o.rpc<{ value: { pubkey: string; account: { owner: string; data: { parsed?: { info?: { tokenAmount?: { amount: string; decimals: number } } } } } }[] }>(
      "getTokenAccountsByOwner", [this.address, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
    return r.value.map((a) => ({ address: a.pubkey, program: a.account.owner, amount: BigInt(a.account.data.parsed?.info?.tokenAmount?.amount ?? "0"), decimals: a.account.data.parsed?.info?.tokenAmount?.decimals ?? 6 }));
  }

  /** Buys `sol` SOL worth of the token. Sent once: never re-built after it may have landed. */
  /**
   * Buys once. A buy that landed but failed on slippage bought nothing, so a fresh order is built (at most `buyTries` in all)
   * while `again()` says the trade is still worth it; a buy that may still land is never rebuilt.
   * `lamports` includes the fees of the failed tries.
   */
  async buy(mint: string, sol: number, again: () => boolean = () => true): Promise<BuyResult> {
    const lamports = BigInt(Math.round(sol * 1e9));
    let spent = 0;
    for (let n = 1; ; n++) {
      let order: Order;
      try { order = await this.buildWhenListed(WSOL_MINT, mint, lamports); } catch (e) { return { status: "fail", why: (e as Error).message, sig: null, lamports: spent }; }
      let signed: { tx: string; sig: string };
      try { signed = signTx(order.tx, this.o.wallet); } catch (e) { return { status: "fail", why: (e as Error).message, sig: null, lamports: spent }; }
      const land = await this.sendAndWait(signed, order.lastValid, order.requestId);
      if (land.state === "unknown") return { status: "unknown", why: land.why, sig: signed.sig };
      if (land.state === "dropped") return { status: "fail", why: "transaksi tidak masuk blok", sig: signed.sig, lamports: spent };
      const got = await this.landed(signed.sig, mint, order.route);
      if (!got) return { status: "unknown", why: "transaksi masuk tapi isinya belum terbaca", sig: signed.sig };
      if (land.err !== null) {
        const why = simError({ err: land.err, logs: got.logs });
        if (/slippage/.test(why) && got.l.tokensRaw <= 0n && n < this.o.buyTries && again()) { spent += got.l.lamports; continue; }
        return { status: "fail", why: n > 1 ? `${why} (${n}x dicoba)` : why, sig: signed.sig, lamports: got.l.lamports + spent };
      }
      if (got.l.tokensRaw <= 0n) return { status: "fail", why: "token tidak diterima", sig: signed.sig, lamports: got.l.lamports + spent };
      return { status: "ok", ...got.l, lamports: got.l.lamports + spent, costLamports: got.l.costLamports - spent };
    }
  }

  /** Sells every token of this mint in the wallet; rebuilds and re-sends at the price of the moment until `sellWindowMs`. Then closes the empty account. */
  sell(mint: string): Promise<SellResult> { return this.sellDownTo(mint, () => 0n); }

  /**
   * Sells `fraction` (0..1) of the tokens of this mint now in the wallet and keeps the rest (no account close).
   * Retried like `sell`; the amount to keep is fixed at the start, so a sell that landed unseen is never sold again.
   */
  sellPart(mint: string, fraction: number): Promise<SellResult> {
    const f = BigInt(Math.round(Math.min(1, Math.max(0, fraction)) * 1_000_000));
    return this.sellDownTo(mint, (have) => have - (have * f) / 1_000_000n);
  }

  /** Sells down to `keepOf(balance at the start)` tokens; closes the account when nothing is kept. */
  private async sellDownTo(mint: string, keepOf: (have: bigint) => bigint): Promise<SellResult> {
    const start = Date.now();
    let keep: bigint | null = null;
    let tries = 0, spent = 0, why = "tidak dicoba", maybe: { sig: string; route: string } | null = null;
    for (;;) {
      const accs = await this.tokenAccounts(mint).catch(() => null);
      if (accs) {
        const have = accs.reduce((a, x) => a + x.amount, 0n);
        keep ??= keepOf(have);
        const amount = have - keep, closing = keep === 0n;
        if (amount <= 0n) {
          // a sell whose fate was unknown did land after all: read what it brought
          const got = maybe ? await this.landed(maybe.sig, mint, maybe.route) : null;
          if (got) { const closed = closing ? await this.closeEmpty(mint).catch(() => null) : null; return { status: "ok", tries, closed, ...got.l, lamports: got.l.lamports - spent }; }
          return { status: "empty" };
        }
        tries++;
        try {
          const order = await this.build(mint, WSOL_MINT, amount);
          const signed = signTx(order.tx, this.o.wallet);
          const land = await this.sendAndWait(signed, order.lastValid, order.requestId);
          if (land.state === "landed") {
            const got = await this.landed(signed.sig, mint, order.route);
            if (land.err === null && got) {
              const closed = closing ? await this.closeEmpty(mint).catch(() => null) : null;
              return { status: "ok", tries, closed, ...got.l, lamports: got.l.lamports - spent };
            }
            if (land.err === null) maybe = { sig: signed.sig, route: order.route }; // landed, content not read yet
            else { spent += got ? -got.l.lamports : 5000; why = got ? simError({ err: land.err, logs: got.logs }) : "transaksi gagal"; }
          } else {
            why = land.state === "dropped" ? "transaksi tidak masuk blok" : land.why;
            if (land.state === "unknown") maybe = { sig: signed.sig, route: order.route };
          }
          // the next round reads the wallet first, so a sell that did land is never sold twice
        } catch (e) { why = (e as Error).message; }
      } else why = "saldo token tidak terbaca";
      if (Date.now() - start + this.o.retryMs > this.o.sellWindowMs) return { status: "fail", why, tries, lamports: -spent };
      await sleep(tries < 4 ? this.o.retryMs / 4 : this.o.retryMs);
    }
  }

  /** Closes the wallet's empty token accounts of this mint (gives the ~0.002 SOL rent back). */
  async closeEmpty(mint: string): Promise<Landed | null> {
    const empty = (await this.tokenAccounts(mint)).filter((a) => a.amount === 0n);
    let total = 0, last: Landed | null = null;
    for (const a of empty) {
      const bh = await this.o.rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
      const signed = closeAccountTx(this.o.wallet, a.address, a.program, bh.value.blockhash);
      const land = await this.sendAndWait(signed, bh.value.lastValidBlockHeight);
      if (land.state !== "landed" || land.err !== null) continue;
      const got = await this.landed(signed.sig, mint, "tutup akun");
      if (got) { total += got.l.lamports; last = { ...got.l, lamports: total }; }
    }
    return last;
  }

  /** What a landed transaction did to the wallet (SOL change incl. fee and rent, token change). */
  private async landed(sig: string, mint: string, route: string): Promise<{ l: Landed; logs: string[] } | null> {
    for (let i = 0; i < 8; i++) {
      const t = await this.o.rpc<{ meta: TxMeta | null; transaction: { message: { accountKeys: (string | { pubkey: string })[] } } } | null>(
        "getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]).catch(() => null);
      if (t?.meta) {
        const keys = t.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)), i0 = keys.indexOf(this.address);
        const tok = (l?: TokenBal[]) => (l ?? []).filter((x) => x.owner === this.address && x.mint === mint).reduce((a, x) => a + BigInt(x.uiTokenAmount.amount), 0n);
        const dec = [...(t.meta.postTokenBalances ?? []), ...(t.meta.preTokenBalances ?? [])].find((x) => x.mint === mint)?.uiTokenAmount.decimals ?? 6;
        const lam = i0 >= 0 ? t.meta.postBalances[i0]! - t.meta.preBalances[i0]! : -t.meta.fee;
        // accounts this tx opened (rent-sized, at most 0.003 SOL each): paid by the wallet, not part of the price
        const rent = t.meta.postBalances.reduce((a, post, i) => (i !== i0 && t.meta!.preBalances[i] === 0 && post > 0 && post <= 3_000_000 ? a + post : a), 0);
        // SOL that stayed wrapped counts as SOL
        const wsol = Number(tok2(t.meta.postTokenBalances, this.address) - tok2(t.meta.preTokenBalances, this.address));
        return { l: { sig, lamports: lam + wsol, tokensRaw: tok(t.meta.postTokenBalances) - tok(t.meta.preTokenBalances), decimals: dec, route, costLamports: t.meta.fee + rent }, logs: t.meta.logMessages ?? [] };
      }
      await sleep(this.o.pollMs);
    }
    return null;
  }

  /**
   * Sends and re-sends one signed transaction until it shows up confirmed, or its blockhash has expired (then it can no
   * longer land: "dropped"). "unknown" only when neither could be told. A V2 order also goes through Jupiter's /execute:
   * the same signed transaction, so it can land only once whoever sends it.
   */
  private async sendAndWait(s: { tx: string; sig: string }, lastValid: number | null, requestId?: string): Promise<{ state: "landed"; err: unknown } | { state: "dropped" } | { state: "unknown"; why: string }> {
    let executing = false;
    const execute = () => {
      if (!requestId || executing) return;
      executing = true;
      void this.o.fetchFn(this.o.orderUrl + "/execute", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signedTransaction: s.tx, requestId }), signal: AbortSignal.timeout(30_000) })
        .then((r) => r.body?.cancel()).catch(() => null).finally(() => { executing = false; });
    };
    const send = () => { execute(); return this.o.rpc<string>("sendTransaction", [s.tx, { encoding: "base64", skipPreflight: true, maxRetries: 0 }]).catch(() => null); };
    const t0 = Date.now();
    await send();
    for (let i = 1; ; i++) {
      await sleep(this.o.pollMs);
      const st = await this.o.rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[s.sig], { searchTransactionHistory: false }]).catch(() => null);
      const v = st?.value[0];
      if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return { state: "landed", err: v.err ?? null };
      if (v) continue; // processed: wait for confirmation, no re-send needed
      const h = lastValid === null ? null : await this.o.rpc<number>("getBlockHeight", [{ commitment: "confirmed" }]).catch(() => null);
      if (h !== null && lastValid !== null && h > lastValid) {
        // expired: one more look with history, a late confirmation must not be missed
        const fin = await this.o.rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[s.sig], { searchTransactionHistory: true }]).catch(() => null);
        const f = fin?.value[0];
        if (f) return { state: "landed", err: f.err ?? null };
        return fin ? { state: "dropped" } : { state: "unknown", why: "status transaksi tidak terbaca" };
      }
      if (Date.now() - t0 > this.o.landTimeoutMs) return { state: "unknown", why: "status transaksi tidak jelas setelah batas waktu" };
      if (i % 2 === 0) await send();
    }
  }

  private async buildWhenListed(input: string, output: string, amount: bigint) {
    for (let i = 1; ; i++) {
      try { return await this.build(input, output, amount); } catch (e) {
        if (!(e instanceof NoRoute) || i >= 6) throw e;
        await sleep(this.o.retryMs / 2.5);
      }
    }
  }

  /** Swap V1 first (own priority fee); a token it does not route goes to Swap V2. */
  private async build(input: string, output: string, amount: bigint): Promise<Order> {
    try { return await this.buildV1(input, output, amount); } catch (e) { if (!(e instanceof NoRoute)) throw e; }
    const o = await this.orderV2(input, output, amount, true);
    if (input === WSOL_MINT) {
      // some tokens can be bought but not sold: ask for the way back before paying
      const back = await this.orderV2(output, WSOL_MINT, o.out, false).catch((e) => { throw e instanceof NoRoute ? new NoRoute("token bisa dibeli tapi tidak bisa dijual: tidak dibeli") : e; });
      const loss = 1 - Number(back.out) / Number(amount);
      if (!(loss <= this.o.maxRoundTrip)) throw new Error(`beli lalu jual langsung rugi ${(loss * 100).toFixed(0)}%: tidak dibeli`);
    }
    return { tx: o.tx, route: o.route, lastValid: o.lastValid, requestId: o.requestId };
  }

  private async orderV2(input: string, output: string, amount: bigint, forWallet: boolean): Promise<Order & { requestId: string; out: bigint }> {
    const url = `${this.o.orderUrl}/order?inputMint=${input}&outputMint=${output}&amount=${amount}&slippageBps=${this.o.slippageBps}&excludeRouters=jupiterz${forWallet ? `&taker=${this.address}` : ""}`;
    let why = "";
    for (let i = 0; i < 3; i++) {
      let res: Response;
      try { res = await this.o.fetchFn(url, { signal: AbortSignal.timeout(5000) }); } catch (e) { why = `Jupiter tidak terhubung (${(e as Error).message})`; continue; }
      if (res.status === 429 || res.status >= 500) { why = `Jupiter HTTP ${res.status}`; await res.body?.cancel(); await sleep(this.o.retryMs); continue; }
      const j = (await res.json().catch(() => ({}))) as { inputMint?: string; outputMint?: string; inAmount?: string; outAmount?: string; transaction?: string | null; requestId?: string; router?: string; swapType?: string; lastValidBlockHeight?: string | number; error?: string; errorMessage?: string; routePlan?: { swapInfo?: { label?: string } }[] };
      if (!res.ok || !j.outAmount || j.outAmount === "0") {
        const msg = String(j.error ?? j.errorMessage ?? "");
        if (res.ok || /quote|route|tradable/i.test(msg)) throw new NoRoute("tidak ada rute untuk token ini");
        throw new Error(`Jupiter HTTP ${res.status} ${msg.slice(0, 80)}`.trim());
      }
      if (j.inputMint !== input || j.outputMint !== output || j.inAmount !== String(amount)) throw new Error("order Jupiter tidak sesuai permintaan");
      if (forWallet && (!j.transaction || !j.requestId)) throw new Error(`order kosong dari Jupiter ${String(j.errorMessage ?? "").slice(0, 80)}`.trim());
      return { tx: j.transaction ?? "", requestId: j.requestId ?? "", out: BigInt(j.outAmount), lastValid: Number(j.lastValidBlockHeight) || null, route: (j.routePlan ?? []).map((r) => r.swapInfo?.label ?? "?").join(" > ").replace(/,/g, " ") || (j.router ?? "?") };
    }
    throw new Error(why);
  }

  private async buildV1(input: string, output: string, amount: bigint): Promise<Order> {
    const q = await this.api<{ outAmount?: string; routePlan?: { swapInfo?: { label?: string } }[] }>(
      `/quote?inputMint=${input}&outputMint=${output}&amount=${amount}&slippageBps=${this.o.slippageBps}&restrictIntermediateTokens=true`);
    const s = await this.api<{ swapTransaction?: string; lastValidBlockHeight?: number }>("/swap", {
      quoteResponse: q, userPublicKey: this.address, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: this.o.priorityLamports,
    });
    if (!s.swapTransaction) throw new Error("order kosong dari Jupiter");
    return { tx: s.swapTransaction, route: (q.routePlan ?? []).map((r) => r.swapInfo?.label ?? "?").join(" > ").replace(/,/g, " "), lastValid: s.lastValidBlockHeight ?? null };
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
      if (/NOT_TRADABLE/i.test(code)) throw new NoRoute("Jupiter tidak mau memperdagangkan token ini (not tradable)");
      if (/NO_ROUTES|COULD_NOT_FIND_ANY_ROUTE|no routes? found/i.test(code)) throw new NoRoute("tidak ada rute untuk token ini");
      throw new Error(`Jupiter HTTP ${res.status} ${code}`.trim());
    }
    throw new Error(why);
  }
}
const tok2 = (l: TokenBal[] | undefined, owner: string) => (l ?? []).filter((x) => x.owner === owner && x.mint === WSOL_MINT).reduce((a, x) => a + BigInt(x.uiTokenAmount.amount), 0n);

// ---------------------------------------------------------------- risk limits and book

export interface MainnetPosition {
  key: string; label: string; mint: string; name: string;
  /** buying: sent, result not known yet · open: tokens in the wallet · selling: sell running */
  state: "buying" | "open" | "selling";
  at: number; buySig: string | null; usd: number;
  /** SOL change of the wallet so far for this position (buy, failed sells), lamports */
  lamports: number;
  /** SOL price at the buy */
  sp: number;
  /** /perpanjang: the planned sell waits until this time (ms) */
  extUntil?: number;
  /** Cicil: share of the tokens still to keep after the caller's partial sells not followed yet (1 = nothing owed). */
  keep?: number;
  /** Cicil: the caller sells already counted (his tx signatures), so a restart or a second path never counts one twice. */
  cicilKeys?: string[];
  /** Cicil: partial sells that landed. */
  parts?: number;
  /** Price paid in the buy swap (SOL per token) and the market cap then (USD), for display. */
  entryPx?: number; entryMc?: number;
}
/** Longest time a real position may be held with /perpanjang, counted from its buy. */
export const MAX_EXT_HOLD_MS = 120 * 60_000;
/** New planned sell time: `minutes` after the current one (or after now when that has passed), within MAX_EXT_HOLD_MS of the buy. */
export function extendUntil(p: Pick<MainnetPosition, "at" | "extUntil">, plannedAt: number | null, minutes: number, now: number): { until: number; capped: boolean } {
  const want = Math.max(now, plannedAt ?? 0, p.extUntil ?? 0) + minutes * 60_000, cap = p.at + MAX_EXT_HOLD_MS;
  return { until: Math.min(want, cap), capped: want > cap };
}
/** Minutes typed after /perpanjang: "5", "(5)", "5 menit", "2,5"; null when it is not 0.1 to 60. */
export function parseMinutes(s: string): number | null {
  const m = s.trim().match(/^\(?\s*(\d{1,3}(?:[.,]\d+)?)\s*(?:m|mnt|menit)?\s*\)?$/i), n = m ? Number(m[1]!.replace(",", ".")) : NaN;
  return n >= 0.1 && n <= 60 ? n : null;
}
/** Profit goal of the real-money trades. Only reset on the user's request (`resetGoal`), never by a restart or new code. */
export interface MainnetGoal { goalUsd: number; since: string; pnlUsd: number; trades: number; wins: number; reached: string | null; /** amount set by the user, kept on a reset */ custom?: boolean }
/** Sleep mode (/modetidur N): net result since it was switched on. Its own count, so midnight does not reset it. */
export interface MainnetSleep { limitUsd: number; since: string; pnlUsd: number; trades: number }
export interface MainnetBookData { day: string; pnlUsd: number; trades: number; positions: MainnetPosition[]; goal?: MainnetGoal; goalsDone?: MainnetGoal[]; sleep?: MainnetSleep }
/** "4", "$4", "4,5", "4 dollar" → dollars; null when it is not a usable loss limit. */
export function parseLossUsd(s: string): number | null {
  const m = /^\(?\$?\s*(\d+(?:[.,]\d+)?)\s*(?:\$|usd|dollar|dolar)?\)?$/i.exec(s.trim()), n = m ? Number(m[1]!.replace(",", ".")) : NaN;
  return n >= 0.1 && n <= 1000 ? n : null;
}

/** "100", "$100", "1.000", "75,5" → dollars; null when it is not a usable profit goal ($1 to $100,000). */
export function parseGoalUsd(s: string): number | null {
  const m = /^\$?\s*(\d+(?:[.,]\d+)*)\s*(?:\$|usd|dollar|dolar)?$/i.exec(s.trim());
  if (!m) return null;
  const t = m[1]!, n = Number(/^\d{1,3}(?:[.,]\d{3})+$/.test(t) ? t.replace(/[.,]/g, "") : t.replace(",", "."));
  return n >= 1 && n <= 100_000 ? Math.round(n * 100) / 100 : null;
}

/** Calendar day in the given offset (WIB = +7). */
export const dayKey = (ms: number, offsetH = 7) => new Date(ms + offsetH * 3_600_000).toISOString().slice(0, 10);

/**
 * Risk limits. `enabled` lives in memory only, so every start is OFF until the user switches it on.
 * The day's result and the open positions are on disk, so a restart neither forgets a position nor resets the loss limit.
 */
export class MainnetBook {
  enabled = false;
  data: MainnetBookData;
  /** True right after the close that first reached the goal. */
  goalReachedNow = false;
  /** Sleep mode that a restart ended (every start is OFF). */
  sleepLost: MainnetSleep | null = null;
  constructor(readonly file: string, readonly limits: { usd: number; dailyLossUsd: number; maxOpen: number; reserveSol: number; goalUsd?: number }, private readonly now = () => Date.now()) {
    let d: MainnetBookData | null = null;
    if (existsSync(file)) { try { d = JSON.parse(readFileSync(file, "utf8")) as MainnetBookData; } catch { throw new Error(`${file} rusak: periksa dulu, posisi uang asli bisa tercatat di sana`); } }
    this.data = d ?? { day: dayKey(this.now()), pnlUsd: 0, trades: 0, positions: [] };
    this.roll();
    if (this.data.sleep) { this.sleepLost = this.data.sleep; delete this.data.sleep; this.save(); }
    if (!this.data.goal) { this.data.goal = this.newGoal(); this.save(); }
  }
  private newGoal(): MainnetGoal { return { goalUsd: this.limits.goalUsd ?? 50, since: new Date(this.now()).toISOString(), pnlUsd: 0, trades: 0, wins: 0, reached: null }; }
  get goal(): MainnetGoal { return (this.data.goal ??= this.newGoal()); }
  /** Keeps the old goal in goalsDone and starts a new one from $0 (only on the user's request). */
  resetGoal(): MainnetGoal { const old = this.goal; (this.data.goalsDone ??= []).push(old); this.data.goal = { ...this.newGoal(), ...(old.custom ? { goalUsd: old.goalUsd, custom: true } : {}) }; this.save(); return old; }
  /** Changes the amount only; the result so far stays. */
  setGoalUsd(usd: number) { const g = this.goal; g.goalUsd = usd; g.custom = true; g.reached = g.pnlUsd >= usd ? g.reached ?? new Date(this.now()).toISOString() : null; this.save(); }
  private roll() { const k = dayKey(this.now()); if (this.data.day !== k) { this.data.day = k; this.data.pnlUsd = 0; this.data.trades = 0; } }
  save() {
    const tmp = this.file + ".tmp", fd = openSync(tmp, "w");
    try { writeSync(fd, JSON.stringify(this.data, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.file);
  }
  /** Switches real buying on in sleep mode; the count starts at $0. */
  startSleep(limitUsd: number) { this.data.sleep = { limitUsd, since: new Date(this.now()).toISOString(), pnlUsd: 0, trades: 0 }; this.enabled = true; this.save(); }
  /** Normal mode, without the sleep limit. */
  on() { this.enabled = true; this.dropSleep(); }
  /** No new real buys until the user switches it on again. Selling is not touched. */
  off() { this.enabled = false; this.dropSleep(); }
  private dropSleep() { if (this.data.sleep) { delete this.data.sleep; this.save(); } }
  /** Net loss since sleep mode started is at its limit (less than a cent left counts as reached). */
  get sleepHit(): boolean { const s = this.data.sleep; return !!s && s.pnlUsd < -s.limitUsd + 0.01; }
  /** One position at a time in sleep mode: two could lose together, far past the limit. */
  get maxOpen(): number { return this.data.sleep ? 1 : this.limits.maxOpen; }
  /** Loss of the day reached? */
  get limitHit(): boolean { this.roll(); return this.data.pnlUsd <= -this.limits.dailyLossUsd; }
  /** Why a new buy is not allowed now, or null. */
  refuse(balanceSol: number | null, needSol: number): string | null {
    this.roll();
    if (!this.enabled) return "mainnet mati (/mainnetlanjut untuk menyalakan)";
    if (this.limitHit) return `batas rugi harian $${this.limits.dailyLossUsd} sudah tercapai (hari ini ${this.data.pnlUsd.toFixed(2)})`;
    if (this.sleepHit) return `batas rugi mode tidur $${this.data.sleep!.limitUsd} sudah tercapai`;
    if (this.data.positions.length >= this.maxOpen) return `sudah ada ${this.data.positions.length} posisi uang asli terbuka (maksimal ${this.maxOpen}${this.data.sleep ? " selama mode tidur" : ""})`;
    if (balanceSol === null) return "saldo dompet tidak terbaca";
    if (balanceSol < needSol + this.limits.reserveSol) return `saldo dompet ${balanceSol.toFixed(4)} SOL kurang (perlu ${(needSol + this.limits.reserveSol).toFixed(4)} SOL termasuk cadangan biaya)`;
    return null;
  }
  open(p: MainnetPosition) { this.data.positions.push(p); this.save(); }
  update(key: string, f: (p: MainnetPosition) => void) { const p = this.data.positions.find((x) => x.key === key); if (p) { f(p); this.save(); } }
  /** Closes a position with its final USD result; true when this close reached the day's loss limit. */
  close(key: string, pnlUsd: number | null): boolean {
    this.roll();
    const before = this.limitHit;
    this.data.positions = this.data.positions.filter((x) => x.key !== key);
    this.goalReachedNow = false;
    if (pnlUsd !== null) {
      this.data.pnlUsd += pnlUsd; this.data.trades++;
      if (this.data.sleep) { this.data.sleep.pnlUsd += pnlUsd; this.data.sleep.trades++; }
      const g = this.goal;
      g.pnlUsd += pnlUsd; g.trades++; if (pnlUsd > 0) g.wins++;
      if (!g.reached && g.pnlUsd >= g.goalUsd) { g.reached = new Date(this.now()).toISOString(); this.goalReachedNow = true; }
    }
    this.save();
    return !before && this.limitHit;
  }
  get(key: string) { return this.data.positions.find((x) => x.key === key); }
}
