-- Known holes in ingested data (hyperactive-wallet throttling, reconcile window exceeded). Idempotent.
CREATE TABLE IF NOT EXISTS data_gaps (
  id                     BIGSERIAL PRIMARY KEY,
  wallet                 TEXT NOT NULL,
  from_signature         TEXT,
  from_slot              BIGINT,
  to_signature           TEXT,
  to_slot                BIGINT,
  dropped_notifications  INTEGER NOT NULL DEFAULT 0,
  reason                 TEXT NOT NULL,
  started_at             TIMESTAMPTZ NOT NULL,
  ended_at               TIMESTAMPTZ NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_gaps_wallet ON data_gaps (wallet);
