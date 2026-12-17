import { WSOL_MINT } from "./dex-programs.ts";
import type { RpcTransaction } from "./types.ts";

/**
 * Prices read from raw on-chain data. Not every token is paired with SOL: Pump.fun curves and pools can be quoted in
 * USDC, a tokenized stock or another token. Both readers therefore say WHICH token the price is in.
 */
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 for 32-byte public keys. */
export function base58(buf: Uint8Array): string {
  let n = BigInt("0x" + (Buffer.from(buf).toString("hex") || "0")), out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const x of buf) { if (x !== 0) break; out = "1" + out; }
  return out;
}

export interface Curve { tokenRaw: number; quoteRaw: number; complete: boolean; /** mint the curve is quoted in */ quote: string }
/**
 * Pump.fun bonding-curve account. Layout: 8-byte discriminator, virtual token reserves u64, virtual quote reserves u64,
 * real token u64, real quote u64, supply u64, complete bool (48), creator (49), two flags (81-82), quote mint (83).
 * An all-zero quote mint, or an older and shorter account without the field, means SOL.
 */
export function decodeCurve(buf: Buffer): Curve | null {
  if (buf.length < 49) return null;
  const q = buf.length >= 115 ? buf.subarray(83, 115) : null;
  return {
    tokenRaw: Number(buf.readBigUInt64LE(8)), quoteRaw: Number(buf.readBigUInt64LE(16)), complete: buf[48] === 1,
    quote: q && q.some((x) => x !== 0) ? base58(q) : WSOL_MINT,
  };
}

/** Execution price of a swap from the pool's side, |quote change| / |token change|, in UI units of `quote`. */
export function swapPrice(tx: RpcTransaction, mint: string): { price: number; quote: string } | null {
  if (!tx.meta || tx.meta.err) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const signers = new Set(tx.transaction.message.accountKeys.flatMap((k) => (typeof k !== "string" && k.signer ? [k.pubkey] : [])));
  const delta = new Map<string, Map<string, number>>(); // owner -> mint -> change
  for (const [list, sign] of [[tx.meta.preTokenBalances, -1], [tx.meta.postTokenBalances, 1]] as const) for (const b of list ?? []) {
    if (!b.owner) continue;
    const m = delta.get(b.owner) ?? new Map<string, number>();
    m.set(b.mint, (m.get(b.mint) ?? 0) + (sign * Number(b.uiTokenAmount.amount)) / 10 ** b.uiTokenAmount.decimals);
    delta.set(b.owner, m);
  }
  let pool: string | null = null, tok = 0;
  for (const [owner, m] of delta) {
    const v = m.get(mint) ?? 0;
    if (!signers.has(owner) && Math.abs(v) > Math.abs(tok)) { pool = owner; tok = v; }
  }
  if (!pool) return null;
  const opposite = (v: number) => Math.abs(v) > 1e-9 && // below that: float noise of an unchanged balance
    Math.sign(v) !== Math.sign(tok); // the pool gives one side and takes the other
  const own = delta.get(pool)!, wsol = own.get(WSOL_MINT) ?? 0, i = keys.indexOf(pool);
  const native = i >= 0 ? (tx.meta.postBalances[i]! - tx.meta.preBalances[i]!) / 1e9 : 0;
  if (wsol === 0) { // no SOL in the pool itself: a small native change can be account rent, so another token goes first
    const other = [...own].filter(([m, v]) => m !== mint && m !== WSOL_MINT && opposite(v));
    if (other.length === 1) return { price: Math.abs(other[0]![1] / tok), quote: other[0]![0] };
    if (other.length) return null;
  }
  return opposite(native + wsol) ? { price: Math.abs((native + wsol) / tok), quote: WSOL_MINT } : null;
}
