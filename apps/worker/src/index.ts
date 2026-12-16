import { createServer } from "node:http";
import pg from "pg";
import { Redis } from "ioredis";
import { pino } from "pino";
import {
  EventProcessor, Ingestor, InMemoryAuditLog, InMemoryCheckpointStore, InMemoryDedupStore, InMemoryEventStore, InMemoryGapStore, InMemoryStateStore,
  InMemoryWalletStore, Metrics, MockSolanaProvider, PgAuditLog, PgCheckpointStore, PgEventStore, PgGapStore, PgStateStore, PgWalletStore,
  RedisDedupStore, SolanaRpcProvider, TelegramBot, fakeWallet, formatEventAlert, loadConfig, redactUrl, short,
  type AuditLog, type CheckpointStore, type DedupStore, type GapStore, type EventStore, type ProviderStatus, type SolanaProvider, type StateStore, type WalletStore,
} from "@swi/core";
import { registerCommands } from "./commands.ts";
import { startMockTraffic } from "./mock-traffic.ts";

const cfg = loadConfig();
const log = pino({ level: cfg.LOG_LEVEL, redact: ["*.apiKey", "*.token", "*.password"] });
const metrics = new Metrics();

// ---------- storage ----------
let dedup: DedupStore = new InMemoryDedupStore();
let events: EventStore = new InMemoryEventStore();
let checkpoints: CheckpointStore = new InMemoryCheckpointStore();
let state: StateStore = new InMemoryStateStore();
let gaps: GapStore = new InMemoryGapStore();
let audit: AuditLog = new InMemoryAuditLog();
const seed = cfg.TRACKED_WALLETS.length ? cfg.TRACKED_WALLETS : cfg.SOLANA_PROVIDER === "mock" ? [1, 2, 3].map(fakeWallet) : [];
let wallets: WalletStore = new InMemoryWalletStore(seed.map((address) => ({ address })));
let pool: pg.Pool | null = null;
let redis: Redis | null = null;
if (cfg.DATABASE_URL) {
  pool = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 6 });
  events = new PgEventStore(pool);
  checkpoints = new PgCheckpointStore(pool);
  state = new PgStateStore(pool);
  wallets = new PgWalletStore(pool);
  gaps = new PgGapStore(pool);
  audit = new PgAuditLog(pool);
  if (cfg.TRACKED_WALLETS.length) for (const a of cfg.TRACKED_WALLETS) await wallets.add(a, null);
}
if (cfg.REDIS_URL) {
  redis = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: 2 });
  redis.on("error", (err) => log.warn({ err: err.message }, "redis error"));
  dedup = new RedisDedupStore(redis);
}

// ---------- provider ----------
const provider: SolanaProvider =
  cfg.SOLANA_PROVIDER === "rpc"
    ? new SolanaRpcProvider({ name: "rpc", rpcUrl: cfg.SOLANA_RPC_URL!, wsUrl: cfg.SOLANA_WS_URL!, maxRps: cfg.RPC_MAX_RPS, metrics, log })
    : new MockSolanaProvider();
log.info(
  {
    provider: provider.name,
    rpc: cfg.SOLANA_RPC_URL ? redactUrl(cfg.SOLANA_RPC_URL) : undefined,
    storage: pool ? "postgres" : "memory",
    dedup: redis ? "redis" : "memory",
    telegram: cfg.TELEGRAM_BOT_TOKEN ? "on" : "off",
    alertKinds: cfg.ALERT_KINDS,
  },
  "worker starting (monitor-only, no signing)",
);

// ---------- telegram ----------
const bot = cfg.TELEGRAM_BOT_TOKEN ? new TelegramBot({ token: cfg.TELEGRAM_BOT_TOKEN, allowedChatIds: cfg.TELEGRAM_ALLOWED_CHAT_IDS, log }) : null;
const labels = new Map<string, string | null>();
async function alert(text: string, force = false) {
  if (!bot) return;
  if (!force && (await state.get()).paused) return;
  bot.broadcast(text);
}

// ---------- pipeline ----------
const processor = new EventProcessor({ dedup, events });
const ingestor = new Ingestor({
  provider, processor, events, checkpoints, metrics, log, gaps, initialHistory: cfg.INITIAL_HISTORY,
  maxTxPerMinute: cfg.WALLET_MAX_TX_PER_MIN,
  throttleCooldownMs: cfg.WALLET_THROTTLE_MINUTES * 60_000,
  onThrottle: (t) => {
    const who = `${labels.get(t.wallet) ? labels.get(t.wallet) + " " : ""}(${short(t.wallet)})`;
    void alert(
      t.phase === "start"
        ? `⏸ Wallet ${who} is hyperactive (${t.txPerMinute} tx/min). Pausing ingestion for it until ${new Date(t.until).toLocaleTimeString()} to protect alerts for other wallets and RPC credits. This period will be recorded as a data gap.`
        : `▶️ Resumed ${who}. Skipped ~${t.dropped} live notifications; recorded as a data gap (/gaps).`,
      true,
    );
  },
  onEvent: (e, source) => {
    log.info({ kind: e.kind, wallet: short(e.wallet), mint: e.details?.mint, sig: short(e.signature, 8), source, confidence: e.details?.confidence }, "event");
    if (cfg.ALERT_KINDS.includes(e.kind)) void alert(formatEventAlert(e, { label: labels.get(e.wallet) ?? null, source }));
  },
});

