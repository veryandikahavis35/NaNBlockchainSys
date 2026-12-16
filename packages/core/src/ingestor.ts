import { backoffDelayMs } from "./backoff.ts";
import { walletStream, type CheckpointStore } from "./checkpoint.ts";
import type { EventStore } from "./event-store.ts";
import type { Metrics } from "./metrics.ts";
import { parseTransaction } from "./parser.ts";
import type { EventProcessor } from "./processor.ts";
import type { SolanaProvider } from "./provider.ts";
import type { GapStore } from "./stores.ts";
import type { ChainEvent, RpcTransaction, SignatureInfo, SignatureNotification } from "./types.ts";

export type EventSource = "live" | "backfill";

export interface ReconcileReport {
  wallet: string;
  from: string | null;
  signaturesFound: number;
  hydrated: number;
  alreadyStored: number;
  newEvents: number;
  truncated: boolean;
  initialized: boolean;
  /** True when the wallet is throttled (hyperactive) and the pass was skipped. */
  skipped?: boolean;
  error?: string;
}

export interface ThrottleInfo {
  phase: "start" | "end";
  wallet: string;
  txPerMinute: number;
  until: number;
  dropped: number;
}

export interface IngestorOptions {
  provider: SolanaProvider;
  processor: EventProcessor;
  events: EventStore;
  checkpoints: CheckpointStore;
  metrics?: Metrics;
  onEvent?: (e: ChainEvent, source: EventSource) => void;
  log?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void; error: (o: object, m?: string) => void };
  /** On first sight of a wallet, how many recent signatures to ingest (0 = start from now). */
  initialHistory?: number;
  /** Safety bound for one reconcile pass (signatures). Exceeding it is reported as truncated. */
  maxSignaturesPerPass?: number;
  /** getTransaction can return null briefly after "confirmed"; retry this many times. */
  notFoundRetries?: number;
  notFoundDelayMs?: number;
  /** Hyperactive-wallet guard: notifications per wallet per minute before throttling (0 = off). */
  maxTxPerMinute?: number;
  /** How long a hyperactive wallet stays throttled. */
  throttleCooldownMs?: number;
  onThrottle?: (info: ThrottleInfo) => void;
  /** Records data the bot knowingly did not ingest (throttled, truncated). */
  gaps?: GapStore;
  now?: () => number;
}

export class TransactionNotFoundError extends Error {}

/**
 * Live path: notification -> (skip if stored) -> getTransaction -> parse -> persist -> onEvent.
 * Completeness path (reconcile): page getSignaturesForAddress back to the checkpoint, process
 * oldest-first, advance the checkpoint after each signature. A failure stops that wallet's pass
 * without advancing, so nothing is skipped; the next pass retries.
 */
export class Ingestor {
  private readonly inflight = new Map<string, Promise<number>>();
  private readonly reconciling = new Map<string, Promise<ReconcileReport>>();
  private readonly activity = new Map<string, number[]>();
  private readonly throttled = new Map<string, { since: number; until: number; dropped: number; rate: number }>();
  private readonly ending = new Map<string, Promise<void>>();

  constructor(private readonly o: IngestorOptions) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  /** Wallets currently throttled by the hyperactive guard. */
  throttledWallets(): { wallet: string; until: number; dropped: number }[] {
    return [...this.throttled].map(([wallet, t]) => ({ wallet, until: t.until, dropped: t.dropped }));
  }

  /**
   * Returns true if the wallet must be skipped right now. Ends an expired throttle first
   * (skipping the checkpoint ahead and recording the gap).
   */
  private async guard(wallet: string, countNotification: boolean): Promise<boolean> {
    const t = this.throttled.get(wallet);
    if (t) {
      if (this.now() < t.until) {
        if (countNotification) {
          t.dropped++;
          this.o.metrics?.inc("throttled_dropped");
        }
        return true;
      }
      await this.endThrottle(wallet);
    }
    const max = this.o.maxTxPerMinute ?? 0;
    if (!countNotification || max <= 0) return false;
    const now = this.now();
    const arr = (this.activity.get(wallet) ?? []).filter((ts) => now - ts < 60_000);
    arr.push(now);
    this.activity.set(wallet, arr);
    if (arr.length > max) {
      const until = now + (this.o.throttleCooldownMs ?? 10 * 60_000);
      this.throttled.set(wallet, { since: now, until, dropped: 1, rate: arr.length });
      this.activity.delete(wallet);
      this.o.metrics?.inc("throttle_started");
      this.o.log?.warn({ wallet, txPerMinute: arr.length, until: new Date(until).toISOString() }, "hyperactive wallet throttled");
      this.o.onThrottle?.({ phase: "start", wallet, txPerMinute: arr.length, until, dropped: 1 });
      return true;
    }
    return false;
  }

