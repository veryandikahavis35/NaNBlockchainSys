/**
 * Simulates following wallets ("callers") with paper money. One exception, the MAINNET part (stage 3, approved by the user
 * on 2026-12-18): with the wallet file the user made on the VPS, and only after /mainnetlanjut on Telegram, the trades of
 * MAINNET_LABELS (default D4CS) are also done for real with a fixed small amount (see packages/core/src/mainnet.ts).
 *
 * Rule (from the user):
 *  1. When the caller buys a NEW token, paper-buy $PAPER_USD of it PAPER_DELAY_SEC (30 s) after his first buy.
 *  2. Learn how long he holds: for every token he has fully exited (position <= 1% of peak), record
 *     hold = full exit time - first buy time. Prediction = median of the last 20 holds known at that moment.
 *  3. Paper-sell everything at (his first buy + predicted hold - PAPER_EXIT_LEAD_SEC (60 s)).
 *     Safety net: if he dumps first (his position falls to <= 10% of his peak after our entry), sell 1 s later.
 *  Tokens where the planned sell would land before or right after our buy are skipped (no window).
 *
 * Usage:
 *   npm run paper -- backtest [maxTx=400]   replay his recent history with real on-chain prices
 *   npm run paper -- live [minutes=0]       follow one or more wallets live (0 = until Ctrl+C);
 *                                           targets: PAPER_WALLETS="addr:label,addr:label" or targets/paper-targets.txt
 *   npm run paper -- price <mint>           show the current price from each source
 * Env: PAPER_WALLET, PAPER_USD=3, PAPER_DELAY_SEC=30, PAPER_EXIT_LEAD_SEC=60, PAPER_FEE_PCT=1.25,
 *      PAPER_SLIPPAGE_PCT=1, PAPER_TX_COST_SOL=0.0001, PAPER_MIN_HISTORY=3
 * Prices come from real swaps in the token (pool SOL change / pool token change), so fills are realistic but not exact.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { AccountWatch, tradeKey, keySignature, QuotaGuard, makeFailoverRpc, tradingMode, LiveLock, quotaWarnPct, writeJsonAtomic, fetchUsage, isQuotaError, DryRunner, MainnetBook, extendUntil, parseMinutes, parseGoalUsd, parseLossUsd, MainnetTrader, landedSwapPrice as landedPrice, loadWallet, type BuyResult, type SellResult, LogStream, Metrics, SolanaRpcProvider, TelegramBot, type TgButton, TxFetcher, isOpen, loadControl, loadPositions, resumeAt, saveControl, savePositions, short, toSaved, base58 as b58, decodeCurve, swapPrice, pumpTradeEvents, judge, parseMinHolders, summarize, type FilterRow, type LogEvent, type Tally, type Verdict, type CicilSnap, type CicilTodo, type RpcTransaction, type DryResult, type SavedPosition, type SignatureInfo } from "@swi/core";
import {
  esc, kfmt, usdSigned, pctSigned, tgHead, holdTxt, hhmmss, // notifikasi Telegram (packages/core/src/tg-format.ts)
  keysOf, isSigner, median, ownerDeltas, episodes, positionAt, QUOTE_MINTS, // strategi (packages/core/src/strategy.ts)
  tradesOf as tradesOfS, dumpTime as dumpTimeS, pnl as pnlS, plan as planS, type Trade as StrategyTrade, type Episode as StrategyEpisode,
} from "@swi/core";

const MODE = process.argv[2] ?? "backtest";
const ARG = Number(process.argv[3] ?? (MODE === "live" ? 0 : 400));
const W = process.env.PAPER_WALLET || "6FWhUybWmnjsQ933v2r6o7bhEG5yH9g9XsV7NVWKj5EW";
const USD = Number(process.env.PAPER_USD ?? 3);
const DELAY = Number(process.env.PAPER_DELAY_SEC ?? (MODE === "live" ? 0 : 30));
/** A token he traded before is followed again only if he did not buy it in the last PAPER_REBUY_HOURS (default 3). */
const REBUY_SEC = Number(process.env.PAPER_REBUY_HOURS ?? 3) * 3600;
/** A buy we only learn about this many seconds after it happened is not followed (the price has moved on). */
const MAX_LATE = Number(process.env.PAPER_MAX_LATE_SEC ?? 30);
const LEAD = Number(process.env.PAPER_EXIT_LEAD_SEC ?? 60);
const FEE = Number(process.env.PAPER_FEE_PCT ?? 1.25) / 100;
const SLIP = Number(process.env.PAPER_SLIPPAGE_PCT ?? 1) / 100;
const TX_COST = Number(process.env.PAPER_TX_COST_SOL ?? 0.0001);
const MIN_HISTORY = Number(process.env.PAPER_MIN_HISTORY ?? 3);
/** >0 switches to the fixed-exit rule: sell this many seconds after his first buy, or right after he sells. */
const EXIT_AT = Number(process.env.PAPER_EXIT_AT_SEC ?? 0);
/** Live only: at the planned sell, if the token has more than PAPER_HOLDER_MIN holders, wait PAPER_HOLDER_EXTRA_SEC longer (once). */
const HOLDER_MIN = Number(process.env.PAPER_HOLDER_MIN ?? 25);
const HOLDER_EXTRA = Number(process.env.PAPER_HOLDER_EXTRA_SEC ?? 120);
/** Bigger crowd, longer hold: [min holders (inclusive), extra seconds], checked from the top. The last tier is "more than HOLDER_MIN". */
/**
 * Labels whose paper positions are held until the caller sells (no planned sell, no holder extension), but at most
 * PAPER_HOLD_MAX_MIN minutes. gr3gg since 2026-12-21: he holds long, and our 4-minute plan sold 11 of his 12 trades
 * before he did, so we never learned how he does when followed to the end.
 */
const HOLD_LABELS = new Set((process.env.PAPER_HOLD_LABELS ?? "gr3gg").split(",").map((x) => x.trim()).filter(Boolean));
const HOLD_MAX_MIN = Number(process.env.PAPER_HOLD_MAX_MIN ?? 60);
const HOLDER_TIERS: [number, number][] = [[300, 300], [200, 240], [100, 180], [HOLDER_MIN + 1, HOLDER_EXTRA]];
const holderExtra = (h: number) => HOLDER_TIERS.find(([min]) => h >= min) ?? null;
/**
 * Realistic paper model, run next to the ideal one (own CSV "...-real.csv"). What a real bot would face:
 * - network delay: the tx lands REAL_LAT_*_MS after we decide, at the price of that moment;
 * - failed tx (REAL_FAIL_PCT): the fee is still paid; a failed buy means no position, a failed sell is re-sent;
 * - slippage limit (REAL_SLIP_TOL_PCT): a buy whose price ran up more than this is rejected (pump.fun behaviour);
 * - priority fee + base fee per tx sent (REAL_PRIORITY_SOL);
 * - own price impact (REAL_IMPACT_PCT) and random MEV / sandwich loss up to REAL_MEV_MAX_PCT, per side.
 */
const REAL = {
  latBuy: Number(process.env.REAL_LAT_BUY_MS ?? 1500),
  latSell: Number(process.env.REAL_LAT_SELL_MS ?? 1500),
  fail: Number(process.env.REAL_FAIL_PCT ?? 10) / 100,
  slipTol: Number(process.env.REAL_SLIP_TOL_PCT ?? 15) / 100,
  prio: Number(process.env.REAL_PRIORITY_SOL ?? 0.0005),
  base: 0.000005,
  impact: Number(process.env.REAL_IMPACT_PCT ?? 0.5) / 100,
  mev: Number(process.env.REAL_MEV_MAX_PCT ?? 2) / 100,
  maxSellTries: 5,
};
const realRules = `REALISTIS: telat beli ${REAL.latBuy / 1000}s / jual ${REAL.latSell / 1000}s · tx gagal ${Math.round(REAL.fail * 100)}% · batas slippage ${Math.round(REAL.slipTol * 100)}% · priority fee ${REAL.prio} SOL/tx · price impact ${(REAL.impact * 100).toFixed(1)}% · MEV 0-${(REAL.mev * 100).toFixed(0)}% per sisi`;
type RealBuy = { ok: true; tokens: number; solIn: number; px: number; feeSol: number; latS: number } | { ok: false; why: string; feeSol: number };
/**
 * Dry run (PAPER_DRYRUN=0 turns it off): for every realistic paper trade the real order is built and simulated on the network.
 * Nothing is signed or sent (see dry-run.ts). Results go to their own file and never change the paper variants.
 */
const DRY_FILE = "targets/paper-dryrun.csv";
/** A detection stream that is down this long is reported on Telegram. */
const STREAM_WARN_MS = Math.max(1, Number(process.env.PAPER_STREAM_WARN_SEC ?? 60)) * 1000;
/** A simulated sell that is refused (no route yet, price moving too fast) is tried again at the current price for this long. */
const DRY_SELL_SEC = Math.max(10, Number(process.env.PAPER_DRY_SELL_SEC ?? 120));
const DRY_HEADER = "time,wallet,label,mint,name,key,action,status,why,sol,tokensRaw,feeSol,rentSol,route,tries,solUsd,paperPx,dryPx,pnlUsd";
type DryRow = Record<string, string>;
const dryRows = (): DryRow[] => {
  if (!existsSync(DRY_FILE)) return [];
  const [h, ...l] = readFileSync(DRY_FILE, "utf8").split("\n"), cols = (h ?? "").split(",");
  return l.filter(Boolean).map((x) => { const c = x.split(","); return Object.fromEntries(cols.map((k, i) => [k, c[i] ?? ""])); });
};
const dryWrite = (r: Record<string, string | number | bigint>) => {
  try {
    if (!existsSync(DRY_FILE)) appendFileSync(DRY_FILE, DRY_HEADER + "\n");
    appendFileSync(DRY_FILE, DRY_HEADER.split(",").map((k) => String(r[k] ?? "").replace(/[,\r\n]/g, " ")).join(",") + "\n");
  } catch (e) { console.log(`[uji kering] gagal disimpan: ${(e as Error).message}`); }
};
const fmtDur = (s: number) => (s < 120 ? `${Math.round(s)}s` : `${(s / 60).toFixed(1)}m`);
/**
 * MAINNET (real money): only for MAINNET_LABELS, a fixed MAINNET_USD per trade, at most 1 open position, and off for the
 * rest of the day (WIB) once MAINNET_DAILY_LOSS_USD is lost. OFF after every start: /mainnetlanjut on, /mainnetstop off.
 * It buys when the paper buy is made and follows the paper CICIL position (changed 2026-12-21, user's request): when the
 * caller sells part of his bag, the same share of what we hold is sold (sells under MAINNET_CICIL_MIN are added up until
 * they reach it); the rest is sold when the cicil position closes (caller sells ≥ 90%, planned sell, /sell, /darurat), or
 * after MAINNET_MAX_HOLD_MIN at the latest. Without the wallet file the trader is paper only, as before.
 */
const MAINNET = {
  walletFile: process.env.MAINNET_WALLET_FILE ?? "/etc/solbot/mainnet-wallet.json",
  labels: new Set((process.env.MAINNET_LABELS ?? "D4CS").split(",").map((x) => x.trim()).filter(Boolean)),
  usd: Number(process.env.MAINNET_USD ?? 4), // $3 until 2026-12-21, then $4 (user's request)
  /** real positions open at the same time (1 until 2026-12-21, then 2) */
  maxOpen: Number(process.env.MAINNET_MAX_OPEN ?? 2),
  dailyLossUsd: Number(process.env.MAINNET_DAILY_LOSS_USD ?? 10),
  reserveSol: Number(process.env.MAINNET_RESERVE_SOL ?? 0.02),
  sellWindowSec: Number(process.env.MAINNET_SELL_WINDOW_SEC ?? 120),
  maxHoldMin: Number(process.env.MAINNET_MAX_HOLD_MIN ?? 20),
  /** smallest share sold in one partial sell (each sell costs a network fee); smaller caller sells are added up */
  cicilMin: Number(process.env.MAINNET_CICIL_MIN ?? 0.1),
  /** profit goal of the real-money trades; kept in targets/mainnet.json, reset only with /mainnettarget reset */
  goalUsd: Number(process.env.MAINNET_GOAL_USD ?? 50),
};
const MAIN_FILE = "targets/mainnet.json", MAIN_CSV = "targets/mainnet.csv";
const MAIN_HEADER = "time,label,mint,name,key,action,status,why,sig,sol,tokensRaw,route,solUsd,pnlUsd,dayPnlUsd";
const mainWrite = (r: Record<string, string | number | bigint | null>) => {
  try {
    if (!existsSync(MAIN_CSV)) appendFileSync(MAIN_CSV, MAIN_HEADER + "\n");
    appendFileSync(MAIN_CSV, MAIN_HEADER.split(",").map((k) => String(r[k] ?? "").replace(/[,\r\n]/g, " ")).join(",") + "\n");
  } catch (e) { console.log(`[mainnet] catatan gagal disimpan: ${(e as Error).message}`); }
};
/**
 * Saringan (see paper-filter.ts): marks each paper trade as passed or rejected at the moment of the buy and collects the results
 * of both groups in its own file. It changes no buy or sell and is not part of the goal.
 */
const FILTER_FILE = "targets/paper-saringan.csv", FILTER_HEADER = "time,label,wallet,mint,name,key,kind,value,why,holders,ageSec";
const FILTER = { minAgeSec: Number(process.env.PAPER_FILTER_MIN_AGE_SEC ?? 120), minHolders: parseMinHolders(process.env.PAPER_FILTER_HOLDERS ?? "D4CS:100") };
const filterRules = `umur token ≥ ${fmtDur(FILTER.minAgeSec)}${Object.entries(FILTER.minHolders).map(([l, n]) => ` · [${l}] ≥ ${n} pemegang`).join("")}`;
const filterRows = (): FilterRow[] => existsSync(FILTER_FILE) ? readFileSync(FILTER_FILE, "utf8").split("\n").slice(1).filter(Boolean).map((l) => { const c = l.split(","); return { key: c[5] ?? "", kind: c[6] ?? "", value: c[7] ?? "" }; }) : [];
/** One row per trade and kind, also when a sell is repeated after a restart. */
const filterWrite = (r: Record<string, string | number>) => {
  try {
    if (!r["key"] || filterRows().some((x) => x.key === r["key"] && x.kind === r["kind"])) return;
    if (!existsSync(FILTER_FILE)) appendFileSync(FILTER_FILE, FILTER_HEADER + "\n");
    appendFileSync(FILTER_FILE, FILTER_HEADER.split(",").map((k) => String(r[k] ?? "").replace(/[,\r\n]/g, " ")).join(",") + "\n");
  } catch (e) { console.log(`[saringan] gagal disimpan: ${(e as Error).message}`); }
};
const filterSummary = () => summarize(filterRows(), new Map(dryRows().filter((r) => r["action"] === "SELL" && r["pnlUsd"]).map((r) => [r["key"] ?? "", Number(r["pnlUsd"])])));
const holderTierTxt = HOLDER_TIERS.map(([min, sec]) => `+${Math.round(sec / 60)} mnt jika holder ${min === HOLDER_MIN + 1 ? `> ${HOLDER_MIN}` : `≥ ${min}`}`).reverse().join(" / ");
/**
 * Live only: follow his buy only if he paid at least this much (USD, from SOL/USDC/USDT spent).
 * Default $20 (fixed). With PAPER_MIN_CALLER_USD=auto: PAPER_MIN_AUTO_PCT (25%) of the median size of his real first buys,
 * learned from his history and updated with every new first buy.
 */
// default: fixed $20 (user's choice); PAPER_MIN_CALLER_USD=auto switches back to the automatic minimum
const MIN_FIXED = (process.env.PAPER_MIN_CALLER_USD ?? "20") === "auto" ? null : Number(process.env.PAPER_MIN_CALLER_USD ?? 20);
const MIN_AUTO_PCT = Number(process.env.PAPER_MIN_AUTO_PCT ?? 25) / 100;
/** Live targets file: one "address label" per line (used when PAPER_WALLETS is not set). */
const TARGETS_FILE = "targets/paper-targets.txt";
/** Wrapped / bridged / stable / liquid-staking / tokenized-stock tokens are never followed. */
const WRAPPED_RE = /wrapped|wormhole|bridged|portal|staked|liquid stak|xstock|prestock|tokenized|\bstable ?coin\b|\bcorp\.?$|\binc\.?$/i;
const WRAPPED_SYMBOLS = new Set(["USDC", "USDT", "PYUSD", "USDS", "USDG", "USD1", "EURC", "USDE", "WBTC", "CBBTC", "ZBTC", "TBTC", "XBTC", "WETH", "ETH", "BTC", "MSOL", "JITOSOL", "BSOL", "JUPSOL", "INF", "HSOL", "BNSOL", "SSOL", "VSOL", "JSOL", "STSOL", "LST", "JLP", "WSOL", "SOL"]);
/** Backtest several buy delays at once, e.g. "3,10,20". */
const DELAYS = (process.env.PAPER_DELAYS ?? String(DELAY)).split(",").map(Number).filter((x) => x >= 0);
const QUOTES = QUOTE_MINTS;
const WSOL = "So11111111111111111111111111111111111111112";

const quiet = { info: () => {}, warn: () => {}, error: (o: object, m?: string) => console.error("  error:", m, JSON.stringify(o)) };
const rpcMetrics = new Metrics();
/** RPC calls by origin (live diagnostics: who fills the shared queue). */
const rpcUse: Record<string, number> = {};
/** Pages (100 successful txs each) read to learn a noisy wallet; 30 covered about 8 hours of cupsey. */
const NOISY_PAGES = Number(process.env.PAPER_NOISY_PAGES ?? 30);
/** Helius credits: warning from HELIUS_WARN_PCT % used, needs HELIUS_PROJECT_ID; an empty quota is noticed without it too. */
const quota = new QuotaGuard(quotaWarnPct());
let onQuotaHit: (() => void) | null = null; // set by live()
const quotaHit = () => { if (quota.hit()) onQuotaHit?.(); };
/** Looks at a refused answer outside the shared queue without using up its body. */
const quotaLook = async (r: Response) => { if (r.status === 429 && isQuotaError(429, await r.clone().text().catch(() => ""))) quotaHit(); };
const useRpc = (tag: string) => { rpcUse[tag] = (rpcUse[tag] ?? 0) + 1; };
const provider = new SolanaRpcProvider({
  name: "rpc",
  rpcUrl: process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
  wsUrl: process.env.SOLANA_WS_URL || "wss://api.mainnet-beta.solana.com",
  maxRps: Number(process.env.RPC_MAX_RPS ?? 5),
  metrics: rpcMetrics,
  log: quiet,
  onQuotaExhausted: () => quotaHit(),
});
const chatIds = (process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? "").split(",").map((s) => s.trim()).filter((s) => /^-?\d+$/.test(s)).map(Number);
const tg = MODE === "live" && process.env.TELEGRAM_BOT_TOKEN && chatIds.length
  ? new TelegramBot({ token: process.env.TELEGRAM_BOT_TOKEN, allowedChatIds: chatIds, log: { info: () => {}, warn: (o, m) => console.log(`[telegram] ${m ?? ""} ${JSON.stringify(o)}`) } })
  : null;

// ---------- helpers ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Resolves to the promise's value, or to null after ms (the slow call keeps running but is no longer awaited). */
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);
/** Last price we saw for each mint (fallback when a lookup times out). */
const lastPx = new Map<string, { price: number; at: number }>();

// ---------- token names ----------
const names = new Map<string, string>();
const supplies = new Map<string, number>(); // UI supply, for market cap
/** Token symbol/name from Helius DAS getAsset, falling back to DexScreener. Cached; "" if unknown. */
async function tokenName(mint: string): Promise<string> {
  if (names.has(mint)) return names.get(mint)!;
  let nm = "";
  try {
    const r = await fetch(process.env.SOLANA_RPC_URL || "", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }), signal: AbortSignal.timeout(5000) });
    const res = ((await r.json()) as { result?: { content?: { metadata?: { symbol?: string; name?: string } }; token_info?: { supply?: number; decimals?: number } } }).result;
    const md = res?.content?.metadata, ti = res?.token_info;
    if (ti?.supply && ti.decimals !== undefined) supplies.set(mint, ti.supply / 10 ** ti.decimals);
    nm = fmtName(md?.symbol, md?.name);
  } catch { /* fall through */ }
  if (!nm) try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
    const p = ((await r.json()) as { pairs?: { baseToken?: { address?: string; symbol?: string; name?: string } }[] }).pairs?.find((x) => x.baseToken?.address === mint);
    nm = fmtName(p?.baseToken?.symbol, p?.baseToken?.name);
  } catch { /* unknown */ }
  if (nm) names.set(mint, nm);
  return nm;
}
function fmtName(sym?: string, name?: string): string {
  const clean = (x?: string) => (x ?? "").replace(/[\u0000-\u001f,"]/g, " ").trim().slice(0, 40);
  const a = clean(sym), b = clean(name);
  return a && b && a.toLowerCase() !== b.toLowerCase() ? `${a} (${b})` : a || b;
}
/** "SYMBOL (Name) Abcd…wxyz" for display, or just the short address if the name is unknown. */
const label = (mint: string) => (names.get(mint) ? `${names.get(mint)} ${short(mint)}` : short(mint));
/** "3.196e-8 SOL ($1.86e-6) · MC $1.9k" */
function fmtPx(mint: string, price: number, sp: number): string {
  const usd = price * sp, sup = supplies.get(mint);
  const k = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : x.toFixed(0));
  return `${price.toExponential(3)} SOL ($${usd.toPrecision(3)})${sup ? ` · MC $${k(usd * sup)}` : ""}`;
}
/** Number of wallets holding the token now (Helius DAS getTokenAccounts, first 1000 accounts; enough for a threshold). */
async function holderCount(mint: string): Promise<number | null> {
  try {
    const r = await fetch(process.env.SOLANA_RPC_URL || "", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccounts", params: { mint, limit: 1000, page: 1 } }), signal: AbortSignal.timeout(8000) });
    const accs = ((await r.json()) as { result?: { token_accounts?: { owner: string; amount: number | string }[] } }).result?.token_accounts;
    return accs ? new Set(accs.filter((a) => Number(a.amount) > 0).map((a) => a.owner)).size : null;
  } catch { return null; }
}
/** Age of the oldest pool DexScreener knows (s); the token itself can be older. */
async function poolAge(mint: string, atS: number): Promise<number | null> {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
    const at = (((await r.json()) as { pairs?: { pairCreatedAt?: number }[] }).pairs ?? []).flatMap((p) => (p.pairCreatedAt ? [p.pairCreatedAt / 1000] : []));
    return at.length ? atS - Math.min(...at) : null;
  } catch { return null; }
}
/**
 * Age of a token at time `atS` (unix s), from its first transaction. Pages back only until it is sure the token is older than
 * `enoughS` (then the age is a lower bound). A token with thousands of txs a minute cannot be paged back far: then its oldest
 * pool on DexScreener counts, if that one is old enough. null = not readable.
 */
async function tokenAge(mint: string, atS: number, enoughS: number): Promise<number | null> {
  let before: string | undefined;
  for (let page = 0, tries = 0; page < 12;) {
    const l = await rawRpc<SignatureInfo[]>("getSignaturesForAddress", [mint, { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) }]);
    useRpc("saringan-umur");
    if (!l || (!l.length && !before)) { if (++tries > 3) return null; await sleep(1000); continue; } // busy node, or not indexed yet
    const first = l[l.length - 1], age = first?.blockTime ? Math.max(0, atS - first.blockTime) : null;
    if (age !== null && (age >= enoughS || l.length < 1000)) return age;
    if (!first || l.length < 1000) return null;
    before = first.signature;
    if (++page === 3) { const pool = await poolAge(mint, atS); if (pool !== null && pool >= enoughS) return pool; }
  }
  return null;
}
/**
 * Why his buy must NOT be followed, or null to follow it:
 *  - he already held / traded this token before (not his first buy of it),
 *  - wrapped, bridged, stable, liquid-staking or tokenized-stock token,
 *  - small amount (< MIN_CALLER_USD paid in SOL/USDC/USDT, e.g. bait buys or token-to-token swaps).
 */
async function skipReason(t: Trade, nm: string, sp: number, minCallerUsd: number, w = W, prevBuy: number | null = null, info: { note?: string } = {}): Promise<string | null> {
  const sym = (nm.split(" (")[0] ?? "").toUpperCase();
  if (WRAPPED_RE.test(nm) || WRAPPED_SYMBOLS.has(sym)) return "token wrapped / stable / LST";
  const paidUsd = Math.max(0, -t.stable) + Math.max(0, -t.sol) * sp;
  if (paidUsd < minCallerUsd) return `nominal kecil ($${paidUsd.toFixed(2)} < min $${minCallerUsd.toFixed(0)})`;
  // Re-buy rule: he may have traded this token before; follow only if he did not BUY it in the last REBUY_SEC.
  const minH = `${+(REBUY_SEC / 3600).toFixed(2)} jam`;
  if (prevBuy !== null && t.t - prevBuy < REBUY_SEC) return `beli ulang terlalu cepat (dia beli token ini ${fmtDur(t.t - prevBuy)} lalu, minimal ${minH})`;
  let older = prevBuy !== null;
  if (t.ata) { // his token account's history: look for a buy of this token in the window
    useRpc("skip-cek-ata");
    const sigs = await provider.getSignatures(t.ata, { limit: 20, before: t.sig }).catch(() => []);
    if (sigs.length) older = true;
    let fetched = 0;
    for (const s of sigs) {
      if (s.err) continue;
      if ((s.blockTime ?? 0) < t.t - REBUY_SEC) break; // newest first: the rest is older than the window
      if (++fetched > 8) return `beli ulang terlalu cepat (banyak transaksi token ini dalam ${minH} terakhir)`; // busy: be safe
      useRpc("skip-cek-ata-tx");
      const tx = await provider.getTransaction(s.signature).catch(() => null);
      if (tx && tradesOf(tx, s.signature, w).some((x) => x.mint === t.mint && x.v > 0)) return `beli ulang terlalu cepat (dia beli token ini ${fmtDur(t.t - (s.blockTime ?? t.t))} lalu, minimal ${minH})`;
    }
  }
  if (older || t.pre > 0) info.note = `beli ulang: tidak ada pembelian dia di token ini dalam ${minH} terakhir${t.pre > 0 ? " (dia masih pegang sisa)" : ""}`;
  return null;
}
const tgLabel = (mint: string) => (names.get(mint) ? `<b>${esc(names.get(mint)!)}</b> ` : "") + `<code>${short(mint)}</code>`;

