/**
 * Wallet log stream that does not trust an open socket. On 2026-12-17 both streams reconnected, reported "connected" and
 * then delivered nothing for 14 hours. Here a connection only counts as live once data has really arrived on it:
 *  - every logsSubscribe must be confirmed (a refusal or no answer = reconnect, with the reason);
 *  - a probe subscription to a very busy address must deliver something, after connecting and again whenever the stream
 *    has been quiet for a while; it is dropped after the first message;
 *  - transactions found another way (the RPC poll) are reported with expect(): if the stream keeps missing them it is
 *    replaced, even when the probe works;
 *  - protocol ping/pong for a dead socket.
 */
import WebSocket from "ws";

/** USDC mint: mentioned in many transactions every second. */
const BUSY_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface LogEvent { wallet: string; signature: string; slot: number; err: unknown; logs: string[] }

export interface LogStreamOptions {
  url: string;
  wallets: string[];
  commitment: "processed" | "confirmed";
  onLogs: (e: LogEvent) => void;
  /** Data flows (again): a good moment to fetch what was missed in between. */
  onLive?: (downMs: number) => void;
  /** The connection was given up; a new one follows by itself. */
  onDown?: (why: string) => void;
  probeAddress?: string;
  /** Time for the subscriptions to be confirmed. */
  ackMs?: number;
  /** Time for the probe to deliver. */
  probeMs?: number;
  /** Quiet time after which the probe runs again. */
  quietMs?: number;
  pingMs?: number;
  /** How long the stream may lag behind expect() before a transaction counts as missed. */
  graceMs?: number;
  /** Missed transactions in a row that end the connection. */
  maxMissed?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

type Sub = { kind: "wallet"; wallet: string } | { kind: "probe" } | { kind: "other" };

export class LogStream {
  private readonly o: Required<LogStreamOptions>;
  private ws: WebSocket | null = null;
  private stopped = true;
  private nextId = 1;
  private attempt = 0;
  private readonly pending = new Map<number, Sub>();
  private readonly subs = new Map<number, Sub>();
  private timers: NodeJS.Timeout[] = [];
  private ackTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private probing = false;
  private awaitingPong = false;
  private liveAt: number | null = null;
  private downAt = Date.now();
  private dataAt: number | null = null;
  private why = "belum tersambung";
  private missed = 0;
  private readonly seen = new Map<string, number>();
  private expected: { signature: string; at: number }[] = [];
  /** Connections given up since the start. */
  drops = 0;

  constructor(o: LogStreamOptions) {
    this.o = {
      onLive: () => {}, onDown: () => {}, probeAddress: BUSY_ADDRESS, ackMs: 15_000, probeMs: 20_000, quietMs: 120_000, pingMs: 20_000,
      graceMs: 15_000, maxMissed: 2, minBackoffMs: 1000, maxBackoffMs: 30_000, ...o,
    };
  }

  /** True only while data is known to arrive. */
  get live(): boolean { return this.liveAt !== null; }
  /** Milliseconds without a working stream (0 = live). */
  get downMs(): number { return this.live ? 0 : Date.now() - this.downAt; }
  get lastDataAt(): number | null { return this.dataAt; }
  get reason(): string { return this.why; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false; this.downAt = Date.now();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.close();
    this.liveAt = null;
  }

  /** A transaction of a followed wallet, found without the stream. The stream must have shown it too. */
  expect(signature: string, blockTimeMs: number): void {
    if (this.liveAt === null || blockTimeMs < this.liveAt + 5000) return; // from before this connection
    this.expected.push({ signature, at: Math.max(Date.now(), blockTimeMs) });
  }

  // ----------------

  private connect(): void {
    if (this.stopped) return;
    this.close();
    const ws = new WebSocket(this.o.url, { handshakeTimeout: 10_000 });
    this.ws = ws;
    ws.on("open", () => {
      this.awaitingPong = false;
      for (const wallet of new Set(this.o.wallets)) this.subscribe(wallet, { kind: "wallet", wallet });
      this.ackTimer = setTimeout(() => this.fail("langganan tidak dijawab server"), this.o.ackMs);
      if (!this.pending.size) this.confirmed();
      this.timers.push(setInterval(() => {
        if (this.awaitingPong) { this.fail("server tidak menjawab ping"); return; }
        this.awaitingPong = true; ws.ping();
      }, this.o.pingMs));
      this.timers.push(setInterval(() => this.check(), Math.min(5000, this.o.graceMs, this.o.quietMs)));
    });
    ws.on("pong", () => { this.awaitingPong = false; });
    ws.on("message", (d) => this.message(String(d)));
    ws.on("error", (e) => this.fail(`koneksi error: ${e.message.replace(/api[-_]?key=[^&\s]+/gi, "api-key=***")}`));
    ws.on("close", (code) => this.fail(`ditutup server (${code})`));
  }

