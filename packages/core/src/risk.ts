/**
 * RISIKO: pagar mode (simulasi vs uang asli) dan jatah kuota Helius untuk menjual. Murni, tanpa jaringan.
 *
 * 1. Mode: default SIMULASI. Uang asli hanya bisa menyala kalau TRADING_MODE=live diisi dengan sengaja di .env.
 *    Tanpa itu dompet bot tidak dibuka sama sekali, jadi salah setting tidak bisa memakai uang.
 * 2. Jatah jual: sisa kuota Helius terakhir (default 5%) dicadangkan untuk menjual. Dari titik itu bot tidak membeli
 *    posisi baru, tapi posisi yang sudah terbuka tetap bisa dijual sampai kosong.
 */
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
