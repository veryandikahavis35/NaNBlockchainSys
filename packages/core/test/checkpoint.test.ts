import { describe, expect, it } from "vitest";
import { InMemoryCheckpointStore, PgCheckpointStore, type PgLike } from "../src/checkpoint.ts";

describe("InMemoryCheckpointStore", () => {
  it("starts empty and advances forward", async () => {
    const s = new InMemoryCheckpointStore();
    expect(await s.get("w")).toBeNull();
    expect(await s.advance("w", { slot: 10, signature: "a" })).toBe(true);
    expect(await s.advance("w", { slot: 12, signature: "b" })).toBe(true);
    expect(await s.get("w")).toEqual({ slot: 12, signature: "b" });
  });

  it("never moves to a lower slot; same signature is a no-op; same slot new signature advances", async () => {
    const s = new InMemoryCheckpointStore();
    await s.advance("w", { slot: 20, signature: "b" });
    expect(await s.advance("w", { slot: 15, signature: "old" })).toBe(false);
    expect(await s.advance("w", { slot: 20, signature: "b" })).toBe(false);
    expect(await s.advance("w", { slot: 20, signature: "c" })).toBe(true);
    expect(await s.get("w")).toEqual({ slot: 20, signature: "c" });
  });

  it("keeps streams independent", async () => {
    const s = new InMemoryCheckpointStore();
    await s.advance("w1", { slot: 100, signature: "x" });
    expect(await s.get("w2")).toBeNull();
  });
});

describe("PgCheckpointStore", () => {
  it("issues a monotonic upsert and maps rows", async () => {
    const queries: { text: string; params?: unknown[] }[] = [];
    const pg: PgLike = {
      async query(text, params) {
        queries.push({ text, ...(params ? { params } : {}) });
        if (text.startsWith("SELECT")) return { rows: [{ slot: "42", signature: "s" }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    };
    const s = new PgCheckpointStore(pg);
    expect(await s.get("w")).toEqual({ slot: 42, signature: "s" });
    expect(await s.advance("w", { slot: 43, signature: "t" })).toBe(true);
    expect(queries[1]?.text).toMatch(/WHERE checkpoints\.slot <= EXCLUDED\.slot/);
  });
});
