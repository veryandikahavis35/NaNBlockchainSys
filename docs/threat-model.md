# Threat model — Phase 0–1 (monitor only)

| Asset | Threat | Mitigation |
|---|---|---|
| Helius / Telegram / Jupiter keys | Leak via Git, logs, screenshots | `.env` git-ignored; `.env.example` placeholders only; `mask()` + pino redaction; `npm run check:secrets` |
| Wallet funds | Bot signs or sends a tx | No private-key variable exists; no sign/send method in `SolanaProvider`; `loadConfig` refuses `LIVE_TRADING_ENABLED`/`SIGNING_ENABLED=true` |
| Local API / DB / Redis | Access from LAN/Internet | Bound to `127.0.0.1` (config refuses other hosts; Compose binds loopback); Windows Firewall; no port forwarding |
| Data integrity | Malformed / spoofed provider payloads | Zod validation of addresses, signatures, slot, commitment; unknown → `unknown`, never guessed BUY/SELL |
| Data integrity | Duplicates, out-of-order, lost cache | Redis NX + Postgres UNIQUE; monotonic checkpoints |
| Availability | Provider outage, PC sleep/offline | Backoff + jitter, backfill from checkpoint, health endpoint shows degraded; disable Windows sleep |
| Telegram bot (Phase 1) | Strangers issue commands | Chat-ID allowlist + confirmation for privileged commands |
| Supply chain | Malicious npm package | Minimal deps, lockfile, `npm audit` in CI/manual |
| Scams | Fake "airdrop"/token links, impersonating support asking for seed phrase | Never ask for or store seed phrases; treat token metadata URLs as untrusted |

| Telegram token | Leak gives control of bot commands | Allowlist still applies; token only in `.env`; rotate via @BotFather if leaked |
| Wallet API | Local process adds wallets / toggles state | Loopback-only bind; audit_log records every change |

Out of scope until Phase 7: hot-wallet key management, transaction simulation/validation, MEV.
