import pg from "pg";
import { Redis } from "ioredis";
import {
  InMemoryAuditLog, InMemoryEventStore, InMemoryGapStore, InMemoryStateStore, InMemoryWalletStore, PgAuditLog, PgEventStore, PgGapStore, PgStateStore,
  PgWalletStore, SolanaRpcProvider, checkWalletAddress, loadConfig,
} from "@swi/core";
import { buildApp } from "./app.ts";
import type { HealthCheck } from "./health.ts";

const cfg = loadConfig();
const pool = cfg.DATABASE_URL ? new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 4, connectionTimeoutMillis: 2000 }) : null;
const redis = cfg.REDIS_URL ? new Redis(cfg.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false }) : null;
redis?.on("error", () => {}); // reported via /health instead of crashing

const checks: HealthCheck[] = [
  {
    name: "postgres",
    async run() {
      if (!pool) return "not_configured";
      await pool.query("SELECT 1");
      return "ok";
    },
  },
  {
    name: "redis",
    async run() {
      if (!redis) return "not_configured";
      if (redis.status === "wait" || redis.status === "end") await redis.connect().catch(() => {});
      return (await redis.ping()) === "PONG" ? "ok" : "down";
    },
  },
  {
    name: "worker",
    async run() {
      const res = await fetch(`http://${cfg.WORKER_HEALTH_HOST}:${cfg.WORKER_HEALTH_PORT}/health`);
      return res.ok ? "ok" : "down";
    },
  },
];

if (!pool) console.warn("DATABASE_URL not set: API uses in-memory stores that the worker cannot see. Use Postgres for wallet management.");

const app = buildApp({
  appMode: cfg.APP_MODE,
  maxWallets: cfg.MAX_WALLETS,
  wallets: pool ? new PgWalletStore(pool) : new InMemoryWalletStore(cfg.TRACKED_WALLETS.map((address) => ({ address }))),
  events: pool ? new PgEventStore(pool) : new InMemoryEventStore(),
  state: pool ? new PgStateStore(pool) : new InMemoryStateStore(),
  audit: pool ? new PgAuditLog(pool) : new InMemoryAuditLog(),
  checks,
  gaps: pool ? new PgGapStore(pool) : new InMemoryGapStore(),
  ...(cfg.SOLANA_PROVIDER === "rpc"
    ? (() => {
        const rpc = new SolanaRpcProvider({ name: "api-check", rpcUrl: cfg.SOLANA_RPC_URL!, wsUrl: cfg.SOLANA_WS_URL!, maxRps: 1 });
        return { checkAddress: (a: string) => checkWalletAddress(a, rpc) };
      })()
    : {}),
  logger: { level: cfg.LOG_LEVEL, redact: ["req.headers.authorization", "req.headers.cookie"] },
});

const shutdown = async () => {
  await app.close();
  await pool?.end();
  redis?.disconnect();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: cfg.API_HOST, port: cfg.API_PORT });