// ---- Telegram message building blocks (console output stays plain) ----
/** token name + full address (tap to copy) */
const tgTok = (mint: string) => `🪙 ${names.get(mint) ? `<b>${esc(names.get(mint)!)}</b>` : "<i>token tanpa nama</i>"}\n<code>${mint}</code>`;
const tgTokShort = (mint: string) => `🪙 ${tgLabel(mint)}`;
const tgLinks = (mint: string) => `🔗 <a href="https://solscan.io/token/${mint}">Solscan</a> · <a href="https://dexscreener.com/solana/${mint}">DexScreener</a> · <a href="https://pump.fun/coin/${mint}">Pump</a>`;
const tgPx = (mint: string, price: number, sp: number) => { const usd = price * sp, sup = supplies.get(mint); return `${price.toExponential(3)} SOL · ${sup ? `MC <b>$${kfmt(usd * sup)}</b>` : `$${usd.toPrecision(3)}`}`; };
/** Wall-clock time for Telegram (default WIB). */
const TZ = process.env.PAPER_TZ ?? "Asia/Jakarta", TZ_LBL = process.env.PAPER_TZ_LABEL ?? "WIB";
const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { timeZone: TZ, hour12: false });

// ---------- combined profit goal: one goal for all targets, kept in a file so restarts and code updates do not reset it ----------
const GOAL_FILE = "targets/paper-goal.json";
const GOAL_USD = Number(process.env.PAPER_GOAL_USD ?? 50);
interface Goal { goalUsd: number; since: string; ideal: number; n: number; wins: number; real: number; rN: number; cicil: number; cN: number; reachedIdeal: string | null; reachedReal: string | null; /** amount set with /target, wins over PAPER_GOAL_USD */ custom?: boolean; /** results already in the sums (variant:buy signature), newest last */ counted?: string[]; done?: Omit<Goal, "done" | "counted">[] }
const newGoal = (): Goal => ({ goalUsd: GOAL_USD, since: new Date().toISOString(), ideal: 0, n: 0, wins: 0, real: 0, rN: 0, cicil: 0, cN: 0, reachedIdeal: null, reachedReal: null });
const loadGoal = (): Goal => {
  try { if (existsSync(GOAL_FILE)) return { ...newGoal(), ...(JSON.parse(readFileSync(GOAL_FILE, "utf8")) as Partial<Goal>) }; }
  catch (e) { console.log(`[target] ${GOAL_FILE} tidak terbaca (${(e as Error).message}); disalin ke .rusak dan mulai baru`); try { writeFileSync(GOAL_FILE + ".rusak", readFileSync(GOAL_FILE)); } catch { /* ignore */ } }
  return newGoal();
};
const goal = loadGoal();
if (process.env.PAPER_GOAL_USD && !goal.custom) goal.goalUsd = GOAL_USD;
const saveGoal = () => { writeFileSync(GOAL_FILE + ".tmp", JSON.stringify(goal, null, 1)); renameSync(GOAL_FILE + ".tmp", GOAL_FILE); };
const goalBar = (v: number) => { const f = Math.max(0, Math.min(10, Math.floor((v / goal.goalUsd) * 10))); return "▓".repeat(f) + "░".repeat(10 - f); };
const goalPct = (v: number) => `${Math.max(0, (v / goal.goalUsd) * 100).toFixed(0)}%`;
const goalLine = () => `🏆 Target $${goal.goalUsd}: ${goalBar(goal.ideal)} <b>${usdSigned(goal.ideal)}</b> (${goalPct(goal.ideal)}) · realistis ${usdSigned(goal.real)}`;
/** Readable sell reason for Telegram (the CSV keeps the short code the ranking relies on). */
const MANUAL_WHY = "jual manual (telegram)";
const EMERGENCY_WHY = "berhenti darurat (telegram)";
/** Open paper positions and the emergency-stop switch survive a restart. */
const POSITIONS_FILE = "targets/paper-positions.json", CONTROL_FILE = "targets/paper-control.json";
const whyTxt = (why: string) => {
  let m: RegExpMatchArray | null;
  const ext = why.startsWith("caller jual") && why.includes("perpanjangan") ? " · saat perpanjangan (berapa pun jumlahnya)" : "";
  if ((m = why.match(/^caller jual \(cepat, ([\d.]+)s\)/))) return `🏃 Ikut caller jual (${m[1]} dtk setelah dia)${ext}`;
  if (why.startsWith("caller jual")) return `🏃 Ikut caller jual${ext}`;
  if (why === "caller sudah keluar") return "🏃 Caller sudah keluar duluan";
  if ((m = why.match(/^rencana \+(\d+) mnt \(holder (.+)\)$/))) return `⏰ Jual otomatis + perpanjangan ${m[1]} mnt (holder ${esc(m[2]!)})`;
  if (why === "rencana") return `⏰ Jual otomatis${EXIT_AT > 0 ? ` (${Math.round(EXIT_AT / 60)} mnt)` : ""}`;
  if ((m = why.match(/^rencana \(terlambat (.+), trader mati\)$/))) return `⏰ Jual otomatis, terlambat ${m[1]} karena trader mati`;
  if (why === "perpanjangan selesai") return "⏰ Jual otomatis: waktu /perpanjang habis";
  if (why === EMERGENCY_WHY) return "🚨 Berhenti darurat lewat Telegram (/darurat)";
  if (why === MANUAL_WHY) return "🖐 Jual manual lewat Telegram (/sell)";
  return esc(why);
};

/** Token deltas (UI units) per owner for one mint. */

/**
 * DATA LOG ONLY (does not change any buy or sell): for every paper buy, snapshots of the token at fixed times after our entry,
 * one JSON line each in targets/paper-fitur.jsonl, joined to the trade results by `key` (his buy signature). Gathered to find out
 * later which early signs (holders, liquidity, buy/sell flow, creator selling) tell a token that keeps rising from one that falls.
 * Snapshots still running are lost on a restart. PAPER_FITUR=0 turns it off.
 */
const FITUR_FILE = "targets/paper-fitur.jsonl";
const FITUR_ON = process.env.PAPER_FITUR !== "0";
const FITUR_AT = [0, 15, 30, 45, 60, 90, 120, 180, 240, 300, 420, 600]; // seconds after our entry
/** Buy/sell flow is the costly part (1 call per tx read): until 2026-12-24 8 times x 15 txs per trade, now 3 x 8 to save Helius credits. */
const FITUR_FLOW_AT = new Set([0, 60, 180]), FITUR_FLOW_TXS = 8, FITUR_HOLDERS_AT = new Set([0, 60, 180]);
const fiturWrite = (o: Record<string, unknown>) => { try { mkdirSync("targets", { recursive: true }); appendFileSync(FITUR_FILE, JSON.stringify(o) + "\n"); } catch { /* data log only */ } };
async function fiturDex(mint: string) {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
    type P = { pairAddress?: string; dexId?: string; baseToken?: { address?: string }; liquidity?: { usd?: number }; marketCap?: number; fdv?: number; pairCreatedAt?: number; txns?: { m5?: { buys?: number; sells?: number } }; volume?: { m5?: number }; priceChange?: { m5?: number } };
    const pairs = (((await r.json()) as { pairs?: P[] }).pairs ?? []).filter((p) => p.baseToken?.address === mint).sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const p = pairs[0];
    return p ? { pool: p.pairAddress ?? null, dexId: p.dexId ?? null, pools: pairs.length, liqUsd: p.liquidity?.usd ?? null, mcap: p.marketCap ?? p.fdv ?? null, poolAgeSec: p.pairCreatedAt ? Math.round((Date.now() - p.pairCreatedAt) / 1000) : null, m5buys: p.txns?.m5?.buys ?? null, m5sells: p.txns?.m5?.sells ?? null, m5volUsd: p.volume?.m5 ?? null, m5chg: p.priceChange?.m5 ?? null } : null;
  } catch { return null; }
}
/** Pump.fun curve: creator and SOL (or other quote) already paid in. null when not on a curve. */
async function fiturCurve(curve: string) {
  const bc = await rawRpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [curve, { encoding: "base64", commitment: "confirmed" }]);
  useRpc("fitur");
  if (bc?.value?.owner !== PUMP_PROGRAM) return null;
  const buf = Buffer.from(bc.value.data[0], "base64"), c = decodeCurve(buf);
  if (!c) return null;
  const cr = buf.length >= 81 ? buf.subarray(49, 81) : null; // newer curves can leave it empty
  return { creator: cr && cr.some((x) => x !== 0) ? b58(cr) : null, realQuote: buf.length >= 40 ? Number(buf.readBigUInt64LE(32)) : null, quote: c.quote, complete: c.complete };
}
/** Who launched the token: the fee payer of its first tx, when the token has fewer than 1000 txs (young tokens). */
async function fiturLauncher(mint: string): Promise<string | null> {
  const l = await rawRpc<SignatureInfo[]>("getSignaturesForAddress", [mint, { limit: 1000, commitment: "confirmed" }]);
  useRpc("fitur");
  const first = l && l.length < 1000 ? l[l.length - 1] : undefined;
  if (!first) return null;
  const tx = await rawRpc<RpcTransaction>("getTransaction", [first.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  useRpc("fitur");
  const k = tx?.transaction.message.accountKeys[0];
  return k ? (typeof k === "string" ? k : k.pubkey) : null;
}
/** Buy/sell flow in the pool since `sinceS`: tx count, and from the newest FITUR_FLOW_TXS txs: buys, sells, distinct buyers and sellers, amounts in the quote token, creator selling. */
async function fiturFlow(mint: string, pool: string, sinceS: number, creator: string | null) {
  const sigs: SignatureInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < 3; page++) {
    const l = await rawRpc<SignatureInfo[]>("getSignaturesForAddress", [pool, { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) }]);
    useRpc("fitur");
    if (!l?.length) break;
    const fresh = l.filter((x) => (x.blockTime ?? 0) >= sinceS);
    sigs.push(...fresh);
    if (fresh.length < l.length || l.length < 1000) break;
    before = l[l.length - 1]!.signature;
  }
  const ok = sigs.filter((x) => !x.err);
  let buys = 0, sells = 0, buyQ = 0, sellQ = 0, creatorSold = false, read = 0, quote: string | null = null;
  const buyers = new Set<string>(), sellers = new Set<string>();
  for (const s of ok.slice(0, FITUR_FLOW_TXS)) {
    const tx = await rawRpc<RpcTransaction>("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
    useRpc("fitur");
    if (!tx?.meta || tx.meta.err) continue;
    const signers = tx.transaction.message.accountKeys.flatMap((k) => (typeof k !== "string" && k.signer ? [k.pubkey] : []));
    const d = ownerDeltas(tx, mint), who = signers.find((x) => Math.abs(d.get(x) ?? 0) > 0);
    const p = swapPrice(tx, mint);
    if (!who || !p) continue;
    read++;
    const amt = d.get(who)!, q = quote === null || p.quote === quote ? Math.abs(amt) * p.price : 0; // amounts in the pool's quote token (SOL for most)
    quote ??= p.quote;
    if (amt > 0) { buys++; buyers.add(who); buyQ += q; } else { sells++; sellers.add(who); sellQ += q; if (creator && who === creator) creatorSold = true; }
  }
  return { txs: sigs.length, txsOk: ok.length, more: sigs.length >= 3000, read, buys, sells, buyers: buyers.size, sellers: sellers.size, quote: quote === WSOL ? "SOL" : quote, buyQ: +buyQ.toFixed(4), sellQ: +sellQ.toFixed(4), creatorSold };
}
/** Starts the snapshots of one paper buy; never throws, never waits for the trade. */
function recordFeatures(o: { label: string; wallet: string; mint: string; key: string; buyPx: number; src: string; sp: number; hisUsd: number; hisFirstBuyS: number; entryMs: number }) {
  if (!FITUR_ON || !o.key) return;
  void (async () => {
    try {
      const cc = curveCache.get(o.mint), entryS = Math.floor(o.entryMs / 1000);
      const cv = cc ? await fiturCurve(cc.curve).catch(() => null) : null;
      const creator = cv?.creator ?? (await withTimeout(fiturLauncher(o.mint), 10_000).catch(() => null));
      let pool: string | null = cv && !cv.complete ? cc!.curve : null, lastS = entryS - 30;
      for (const t of FITUR_AT) {
        const wait = o.entryMs + t * 1000 - Date.now();
        if (wait > 0) await sleep(wait);
        const nowS = Math.floor(Date.now() / 1000);
        const [px, dex, holders] = await Promise.all([
          t === 0 ? Promise.resolve({ price: o.buyPx, src: o.src }) : withTimeout(latestPrice(o.mint), 15_000),
          fiturDex(o.mint),
          FITUR_HOLDERS_AT.has(t) ? withTimeout(holderCount(o.mint), 10_000) : Promise.resolve(undefined),
        ]);
        if (!pool && dex?.pool) pool = dex.pool;
        const deep = FITUR_FLOW_AT.has(t);
        const curve = cc && deep ? await fiturCurve(cc.curve).catch(() => null) : null;
        const flow = pool && deep ? await withTimeout(fiturFlow(o.mint, pool, lastS, creator), 25_000) : null, flowSec = nowS - lastS;
        if (deep) lastS = nowS;
        fiturWrite({
          key: o.key, label: o.label, mint: o.mint, name: names.get(o.mint) ?? "", t, at: new Date().toISOString(), lateMs: Date.now() - (o.entryMs + t * 1000),
          px: px?.price ?? null, rel: px?.price ? +(px.price / o.buyPx - 1).toFixed(4) : null, src: px?.src ?? null,
          ...(t === 0 ? { buyPx: o.buyPx, solUsd: o.sp, hisUsd: +o.hisUsd.toFixed(2), lagMs: o.entryMs - o.hisFirstBuyS * 1000, hourWib: Number(new Date(o.entryMs).toLocaleString("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false })), creator } : {}),
          holders: holders === undefined ? undefined : holders,
          onCurve: deep ? (curve ? !curve.complete : cc ? false : null) : undefined, curveQuote: deep ? curve?.realQuote ?? null : undefined,
          dex, pool, flow: deep ? flow : undefined, flowSec: deep ? flowSec : undefined,
        });
      }
    } catch (e) { console.error(`  fitur ${short(o.mint)}: ${(e as Error).message}`); }
  })();
}

/** Execution price of a swap in SOL per token, also for pools paired with another token. */
async function poolPrice(tx: RpcTransaction, mint: string): Promise<number | null> {
  const p = swapPrice(tx, mint), q = p ? await quoteInSol(p.quote) : null;
  return p && q ? p.price * q : null;
}

type Trade = StrategyTrade;
type Episode = StrategyEpisode;
const tradesOf = (tx: RpcTransaction, sig: string, w = W): Trade[] => tradesOfS(tx, sig, w);
const dumpTime = (ep: Episode, after: number): number | null => dumpTimeS(ep, after, EXIT_AT);

async function solUsd(): Promise<number> {
  const j = (await fetch(`https://api.dexscreener.com/latest/dex/tokens/${WSOL}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json())) as { pairs?: { quoteToken: { symbol: string }; baseToken: { address: string }; priceUsd: string; liquidity?: { usd?: number } }[] };
  const p = (j.pairs ?? []).filter((x) => x.baseToken.address === WSOL && /USDC|USDT/.test(x.quoteToken.symbol)).sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  if (!p) throw new Error("SOL price unavailable");
  return Number(p.priceUsd);
}

/**
 * For "noisy" wallets: famous traders whose address others put into thousands of failing transactions (measured 2026-12-20:
 * 135 per second, 99.7% failed). Their signature list is useless, so ask the RPC (Helius) for the successful ones only.
 * Costs about 100 credits per page: used for learning and catching up, not for every trade.
 */
async function okTxs(w: string, o: { pages: number; slot?: number; since?: number }): Promise<{ sig: string; tx: RpcTransaction }[]> {
  const out: { sig: string; tx: RpcTransaction }[] = [];
  let token: string | null = null;
  for (let p = 0; p < o.pages; p++) {
    const r: { data: RpcTransaction[]; paginationToken?: string | null } = await provider.rpc("getTransactionsForAddress", [w, {
      transactionDetails: "full", encoding: "jsonParsed", maxSupportedTransactionVersion: 1, limit: 100, sortOrder: "desc", commitment: "confirmed",
      filters: { status: "succeeded", ...(o.slot ? { slot: { gte: o.slot } } : {}), ...(o.since ? { blockTime: { gte: o.since } } : {}) }, ...(token ? { paginationToken: token } : {}),
    }]);
    useRpc("riwayat-tx-berhasil");
    for (const tx of r.data) { const sig = (tx as unknown as { transaction: { signatures?: string[] } }).transaction.signatures?.[0]; if (sig) out.push({ sig, tx }); }
    token = r.paginationToken ?? null;
    if (!token) break;
  }
  return out;
}

async function walletTrades(maxTx: number, w = W): Promise<Trade[]> {
  const sigs: SignatureInfo[] = [];
  let before: string | undefined;
  while (sigs.filter((s) => !s.err).length < maxTx * 1.3) {
    const b = await provider.getSignatures(w, { limit: 1000, ...(before ? { before } : {}) });
    sigs.push(...b);
    if (b.length < 1000) break;
    before = b[b.length - 1]!.signature;
  }
  const ok = sigs.filter((s) => !s.err).slice(0, maxTx);
  const out: Trade[] = [];
  let n = 0;
  for (const s of ok) {
    const tx = await provider.getTransaction(s.signature).catch(() => null);
    if (tx) out.push(...tradesOf(tx, s.signature, w));
    if (++n % 100 === 0) console.log(`   ${n}/${ok.length} tx caller…`);
  }
  return out;
}

// ---------- pricing over a token's history ----------
const sigCache = new Map<string, SignatureInfo[]>();
async function tokenSigsSince(mint: string, since: number): Promise<SignatureInfo[] | null> {
  if (sigCache.has(mint)) return sigCache.get(mint)!;
  const all: SignatureInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < 60; page++) {
    const b = await provider.getSignatures(mint, { limit: 1000, ...(before ? { before } : {}) });
    all.push(...b);
    if (b.length < 1000 || (b[b.length - 1]!.blockTime ?? 0) < since - 5) {
      const asc = all.reverse();
      sigCache.set(mint, asc);
      return asc;
    }
    before = b[b.length - 1]!.signature;
  }
  return null; // too much activity to page back
}
/** Price of the first real swap at or after time t (falls back to the last swap before t if the token went silent). */
async function priceAt(mint: string, sigs: SignatureInfo[], t: number, maxTries = 40): Promise<{ price: number; at: number } | null> {
  const start = sigs.findIndex((s) => (s.blockTime ?? 0) >= t);
  const order = start >= 0 ? [...sigs.slice(start), ...sigs.slice(0, start).reverse()] : [...sigs].reverse();
  let tries = 0;
  for (const s of order) {
    if (s.err) continue;
    if (++tries > maxTries) break; // many bot txs touch the mint without moving any balance
    useRpc("harga-swap-tx");
    const tx = await provider.getTransaction(s.signature).catch(() => null);
    const p = tx ? await poolPrice(tx, mint) : null;
    if (p) return { price: p, at: tx!.blockTime ?? 0 };
  }
  return null;
}
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
async function rawRpc<T>(method: string, params: unknown): Promise<T | null> {
  try {
    const r = await fetch(process.env.SOLANA_RPC_URL || "", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(6000) });
    await quotaLook(r);
    return ((await r.json()) as { result?: T }).result ?? null;
  } catch { return null; }
}
/** USD price of a token per UI unit of its raw amount: Jupiter, else the middle one of DexScreener's five biggest pools (a single pool can be nonsense). */
async function tokenUsd(mint: string): Promise<number | null> {
  try {
    const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${mint}`, { signal: AbortSignal.timeout(4000) });
    const p = ((await r.json()) as Record<string, { usdPrice?: number; scaledUiConfig?: { usdPricePrescaled?: number } } | undefined>)[mint];
    const v = Number(p?.scaledUiConfig?.usdPricePrescaled ?? p?.usdPrice); // some stock tokens show a scaled amount; we count raw amounts
    if (v > 0) return v;
  } catch { /* next source */ }
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
    const l = (((await r.json()) as { pairs?: { baseToken?: { address?: string }; priceUsd?: string; liquidity?: { usd?: number } }[] }).pairs ?? []).filter((x) => x.baseToken?.address === mint && Number(x.priceUsd) > 0);
    const v = median(l.sort((x, y) => (y.liquidity?.usd ?? 0) - (x.liquidity?.usd ?? 0)).slice(0, 5).map((x) => Number(x.priceUsd)));
    return v > 0 ? v : null;
  } catch { return null; }
}
/** SOL value of one unit of the token a pool is paired with. Kept 30 s; when no source answers, the last known value. */
const quoteSol = new Map<string, { v: number; at: number }>();
async function quoteInSol(quote: string): Promise<number | null> {
  if (quote === WSOL) return 1;
  const c = quoteSol.get(quote);
  if (c && Date.now() - c.at < 30_000) return c.v;
  const [usd, sol] = await Promise.all([QUOTES.has(quote) ? 1 : tokenUsd(quote), solUsd().catch(() => null)]);
  if (usd && sol) { const v = usd / sol; quoteSol.set(quote, { v, at: Date.now() }); return v; }
  return c?.v ?? null;
}
const mintDecimals = new Map<string, number>([[WSOL, 9]]);
async function decimalsOf(mint: string): Promise<number | null> {
  const c = mintDecimals.get(mint);
  if (c !== undefined) return c;
  const d = (await rawRpc<{ value?: { decimals?: number } }>("getTokenSupply", [mint]))?.value?.decimals;
  if (d !== undefined) mintDecimals.set(mint, d);
  return d ?? null;
}
/**
 * Spot price (SOL per token) read straight from the Pump.fun bonding-curve account:
 * virtual quote reserves / virtual token reserves, converted to SOL when the curve is paired with another token. Works even when the token is flooded with bot txs
 * that touch the mint without moving balances. null if the token is not on a live Pump.fun curve.
 */
const curveCache = new Map<string, { curve: string; decimals: number; quote?: string }>(); // mint -> bonding-curve account (found once, then 1 call per price)
async function readCurve(mint: string, curve: string, decimals: number, commitment: string): Promise<number | null | "notcurve"> {
  const bc = await rawRpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [curve, { encoding: "base64", commitment }]);
  if (bc?.value?.owner !== PUMP_PROGRAM) return "notcurve";
  const c = decodeCurve(Buffer.from(bc.value.data[0], "base64"));
  if (!c) return null;
  if (c.quote === mint) return "notcurve"; // the curve of ANOTHER token that is paired with this one (GPRO, 2026-12-24): its price is not ours
  curveCache.set(mint, { curve, decimals, quote: c.quote });
  if (c.complete || !c.tokenRaw || !c.quoteRaw) return null; // migrated: the curve no longer prices the token
  const [dec, inSol] = await Promise.all([decimalsOf(c.quote), quoteInSol(c.quote)]);
  return dec !== null && inSol ? (c.quoteRaw / 10 ** dec / (c.tokenRaw / 10 ** decimals)) * inSol : null;
}
async function curvePrice(mint: string, commitment = "confirmed"): Promise<number | null> {
  const c = curveCache.get(mint);
  if (c) { const p = await readCurve(mint, c.curve, c.decimals, commitment); return p === "notcurve" ? null : p; }
  const la = await rawRpc<{ value: { address: string; decimals: number }[] }>("getTokenLargestAccounts", [mint, { commitment }]);
  for (const acc of la?.value?.slice(0, 3) ?? []) {
    const ta = await rawRpc<{ value: { data: { parsed?: { info?: { owner?: string } } } } | null }>("getAccountInfo", [acc.address, { encoding: "jsonParsed", commitment }]);
    const owner = ta?.value?.data?.parsed?.info?.owner;
    if (!owner) continue;
    const p = await readCurve(mint, owner, acc.decimals, commitment);
    if (p === "notcurve") continue;
    return p;
  }
  return null;
}
/** Last price from DexScreener (SOL per token), used when neither the curve nor recent swaps give one. */
async function dexPrice(mint: string): Promise<number | null> {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
    const pairs = ((await r.json()) as { pairs?: { baseToken?: { address?: string }; quoteToken?: { symbol?: string }; priceNative?: string; priceUsd?: string; liquidity?: { usd?: number } }[] }).pairs ?? [];
    const p = pairs.filter((x) => x.baseToken?.address === mint && ["SOL", "USDC", "USDT"].includes(x.quoteToken?.symbol ?? "")).sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0]; // the biggest pool: small ones show stale prices
    if (p?.quoteToken?.symbol === "SOL") return Number(p.priceNative) > 0 ? Number(p.priceNative) : null;
    const usd = Number(p?.priceUsd) || (await tokenUsd(mint)), sol = usd ? await solUsd().catch(() => null) : null;
    return usd && sol ? usd / sol : null;
  } catch { return null; }
}
/** Current price: Pump.fun curve first, then the latest real swap (100 recent txs), then DexScreener. */
async function latestPrice(mint: string): Promise<{ price: number; at: number; src: string } | null> {
  const keep = <T extends { price: number; at: number }>(x: T) => { lastPx.set(mint, { price: x.price, at: Date.now() }); return x; };
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = Math.floor(Date.now() / 1000);
    const c = await curvePrice(mint, "processed");
    if (c) return keep({ price: c, at: now, src: "curve" });
    useRpc("harga-swap-sigs");
    const sigs = await provider.getSignatures(mint, { limit: 100 }).catch(() => []);
    const p = await priceAt(mint, [...sigs].reverse(), Number.MAX_SAFE_INTEGER, 15); // 15 txs: every call waits in the shared RPC queue
    if (p) return keep({ ...p, src: "swap" });
    const d = await dexPrice(mint);
    if (d) return keep({ price: d, at: now, src: "dexscreener" });
    await sleep(1500);
  }
  return null;
}
/** latestPrice, bounded in time: on timeout, the last price seen for this mint (marked), else null. */
async function priceOrLast(mint: string, ms: number): Promise<{ price: number; at: number; src: string } | null> {
  const p = await withTimeout(latestPrice(mint), ms);
  if (p) return p;
  const l = lastPx.get(mint);
  return l ? { price: l.price, at: Math.floor(l.at / 1000), src: `harga terakhir ${Math.round((Date.now() - l.at) / 1000)}s lalu (timeout)` } : null;
}
/** Caller's position at time t, and his peak before it. */
const pnl = (solIn: number, buyPx: number, sellPx: number) => pnlS(solIn, buyPx, sellPx, { fee: FEE, slip: SLIP, txCost: TX_COST });
const plan = (history: number[], delay = DELAY) => planS(history, delay, { exitAt: EXIT_AT, minHistory: MIN_HISTORY, lead: LEAD });

