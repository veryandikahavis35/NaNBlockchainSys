/**
 * Manage tracked wallets from the terminal (writes to Postgres; the worker picks changes up within 10 s).
 *   npm run wallet -- list
 *   npm run wallet -- add <address> [label]
 *   npm run wallet -- remove <address>
 */
import pg from "pg";
import { PgAuditLog, PgWalletStore, SolanaRpcProvider, checkWalletAddress, formatUnits, loadConfig } from "@swi/core";

const cfg = loadConfig();
if (!cfg.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Start Docker (docker compose up -d) and configure .env.");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 1 });
const wallets = new PgWalletStore(pool);
const audit = new PgAuditLog(pool);
const [cmd, address, ...rest] = process.argv.slice(2);

try {
  if (cmd === "list" || !cmd) {
    const list = await wallets.list(true);
    if (!list.length) console.log("No wallets tracked. Add one: npm run wallet -- add <address> [label]");
    for (const w of list) console.log(`${w.label ?? "-"}\t${w.address}\tsince ${w.createdAt.slice(0, 10)}`);
  } else if (cmd === "add" && address) {
    const provider = cfg.SOLANA_PROVIDER === "rpc" ? new SolanaRpcProvider({ rpcUrl: cfg.SOLANA_RPC_URL!, wsUrl: cfg.SOLANA_WS_URL!, maxRps: 2 }) : undefined;
    const check = await checkWalletAddress(address, provider);
    if (!check.ok) {
      console.error(`Not added: ${check.message}`);
      process.exitCode = 1;
    } else {
      const active = await wallets.list(true);
      if (!active.some((w) => w.address === address) && active.length >= cfg.MAX_WALLETS) {
        console.error(`Wallet limit reached (${cfg.MAX_WALLETS}).`);
        process.exitCode = 1;
      } else {
        const label = rest.join(" ").slice(0, 64) || null;
        await wallets.add(address, label);
        await audit.record("cli", "wallet.add", { address, label });
        const bal = check.lamports !== undefined ? ` Balance ${formatUnits(BigInt(check.lamports), 9)} SOL.` : "";
        console.log(`Tracking ${label ?? ""} ${address}. ${check.message}${bal}`);
      }
    }
  } else if (cmd === "remove" && address) {
    if (await wallets.remove(address)) {
      await audit.record("cli", "wallet.remove", { address });
      console.log(`Stopped tracking ${address} (history kept).`);
    } else {
      console.error("That wallet is not tracked.");
      process.exitCode = 1;
    }
  } else {
    console.log("Usage: npm run wallet -- list | add <address> [label] | remove <address>");
  }
} finally {
  await pool.end();
}