  private close(): void {
    for (const t of this.timers.splice(0)) clearInterval(t);
    if (this.ackTimer) clearTimeout(this.ackTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.ackTimer = this.probeTimer = null;
    this.probing = false; this.missed = 0; this.expected = [];
    this.pending.clear(); this.subs.clear();
    const ws = this.ws; this.ws = null;
    if (ws) { ws.removeAllListeners(); ws.on("error", () => {}); ws.terminate(); }
  }

  /** Gives the connection up and opens a new one. The wait grows until a connection proves itself. */
  private fail(why: string): void {
    if (this.stopped || !this.ws) return;
    if (this.liveAt !== null) this.downAt = Date.now();
    this.liveAt = null; this.why = why; this.drops++;
    this.close();
    const wait = Math.min(this.o.maxBackoffMs, this.o.minBackoffMs * 2 ** this.attempt++);
    this.retryTimer = setTimeout(() => this.connect(), wait);
    this.o.onDown(why);
  }

  private send(x: object): void { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(x)); }

  private subscribe(address: string, sub: Sub): void {
    const id = this.nextId++;
    this.pending.set(id, sub);
    this.send({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [address] }, { commitment: this.o.commitment }] });
  }

  private confirmed(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.probe();
  }

  private probe(): void {
    if (this.probing) return;
    this.probing = true;
    this.probeTimer = setTimeout(() => this.fail("tersambung tetapi tidak ada data masuk"), this.o.probeMs);
    this.subscribe(this.o.probeAddress, { kind: "probe" });
  }

  private proven(): void {
    this.probing = false;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    if (this.liveAt !== null) return;
    const down = Date.now() - this.downAt;
    this.liveAt = Date.now(); this.attempt = 0; this.why = "";
    this.o.onLive(down);
  }

  private message(text: string): void {
    let m: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: { subscription?: number; result?: { context?: { slot?: number }; value?: { signature?: string; err?: unknown; logs?: string[] } } } };
    try { m = JSON.parse(text); } catch { return; }
    if (typeof m.id === "number") {
      const sub = this.pending.get(m.id);
      if (!sub) return;
      this.pending.delete(m.id);
      if (sub.kind === "other") return;
      if (m.error || typeof m.result !== "number") { this.fail(`langganan ditolak server: ${m.error?.message ?? "jawaban tidak dikenal"}`); return; }
      this.subs.set(m.result, sub);
      if (this.ackTimer && ![...this.pending.values()].some((s) => s.kind === "wallet")) this.confirmed();
      return;
    }
    if (m.method !== "logsNotification") return;
    const id = m.params?.subscription ?? -1, sub = this.subs.get(id), v = m.params?.result?.value;
    if (!sub || typeof v?.signature !== "string") return;
    this.dataAt = Date.now();
    if (sub.kind === "probe") {
      this.subs.delete(id);
      const req = this.nextId++;
      this.pending.set(req, { kind: "other" });
      this.send({ jsonrpc: "2.0", id: req, method: "logsUnsubscribe", params: [id] });
      this.proven();
      return;
    }
    if (sub.kind !== "wallet") return;
    this.seen.set(v.signature, this.dataAt);
    if (this.seen.size > 5000) for (const k of this.seen.keys()) { this.seen.delete(k); if (this.seen.size <= 4000) break; }
    this.o.onLogs({ wallet: sub.wallet, signature: v.signature, slot: m.params?.result?.context?.slot ?? 0, err: v.err ?? null, logs: v.logs ?? [] });
  }

  private check(): void {
    if (this.liveAt === null) return;
    const now = Date.now(), due = this.expected.filter((x) => now - x.at >= this.o.graceMs);
    this.expected = this.expected.filter((x) => now - x.at < this.o.graceMs);
    for (const x of due) {
      if (this.seen.has(x.signature)) { this.missed = 0; continue; }
      if (++this.missed >= this.o.maxMissed) { this.fail(`${this.missed} transaksi target tidak lewat jalur ini`); return; }
    }
    if (now - Math.max(this.dataAt ?? 0, this.liveAt) >= this.o.quietMs) this.probe();
  }
}
