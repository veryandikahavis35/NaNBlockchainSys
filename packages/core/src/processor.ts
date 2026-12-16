import { RawChainEventSchema, eventKeyOf, type ChainEvent, type RawChainEvent } from "./types.ts";
import type { DedupStore } from "./dedup.ts";
import type { EventStore } from "./event-store.ts";

export type ProcessResult =
  | { status: "processed"; event: ChainEvent }
  | { status: "duplicate"; eventKey: string }
  | { status: "invalid"; error: string };

export interface ProcessorStats {
  processed: number;
  duplicates: number;
  invalid: number;
  errors: number;
}

/**
 * validate -> dedup -> persist. Idempotent. Checkpoints are advanced by the
 * reconciler (see ingestor.ts), not here.
 */
export class EventProcessor {
  readonly stats: ProcessorStats = { processed: 0, duplicates: 0, invalid: 0, errors: 0 };

  constructor(private readonly deps: { dedup: DedupStore; events: EventStore; now?: () => number }) {}

  async handle(raw: RawChainEvent, opts: { receivedTs?: number } = {}): Promise<ProcessResult> {
    const receivedTs = opts.receivedTs ?? (this.deps.now ?? Date.now)();
    const parsed = RawChainEventSchema.safeParse(raw);
    if (!parsed.success) {
      this.stats.invalid++;
      return { status: "invalid", error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
    }
    const event: ChainEvent = { ...parsed.data, receivedTs, eventKey: eventKeyOf(parsed.data) };

    if (!(await this.deps.dedup.claim(event.eventKey))) {
      this.stats.duplicates++;
      return { status: "duplicate", eventKey: event.eventKey };
    }
    try {
      if (!(await this.deps.events.insert(event))) {
        this.stats.duplicates++; // fast cache lost (restart) but DB has it
        return { status: "duplicate", eventKey: event.eventKey };
      }
      this.stats.processed++;
      return { status: "processed", event };
    } catch (err) {
      await this.deps.dedup.release(event.eventKey); // allow retry; DB unique key keeps it idempotent
      this.stats.errors++;
      throw err;
    }
  }
}
