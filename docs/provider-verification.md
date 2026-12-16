# Provider verification — 2026-12-06

Fetched from official vendor pages on 2026-12-06. Re-check before subscribing; vendor pages are undated or old.

## Helius — https://www.helius.dev/pricing, https://www.helius.dev/docs/billing/plans.md
| Plan | $/month | Credits | RPC req/s |
|---|---:|---:|---:|
| Free | 0 | 1M | 10 |
| Developer | 49 | 10M | 50 |
| Business | 499 | 100M | 200 |
| Professional | 999 | 200M | 500 |

- **Standard WebSocket** (`logsSubscribe`, `accountSubscribe`, `signatureSubscribe`, `slotSubscribe`, …): all plans incl. Free.
- **Enhanced WebSocket** (`transactionSubscribe`, `accountSubscribe` with Helius filters): Developer and above. **Not on Free.**
- **LaserStream gRPC mainnet**: Business and above (Free/Developer: devnet only).
- **Webhooks**: all plans, 1 credit/event. Docs recommend **Parsed Streams** (1 credit/event, all plans) for new builds.
- **Parsed Events API** replaces Enhanced Transactions API: all plans, 10 credits/request.
- **`getTransactionsForAddress`** (Helius-only): up to 1,000 full txs per call, 10 credits per 100 txs; plan requirement **not stated** → verify in dashboard.
- WebSocket metering: 2 credits per 0.1 MB; 10-minute inactivity timeout → ping at least every minute.
- Caveat: pricing page frontmatter dated 2025-01-20; plans doc and pricing page disagree on minor items (data add-on prices, gRPC wording).

## Jupiter — https://developers.jup.ag/docs (dev.jup.ag now redirects here)
- Swap API base: `https://api.jup.ag/swap/v2` (`/order`, `/execute`, `/build`); legacy `/swap/v1/quote` still listed.
- Quotes work without key; keyless = 0.5 req/s. Free key = 1 req/s. Developer $25/mo = 10 req/s. Launch $100, Pro $500.
- Rate limits are per organisation. Phase 6 only.

## QuickNode — https://www.quicknode.com/chains/solana
- Free trial: 1 month, 10M credits, 15 RPS. Build $49/mo (monthly) 50 RPS. Accelerate $249/mo. Scale $499/mo 250 RPS.
- Yellowstone-compatible gRPC: **Scale and Enterprise only**.
- Use as a backfill/second-opinion candidate only; not subscribing now.

## RugCheck
- Website and swagger UI are JavaScript-rendered; no endpoints, auth, limits or terms could be verified.
- **Status: unverified. Do not depend on it.** Phase 3 implements on-chain checks independently; re-evaluate with a browser review of docs + terms.

## Differences vs. the spec
- Spec says Helius Business lists gRPC — confirmed for mainnet; also a $999 Professional tier exists.
- Spec cites `https://dev.jup.ag/docs` — now redirects to `developers.jup.ag`; Swap API is **v2**.
- Spec's Jupiter "$25/month" — confirmed (Developer).
- Enhanced `transactionSubscribe` is **not** on Helius Free → ingestion design below uses standard methods.