if (!existsSync("targets")) mkdirSync("targets");
const tag = `${W.slice(0, 4)}-${W.slice(-4)}`;
const exitRule = EXIT_AT > 0 ? `jual +${EXIT_AT}s setelah caller beli, atau segera saat caller jual` : `jual di (prediksi keluar − ${LEAD}s)`;
const rules = `$${USD}/trade, beli +${DELAY}s setelah caller, ${exitRule}${MODE === "live" && HOLDER_EXTRA > 0 ? ` (${holderTierTxt})` : ""}, fee ${(FEE * 100).toFixed(2)}% + slippage ${(SLIP * 100).toFixed(1)}% per sisi, biaya tx ${TX_COST} SOL`;

// =================== BACKTEST ===================
async function backtest(maxTx: number) {
  const sp = await solUsd();
  const solIn = USD / sp;
  console.log(`DEVNET BACKTEST caller ${W}\n${rules}\nDelay diuji: ${DELAYS.join(", ")} dtk\nSOL = $${sp.toFixed(2)} -> $${USD} = ${solIn.toFixed(4)} SOL\n1) Riwayat caller (${maxTx} tx)…`);
  const eps = episodes(await walletTrades(maxTx));
  console.log(`   ${eps.length} token dengan beli pertama di dalam sampel\n2) Simulasi…`);
  const holds = eps.filter((e) => e.exit !== null).map((e) => e.exit! - e.firstBuy);
  const pct = (q: number) => fmtDur([...holds].sort((a, b) => a - b)[Math.floor(q * (holds.length - 1))] ?? 0);
  const md: string[] = [];
  const summary: string[] = [];
  md.push(`# Devnet backtest: ikuti caller \`${W}\``, "", `Dibuat ${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC · **simulasi, tanpa uang sungguhan** · ${rules.replace(`beli +${DELAY}s`, `beli +${DELAYS.join("/")}s`)} · SOL $${sp.toFixed(2)}`, "");
  md.push(`Lama caller memegang (beli pertama → keluar total): median ${pct(0.5)} · 25% ${pct(0.25)} · 75% ${pct(0.75)} · ${holds.length} token`, "");
  const csv: string[] = ["delay_s,token,nama,beli_caller,hold_caller_s,prediksi_s,status,beli_kita,jual_kita,alasan_jual,harga_beli,harga_jual,pnl_sol,pnl_usd,oracle_pnl_usd"];
  const sections: string[] = [];
  for (const delay of DELAYS) {
    const rows: string[] = [];
    let traded = 0, wins = 0, totNet = 0, totOracle = 0, oracleN = 0, skipped = 0, learning = 0, noPrice = 0, byDump = 0;
    const pnls: number[] = [];
    for (const ep of eps) {
      // Only holds of tokens he had fully exited BEFORE this buy are known at that moment (no look-ahead).
      const known = eps.filter((e) => e.exit !== null && e.exit < ep.firstBuy).sort((a, b) => a.exit! - b.exit!).map((e) => e.exit! - e.firstBuy);
      const pl = plan(known, delay);
      const hold = ep.exit !== null ? ep.exit - ep.firstBuy : null;
      const nm = await tokenName(ep.mint);
      let line = `| ${nm ? esc(nm).replace(/\|/g, "/") + " " : ""}[${short(ep.mint)}](https://solscan.io/token/${ep.mint}) | ${hhmmss(ep.firstBuy)} | ${hold !== null ? fmtDur(hold) : "masih pegang"} | ${Number.isNaN(pl.predicted) ? "-" : fmtDur(pl.predicted)} |`;
      let csvRow = `${delay},${ep.mint},${nm},${hhmmss(ep.firstBuy)},${hold ?? ""},${Number.isNaN(pl.predicted) ? "" : Math.round(pl.predicted)},`;
      const wantOracle = EXIT_AT === 0 && hold !== null && hold - LEAD > delay + 5;
      const sigs = pl.status === "trade" || wantOracle ? await tokenSigsSince(ep.mint, ep.firstBuy) : null;
      // oracle: sell LEAD s before his real exit (impossible live; upper bound only)
      let oracleUsd: number | null = null;
      if (sigs && wantOracle) {
        const b = await priceAt(ep.mint, sigs, ep.firstBuy + delay), s = await priceAt(ep.mint, sigs, ep.exit! - LEAD);
        if (b && s) { oracleUsd = pnl(solIn, b.price, s.price).net * sp; totOracle += oracleUsd; oracleN++; }
      }
      if (pl.status === "belajar") { learning++; line += ` belajar (riwayat ${known.length}/${MIN_HISTORY}) | | | | |`; csvRow += "belajar,,,,,,,"; }
      else if (pl.status === "skip") { skipped++; line += ` skip: jual terencana +${Math.round(pl.sellOffset)}s ≤ beli +${delay}s | | | | |`; csvRow += "skip,,,,,,,"; }
      else if (((p) => p.peak > 0 && p.pos <= p.peak * 0.01)(positionAt(ep, ep.firstBuy + delay))) {
        skipped++; line += ` skip: caller sudah keluar sebelum +${delay}s | | | | |`; csvRow += "skip_caller_keluar,,,,,,,";
      }
      else if (!sigs) { noPrice++; line += ` tanpa harga (token terlalu ramai) | | | | |`; csvRow += "tanpa_harga,,,,,,,"; }
      else {
        const buyT = ep.firstBuy + delay;
        const planned = ep.firstBuy + pl.sellOffset;
        const dump = dumpTime(ep, buyT);
        const nowS = Math.floor(Date.now() / 1000);
        let sellT = planned, why = "rencana";
        if (dump !== null && dump + 1 < planned) { sellT = dump + 1; why = "caller jual"; }
        if (sellT > nowS) { sellT = nowS; why = "masih terbuka (harga sekarang)"; }
        const b = await priceAt(ep.mint, sigs, buyT), s = await priceAt(ep.mint, sigs, sellT);
        if (!b || !s) { noPrice++; line += ` tanpa harga | | | | |`; csvRow += "tanpa_harga,,,,,,,"; }
        else {
          const r = pnl(solIn, b.price, s.price);
          traded++; totNet += r.net; if (r.net > 0) wins++; pnls.push(r.net * sp); if (why === "caller jual") byDump++;
          line += ` trade | +${delay}s | +${Math.round(sellT - ep.firstBuy)}s (${why}) | ${((s.price / b.price - 1) * 100).toFixed(1)}% | **${(r.net * sp).toFixed(2)}** |`;
          csvRow += `trade,${hhmmss(buyT)},${hhmmss(sellT)},${why},${b.price},${s.price},${r.net.toFixed(6)},${(r.net * sp).toFixed(3)},`;
        }
      }
      line += ` ${oracleUsd !== null ? oracleUsd.toFixed(2) : "-"} |`;
      csvRow += oracleUsd !== null ? oracleUsd.toFixed(3) : "";
      rows.push(line); csv.push(csvRow);
      process.stdout.write(".");
    }
    const best = pnls.length ? Math.max(...pnls).toFixed(2) : "-", worst = pnls.length ? Math.min(...pnls).toFixed(2) : "-";
    summary.push(`| +${delay}s | ${traded} | ${wins}/${traded} | ${byDump} | **${(totNet * sp).toFixed(2)}** | ${traded ? ((totNet * sp) / traded).toFixed(2) : "-"} | ${best} / ${worst} | ${skipped + learning + noPrice} |${EXIT_AT === 0 ? ` ${totOracle.toFixed(2)} (${oracleN}) |` : ""}`);
    sections.push(`## Per token: beli +${delay}s`, `| Token | Caller beli | Caller pegang | Prediksi | Status | Kita beli | Kita jual | Harga | PnL USD | Oracle USD |`, "|---|---|---|---|---|---|---|---|---|---|", ...rows, "");
  }
  md.push("## Ringkasan", `| Beli setelah caller | Trade | Menang | Keluar karena caller jual | Total PnL USD | Rata-rata/trade | Terbaik / terburuk | Tidak trade |${EXIT_AT === 0 ? " Oracle USD |" : ""}`, `|---|---|---|---|---|---|---|---|${EXIT_AT === 0 ? "---|" : ""}`, ...summary, "");
  md.push(...sections);
  md.push("> Harga = harga eksekusi swap nyata terdekat di token (sisi pool). Fill sungguhan bisa lebih buruk (kompetisi bot, priority fee, Jito tip). SOL/USD memakai harga saat ini.");
  const suffix = EXIT_AT > 0 ? `-exit${EXIT_AT}` : "";
  writeFileSync(`targets/paper-${tag}-backtest${suffix}.md`, md.join("\n") + "\n");
  writeFileSync(`targets/paper-${tag}-backtest${suffix}.csv`, csv.join("\n") + "\n");
  console.log("\n\n" + md.slice(2, 9 + summary.length).join("\n"));
  console.log(`\nLaporan: targets/paper-${tag}-backtest${suffix}.md (+ .csv)`);
}

// =================== LIVE (multi-target) ===================
interface PaperPos { tokens: number; solIn: number; buyPx: number; buySp: number }
/** "Cicil proporsional" variant: same ideal fills, but sells the same share of our position as the caller sells of his. */
interface Cicil { total: number; left: number; solIn: number; out: number; sells: number; pending: number; done: boolean; logged: boolean; seen: Set<string>; steps: string[]; /** what is recorded so far, and the sells still running (for a restart) */ snap: CicilSnap; todo: CicilTodo[] }
interface Live { /** ms: our paper buy, and the current planned sell time (for the Telegram clock lines) */ entryMs?: number; sellAt?: number; pos: number; peak: number; firstBuy: number; ourEntry: number | null; peakSinceEntry: number; paper: PaperPos | null; sellTimer: NodeJS.Timeout | null; closed: boolean; holdRecorded: boolean; extended: boolean; /** realistic-model buy (resolves after the network delay) */ real?: Promise<RealBuy>; cicil?: Cicil; /** his last buy of this token (unix s) */ lastBuy?: number; /** ideal PnL in USD once the ideal position is closed (for the cicil comparison) */ idealPnl?: number;
  /** For a restart: his buy that opened the position, his txs already counted in pos, why we are selling / why extended, and what the realistic model recorded. */
  buySig?: string; applied: Set<string>; sellWhy?: string; extWhy?: string; realRes?: RealBuy; realDone?: boolean; restored?: boolean;
  /** Saringan: passed or rejected */
  verdict?: Promise<{ verdict: Verdict; why: string }> }
interface Target {
  w: string; tag: string; label: string; file: string;
  history: number[]; sizes: number[]; minUsd: number;
  state: Map<string, Live>; txs: TxFetcher<RpcTransaction>; lastSig: string | undefined;
  /** mint -> time (unix s) of his latest sell we saw: a buy read later but made before it is not followed */
  soldAt: Map<string, number>;
  /** History learned: only then are his buys followed. Until then trades of unknown tokens wait in backlog. */
  ready: boolean; backlog: Trade[];
  /** txs read while learning: already part of the state */
  boot: Set<string>;
  /** Not in the target list any more: only its open positions are finished. */
  drain: boolean;
  /** Address flooded by other people's transactions: followed by his balance (AccountWatch) instead of the log streams. */
  noisy: boolean;
  /** noisy: everything up to this slot has been looked at */
  lastSlot: number;
  realized: number; n: number; wins: number;
  /** realistic model: its CSV and running totals */
  rfile: string; rRealized: number; rN: number; rWins: number;
  /** cicil-proporsional variant: its CSV and running totals */
  cfile: string; cRealized: number; cN: number; cWins: number;
}
/** Which paper record: ideal (main), realistis (network problems), cicil (proportional partial sells). */
type Variant = "ideal" | "real" | "cicil";
const VARIANTS: Variant[] = ["ideal", "real", "cicil"];
const LIVE_HEADER = "waktu,token,nama,aksi,alasan,harga_sol,sol,usd,pnl_usd";

/** Targets: PAPER_WALLETS="addr[:label],addr[:label]" or targets/paper-targets.txt ("addr label" per line, # = comment) or PAPER_WALLET. */
function liveTargets(): { w: string; label: string }[] {
  const out: { w: string; label: string }[] = [];
  const add = (w: string, label?: string) => {
    w = w.trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w) || out.some((x) => x.w === w)) return;
    out.push({ w, label: (label ?? "").trim() || w.slice(0, 4) });
  };
  if (process.env.PAPER_WALLETS) for (const e of process.env.PAPER_WALLETS.split(",")) { const [w, l] = e.split(":"); add(w ?? "", l); }
  else if (existsSync(TARGETS_FILE)) {
    for (const line of readFileSync(TARGETS_FILE, "utf8").split(/\r?\n/)) {
      const t = line.replace(/#.*/, "").trim();
      if (!t) continue;
      const [w, ...rest] = t.split(/\s+/);
      add(w ?? "", rest.join(" "));
    }
  }
  if (!out.length) add(W);
  return out;
}

/** CSV file of a target's live paper trades (same naming as initTarget). */
// rank mode reads the files of the running live rule (4-minute exit) unless PAPER_EXIT_AT_SEC says otherwise
const FILE_EXIT = MODE === "rank" ? Number(process.env.PAPER_EXIT_AT_SEC ?? 240) : EXIT_AT;
const liveFile = (w: string, v: Variant = "ideal") => `targets/paper-${w.slice(0, 4)}-${w.slice(-4)}-live${FILE_EXIT > 0 ? `-exit${FILE_EXIT}` : ""}${v === "ideal" ? "" : `-${v}`}.csv`;
/** Local calendar day "YYYY-MM-DD" of a time (the PC's time zone). */
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Daily tier ranking of the targets from their live CSVs: closed paper trades whose SELL fell on that local day.
 * Tier by return on the money put in: A ≥ +10%, B 0..+10%, C −10..0%, D < −10%.
 */
function dailyRanking(list: { w: string; label: string }[], day: string, v: Variant = "ideal"): { text: string; html: string } {
  const rows = list.map(({ w, label }) => {
    const r = { label, n: 0, wins: 0, pnl: 0, cost: 0, plan: 0, planN: 0, caller: 0, callerN: 0, best: -Infinity, worst: Infinity };
    const file = liveFile(w, v);
    if (!existsSync(file)) return r;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/).slice(1)) {
      const c = line.split(","); // the reason column can itself contain commas: locate the fixed columns from both ends
      const ai = c.findIndex((x, i) => i >= 2 && (x === "BUY" || x === "SELL"));
      if (ai < 0 || c[ai] !== "SELL" || c.length < ai + 5) continue;
      const t = new Date(c[0] ?? "");
      if (Number.isNaN(t.getTime()) || localDay(t) !== day) continue;
      const pnl = Number(c[c.length - 1]), usdOut = Number(c[c.length - 2]);
      if (!Number.isFinite(pnl)) continue;
      const why = c.slice(ai + 1, c.length - 4).join(",");
      r.n++; r.pnl += pnl; r.cost += USD; if (pnl > 0) r.wins++;
      r.best = Math.max(r.best, pnl); r.worst = Math.min(r.worst, pnl);
      if (why.startsWith("caller")) { r.caller += pnl; r.callerN++; } else { r.plan += pnl; r.planN++; }
    }
    return r;
  });
  const roi = (r: (typeof rows)[number]) => (r.cost > 0 ? (r.pnl / r.cost) * 100 : 0);
  const tier = (r: (typeof rows)[number]) => (!r.n ? "–" : roi(r) >= 10 ? "A" : roi(r) >= 0 ? "B" : roi(r) >= -10 ? "C" : "D");
  const icon: Record<string, string> = { A: "🟢", B: "🟡", C: "🟠", D: "🔴", "–": "⚪" };
  const sorted = [...rows].sort((a, b) => (b.n ? 1 : 0) - (a.n ? 1 : 0) || b.pnl - a.pnl);
  const sgn = (x: number) => `${x >= 0 ? "+" : "−"}$${Math.abs(x).toFixed(2)}`;
  const tot = rows.reduce((a, r) => a + r.pnl, 0), totN = rows.reduce((a, r) => a + r.n, 0);
  const lines = sorted.map((r, i) => r.n
    ? { t: `${i + 1}. [${r.label}] Tier ${tier(r)} · ${sgn(r.pnl)} (${roi(r).toFixed(1)}%) · ${r.wins}/${r.n} menang · terbaik ${sgn(r.best)} / terburuk ${sgn(r.worst)} · jual otomatis ${sgn(r.plan)} (${r.planN}x) · ikut caller jual ${sgn(r.caller)} (${r.callerN}x)`,
        h: `${icon[tier(r)]} <b>${i + 1}. [${esc(r.label)}] Tier ${tier(r)}</b> · <b>${sgn(r.pnl)}</b> (${roi(r).toFixed(1)}%)\n   ${r.wins}/${r.n} menang · terbaik ${sgn(r.best)} / terburuk ${sgn(r.worst)}\n   jual otomatis ${sgn(r.plan)} (${r.planN}x) · ikut caller jual ${sgn(r.caller)} (${r.callerN}x)` }
    : { t: `${i + 1}. [${r.label}] – tidak ada trade`, h: `⚪ ${i + 1}. [${esc(r.label)}] – tidak ada trade` });
  const head = `RANKING HARIAN ${day} · ${v === "real" ? "REALISTIS 🧪" : v === "cicil" ? "CICIL PROPORSIONAL 🪜" : "IDEAL"} (devnet, $${USD}/trade)`, foot = `Total: ${sgn(tot)} dari ${totN} trade · Tier: A ≥ +10% · B 0..+10% · C −10..0% · D < −10%`;
  return { text: [head, ...lines.map((l) => l.t), foot].join("\n"), html: [`🏆 <b>${head}</b>`, ...lines.map((l) => l.h), `<i>${esc(foot)}</i>`].join("\n") };
}

async function makeTarget(w: string, label: string, drain = false): Promise<Target> {
  const tag = `${w.slice(0, 4)}-${w.slice(-4)}`;
  const T: Target = {
    w, tag, label,
    file: liveFile(w),
    history: [], ready: false, backlog: [], boot: new Set(), drain, noisy: false, lastSlot: 0,
    sizes: [], minUsd: MIN_FIXED ?? 50,
    state: new Map(), soldAt: new Map(), lastSig: undefined,
    txs: new TxFetcher((sig) => { useRpc(`tx-${label}`); return provider.getTransaction(sig); }, {
      onFail: (sig, i) => console.log(`[${label}] [peringatan] transaksi ${short(sig)} ${i.final ? "GAGAL dibaca, menyerah" : "belum bisa dibaca, dicoba lagi"} (${i.tries}x): ${i.reason.slice(0, 120)}`),
      onRecover: (sig, i) => console.log(`[${label}] transaksi ${short(sig)} terbaca setelah ${i.tries}x coba (${(i.ms / 1000).toFixed(1)}s)`),
    }),
    realized: 0, n: 0, wins: 0,
    rfile: liveFile(w, "real"), rRealized: 0, rN: 0, rWins: 0,
    cfile: liveFile(w, "cicil"), cRealized: 0, cN: 0, cWins: 0,
  };
  if (!existsSync(T.file)) appendFileSync(T.file, LIVE_HEADER + "\n");
  if (!existsSync(T.rfile)) appendFileSync(T.rfile, LIVE_HEADER + "\n");
  if (!existsSync(T.cfile)) appendFileSync(T.cfile, LIVE_HEADER + "\n");
  // Taken before the history is read: everything after it reaches the poll, so no trade falls in between.
  const first = await provider.getSignatures(w, { limit: 100 });
  T.lastSig = first[0]?.signature;
  T.lastSlot = first[0]?.slot ?? 0;
  T.noisy = first.length >= 100 && first.filter((s) => s.err).length >= 80;
  if (T.noisy) console.log(`[${label}] alamat dibanjiri transaksi orang lain (${first.filter((s) => s.err).length} dari 100 gagal) → diikuti lewat perubahan saldonya`);
  return T;
}
/** Learns his history (about 2 minutes). Tokens we hold from before a restart keep their live state. */
async function learnTarget(T: Target, sp0: number) {
  console.log(`\n[${T.label}] ${T.w}\n   belajar dari riwayat (${T.noisy ? "transaksi berhasil saja" : "600 tx"})…`);
  const trades = T.noisy ? (await okTxs(T.w, { pages: NOISY_PAGES })).flatMap(({ sig, tx }) => tradesOf(tx, sig, T.w)) : await walletTrades(600, T.w);
  for (const t of trades) T.boot.add(t.sig);
  const boot = episodes(trades);
  T.history.unshift(...boot.filter((e) => e.exit !== null && !T.state.has(e.mint)).sort((a, b) => a.exit! - b.exit!).map((e) => e.exit! - e.firstBuy));
  for (const ep of boot) {
    const f = ep.trades[0];
    if (f && f.pre === 0) T.sizes.push(Math.max(0, -f.stable) + Math.max(0, -f.sol) * sp0);
    // tokens already in his history are not "new": a later buy there must not trigger a paper buy
    let pos = 0, peak = 0, lastBuy = 0;
    for (const tr of ep.trades) { pos += tr.v; peak = Math.max(peak, pos); if (tr.v > 0) lastBuy = Math.max(lastBuy, tr.t); }
    if (T.state.has(ep.mint)) continue;
    T.state.set(ep.mint, { applied: new Set(), pos, peak, firstBuy: ep.firstBuy, ourEntry: null, peakSinceEntry: 0, paper: null, sellTimer: null, closed: true, holdRecorded: true, extended: false, lastBuy });
  }
  updateMin(T);
  const real = T.sizes.filter((x) => x >= 5);
  console.log(`   ${T.history.length} hold · median ${fmtDur(median(T.history.slice(-20)))} · minimal beli $${T.minUsd.toFixed(0)} ${MIN_FIXED !== null ? "(tetap)" : `(otomatis ${Math.round(MIN_AUTO_PCT * 100)}% dari median $${median(real).toFixed(0)}, ${real.length} token)`}`);
}
function updateMin(T: Target) {
  if (MIN_FIXED !== null) return;
  const real = T.sizes.filter((x) => x >= 5).slice(-30); // ignore dust/bait and token-to-token swaps
  if (real.length >= 3) T.minUsd = median(real) * MIN_AUTO_PCT;
}

