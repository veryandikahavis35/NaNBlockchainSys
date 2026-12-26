/**
 * HASIL PER WALLET DAN PER ATURAN, dibaca dari file yang SUDAH ditulis trader di folder targets/ (tidak mengubah apa pun,
 * tidak menulis apa pun). Dipakai dashboard dan perintah laporan, supaya keputusan "wallet/aturan mana yang dibuang"
 * berdasarkan angka, bukan perasaan.
 *
 * Penilaian (dipakai untuk saran, bukan untuk mematikan sendiri):
 *  - "belum cukup data": kurang dari `minTrades` trade tertutup.
 *  - "buang": total untung-rugi negatif.
 *  - "pantau": total positif, tapi negatif kalau 3 trade terbaik dibuang (untung bertumpu pada beberapa trade beruntung).
 *  - "pertahankan": positif, dan tetap positif tanpa 3 trade terbaik.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { summarize, type FilterRow, type FilterSummary } from "./paper-filter.ts";

export type Variant = "ideal" | "real" | "cicil";
export type Judgement = "belum cukup data" | "buang" | "pantau" | "pertahankan";

export interface ResultTally { n: number; wins: number; pnl: number; avg: number; worst: number; noTop3: number }
export interface VariantResult extends ResultTally { judgement: Judgement }
export interface WalletReport { tag: string; label: string; ideal: VariantResult; real: VariantResult; cicil: VariantResult; recent: ClosedTrade[] }
export interface ClosedTrade { time: string; token: string; name: string; variant: Variant; pnl: number }

const LIVE_RE = /^paper-([1-9A-HJ-NP-Za-km-z]{4})-([1-9A-HJ-NP-Za-km-z]{4})-live(?:-exit\d+)?(?:-(real|cicil))?\.csv$/;

export function tally(pnls: number[]): ResultTally {
  const l = [...pnls].sort((a, b) => b - a), sum = (a: number[]) => a.reduce((x, y) => x + y, 0), n = l.length, pnl = sum(l);
  return { n, wins: l.filter((x) => x > 0).length, pnl, avg: n ? pnl / n : 0, worst: n ? l[n - 1]! : 0, noTop3: sum(l.slice(3)) };
}

export function judgeResult(t: ResultTally, minTrades = 15): Judgement {
  if (t.n < minTrades) return "belum cukup data";
  if (t.pnl < 0) return "buang";
  return t.noTop3 < 0 ? "pantau" : "pertahankan";
}

const safeRead = (f: string): string => { try { return readFileSync(f, "utf8"); } catch { return ""; } };

/** Closed (SELL) trades of one live CSV. Names may contain commas, so the action column is found like the trader does. */
export function readClosed(file: string, variant: Variant): ClosedTrade[] {
  const out: ClosedTrade[] = [];
  for (const line of safeRead(file).split("\n").slice(1)) {
    const c = line.split(",");
    const ai = c.findIndex((x, i) => i >= 2 && (x === "BUY" || x === "SELL"));
    if (ai < 0 || c[ai] !== "SELL" || c.length < ai + 5) continue;
    const pnl = Number(c[c.length - 1]);
    if (!Number.isFinite(pnl)) continue;
    out.push({ time: c[0] ?? "", token: c[1] ?? "", name: c.slice(2, ai).join(",") , variant, pnl });
  }
  return out;
}

/** "address label" per line, # = comment (same file the trader reads). */
export function readTargetLabels(dir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of safeRead(join(dir, "paper-targets.txt")).split(/\r?\n/)) {
    const t = line.replace(/#.*/, "").trim();
    if (!t) continue;
    const [w, ...rest] = t.split(/\s+/);
    if (w && w.length >= 32) m.set(`${w.slice(0, 4)}-${w.slice(-4)}`, rest.join(" ") || w.slice(0, 4));
  }
  return m;
}

export function walletReports(dir: string, minTrades = 15): WalletReport[] {
  if (!existsSync(dir)) return [];
  const labels = readTargetLabels(dir), by = new Map<string, Record<Variant, ClosedTrade[]>>();
  for (const f of readdirSync(dir)) {
    const m = LIVE_RE.exec(f);
    if (!m) continue;
    const tag = `${m[1]}-${m[2]}`, v = (m[3] ?? "ideal") as Variant;
    const rec = by.get(tag) ?? { ideal: [], real: [], cicil: [] };
    rec[v].push(...readClosed(join(dir, f), v));
    by.set(tag, rec);
  }
  const res = (l: ClosedTrade[]): VariantResult => { const t = tally(l.map((x) => x.pnl)); return { ...t, judgement: judgeResult(t, minTrades) }; };
  return [...by].map(([tag, r]) => ({
    tag, label: labels.get(tag) ?? tag, ideal: res(r.ideal), real: res(r.real), cicil: res(r.cicil),
    recent: [...r.real, ...r.cicil, ...r.ideal].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 10),
  })).sort((a, b) => b.real.pnl - a.real.pnl);
}

export interface LabeledTrade extends ClosedTrade { label: string }

