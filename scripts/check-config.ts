// Validates .env without printing secrets. Usage: npm run check:config
import { loadConfig, mask, redactUrl } from "@swi/core";

try {
  const c = loadConfig();
  const tokenOk = c.TELEGRAM_BOT_TOKEN ? /^\d{6,12}:[A-Za-z0-9_-]{30,}$/.test(c.TELEGRAM_BOT_TOKEN) : null;
  console.log(JSON.stringify({
    provider: c.SOLANA_PROVIDER,
    rpcUrl: c.SOLANA_RPC_URL ? redactUrl(c.SOLANA_RPC_URL) : null,
    wsUrl: c.SOLANA_WS_URL ? redactUrl(c.SOLANA_WS_URL) : null,
    telegramToken: c.TELEGRAM_BOT_TOKEN ? mask(c.TELEGRAM_BOT_TOKEN) : "unset",
    telegramTokenFormatOk: tokenOk,
    telegramChatIds: c.TELEGRAM_ALLOWED_CHAT_IDS,
    alertKinds: c.ALERT_KINDS,
    database: !!c.DATABASE_URL,
    redis: !!c.REDIS_URL,
    liveTrading: c.LIVE_TRADING_ENABLED,
    signing: c.SIGNING_ENABLED,
  }, null, 1));
} catch (e) {
  console.log("CONFIG ERROR:", (e as Error).message.replace(/api-key=[^&\s"]+/gi, "api-key=***"));
  process.exit(1);
}
