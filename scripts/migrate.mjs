// Applies db/init/*.sql in order. Every file is idempotent, so re-running is safe.
// Usage: node --env-file-if-exists=.env scripts/migrate.mjs
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const dir = join(import.meta.dirname, "..", "db", "init");
for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
  await client.query(readFileSync(join(dir, f), "utf8"));
  console.log("applied", f);
}
await client.end();
