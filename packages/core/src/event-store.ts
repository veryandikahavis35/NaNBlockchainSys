import type { ChainEvent, EventKind } from "./types.ts";
import type { PgLike } from "./checkpoint.ts";

export interface EventQuery {
  wallet?: string;
  kinds?: EventKind[];
  limit?: number;
}

export interface EventStore {
  /** Persists the event. Returns false if event_key already exists (durable dedup). */
  insert(e: ChainEvent): Promise<boolean>;
  /** True if any event for (signature, wallet) is already stored. */
  hasSignature(signature: string, wallet: string): Promise<boolean>;
  recent(q?: EventQuery): Promise<ChainEvent[]>;
}

export class InMemoryEventStore implements EventStore {
  readonly events = new Map<string, ChainEvent>();
  async insert(e: ChainEvent): Promise<boolean> {
    if (this.events.has(e.eventKey)) return false;
    this.events.set(e.eventKey, e);
    return true;
  }
  async hasSignature(signature: string, wallet: string): Promise<boolean> {
    for (const e of this.events.values()) if (e.signature === signature && e.wallet === wallet) return true;
    return false;
  }
  async recent(q: EventQuery = {}): Promise<ChainEvent[]> {
    return [...this.events.values()]
      .filter((e) => (!q.wallet || e.wallet === q.wallet) && (!q.kinds || q.kinds.includes(e.kind)))
      .sort((a, b) => b.slot - a.slot || b.receivedTs - a.receivedTs)
      .slice(0, q.limit ?? 50);
  }
}

export class PgEventStore implements EventStore {
  constructor(private readonly pg: PgLike) {}

  async insert(e: ChainEvent): Promise<boolean> {
    const r = await this.pg.query(
      `INSERT INTO chain_events
        (event_key, signature, event_index, wallet, slot, commitment, kind, provider, provider_ts, received_ts, details, raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9/1000.0),to_timestamp($10/1000.0),$11,$12)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        e.eventKey, e.signature, e.eventIndex, e.wallet, e.slot, e.commitment, e.kind, e.provider,
        e.providerTs ?? null, e.receivedTs,
        e.details === undefined ? null : JSON.stringify(e.details),
        e.raw === undefined ? null : JSON.stringify(e.raw),
      ],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async hasSignature(signature: string, wallet: string): Promise<boolean> {
    const r = await this.pg.query("SELECT 1 FROM chain_events WHERE signature = $1 AND wallet = $2 LIMIT 1", [signature, wallet]);
    return r.rows.length > 0;
  }

  async recent(q: EventQuery = {}): Promise<ChainEvent[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.wallet) { params.push(q.wallet); where.push(`wallet = $${params.length}`); }
    if (q.kinds?.length) { params.push(q.kinds); where.push(`kind = ANY($${params.length})`); }
    params.push(Math.min(q.limit ?? 50, 500));
    const r = await this.pg.query(
      `SELECT event_key, signature, event_index, wallet, slot, commitment, kind, provider,
              (extract(epoch from provider_ts)*1000)::bigint AS provider_ts,
              (extract(epoch from received_ts)*1000)::bigint AS received_ts, details
         FROM chain_events ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY slot DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return r.rows.map((row) => ({
      eventKey: row.event_key,
      signature: row.signature,
      eventIndex: row.event_index,
      wallet: row.wallet,
      slot: Number(row.slot),
      commitment: row.commitment,
      kind: row.kind,
      provider: row.provider,
      ...(row.provider_ts != null ? { providerTs: Number(row.provider_ts) } : {}),
      receivedTs: Number(row.received_ts),
      ...(row.details ? { details: row.details } : {}),
    })) as ChainEvent[];
  }
}
