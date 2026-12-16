import type { PgLike } from "./checkpoint.ts";

export interface TrackedWallet {
  address: string;
  label: string | null;
  active: boolean;
  createdAt: string;
}

export interface WalletStore {
  list(activeOnly?: boolean): Promise<TrackedWallet[]>;
  /** Upsert; re-activates a removed wallet. */
  add(address: string, label: string | null): Promise<TrackedWallet>;
  /** Soft delete (keeps history). Returns false if not found. */
  remove(address: string): Promise<boolean>;
}

export class InMemoryWalletStore implements WalletStore {
  private readonly m = new Map<string, TrackedWallet>();
  constructor(initial: { address: string; label?: string | null }[] = []) {
    for (const w of initial) this.m.set(w.address, { address: w.address, label: w.label ?? null, active: true, createdAt: new Date().toISOString() });
  }
  async list(activeOnly = true) {
    return [...this.m.values()].filter((w) => !activeOnly || w.active);
  }
  async add(address: string, label: string | null) {
    const prev = this.m.get(address);
    const w = { address, label: label ?? prev?.label ?? null, active: true, createdAt: prev?.createdAt ?? new Date().toISOString() };
    this.m.set(address, w);
    return w;
  }
  async remove(address: string) {
    const w = this.m.get(address);
    if (!w || !w.active) return false;
    w.active = false;
    return true;
  }
}

export class PgWalletStore implements WalletStore {
  constructor(private readonly pg: PgLike) {}
  private map(r: any): TrackedWallet {
    return { address: r.address, label: r.label, active: r.active, createdAt: new Date(r.created_at).toISOString() };
  }
  async list(activeOnly = true) {
    const r = await this.pg.query(`SELECT * FROM tracked_wallets ${activeOnly ? "WHERE active" : ""} ORDER BY created_at`);
    return r.rows.map((x) => this.map(x));
  }
  async add(address: string, label: string | null) {
    const r = await this.pg.query(
      `INSERT INTO tracked_wallets (address, label, active) VALUES ($1, $2, TRUE)
       ON CONFLICT (address) DO UPDATE SET active = TRUE, label = COALESCE(EXCLUDED.label, tracked_wallets.label)
       RETURNING *`,
      [address, label],
    );
    return this.map(r.rows[0]);
  }
  async remove(address: string) {
    const r = await this.pg.query("UPDATE tracked_wallets SET active = FALSE WHERE address = $1 AND active", [address]);
    return (r.rowCount ?? 0) > 0;
  }
}

/** Global switches shared by API, worker and Telegram. */
export interface SystemState {
  /** Mutes alerts (monitoring continues). */
  paused: boolean;
  /** Blocks any future order path. There is no order path in Phase 1; the flag is persisted for later phases. */
  emergencyStop: boolean;
}

export type StatePatch = { paused?: boolean | undefined; emergencyStop?: boolean | undefined };

export interface StateStore {
  get(): Promise<SystemState>;
  set(patch: StatePatch): Promise<SystemState>;
}

export class InMemoryStateStore implements StateStore {
  private s: SystemState = { paused: false, emergencyStop: false };
  async get() {
    return { ...this.s };
  }
  async set(patch: StatePatch) {
    if (patch.paused !== undefined) this.s.paused = patch.paused;
    if (patch.emergencyStop !== undefined) this.s.emergencyStop = patch.emergencyStop;
    return { ...this.s };
  }
}

export class PgStateStore implements StateStore {
  constructor(private readonly pg: PgLike) {}
  async get(): Promise<SystemState> {
    const r = await this.pg.query("SELECT key, value FROM system_state");
    const m = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
    return { paused: m.paused === true, emergencyStop: m.emergency_stop === true };
  }
  async set(patch: StatePatch) {
    const rows: [string, boolean][] = [];
    if (patch.paused !== undefined) rows.push(["paused", patch.paused]);
    if (patch.emergencyStop !== undefined) rows.push(["emergency_stop", patch.emergencyStop]);
    for (const [k, v] of rows) {
      await this.pg.query(
        `INSERT INTO system_state (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [k, JSON.stringify(v)],
      );
    }
    return this.get();
  }
}

export interface AuditLog {
  record(actor: string, action: string, details?: unknown): Promise<void>;
}

export class InMemoryAuditLog implements AuditLog {
  readonly entries: { actor: string; action: string; details?: unknown; at: string }[] = [];
  async record(actor: string, action: string, details?: unknown) {
    this.entries.push({ actor, action, details, at: new Date().toISOString() });
  }
}

export class PgAuditLog implements AuditLog {
  constructor(private readonly pg: PgLike) {}
  async record(actor: string, action: string, details?: unknown) {
    await this.pg.query("INSERT INTO audit_log (actor, action, details) VALUES ($1, $2, $3)", [actor, action, details === undefined ? null : JSON.stringify(details)]);
  }
}

/** A known hole in the data: signatures the bot deliberately or unavoidably did not ingest. */
export interface DataGap {
  wallet: string;
  fromSignature: string | null;
  fromSlot: number | null;
  toSignature: string | null;
  toSlot: number | null;
  droppedNotifications: number;
  reason: string;
  startedAt: string;
  endedAt: string;
}

export interface GapStore {
  record(g: DataGap): Promise<void>;
  list(wallet?: string): Promise<DataGap[]>;
}

export class InMemoryGapStore implements GapStore {
  readonly gaps: DataGap[] = [];
  async record(g: DataGap) {
    this.gaps.push({ ...g });
  }
  async list(wallet?: string) {
    return this.gaps.filter((g) => !wallet || g.wallet === wallet);
  }
}

export class PgGapStore implements GapStore {
  constructor(private readonly pg: PgLike) {}
  async record(g: DataGap) {
    await this.pg.query(
      `INSERT INTO data_gaps (wallet, from_signature, from_slot, to_signature, to_slot, dropped_notifications, reason, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [g.wallet, g.fromSignature, g.fromSlot, g.toSignature, g.toSlot, g.droppedNotifications, g.reason, g.startedAt, g.endedAt],
    );
  }
  async list(wallet?: string) {
    const r = await this.pg.query(
      `SELECT * FROM data_gaps ${wallet ? "WHERE wallet = $1" : ""} ORDER BY id DESC LIMIT 200`,
      wallet ? [wallet] : [],
    );
    return r.rows.map((x) => ({
      wallet: x.wallet, fromSignature: x.from_signature, fromSlot: x.from_slot === null ? null : Number(x.from_slot),
      toSignature: x.to_signature, toSlot: x.to_slot === null ? null : Number(x.to_slot), droppedNotifications: x.dropped_notifications,
      reason: x.reason, startedAt: new Date(x.started_at).toISOString(), endedAt: new Date(x.ended_at).toISOString(),
    }));
  }
}