/** Semua trade tertutup, urut waktu, untuk grafik. Lebih dari `max` per aturan: yang lama dijumlahkan ke `before`. */
export function tradeHistory(dir: string, max = 5000): { trades: LabeledTrade[]; before: Record<Variant, number> } {
  const before: Record<Variant, number> = { ideal: 0, real: 0, cicil: 0 }, by: Record<Variant, LabeledTrade[]> = { ideal: [], real: [], cicil: [] };
  if (!existsSync(dir)) return { trades: [], before };
  const labels = readTargetLabels(dir);
  for (const f of readdirSync(dir)) {
    const m = LIVE_RE.exec(f);
    if (!m) continue;
    const tag = `${m[1]}-${m[2]}`, v = (m[3] ?? "ideal") as Variant, label = labels.get(tag) ?? tag;
    for (const t of readClosed(join(dir, f), v)) if (Number.isFinite(Date.parse(t.time))) by[v].push({ ...t, label });
  }
  const trades = (Object.keys(by) as Variant[]).flatMap((v) => {
    const l = by[v].sort((a, b) => a.time.localeCompare(b.time));
    before[v] = l.slice(0, Math.max(0, l.length - max)).reduce((a, t) => a + t.pnl, 0);
    return l.slice(-max);
  });
  return { trades: trades.sort((a, b) => a.time.localeCompare(b.time)), before };
}

/** Trade UANG ASLI yang sudah selesai (targets/mainnet.csv): setiap baris yang punya hasil akhir, termasuk beli gagal yang tetap kena biaya. */
export function mainnetTrades(dir: string): { time: string; label: string; name: string; token: string; pnl: number }[] {
  const [h, ...lines] = safeRead(join(dir, "mainnet.csv")).split("\n"), cols = (h ?? "").trim().split(",");
  const at = (c: string[], k: string) => c[cols.indexOf(k)]?.trim() ?? "";
  return lines.map((l) => l.split(",")).filter((c) => at(c, "pnlUsd") !== "" && Number.isFinite(Number(at(c, "pnlUsd"))) && Number.isFinite(Date.parse(at(c, "time"))))
    .map((c) => ({ time: at(c, "time"), label: at(c, "label"), name: at(c, "name"), token: at(c, "mint"), pnl: Number(at(c, "pnlUsd")) }));
}

export interface RuleReport { rule: string; description: string; result: VariantResult }

/** Aturan jual (ideal / realistis / cicil) dijumlahkan dari semua wallet, dan aturan saringan (lolos vs ditolak). */
export function ruleReports(dir: string, wallets: WalletReport[], minTrades = 15): { sell: RuleReport[]; filter: FilterSummary | null } {
  const desc: Record<Variant, string> = { ideal: "Ideal: tanpa delay dan biaya jaringan (terlalu optimis)", real: "Realistis: delay, tx gagal, slippage, fee, MEV", cicil: "Cicil: ikut menjual sebagian saat target menjual sebagian" };
  // jumlah per aturan memakai tally gabungan dari ringkasan per wallet (n, pnl, wins dijumlahkan; noTop3 per wallet dijumlahkan)
  const rules: RuleReport[] = ((["ideal", "real", "cicil"] as Variant[])).map((v) => {
    const parts = wallets.map((w) => w[v]);
    const n = parts.reduce((a, p) => a + p.n, 0), pnl = parts.reduce((a, p) => a + p.pnl, 0);
    const t: ResultTally = { n, wins: parts.reduce((a, p) => a + p.wins, 0), pnl, avg: n ? pnl / n : 0, worst: Math.min(0, ...parts.filter((p) => p.n).map((p) => p.worst)), noTop3: parts.reduce((a, p) => a + p.noTop3, 0) };
    return { rule: v, description: desc[v], result: { ...t, judgement: judgeResult(t, minTrades) } };
  });
  return { sell: rules, filter: filterSummary(dir) };
}

function filterSummary(dir: string): FilterSummary | null {
  const f = join(dir, "paper-saringan.csv");
  if (!existsSync(f)) return null;
  const rows: FilterRow[] = safeRead(f).split("\n").slice(1).filter(Boolean).map((l) => { const c = l.split(","); return { key: c[5] ?? "", kind: c[6] ?? "", value: c[7] ?? "" }; });
  const dry = new Map<string, number>();
  const df = join(dir, "paper-dryrun.csv");
  if (existsSync(df)) {
    const [h, ...ls] = safeRead(df).split("\n"), cols = (h ?? "").split(","), ki = cols.indexOf("key"), ai = cols.indexOf("action"), pi = cols.indexOf("pnlUsd");
    for (const l of ls) { const c = l.split(","); if (c[ai] === "SELL" && c[pi] && Number.isFinite(Number(c[pi]))) dry.set(c[ki] ?? "", Number(c[pi])); }
  }
  return summarize(rows, dry);
}

export interface StatusSnapshot { at: string; mode: "paper" | "live"; stopped: boolean; mainnetEnabled: boolean; mainnetOpen: number; quotaPct: number | null; quotaExhausted: boolean; targets: string[] }

/** The trader's heartbeat file; null if missing or older than `maxAgeMs` (then the trader is probably down). */
export function readStatus(dir: string, maxAgeMs = 90_000, now = Date.now()): { status: StatusSnapshot | null; ageMs: number | null; alive: boolean } {
  try {
    const s = JSON.parse(safeRead(join(dir, "paper-status.json"))) as StatusSnapshot;
    const age = now - Date.parse(s.at);
    return { status: s, ageMs: Number.isFinite(age) ? age : null, alive: Number.isFinite(age) && age <= maxAgeMs };
  } catch { return { status: null, ageMs: null, alive: false }; }
}

export function readJson<T>(file: string): T | null { try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; } }
