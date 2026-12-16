import { z } from "zod";
import { PublicKeySchema } from "./types.ts";

const bool = z.enum(["true", "false"]).default("false").transform((v) => v === "true");
const optionalUrl = z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional());
const csv = (def = "") =>
  z
    .string()
    .default(def)
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const ConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.string().default("info"),
  APP_MODE: z.enum(["monitor_only", "paper"]).default("monitor_only"),
  LIVE_TRADING_ENABLED: bool,
  SIGNING_ENABLED: bool,

  SOLANA_PROVIDER: z.enum(["mock", "rpc"]).default("mock"),
  SOLANA_RPC_URL: optionalUrl,
  SOLANA_WS_URL: optionalUrl,
  RPC_MAX_RPS: z.coerce.number().positive().max(200).default(5),
  /** Hyperactive-wallet guard: live tx per wallet per minute before throttling (0 = off). */
  WALLET_MAX_TX_PER_MIN: z.coerce.number().int().min(0).default(30),
  WALLET_THROTTLE_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
  RECONCILE_INTERVAL_SEC: z.coerce.number().int().min(15).default(60),
  INITIAL_HISTORY: z.coerce.number().int().min(0).max(1000).default(0),
  MAX_WALLETS: z.coerce.number().int().min(1).max(50).default(20),
  /** Used only when DATABASE_URL is not set. */
  TRACKED_WALLETS: csv().pipe(z.array(PublicKeySchema)),

  DATABASE_URL: optionalUrl,
  REDIS_URL: optionalUrl,
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  WORKER_HEALTH_HOST: z.string().default("127.0.0.1"),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(4001),

  TELEGRAM_BOT_TOKEN: z.preprocess((v) => (v === "" || v === "your-telegram-bot-token-here" ? undefined : v), z.string().optional()),
  TELEGRAM_ALLOWED_CHAT_IDS: csv().pipe(z.array(z.string().regex(/^-?\d+$/, "chat id must be an integer").transform(Number))),
  ALERT_KINDS: csv("buy,sell").pipe(z.array(z.enum(["buy", "sell", "transfer", "failed", "unknown"]))),
});
export type AppConfig = z.infer<typeof ConfigSchema>;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/** Loads config and enforces safety gates. Throws rather than starting unsafely. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cfg = ConfigSchema.parse(env);
  if (cfg.LIVE_TRADING_ENABLED || cfg.SIGNING_ENABLED) {
    throw new Error("LIVE_TRADING_ENABLED / SIGNING_ENABLED must be false: live signing is not implemented and not approved (Phase 7 only).");
  }
  if (!LOOPBACK.has(cfg.API_HOST) || !LOOPBACK.has(cfg.WORKER_HEALTH_HOST)) {
    throw new Error("API_HOST and WORKER_HEALTH_HOST must be loopback (local-only) in this phase.");
  }
  if (cfg.SOLANA_PROVIDER === "rpc") {
    if (!cfg.SOLANA_RPC_URL || !cfg.SOLANA_WS_URL) throw new Error("SOLANA_PROVIDER=rpc requires SOLANA_RPC_URL and SOLANA_WS_URL.");
    if (/YOUR[-_]?KEY|your-helius/i.test(cfg.SOLANA_RPC_URL + cfg.SOLANA_WS_URL)) throw new Error("Replace the API-key placeholder in SOLANA_RPC_URL / SOLANA_WS_URL.");
  }
  if (cfg.TELEGRAM_BOT_TOKEN && cfg.TELEGRAM_ALLOWED_CHAT_IDS.length === 0) {
    throw new Error("TELEGRAM_BOT_TOKEN is set but TELEGRAM_ALLOWED_CHAT_IDS is empty; refusing to run an open bot.");
  }
  if (cfg.TRACKED_WALLETS.length > cfg.MAX_WALLETS) throw new Error(`TRACKED_WALLETS exceeds MAX_WALLETS (${cfg.MAX_WALLETS}).`);
  return cfg;
}

/** Masks a secret for logs: keeps first/last 3 chars. */
export function mask(secret: string | undefined): string {
  if (!secret) return "<unset>";
  if (secret.length <= 8) return "***";
  return `${secret.slice(0, 3)}***${secret.slice(-3)}`;
}
