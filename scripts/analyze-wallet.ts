/**
 * Read-only deep look at one wallet. No keys, no signing, writes nothing to the database.
 * Usage: npm run analyze -- <wallet> [maxTx=300]
 * Writes a Markdown report to targets/analisis-<wallet>.md
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { Metrics, SolanaRpcProvider, parseTransaction, short, type RpcTransaction, type SignatureInfo } from "@swi/core";

const wallet = process.argv[2];
const maxTx = Number(process.argv[3] ?? 300);
if (!wallet) {
  console.error("Usage: npm run analyze -- <wallet> [maxTx]");
  process.exit(1);
}
const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const wsUrl = process.env.SOLANA_WS_URL || "wss://api.mainnet-beta.solana.com";
const quiet = { info: () => {}, warn: () => {}, error: (o: object, m?: string) => console.error("  error:", m, JSON.stringify(o)) };
const provider = new SolanaRpcProvider({ name: "rpc", rpcUrl, wsUrl, maxRps: Number(process.env.RPC_MAX_RPS ?? 5), metrics: new Metrics(), log: quiet });

const PUMP_FUN = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const LAMPORTS = 1e9;
const fmtTime = (s: number) => new Date(s * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
const dur = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${(s / 60).toFixed(1)}m` : s < 86400 ? `${(s / 3600).toFixed(1)}j` : `${(s / 86400).toFixed(1)}h`);
const median = (a: number[]) => {
  if (!a.length) return NaN;
  const b = [...a].sort((x, y) => x - y);
  return b[Math.floor(b.length / 2)]!;
};

// 1) Signature history (paged) for activity rate and how far back we can see
console.log(`Wallet ${wallet}\n1) Riwayat signature…`);
const sigs: SignatureInfo[] = [];
let before: string | undefined;
let exhausted = false;
for (let page = 0; page < 10; page++) {
  const batch = await provider.getSignatures(wallet, { limit: 1000, ...(before ? { before } : {}) });
  sigs.push(...batch);
  if (batch.length < 1000) { exhausted = true; break; }
  before = batch[batch.length - 1]!.signature;
}
const newest = sigs[0]?.blockTime ?? 0;
const oldest = sigs[sigs.length - 1]?.blockTime ?? 0;
const failed = sigs.filter((s) => s.err).length;
console.log(`   ${sigs.length} signature (${exhausted ? "seluruh riwayat" : "batas 10.000, riwayat lebih lama tidak diambil"}), gagal ${failed}`);

// 2) Hydrate the newest successful transactions + the oldest few (funding source)
const ok = sigs.filter((s) => !s.err);
const recent = ok.slice(0, maxTx);
const earliest = exhausted ? ok.slice(-15) : [];
console.log(`2) Mengambil ${recent.length + earliest.length} transaksi (≈${Math.ceil((recent.length + earliest.length) / Number(process.env.RPC_MAX_RPS ?? 5))} dtk)…`);
const txs = new Map<string, RpcTransaction>();
let done = 0;
for (const s of [...recent, ...earliest]) {
  if (txs.has(s.signature)) continue;
  const tx = await provider.getTransaction(s.signature).catch(() => null);
  if (tx) txs.set(s.signature, tx);
  if (++done % 50 === 0) console.log(`   ${done}…`);
}

// 3) Per-token aggregation
type Pos = {
  mint: string; created: boolean; buys: number; sells: number; bought: bigint; sold: bigint;
  solIn: number; solOut: number; firstBuy?: number; firstSell?: number; lastSell?: number; buySizes: number[]; venues: Set<string>;
};
const pos = new Map<string, Pos>();
const kinds: Record<string, number> = {};
const inflows = new Map<string, number>();
const outflows = new Map<string, number>();
const createdMints = new Set<string>();
let createTxs = 0;
const recentSet = new Set(recent.map((s) => s.signature));
for (const [sig, tx] of txs) {
  const t = tx.blockTime ?? 0;
  const logs = tx.meta?.logMessages ?? [];
  const isCreate = logs.some((l) => /Program log: Instruction: Create(V2)?$/.test(l)) && logs.some((l) => l.startsWith(`Program ${PUMP_FUN}`));
  const evs = parseTransaction(tx, wallet, { provider: "rpc" });
  if (isCreate && recentSet.has(sig)) createTxs++;
  for (const e of evs) {
    const d = e.details!;
    if (recentSet.has(sig)) kinds[e.kind!] = (kinds[e.kind!] ?? 0) + 1;
    if (e.kind === "transfer" && d.quote === "SOL" && d.counterparty && d.quoteDelta) {
      const v = Number(d.quoteDelta) / LAMPORTS;
      const m = v > 0 ? inflows : outflows;
      m.set(d.counterparty, (m.get(d.counterparty) ?? 0) + Math.abs(v));
    }
    if (!recentSet.has(sig) || (e.kind !== "buy" && e.kind !== "sell") || !d.mint) continue;
    const p = pos.get(d.mint) ?? { mint: d.mint, created: false, buys: 0, sells: 0, bought: 0n, sold: 0n, solIn: 0, solOut: 0, buySizes: [], venues: new Set<string>() };
    const q = d.quote === "SOL" && d.quoteDelta ? Number(d.quoteDelta) / LAMPORTS : 0;
    d.venues?.forEach((v) => p.venues.add(v));
    if (e.kind === "buy") {
      if (isCreate) { p.created = true; createdMints.add(d.mint); }
      p.buys++; p.bought += BigInt(d.tokenDelta ?? "0"); p.solOut += Math.abs(q); p.buySizes.push(Math.abs(q));
      p.firstBuy = Math.min(p.firstBuy ?? t, t);
    } else {
      p.sells++; p.sold += -BigInt(d.tokenDelta ?? "0"); p.solIn += Math.abs(q);
      p.firstSell = Math.min(p.firstSell ?? t, t); p.lastSell = Math.max(p.lastSell ?? t, t);
    }
    pos.set(d.mint, p);
  }
}

// 4) Metrics
const all = [...pos.values()];
const opened = all.filter((p) => p.buys > 0); // bought inside the window
const closed = opened.filter((p) => p.sells > 0 && p.sold * 100n >= p.bought * 99n);
const holdFirst = opened.filter((p) => p.firstSell !== undefined && p.firstSell >= p.firstBuy!).map((p) => p.firstSell! - p.firstBuy!);
const holdLast = closed.filter((p) => p.lastSell! >= p.firstBuy!).map((p) => p.lastSell! - p.firstBuy!);
const pnl = closed.map((p) => p.solIn - p.solOut);
const wins = pnl.filter((x) => x > 0).length;
const buySizes = opened.flatMap((p) => p.buySizes).filter((x) => x > 0);
const sizeCounts = new Map<string, number>();
buySizes.forEach((x) => sizeCounts.set(x.toFixed(3), (sizeCounts.get(x.toFixed(3)) ?? 0) + 1));
const topSize = [...sizeCounts].sort((a, b) => b[1] - a[1])[0];
const spanSec = recent.length > 1 ? (recent[0]!.blockTime ?? 0) - (recent[recent.length - 1]!.blockTime ?? 0) : 0;
const txPerMin = spanSec > 0 ? (recent.length / (spanSec / 60)) : 0;
const createdClosed = closed.filter((p) => p.created);
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-");

const flags: string[] = [];
if (createdMints.size && createdMints.size >= opened.length * 0.3) flags.push(`Membuat sendiri ${createdMints.size} dari ${opened.length} token yang dibeli (pola dev / launcher)`);
if (median(holdFirst) < 60) flags.push(`Median jeda beli → jual pertama hanya ${dur(median(holdFirst))} (otomatis / bot)`);
if (txPerMin > 5) flags.push(`Sangat aktif: ±${txPerMin.toFixed(1)} tx/menit`);
if (topSize && topSize[1] >= buySizes.length * 0.4 && buySizes.length >= 5) flags.push(`${pct(topSize[1], buySizes.length)} pembelian berukuran persis ${topSize[0]} SOL (skrip)`);
if (closed.length >= 5 && closed.length >= opened.length * 0.8) flags.push(`${pct(closed.length, opened.length)} posisi dijual habis`);

const lines: string[] = [];
const L = (s = "") => lines.push(s);
L(`# Analisis wallet \`${wallet}\``);
L();
L(`Dibuat ${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC · read-only · [Solscan](https://solscan.io/account/${wallet})`);
L();
L(`## Ringkasan`);
L(`| | |`);
L(`|---|---|`);
L(`| Signature terlihat | ${sigs.length}${exhausted ? " (seluruh riwayat)" : " (dibatasi 10.000)"} · gagal ${failed} (${pct(failed, sigs.length)}) |`);
L(`| Rentang terlihat | ${oldest ? fmtTime(oldest) : "?"} → ${newest ? fmtTime(newest) : "?"}${exhausted && oldest ? ` (umur wallet ±${dur(newest - oldest)})` : ""} |`);
L(`| Dianalisis detail | ${recent.length} tx terbaru, rentang ${dur(spanSec)}, ±${txPerMin.toFixed(2)} tx/menit |`);
L(`| Jenis event | ${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(" · ")} |`);
L(`| Token dibeli | ${opened.length} · dibuat sendiri: ${createdMints.size} (tx create: ${createTxs}) |`);
L(`| Posisi ditutup (jual ≥99%) | ${closed.length} (${pct(closed.length, opened.length)}) · dari token buatan sendiri: ${createdClosed.length} |`);
L(`| Jeda beli → jual pertama | median ${dur(median(holdFirst) || 0)} · min ${holdFirst.length ? dur(Math.min(...holdFirst)) : "-"} · max ${holdFirst.length ? dur(Math.max(...holdFirst)) : "-"} |`);
L(`| Jeda beli → jual habis | median ${holdLast.length ? dur(median(holdLast)) : "-"} |`);
L(`| Ukuran beli (SOL) | median ${buySizes.length ? median(buySizes).toFixed(3) : "-"} · terbanyak ${topSize ? `${topSize[0]} ×${topSize[1]}` : "-"} |`);
L(`| PnL posisi ditutup (SOL, kotor) | ${pnl.reduce((a, b) => a + b, 0).toFixed(3)} · menang ${wins}/${closed.length} (${pct(wins, closed.length)}) |`);
L();
L(`## Tanda-tanda`);
flags.length ? flags.forEach((f) => L(`- ${f}`)) : L(`- Tidak ada tanda bot/dev yang jelas di sampel ini.`);
L();
L(`## Token (diurutkan menurut PnL, maks 25)`);
L(`| Token | Buat? | Buy | Sell | SOL keluar | SOL masuk | PnL | Beli → jual pertama | Venue |`);
L(`|---|---|---|---|---|---|---|---|---|`);
for (const p of [...opened].sort((a, b) => (b.solIn - b.solOut) - (a.solIn - a.solOut)).slice(0, 25)) {
  const h = p.firstSell !== undefined && p.firstBuy !== undefined && p.firstSell >= p.firstBuy ? dur(p.firstSell - p.firstBuy) : "-";
  L(`| [${short(p.mint)}](https://solscan.io/token/${p.mint}) | ${p.created ? "ya" : ""} | ${p.buys} | ${p.sells} | ${p.solOut.toFixed(3)} | ${p.solIn.toFixed(3)} | ${(p.solIn - p.solOut).toFixed(3)} | ${h} | ${[...p.venues].join(", ")} |`);
}
L();
L(`## Aliran SOL (transfer, dari sampel)`);
const topIn = [...inflows].sort((a, b) => b[1] - a[1]).slice(0, 5);
const topOut = [...outflows].sort((a, b) => b[1] - a[1]).slice(0, 5);
L(`Masuk dari: ${topIn.length ? topIn.map(([a, v]) => `[${short(a)}](https://solscan.io/account/${a}) ${v.toFixed(3)}`).join(" · ") : "-"}`);
L();
L(`Keluar ke: ${topOut.length ? topOut.map(([a, v]) => `[${short(a)}](https://solscan.io/account/${a}) ${v.toFixed(3)}`).join(" · ") : "-"}`);
L();
L(`> Catatan: PnL dihitung dari perubahan SOL pada posisi yang dibuka DAN ditutup di dalam sampel; fee jaringan & tip tidak dipisah; token yang dibayar dengan USDC/token lain tidak dihitung. Ini perkiraan, bukan laporan akurat.`);

if (!existsSync("targets")) mkdirSync("targets");
const file = `targets/analisis-${wallet.slice(0, 4)}-${wallet.slice(-4)}.md`;
writeFileSync(file, lines.join("\n") + "\n");
console.log("\n" + lines.join("\n"));
console.log(`\nLaporan disimpan: ${file}`);
process.exit(0);
