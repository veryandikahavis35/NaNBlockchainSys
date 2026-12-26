/**
 * STRATEGI (murni, tanpa jaringan dan tanpa file): membaca transaksi target, mengelompokkan jadi "episode"
 * (beli pertama -> keluar penuh), menebak kapan target keluar, dan menghitung untung/rugi paper.
 *
 * Dipindahkan apa adanya dari scripts/paper-caller.ts (v1.1.0-beta). Bedanya hanya: angka aturan (fee, slippage, dsb.)
 * tidak lagi dibaca dari variabel global, tapi dikirim lewat parameter, jadi bagian ini bisa dipakai dan diuji sendiri.
 */
import { WSOL_MINT } from "./dex-programs.ts";
import type { RpcTransaction } from "./types.ts";

export const QUOTE_MINTS = new Set([WSOL_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCE8BenwNYB"]);

export const keysOf = (tx: RpcTransaction) => tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
export const isSigner = (tx: RpcTransaction, who: string) => tx.transaction.message.accountKeys.some((k) => typeof k !== "string" && k.pubkey === who && k.signer);
export const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]! : NaN);

/** Perubahan saldo satu token per pemilik dalam satu transaksi. */
export function ownerDeltas(tx: RpcTransaction, mint: string): Map<string, number> {
  const d = new Map<string, number>();
  for (const b of tx.meta?.preTokenBalances ?? []) if (b.mint === mint && b.owner) d.set(b.owner, (d.get(b.owner) ?? 0) - Number(b.uiTokenAmount.amount) / 10 ** b.uiTokenAmount.decimals);
  for (const b of tx.meta?.postTokenBalances ?? []) if (b.mint === mint && b.owner) d.set(b.owner, (d.get(b.owner) ?? 0) + Number(b.uiTokenAmount.amount) / 10 ** b.uiTokenAmount.decimals);
  return d;
}

export interface Trade { mint: string; t: number; slot: number; sig: string; v: number; sol: number; /** USDC+USDT change of the wallet (some wallets trade with stablecoins) */ stable: number; /** his balance of this token before the tx */ pre: number; /** his token account for this mint */ ata: string | null }

/** The wallet's token trades in one tx (non-quote mints only). */
export function tradesOf(tx: RpcTransaction, sig: string, w: string): Trade[] {
  if (!tx.meta || tx.meta.err || !isSigner(tx, w)) return [];
  const keys = keysOf(tx);
  const i = keys.indexOf(w);
  const sol = (tx.meta.postBalances[i]! - tx.meta.preBalances[i]!) / 1e9;
  const mints = new Set<string>();
  for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) if (b.owner === w && !QUOTE_MINTS.has(b.mint)) mints.add(b.mint);
  const out: Trade[] = [];
  let stable = 0;
  for (const q of QUOTE_MINTS) if (q !== WSOL_MINT) stable += ownerDeltas(tx, q).get(w) ?? 0;
  for (const m of mints) {
    const v = ownerDeltas(tx, m).get(w) ?? 0;
    const preB = (tx.meta.preTokenBalances ?? []).find((b) => b.owner === w && b.mint === m);
    const anyB = preB ?? (tx.meta.postTokenBalances ?? []).find((b) => b.owner === w && b.mint === m);
    const pre = preB ? Number(preB.uiTokenAmount.amount) / 10 ** preB.uiTokenAmount.decimals : 0;
    const ata = anyB ? keys[anyB.accountIndex] ?? null : null;
    if (Math.abs(v) > 0) out.push({ mint: m, t: tx.blockTime ?? 0, slot: tx.slot, sig, v, sol, stable, pre, ata });
  }
  return out;
}

export interface Episode { mint: string; firstBuy: number; firstSig: string; peak: number; exit: number | null; trades: Trade[] }

/** Group trades per mint into one episode: first buy -> full exit (position <= 1% of peak). */
export function episodes(trades: Trade[]): Episode[] {
  const by = new Map<string, Trade[]>();
  for (const t of trades) (by.get(t.mint) ?? by.set(t.mint, []).get(t.mint)!).push(t);
  const eps: Episode[] = [];
  for (const [mint, list] of by) {
    list.sort((a, b) => a.slot - b.slot || a.t - b.t);
    if (list[0]!.v <= 0) continue; // history starts mid-position: unknown first buy
    let pos = 0, peak = 0, exit: number | null = null;
    for (const t of list) {
      pos += t.v; peak = Math.max(peak, pos);
      exit = pos <= peak * 0.01 ? t.t : null;
    }
    eps.push({ mint, firstBuy: list[0]!.t, firstSig: list[0]!.sig, peak, exit, trades: list });
  }
  return eps.sort((a, b) => a.firstBuy - b.firstBuy);
}

/** Time our safety net fires: his position <= 10% of his peak since `after` (with a positive peak). `exitAt` > 0 = fixed-exit rule. */
export function dumpTime(ep: Episode, after: number, exitAt = 0): number | null {
  let pos = 0, peakSince = 0;
  for (const t of ep.trades) {
    const prev = pos;
    pos += t.v;
    if (t.t < after) continue;
    peakSince = Math.max(peakSince, prev, pos);
    // Fixed-exit rule: any real sell (>=10% of what he held) means "he sold" -> we leave.
    if (exitAt > 0 && t.v < 0 && prev > 0 && -t.v >= prev * 0.1) return t.t;
    if (t.v < 0 && peakSince > 0 && pos <= peakSince * 0.1) return t.t;
  }
  return null;
}

export function positionAt(ep: Episode, t: number) {
  let pos = 0, peak = 0;
  for (const tr of ep.trades) { if (tr.t > t) break; pos += tr.v; peak = Math.max(peak, pos); }
  return { pos, peak };
}

export interface CostModel { fee: number; slip: number; txCost: number }

export function pnl(solIn: number, buyPx: number, sellPx: number, c: CostModel) {
  const tokens = (solIn * (1 - c.fee - c.slip)) / buyPx;
  const solOut = tokens * sellPx * (1 - c.fee - c.slip);
  return { tokens, solOut, net: solOut - solIn - 2 * c.txCost, gross: solIn * (sellPx / buyPx) - solIn };
}

export interface PlanRules { exitAt: number; minHistory: number; lead: number }

/** Aturan jual: kapan (detik setelah beli pertama target) kita keluar. */
export function plan(history: number[], delay: number, r: PlanRules) {
  if (r.exitAt > 0) {
    // Fixed-exit rule: sell exitAt s after his first buy (or as soon as he sells).
    return r.exitAt <= delay + 5 ? { status: "skip" as const, predicted: NaN, sellOffset: r.exitAt } : { status: "trade" as const, predicted: NaN, sellOffset: r.exitAt };
  }
  const recent = history.slice(-20);
  if (recent.length < r.minHistory) return { status: "belajar" as const, predicted: NaN, sellOffset: NaN };
  const predicted = median(recent);
  const sellOffset = predicted - r.lead;
  if (sellOffset <= delay + 5) return { status: "skip" as const, predicted, sellOffset };
  return { status: "trade" as const, predicted, sellOffset };
}
