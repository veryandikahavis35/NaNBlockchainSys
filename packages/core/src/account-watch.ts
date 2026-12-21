/**
 * Watches the SOL balance of one wallet (accountSubscribe). For a wallet whose address is put into thousands of other
 * people's (mostly failed) transactions: logsSubscribe delivers all of those (135 per second measured on 2026-12-20 for a
 * popular trader, about 7 GB a day per stream), while his balance only changes when something really happens to it.
 * Every transaction he signs changes it (at least the fee); small incoming amounts are spam and are not reported.
 */
import WebSocket from "ws";

export interface AccountWatchOptions {
  url: string;
  address: string;
  /** His balance changed in this slot. */
  onChange: (slot: number) => void;
  /** Connected (again) and subscribed: a good moment to look for what was missed. */
  onLive?: () => void;
  onDown?: (why: string) => void;
  /** Incoming amounts below this are ignored (lamports). */
  dustLamports?: number;
  pingMs?: number;
  ackMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export class AccountWatch {
  private readonly o: Required<AccountWatchOptions>;
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private ping: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private ack: NodeJS.Timeout | null = null;
  /** Last balance seen (lamports). */
  lamports: number | null = null;
  live = false;

  constructor(o: AccountWatchOptions) {
    this.o = { onLive: () => {}, onDown: () => {}, dustLamports: 5_000_000, pingMs: 20_000, ackMs: 10_000, minBackoffMs: 1000, maxBackoffMs: 30_000, ...o };
  }

  start() { this.stopped = false; this.connect(); }
  stop() { this.stopped = true; this.drop(); if (this.retry) clearTimeout(this.retry); this.retry = null; }

  /** A balance read another way. True when it shows a change that was not reported yet. */
  check(lamports: number): boolean {
    const before = this.lamports;
    this.lamports = lamports;
    return before !== null && this.counts(lamports - before);
  }
  private counts(d: number) { return d < 0 || d >= this.o.dustLamports; }

  private drop() {
    this.live = false;
    if (this.ping) clearInterval(this.ping);
    if (this.ack) clearTimeout(this.ack);
    this.ping = this.ack = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.removeAllListeners(); ws.on("error", () => {}); ws.terminate(); }
  }
  private down(why: string) {
    if (this.stopped || this.retry) return;
    this.drop();
    this.o.onDown(why);
    const wait = Math.min(this.o.maxBackoffMs, this.o.minBackoffMs * 2 ** this.attempt++);
    this.retry = setTimeout(() => { this.retry = null; if (!this.stopped) this.connect(); }, wait);
  }
  private connect() {
    const ws = new WebSocket(this.o.url);
    this.ws = ws;
    let sub: number | null = null, pong = true;
    this.ack = setTimeout(() => this.down("langganan tidak dijawab"), this.o.ackMs);
    ws.on("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "accountSubscribe", params: [this.o.address, { commitment: "confirmed", encoding: "base64" }] }));
      this.ping = setInterval(() => { if (!pong) { this.down("tidak ada jawaban ping"); return; } pong = false; ws.ping(); }, this.o.pingMs);
    });
    ws.on("pong", () => { pong = true; });
    ws.on("error", () => this.down("koneksi error")); // the message may hold the address with the API key
    ws.on("close", () => this.down("koneksi ditutup"));
    ws.on("message", (raw) => {
      let j: { id?: number; result?: number; error?: { message?: string }; params?: { subscription: number; result: { context: { slot: number }; value: { lamports: number } | null } } };
      try { j = JSON.parse(String(raw)); } catch { return; }
      if (j.id === 1) {
        if (typeof j.result !== "number") { this.down(`langganan ditolak: ${j.error?.message ?? "?"}`); return; }
        sub = j.result; this.live = true; this.attempt = 0;
        if (this.ack) clearTimeout(this.ack);
        this.o.onLive();
        return;
      }
      if (!j.params || j.params.subscription !== sub) return;
      const now = j.params.result.value?.lamports ?? 0, before = this.lamports;
      this.lamports = now;
      if (before === null || this.counts(now - before)) this.o.onChange(j.params.result.context.slot);
    });
  }
}
