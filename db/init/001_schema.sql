-- Phase 0 schema: wallets, normalized events (dedup guard), checkpoints.

CREATE TABLE IF NOT EXISTS tracked_wallets (
  address      TEXT PRIMARY KEY,
  label        TEXT,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (signature, event_index). UNIQUE is the durable dedup guarantee;
-- Redis dedup is only a fast pre-filter.
CREATE TABLE IF NOT EXISTS chain_events (
  id                   BIGSERIAL PRIMARY KEY,
  event_key            TEXT NOT NULL UNIQUE,          -- "<signature>:<wallet>:<eventIndex>"
  signature            TEXT NOT NULL,
  event_index          INTEGER NOT NULL,
  wallet               TEXT NOT NULL,
  slot                 BIGINT NOT NULL,
  commitment           TEXT NOT NULL CHECK (commitment IN ('processed','confirmed','finalized')),
  kind                 TEXT NOT NULL CHECK (kind IN ('buy','sell','transfer','failed','unknown')),
  provider             TEXT NOT NULL,
  provider_ts          TIMESTAMPTZ,
  received_ts          TIMESTAMPTZ NOT NULL,
  raw                  JSONB,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chain_events_wallet_slot ON chain_events (wallet, slot);

-- Per-stream checkpoint. Only advances forward (enforced in code and in the upsert).
CREATE TABLE IF NOT EXISTS checkpoints (
  stream_id    TEXT PRIMARY KEY,                       -- e.g. "wallet:<address>"
  slot         BIGINT NOT NULL,
  signature    TEXT NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  details     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