  private endThrottle(wallet: string): Promise<void> {
    const existing = this.ending.get(wallet);
    if (existing) return existing;
    const p = (async () => {
      const t = this.throttled.get(wallet);
      if (!t) return;
      const stream = walletStream(wallet);
      const cp = await this.o.checkpoints.get(stream);
      const latest = await this.o.provider.getSignatures(wallet, { limit: 1 });
      const head = latest[0];
      if (head) await this.o.checkpoints.advance(stream, { slot: head.slot, signature: head.signature });
      await this.o.gaps?.record({
        wallet,
        fromSignature: cp?.signature || null,
        fromSlot: cp?.slot ?? null,
        toSignature: head?.signature ?? null,
        toSlot: head?.slot ?? null,
        droppedNotifications: t.dropped,
        reason: `hyperactive wallet (${t.rate} tx/min) throttled`,
        startedAt: new Date(t.since).toISOString(),
        endedAt: new Date(this.now()).toISOString(),
      });
      this.throttled.delete(wallet);
      this.o.metrics?.inc("throttle_ended");
      this.o.onThrottle?.({ phase: "end", wallet, txPerMinute: t.rate, until: t.until, dropped: t.dropped });
    })().finally(() => this.ending.delete(wallet));
    this.ending.set(wallet, p);
    return p;
  }

  /** Live notification handler. Never throws; failures are recovered by reconcile. */
  async onNotification(n: SignatureNotification): Promise<number> {
    try {
      if (await this.guard(n.wallet, true)) return 0;
    } catch (err) {
      this.o.log?.warn({ wallet: n.wallet, err: (err as Error).message }, "throttle bookkeeping failed");
      return 0;
    }
    return this.ingestSignature(n.wallet, n.signature, "live", n.receivedTs).catch((err: Error) => {
      this.o.metrics?.inc("live_ingest_errors");
      this.o.log?.warn({ wallet: n.wallet, signature: n.signature, err: err.message }, "live ingest failed; reconcile will retry");
      return 0;
    });
  }

