/**
 * Dashboard pemantauan (hanya baca). Menampilkan status bot, untung-rugi per wallet dan per aturan, dan posisi uang asli.
 *
 * - Membaca file yang sudah ditulis trader di folder targets/. Tidak menulis apa pun, tidak punya perintah beli/jual,
 *   tidak pernah membuka file dompet. Private key tidak ada di sini.
 * - Wajib login (DASHBOARD_PASSWORD, minimal 12 karakter). Tanpa itu server menolak jalan.
 * - Default hanya mendengarkan 127.0.0.1. Dari laptop, buka lewat terowongan SSH:  ssh -L 4100:127.0.0.1:4100 user@vps
 *   Lewat internet: sudo bash setup-vps.sh web <domain> memasangnya di belakang nginx + HTTPS.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { mainnetTrades, readJson, readStatus, ruleReports, tradeHistory, walletReports, type MainnetBookData, type MainnetPosition, type SavedPosition } from "@swi/core";
import { LoginLimiter, Sessions, parseCookies, sameSecret } from "./auth.ts";
import { loginPage, appPage } from "./page.ts";

const password = process.env.DASHBOARD_PASSWORD ?? "";
if (password.length < 12) {
  console.error("DASHBOARD_PASSWORD wajib diisi di .env, minimal 12 karakter. Dashboard tidak jalan tanpa login.");
  process.exit(1);
}
const host = process.env.DASHBOARD_HOST ?? "127.0.0.1";
const port = Number(process.env.DASHBOARD_PORT ?? 4100);
const dir = process.env.DASHBOARD_TARGETS_DIR ?? "targets";
const minTrades = Number(process.env.DASHBOARD_MIN_TRADES ?? 15);
const secureCookie = process.env.DASHBOARD_SECURE_COOKIE === "1";
/** Di belakang nginx (setup-vps.sh web) alamat pengunjung ada di X-Real-IP; tanpa ini satu orang asing bisa mengunci login semua orang. */
const trustProxy = process.env.DASHBOARD_TRUST_PROXY === "1";
const sessions = new Sessions(process.env.DASHBOARD_SECRET || randomBytes(32).toString("hex"));
const limiter = new LoginLimiter();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) console.warn(`[dashboard] PERINGATAN: mendengarkan di ${host}. Pastikan ada HTTPS di depannya dan DASHBOARD_SECURE_COOKIE=1.`);

const SECURITY = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};
const send = (res: ServerResponse, code: number, body: string, type = "text/html; charset=utf-8", extra: Record<string, string> = {}) => {
  res.writeHead(code, { ...SECURITY, "content-type": type, ...extra });
  res.end(body);
};
const json = (res: ServerResponse, code: number, o: unknown) => send(res, code, JSON.stringify(o), "application/json; charset=utf-8");

async function readBody(req: IncomingMessage, max = 4096): Promise<string> {
  let n = 0; const parts: Buffer[] = [];
  for await (const c of req) { n += (c as Buffer).length; if (n > max) throw new Error("terlalu besar"); parts.push(c as Buffer); }
  return Buffer.concat(parts).toString("utf8");
}

/** Hanya field yang aman ditampilkan. Posisi: tanpa apa pun selain nama, status, dan angka. */
function overview() {
  const { status, ageMs, alive } = readStatus(dir);
  const wallets = walletReports(dir, minTrades);
  const rules = ruleReports(dir, wallets, minTrades);
  const main = readJson<MainnetBookData>(join(dir, "mainnet.json"));
  const goal = readJson<{ goalUsd: number; since: string; ideal: number; n: number; wins: number; real: number; rN: number; cicil: number; cN: number }>(join(dir, "paper-goal.json"));
  const open = (main?.positions ?? []).map((p: MainnetPosition) => ({ label: p.label, name: p.name, state: p.state, usd: p.usd, since: new Date(p.at).toISOString() }));
  // Read directly, not with loadPositions: that one writes a copy of a damaged file, and nothing is written here.
  const paper = readJson<{ savedAt: string; positions: SavedPosition[] }>(join(dir, "paper-positions.json"));
  const positions = (Array.isArray(paper?.positions) ? paper.positions : []).filter((p) => p?.paper).map((p) => ({
    label: p.label, name: p.name, mint: p.mint, entryMs: p.entryMs, sellAt: p.sellAt, usd: p.paper.solIn * p.paper.buySp, onlyCicil: p.idealPnl !== null,
    changePct: p.lastPx && p.paper.buyPx > 0 ? (p.lastPx.price / p.paper.buyPx - 1) * 100 : null, priceAt: p.lastPx?.at ?? null,
  }));
  const { trades, before } = tradeHistory(dir);
  return {
    positions, before: { ...before, main: 0 },
    trades: [...trades, ...mainnetTrades(dir).map((t) => ({ ...t, variant: "main" }))].map((t) => [Date.parse(t.time), t.label, t.name, t.token, t.variant, t.pnl] as const).sort((a, b) => a[0] - b[0]),
    now: new Date().toISOString(), minTrades,
    bot: { alive, ageSec: ageMs === null ? null : Math.round(ageMs / 1000), ...(status ? { mode: status.mode, stopped: status.stopped, mainnetEnabled: status.mainnetEnabled, quotaPct: status.quotaPct, quotaExhausted: status.quotaExhausted, targets: status.targets } : {}) },
    goal,
    mainnet: main ? { day: main.day, pnlUsd: main.pnlUsd, trades: main.trades, open, goal: main.goal ?? null } : null,
    wallets, rules: rules.sell, filter: rules.filter,
  };
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const ip = (trustProxy && String(req.headers["x-real-ip"] ?? "")) || (req.socket.remoteAddress ?? "?");
    const authed = sessions.valid(parseCookies(req.headers.cookie)["sid"]);
    if (req.method === "POST" && url.pathname === "/login") {
      if (limiter.blocked(ip)) return send(res, 429, loginPage("Terlalu banyak percobaan. Coba lagi 15 menit lagi."));
      const given = new URLSearchParams(await readBody(req)).get("password") ?? "";
      if (!sameSecret(given, password)) { limiter.fail(ip); return send(res, 401, loginPage("Password salah.")); }
      limiter.ok(ip);
      return send(res, 303, "", "text/plain", { location: "/", "set-cookie": `sid=${sessions.issue()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secureCookie ? "; Secure" : ""}` });
    }
    if (req.method === "POST" && url.pathname === "/logout") return send(res, 303, "", "text/plain", { location: "/", "set-cookie": "sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, authed ? appPage() : loginPage());
    if (req.method === "GET" && url.pathname === "/api/overview") return authed ? json(res, 200, overview()) : json(res, 401, { error: "belum login" });
    send(res, 404, "tidak ada", "text/plain; charset=utf-8");
  } catch (e) {
    console.error("[dashboard]", (e as Error).message);
    send(res, 500, "kesalahan di server", "text/plain; charset=utf-8");
  }
}).listen(port, host, () => console.log(`[dashboard] http://${host}:${port}  · membaca ${dir}/ · hanya baca`));
