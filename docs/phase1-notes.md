# Phase 1 — read-only wallet monitor

## What it does
- Watches up to `MAX_WALLETS` (default 20) wallets via WebSocket, hydrates each tx, classifies it, stores it.
- Recovers missed txs after disconnect/restart via signature checkpoints (see ADR 0001).
- Telegram alerts (allowlisted chats only) and commands: `/help /status /wallets /wallet <addr> /recent /pause /resume /emergency_stop CONFIRM`.
- API (127.0.0.1:4000): `GET /health`, `GET|POST /wallets`, `DELETE /wallets/:address`, `GET /events?wallet=&kind=&limit=`, `GET|PATCH /state`.
- Worker (127.0.0.1:4001): `GET /health`, `GET /metrics` (P50/P95/P99 latency, RPC call counts per day).

## Classification rules (`packages/core/src/parser.ts`)
| Kind | Rule |
|---|---|
| failed | `meta.err` set |
| buy | known swap program (outer/inner ix or logs) **and** one non-quote token up **and** quote (SOL+wSOL or USDC/USDT) down |
| sell | known swap program **and** one non-quote token down **and** quote up |
| sell+buy | known swap program, token A down + token B up (token-to-token), confidence medium |
| transfer | **no** swap program and exactly one asset moved; counterparty resolved to the owning wallet |
| unknown | everything else, with reasons (no balance change, quote-to-quote swap, multi-asset without venue, …) |

Known swap programs (verified on official docs **and** confirmed executable on mainnet 2026-12-06):
Jupiter v6, Raydium AMM v4/CPMM/CLMM/LaunchLab, Orca Whirlpools, Meteora DLMM/DAMM v2, Pump.fun, PumpSwap, Phoenix.
A tx routed only through an unlisted venue stays `unknown` — by design.

Known limitations:
- BUY SOL cost can include token-account rent (~0.002 SOL) and tips; Phase 2 accounting separates them.
- Swaps by a program/bot on behalf of the wallet (wallet not signer) get `medium` confidence.
- No price/USD values yet (Phase 2+).

## Adding your own wallets
Every path checks on-chain that the address is a wallet (system-owned), not a token mint, token account or program.
- Telegram: `/add <address> [label]`, `/remove <address>`, `/wallets`
- Terminal: `npm run wallet -- add <address> [label]`, `npm run wallet -- remove <address>`, `npm run wallet -- list`
- API: `POST /wallets {"address": "...", "label": "..."}` (422 if not a wallet)

New wallets start from "now"; past trades are Phase 2.

## Hyperactive-wallet guard
If a wallet exceeds `WALLET_MAX_TX_PER_MIN` (default 30) live tx/minute, it is throttled for `WALLET_THROTTLE_MINUTES` (default 10):
its txs are not fetched, other wallets keep real-time alerts, Telegram is told, and the skipped range is stored in `data_gaps`
(`/gaps`, `GET /gaps`). Afterwards its checkpoint jumps to the newest signature. Set 0 to disable.

## RPC rate
`RPC_MAX_RPS` (default 5) is a ceiling. On HTTP 429 the rate drops 30% (min 1 req/s) and recovers +0.5 req/s every 10 s after 30 s without 429.

## Demo / mainnet verification
`npm run demo:random -- 60` (read-only, writes nothing to the database) checks program IDs on-chain, classifies recent real
trades, streams 3 random recent traders live through the real pipeline, then compares with on-chain signatures and
reconciles anything not seen live.

Results with Helius Free on 2026-12-07:
- Run A (bot wallet, about 25 tx/s): 1,292 notifications; the queue fell about 2 min behind at 6 req/s. This motivated the guard and the adaptive rate.
- Run B (3 random traders, 90 s): 14/14 on-chain signatures caught live, 0 missed. Block to receive p50 392 ms / p95 829 ms;
  receive to stored p50 122 ms / p95 264 ms.
- Run C (45 s): 1 signature not seen live (timing not captured). The worker's periodic reconcile is the safety net for such cases.