  /** Returns number of new events stored. Concurrent calls for the same (wallet, sig) share work. */
  ingestSignature(wallet: string, signature: string, source: EventSource, receivedTs = Date.now()): Promise<number> {
    const key = `${wallet}:${signature}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.doIngest(wallet, signature, source, receivedTs).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async doIngest(wallet: string, signature: string, source: EventSource, receivedTs: number): Promise<number> {
    if (await this.o.events.hasSignature(signature, wallet)) {
      this.o.metrics?.inc("skipped_already_stored");
      return 0;
    }
    const tx = await this.fetchTransaction(signature);
    const hydratedTs = Date.now();
    const parsed = parseTransaction(tx, wallet, { provider: this.o.provider.name });
    let stored = 0;
    for (const raw of parsed) {
      const r = await this.o.processor.handle(raw, { receivedTs });
      if (r.status === "invalid") {
        this.o.log?.warn({ signature, wallet, error: r.error }, "invalid parsed event");
        continue;
      }
      if (r.status !== "processed") continue;
      stored++;
      const doneTs = Date.now();
      const m = this.o.metrics;
      if (m) {
        m.inc(`events.${r.event.kind}`);
        m.inc(`events_source.${source}`);
        if (source === "live") {
          if (r.event.providerTs) m.observe("block_to_receive", receivedTs - r.event.providerTs);
          m.observe("receive_to_hydrated", hydratedTs - receivedTs);
          m.observe("hydrated_to_stored", doneTs - hydratedTs);
          m.observe("receive_to_stored", doneTs - receivedTs);
        }
      }
      this.o.onEvent?.(r.event, source);
    }
    return stored;
  }

  private async fetchTransaction(signature: string): Promise<RpcTransaction> {
    const retries = this.o.notFoundRetries ?? 5;
    for (let i = 0; ; i++) {
      const tx = await this.o.provider.getTransaction(signature);
      if (tx) return tx;
      if (i >= retries) throw new TransactionNotFoundError(`transaction ${signature} not available`);
      await new Promise((r) => setTimeout(r, this.o.notFoundDelayMs ?? Math.max(300, backoffDelayMs(i, 400, 4000))));
    }
  }

  reconcileAll(wallets: string[]): Promise<ReconcileReport[]> {
    return Promise.all(wallets.map((w) => this.reconcile(w)));
  }

  /** One pass per wallet at a time. */
  reconcile(wallet: string): Promise<ReconcileReport> {
    const existing = this.reconciling.get(wallet);
    if (existing) return existing;
    const p = this.doReconcile(wallet).finally(() => this.reconciling.delete(wallet));
    this.reconciling.set(wallet, p);
    return p;
  }

  private async doReconcile(wallet: string): Promise<ReconcileReport> {
    const stream = walletStream(wallet);
    const blank = (from: string | null): ReconcileReport => ({
      wallet, from, signaturesFound: 0, hydrated: 0, alreadyStored: 0, newEvents: 0, truncated: false, initialized: false,
    });
    try {
      if (await this.guard(wallet, false)) return { ...blank(null), skipped: true };
    } catch (err) {
      return { ...blank(null), error: (err as Error).message };
    }
    const cp = await this.o.checkpoints.get(stream);
    const report = blank(cp?.signature || null);
    try {
      if (!cp) {
        // First time: start from "now" unless initialHistory > 0.
        report.initialized = true;
        const n = this.o.initialHistory ?? 0;
        const latest = await this.o.provider.getSignatures(wallet, { limit: Math.max(1, n) });
        if (latest.length === 0) {
          await this.o.checkpoints.advance(stream, { slot: 0, signature: "" });
          return report;
        }
        if (n === 0) {
          await this.o.checkpoints.advance(stream, { slot: latest[0]!.slot, signature: latest[0]!.signature });
          return report;
        }
        await this.processAscending(wallet, [...latest].reverse(), report);
        return report;
      }

      const max = this.o.maxSignaturesPerPass ?? 5000;
      const collected: SignatureInfo[] = [];
      let before: string | undefined;
      for (;;) {
        const page = await this.o.provider.getSignatures(wallet, {
          ...(cp.signature ? { until: cp.signature } : {}),
          ...(before ? { before } : {}),
          limit: 1000,
        });
        collected.push(...page);
        if (page.length < 1000) break;
        if (collected.length >= max) {
          report.truncated = true;
          break;
        }
        before = page[page.length - 1]!.signature;
      }
      report.signaturesFound = collected.length;
      if (report.truncated) {
        // The oldest signatures between the checkpoint and this window were not fetched.
        // Report the gap loudly (alert + metric); Phase 2 historical ingestion can fill it.
        this.o.log?.error({ wallet, collected: collected.length }, "reconcile truncated: data gap; Phase 2 historical ingestion needed");
        this.o.metrics?.inc("reconcile_truncated");
        const oldestFetched = collected[collected.length - 1];
        await this.o.gaps?.record({
          wallet,
          fromSignature: cp.signature || null,
          fromSlot: cp.slot,
          toSignature: oldestFetched?.signature ?? null,
          toSlot: oldestFetched?.slot ?? null,
          droppedNotifications: 0,
          reason: `reconcile window exceeded (${collected.length} signatures)`,
          startedAt: new Date(this.now()).toISOString(),
          endedAt: new Date(this.now()).toISOString(),
        });
      }
      await this.processAscending(wallet, collected.reverse(), report);
    } catch (err) {
      report.error = (err as Error).message;
      this.o.metrics?.inc("reconcile_errors");
      this.o.log?.warn({ wallet, err: report.error }, "reconcile stopped; will retry next pass");
    }
    return report;
  }

  private async processAscending(wallet: string, ascending: SignatureInfo[], report: ReconcileReport) {
    const stream = walletStream(wallet);
    for (const s of ascending) {
      if (await this.o.events.hasSignature(s.signature, wallet)) {
        report.alreadyStored++;
      } else {
        report.hydrated++;
        report.newEvents += await this.ingestSignature(wallet, s.signature, "backfill");
      }
      await this.o.checkpoints.advance(stream, { slot: s.slot, signature: s.signature });
    }
  }
}
