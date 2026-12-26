/**
 * JSON-RPC dengan RPC cadangan, khusus jalur yang tidak boleh gagal (jual uang asli, uji kering).
 *
 * Urutan: RPC utama dulu. Kalau kuota utama habis (HTTP 429 "max usage"), server error (5xx), atau jaringan putus,
 * panggilan yang sama langsung dicoba di RPC berikutnya, dan RPC yang bermasalah dilewati sementara. Jadi posisi tidak
 * nyangkut hanya karena satu penyedia mati atau kreditnya habis.
 * Jawaban error dari RPC sendiri (mis. transaksi ditolak) TIDAK dicoba di tempat lain: itu bukan masalah penyedia.
 */
import { isQuotaError } from "./helius-usage.ts";

export interface FailoverOptions {
  /** Urutan prioritas: utama dulu, lalu cadangan. */
  urls: string[];
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** Dipanggil saat sebuah RPC menolak karena kuota habis. */
  onQuotaHit?: (url: string) => void;
  /** Dipanggil saat pindah ke RPC lain (untuk log). */
  onSwitch?: (from: string, to: string, why: string) => void;
  now?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

/** Alamat tanpa api-key, aman untuk log. */
export const hostOf = (u: string) => { try { return new URL(u).host; } catch { return "rpc"; } };

export function makeFailoverRpc(o: FailoverOptions) {
  const urls = o.urls.filter(Boolean);
  if (!urls.length) throw new Error("tidak ada alamat RPC");
  const f = o.fetchFn ?? fetch, now = o.now ?? Date.now;
  const sleep = o.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const downUntil = new Map<string, number>();
  const down = (u: string, ms: number) => downUntil.set(u, now() + ms);

  return async function rpc<R>(method: string, params: unknown[]): Promise<R> {
    // yang sedang "istirahat" dicoba paling akhir, bukan dilewati total: lebih baik mencoba daripada menyerah.
    const order = [...urls.filter((u) => (downUntil.get(u) ?? 0) <= now()), ...urls.filter((u) => (downUntil.get(u) ?? 0) > now())];
    let lastErr = new Error(`RPC ${method}: semua RPC gagal`);
    for (let k = 0; k < order.length; k++) {
      const url = order[k]!;
      const next = order[k + 1];
      const give = (why: string) => { lastErr = new Error(`RPC ${method} (${hostOf(url)}): ${why}`); if (next) o.onSwitch?.(hostOf(url), hostOf(next), why); };
      let r: Response | null = null;
      for (let i = 0; i <= 2; i++) {
        try {
          r = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(o.timeoutMs ?? 6000) });
        } catch (e) { r = null; give(`tidak terhubung (${(e as Error).message})`); down(url, 30_000); break; }
        if (r.status !== 429) break;
        const text = await r.text().catch(() => "");
        if (isQuotaError(429, text)) { o.onQuotaHit?.(url); down(url, 600_000); give("kuota habis"); r = null; break; }
        await sleep(400 * (i + 1)); // 429 biasa: tunggu sebentar, coba lagi di RPC yang sama
        if (i === 2) { give("kena batas kecepatan"); down(url, 10_000); r = null; }
      }
      if (!r) continue;
      if (r.status >= 500) { give(`HTTP ${r.status}`); down(url, 30_000); continue; }
      const j = (await r.json().catch(() => ({}))) as { result?: R; error?: { code?: number; message: string } };
      if (j.error?.code === -32005) { give("node tertinggal"); down(url, 15_000); continue; }
      if (j.error || j.result === undefined) throw new Error(`RPC ${method}: ${j.error?.message ?? r.status}`);
      return j.result;
    }
    throw lastErr;
  };
}