let current: string[] = [];
async function refreshWallets() {
  const list = await wallets.list(true);
  for (const w of list) labels.set(w.address, w.label);
  const next = list.map((w) => w.address).slice(0, cfg.MAX_WALLETS);
  const added = next.filter((w) => !current.includes(w));
  if (added.length || next.length !== current.length) {
    current = next;
    await provider.setWallets(current);
    log.info({ count: current.length, added: added.length }, "wallet set updated");
    if (added.length) void runReconcile(added, "wallet added");
  }
}

async function runReconcile(list: string[], reason: string) {
  const reports = await ingestor.reconcileAll(list);
  const interesting = reports.filter((r) => r.hydrated || r.error || r.truncated || r.initialized);
  if (interesting.length) log.info({ reason, reports: interesting }, "reconcile");
  for (const r of reports.filter((x) => x.truncated)) void alert(`⚠️ Data gap: more than the reconcile window of signatures for ${short(r.wallet)} since last checkpoint. Some events were not recovered.`, true);
  metrics.inc("reconcile_passes");
}

let disconnectedAt: number | null = null;
let disconnectAlerted = false;
let disconnectTimer: NodeJS.Timeout | null = null;
function onStatus(s: ProviderStatus) {
  log.info({ status: s }, "provider status");
  if (s === "connected") {
    if (disconnectTimer) clearTimeout(disconnectTimer);
    if (disconnectedAt !== null) {
      const downSec = Math.round((Date.now() - disconnectedAt) / 1000);
      if (disconnectAlerted) void alert(`✅ Provider reconnected after ${downSec}s. Backfilling missed events…`, true);
      void runReconcile(current, "reconnect");
    }
    disconnectedAt = null;
    disconnectAlerted = false;
  } else if (s === "disconnected" && disconnectedAt === null) {
    disconnectedAt = Date.now();
    disconnectTimer = setTimeout(() => {
      disconnectAlerted = true;
      void alert("🔌 Provider disconnected for >30s. Reconnecting; missed events will be backfilled.", true);
    }, 30_000);
  }
}

await refreshWallets();
await provider.start(current, (n) => void ingestor.onNotification(n), onStatus);
await runReconcile(current, "startup");

const walletTimer = setInterval(() => void refreshWallets().catch((err: Error) => log.warn({ err: err.message }, "wallet refresh failed")), 10_000);
const reconcileTimer = setInterval(() => void runReconcile(current, "periodic").catch((err: Error) => log.warn({ err: err.message }, "reconcile failed")), cfg.RECONCILE_INTERVAL_SEC * 1000);
const stopMock = provider instanceof MockSolanaProvider ? startMockTraffic(provider, () => current) : () => {};

if (bot) {
  registerCommands(bot, { wallets, events, state, provider, metrics, ingestor, gaps, audit, maxWallets: cfg.MAX_WALLETS, onWalletsChanged: refreshWallets });
  void bot.startPolling();
  void alert(`🤖 Worker started · ${provider.name} · ${current.length} wallets · monitor-only`, true);
}

// ---------- health ----------
const server = createServer(async (req, res) => {
  if (req.url === "/health" || req.url === "/metrics") {
    const st = provider.status();
    const body =
      req.url === "/metrics"
        ? metrics.snapshot()
        : {
            status: st === "connected" ? "ok" : "degraded",
            provider: { name: provider.name, status: st, ...(provider instanceof SolanaRpcProvider ? { rps: Number(provider.currentRps.toFixed(2)) } : {}) },
            wallets: current.length,
            throttled: ingestor.throttledWallets(),
            stats: processor.stats,
            state: await state.get().catch(() => null),
          };
    res.writeHead(req.url === "/health" && st !== "connected" ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404).end();
});
server.listen(cfg.WORKER_HEALTH_PORT, cfg.WORKER_HEALTH_HOST, () => log.info({ port: cfg.WORKER_HEALTH_PORT }, "worker health endpoint listening"));

const shutdown = async () => {
  clearInterval(walletTimer);
  clearInterval(reconcileTimer);
  stopMock();
  bot?.stop();
  await provider.stop();
  server.close();
  await pool?.end();
  redis?.disconnect();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
