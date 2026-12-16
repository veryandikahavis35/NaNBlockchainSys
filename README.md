# Solana Wallet Intelligence Bot

Local, read-only Solana wallet monitor → analytics → paper trading (later).
**Current phase: 1 (read-only wallet monitor).** No signing, no live trading, no private keys anywhere.

## Layout
```
packages/core      config gates, types, RPC/WebSocket provider, mock provider, parser/classifier,
                   ingestor (live + reconcile), dedup, checkpoints, metrics, stores, Telegram
apps/api           Fastify API on 127.0.0.1:4000 — health, wallets, events, state
apps/worker        ingestion worker + Telegram bot; health/metrics on 127.0.0.1:4001
db/init            Postgres schema (idempotent; also applied by `npm run db:migrate`)
scripts/           secret scan, migration runner, mainnet verification
docs/              ADR, Phase 1 notes, threat model, cost notes, provider verification, Windows setup
```

## Local startup
Prerequisites: [docs/setup-windows.md](docs/setup-windows.md).

```powershell
Copy-Item .env.example .env        # fill in Helius key, Telegram token + chat id, DB password
npm install
npm test                            # 71 unit tests, no network/Docker needed
npm run typecheck
npm run check:secrets
docker compose up -d                # Postgres + Redis on 127.0.0.1
npm run db:migrate
npm run dev:worker                  # terminal 1
npm run dev:api                     # terminal 2
Invoke-RestMethod http://127.0.0.1:4000/health
```
- Offline demo: keep `SOLANA_PROVIDER=mock`.
- Real mainnet: `SOLANA_PROVIDER=rpc` and Helius URLs in `.env`; add wallets via the API (see [docs/phase1-notes.md](docs/phase1-notes.md)).
- Without Docker: leave `DATABASE_URL`/`REDIS_URL` empty and list wallets in `TRACKED_WALLETS` (in-memory; nothing survives a restart).

## Safety
- `loadConfig()` refuses to start with `LIVE_TRADING_ENABLED=true`, `SIGNING_ENABLED=true`, a non-loopback host,
  a Telegram token without a chat allowlist, or an API-key placeholder.
- The provider interface has no sign/send method.
- Never put a seed phrase or private key in this repo, `.env`, chat, or logs.
