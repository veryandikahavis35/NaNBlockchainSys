// Fails if tracked-looking files contain likely secrets. Phase 0 guard; not exhaustive.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SKIP = new Set(["node_modules", ".git", "dist", ".next", "coverage"]);
const PATTERNS = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, "UUID-like API key"],
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, "Telegram bot token"],
  [/\[\s*(\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/, "Solana keypair byte array"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "PEM private key"],
];
const hits = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name === ".env" || name === "package-lock.json") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (st.size < 1_000_000) {
      const text = readFileSync(p, "utf8");
      for (const [re, label] of PATTERNS) if (re.test(text)) hits.push(`${p}: ${label}`);
    }
  }
}
walk(process.cwd());
if (hits.length) {
  console.error("Possible secrets found:\n" + hits.join("\n"));
  process.exit(1);
}
console.log("check:secrets OK - no likely secrets found");
