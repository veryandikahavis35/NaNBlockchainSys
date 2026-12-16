-- Phase 1: event details, per-wallet event keys, system state. Idempotent.

ALTER TABLE chain_events ADD COLUMN IF NOT EXISTS details JSONB;
CREATE INDEX IF NOT EXISTS chain_events_sig_wallet ON chain_events (signature, wallet);
CREATE INDEX IF NOT EXISTS chain_events_kind ON chain_events (kind);

CREATE TABLE IF NOT EXISTS system_state (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO system_state (key, value) VALUES ('paused', 'false'), ('emergency_stop', 'false')
ON CONFLICT (key) DO NOTHING;