async function live(minutes: number) {
  const sp0 = await solUsd();
  const list = liveTargets();
  console.log(`DEVNET LIVE · ${list.length} target\n${rules}\n${realRules}\nCICIL: dicatat berdampingan · tiap caller jual X% posisinya, kita jual X% sisa kita (≥ 90% = semua) · sisa dijual saat jual otomatis (240 dtk + holder)\nSARINGAN: dicatat berdampingan · lolos jika ${filterRules}\nSOL = $${sp0.toFixed(2)}${tg ? " · alert Telegram aktif" : ""}\naturan: token yang pernah dia beli diikuti lagi hanya jika dia tidak membelinya dalam ${+(REBUY_SEC / 3600).toFixed(2)} jam terakhir (dan kita tidak sedang pegang / membelinya < ${+(REBUY_SEC / 3600).toFixed(2)} jam lalu, termasuk lewat target lain)`);
  const startedMs = Date.now();
  const saved = loadPositions(POSITIONS_FILE), control = loadControl(CONTROL_FILE);
  const targets: Target[] = [];
  for (const x of list) targets.push(await makeTarget(x.w, x.label));
  for (const p of saved.positions) if (!targets.some((T) => T.w === p.wallet)) targets.push(await makeTarget(p.wallet, p.label, true));
  const followed = () => targets.filter((T) => !T.drain);
  const byWallet = new Map(targets.map((T) => [T.w, T]));
  /** mint -> label of the target whose buy we followed (one paper position per token across all targets) */
  const owned = new Map<string, { label: string; at: number }>();
  /** True while we hold (or are about to buy) a paper position of this state. */
  const busy = (s: Live | undefined) => !!s && (s.paper ? !s.closed || (!!s.cicil && !s.cicil.done) : !s.closed && Date.now() / 1000 - s.firstBuy < 60);
  /** A token he already has a state for is a new signal again once his last buy is REBUY_SEC old and we hold nothing. */
  const canReopen = (s: Live, ts: number) => !busy(s) && ts - (s.lastBuy ?? s.firstBuy) >= REBUY_SEC;
  /** Every open position, as far as it is recorded in the goal and the CSVs. Written after each change. */
  const restoring = new Set(saved.positions);
  const persist = () => {
    const out: SavedPosition[] = [...restoring];
    for (const T of targets) for (const [mint, st] of T.state) if (st.paper) { const p = toSaved(T.w, T.label, mint, names.get(mint) ?? "", st, lastPx.get(mint) ?? null); if (p) out.push(p); }
    try { savePositions(POSITIONS_FILE, out); } catch (e) { console.log(`[peringatan] posisi gagal disimpan: ${(e as Error).message}`); }
  };
  let realized = 0, n = 0, wins = 0;
  let rRealized = 0, rN = 0, rWins = 0;
  let cRealized = 0, cN = 0, cWins = 0;
  /** Adds one closed trade to the persistent goal; announces the first time a variant reaches it. */
  const goalAdd = (v: "ideal" | "real" | "cicil", pnl: number) => {
    if (v === "ideal") { goal.ideal += pnl; goal.n++; if (pnl > 0) goal.wins++; }
    else if (v === "real") { goal.real += pnl; goal.rN++; }
    else { goal.cicil += pnl; goal.cN++; }
    const hit = (k: "reachedIdeal" | "reachedReal", val: number, nm: string) => {
      if (goal[k] || val < goal.goalUsd) return;
      goal[k] = new Date().toISOString();
      say(`🎉 TARGET $${goal.goalUsd} TERCAPAI (${nm}): ${usdSigned(val)} sejak ${goal.since.slice(0, 16)}`,
        `🎉 <b>TARGET $${goal.goalUsd} TERCAPAI · ${nm.toUpperCase()}</b>\n💰 ${usdSigned(val)} dari ${goal.n} trade\n📅 Sejak ${esc(goal.since.slice(0, 16).replace("T", " "))} UTC\n${goalLine()}\n<i>Ketik /target reset untuk mulai target baru.</i>`);
    };
    hit("reachedIdeal", goal.ideal, "ideal"); hit("reachedReal", goal.real, "realistis");
    try { saveGoal(); } catch (e) { console.log(`[target] gagal simpan: ${(e as Error).message}`); }
  };

  /**
   * Books one closed trade: goal first (the sum and the mark that it is in there are one atomic write), then the CSV row.
   * If the process died in between, the sell is done again after the restart; the mark and the CSV check keep it from counting twice.
   */
  const book = (T: Target, v: "ideal" | "real" | "cicil", file: string, st: Live, mint: string, pnl: number, row: () => void) => {
    const k = `${v}:${st.buySig ?? st.entryMs}:${mint}`;
    goal.counted ??= [];
    if (!goal.counted.includes(k)) { goal.counted.push(k); goal.counted.splice(0, goal.counted.length - 120); goalAdd(v, pnl); }
    if (st.buySig) filterWrite({ time: new Date().toISOString(), label: T.label, wallet: T.w, mint, name: names.get(mint) ?? "", key: st.buySig, kind: v, value: pnl.toFixed(4) });
    const there = st.restored && readFileSync(file, "utf8").split("\n").some((l) => { const c = l.split(","); return c[1] === mint && c.slice(2).includes("SELL") && Date.parse(c[0] ?? "") >= (st.entryMs ?? 0); });
    if (!there) row();
  };

  const say = (text: string, html?: string) => { console.log(text); tg?.broadcast(html ?? text); };
  const pre = (T: Target) => `[${T.label}]`;
  const tpre = (T: Target) => `<b>[${esc(T.label)}]</b>`;
  const rlog = (T: Target, mint: string, action: string, why: string, price: number, sol: number, usd: number, pnlUsd: number | "") =>
    appendFileSync(T.rfile, `${new Date().toISOString()},${mint},${names.get(mint) ?? ""},${action},${why},${price},${sol.toFixed(6)},${usd.toFixed(3)},${pnlUsd === "" ? "" : pnlUsd.toFixed(3)}\n`);
  const clog = (T: Target, mint: string, action: string, why: string, price: number, sol: number, usd: number, pnlUsd: number | "") =>
    appendFileSync(T.cfile, `${new Date().toISOString()},${mint},${names.get(mint) ?? ""},${action},${why},${price},${sol.toFixed(6)},${usd.toFixed(3)},${pnlUsd === "" ? "" : pnlUsd.toFixed(3)}\n`);
  const log = (T: Target, mint: string, action: string, why: string, price: number, sol: number, usd: number, pnlUsd: number | "") =>
    appendFileSync(T.file, `${new Date().toISOString()},${mint},${names.get(mint) ?? ""},${action},${why},${price},${sol.toFixed(6)},${usd.toFixed(3)},${pnlUsd === "" ? "" : pnlUsd.toFixed(3)}\n`);

  /**
   * Price right after the target's last Pump.fun trade, from the TradeEvent (virtual reserves).
   * The RPC node can lag a fraction of a second at "processed", so a fresh event price bounds our fill:
   * we cannot buy cheaper than right after his buy, nor sell higher than right after his sell.
   */
  const evPx = new Map<string, { vQuote: number; vTok: number; at: number }>();
  const freshHint = (mint: string, ref: number) => {
    const h = evPx.get(mint);
    if (!h || Date.now() - h.at >= 3000) return null;
    const q = curveCache.get(mint)?.quote, tok = h.vTok / 1e6; // Pump.fun tokens: 6 decimals
    if (!q) { const px = h.vQuote / 1e9 / tok; return px > ref / 3 && px < ref * 3 ? px : null; } // pair unknown: only usable if it fits SOL
    const dec = mintDecimals.get(q), inSol = q === WSOL ? 1 : quoteSol.get(q)?.v;
    return dec !== undefined && inSol ? (h.vQuote / 10 ** dec / tok) * inSol : null;
  };
  // ---- dry run: the same decisions as the realistic variant, with the real order simulated on the network ----
  /** JSON-RPC outside the shared queue (dry run, mainnet): must not wait behind detection traffic. Throws on an error answer. */
  const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
  const rpcUrls = [process.env.SOLANA_RPC_URL || PUBLIC_RPC, ...(process.env.SOLANA_RPC_FALLBACK_URL ?? "").split(",").map((x) => x.trim()).filter(Boolean)];
  if (!process.env.SOLANA_RPC_FALLBACK_URL && !rpcUrls.includes(PUBLIC_RPC)) rpcUrls.push(PUBLIC_RPC); // cadangan terakhir: pelan, tapi bisa menjual
  /** Primary RPC first; if its quota is gone or it is down, the same call goes to the next one (see rpc-failover.ts). */
  const failoverRpc = makeFailoverRpc({ urls: rpcUrls, timeoutMs: 6000, onQuotaHit: () => quotaHit(), onSwitch: (a, b, why) => console.log(`[rpc] pindah ${a} → ${b}: ${why}`) });
  const ownRpc = (tag: string) => async <R,>(method: string, params: unknown[]): Promise<R> => { useRpc(tag); return failoverRpc<R>(method, params); };
  const dry = process.env.PAPER_DRYRUN === "0" ? null : new DryRunner({
    rpc: ownRpc("uji-kering"),
    slippageBps: Math.round(REAL.slipTol * 1e4), priorityLamports: Math.round(REAL.prio * 1e9), landBuyMs: REAL.latBuy, landSellMs: REAL.latSell, sellWindowMs: DRY_SELL_SEC * 1000,
  });
  const dryBuys = new Map<string, Promise<DryResult>>(); // by the caller's buy signature
  const dryBase = (T: Target, mint: string, key: string) => ({ time: new Date().toISOString(), wallet: T.w, label: T.label, mint, name: names.get(mint) ?? "", key });
  const dryPxOf = (sol: number, tokensRaw: bigint, decimals: number) => sol / (Number(tokensRaw) / 10 ** decimals);
  const dryBuy = (T: Target, mint: string, key: string, solIn: number, sp: number, paperPx: number) => {
    if (!dry) return;
    dryBuys.set(key, dry.buy(mint, solIn).then((r) => {
      const ok = r.status === "ok";
      dryWrite({ ...dryBase(T, mint, key), action: "BUY", status: r.status, why: ok ? "" : r.why, sol: solIn, tokensRaw: ok ? r.tokensRaw : "", feeSol: r.feeSol, rentSol: ok ? r.rentSol : "", route: ok ? r.route : "", tries: r.tries, solUsd: sp, paperPx, dryPx: ok ? dryPxOf(solIn, r.tokensRaw, r.decimals) : "", pnlUsd: "" });
      console.log(`${pre(T)} uji kering beli ${label(mint)}: ${ok ? `LOLOS lewat ${r.route} · order disusun ${r.buildMs} ms` : `${r.status === "fail" ? "GAGAL" : "tidak teruji"} (${r.why})`}`);
      return r;
    }));
  };
  const drySells = new Set<string>();
  /** Simulates the sell of what the simulated buy received. Also works for a buy made before a restart (read from the file). */
  const drySell = async (T: Target, mint: string, key: string, sp: number, paperPx: number): Promise<{ text: string; html: string } | null> => {
    if (!dry || !key || drySells.has(key)) return null;
    drySells.add(key);
    const mem = dryBuys.get(key); dryBuys.delete(key);
    let b = mem ? await mem : null;
    if (!b) {
      const rows = dryRows().filter((r) => r["key"] === key), r = rows.find((x) => x["action"] === "BUY");
      if (!r || rows.some((x) => x["action"] === "SELL")) return null;
      b = r["status"] === "ok"
        ? { status: "ok", tokensRaw: BigInt(r["tokensRaw"]!), decimals: 6, sol: Number(r["sol"]), feeSol: Number(r["feeSol"]), rentSol: Number(r["rentSol"]), route: r["route"]!, buildMs: 0, tries: 1 }
        : { status: r["status"] as "fail" | "untested", why: r["why"]!, feeSol: Number(r["feeSol"]), tries: 1 };
    }
    const row = (x: Record<string, string | number | bigint>) => dryWrite({ ...dryBase(T, mint, key), action: "SELL", solUsd: sp, paperPx, ...x });
    const out = (txt: string) => ({ text: `uji kering: ${txt}`, html: `🧾 <b>Uji kering:</b> ${esc(txt)}` });
    if (b.status === "untested") { row({ status: "untested", why: `beli: ${b.why}` }); return out(`tidak teruji (${b.why})`); }
    if (b.status !== "ok") { const pnl = -b.feeSol * sp; row({ status: "nobuy", why: b.why, feeSol: b.feeSol, pnlUsd: pnl }); return out(`beli GAGAL (${b.why}) · PnL ${usdSigned(pnl)}`); }
    const s = await dry.sell(mint, b.tokensRaw);
    if (s.status === "untested") { row({ status: "untested", why: `jual: ${s.why}` }); return out(`beli lolos, jual tidak teruji (${s.why})`); }
    const solOut = s.status === "ok" ? s.sol : 0; // a position that cannot be sold counts as a full loss
    const pnl = (solOut - b.sol - b.feeSol - s.feeSol) * sp;
    const lateS = s.status === "ok" ? Math.round((s.waitMs ?? 0) / 1000) : 0, late = lateS >= 3 ? `baru bisa dijual setelah ${lateS} dtk` : "";
    row({ status: s.status, why: s.status === "ok" ? late : s.why, sol: solOut, tokensRaw: b.tokensRaw, feeSol: s.feeSol, route: s.status === "ok" ? s.route : "", tries: s.tries, dryPx: s.status === "ok" ? dryPxOf(solOut, s.tokensRaw, s.decimals) : "", pnlUsd: pnl });
    return out(s.status === "ok" ? `beli & jual lolos${late ? ` (${late}, ${s.tries}x coba)` : s.tries > 1 ? ` (jual ${s.tries}x coba)` : ""} · PnL ${usdSigned(pnl)}` : `beli lolos, jual GAGAL ${DRY_SELL_SEC} dtk (${s.why}) · dihitung rugi penuh ${usdSigned(pnl)}`);
  };
  // ---- MAINNET: real swaps with the bot's own wallet, only while switched on (see MAINNET at the top) ----
  let mainErr = "";
  const modeDecision = tradingMode();
  // With LIVE_PASSWORD in .env the user can go live from Telegram: the wallet is opened, but real buying needs the password.
  const liveLock = new LiveLock(process.env.LIVE_PASSWORD);
  const liveAllowed = !liveLock.problem && (modeDecision.mode === "live" || liveLock.ready);
  if (liveLock.problem) console.log(`[mode] ${liveLock.problem}: uang asli dikunci`);
  console.log(`[mode] ${modeDecision.mode === "live" ? "UANG ASLI diizinkan" : "SIMULASI"} · ${modeDecision.why}${liveLock.ready ? " · uang asli bisa dinyalakan di Telegram dengan password" : ""}`);
  const mainWallet = (() => {
    if (!liveAllowed) { mainErr = liveLock.problem ?? "mode simulasi. Untuk bisa ganti ke uang asli dari Telegram, isi LIVE_PASSWORD di .env VPS lalu restart bot"; return null; }
    if (!existsSync(MAINNET.walletFile)) { mainErr = "dompet belum dibuat (di VPS: sudo bash setup-vps.sh dompet)"; return null; }
    try { return loadWallet(MAINNET.walletFile); } catch (e) { mainErr = (e as Error).message; return null; }
  })();
  const main = mainWallet ? new MainnetTrader({ rpc: ownRpc("mainnet"), wallet: mainWallet, slippageBps: Math.round(REAL.slipTol * 1e4), priorityLamports: Math.round(REAL.prio * 1e9), sellWindowMs: MAINNET.sellWindowSec * 1000 }) : null;
  const mBook = main ? new MainnetBook(MAIN_FILE, { usd: MAINNET.usd, dailyLossUsd: MAINNET.dailyLossUsd, maxOpen: MAINNET.maxOpen, reserveSol: MAINNET.reserveSol, goalUsd: MAINNET.goalUsd }) : null;
  if (mBook) for (const p of mBook.data.positions) if (p.state !== "open") mBook.update(p.key, (x) => { x.state = "open"; }); // cut off by the restart: the sell reads the wallet first
  console.log(main ? `[mainnet] dompet ${main.address} · hanya ${[...MAINNET.labels].join(", ")} · $${MAINNET.usd}/trade · batas rugi $${MAINNET.dailyLossUsd}/hari · maks ${MAINNET.maxOpen} posisi · MATI sampai /mainnetlanjut` : `[mainnet] tidak aktif: ${mainErr}`);
  // ---- heartbeat for the web dashboard (read-only there): targets/paper-status.json every 15 s ----
  const beat = () => { try { writeJsonAtomic("targets/paper-status.json", { at: new Date().toISOString(), mode: mBook?.enabled ? "live" : modeDecision.mode, stopped: control.stopped, mainnetEnabled: !!mBook?.enabled, mainnetOpen: mBook?.data.positions.length ?? 0, quotaPct: quota.usage?.usedPct ?? null, quotaExhausted: quota.exhausted, targets: liveTargets().map((x) => x.label) }); } catch { /* the dashboard just shows "no signal" */ } };
  beat(); setInterval(beat, 15_000).unref();
  /**
   * Live price of the real positions for the dashboard (targets/mainnet-live.json): read from the curve every 2 s
   * (DexScreener only when the token has left the curve), kept 30 min after the position closes.
   */
  type LiveTok = { key: string; mint: string; name: string; entryT: number; entryPx: number | null; entryMc: number | null; supply: number | null; closedAt: number | null; src: string; pts: [number, number, number | null][] };
  const live = new Map<string, LiveTok>();
  let liveBusy = false, liveTick = 0;
  const supplyOf = async (mint: string) => {
    if (!supplies.has(mint)) { const v = (await rawRpc<{ value?: { uiAmount?: number } }>("getTokenSupply", [mint]).catch(() => null))?.value?.uiAmount; if (v) supplies.set(mint, v); }
    return supplies.get(mint) ?? null;
  };
  const liveWrite = () => {
    try {
      const tmp = "targets/mainnet-live.json.tmp";
      writeFileSync(tmp, JSON.stringify({ updated: Date.now(), tokens: Object.fromEntries([...live].map(([k, v]) => [k, v])) }), { mode: 0o644 });
      renameSync(tmp, "targets/mainnet-live.json");
    } catch (e) { console.log(`[mainnet] harga live gagal disimpan: ${(e as Error).message}`); }
  };
  const liveSample = async () => {
    if (liveBusy || !live.size) return;
    liveBusy = true; liveTick++;
    try {
      const now = Date.now(), sp = (await withTimeout(solUsd(), 3000)) ?? sp0;
      for (const [k, v] of live) {
        if (!mBook?.get(k) && v.closedAt === null) v.closedAt = now;
        if (v.closedAt !== null && now - v.closedAt > 30 * 60_000) { live.delete(k); continue; }
        if (v.closedAt !== null && now - v.closedAt > 5 * 60_000 && liveTick % 5) continue; // after the sell: every 10 s for a while
        let px = await withTimeout(curvePrice(v.mint, "processed"), 1800), src = "curve";
        if (!px && liveTick % 3 === 0) { px = await withTimeout(dexPrice(v.mint), 4000); src = "dexscreener"; }
        if (!px) continue;
        const sup = v.supply ?? (v.supply = await supplyOf(v.mint));
        v.src = src; v.pts.push([now, px, sup ? px * sp * sup : null]);
        if (v.pts.length > 2400) v.pts.splice(0, v.pts.length - 2400);
      }
      liveWrite();
    } finally { liveBusy = false; }
  };
  const liveTimer = main ? setInterval(() => void liveSample().catch(() => null), 2000) : null;
  for (const p of mBook?.data.positions ?? []) live.set(p.key, { key: p.key, mint: p.mint, name: p.name, entryT: p.at, entryPx: p.entryPx ?? null, entryMc: p.entryMc ?? null, supply: null, closedAt: null, src: "", pts: [] });
  const mainWanted = new Map<string, string>(); // key -> why: the paper sold while the real buy was still on its way
  const mainBusy = new Set<string>();
  const mainSelling = new Set<string>(); // a sell was started (it is retried until done): too late to extend
  // An extension does not survive a restart: sells he made while the bot was off could be missed, so the normal rules apply again.
  for (const p of mBook?.data.positions ?? []) if (p.extUntil) mBook!.update(p.key, (x) => { delete x.extUntil; });
  const mainHeld = (key: string) => (mBook?.get(key)?.extUntil ?? 0) > Date.now();
  /** During /perpanjang any sell by the caller sells the real position, also when the paper position is already closed. */
  const mainCallerSold = (T: Target, mint: string, ts: number, why: string) => {
    for (const p of [...(mBook?.data.positions ?? [])]) {
      const c = T.state.get(mint)?.cicil;
      if (c && !c.done && T.state.get(mint)?.buySig === p.key) continue; // still followed share by share
      if (p.label === T.label && p.mint === mint && p.extUntil && ts * 1000 >= p.at - 2000) void mainSell(p.label, mint, p.key, why).catch((e) => console.log(`[mainnet] ${(e as Error).message}`));
    }
  };
  const txLink = (sig: string | null) => (sig ? ` · <a href="https://solscan.io/tx/${sig}">tx</a>` : "");
  const sleepTxt = () => { const s = mBook?.data.sleep; return s ? ` · 😴 mode tidur ${usdSigned(s.pnlUsd)} (batas −$${s.limitUsd})` : ""; };
  const mainDay = () => (mBook ? `hari ini ${usdSigned(mBook.data.pnlUsd)} (${mBook.data.trades} trade) · batas rugi −$${MAINNET.dailyLossUsd}${sleepTxt()}` : "");
  const mainBase = (lbl: string, mint: string, key: string) => ({ time: new Date().toISOString(), label: lbl, mint, name: names.get(mint) ?? "", key });
  const mainGoalLine = () => {
    if (!mBook) return "";
    const g = mBook.goal, n = Math.max(0, Math.min(10, Math.floor((g.pnlUsd / g.goalUsd) * 10)));
    return `🏆 Target mainnet $${g.goalUsd}: ${"▓".repeat(n)}${"░".repeat(10 - n)} <b>${usdSigned(g.pnlUsd)}</b> (${Math.max(0, (g.pnlUsd / g.goalUsd) * 100).toFixed(0)}%) · ${g.wins}/${g.trades} untung${g.reached ? " ✅" : ""}`;
  };
  /** After every close: announce the first time the real-money goal is reached. */
  const mainGoalCheck = () => {
    if (!mBook?.goalReachedNow) return;
    const g = mBook.goal;
    say(`[mainnet] 🎉 TARGET MAINNET $${g.goalUsd} TERCAPAI: ${usdSigned(g.pnlUsd)} dari ${g.trades} trade`,
      `🎉 <b>TARGET MAINNET $${g.goalUsd} TERCAPAI</b> · uang asli\n💰 ${usdSigned(g.pnlUsd)} dari ${g.trades} trade (${g.wins} untung)\n📅 Sejak ${esc(g.since.slice(0, 16).replace("T", " "))} UTC\n${mainGoalLine()}\nMainnet tetap jalan seperti biasa; /mainnetstop untuk berhenti.\n<i>/mainnettarget reset → simpan yang lama, mulai target baru</i>`);
  };
  // ---- Helius quota: warn, let open real positions finish, then stop buying (mainnet only; paper goes on) ----
  const quotaTxt = () => { const u = quota.usage; return u ? `${u.usedPct.toFixed(1)}% terpakai · sisa ${Math.round(u.left).toLocaleString("id-ID")} kredit${u.resets ? ` · diisi lagi ${u.resets}` : ""}` : "belum terbaca"; };
  /** Switches real buying off when the quota says so. Selling is never touched. */
  const quotaStop = () => {
    if (!mBook?.enabled || !quota.mustStop(mBook.data.positions.length)) return;
    mBook.off();
    const why = quota.exhausted ? "kuota Helius habis" : `kuota Helius ${quota.usage!.usedPct.toFixed(1)}% terpakai, tidak ada posisi terbuka`;
    say(`[mainnet] DIMATIKAN otomatis: ${why}`, `⛔ <b>MAINNET DIMATIKAN OTOMATIS</b>\n${esc(why)}.\nTidak beli baru dengan uang asli sampai kuota tersedia dan kamu kirim /mainnetlanjut.`);
  };
  onQuotaHit = () => {
    const held = mBook?.data.positions ?? [];
    say(`[peringatan] KUOTA HELIUS HABIS${held.length ? ` · ${held.length} posisi uang asli masih terbuka` : ""}`,
      [`🚨 <b>KUOTA HELIUS HABIS</b>`, "Bot tidak bisa membaca harga, saldo, maupun menjual sampai kuota tersedia lagi.",
        ...(held.length ? [`📂 <b>${held.length} posisi uang asli masih terbuka</b>, jual sendiri di Solflare kalau perlu:`, ...held.map((p) => `• ${esc(p.name || short(p.mint))}\n${tgLinks(p.mint)}`)] : ["📭 Tidak ada posisi uang asli."])].join("\n"));
    quotaStop();
  };
  const quotaWarn = () => {
    const k = mBook?.data.positions.length ?? 0;
    say(`[peringatan] kuota Helius ${quotaTxt()}`, `⚠️ <b>KUOTA HELIUS HAMPIR HABIS</b>\n${esc(quotaTxt())}\n${!mBook?.enabled ? "Mainnet sedang mati." : k ? `📂 ${k} posisi uang asli dibiarkan sampai terjual, setelah kosong beli otomatis dihentikan.` : "Beli otomatis dihentikan sekarang karena tidak ada posisi terbuka."}`);
  };
  /** Sleep mode: once its loss limit is reached nothing new is bought, and mainnet goes off when the last position is sold. */
  let sleepWaitTold = "";
  const sleepStop = () => {
    const s = mBook?.data.sleep;
    if (!mBook?.enabled || !s || !mBook.sleepHit) return;
    const k = mBook.data.positions.length, res = `${usdSigned(s.pnlUsd)} dari ${s.trades} trade · batas −$${s.limitUsd}`;
    if (k) {
      if (sleepWaitTold !== s.since) { sleepWaitTold = s.since; say(`[mainnet] batas mode tidur tercapai (${res}): menunggu ${k} posisi terjual`, `😴 <b>BATAS RUGI MODE TIDUR TERCAPAI</b>\n${esc(res)}\n📂 ${k} posisi uang asli dibiarkan sampai terjual sesuai aturan. Tidak ada beli baru.`); }
      return;
    }
    mBook.off();
    say(`[mainnet] DIMATIKAN otomatis: batas mode tidur tercapai (${res})`, `⛔ <b>MAINNET DIMATIKAN · mode tidur selesai</b>\n📊 ${esc(res)}\n📭 Semua posisi uang asli sudah kosong.\nTidak beli lagi sampai kamu nyalakan sendiri: /modetidur <i>angka</i> atau /mainnetlanjut.`);
  };
  const mainLimitHit = () => {
    if (!mBook) return;
    mBook.off();
    say(`[mainnet] batas rugi harian tercapai: mainnet dimatikan (${mainDay()})`, `⛔ <b>MAINNET DIMATIKAN</b>\nBatas rugi harian −$${MAINNET.dailyLossUsd} tercapai (${esc(mainDay())}).\nBisa dinyalakan lagi mulai besok (${TZ_LBL}) dengan /mainnetlanjut.`);
  };
  /** Real buy next to a paper buy, if switched on and within the limits. */
  const mainBuy = async (T: Target, mint: string, key: string, sp: number) => {
    if (!main || !mBook || !key || !MAINNET.labels.has(T.label) || !mBook.enabled) return;
    quotaStop(); sleepStop(); if (!mBook.enabled) return;
    const needSol = MAINNET.usd / sp, bal = await main.balanceSol().catch(() => null), no = mBook.refuse(bal, needSol);
    if (no) { say(`[mainnet] ${pre(T)} tidak beli ${label(mint)}: ${no}`, `${tgHead("💰", T.label, "MAINNET TIDAK BELI")}\n${tgTokShort(mint)}\n❕ ${esc(no)}`); return; }
    if (mBook.get(key)) { console.log(`[mainnet] ${pre(T)} tidak beli ${label(mint)}: kode trade sudah dipakai posisi lain`); return; } // never two positions under one key
    mBook.open({ key, label: T.label, mint, name: names.get(mint) ?? "", state: "buying", at: Date.now(), buySig: null, usd: MAINNET.usd, lamports: 0, sp });
    console.log(`[mainnet] ${pre(T)} BELI ${label(mint)} $${MAINNET.usd} (${needSol.toFixed(4)} SOL)…`);
    // a second order after a slippage failure only while he still holds and his buy is under 45 s old
    const again = () => { const s = T.state.get(mint); return !!s && !!mBook?.enabled && !control.stopped && s.pos > s.peak * 0.1 && Date.now() - s.firstBuy * 1000 < 45_000; };
    const r: BuyResult = await main.buy(mint, needSol, again).catch((e: Error) => ({ status: "fail" as const, why: e.message, sig: null, lamports: 0 }));
    if (r.status === "ok") {
      const px = landedPrice(r), sup = await supplyOf(mint), mc = px && sup ? px * sp * sup : null, paperPx = T.state.get(mint)?.paper?.buyPx;
      mBook.update(key, (p) => { p.state = "open"; p.buySig = r.sig; p.lamports = r.lamports; if (px) p.entryPx = px; if (mc) p.entryMc = mc; });
      live.set(key, { key, mint, name: names.get(mint) ?? "", entryT: Date.now(), entryPx: px, entryMc: mc, supply: sup, closedAt: null, src: "", pts: [] });
      const entryTxt = px ? `📍 Entry: <b>${tgPx(mint, px, sp)}</b>${paperPx ? ` · devnet ${pctSigned((px / paperPx - 1) * 100)}` : ""}` : "📍 Entry: harga tidak terbaca";
      mainWrite({ ...mainBase(T.label, mint, key), action: "BUY", status: "ok", sig: r.sig, sol: r.lamports / 1e9, tokensRaw: r.tokensRaw, route: r.route, solUsd: sp });
      say(`[mainnet] ${pre(T)} BELI OK ${label(mint)}: ${(-r.lamports / 1e9).toFixed(4)} SOL keluar (termasuk biaya) · entry ${px ? fmtPx(mint, px, sp) : "?"} · ${r.route} · ${r.sig}`,
        `${tgHead("💰", T.label, "MAINNET BELI ✅")}\n${tgTok(mint)}\n${entryTxt}\n💸 Keluar <b>${(-r.lamports / 1e9).toFixed(4)} SOL</b> (≈ $${((-r.lamports / 1e9) * sp).toFixed(2)}, termasuk biaya & sewa akun)\n🛣 ${esc(r.route)}${txLink(r.sig)}\n🪜 Ikut cicil: dia jual X% → kita jual X% dari sisa (dijumlah sampai ${Math.round(MAINNET.cicilMin * 100)}%) · dia jual ≥ 90% atau waktu habis → jual semua\n<i>/sell nama_token → jual sisanya · /perpanjang 5 → tahan 5 menit lebih lama</i>`);
    } else if (r.status === "fail") {
      const pnl = r.lamports ? (r.lamports / 1e9) * sp : null, hit = mBook.close(key, pnl);
      mainWanted.delete(key);
      mainWrite({ ...mainBase(T.label, mint, key), action: "BUY", status: "fail", why: r.why, sig: r.sig, sol: r.lamports / 1e9, solUsd: sp, pnlUsd: pnl, dayPnlUsd: mBook.data.pnlUsd });
      say(`[mainnet] ${pre(T)} BELI GAGAL ${label(mint)}: ${r.why}`, `${tgHead("💰", T.label, "MAINNET BELI GAGAL")}\n${tgTokShort(mint)}\n❕ ${esc(r.why)}${pnl ? `\n💸 Biaya tx ${usdSigned(pnl)}` : "\nTidak ada uang keluar"}${txLink(r.sig)}`);
      mainGoalCheck(); if (hit) mainLimitHit(); else sleepStop();
      return;
    } else {
      mBook.update(key, (p) => { p.state = "open"; p.buySig = r.sig; });
      mainWrite({ ...mainBase(T.label, mint, key), action: "BUY", status: "unknown", why: r.why, sig: r.sig, solUsd: sp });
      say(`[mainnet] ${pre(T)} BELI BELUM JELAS ${label(mint)}: ${r.why} · ${r.sig}`, `${tgHead("💰", T.label, "MAINNET BELI BELUM JELAS")}\n${tgTokShort(mint)}\n❕ ${esc(r.why)}${txLink(r.sig)}\nDianggap mungkin terbeli: saat posisi devnet dijual, isi dompet dicek dan dijual kalau ada.`);
    }
    if ((mBook.get(key)?.keep ?? 1) < 1) void mainQueue(key, () => mainPartNow(T.label, mint, key, "caller jual (saat beli berjalan)"));
    const w = mainWanted.get(key);
    if (w !== undefined) { mainWanted.delete(key); void mainSell(T.label, mint, key, w); }
  };
  /** One sell at a time per real position, in the order asked (partial sells, then the final one). */
  const mainQ = new Map<string, Promise<void>>();
  const mainQueue = (key: string, f: () => Promise<void>): Promise<void> => {
    const n = (mainQ.get(key) ?? Promise.resolve()).then(f).catch((e: Error) => console.log(`[mainnet] ${e.message}`));
    mainQ.set(key, n);
    void n.then(() => { if (mainQ.get(key) === n) mainQ.delete(key); });
    return n;
  };
  /** The caller sold share `fr` of his bag (his tx `sellKey`): sell the same share of the real position. */
  const mainCicil = (lbl: string, mint: string, key: string, fr: number, sellKey: string, why: string) => {
    const p = mBook?.get(key);
    if (!main || !p || p.cicilKeys?.includes(sellKey) || !(fr > 0)) return;
    mBook!.update(key, (x) => { (x.cicilKeys ??= []).push(sellKey); x.keep = (x.keep ?? 1) * (1 - Math.min(1, fr)); });
    void mainQueue(key, () => mainPartNow(lbl, mint, key, why));
  };
  const mainPartNow = async (lbl: string, mint: string, key: string, why: string) => {
    const p = mBook?.get(key);
    if (!main || !mBook || !p || p.state !== "open" || mainSelling.has(key)) return; // still buying: done after the buy; final sell started: it sells all
    const share = 1 - (p.keep ?? 1);
    if (share < MAINNET.cicilMin) { if (share > 0) console.log(`[mainnet] [${lbl}] ${label(mint)}: dia jual ${(share * 100).toFixed(0)}% (dijumlah dulu sampai ${(MAINNET.cicilMin * 100).toFixed(0)}%)`); return; }
    console.log(`[mainnet] [${lbl}] JUAL SEBAGIAN ${label(mint)} ${(share * 100).toFixed(0)}% (${why})…`);
    const s: SellResult = await main.sellPart(mint, share).catch((e: Error) => ({ status: "fail" as const, why: e.message, tries: 0, lamports: 0 }));
    const sp = (await withTimeout(solUsd(), 6000)) ?? p.sp;
    if (s.status === "ok") {
      mBook.update(key, (x) => { x.lamports += s.lamports; x.keep = 1; x.parts = (x.parts ?? 0) + 1; });
      const back = mBook.get(key)!, soFar = (back.lamports / 1e9) * sp;
      mainWrite({ ...mainBase(lbl, mint, key), action: "SEBAGIAN", status: "ok", why, sig: s.sig, sol: s.lamports / 1e9, tokensRaw: -s.tokensRaw, route: s.route, solUsd: sp });
      say(`[mainnet] [${lbl}] JUAL SEBAGIAN OK ${label(mint)} ${(share * 100).toFixed(0)}%: +${(s.lamports / 1e9).toFixed(4)} SOL · ${s.sig}`,
        [`✂️ <b>[${esc(lbl)}] · MAINNET JUAL SEBAGIAN ${(share * 100).toFixed(0)}%</b>`, tgTokShort(mint), whyTxt(why),
          `💵 Masuk <b>${(s.lamports / 1e9).toFixed(4)} SOL</b> (≈ $${((s.lamports / 1e9) * sp).toFixed(2)})${s.tries > 1 ? ` · ${s.tries}x coba` : ""}${txLink(s.sig)}`,
          `📊 Sejauh ini: ${usdSigned(soFar)} dari $${p.usd} (sisa token masih dipegang)`,
          "<i>/sell nama_token → jual sisanya sekarang</i>"].join("\n"));
    } else if (s.status === "fail") {
      mBook.update(key, (x) => { x.lamports += s.lamports; }); // the share stays owed: sold with the next one, or with the rest
      mainWrite({ ...mainBase(lbl, mint, key), action: "SEBAGIAN", status: "fail", why: s.why, sol: s.lamports / 1e9, solUsd: sp });
      say(`[mainnet] [${lbl}] JUAL SEBAGIAN GAGAL ${label(mint)}: ${s.why}`, `⚠️ <b>[${esc(lbl)}] · MAINNET JUAL SEBAGIAN GAGAL</b>\n${tgTokShort(mint)}\n❕ ${esc(s.why)}\nBagian ini ikut dijual bersama jual berikutnya, atau bersama sisanya.`);
    }
  };
  /** Sells the real position of a paper position; on failure tries again every minute until it is sold. */
  const mainFullQ = new Set<string>(); // a final sell is waiting in the queue: a second one would add nothing
  const mainSell = async (lbl: string, mint: string, key: string, why: string, attempt = 1): Promise<void> => {
    if (mainFullQ.has(key)) return;
    mainFullQ.add(key);
    return mainQueue(key, () => { mainFullQ.delete(key); return mainSellNow(lbl, mint, key, why, attempt); });
  };
  /** The cicil position is closed: sell the rest (a planned sell waits for /perpanjang). */
  const mainCicilEnd = (T: Target, mint: string, key: string, why: string) => {
    if (!mBook?.get(key)) return;
    if (why.startsWith("rencana") && mainHeld(key)) {
      const until = mBook.get(key)!.extUntil!;
      say(`[mainnet] ${pre(T)} ${label(mint)} DITAHAN (perpanjangan) sampai ${clock(until)} ${TZ_LBL}`,
        `${tgHead("⏳", T.label, "MAINNET DITAHAN")}\n${tgTokShort(mint)}\nDevnet dijual sesuai rencana; uang asli ditahan sampai jam <b>${clock(until)}</b> ${TZ_LBL}.\n🏃 Kalau target jual (berapa pun), uang asli ikut dijual semua.\n<i>/sell nama_token → jual sekarang</i>`);
    } else void mainSell(T.label, mint, key, why);
  };
  const mainSellNow = async (lbl: string, mint: string, key: string, why: string, attempt = 1): Promise<void> => {
    if (!main || !mBook) return;
    const p = mBook.get(key);
    if (!p) return;
    if (p.state === "buying") { mainWanted.set(key, why); return; }
    if (mainBusy.has(key)) return;
    mainBusy.add(key); mainSelling.add(key);
    try {
      mBook.update(key, (x) => { x.state = "selling"; });
      console.log(`[mainnet] [${lbl}] JUAL ${label(mint)} (${why})${attempt > 1 ? ` · percobaan ${attempt}` : ""}…`);
      const s: SellResult = await main.sell(mint).catch((e: Error) => ({ status: "fail" as const, why: e.message, tries: 0, lamports: 0 }));
      const sp = (await withTimeout(solUsd(), 6000)) ?? p.sp;
      if (s.status === "ok") {
        const back = s.closed?.lamports ?? 0, lam = p.lamports + s.lamports + back, pnl = (lam / 1e9) * sp, hit = mBook.close(key, pnl);
        mainWrite({ ...mainBase(lbl, mint, key), action: "SELL", status: "ok", why, sig: s.sig, sol: (s.lamports + back) / 1e9, tokensRaw: -s.tokensRaw, route: s.route, solUsd: sp, pnlUsd: pnl, dayPnlUsd: mBook.data.pnlUsd });
        say(`[mainnet] [${lbl}] JUAL OK ${label(mint)} (${why}): PnL ${usdSigned(pnl)} · ${mainDay()} · ${s.sig}`,
          [`${pnl > 0 ? "✅" : "🔻"} <b>[${esc(lbl)}] · MAINNET JUAL · ${pnl > 0 ? "UNTUNG" : "RUGI"}</b>`, tgTok(mint), whyTxt(why),
            `💵 Masuk <b>${((s.lamports + back) / 1e9).toFixed(4)} SOL</b>${back > 0 ? " (termasuk sewa akun yang kembali)" : ""}${s.tries > 1 ? ` · ${s.tries}x coba` : ""}`,
            `📊 PnL uang asli: <b>${usdSigned(pnl)}</b> (${pctSigned((pnl / p.usd) * 100)} dari $${p.usd})${p.parts ? ` · total dari ${p.parts + 1}x jual` : ""}${txLink(s.sig)}`, `📅 ${esc(mainDay())}`, mainGoalLine()].join("\n"));
        mainGoalCheck(); if (hit) mainLimitHit(); else sleepStop();
      } else if (s.status === "empty") {
        const pnl = p.lamports ? (p.lamports / 1e9) * sp : null, hit = mBook.close(key, pnl);
        mainWrite({ ...mainBase(lbl, mint, key), action: "SELL", status: "empty", why, solUsd: sp, pnlUsd: pnl, dayPnlUsd: mBook.data.pnlUsd });
        say(`[mainnet] [${lbl}] ${label(mint)}: tidak ada token di dompet`, `⚠️ <b>[${esc(lbl)}] · MAINNET</b>\n${tgTokShort(mint)}\nTidak ada token ini di dompet (beli tidak masuk, atau sudah terjual)${pnl !== null ? ` · dicatat ${usdSigned(pnl)}` : ""}\n📅 ${esc(mainDay())}`);
        mainGoalCheck(); if (hit) mainLimitHit(); else sleepStop();
      } else {
        mBook.update(key, (x) => { x.state = "open"; x.lamports += s.lamports; });
        mainWrite({ ...mainBase(lbl, mint, key), action: "SELL", status: "fail", why: s.why, sol: s.lamports / 1e9, solUsd: sp });
        if (attempt === 1 || attempt % 10 === 0) say(`[mainnet] [${lbl}] JUAL GAGAL ${label(mint)} (percobaan ${attempt}): ${s.why}`, `🚨 <b>[${esc(lbl)}] · MAINNET JUAL GAGAL</b>\n${tgTokShort(mint)}\n❕ ${esc(s.why)}\nDicoba lagi tiap 1 menit sampai terjual (percobaan ${attempt}).\n${tgLinks(mint)}`);
        setTimeout(() => void mainSell(lbl, mint, key, why, attempt + 1), 60_000);
      }
    } finally { mainBusy.delete(key); if (!mBook.get(key)) mainSelling.delete(key); }
  };
  /** Realistic buy: lands after the network delay, may fail or be rejected by the slippage limit. */
  const realEntry = async (T: Target, mint: string, decPx: number, sp: number): Promise<RealBuy> => {
    const t0 = Date.now();
    await sleep(REAL.latBuy);
    const feeSol = REAL.prio + REAL.base;
    if (Math.random() < REAL.fail) return { ok: false, why: "tx tidak masuk blok", feeSol };
    const q = await withTimeout(latestPrice(mint), 10_000);
    let px = q?.price ?? decPx;
    const h = freshHint(mint, px);
    if (h !== null && h > px) px = h;
    if (px > decPx * (1 + REAL.slipTol)) return { ok: false, why: `slippage > ${Math.round(REAL.slipTol * 100)}% (harga sudah naik ${pctSigned((px / decPx - 1) * 100)})`, feeSol };
    const solIn = USD / sp, mev = Math.random() * REAL.mev;
    const tokens = (solIn * (1 - FEE - REAL.impact - mev)) / px;
    const latS = (Date.now() - t0) / 1000;
    rlog(T, mint, "BUY", `+${latS.toFixed(1)}s`, px, solIn, USD, "");
    return { ok: true, tokens, solIn, px, feeSol, latS };
  };
  /** Realistic sell: re-sent until it lands (failed attempts still pay the fee); returns console text + Telegram lines. */
  const realExit = async (T: Target, st: Live, mint: string, why: string, idealPx: number, sp: number) => {
    const rb = st.real ? await st.real : null;
    if (st.realDone) return { text: "realistis: sudah dicatat", html: "🧪 <b>Realistis:</b> sudah dicatat" };
    if (!rb) return { text: "realistis: -", html: "🧪 <b>Realistis:</b> –" };
    const tally = (pnl: number, row: () => void) => { T.rRealized += pnl; T.rN++; if (pnl > 0) T.rWins++; rRealized += pnl; rN++; if (pnl > 0) rWins++; book(T, "real", T.rfile, st, mint, pnl, row); st.realDone = true; persist(); };
    const totals = () => `🧪 [${esc(T.label)}] realistis: <b>${usdSigned(T.rRealized)}</b> (${T.rWins}/${T.rN}) · semua: <b>${usdSigned(rRealized)}</b> (${rWins}/${rN})`;
    if (!rb.ok) { // the buy never went through: only the fee is lost
      const pnl = -rb.feeSol * sp;
      tally(pnl, () => rlog(T, mint, "SELL", `beli gagal: ${rb.why}`, 0, 0, 0, pnl));
      return { text: `realistis: beli gagal (${rb.why}) ${usdSigned(pnl)}`, html: `🧪 <b>Realistis:</b> beli GAGAL (${esc(rb.why)}) · rugi fee ${usdSigned(pnl)}\n${totals()}` };
    }
    const t0 = Date.now();
    let fees = 0, tries = 0, px = idealPx;
    for (tries = 1; tries <= REAL.maxSellTries; tries++) {
      await sleep(REAL.latSell);
      fees += REAL.prio + REAL.base;
      if (tries < REAL.maxSellTries && Math.random() < REAL.fail) continue; // dropped: send again
      const q = await withTimeout(latestPrice(mint), 10_000);
      if (q) px = q.price;
      const h = freshHint(mint, px);
      if (h !== null && h < px) px = h;
      break;
    }
    const mev = Math.random() * REAL.mev;
    const solOut = rb.tokens * px * (1 - FEE - REAL.impact - mev);
    const pnl = (solOut - rb.solIn - rb.feeSol - fees) * sp;
    tally(pnl, () => rlog(T, mint, "SELL", `${why} · kirim ${tries}x`, px, solOut, solOut * sp, pnl));
    const lateS = ((Date.now() - t0) / 1000).toFixed(1), feeUsd = (rb.feeSol + fees) * sp, chg = (px / rb.px - 1) * 100;
    return {
      text: `realistis: ${pctSigned(chg)} PnL ${usdSigned(pnl)} (beli telat ${rb.latS.toFixed(1)}s, jual telat ${lateS}s, ${tries}x kirim, fee $${feeUsd.toFixed(2)})`,
      html: [
        `🧪 <b>Realistis:</b> ${pctSigned(chg)} · PnL <b>${usdSigned(pnl)}</b>`,
        `   entry ${tgPx(mint, rb.px, sp)} → out ${tgPx(mint, px, sp)}`,
        `   telat beli ${rb.latS.toFixed(1)} dtk · telat jual ${lateS} dtk${tries > 1 ? ` (${tries}x kirim tx)` : ""} · fee jaringan $${feeUsd.toFixed(2)}`,
        totals(),
      ].join("\n"),
    };
  };
  /**
   * Cicil proporsional: sell share `frIn` of what is left (≥ 90% = everything). `key` (the caller's tx signature)
   * keeps the fast and the confirmed path from counting the same sell twice. Partial sells are logged as "SEBAGIAN"
   * rows; the closing "SELL" row carries the total PnL (the daily ranking reads only BUY/SELL rows).
   */
  const cicilSell = async (T: Target, mint: string, frIn: number, key: string | null, why: string) => {
    const st = T.state.get(mint), c = st?.cicil;
    if (!st?.paper || !c || c.done) return;
    if (key) { if (c.seen.has(key)) return; c.seen.add(key); }
    const fr = frIn >= 0.9 ? 1 : Math.min(1, frIn);
    if (!(fr > 0)) return;
    if (fr < 1 && key) mainCicil(T.label, mint, st.buySig ?? "", fr, key, why); // real money follows the cicil position
    else if (fr === 1) mainCicilEnd(T, mint, st.buySig ?? "", why);
    if (key && fr < 1 && frIn >= 0.01) { // the caller sold part of his bag while we hold: say so, and what each variant does
      const idealSells = !st.closed && (frIn >= 0.1 || st.extended);
      const idealTxt = st.closed ? "sudah terjual" : idealSells ? `ikut jual semua${frIn < 0.1 ? " (sedang perpanjangan)" : ""}` : `tetap pegang (jual dia < 10%)${st.sellAt ? ` · jual otomatis jam ${clock(st.sellAt)}` : ""}`;
      say(`${pre(T)} CALLER JUAL SEBAGIAN ${label(mint)}: ${Math.round(frIn * 100)}% posisinya · ideal ${idealTxt} · cicil jual ${Math.round(fr * 100)}% sisa`,
        `${tgHead("✂️", T.label, "CALLER JUAL SEBAGIAN")}\n${tgTokShort(mint)}\n📤 Dia jual <b>${Math.round(frIn * 100)}%</b> posisinya · 🕐 ${clock(Date.now())} ${TZ_LBL}\n• Ideal: ${esc(idealTxt)}\n• Cicil: jual ${Math.round(fr * 100)}% sisa → sisa ${Math.round(((c.left - c.left * fr) / c.total) * 100)}%`);
    }
    const amt = fr === 1 ? c.left : c.left * fr, shareOfStart = amt / c.total;
    const todo: CicilTodo = { fr, key, why };
    c.todo.push(todo);
    c.left -= amt; c.sells++; c.pending++;
    if (fr === 1) c.done = true;
    persist();
    const p = await priceOrLast(mint, 20_000);
    const sp = (await withTimeout(solUsd(), 6000)) ?? sp0;
    let px = p?.price ?? st.paper.buyPx, src = p?.src ?? "harga beli (tidak ada harga)";
    const hs = freshHint(mint, px);
    if (hs !== null && hs < px) { px = hs; src += "+event"; }
    const solOut = amt * px * (1 - FEE - SLIP);
    c.out += solOut;
    const chg = (px / st.paper.buyPx - 1) * 100;
    c.steps.push(`${Math.round(shareOfStart * 100)}% @ ${pctSigned(chg)}`);
    clog(T, mint, "SEBAGIAN", `${why} (${Math.round(fr * 100)}% sisa)`, px, solOut, solOut * sp, "");
    console.log(`${pre(T)} CICIL ${label(mint)}: jual ${Math.round(fr * 100)}% sisa (${Math.round(shareOfStart * 100)}% posisi awal) · ${why} · ${pctSigned(chg)} [${src}] · sisa ${Math.round((c.left / c.total) * 100)}%`);
    c.pending--;
    if (c.pending === 0) { c.snap = { left: c.left, out: c.out, sells: c.sells, steps: [...c.steps], seen: [...c.seen] }; if (!c.done) c.todo = []; }
    if (!c.done || c.pending > 0 || c.logged) { persist(); return; }
    c.logged = true; c.todo = [];
    const net = c.out - c.solIn - (1 + c.sells) * TX_COST, pnl = net * sp;
    T.cRealized += pnl; T.cN++; if (pnl > 0) T.cWins++;
    cRealized += pnl; cN++; if (pnl > 0) cWins++;
    book(T, "cicil", T.cfile, st, mint, pnl, () => clog(T, mint, "SELL", `${why} · cicil ${c.sells}x`, px, c.out, c.out * sp, pnl));
    persist();
    const vsIdeal = st.idealPnl !== undefined ? ` · ideal ${usdSigned(st.idealPnl)} → selisih ${usdSigned(pnl - st.idealPnl)}` : "";
    say(`${pre(T)} CICIL SELESAI ${label(mint)}: ${c.sells}x jual (${c.steps.join(", ")}) · PnL ${usdSigned(pnl)}${vsIdeal} · cicil [${T.label}] ${usdSigned(T.cRealized)} (${T.cWins}/${T.cN}) · semua ${usdSigned(cRealized)} (${cWins}/${cN})`,
      [
        tgHead("🪜", T.label, `CICIL SELESAI · ${pnl > 0 ? "UNTUNG" : "RUGI"}`),
        tgTokShort(mint),
        `🪜 ${c.sells}x jual: ${esc(c.steps.join(" · "))}`,
        `💵 PnL cicil: <b>${usdSigned(pnl)}</b>${st.idealPnl !== undefined ? ` · ideal ${usdSigned(st.idealPnl)} (selisih <b>${usdSigned(pnl - st.idealPnl)}</b>)` : ""}`,
        `🪜 [${esc(T.label)}] cicil: <b>${usdSigned(T.cRealized)}</b> (${T.cWins}/${T.cN}) · semua: <b>${usdSigned(cRealized)}</b> (${cWins}/${cN})`,
      ].join("\n"));
  };
  const paperSell = async (T: Target, mint: string, why: string) => {
    const st = T.state.get(mint);
    if (!st?.paper || st.closed) return;
    st.closed = true; st.sellWhy = why;
    persist();
    if (!st.cicil || st.cicil.done) mainCicilEnd(T, mint, st.buySig ?? "", why); // otherwise the real position follows the cicil one
    if (st.sellTimer && (!st.cicil || st.cicil.done)) clearTimeout(st.sellTimer); // the planned sell still closes the cicil variant
    const p = await priceOrLast(mint, 20_000); // never wait forever: the position must always be closed and recorded
    const sp = (await withTimeout(solUsd(), 6000)) ?? sp0;
    if (!p) { say(`${pre(T)} DEVNET SELL ${label(mint)} gagal: harga tidak tersedia`, `${tgHead("⚠️", T.label, "DEVNET SELL GAGAL")}\n${tgTokShort(mint)}\nHarga tidak tersedia`); return; }
    const hs = freshHint(mint, p.price);
    if (hs !== null && hs < p.price) { p.price = hs; p.src += "+event"; }
    const solOut = st.paper.tokens * p.price * (1 - FEE - SLIP);
    const net = solOut - st.paper.solIn - 2 * TX_COST;
    realized += net * sp; n++; if (net > 0) wins++;
    T.realized += net * sp; T.n++; if (net > 0) T.wins++;
    book(T, "ideal", T.file, st, mint, net * sp, () => log(T, mint, "SELL", why, p.price, solOut, solOut * sp, net * sp));
    st.idealPnl = net * sp;
    persist();
    const drying = drySell(T, mint, st.buySig ?? "", sp, p.price).catch((e) => { console.log(`[uji kering] ${(e as Error).message}`); return null; });
    const rr = await realExit(T, st, mint, why, p.price, sp);
    let dryDone = false; void drying.then(() => { dryDone = true; });
    const dr = await Promise.race([drying, sleep(8000).then(() => {
      if (dryDone) return null;
      void drying.then((d) => { if (d) say(`${pre(T)} ${label(mint)} ${d.text}`, `${tgHead("🧾", T.label, "UJI KERING SELESAI")}\n${tgTokShort(mint)}\n${d.html}`); });
      return { text: `uji kering: belum bisa dijual, dicoba terus sampai ${DRY_SELL_SEC} dtk`, html: `🧾 <b>Uji kering:</b> belum bisa dijual, dicoba terus sampai ${DRY_SELL_SEC} dtk` };
    })]);
    const fv = st.verdict ? await withTimeout(st.verdict, 3000) : null;
    const chg = ((p.price / st.paper.buyPx - 1) * 100).toFixed(1);
    const entry = fmtPx(mint, st.paper.buyPx, st.paper.buySp), exit = fmtPx(mint, p.price, sp);
    say(
      `${pre(T)} DEVNET SELL ${label(mint)} (${why}) entry ${entry} → out ${exit} [${p.src}] · ${chg}% · PnL ${(net * sp).toFixed(2)} USD · target ${T.realized.toFixed(2)} USD (${T.wins}/${T.n}) · total ${realized.toFixed(2)} USD (${wins}/${n} menang) || ${rr.text}${dr ? ` || ${dr.text}` : ""}`,
      [
        tgHead(net > 0 ? "✅" : "🔻", T.label, `DEVNET SELL · ${net > 0 ? "UNTUNG" : "RUGI"}`),
        tgTok(mint),
        whyTxt(why),
        "",
        `📍 Entry: ${tgPx(mint, st.paper.buyPx, st.paper.buySp)}`,
        `🏁 Out: ${tgPx(mint, p.price, sp)}`,
        `${net > 0 ? "📈" : "📉"} Harga <b>${pctSigned(Number(chg))}</b> · PnL <b>${usdSigned(net * sp)}</b>`,
        `🕐 Masuk <b>${st.entryMs ? clock(st.entryMs) : "?"}</b> → Keluar <b>${clock(Date.now())}</b> ${TZ_LBL} · ⏱ ${holdTxt(st.entryMs ? (Date.now() - st.entryMs) / 1000 : 0)}`,
        "",
        `🎯 [${esc(T.label)}]: <b>${usdSigned(T.realized)}</b> (${T.wins}/${T.n} menang)`,
        `🧮 Semua target (sejak trader menyala): <b>${usdSigned(realized)}</b> (${wins}/${n} menang)`,
        goalLine(),
        "",
        rr.html,
        ...(dr ? [dr.html] : []),
        ...(fv ? [`🔎 <b>Saringan:</b> ${esc(fv.verdict)}${fv.why ? ` · ${esc(fv.why)}` : ""}`] : []),
        tgLinks(mint),
      ].join("\n"),
    );
  };

  const sellAll = (T: Target, mint: string, why: string) => { void paperSell(T, mint, why); void cicilSell(T, mint, 1, null, why); };
  /** The planned sell; with enough holders it is put off once. */
  const planned = async (T: Target, mint: string, s: Live) => {
    const cicilOpen = () => !!s.cicil && !s.cicil.done;
    if (s.closed && !cicilOpen()) return;
    const holdMode = HOLD_LABELS.has(T.label);
    if (HOLDER_EXTRA > 0 && !s.extended && !holdMode) {
      const h = await holderCount(mint);
      const tier = h !== null ? holderExtra(h) : null;
      if (h !== null && tier && (!s.closed || cicilOpen())) {
        s.extended = true;
        const [min, sec] = tier, cond = min === HOLDER_MIN + 1 ? `> ${HOLDER_MIN}` : `≥ ${min}`, mnt = Math.round(sec / 60);
        const only = s.closed ? " (sisa cicil)" : "";
        s.sellAt = Date.now() + sec * 1000;
        s.extWhy = `rencana +${mnt} mnt (holder ${cond})`;
        persist();
        say(`${pre(T)} DEVNET HOLD${only} ${label(mint)}: ${h} holder (${cond}) → jual ditunda ${mnt} mnt (jam ${clock(s.sellAt)} ${TZ_LBL})`,
          `${tgHead("⏳", T.label, `DEVNET HOLD${only}`)}\n${tgTokShort(mint)}\n👥 <b>${h}</b> holder (${esc(cond)}) → jual ditunda <b>${mnt} menit</b>\n🕐 Masuk ${s.entryMs ? clock(s.entryMs) : "?"} · ⏰ jual otomatis jam <b>${clock(s.sellAt)}</b> ${TZ_LBL}\n🏃 Selama perpanjangan: caller jual berapa pun → kita ikut jual semua`);
        s.sellTimer = setTimeout(() => void planned(T, mint, s), sec * 1000);
        return;
      }
    }
    sellAll(T, mint, s.extWhy ?? (holdMode ? `batas tahan ${HOLD_MAX_MIN} mnt (caller belum jual)` : "rencana"));
  };

  /** First buy of a token by target T: filter, announce, schedule the paper buy and the planned sell. */
  const startNew = (T: Target, t0: Trade, lagTxt: string, prev?: Live): Live => {
    let t = t0;
    const key = tradeKey(t.sig, t.mint, targets.flatMap((x) => [...x.state].map(([mint, s]) => ({ mint, key: s.buySig }))));
    const st: Live = { buySig: key, applied: new Set(), pos: prev?.pos ?? 0, peak: Math.max(0, prev?.pos ?? 0), firstBuy: t.t, ourEntry: null, peakSinceEntry: 0, paper: null, sellTimer: null, closed: false, holdRecorded: false, extended: false, lastBuy: t.t };
    const prevBuy = prev ? prev.lastBuy ?? prev.firstBuy : null, info: { note?: string } = {};
    const lateS = Date.now() / 1000 - t.t;
    const lateSkip = (T.soldAt.get(t.mint) ?? 0) >= t.t ? "dia sudah jual token ini sebelum belinya terbaca"
      : lateS > MAX_LATE ? `terbaca terlambat (${fmtDur(lateS)} setelah dia beli, maksimal ${MAX_LATE}s)` : null;
    T.state.set(t.mint, st);
    const pl = plan(T.history);
    const msg = pl.status === "trade" && HOLD_LABELS.has(T.label)
      ? `beli devnet +${DELAY}s, tahan sampai caller jual (paling lama ${HOLD_MAX_MIN} mnt)`
      : pl.status === "trade"
      ? `beli devnet +${DELAY}s, jual devnet +${Math.round(pl.sellOffset)}s ${EXIT_AT > 0 ? "atau segera saat caller jual" : `(prediksi caller keluar ${fmtDur(pl.predicted)})`}`
      : pl.status === "skip" ? `SKIP: prediksi keluar ${fmtDur(pl.predicted)} → jual +${Math.round(pl.sellOffset)}s tidak sempat` : `belajar (${T.history.length}/${MIN_HISTORY})`;
    const tm = t.mint, at = hhmmss(t.t);
    let sol0 = Math.abs(t.stable) >= 0.01 ? `${(-t.stable).toFixed(2)} USDC/USDT` : `${(-t.sol).toFixed(3)} SOL`;
    void (async () => {
      const nm = await tokenName(tm);
      const spN = await solUsd().catch(() => sp0);
      let skip = await skipReason(t, nm, spN, T.minUsd, T.w, prevBuy, info);
      // The fast path only sees the event's SOL amount. A buy paid in USDC/USDT (routed through Jupiter) looks like ~0 SOL
      // there, and on a curve quoted in another token that field is 0 (checked on mainnet 18 Dec 2026: the quote amount sits
      // at a varying offset further on). Either way "too small" here means unsure: read the confirmed tx for the real size.
      if (skip?.startsWith("nominal kecil") && t.slot === 0) {
        for (let i = 0; i < 6; i++) {
          useRpc("nominal-ulang");
          const tx = await provider.getTransaction(t.sig).catch(() => null);
          const real = tx ? tradesOf(tx, t.sig, T.w).find((x) => x.mint === tm && x.v > 0) : undefined;
          if (real) { t = real; sol0 = Math.abs(t.stable) >= 0.01 ? `${(-t.stable).toFixed(2)} USDC/USDT` : `${(-t.sol).toFixed(3)} SOL`; skip = await skipReason(t, nm, spN, T.minUsd, T.w, prevBuy, info); break; }
          await new Promise((r) => setTimeout(r, 700));
        }
      }
      skip ??= lateSkip;
      if (t.pre === 0) { T.sizes.push(Math.max(0, -t.stable) + Math.max(0, -t.sol) * spN); updateMin(T); } // keep the automatic minimum current
      const nmTxt = nm ? nm + " " : "";
      const paidUsd = Math.max(0, -t.stable) + Math.max(0, -t.sol) * spN;
      const paidHtml = `💵 Dia beli: <b>${sol0}</b>${paidUsd >= 0.01 && Math.abs(t.stable) < 0.01 ? ` (≈ $${paidUsd.toFixed(0)})` : ""}`;
      if (skip) {
        say(`${at} ${pre(T)} caller beli ${nmTxt}${tm} ${sol0} → SKIP: ${skip}`,
          `${tgHead("🚫", T.label, "SKIP")}\n${tgTok(tm)}\n${paidHtml}\n❕ ${esc(skip)}`);
        return;
      }
      const own = owned.get(tm), oT = own ? targets.find((x) => x.label === own.label) : undefined;
      // A noisy target buys far more tokens than the others: it must not keep them (and mainnet) from following theirs.
      const yields = !!oT?.noisy && !T.noisy;
      if (own && !yields && (busy(oT?.state.get(tm)) || Date.now() / 1000 - own.at < REBUY_SEC)) {
        const other = own.label, same = other === T.label;
        say(`${at} ${pre(T)} caller beli ${nmTxt}${tm} ${sol0} → sudah dibeli lewat [${other}] ${fmtDur(Date.now() / 1000 - own.at)} lalu, tidak beli lagi${same ? "" : " (sinyal: 2 target beli token ini)"}`,
          `${tgHead("🔁", T.label, same ? "SUDAH DIBELI" : "SINYAL GANDA")}\n${tgTok(tm)}\n${paidHtml}\n${same ? "" : "⚡ Lebih dari 1 target membeli token ini\n"}✋ Sudah dibeli lewat <b>[${esc(other)}]</b> ${esc(fmtDur(Date.now() / 1000 - own.at))} lalu → tidak beli lagi\n${tgLinks(tm)}`);
        return;
      }
      if (control.stopped) { console.log(`${at} ${pre(T)} caller beli ${nmTxt}${tm} ${sol0} → tidak dibeli: trader sedang dihentikan (/lanjut untuk mulai lagi)`); return; }
      if (info.note) lagTxt += ` · ${info.note}`;
      if (pl.status !== "trade") {
        say(`${at} ${pre(T)} CALLER BELI TOKEN BARU ${nmTxt}${tm} ${sol0}${lagTxt} → ${msg}`);
        return;
      }
      owned.set(tm, { label: T.label, at: Date.now() / 1000 }); // reserve the token for this target right away
      say(`${at} ${pre(T)} CALLER BELI TOKEN BARU ${nmTxt}${tm} ${sol0}${lagTxt} → ${msg}`,
        [
          tgHead("👀", T.label, "CALLER BELI TOKEN BARU"),
          tgTok(tm),
          paidHtml,
          ...(lagTxt.trim() ? [`⚡ Terdeteksi ${esc(lagTxt.trim().replace(/^\(|\)$/g, ""))}`] : []),
          `📋 Beli devnet ${DELAY > 0 ? `+${DELAY} dtk` : "sekarang"} → ${EXIT_AT > 0 ? `jual otomatis ${Math.round(pl.sellOffset / 60)} mnt atau saat caller jual` : `jual +${Math.round(pl.sellOffset)} dtk`}`,
          tgLinks(tm),
        ].join("\n"));
      const s = st, mint = tm;
      setTimeout(async () => {
        const gone = () => s.closed || (s.peak > 0 && s.pos <= s.peak * 0.01);
        const cancelHtml = () => `${tgHead("⛔", T.label, "DEVNET BUY BATAL")}\n${tgTokShort(mint)}\nCaller sudah jual sebelum kita beli`;
        if (gone()) { say(`${pre(T)} DEVNET BUY ${label(mint)} dibatalkan: caller sudah jual sebelum kita beli`, cancelHtml()); return; }
        const p = await withTimeout(latestPrice(mint), 20_000);
        const sp = (await withTimeout(solUsd(), 6000)) ?? sp0;
        if (!p) { say(`${pre(T)} DEVNET BUY ${label(mint)} gagal: harga tidak tersedia`, `${tgHead("⚠️", T.label, "DEVNET BUY GAGAL")}\n${tgTokShort(mint)}\nHarga tidak tersedia`); return; }
        const hb = freshHint(mint, p.price);
        if (hb !== null && hb > p.price) { p.price = hb; p.src += "+event"; }
        if (gone()) { say(`${pre(T)} DEVNET BUY ${label(mint)} dibatalkan: caller sudah jual sebelum kita beli`, cancelHtml()); return; }
        if (control.stopped) { say(`${pre(T)} DEVNET BUY ${label(mint)} dibatalkan: trader dihentikan`, `${tgHead("⛔", T.label, "DEVNET BUY BATAL")}\n${tgTokShort(mint)}\nTrader dihentikan`); return; }
        const solIn = USD / sp;
        s.paper = { tokens: (solIn * (1 - FEE - SLIP)) / p.price, solIn, buyPx: p.price, buySp: sp };
        dryBuy(T, mint, s.buySig ?? "", solIn, sp, p.price);
        void mainBuy(T, mint, s.buySig ?? "", sp).catch((e) => console.log(`[mainnet] ${(e as Error).message}`));
        s.real = realEntry(T, mint, p.price, sp).then((r) => { s.realRes = r; persist(); return r; });
        s.cicil = { total: s.paper.tokens, left: s.paper.tokens, solIn, out: 0, sells: 0, pending: 0, done: false, logged: false, seen: new Set(), steps: [], snap: { left: s.paper.tokens, out: 0, sells: 0, steps: [], seen: [] }, todo: [] };
        s.ourEntry = Math.floor(Date.now() / 1000); s.peakSinceEntry = s.pos; s.entryMs = Date.now();
        const holdMode = HOLD_LABELS.has(T.label);
        const sellIn = holdMode ? HOLD_MAX_MIN * 60_000 : Math.max(0, (s.firstBuy + pl.sellOffset) * 1000 - Date.now());
        s.sellAt = Date.now() + sellIn;
        log(T, mint, "BUY", `+${DELAY}s`, p.price, solIn, USD, "");
        persist();
        recordFeatures({ label: T.label, wallet: T.w, mint, key: s.buySig ?? "", buyPx: p.price, src: p.src, sp, hisUsd: paidUsd, hisFirstBuyS: s.firstBuy, entryMs: s.entryMs });
        const asked = holderCount(mint), entryS = Date.now() / 1000;
        s.verdict = (async () => {
          const need = FILTER.minHolders[T.label] !== undefined, [ageSec, h] = await Promise.all([tokenAge(mint, entryS, FILTER.minAgeSec), asked]);
          const holders = h ?? (need ? await holderCount(mint) : null), j = judge(FILTER, { label: T.label, ageSec, holders });
          filterWrite({ time: new Date().toISOString(), label: T.label, wallet: T.w, mint, name: names.get(mint) ?? "", key: s.buySig ?? "", kind: "cek", value: j.verdict, why: j.why, holders: holders ?? "", ageSec: ageSec !== null ? Math.round(ageSec) : "" });
          console.log(`${pre(T)} saringan ${label(mint)}: ${j.verdict}${j.why ? ` (${j.why})` : ""}`);
          return j;
        })();
        const h0 = await asked;
        const hTxt = h0 !== null ? `${h0} holder` : "holder ?";
        const rb = await s.real, fv = await withTimeout(s.verdict, 5000);
        const realBuyHtml = rb.ok
          ? `🧪 Realistis: entry ${tgPx(mint, rb.px, sp)} (${pctSigned((rb.px / p.price - 1) * 100)} vs ideal, masuk ${rb.latS.toFixed(1)} dtk)`
          : `🧪 Realistis: beli <b>GAGAL</b> (${esc(rb.why)})`;
        console.log(`${pre(T)} realistis beli ${label(mint)}: ${rb.ok ? `entry ${rb.px.toExponential(3)} (+${rb.latS.toFixed(1)}s)` : `GAGAL ${rb.why}`}`);
        say(`${pre(T)} DEVNET BUY  ${label(mint)} $${USD} (${solIn.toFixed(4)} SOL) entry ${fmtPx(mint, p.price, sp)} [${p.src}] · ${hTxt} · jual terencana dalam ${Math.round(sellIn / 1000)} dtk`,
          [
            tgHead("🛒", T.label, "DEVNET BUY"),
            tgTok(mint),
            `💰 Modal: <b>$${USD}</b> (${solIn.toFixed(4)} SOL)`,
            `📍 Entry: ${tgPx(mint, p.price, sp)}`,
            realBuyHtml,
            `👥 ${h0 !== null ? `<b>${h0}</b> holder` : "holder ?"}${h0 !== null && HOLDER_EXTRA > 0 && holderExtra(h0) ? ` → kalau tetap begini, jual ditunda +${Math.round(holderExtra(h0)![1] / 60)} mnt` : ""}`,
            `🔎 Saringan: ${fv ? `<b>${fv.verdict}</b>${fv.why ? ` · ${esc(fv.why)}` : ""}` : "masih dicek"}`,
            `🕐 Masuk <b>${clock(s.entryMs)}</b> ${TZ_LBL}`,
            holdMode ? `⏰ <b>Tahan sampai caller jual</b> (paling lama ${HOLD_MAX_MIN} mnt, jam ${clock(s.sellAt)})` : `⏰ Jual otomatis jam <b>${clock(s.sellAt)}</b> (${Math.round(sellIn / 1000)} dtk lagi) atau saat caller jual`,
            ...(HOLDER_EXTRA > 0 && !holdMode ? [`<i>Perpanjangan: ${esc(holderTierTxt.replace(/ jika holder /g, " "))}</i>`] : []),
          ].join("\n"));
        s.sellTimer = setTimeout(() => void planned(T, mint, s), Math.max(0, (s.sellAt ?? 0) - Date.now()));
        if (s.pos <= s.peakSinceEntry * 0.1 && s.peakSinceEntry > 0) sellAll(T, mint, "caller sudah keluar");
      }, Math.max(0, (t.t + DELAY) * 1000 - Date.now()));
    })();
    return st;
  };

  /** Confirmed path: a parsed trade of target T (position tracking + fallback for non-Pump.fun buys). */
  const onTrade = (T: Target, t: Trade) => {
    let st = T.state.get(t.mint);
    if (st?.applied.has(t.sig) || (T.boot.has(t.sig) && !st?.restored)) return; // already counted
    if (t.v < 0) T.soldAt.set(t.mint, Math.max(T.soldAt.get(t.mint) ?? 0, t.t));
    if (t.v < 0) mainCallerSold(T, t.mint, t.t, "caller jual (saat perpanjangan)");
    if (!T.ready && !st) { if (!T.drain) T.backlog.push(t); return; } // his history is not read yet
    if (t.v > 0 && T.ready && (!st || canReopen(st, t.t))) st = startNew(T, t, ` (via confirmed, ${Math.max(0, Date.now() / 1000 - t.t).toFixed(1)}s setelah tx dia)`, st);
    else if (st && t.v > 0) st.lastBuy = Math.max(st.lastBuy ?? 0, t.t);
    if (!st) return; // a sell of a token bought before we started
    st.pos += t.v; st.peak = Math.max(st.peak, st.pos); st.applied.add(t.sig);
    if (st.ourEntry !== null) {
      const sold = st.restored && t.t * 1000 < startedMs ? "caller jual (saat trader mati)" : "caller jual";
      st.peakSinceEntry = Math.max(st.peakSinceEntry, st.pos - Math.min(0, t.v));
      const prev = st.pos - t.v;
      if (EXIT_AT > 0 && t.v < 0 && prev > 0) void cicilSell(T, t.mint, -t.v / prev, t.sig, sold); // every sell, even small ones
      if (EXIT_AT > 0 && t.v < 0 && prev > 0 && (-t.v >= prev * 0.1 || st.extended)) void paperSell(T, t.mint, -t.v < prev * 0.1 ? "caller jual (saat perpanjangan)" : sold);
      else if (t.v < 0 && st.pos <= st.peakSinceEntry * 0.1) setTimeout(() => void paperSell(T, t.mint, "caller dump"), 1000);
      if (isOpen(st)) persist();
    }
    if (t.v < 0 && st.pos <= st.peak * 0.01 && !st.holdRecorded) {
      st.holdRecorded = true; // the state is kept, so a re-entry into the same token is not treated as a new token
      const hold = t.t - st.firstBuy;
      T.history.push(hold);
      console.log(`${pre(T)} caller keluar total dari ${label(t.mint)} setelah ${fmtDur(hold)} (median baru ${fmtDur(median(T.history.slice(-20)))})`);
    }
  };
  /** False only for txs whose logs show nothing but token/system bookkeeping (no DEX instruction at all). */
  const BORING_IX = new Set(["InitializeAccount", "InitializeAccount2", "InitializeAccount3", "GetAccountDataSize", "InitializeImmutableOwner", "Transfer", "TransferChecked", "CloseAccount", "SyncNative", "Create", "CreateIdempotent", "Approve", "Revoke", "MintTo", "Burn", "BurnChecked", "SetComputeUnitLimit", "SetComputeUnitPrice", "ValidateNonce", "AdvanceNonceAccount", "Memo"]);
  const TE_DISC = createHash("sha256").update("event:TradeEvent").digest().subarray(0, 8);
  const maybeSwap = (logs: string[], w: string) => {
    // A Pump.fun trade: only interesting when he is the trader (others' trades that merely mention him are noise).
    // Only events Pump.fun itself wrote: Raydium LaunchLab logs a "TradeEvent" with the same discriminator but another layout,
    // and reading it as Pump.fun skipped his LaunchLab buys until the poll found them (8-21 s late).
    const users = pumpTradeEvents(logs, TE_DISC).map((b) => b58(b.subarray(57, 89)));
    if (users.length) return users.includes(w);
    if (logs.some((l) => l.includes("ray_log"))) return true; // Raydium AMM v4 logs no instruction names
    const ix = logs.flatMap((l) => { const m = l.match(/Instruction: (\w+)/); return m ? [m[1]!] : []; });
    return ix.some((n) => !BORING_IX.has(n));
  };
  const handle = async (T: Target, sig: string) => {
    const tx = await T.txs.fetch(sig); // retries; a failed one stays pending and the poll below tries it again
    if (tx) for (const t of tradesOf(tx, sig, T.w)) onTrade(T, t);
  };

  /** Puts the positions from before the restart back: finishes sells that were running and sets the planned sells again. */
  let mainTimer: NodeJS.Timeout | null = null;
  const restore = async (p: SavedPosition) => {
    const T = byWallet.get(p.wallet)!;
    if (!(await tokenName(p.mint)) && p.name) names.set(p.mint, p.name);
    if (p.lastPx && !lastPx.has(p.mint)) lastPx.set(p.mint, p.lastPx);
    const c = p.cicil, sn = c?.snap;
    const st: Live = {
      restored: true, buySig: p.buySig, applied: new Set(p.applied), pos: p.pos, peak: p.peak, peakSinceEntry: p.peakSinceEntry,
      firstBuy: p.firstBuy, lastBuy: p.lastBuy, ourEntry: p.ourEntry, entryMs: p.entryMs, sellAt: p.sellAt, paper: p.paper, sellTimer: null,
      closed: p.idealPnl !== null, holdRecorded: false, extended: p.extended, realDone: p.realDone,
      realRes: p.real ?? { ok: false, why: "trader restart saat beli diproses", feeSol: REAL.prio + REAL.base },
      ...(p.extWhy ? { extWhy: p.extWhy } : {}), ...(p.idealPnl !== null ? { idealPnl: p.idealPnl } : {}),
      ...(c && sn ? { cicil: { total: c.total, solIn: c.solIn, left: sn.left, out: sn.out, sells: sn.sells, steps: [...sn.steps], seen: new Set(sn.seen), pending: 0, done: c.logged, logged: c.logged, snap: sn, todo: c.todo } } : {}),
      ...(p.sellWhy ? { sellWhy: p.sellWhy } : {}),
    };
    st.real = Promise.resolve(st.realRes!);
    T.state.set(p.mint, st); restoring.delete(p);
    owned.set(p.mint, { label: T.label, at: p.entryMs / 1000 });
    const r = resumeAt(p, Date.now()), late = "overdueS" in r;
    const next = late ? `waktu jualnya sudah lewat ${fmtDur(r.overdueS)} → dijual sekarang` : `jual otomatis jam ${clock(p.sellAt)} ${TZ_LBL}`;
    say(`${pre(T)} POSISI DILANJUTKAN ${label(p.mint)}: masuk ${clock(p.entryMs)} · ${next}`,
      `${tgHead("♻️", T.label, "POSISI DILANJUTKAN")}\n${tgTokShort(p.mint)}\n🕐 Masuk ${clock(p.entryMs)} ${TZ_LBL} · ⏰ ${esc(next)}`);
    if (st.idealPnl !== undefined && !st.realDone) { // the ideal sell was recorded, the realistic one was still on its way
      const px = (await priceOrLast(p.mint, 20_000))?.price ?? p.paper.buyPx;
      void drySell(T, p.mint, st.buySig ?? "", sp0, px).catch(() => null);
      const rr = await realExit(T, st, p.mint, "dilanjutkan setelah restart", px, (await withTimeout(solUsd(), 6000)) ?? sp0);
      say(`${pre(T)} ${label(p.mint)} || ${rr.text}`, `${tgHead("🧪", T.label, "REALISTIS SELESAI")}\n${tgTokShort(p.mint)}\n${rr.html}`);
    }
    for (const x of st.cicil?.todo.splice(0) ?? []) void cicilSell(T, p.mint, x.fr, x.key, x.why); // sells that were running
    if (p.sellWhy) void paperSell(T, p.mint, p.sellWhy);
    if (late) { sellAll(T, p.mint, `rencana (terlambat ${fmtDur(r.overdueS)}, trader mati)`); return; }
    st.sellTimer = setTimeout(() => void planned(T, p.mint, st), r.sellInMs);
    // What did he do while we were away? Read his txs since the buy that opened this position, oldest first.
    if (!p.buySig) return;
    const sigs = await (T.noisy
      ? okTxs(T.w, { pages: 5, since: p.firstBuy }).then((l) => l.map(({ sig, tx }) => ({ signature: sig, err: null, blockTime: tx.blockTime ?? null })))
      : provider.getSignatures(T.w, { until: keySignature(p.buySig), limit: 1000 })).catch(() => null);
    if (!sigs) console.log(`${pre(T)} [peringatan] riwayat selama trader mati tidak terbaca untuk ${label(p.mint)}`);
    const todo = [keySignature(p.buySig), ...(sigs ?? []).filter((x) => !x.err && (x.blockTime ?? Infinity) >= p.firstBuy).map((x) => x.signature).reverse()];
    for (const sig of todo) if (!st.applied.has(sig)) await handle(T, sig);
  };
  // Both streams prove that data arrives and replace themselves when it does not (see log-stream.ts). While one is down the
  // poll below runs faster, and right after it is back the poll reads what was missed.
  const wsUrl = process.env.SOLANA_WS_URL || "wss://api.mainnet-beta.solana.com";
  const newStream = (name: string, commitment: "processed" | "confirmed", onLogs: (e: LogEvent) => void) => new LogStream({
    url: wsUrl, wallets: targets.filter((T) => !T.noisy).map((T) => T.w), commitment, onLogs,
    onLive: (ms) => { console.log(`   ${name}: data masuk${ms > 1000 ? ` (setelah ${fmtDur(ms / 1000)})` : ""} · ${targets.length} target`); pollAll(); },
    onDown: (why) => { console.log(`   ${name}: terputus (${why}) → menyambung ulang`); pollAll(); },
  });
  const slowStream = newStream("jalur biasa", "confirmed", (nt) => { const T = byWallet.get(nt.wallet); if (T && !nt.err) {
    // Wallets that are mentioned in many txs they did not sign (transfers to them, account setup, bot traffic)
    // would fill the RPC queue: fetch only txs whose logs look like a swap.
    if (!maybeSwap(nt.logs, T.w)) { useRpc(`stream-dilewati-bukan-swap-${T.label}`); return; }
    if (provider.queued > 300) { useRpc(`stream-dilewati-antrean-${T.label}`); return; } // the poll still catches his own txs
    void handle(T, nt.signature);
  } });
  // Safety poll for missed notifications (spread over the interval so the RPC load stays flat).
  const POLL_MS = Math.max(20_000, targets.length * 5_000);
  let pi = 0;
  const pollOne = async (T: Target) => {
    if (T.noisy) { for (const sig of T.txs.pending()) void handle(T, sig); return; } // his own watch below does the rest
    for (const sig of T.txs.pending()) void handle(T, sig);
    useRpc(`poll-sigs-${T.label}`);
    const sigs = await provider.getSignatures(T.w, { ...(T.lastSig ? { until: T.lastSig } : {}), limit: 100 }).catch(() => []);
    if (sigs[0]) T.lastSig = sigs[0].signature;
    const mine = [...sigs].reverse().filter((s) => !s.err);
    for (const s of mine) if (s.blockTime) for (const x of [slowStream, fastStream]) x.expect(s.signature, s.blockTime * 1000);
    for (const s of mine) await handle(T, s.signature);
  };
  let pollTimer: NodeJS.Timeout | null = null, pollStop = false;
  const pollTick = () => {
    void pollOne(targets[pi++ % targets.length]!).catch(() => {});
    const step = POLL_MS / targets.length;
    pollTimer = setTimeout(pollTick, fastStream.live && slowStream.live ? step : Math.min(step, 1500));
  };
  const pollAll = () => { if (pollStop || !pollTimer) return; for (const T of targets) if (T.lastSig) void pollOne(T).catch(() => {}); };

  // FAST PATH (Helius free tier max speed): logsSubscribe at "processed" for every target and decode the
  // Pump.fun TradeEvent ("Program data:" log) -> mint, SOL, buy/sell, user, without waiting for the confirmed tx.
  const TRADE_DISC = createHash("sha256").update("event:TradeEvent").digest().subarray(0, 8);
  const lags: number[] = [];
  const onFast = (T: Target, ev: { mint: string; sol: number; tok: number; isBuy: boolean; ts: number; sig: string; vSol: number; vTok: number }) => {
    const lag = Math.max(0, Date.now() / 1000 - ev.ts);
    lags.push(lag);
    if (ev.vSol > 0 && ev.vTok > 0) evPx.set(ev.mint, { vQuote: ev.vSol, vTok: ev.vTok, at: Date.now() });
    const st = T.state.get(ev.mint);
    if (!ev.isBuy) T.soldAt.set(ev.mint, Math.max(T.soldAt.get(ev.mint) ?? 0, ev.ts));
    if (!ev.isBuy) mainCallerSold(T, ev.mint, ev.ts, `caller jual (cepat, ${lag.toFixed(1)}s) saat perpanjangan`);
    if (!T.ready && !st) return; // the confirmed path keeps it for later
    if (ev.isBuy && T.ready && (!st || canReopen(st, ev.ts))) {
      startNew(T, { mint: ev.mint, t: ev.ts, slot: 0, sig: ev.sig, v: 0, sol: -ev.sol, stable: 0, pre: 0, ata: null }, ` (cepat, ${lag.toFixed(1)}s setelah tx dia)`, st);
      return;
    }
    if (ev.isBuy && st) st.lastBuy = Math.max(st.lastBuy ?? 0, ev.ts);
    if (!ev.isBuy && st && EXIT_AT > 0 && st.cicil && st.pos > 0) void cicilSell(T, ev.mint, ev.tok / st.pos, ev.sig, `caller jual (cepat, ${lag.toFixed(1)}s)`);
    if (!ev.isBuy && st && !st.closed && EXIT_AT > 0) {
      const small = st.peak > 0 && ev.tok < st.pos * 0.1;
      if (small && !st.extended) return; // a small sell: not "he sold" (during the holder extension any sell counts)
      if (st.paper) void paperSell(T, ev.mint, `caller jual (cepat, ${lag.toFixed(1)}s)${small ? " saat perpanjangan" : ""}`);
      else st.closed = true; // he sold before our paper buy went through: cancel it
    }
  };
  const fastStream = newStream("jalur cepat", "processed", (nt) => {
    const T = byWallet.get(nt.wallet);
    if (!T || nt.err) return;
    for (const b of pumpTradeEvents(nt.logs, TRADE_DISC)) { // Pump.fun's own events only (LaunchLab shares the discriminator)
      if (b58(b.subarray(57, 89)) !== T.w) continue; // a trade by someone else in the same tx
      onFast(T, { mint: b58(b.subarray(8, 40)), sol: Number(b.readBigUInt64LE(40)) / 1e9, tok: Number(b.readBigUInt64LE(48)) / 1e6, isBuy: b[56] === 1, ts: Number(b.readBigInt64LE(89)), sig: nt.signature, vSol: Number(b.readBigUInt64LE(97)), vTok: Number(b.readBigUInt64LE(105)) });
    }
  });
  slowStream.start(); fastStream.start(); pollTick();
  // Noisy targets: a balance change in slot S -> the successful txs of slot S from his signature list (cheap), else okTxs.
  const catchUp = async (T: Target) => {
    const from = T.lastSlot + 1, l = await okTxs(T.w, { pages: 3, slot: from });
    for (const { sig, tx } of l.reverse()) { T.lastSlot = Math.max(T.lastSlot, tx.slot); await handle(T, sig); }
  };
  const atSlot = async (T: Target, slot: number) => {
    for (let i = 0; i < 4; i++) {
      if (i) await sleep(400 * i);
      const hits: string[] = []; let before: string | undefined, reached = false;
      for (let page = 0; page < 3 && !reached; page++) {
        useRpc(`saldo-sigs-${T.label}`);
        const b: SignatureInfo[] = await provider.getSignatures(T.w, { limit: 1000, ...(before ? { before } : {}) }).catch(() => []);
        if (!b.length) break;
        hits.push(...b.filter((s) => !s.err && s.slot === slot).map((s) => s.signature));
        reached = b[b.length - 1]!.slot < slot || b.length < 1000;
        before = b[b.length - 1]!.signature;
      }
      if (hits.length) { T.lastSlot = Math.max(T.lastSlot, slot); for (const sig of hits.reverse()) await handle(T, sig); return; }
    }
    await catchUp(T);
  };
  const watches = targets.filter((T) => T.noisy).map((T) => {
    const bad = (e: Error) => console.log(`${pre(T)} [peringatan] perubahan saldo tidak terbaca: ${e.message.slice(0, 120)}`);
    const compare = async () => { // missed while disconnected?
      const b = await provider.rpc<{ value: number }>("getBalance", [T.w, { commitment: "confirmed" }]);
      if (x.check(b.value)) await catchUp(T);
    };
    const x: AccountWatch = new AccountWatch({ url: wsUrl, address: T.w, onChange: (slot) => void atSlot(T, slot).catch(bad),
      onLive: () => { console.log(`   jalur saldo [${T.label}]: tersambung`); void compare().catch(bad); },
      onDown: (why) => console.log(`   jalur saldo [${T.label}]: terputus (${why}) → menyambung ulang`) });
    x.start();
    const timer = setInterval(() => void compare().catch(bad), 120_000);
    return { stop: () => { clearInterval(timer); x.stop(); } };
  });
  // A stream that stays down for a minute is reported, and so is its return.
  const warned = new Set<string>();
  const streams = [["Jalur cepat", fastStream], ["Jalur biasa", slowStream]] as const;
  const streamTimer = setInterval(() => {
    for (const [name, x] of streams) {
      if (x.downMs > STREAM_WARN_MS && !warned.has(name)) {
        warned.add(name);
        say(`[peringatan] ${name} mati ${fmtDur(x.downMs / 1000)}: ${x.reason}`, `⚠️ <b>${name} terputus</b> sejak ${fmtDur(x.downMs / 1000)} lalu\n${esc(x.reason)}\nTerus menyambung ulang. Sementara itu transaksi target dicek lebih sering, deteksi bisa telat beberapa detik.`);
      } else if (x.live && warned.delete(name)) say(`[info] ${name} pulih`, `✅ <b>${name} pulih</b>, deteksi kembali normal.`);
    }
  }, Math.min(10_000, STREAM_WARN_MS));
  // RPC queue watch: every call shares one rate-limited FIFO queue; a long queue delays detection and price lookups.
  // Every 2 minutes with a long queue: queue size, current rate, 429s and the RPC calls by origin since the last report.
  let queueWarnAt = 0, prevUse: Record<string, number> = {}, prev429 = 0;
  const queueTimer = setInterval(() => {
    const q = provider.queued;
    if (q < 25 || Date.now() - queueWarnAt < 120_000) return;
    const mins = queueWarnAt ? (Date.now() - queueWarnAt) / 60_000 : 0;
    queueWarnAt = Date.now();
    const d = Object.entries(rpcUse).map(([k, v]) => [k, v - (prevUse[k] ?? 0)] as const).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const c429 = rpcMetrics.counters["rpc_429"] ?? 0;
    console.log(`[peringatan] antrean RPC menumpuk: ${q} request menunggu (deteksi & harga bisa telat) · laju ${provider.currentRps.toFixed(1)}/dtk · 429: +${c429 - prev429}${mins ? ` · ${mins.toFixed(1)} mnt terakhir` : ""}: ${d.map(([k, v]) => `${k} ${v}`).join(", ") || "-"}`);
    prevUse = { ...rpcUse }; prev429 = c429;
  }, 10_000);
  const quotaId = process.env.HELIUS_PROJECT_ID?.trim();
  let quotaErrAt = 0;
  const quotaRead = async () => {
    if (!quotaId) return;
    try {
      const first = !quota.usage, ev = quota.read(await fetchUsage(process.env.SOLANA_RPC_URL ?? "", quotaId));
      if (first) console.log(`[kuota] Helius: ${quotaTxt()} · peringatan mulai ${quota.warnPct}%`);
      if (ev === "warn") quotaWarn();
      if (ev === "recovered") quotaBack();
      quotaStop();
    } catch (e) { if (Date.now() - quotaErrAt > 3_600_000) { quotaErrAt = Date.now(); console.log(`[peringatan] kuota Helius tidak terbaca: ${(e as Error).message}`); } }
  };
  const quotaBack = () => say("[info] kuota Helius tersedia lagi", "✅ <b>Kuota Helius tersedia lagi.</b>\nMainnet tidak menyala sendiri: kirim /mainnetlanjut kalau mau.");
  if (!quotaId) console.log("[kuota] HELIUS_PROJECT_ID belum diisi: peringatan sebelum habis tidak aktif (kuota habis tetap terdeteksi)");
  void quotaRead();
  const quotaTimer = setInterval(() => void quotaRead(), 600_000);
  const quotaTick = setInterval(() => { if (quota.tick()) quotaBack(); quotaStop(); sleepStop(); }, 5_000);
  // Daily tier ranking: right after each local midnight, for the day that just ended.
  let rankTimer: NodeJS.Timeout | null = null;
  const scheduleRank = () => {
    const now = new Date(), next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    rankTimer = setTimeout(() => {
      const d = localDay(new Date(Date.now() - 60_000));
      for (const v of VARIANTS) { const r = dailyRanking(list, d, v); say(`\n${r.text}\n`, r.html); }
      scheduleRank();
    }, next.getTime() - now.getTime());
  };
  scheduleRank();
  // Telegram commands (only chats in TELEGRAM_ALLOWED_CHAT_IDS are answered): /sell <token>, /posisi, /help
  const openPositions = () => targets.flatMap((T) => [...T.state.entries()]
    .filter(([, st]) => st.paper && (!st.closed || (st.cicil && !st.cicil.done)))
    .map(([mint, st]) => ({ T, mint, st })));
  const posLine = (p: ReturnType<typeof openPositions>[number]) =>
    `• [${esc(p.T.label)}] ${tgLabel(p.mint)} · masuk ${p.st.entryMs ? clock(p.st.entryMs) : "?"} (${holdTxt(p.st.entryMs ? (Date.now() - p.st.entryMs) / 1000 : 0)})${p.st.sellAt ? ` · jual jam ${clock(p.st.sellAt)}` : ""}${p.st.closed ? " · <i>hanya sisa cicil</i>" : ""}`;
  if (tg) {
    const back: TgButton[] = [{ text: "⬅️ Menu", run: "menu" }];
    tg.command("sell", async (args) => {
      const q = args.join(" ").trim().toLowerCase();
      const open = openPositions();
      // real positions held by /perpanjang after their paper position was sold
      const held = (mBook?.data.positions ?? []).filter((p) => !open.some((o) => o.mint === p.mint && !o.st.closed));
      const list = () => [...open.map(posLine), ...held.map((p) => `• 💰 [${esc(p.label)}] ${tgLabel(p.mint)} · uang asli${p.extUntil ? ` · ditahan sampai ${clock(p.extUntil)}` : ""}`)].join("\n");
      if (!open.length && !held.length) return "📭 Tidak ada posisi yang terbuka.";
      if (!q) return `Pakai: <code>/sell nama_token</code> (nama, simbol, atau alamat token)\n\n📂 Posisi terbuka:\n${list()}`;
      const nameOf = (m: string) => (names.get(m) ?? "").toLowerCase();
      const symOf = (m: string) => (nameOf(m).split(" (")[0] ?? "").trim();
      const real = held.filter((p) => p.mint.toLowerCase() === q || symOf(p.mint) === q.replace(/^\$/, "") || (q.length >= 4 && (p.mint.toLowerCase().startsWith(q) || p.mint.toLowerCase().endsWith(q))) || nameOf(p.mint).includes(q));
      if (real.length === 1) {
        const r = real[0]!;
        console.log(`[mainnet] [${r.label}] JUAL MANUAL lewat Telegram: ${label(r.mint)}`);
        void mainSell(r.label, r.mint, r.key, MANUAL_WHY).catch((e) => console.log(`[mainnet] ${(e as Error).message}`));
        for (const p of open.filter((o) => o.mint === r.mint)) void cicilSell(p.T, p.mint, 1, null, MANUAL_WHY);
        return `🖐 Menjual uang asli ${tgLabel(r.mint)} sekarang… hasilnya menyusul di pesan MAINNET JUAL.`;
      }
      // best match first: exact address / symbol, then prefix of the address, then any part of the name
      let hit = open.filter((p) => p.mint.toLowerCase() === q || symOf(p.mint) === q || symOf(p.mint) === q.replace(/^\$/, ""));
      if (!hit.length) hit = open.filter((p) => q.length >= 4 && (p.mint.toLowerCase().startsWith(q) || p.mint.toLowerCase().endsWith(q)));
      if (!hit.length) hit = open.filter((p) => nameOf(p.mint).includes(q));
      if (!hit.length) return `❓ Tidak ada posisi terbuka yang cocok dengan "<b>${esc(q)}</b>".\n\n📂 Posisi terbuka:\n${list()}`;
      const mints = [...new Set(hit.map((p) => p.mint))];
      if (mints.length > 1) return `⚠️ Ada ${mints.length} token yang cocok. Ketik lebih spesifik (misalnya 4 huruf awal alamatnya):\n${hit.map(posLine).join("\n")}`;
      for (const p of hit) {
        console.log(`${pre(p.T)} JUAL MANUAL lewat Telegram: ${label(p.mint)}`);
        void paperSell(p.T, p.mint, MANUAL_WHY);
        void cicilSell(p.T, p.mint, 1, null, MANUAL_WHY);
      }
      return `🖐 Menjual ${tgLabel(mints[0]!)} sekarang (ideal, realistis & cicil)… hasilnya menyusul di pesan DEVNET SELL.`;
    });
    const sellEverything = (why: string) => { const open = openPositions(); for (const p of open) sellAll(p.T, p.mint, why); return open.length; };
    const setStopped = (stopped: boolean) => { control.stopped = stopped; control.since = new Date().toISOString(); saveControl(CONTROL_FILE, control); console.log(`[kendali] ${stopped ? "DIHENTIKAN: tidak beli token baru" : "DILANJUTKAN"}`); };
    tg.command("stop", async () => {
      setStopped(true);
      const k = openPositions().length;
      return `⛔ <b>Trader dihentikan: tidak beli token baru.</b>\n${k ? `📂 ${k} posisi terbuka tetap dijaga dan dijual sesuai aturan.` : "📭 Tidak ada posisi terbuka."}\nTetap berhenti walaupun VPS restart.\n\n/lanjut → mulai beli lagi\n/darurat → jual semua sekarang`;
    });
    tg.command("darurat", async () => {
      setStopped(true);
      if (mBook) mBook.off();
      const k = sellEverything(EMERGENCY_WHY);
      for (const p of [...(mBook?.data.positions ?? [])]) void mainSell(p.label, p.mint, p.key, EMERGENCY_WHY).catch((e) => console.log(`[mainnet] ${(e as Error).message}`)); // also those held by /perpanjang
      return `🚨 <b>BERHENTI DARURAT</b>\n⛔ Tidak beli token baru.\n${k ? `🖐 Menjual semua ${k} posisi sekarang… hasilnya menyusul.` : "📭 Tidak ada posisi terbuka."}\n\n/lanjut → mulai beli lagi`;
    });
    /** Switches real buying on: normal (/mainnetlanjut), or with its own loss limit (/modetidur). */
    const mainCheck = (sleepUsd: number | null): string | null => {
      if (!main || !mBook) return `💰 Mainnet tidak tersedia: ${esc(mainErr)}.`;
      if (control.stopped) return `⛔ Trader sedang dihentikan. Ketik /lanjut dulu, baru ${sleepUsd === null ? "/mainnetlanjut" : "/modetidur"}.`;
      if (quota.blocked) return `⛔ Mainnet tetap mati: kuota Helius ${quota.exhausted ? "habis" : esc(quotaTxt())}. Isi kuota atau ganti key dulu.`;
      if (mBook.limitHit) return `⛔ Batas rugi harian sudah tercapai (${esc(mainDay())}). Bisa dinyalakan lagi besok.`;
      return null;
    };
    const mainOn = async (sleepUsd: number | null) => {
      const no0 = mainCheck(sleepUsd);
      if (no0 || !main || !mBook) return no0 ?? "";
      const [bal, sp] = await Promise.all([main.balanceSol().catch(() => null), solUsd().catch(() => sp0)]);
      if (sleepUsd === null) mBook.on(); else mBook.startSleep(sleepUsd);
      console.log(`[mainnet] DINYALAKAN lewat Telegram${sleepUsd === null ? "" : ` · mode tidur, batas rugi $${sleepUsd}`}`);
      const no = mBook.refuse(bal, MAINNET.usd / sp);
      const left = Math.max(0, MAINNET.dailyLossUsd + mBook.data.pnlUsd);
      return [sleepUsd === null ? "🟢 <b>MAINNET MENYALA</b> · uang asli" : `😴 <b>MODE TIDUR MENYALA</b> · uang asli\n🛑 Batas rugi bersih: <b>−$${sleepUsd}</b> (mulai dari $0 sekarang, untung mengurangi rugi)\n⏳ Batas tercapai → tunggu posisi kosong → mainnet mati sampai kamu nyalakan lagi\n⚠️ Trade terakhir bisa membuat rugi sedikit melewati batas${left < sleepUsd ? `\n📅 Batas rugi harian tetap berlaku dan lebih dulu tercapai: sisa hari ini $${left.toFixed(2)}` : ""}`, `👛 <code>${main.address}</code>`, `💰 Saldo: ${bal === null ? "tidak terbaca" : `${bal.toFixed(4)} SOL (≈ $${(bal * sp).toFixed(2)})`}`,
        `🎯 Hanya ${[...MAINNET.labels].map(esc).join(", ")} · $${MAINNET.usd}/trade · maksimal ${mBook.maxOpen} posisi`, "🪜 Jual ikut cicil target · /sell nama_token → jual sisanya", `📅 ${esc(mainDay())}`, mainGoalLine(), ...(no ? [`⚠️ ${esc(no)}`] : []),
        "Mati lagi otomatis kalau bot restart. /mainnetstop untuk mematikan."].join("\n");
    };
    /** Every way to switch real buying on goes through here: with LIVE_PASSWORD set, the password is asked first. */
    const askLive = async (sleepUsd: number | null, chatId: number) => {
      const no = mainCheck(sleepUsd);
      if (no) return no;
      if (!liveLock.ready) return mainOn(sleepUsd); // TRADING_MODE=live without a password: as before
      const locked = () => `🔒 Terlalu banyak password salah. Terkunci ${Math.ceil(liveLock.lockedMs / 60_000)} menit lagi.`;
      if (liveLock.lockedMs) return locked();
      if (chatId <= 0) return "🔒 Uang asli hanya bisa dinyalakan dari chat pribadi dengan bot, bukan dari grup.";
      tg.askSecret(chatId, 120_000, async (pw) => {
        const r = liveLock.try(pw);
        if (r === "ok") return mainOn(sleepUsd);
        console.log(`[mainnet] password salah di Telegram${r === "locked" ? " · terkunci" : ""}`);
        if (r === "wrong") return { text: "❌ Password salah. Uang asli tetap mati.", buttons: [[{ text: "🔁 Coba lagi", run: sleepUsd === null ? "live" : `modetidur ${sleepUsd}` }, { text: "⬅️ Menu", run: "menu" }]] };
        return locked();
      });
      return { text: [`🔐 <b>Nyalakan UANG ASLI?</b>`, `💵 $${MAINNET.usd}/trade · maksimal ${sleepUsd === null ? MAINNET.maxOpen : 1} posisi · hanya ${[...MAINNET.labels].map(esc).join(", ")}`,
        `🛑 Batas rugi −$${MAINNET.dailyLossUsd}/hari${sleepUsd === null ? "" : ` · mode tidur −$${sleepUsd}`}`, "",
        "Ketik password-nya sekarang (waktu 2 menit). Pesanmu langsung dihapus dari chat."].join("\n"), buttons: [[{ text: "✖️ Batal", run: "batal" }]] };
    };
    tg.command("mainnetlanjut", (_a, chatId) => askLive(null, chatId));
    tg.command("live", (_a, chatId) => askLive(null, chatId));
    tg.command("batal", async () => ({ text: "✖️ Dibatalkan. Tidak ada yang berubah.", buttons: [[{ text: "⬅️ Menu", run: "menu" }]] }));
    /** Ends sleep mode and real buying with it: going on without the limit the user set must be their own choice. */
    const sleepOff = () => {
      if (!mBook) return `💰 Mainnet tidak tersedia: ${esc(mainErr)}.`;
      const s = mBook.data.sleep;
      if (!s) return `😴 Mode tidur memang tidak aktif. Mainnet ${mBook.enabled ? "tetap 🟢 menyala (mode biasa). /mainnetstop untuk mematikan" : "⛔ mati"}.`;
      mBook.off();
      console.log("[mainnet] DIMATIKAN lewat Telegram: mode tidur dimatikan");
      const k = mBook.data.positions.length;
      return `⛔ <b>MODE TIDUR DIMATIKAN</b>: mainnet mati, tidak beli dengan uang asli.\n📊 Selama mode tidur: ${usdSigned(s.pnlUsd)} dari ${s.trades} trade (batas −$${s.limitUsd})\n${k ? `📂 ${k} posisi uang asli tetap dijual sesuai aturan (/sell untuk jual sekarang).` : "📭 Tidak ada posisi uang asli."}\n/mainnetlanjut → nyalakan mode biasa`;
    };
    tg.command("modetidurmati", async () => sleepOff());
    tg.command("modetidur", async (args, chatId) => {
      if (/^(mati|off|stop)$/i.test(args[0] ?? "")) return sleepOff();
      const usd = parseLossUsd(args.join(" "));
      if (usd !== null) return askLive(usd, chatId);
      return `😴 Pakai: <code>/modetidur 4</code> → nyalakan uang asli dengan batas rugi bersih $4 (minimal $0.1).\nBatas tercapai → tunggu posisi kosong → mainnet mati sampai kamu nyalakan lagi.\n${mBook?.data.sleep ? `🟢 Sedang aktif${esc(sleepTxt())}\n/modetidurmati → matikan` : "⛔ Mode tidur sedang tidak aktif."}`;
    });
    tg.command("perpanjang", async (args) => {
      if (!main || !mBook) return `💰 Mainnet tidak tersedia: ${esc(mainErr)}.`;
      const all = mBook.data.positions;
      if (!all.length) return "📭 Tidak ada posisi uang asli yang terbuka, jadi tidak ada yang diperpanjang.";
      // "5", "5 menit", "(5)" → all real positions; "5 chemo" / "5 menit chemo" → only that token
      const unit = /^(m|mnt|menit)$/i.test(args[1] ?? "") ? 2 : 1;
      const min = parseMinutes(args.slice(0, unit).join(" ")), q = args.slice(unit).join(" ").trim().toLowerCase();
      if (min === null) return "Pakai: <code>/perpanjang 5</code> → tahan semua posisi uang asli 5 menit lebih lama (0.1 sampai 60 menit).\n<code>/perpanjang 5 nama_token</code> → hanya token itu.\nKalau target jual, tetap ikut jual.";
      const nm = (m: string) => (names.get(m) ?? "").toLowerCase();
      const ps = q ? all.filter((p) => p.mint.toLowerCase().startsWith(q) || p.mint.toLowerCase() === q || nm(p.mint).includes(q.replace(/^\$/, ""))) : all;
      if (!ps.length) return `❓ Tidak ada posisi uang asli yang cocok dengan "<b>${esc(q)}</b>".\n${all.map((p) => "• " + tgLabel(p.mint)).join("\n")}`;
      return ps.map((p) => {
        const tok = `💰 <b>[${esc(p.label)}]</b> ${tgLabel(p.mint)}`;
        if (p.state === "buying") return `${tok}\n⏳ Pembelian masih diproses. Coba lagi beberapa detik lagi.`;
        if (p.state === "selling" || mainSelling.has(p.key)) return `${tok}\n❕ Sudah sedang dijual, tidak bisa diperpanjang.`;
        const st = targets.flatMap((T) => [...T.state.values()]).find((x) => x.paper && !x.closed && x.buySig === p.key);
        const { until, capped } = extendUntil(p, st?.sellAt ?? null, min, Date.now());
        mBook.update(p.key, (x) => { x.extUntil = until; });
        console.log(`[mainnet] [${p.label}] ${label(p.mint)} DIPERPANJANG ${min} mnt lewat Telegram → ${clock(until)} ${TZ_LBL}`);
        return `⏳ <b>MAINNET DIPERPANJANG ${min} MENIT</b>\n${tok}\n⏰ Jual otomatis uang asli jam <b>${clock(until)}</b> ${TZ_LBL}${capped ? " (batas paling lama 2 jam sejak beli)" : ""}\n🏃 Kalau target jual (berapa pun jumlahnya), uang asli tetap ikut dijual semua.\n📋 Devnet tidak berubah.\n<i>/sell nama_token → jual sekarang</i>`;
      }).join("\n\n");
    });
    const goalButtons = (cmd: string, now: number): TgButton[][] => [[25, 50, 100, 200].map((v) => ({ text: `${v === now ? "✅ " : ""}$${v}`, run: `${cmd} ${v}` }))];
    tg.command("mainnettarget", async (args) => {
      if (!mBook) return `💰 Mainnet tidak tersedia: ${esc(mainErr)}.`;
      if ((args[0] ?? "").toLowerCase() === "reset") {
        const old = mBook.resetGoal();
        console.log(`[mainnet] target direset lewat Telegram (lama: ${usdSigned(old.pnlUsd)}, ${old.trades} trade)`);
        return `🔄 Target mainnet lama disimpan (${usdSigned(old.pnlUsd)}, ${old.trades} trade). Target baru $${mBook.goal.goalUsd} mulai dari $0.`;
      }
      if (args.length) {
        const usd = parseGoalUsd(args.join(" ")), before = mBook.goal.goalUsd;
        if (usd === null) return "❌ Angka target tidak terbaca. Contoh: <code>/mainnettarget 100</code> (dari $1 sampai $100.000).";
        mBook.setGoalUsd(usd);
        console.log(`[mainnet] target diubah lewat Telegram: $${before} → $${usd}`);
        return `✅ Target uang asli diubah dari $${before} menjadi <b>$${usd}</b>. Hasil sejauh ini tetap dihitung.\n${mainGoalLine()}`;
      }
      const g = mBook.goal;
      return { buttons: goalButtons("mainnettarget", g.goalUsd), text: [`🏆 <b>Target untung uang asli: $${g.goalUsd}</b> (hanya ${[...MAINNET.labels].map(esc).join(", ")})`,
        `📅 Sejak ${esc(g.since.slice(0, 16).replace("T", " "))} UTC · tidak ter-reset saat restart`, mainGoalLine(),
        ...(g.reached ? [`✅ Tercapai ${esc(g.reached.slice(0, 16).replace("T", " "))} UTC`] : []),
        `📅 ${esc(mainDay())}`, "Ubah target lewat tombol, atau ketik <code>/mainnettarget 75</code>.", "<i>/mainnettarget reset → simpan yang lama, mulai lagi dari $0</i>"].join("\n") };
    });
    const mainStop = async () => {
      if (!mBook) return `💰 Mainnet tidak tersedia: ${esc(mainErr)}.`;
      mBook.off();
      console.log("[mainnet] DIMATIKAN lewat Telegram");
      const k = mBook.data.positions.length;
      return `⛔ <b>MAINNET MATI</b>: tidak beli dengan uang asli.\n${k ? `📂 ${k} posisi uang asli tetap dijual sesuai aturan (/sell untuk jual sekarang).` : "📭 Tidak ada posisi uang asli."}\n📅 ${esc(mainDay())}`;
    };
    tg.command("mainnetstop", mainStop);
    tg.command("simulasi", async () => (mBook?.enabled ? mainStop() : "🧪 Bot memang sedang simulasi. Uang asli mati."));
    tg.command("mainnet", async () => {
      if (!main || !mBook) return `💰 Mainnet tidak tersedia: ${esc(mainErr)}.`;
      const [bal, sp] = await Promise.all([main.balanceSol().catch(() => null), solUsd().catch(() => sp0)]);
      return [mBook.enabled ? "🟢 <b>MAINNET MENYALA</b>" : "⛔ <b>MAINNET MATI</b> (/mainnetlanjut)", `👛 <code>${main.address}</code>`,
        `💰 Saldo: ${bal === null ? "tidak terbaca" : `${bal.toFixed(4)} SOL (≈ $${(bal * sp).toFixed(2)})`}`, `🎯 Hanya ${[...MAINNET.labels].map(esc).join(", ")} · $${MAINNET.usd}/trade`,
        `📅 ${esc(mainDay())}`, mainGoalLine(), ...mBook.data.positions.map((p) => `📂 ${tgLabel(p.mint)} · ${p.state} sejak ${clock(p.at)}${p.extUntil ? ` · ⏳ ditahan sampai ${clock(p.extUntil)}` : ""}`)].join("\n");
    });
    tg.command("lanjut", async () => {
      if (!control.stopped) return "🟢 Trader memang sedang jalan.";
      setStopped(false);
      return "🟢 <b>Trader lanjut.</b> Beli baru dari target diikuti lagi.";
    });
    tg.command("status", async () => {
      const f = followed(), wait = f.filter((T) => !T.ready);
      return [
        control.stopped ? `⛔ <b>Dihentikan</b>${control.since ? ` sejak ${clock(Date.parse(control.since))} ${TZ_LBL}` : ""}: tidak beli token baru (/lanjut)` : "🟢 <b>Trader jalan</b>",
        `🎯 Target siap: ${f.length - wait.length}/${f.length}${wait.length ? ` · masih belajar: ${wait.map((T) => esc(T.label)).join(", ")}` : ` (${f.map((T) => esc(T.label)).join(", ")})`}`,
        `📂 Posisi terbuka: ${openPositions().length}`,
        mBook ? `💰 Mainnet: ${mBook.enabled ? "🟢 menyala" : "⛔ mati"} · ${esc(mainDay())}${mBook.data.positions.length ? ` · ${mBook.data.positions.length} posisi uang asli` : ""}` : `💰 Mainnet: tidak tersedia (${esc(mainErr)})`,
        `⛽ Kuota Helius: ${quota.exhausted ? "🚨 habis" : quotaId ? esc(quotaTxt()) : "HELIUS_PROJECT_ID belum diisi"}`,
        ...streams.map(([name, x]) => `🔌 ${name}: ${x.live ? `✅ data masuk${x.lastDataAt ? ` (terakhir ${fmtDur((Date.now() - x.lastDataAt) / 1000)} lalu)` : ""}` : `⚠️ terputus ${fmtDur(x.downMs / 1000)} (${esc(x.reason)})`}${x.drops ? ` · ${x.drops}x sambung ulang` : ""}`),
        `⏱ Menyala sejak ${clock(startedMs)} ${TZ_LBL} (${fmtDur((Date.now() - startedMs) / 1000)})`,
      ].join("\n");
    });
    tg.command("posisi", async () => {
      const open = openPositions();
      if (!open.length) return { text: "📭 Tidak ada posisi devnet yang terbuka.", buttons: [back] };
      const sells = [...new Set(open.map((p) => p.mint))].slice(0, 20).map((m) => [{ text: `🖐 Jual ${(names.get(m) ?? m.slice(0, 6)).slice(0, 30)}`, run: `sell ${m}` }]);
      return { text: `📂 <b>Posisi devnet terbuka (${open.length})</b>\n${open.map(posLine).join("\n")}`, buttons: [...sells, back] };
    });
    tg.command("kering", async () => {
      const rows = dryRows(), buys = rows.filter((r) => r["action"] === "BUY"), sells = rows.filter((r) => r["action"] === "SELL");
      if (!rows.length) return dry ? "🧾 Belum ada uji kering. Hasilnya muncul setelah pembelian devnet berikutnya." : "🧾 Uji kering dimatikan.";
      const is = (l: DryRow[], s: string) => l.filter((r) => r["status"] === s);
      const done = sells.filter((r) => r["pnlUsd"] !== ""), pnl = done.reduce((a, r) => a + Number(r["pnlUsd"]), 0), wins = done.filter((r) => Number(r["pnlUsd"]) > 0).length;
      const tested = buys.filter((r) => r["status"] !== "untested").length, un = is(sells, "untested").length;
      const why = new Map<string, number>();
      for (const r of [...is(buys, "fail"), ...is(sells, "fail")]) { const k = `${r["action"] === "BUY" ? "beli" : "jual"}: ${r["why"]}`; why.set(k, (why.get(k) ?? 0) + 1); }
      const diff = is(buys, "ok").filter((r) => Number(r["paperPx"]) > 0).map((r) => (Number(r["dryPx"]) / Number(r["paperPx"]) - 1) * 100);
      return [
        "🧾 <b>Uji kering</b> (order asli disimulasikan, tidak dikirim)",
        `🛒 Beli lolos: <b>${is(buys, "ok").length}/${tested}</b>`,
        `🏁 Jual lolos: <b>${is(sells, "ok").length}/${is(sells, "ok").length + is(sells, "fail").length}</b>`,
        `💵 PnL: <b>${usdSigned(pnl)}</b> dari ${done.length} trade (${wins} menang)`,
        ...(diff.length ? [`📍 Harga beli vs harga pasar saat itu: ${pctSigned(median(diff))} (median, termasuk fee)`] : []),
        ...[...why].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `• ${n}x ${esc(k)}`),
        ...(un ? [`❔ ${un} trade tidak teruji, tidak dihitung`] : []),
      ].join("\n");
    });
    tg.command("saringan", async () => {
      const f = filterSummary(), all = f.counts.lolos + f.counts.ditolak + f.counts["tidak teruji"];
      const line = (nm: string, t: Tally, top = false) => `• ${nm}: <b>${usdSigned(t.pnl)}</b> · ${t.wins}/${t.n} menang${top && t.n > 3 ? ` · tanpa 3 terbaik ${usdSigned(t.noTop3)}` : ""}`;
      const group = (g: typeof f.passed, top: boolean) => [line("Ideal", g.ideal, top), line("Realistis", g.real, top), line("Cicil", g.cicil, top), line("Uji kering", g.dry, top)];
      return [
        "🔎 <b>Saringan</b> (trade yang sama, hanya dipisah)",
        `Syarat lolos: ${esc(filterRules)}`,
        ...(all ? [
          "", `✅ <b>Lolos: ${f.counts.lolos} trade</b>`, ...group(f.passed, true),
          "", `🚫 <b>Ditolak: ${f.counts.ditolak} trade</b>`, ...group(f.rejected, false),
          ...(f.counts["tidak teruji"] ? ["", `❔ ${f.counts["tidak teruji"]} trade tidak teruji (data tidak terbaca), tidak dihitung`] : []),
          "", "<i>Nilai setelah 30-50 trade lolos.</i>",
        ] : ["Belum ada trade. Dicatat mulai pembelian devnet berikutnya."]),
      ].join("\n");
    });
    tg.command("target", async (args) => {
      if ((args[0] ?? "").toLowerCase() === "reset") {
        const { done, counted: _counted, ...old } = goal;
        Object.assign(goal, newGoal(), { done: [...(done ?? []), old], ...(old.custom ? { goalUsd: old.goalUsd } : {}) });
        saveGoal();
        return `🔄 Target lama disimpan (ideal ${usdSigned(old.ideal)}, ${old.n} trade). Target baru $${goal.goalUsd} mulai dari $0.`;
      }
      if (args.length) {
        const usd = parseGoalUsd(args.join(" "));
        if (usd === null) return "❌ Angka target tidak terbaca. Contoh: <code>/target 100</code> (dari $1 sampai $100.000).";
        const before = goal.goalUsd, now = new Date().toISOString();
        goal.goalUsd = usd; goal.custom = true;
        // Already past the new amount: marked as reached now, without the announcement of a fresh win.
        goal.reachedIdeal = goal.ideal >= usd ? goal.reachedIdeal ?? now : null;
        goal.reachedReal = goal.real >= usd ? goal.reachedReal ?? now : null;
        saveGoal();
        console.log(`[target] diubah lewat Telegram: $${before} → $${usd}`);
        return `✅ Target untung diubah dari $${before} menjadi <b>$${usd}</b>. Hasil sejauh ini tetap dihitung.\n${goalLine()}`;
      }
      const text = [
        ...(control.stopped ? ["⛔ <b>Trader sedang dihentikan</b> (/lanjut)"] : []),
        `🏆 <b>Target untung gabungan semua target: $${goal.goalUsd}</b>`,
        `📅 Sejak ${esc(goal.since.slice(0, 16).replace("T", " "))} UTC · tidak ter-reset saat restart`,
        `• Ideal: ${goalBar(goal.ideal)} <b>${usdSigned(goal.ideal)}</b> (${goalPct(goal.ideal)}) · ${goal.wins}/${goal.n} menang${goal.reachedIdeal ? " ✅" : ""}`,
        `• Realistis: ${goalBar(goal.real)} <b>${usdSigned(goal.real)}</b> (${goalPct(goal.real)}) · ${goal.rN} trade${goal.reachedReal ? " ✅" : ""}`,
        `• Cicil: <b>${usdSigned(goal.cicil)}</b> · ${goal.cN} trade`,
        ...(mBook ? [mainGoalLine() + " (/mainnettarget)"] : []),
        "", `Ubah target lewat tombol, atau ketik <code>/target 75</code>.`,
        `<i>/target reset → simpan yang lama, mulai lagi dari $0</i>`,
      ].join("\n");
      return { text, buttons: goalButtons("target", goal.goalUsd) };
    });
    // ---- buttons: each one runs a command above, so typing and pressing always do the same ----
    const menu = () => {
      const on = !!mBook?.enabled;
      const mode: TgButton = on ? { text: "🧪 Kembali ke simulasi", run: "simulasi" } : { text: "💰 Ganti ke uang asli 🔐", run: "live" };
      return {
        text: [`🤖 <b>Menu trader</b>`, on ? "💰 Mode: <b>UANG ASLI menyala</b>" : "🧪 Mode: <b>SIMULASI</b>", control.stopped ? "⛔ Sedang dihentikan: tidak beli token baru" : "🟢 Sedang jalan", `📂 Posisi terbuka: ${openPositions().length}`].join("\n"),
        buttons: [
          [{ text: "📊 Status", run: "status" }, { text: "📂 Posisi", run: "posisi" }],
          [{ text: "🏆 Target untung", run: "target" }, { text: "🔎 Saringan", run: "saringan" }],
          [{ text: "🧾 Uji kering", run: "kering" }, { text: "👛 Dompet uang asli", run: "mainnet" }],
          [control.stopped ? { text: "▶️ Lanjut beli", run: "lanjut" } : { text: "⏸ Berhenti beli", run: "stop" }, { text: "🚨 Jual semua", run: "tanyadarurat" }],
          [mode],
          [{ text: "❓ Bantuan", run: "help" }],
        ],
      };
    };
    tg.command("menu", async () => menu());
    tg.command("start", async () => ({ text: "👋 <b>Halo!</b> Tombol di bawah layar selalu ada untukmu.\nTekan <b>📋 Menu</b> untuk semua pilihan, atau <b>❓ Bantuan</b> kalau bingung.", keyboard: [["📋 Menu", "📊 Status"], ["📂 Posisi", "❓ Bantuan"]] }));
    tg.command("tanyadarurat", async () => ({
      text: `🚨 <b>Jual semua posisi sekarang?</b>\n${openPositions().length} posisi dijual${mBook?.data.positions.length ? `, termasuk ${mBook.data.positions.length} posisi uang asli` : ""}, dan bot berhenti membeli.`,
      buttons: [[{ text: "✅ Ya, jual semua", run: "darurat" }, { text: "✖️ Batal", run: "batal" }]],
    }));
    const HELP: Record<string, [string, string]> = {
      dasar: ["📘 Cara kerja", "📘 <b>Cara kerja bot</b>\n1. Bot memantau wallet target.\n2. Target beli token → bot ikut beli kalau token lolos saringan.\n3. Target jual, atau waktunya habis → bot ikut jual.\n\n🧪 <b>Simulasi</b>: semua dihitung dengan harga asli, tapi tidak ada uang yang dipakai.\n💰 <b>Uang asli</b>: bot membeli sungguhan dari dompetnya sendiri."],
      pantau: ["📊 Memantau", "📊 <b>Memantau</b>\n/status → keadaan bot, kuota Helius, koneksi\n/posisi → posisi terbuka, dengan tombol jual\n/target → progres target untung\n/target <i>dollar</i> → ubah angka target\n/saringan → hasil trade yang lolos dan yang ditolak\n/kering → order asli diuji tanpa dikirim"],
      kendali: ["🎛 Mengendalikan", "🎛 <b>Mengendalikan</b>\n/stop → berhenti beli token baru, posisi terbuka tetap dijaga\n/lanjut → mulai beli lagi\n/sell <i>nama_token</i> → jual satu posisi sekarang\n/darurat → berhenti beli dan jual semua sekarang, <b>tanpa bertanya lagi</b>"],
      uang: ["💰 Uang asli", "💰 <b>Uang asli</b> (hanya " + [...MAINNET.labels].map(esc).join(", ") + ")\n/live → nyalakan, " + (liveLock.ready ? "password diminta" : "butuh LIVE_PASSWORD di .env VPS") + " (sama dengan /mainnetlanjut)\n/simulasi → matikan uang asli (sama dengan /mainnetstop)\n/mainnet → saldo dompet dan hasil hari ini\n/modetidur <i>dollar</i> → nyalakan dengan batas rugi, untuk ditinggal\n/modetidurmati → matikan mode tidur dan uang asli\n/perpanjang <i>menit</i> → tahan posisi uang asli lebih lama\n/mainnettarget → target untung uang asli, bisa diubah\n\n🛑 Batas rugi −$" + MAINNET.dailyLossUsd + "/hari. Uang asli selalu mati lagi setelah bot restart."],
    };
    tg.command("help", async (args) => {
      const topics = Object.entries(HELP).map(([k, [title]]) => ({ text: title, run: `help ${k}` }));
      const t = HELP[(args[0] ?? "").toLowerCase()];
      return { text: t ? t[1] : "❓ <b>Bantuan</b>\nPilih yang ingin kamu ketahui:", buttons: [topics.slice(0, 2), topics.slice(2), back] };
    });
    for (const [label, run] of [["📋 Menu", "menu"], ["📊 Status", "status"], ["📂 Posisi", "posisi"], ["❓ Bantuan", "help"]] as const) tg.shortcut(label, run);
    void tg.setMenu([["menu", "Menu tombol"], ["status", "Keadaan bot"], ["posisi", "Posisi terbuka"], ["target", "Progres target untung"], ["stop", "Berhenti beli token baru"], ["lanjut", "Mulai beli lagi"],
      ["live", "Ganti ke uang asli (password)"], ["simulasi", "Kembali ke simulasi"], ["mainnet", "Dompet uang asli"], ["start", "Tampilkan tombol bawah"], ["help", "Bantuan"]].map(([command, description]) => ({ command: command!, description: description! })));
    void tg.startPolling();
  }
  // Saved from the start: the start date survives a restart before the first trade, and the dashboard can show the goal.
  if (!existsSync(GOAL_FILE)) try { saveGoal(); } catch (e) { console.log(`[target] gagal simpan: ${(e as Error).message}`); }
  console.log(`TARGET $${goal.goalUsd} (gabungan, tersimpan di ${GOAL_FILE}, sejak ${goal.since.slice(0, 16)}): ideal ${usdSigned(goal.ideal)} (${goal.n} trade) · realistis ${usdSigned(goal.real)} · cicil ${usdSigned(goal.cicil)}`);
  persist(); // the file exists from the start (the VPS scripts look for it)
  if (saved.problem) say(`[peringatan] ${saved.problem}`, `⚠️ <b>Catatan posisi bermasalah</b>\n${esc(saved.problem)}`);
  if (control.stopped) say("[kendali] trader dalam keadaan DIHENTIKAN: tidak beli token baru", "⛔ Trader menyala dalam keadaan <b>dihentikan</b>. Ketik /lanjut untuk mulai beli lagi.");
  console.log("perpanjangan: selama waktu tambahan holder, caller jual berapa pun → ikut jual semua");
  console.log("\nMemantau semua target… ranking harian dikirim tiap pukul 00:00 (Ctrl+C untuk berhenti)");
  const stop = async () => {
    if (mainTimer) clearInterval(mainTimer);
    if (liveTimer) clearInterval(liveTimer);
    pollStop = true; if (pollTimer) clearTimeout(pollTimer);
    clearInterval(streamTimer);
    if (rankTimer) clearTimeout(rankTimer);
    clearInterval(queueTimer); clearInterval(quotaTimer); clearInterval(quotaTick);
    fastStream.stop(); slowStream.stop(); for (const x of watches) x.stop();
    persist();
    const left = openPositions().length;
    if (left) console.log(`${left} posisi terbuka disimpan dan dilanjutkan saat trader menyala lagi`);
    tg?.stop();
    await provider.stop();
    console.log(`\nRingkasan devnet live: ${n} trade selesai, ${wins} menang, PnL ${realized.toFixed(2)} USD`);
    for (const T of targets) console.log(`  [${T.label}] ${T.n} trade, ${T.wins} menang, PnL ${T.realized.toFixed(2)} USD · realistis ${T.rRealized.toFixed(2)} USD (${T.rWins}/${T.rN}) · log: ${T.file}`);
    console.log(`Realistis semua target: ${rN} trade, ${rWins} menang, PnL ${rRealized.toFixed(2)} USD`);
    console.log(`Cicil proporsional semua target: ${cN} trade, ${cWins} menang, PnL ${cRealized.toFixed(2)} USD`);
    if (lags.length) console.log(`Latensi deteksi cepat: median ${median(lags).toFixed(1)}s dari ${lags.length} event`);
    process.exit(0);
  };
  process.on("SIGINT", () => void stop()); process.on("SIGTERM", () => void stop());
  // Simulated sells cut off by a restart (they may try for minutes): go on with those whose position is already closed.
  const dryOld = dryRows(), drySold = new Set(dryOld.filter((r) => r["action"] === "SELL").map((r) => r["key"])), held = new Set(saved.positions.map((p) => p.buySig));
  for (const r of dryOld) {
    const T = byWallet.get(r["wallet"] ?? ""), key = r["key"] ?? "", mint = r["mint"] ?? "";
    if (!T || !key || r["action"] !== "BUY" || r["status"] !== "ok" || drySold.has(key) || held.has(key) || Date.now() - Date.parse(r["time"] ?? "") > 1_800_000) continue;
    void (async () => {
      const d = await drySell(T, mint, key, sp0, (await priceOrLast(mint, 20_000))?.price ?? Number(r["paperPx"]));
      if (d) say(`${pre(T)} ${r["name"] || mint} ${d.text}`, `${tgHead("🧾", T.label, "UJI KERING SELESAI")}\n${tgTokShort(mint)}\n${d.html}`);
    })().catch((e) => console.log(`[uji kering] ${(e as Error).message}`));
  }
  const mRestoring = saved.positions.map((p) => restore(p).catch((e) => say(`[${p.label}] [peringatan] posisi ${p.mint} gagal dilanjutkan: ${(e as Error).message}`)));
  // Mainnet safety net (after the paper positions are back): a real position whose paper position is gone, or that is held
  // longer than MAINNET_MAX_HOLD_MIN, is sold.
  if (mBook) {
    if (mBook.sleepLost) say(`[mainnet] mode tidur berakhir karena bot restart (${usdSigned(mBook.sleepLost.pnlUsd)} dari ${mBook.sleepLost.trades} trade)`, `😴 <b>Mode tidur berakhir karena bot restart.</b>\n📊 ${usdSigned(mBook.sleepLost.pnlUsd)} dari ${mBook.sleepLost.trades} trade\n⛔ Mainnet mati. Kirim /modetidur ${mBook.sleepLost.limitUsd} untuk menyalakan lagi (hitungan mulai dari $0).`);
    if (mBook.data.positions.length) say(`[mainnet] ${mBook.data.positions.length} posisi uang asli dari sebelum restart`, `💰 <b>${mBook.data.positions.length} posisi uang asli</b> dari sebelum restart dilanjutkan: dijual bersama posisi devnet-nya.\n⛔ Mainnet MATI sampai /mainnetlanjut (beli baru).`);
    void Promise.allSettled(mRestoring).then(() => {
      mainTimer = setInterval(() => {
        const paperOpen = new Set(targets.flatMap((T) => [...T.state.values()].filter((x) => x.paper && (!x.closed || (!!x.cicil && !x.cicil.done))).map((x) => x.buySig ?? "")));
        for (const p of mBook.data.positions) {
          if (p.state !== "open" || (mainHeld(p.key) && !mainSelling.has(p.key))) continue;
          if (!paperOpen.has(p.key) && Date.now() - p.at > 30_000) void mainSell(p.label, p.mint, p.key, p.extUntil ? "perpanjangan selesai" : "posisi devnet sudah tutup");
          else if (Date.now() - p.at > MAINNET.maxHoldMin * 60_000) void mainSell(p.label, p.mint, p.key, `batas waktu ${MAINNET.maxHoldMin} mnt`);
        }
      }, 5_000);
    });
  }
  for (const T of followed()) {
    for (let i = 1; ; i++) {
      try { await learnTarget(T, sp0); break; }
      catch (e) { console.log(`${pre(T)} [peringatan] riwayat gagal dibaca (${i}x): ${(e as Error).message}; dicoba lagi`); await sleep(Math.min(60_000, 5000 * i)); }
    }
    T.ready = true;
    for (const t of T.backlog.splice(0)) onTrade(T, t);
    console.log(`${pre(T)} SIAP · beli barunya mulai diikuti`);
  }
  say(`SEMUA TARGET SIAP · ${followed().length} target`, `✅ <b>Trader siap</b> · ${followed().length} target: ${followed().map((T) => esc(T.label)).join(", ")}${control.stopped ? "\n⛔ Masih dihentikan (/lanjut)" : ""}\n📋 /menu → tombol dan bantuan`);
  if (minutes > 0) { await sleep(minutes * 60_000); await stop(); }
}

