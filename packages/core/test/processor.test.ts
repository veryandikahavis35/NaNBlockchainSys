import { describe, expect, it } from "vitest";
import { EventProcessor, InMemoryDedupStore, InMemoryEventStore, fakeSignature, fakeWallet, type EventStore, type RawChainEvent } from "../src/index.ts";

const W1 = fakeWallet(1);
const W2 = fakeWallet(2);
const ev = (i: number, over: Partial<RawChainEvent> = {}): RawChainEvent => ({
  signature: fakeSignature(i), eventIndex: 0, wallet: W1, slot: 100 + i, commitment: "confirmed", provider: "mock", ...over,
});

function setup() {
  const events = new InMemoryEventStore();
  const processor = new EventProcessor({ dedup: new InMemoryDedupStore(), events, now: () => 1_700_000_000_000 });
  return { events, processor };
}

describe("EventProcessor", () => {
  it("persists a valid event with receive time and per-wallet event key", async () => {
    const { processor, events } = setup();
    const r = await processor.handle(ev(1));
    expect(r.status).toBe("processed");
    if (r.status !== "processed") return;
    expect(r.event.eventKey).toBe(`${fakeSignature(1)}:${W1}:0`);
    expect(r.event.kind).toBe("unknown");
    expect(r.event.receivedTs).toBe(1_700_000_000_000);
    expect(await events.hasSignature(fakeSignature(1), W1)).toBe(true);
    expect(await events.hasSignature(fakeSignature(1), W2)).toBe(false);
  });

  it("uses the caller's receive timestamp when given", async () => {
    const { processor } = setup();
    const r = await processor.handle(ev(2), { receivedTs: 42 });
    expect(r.status === "processed" && r.event.receivedTs).toBe(42);
  });

  it("drops duplicates", async () => {
    const { processor, events } = setup();
    await processor.handle(ev(3));
    expect((await processor.handle(ev(3))).status).toBe("duplicate");
    expect(events.events.size).toBe(1);
  });

  it("keeps the same tx for two tracked wallets as two events", async () => {
    const { processor, events } = setup();
    await processor.handle(ev(4));
    expect((await processor.handle(ev(4, { wallet: W2 }))).status).toBe("processed");
    expect(events.events.size).toBe(2);
  });

  it("falls back to DB uniqueness when the dedup cache is lost", async () => {
    const { processor, events } = setup();
    await processor.handle(ev(5));
    const restarted = new EventProcessor({ dedup: new InMemoryDedupStore(), events });
    expect((await restarted.handle(ev(5))).status).toBe("duplicate");
  });

  it("rejects invalid payloads", async () => {
    const { processor, events } = setup();
    const bad = [
      ev(6, { signature: "not-a-sig" }),
      ev(7, { wallet: "0OIl-bad" }),
      ev(8, { slot: -1 }),
      ev(9, { commitment: "rooted" as never }),
      ev(10, { kind: "maybe-buy" as never }),
    ];
    for (const b of bad) expect((await processor.handle(b)).status).toBe("invalid");
    expect(events.events.size).toBe(0);
  });

  it("releases the claim when persistence fails so a retry succeeds", async () => {
    let fail = true;
    const inner = new InMemoryEventStore();
    const flaky: EventStore = {
      insert: async (e) => { if (fail) throw new Error("db down"); return inner.insert(e); },
      hasSignature: (s, w) => inner.hasSignature(s, w),
      recent: (q) => inner.recent(q),
    };
    const p = new EventProcessor({ dedup: new InMemoryDedupStore(), events: flaky });
    await expect(p.handle(ev(11))).rejects.toThrow("db down");
    fail = false;
    expect((await p.handle(ev(11))).status).toBe("processed");
  });
});
