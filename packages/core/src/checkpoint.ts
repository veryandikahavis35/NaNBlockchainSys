import type { Checkpoint } from "./types.ts";

/**
 * Per-wallet signature checkpoints. Meaning: every signature for this wallet up to and
 * including `signature` has been processed. Only the reconciler advances it, oldest-first,
 * so a live event processed out of order can never make the reconciler skip a gap.
 * Invariant: never moves to a lower slot.
 */
export interface CheckpointStore {
  get(streamId: string): Promise<Checkpoint | null>;
  /** Advances if cp.slot >= current.slot and signature differs. Returns true if changed. */
  advance(streamId: string, cp: Checkpoint): Promise<boolean>;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly data = new Map<string, Checkpoint>();

  async get(streamId: string): Promise<Checkpoint | null> {
    const c = this.data.get(streamId);
    return c ? { ...c } : null;
  }

  async advance(streamId: string, cp: Checkpoint): Promise<boolean> {
    const cur = this.data.get(streamId);
    if (cur && (cp.slot < cur.slot || cp.signature === cur.signature)) return false;
    this.data.set(streamId, { ...cp });
    return true;
  }
}

/** Minimal pg surface. */
export interface PgLike {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export class PgCheckpointStore implements CheckpointStore {
  constructor(private readonly pg: PgLike) {}

  async get(streamId: string): Promise<Checkpoint | null> {
    const r = await this.pg.query("SELECT slot, signature FROM checkpoints WHERE stream_id = $1", [streamId]);
    const row = r.rows[0];
    return row ? { slot: Number(row.slot), signature: row.signature } : null;
  }

  async advance(streamId: string, cp: Checkpoint): Promise<boolean> {
    // Monotonic upsert: the WHERE clause refuses to move to a lower slot.
    const r = await this.pg.query(
      `INSERT INTO checkpoints (stream_id, slot, signature, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (stream_id) DO UPDATE
         SET slot = EXCLUDED.slot, signature = EXCLUDED.signature, updated_at = now()
         WHERE checkpoints.slot <= EXCLUDED.slot AND checkpoints.signature <> EXCLUDED.signature`,
      [streamId, cp.slot, cp.signature],
    );
    return (r.rowCount ?? 0) > 0;
  }
}

export const walletStream = (wallet: string) => `wallet:${wallet}`;