// Live runs for hours: log a stray error instead of letting it end the process silently.
if (MODE === "live") {
  process.on("uncaughtException", (e) => console.error(`[error] uncaughtException: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
  process.on("unhandledRejection", (e) => console.error(`[error] unhandledRejection: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
  process.on("exit", (code) => console.error(`[exit] proses berhenti dengan kode ${code}`));
}
if (MODE === "live") await live(ARG);
else if (MODE === "umur") { // npm run paper -- umur <mint>: what the filter sees for one token
  const mint = process.argv[3] ?? "", t = Date.now(), [age, h] = await Promise.all([tokenAge(mint, t / 1000, FILTER.minAgeSec), holderCount(mint)]);
  console.log(mint, "umur ≥", age !== null ? fmtDur(age) : "?", "·", h, "holder ·", Date.now() - t, "ms");
  process.exit(0);
}
else if (MODE === "check") { // npm run paper -- check <signature>: would the live filters follow this buy?
  const sig = process.argv[3] ?? "";
  const tx = await provider.getTransaction(sig);
  const sp = await solUsd();
  for (const t of tx ? tradesOf(tx, sig) : []) if (t.v > 0) { const nm = await tokenName(t.mint); console.log(nm, t.mint, "pre", t.pre, "stable", t.stable.toFixed(2), "sol", t.sol.toFixed(4), "→", (await skipReason(t, nm, sp, MIN_FIXED ?? 50)) ?? "IKUTI"); }
  process.exit(0);
}
else if (MODE === "rank") { // npm run paper -- rank [YYYY-MM-DD] [kirim]: tier ranking of one local day (default today)
  const day = /^\d{4}-\d{2}-\d{2}$/.test(process.argv[3] ?? "") ? process.argv[3]! : localDay(new Date());
  const rs = VARIANTS.map((v) => dailyRanking(liveTargets(), day, v));
  for (const r of rs) console.log(r.text + "\n");
  if (process.argv.includes("kirim") && process.env.TELEGRAM_BOT_TOKEN && chatIds.length) {
    const bot = new TelegramBot({ token: process.env.TELEGRAM_BOT_TOKEN, allowedChatIds: chatIds });
    for (const r of rs) bot.broadcast(r.html);
    await sleep(4000); // broadcast is queued: give it time to go out before exiting
    console.log("(terkirim ke Telegram)");
  }
  process.exit(0);
}
else if (MODE === "price") { // npm run paper -- price <mint>: check the price sources for one token
  const mint = process.argv[3] ?? "";
  const nm = await tokenName(mint), lp = await latestPrice(mint), sp = await solUsd();
  console.log(nm, "curve", await curvePrice(mint), "dexscreener", await dexPrice(mint), "→", lp?.src, lp ? fmtPx(mint, lp.price, sp) : "-", "·", await holderCount(mint), "holder");
  process.exit(0);
}
else { await backtest(ARG); process.exit(0); }
