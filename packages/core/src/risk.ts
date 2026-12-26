/**
 * RISIKO: pagar mode (simulasi vs uang asli) dan jatah kuota Helius untuk menjual. Murni, tanpa jaringan.
 *
 * 1. Mode: default SIMULASI. Uang asli hanya bisa menyala kalau TRADING_MODE=live diisi dengan sengaja di .env.
 *    atau LIVE_PASSWORD diisi dan password itu dikirim di Telegram. Tanpa keduanya dompet bot tidak dibuka sama sekali.
 * 2. Jatah jual: sisa kuota Helius terakhir (default 5%) dicadangkan untuk menjual. Dari titik itu bot tidak membeli
 *    posisi baru, tapi posisi yang sudah terbuka tetap bisa dijual sampai kosong.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export type TradingMode = "paper" | "live";

export interface ModeDecision { mode: TradingMode; why: string }

export function tradingMode(env: Record<string, string | undefined> = process.env): ModeDecision {
  const v = (env.TRADING_MODE ?? "").trim().toLowerCase();
  if (v === "live") return { mode: "live", why: "TRADING_MODE=live (sengaja dinyalakan)" };
  if (v === "" || v === "paper") return { mode: "paper", why: v === "" ? "TRADING_MODE kosong: simulasi (default)" : "TRADING_MODE=paper" };
  // Nilai aneh = jangan menebak. Selalu jatuh ke simulasi.
  return { mode: "paper", why: `TRADING_MODE="${v}" tidak dikenal: dianggap simulasi` };
}

/** Persen kuota yang dicadangkan untuk menjual (0-50). Default 5. */
export function sellReservePct(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.HELIUS_SELL_RESERVE_PCT ?? 5);
  return Number.isFinite(n) ? Math.min(50, Math.max(0, n)) : 5;
}

/** Persen kuota terpakai saat bot berhenti membeli: yang lebih kecil antara HELIUS_WARN_PCT dan (100 - jatah jual). */
export function quotaWarnPct(env: Record<string, string | undefined> = process.env): number {
  const warn = Number(env.HELIUS_WARN_PCT ?? 98);
  const w = Number.isFinite(warn) ? warn : 98;
  return Math.min(w, 100 - sellReservePct(env));
}

export const LIVE_PASSWORD_MIN = 12;

/**
 * Kunci uang asli di Telegram. Kalau LIVE_PASSWORD diisi, setiap kali uang asli dinyalakan password itu diminta.
 * Salah beberapa kali = terkunci sementara, supaya tidak bisa ditebak.
 */
export class LiveLock {
  /** Kenapa LIVE_PASSWORD tidak bisa dipakai, atau null. */
  readonly problem: string | null;
  private readonly hash: Buffer | null;
  private wrong = 0;
  private lockedUntil = 0;
  constructor(password: string | undefined, private readonly o: { maxWrong?: number; lockMs?: number; now?: () => number } = {}) {
    const p = (password ?? "").trim();
    this.problem = !p ? null : p.length < LIVE_PASSWORD_MIN ? `LIVE_PASSWORD kurang dari ${LIVE_PASSWORD_MIN} karakter` : p.startsWith("/") ? "LIVE_PASSWORD tidak boleh diawali /" : null;
    this.hash = p && !this.problem ? LiveLock.digest(p) : null;
  }
  private static digest(s: string) { return createHash("sha256").update(s, "utf8").digest(); }
  private now() { return (this.o.now ?? Date.now)(); }
  /** Password sudah diisi dengan benar di .env. */
  get ready(): boolean { return this.hash !== null; }
  /** Sisa waktu terkunci (ms), 0 kalau tidak terkunci. */
  get lockedMs(): number { return Math.max(0, this.lockedUntil - this.now()); }
  try(password: string): "ok" | "wrong" | "locked" {
    if (!this.hash || this.lockedMs > 0) return "locked";
    if (timingSafeEqual(LiveLock.digest(password), this.hash)) { this.wrong = 0; return "ok"; }
    if (++this.wrong < (this.o.maxWrong ?? 3)) return "wrong";
    this.wrong = 0; this.lockedUntil = this.now() + (this.o.lockMs ?? 3_600_000);
    return "locked";
  }
}
