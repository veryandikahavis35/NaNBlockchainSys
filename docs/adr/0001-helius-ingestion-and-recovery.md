# ADR 0001 — Helius ingestion and recovery

Status: **Accepted, implemented in Phase 1** · Date: 2026-12-06

## Context
Monitor 10–20 wallets on mainnet, read-only, starting on Helius Free (10 req/s, 1M credits/month).
Helius Free includes standard Solana WebSocket methods but **not** enhanced `transactionSubscribe`
(Developer+). The PC can go offline; missed events must be recovered.

## Decision (as implemented)
1. **Live stream:** one `logsSubscribe { mentions: [wallet] }` per wallet at `confirmed`
   (the filter accepts a single address — confirmed in Helius docs). Protocol ping every 30 s; a socket that
   misses a pong is terminated. Reconnect with exponential backoff + full jitter; all subscriptions are
   re-created on reconnect. Code: `packages/core/src/rpc-provider.ts`.
2. **Hydrate:** `getTransaction(sig, { encoding: jsonParsed, maxSupportedTransactionVersion: 1 })`.
   Mainnet carries **v1 transactions** (found during Phase 1 verification); on error -32015 the adapter raises the
   cap once and logs a warning. All HTTP calls share a token bucket (`RPC_MAX_RPS`, default 8).
   429 honours `Retry-After`, else backs off 1 s → 2 s → … ≤ 15 s.
3. **Completeness (reconcile):** per wallet, page `getSignaturesForAddress(wallet, { until: checkpoint })`,
   process **oldest-first**, advance the signature checkpoint after each signature. A failure stops that wallet's
   pass **without** advancing, so nothing is skipped. Runs at startup, after every reconnect, when a wallet is
   added, and every `RECONCILE_INTERVAL_SEC`. The live path never moves checkpoints. Code: `ingestor.ts`.
4. **New wallets** start from "now" (`INITIAL_HISTORY=0`); empty wallets get a sentinel checkpoint so their first
   tx is still recovered. Historical ingestion is Phase 2.
5. **Dedup:** event key `signature:wallet:eventIndex`; Redis `SET NX` fast path + Postgres UNIQUE; `hasSignature`
   check before hydrating avoids paying for the same tx twice.
6. **Queue:** in-process rate-limited pipeline instead of BullMQ for Phase 1. Durability comes from the
   checkpoint + reconcile design (a crash loses only in-flight work, which the next pass redoes). BullMQ is
   planned for Phase 2 historical ingestion jobs, where persistence of long job lists matters.
7. **Upgrade path:** Developer ($49) → `transactionSubscribe` behind the same `SolanaProvider` interface if
   measured credits/latency require it. gRPC only after a latency benchmark.

## Consequences
- Credit use per day ≈ (tx count × 1 getTransaction) + (wallets × 1440 / interval × getSignaturesForAddress)
  + WebSocket bandwidth. With 20 wallets and a 60 s interval that is 28,800 signature calls/day before any tx;
  **measure via `/metrics` (`today` counters) before choosing a plan.** Raise `RECONCILE_INTERVAL_SEC` to save credits.
- `confirmed` commitment: rare forks could produce an event for a tx that is later dropped; Phase 2 accounting
  will re-check finality before using events for PnL.
- Reconcile pass bound (5,000 signatures): beyond that the gap is reported (log + Telegram) rather than hidden.

## Alternatives considered
- Webhooks / Parsed Streams: need a public HTTPS endpoint → conflicts with local-only.
- Enhanced WS now: requires paid plan before a measured need.
- Yellowstone gRPC: $499+/month; deferred until benchmark.
