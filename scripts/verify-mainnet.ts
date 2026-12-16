/**
 * Read-only mainnet smoke test. No keys, no signing.
 * 1) Confirms every DEX program ID in dex-programs.ts is an executable account on mainnet.
 * 2) Parses recent real transactions of active traders and prints classifications.
 * 3) Streams live notifications for those traders for N seconds through the real Ingestor.
 * Usage: npm run demo:random -- [seconds]   (uses SOLANA_RPC_URL / SOLANA_WS_URL from .env, else public RPC)
 * Picks random recent traders (fee payers of real BUY/SELL txs). Writes nothing to the database;
 * appends one summary row per watched wallet to targets/demo-log.csv (also on Ctrl+C).
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import {
  DEX_PROGRAMS, EventProcessor, InMemoryCheckpointStore, InMemoryDedupStore, InMemoryEventStore, Ingestor, Metrics,
  SolanaRpcProvider, formatUnits, parseTransaction, redactUrl, short, walletStream,
} from "@swi/core";

const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const wsUrl = process.env.SOLANA_WS_URL || "wss://api.mainnet-beta.solana.com";
const seconds = Number(process.argv[2] ?? 40);
const metrics = new Metrics();
const quiet = { info: () => {}, warn: (o: object, m?: string) => console.warn("  warn:", m, JSON.stringify(o)), error: (o: object, m?: string) => console.error("  error:", m, JSON.stringify(o)) };
const provider = new SolanaRpcProvider({ name: "rpc", rpcUrl, wsUrl, maxRps: Number(process.env.VERIFY_RPS ?? 1), metrics, log: quiet });
console.log(`RPC ${redactUrl(rpcUrl)} | WS ${redactUrl(wsUrl)}\n`);

// 1) program IDs
console.log("1) DEX program IDs on mainnet");
const infos = await provider.rpc<{ value: ({ executable: boolean; owner: string } | null)[] }>("getMultipleAccounts", [Object.keys(DEX_PROGRAMS), { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
let allOk = true;
Object.entries(DEX_PROGRAMS).forEach(([id, name], i) => {
  const v = infos.value[i];
  const ok = !!v?.executable;
  allOk &&= ok;
  console.log(`   ${ok ? "OK  " : "FAIL"} ${name.padEnd(18)} ${id} ${v ? `executable=${v.executable} owner=${short(v.owner, 6)}` : "account not found"}`);
});

// 2) real transactions
console.log("\n2) Recent real transactions via PumpSwap + Jupiter (classified for the fee payer)");
const traders = new Set<string>();
const realTraders = new Set<string>();
const counts: Record<string, number> = {};
for (const program of ["pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"]) {
  const sigs = (await provider.getSignatures(program, { limit: 12 })).filter((s) => !s.err).slice(0, 5);
  for (const s of sigs) {
    const tx = await provider.getTransaction(s.signature).catch((err: Error) => {
      console.log(`   skip ${short(s.signature, 6)}: ${err.message}`);
      return null;
    });
    if (!tx) continue;
    const k0 = tx.transaction.message.accountKeys[0]!;
    const payer = typeof k0 === "string" ? k0 : k0.pubkey;
    traders.add(payer);
    for (const e of parseTransaction(tx, payer, { provider: "rpc" })) {
      if (e.kind === "buy" || e.kind === "sell") realTraders.add(payer);
      counts[e.kind!] = (counts[e.kind!] ?? 0) + 1;
      const d = e.details!;
      const amt = d.mint && d.tokenDelta ? ` token ${formatUnits(d.tokenDelta, d.tokenDecimals ?? 0)} ${short(d.mint)}` : "";
      const q = d.quoteDelta ? ` ${d.quote === "SOL" ? "SOL" : short(d.quote ?? "")} ${formatUnits(d.quoteDelta, d.quoteDecimals ?? 9)}` : "";
      console.log(`   ${e.kind!.toUpperCase().padEnd(8)} ${short(payer)}${amt}${q} [${d.venues?.join(",") || "-"}; ${d.confidence}]`);
      console.log(`            https://solscan.io/tx/${s.signature}`);
      if (e.kind === "unknown") console.log(`            reasons: ${d.reasons?.join(" | ")}`);
    }
  }
}
console.log("   counts:", counts);

// 3) live stream through the real pipeline
// Prefer wallets that actually traded; shuffle for a random demo.
const pool = [...realTraders, ...[...traders].filter((t) => !realTraders.has(t))];
const watch = pool.slice(0, Math.max(3, realTraders.size)).sort(() => Math.random() - 0.5).slice(0, 3);
const maxTxPerMinute = Number(process.env.WALLET_MAX_TX_PER_MIN ?? 30);
console.log(`\n3) Live stream for ${watch.length} active traders for ${seconds}s (logsSubscribe @ confirmed)`);
for (const w of watch) console.log(`   watching https://solscan.io/account/${w}`);
// Per-wallet tally for targets/demo-log.csv
type Tally = { buy: number; sell: number; other: number; mints: Set<string>; throttled: boolean };
const tally = new Map<string, Tally>(watch.map((w) => [w, { buy: 0, sell: 0, other: 0, mints: new Set<string>(), throttled: false }]));
const startedAt = new Date();
let logged = false;
function writeCandidateLog(): void {
  if (logged) return;
  logged = true;
  const file = "targets/demo-log.csv";
  if (!existsSync("targets")) mkdirSync("targets");
  const header = !existsSync(file);
  const mins = Math.max((Date.now() - startedAt.getTime()) / 60000, 1 / 60);
  const rows = [...tally].map(([w, t]) => {
    const total = t.buy + t.sell + t.other;
    const flag = t.throttled ? "GUARD (hiperaktif)" : total / mins > 10 ? "sangat aktif" : "";
    return [startedAt.toISOString(), w, t.buy, t.sell, t.other, t.mints.size, (total / mins).toFixed(1), flag, `https://solscan.io/account/${w}`].join(",");
  });
  appendFileSync(file, (header ? "waktu,wallet,buy,sell,lainnya,jumlah_token,tx_per_menit,catatan,solscan\n" : "") + rows.join("\n") + "\n");
  console.log(`   dicatat ke ${file} (${rows.length} wallet)`);
}
process.on("SIGINT", () => {
  console.log("\n   dihentikan (Ctrl+C)");
  writeCandidateLog();
  process.exit(0);
});
const events = new InMemoryEventStore();
const checkpoints = new InMemoryCheckpointStore();
const ingestor = new Ingestor({
  provider, events, metrics, log: quiet, checkpoints, maxTxPerMinute,
  onThrottle: (t) => {
    const tl = tally.get(t.wallet);
    if (tl && t.phase === "start") tl.throttled = true;
    console.log(`   GUARD    ${t.phase === "start" ? "throttled" : "resumed"} ${short(t.wallet)} (${t.txPerMinute} tx/min, dropped ${t.dropped})`);
  },
  processor: new EventProcessor({ dedup: new InMemoryDedupStore(), events }),
  onEvent: (e, src) => {
    const d = e.details;
    const tl = tally.get(e.wallet);
    if (tl) {
      if (e.kind === "buy") tl.buy++;
      else if (e.kind === "sell") tl.sell++;
      else tl.other++;
      if (d?.mint) tl.mints.add(d.mint);
    }
    const amt = d?.mint && d.tokenDelta ? ` token ${formatUnits(d.tokenDelta, d.tokenDecimals ?? 0)} ${short(d.mint)}` : "";
    const q = d?.quoteDelta ? ` ${d.quote === "SOL" ? "SOL" : short(d.quote ?? "")} ${formatUnits(d.quoteDelta, d.quoteDecimals ?? 9)}` : "";
    console.log(`   ${src.padEnd(8)} ${e.kind.toUpperCase().padEnd(8)} ${short(e.wallet)}${amt}${q} lag ${e.providerTs ? e.receivedTs - e.providerTs : "?"}ms`);
    console.log(`            https://solscan.io/tx/${e.signature}`);
  },
});
const statuses: string[] = [];
await ingestor.reconcileAll(watch); // initialize checkpoints at "now"
let subscribedAt = 0;
await provider.start(watch, (n) => void ingestor.onNotification(n), (s) => {
  statuses.push(s);
  if (s === "connected") subscribedAt = Date.now();
});
await new Promise((r) => setTimeout(r, seconds * 1000));
await provider.stop();
// Completeness check without re-hydrating: compare on-chain signatures since the start checkpoint with what was stored.
let onChain = 0, stored = 0, pendingAtStop = 0;
const missed: { wallet: string; signature: string; blockTime: number | null | undefined }[] = [];
for (const wlt of watch) {
  const cp = await checkpoints.get(walletStream(wlt));
  const sigs = await provider.getSignatures(wlt, { ...(cp?.signature ? { until: cp.signature } : {}), limit: 1000 });
  onChain += sigs.length;
  for (const s of sigs) {
    if (await events.hasSignature(s.signature, wlt)) stored++;
    else { pendingAtStop++; missed.push({ wallet: wlt, signature: s.signature, blockTime: s.blockTime }); }
  }
}
for (const m of missed.slice(0, 10)) {
  const rel = m.blockTime ? Math.round((m.blockTime * 1000 - subscribedAt) / 1000) : null;
  console.log(`   not live: ${short(m.wallet)} ${short(m.signature, 6)} block ${rel === null ? "?" : (rel >= 0 ? "+" : "") + rel + "s vs subscribe"}`);
}
if (missed.length && missed.length <= 50) {
  const rec = await ingestor.reconcileAll(watch);
  console.log(`   reconcile recovered: ${rec.reduce((a, r) => a + r.newEvents, 0)} event(s) from ${rec.reduce((a, r) => a + r.hydrated, 0)} tx`);
}
console.log(`   statuses: ${statuses.join(" -> ")}`);
console.log(`   notifications: ${metrics.counters.ws_notifications ?? 0}; stored events: ${events.events.size}`);
console.log(`   on-chain sigs for watched wallets during window: ${onChain}; stored: ${stored}; not stored (still queued at 2 req/s or missed; reconcile would fetch): ${pendingAtStop}`);
console.log("   metrics:", JSON.stringify(metrics.snapshot().latencyMs), JSON.stringify(metrics.snapshot().counters));
writeCandidateLog();
console.log(`\nProgram IDs: ${allOk ? "ALL OK" : "SOME FAILED"}`);
process.exit(0);
