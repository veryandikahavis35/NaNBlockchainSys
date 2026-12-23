import WebSocket from "ws";
import { backoffDelayMs } from "./backoff.ts";
import { isQuotaError } from "./helius-usage.ts";
import type { Metrics } from "./metrics.ts";
import type { GetSignaturesOptions, ProviderStatus, SolanaProvider } from "./provider.ts";
import { RateLimiter } from "./rate-limiter.ts";
import type { RpcTransaction, SignatureInfo, SignatureNotification } from "./types.ts";

export interface RpcProviderOptions {
  name?: string;
  rpcUrl: string;
  wsUrl: string;
  /** Requests per second across all HTTP RPC calls. */
  maxRps?: number;
  commitment?: "confirmed" | "finalized";
  requestTimeoutMs?: number;
  pingIntervalMs?: number;
  metrics?: Metrics;
  log?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  /** Highest transaction version to request (mainnet has v1 transactions as of 2026-12). */
  maxTxVersion?: number;
  /** The provider refused a call because the credit quota is used up. */
  onQuotaExhausted?: () => void;
  /** For tests. */
  fetchFn?: typeof fetch;
}

export class RpcError extends Error {
  constructor(message: string, readonly code?: number, readonly retryable = false, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Hides api-key query values in URLs for logs. */
export function redactUrl(url: string): string {
  return url.replace(/(api[-_]?key=)[^&]+/gi, "$1***");
}

/**
 * Standard Solana JSON-RPC + WebSocket adapter (works with Helius Free or any RPC).
 * Live: one logsSubscribe { mentions: [wallet] } per wallet (the filter accepts one address).
 * Keepalive: protocol ping every 30 s (Helius idle timeout is 10 min); dead socket if no pong.
 * Reconnect: exponential backoff + jitter; all subscriptions are re-created on reconnect.
 */
export class SolanaRpcProvider implements SolanaProvider {
  readonly name: string;
  private readonly limiter: RateLimiter;
  /** Requests waiting in the rate-limit queue right now. */
  get queued(): number { return this.limiter.pending; }
  private readonly commitment: "confirmed" | "finalized";
  private ws: WebSocket | null = null;
  private st: ProviderStatus = "disconnected";
  private wallets = new Set<string>();
  private readonly subByWallet = new Map<string, number>();
  private readonly walletBySub = new Map<number, string>();
  private readonly pendingReq = new Map<number, { wallet?: string; kind: "sub" | "unsub" }>();
  private nextId = 1;
  private attempt = 0;
  private stopped = true;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private awaitingPong = false;
  private onSignature: ((n: SignatureNotification) => void) | null = null;
  private onStatus: ((s: ProviderStatus) => void) | undefined;
  private readonly fetchFn: typeof fetch;
  private maxTxVersion: number;
  private readonly maxRps: number;
  private last429 = 0;
  private lastRateUp = 0;

  constructor(private readonly opts: RpcProviderOptions) {
    this.name = opts.name ?? "rpc";
    this.maxRps = opts.maxRps ?? 5;
    this.limiter = new RateLimiter(this.maxRps);
    this.commitment = opts.commitment ?? "confirmed";
    this.fetchFn = opts.fetchFn ?? fetch;
    this.maxTxVersion = opts.maxTxVersion ?? 1;
  }

  status(): ProviderStatus {
    return this.st;
  }

  async start(wallets: string[], onSignature: (n: SignatureNotification) => void, onStatus?: (s: ProviderStatus) => void) {
    this.wallets = new Set(wallets);
    this.onSignature = onSignature;
    this.onStatus = onStatus;
    this.stopped = false;
    this.connect();
  }

  async setWallets(wallets: string[]) {
    const next = new Set(wallets);
    const added = [...next].filter((w) => !this.wallets.has(w));
    const removed = [...this.wallets].filter((w) => !next.has(w));
    this.wallets = next;
    if (this.st !== "connected") return; // applied on (re)connect
    for (const w of added) this.subscribeWallet(w);
    for (const w of removed) this.unsubscribeWallet(w);
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.clearPing();
    this.ws?.removeAllListeners();
    this.ws?.terminate();
    this.ws = null;
    this.setStatus("disconnected");
  }

  // ---------------- WebSocket ----------------

  private connect() {
    if (this.stopped) return;
    this.setStatus("connecting");
    const ws = new WebSocket(this.opts.wsUrl, { handshakeTimeout: 10_000 });
    this.ws = ws;
    ws.on("open", () => {
      this.attempt = 0;
      this.subByWallet.clear();
      this.walletBySub.clear();
      this.pendingReq.clear();
      this.setStatus("connected");
      for (const w of this.wallets) this.subscribeWallet(w);
      this.startPing();
    });
    ws.on("message", (data) => this.onMessage(data.toString()));
    ws.on("pong", () => {
      this.awaitingPong = false;
    });
    ws.on("error", (err) => this.opts.log?.warn({ err: err.message, url: redactUrl(this.opts.wsUrl) }, "websocket error"));
    ws.on("close", (code) => {
      this.clearPing();
      if (this.ws !== ws) return;
      this.ws = null;
      this.setStatus("disconnected");
      if (this.stopped) return;
      this.opts.metrics?.inc("ws_reconnects");
      const delay = Math.max(250, backoffDelayMs(this.attempt++, 1000, 30_000));
      this.opts.log?.warn({ code, delayMs: delay, attempt: this.attempt }, "websocket closed; reconnecting");
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private startPing() {
    this.clearPing();
    this.awaitingPong = false;
    this.pingTimer = setInterval(() => {
      if (!this.ws) return;
      if (this.awaitingPong) {
        this.opts.log?.warn({}, "no pong; terminating websocket");
        this.ws.terminate();
        return;
      }
      this.awaitingPong = true;
      this.ws.ping();
    }, this.opts.pingIntervalMs ?? 30_000);
  }

  private clearPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private send(obj: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private subscribeWallet(wallet: string) {
    const id = this.nextId++;
    this.pendingReq.set(id, { wallet, kind: "sub" });
    this.send({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [wallet] }, { commitment: this.commitment }] });
  }

  private unsubscribeWallet(wallet: string) {
    const sub = this.subByWallet.get(wallet);
    if (sub === undefined) return;
    this.subByWallet.delete(wallet);
    this.walletBySub.delete(sub);
    const id = this.nextId++;
    this.pendingReq.set(id, { kind: "unsub" });
    this.send({ jsonrpc: "2.0", id, method: "logsUnsubscribe", params: [sub] });
  }

  private onMessage(text: string) {
    const receivedTs = Date.now();
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === "number" && this.pendingReq.has(msg.id)) {
      const req = this.pendingReq.get(msg.id)!;
      this.pendingReq.delete(msg.id);
      if (msg.error) {
        this.opts.log?.warn({ error: msg.error, wallet: req.wallet }, `${req.kind}scribe failed`);
        return;
      }
      if (req.kind === "sub" && req.wallet && typeof msg.result === "number") {
        if (!this.wallets.has(req.wallet)) {
          // Removed while the subscribe was in flight.
          this.send({ jsonrpc: "2.0", id: this.nextId++, method: "logsUnsubscribe", params: [msg.result] });
          return;
        }
        this.subByWallet.set(req.wallet, msg.result);
        this.walletBySub.set(msg.result, req.wallet);
      }
      return;
    }
    if (msg.method === "logsNotification") {
      const wallet = this.walletBySub.get(msg.params?.subscription);
      const value = msg.params?.result?.value;
      const slot = msg.params?.result?.context?.slot;
      if (!wallet || typeof value?.signature !== "string" || typeof slot !== "number") return;
      this.opts.metrics?.inc("ws_notifications");
      this.onSignature?.({ wallet, signature: value.signature, slot, err: value.err ?? null, receivedTs, ...(Array.isArray(value.logs) ? { logs: value.logs as string[] } : {}) });
    }
  }

  private setStatus(s: ProviderStatus) {
    if (this.st === s) return;
    this.st = s;
    this.onStatus?.(s);
  }

  // ---------------- HTTP JSON-RPC ----------------

  async rpc<T>(method: string, params: unknown[], retries = 5): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.limiter.acquire();
      this.opts.metrics?.inc(`rpc_calls.${method}`);
      try {
        const res = await this.fetchFn(this.opts.rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(this.opts.requestTimeoutMs ?? 15_000),
        });
        if (res.status === 429) {
          this.opts.metrics?.inc("rpc_429");
          this.on429();
          if (this.opts.onQuotaExhausted && isQuotaError(429, await res.text().catch(() => ""))) this.opts.onQuotaExhausted();
          const ra = Number(res.headers.get("retry-after"));
          throw new RpcError("HTTP 429 rate limited", 429, true, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
        }
        if (res.status >= 500) throw new RpcError(`HTTP ${res.status}`, res.status, true);
        if (!res.ok) throw new RpcError(`HTTP ${res.status}`, res.status, false);
        const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
        if (body.error) {
          // -32005 node behind / -32004 block not available / -32603 internal: transient.
          const retryable = [-32005, -32004, -32603, -32007].includes(body.error.code);
          throw new RpcError(`${method}: ${body.error.message}`, body.error.code, retryable);
        }
        this.onSuccess();
        return body.result as T;
      } catch (err) {
        const retryable = err instanceof RpcError ? err.retryable : true; // network errors / timeouts
        this.opts.metrics?.inc(`rpc_errors.${method}`);
        if (!retryable || attempt >= retries) throw err;
        // 429: honour Retry-After, else back off harder than for other transient errors.
        const delay =
          err instanceof RpcError && err.code === 429
            ? err.retryAfterMs ?? Math.min(15_000, 1000 * 2 ** attempt + backoffDelayMs(0, 500))
            : Math.max(200, backoffDelayMs(attempt, 500, 10_000));
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /** Current effective requests/second (adaptive). */
  get currentRps(): number {
    return this.limiter.rate;
  }

  /** AIMD: cut the rate by 30% on 429 (at most once per second), floor 1 req/s. */
  private on429() {
    const now = Date.now();
    if (now - this.last429 < 1000) return;
    this.last429 = now;
    const next = Math.max(1, this.limiter.rate * 0.7);
    if (next < this.limiter.rate) {
      this.limiter.setRate(next);
      this.opts.log?.warn({ rps: Number(next.toFixed(2)) }, "rate limited by provider; slowing down");
    }
  }

  /** Recover +0.5 req/s every 10 s after 30 s without a 429, up to the configured max. */
  private onSuccess() {
    const now = Date.now();
    if (this.limiter.rate >= this.maxRps || now - this.last429 < 30_000 || now - this.lastRateUp < 10_000) return;
    this.lastRateUp = now;
    this.limiter.setRate(Math.min(this.maxRps, this.limiter.rate + 0.5));
  }

  async getSignatures(wallet: string, o: GetSignaturesOptions = {}): Promise<SignatureInfo[]> {
    const cfg: Record<string, unknown> = { limit: Math.min(o.limit ?? 1000, 1000), commitment: this.commitment };
    if (o.until) cfg.until = o.until;
    if (o.before) cfg.before = o.before;
    const res = await this.rpc<SignatureInfo[]>("getSignaturesForAddress", [wallet, cfg]);
    return res.map((s) => ({ signature: s.signature, slot: s.slot, err: s.err ?? null, blockTime: s.blockTime ?? null }));
  }

  async getTransaction(signature: string): Promise<RpcTransaction | null> {
    try {
      return await this.rpc<RpcTransaction | null>("getTransaction", [
        signature,
        { encoding: "jsonParsed", maxSupportedTransactionVersion: this.maxTxVersion, commitment: this.commitment },
      ]);
    } catch (err) {
      // -32015: tx uses a newer version than requested. Raise the cap once (parser only reads
      // version-independent fields) and log loudly so the parser can be reviewed for the new format.
      const m = err instanceof RpcError && err.code === -32015 ? /maxSupportedTransactionVersion":\s*(\d+)/.exec(err.message) : null;
      if (m && Number(m[1]) > this.maxTxVersion) {
        this.opts.log?.warn({ from: this.maxTxVersion, to: Number(m[1]) }, "new transaction version on chain; raising maxSupportedTransactionVersion — review parser");
        this.opts.metrics?.inc("tx_version_raised");
        this.maxTxVersion = Number(m[1]);
        return this.getTransaction(signature);
      }
      throw err;
    }
  }
}
