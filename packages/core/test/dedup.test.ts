import { describe, expect, it } from "vitest";
import { InMemoryDedupStore, RedisDedupStore, type RedisLike } from "../src/dedup.ts";

describe("InMemoryDedupStore", () => {
  it("claims a key exactly once", async () => {
    const d = new InMemoryDedupStore();
    expect(await d.claim("a")).toBe(true);
    expect(await d.claim("a")).toBe(false);
    expect(await d.claim("b")).toBe(true);
  });

  it("allows re-claim after release", async () => {
    const d = new InMemoryDedupStore();
    await d.claim("a");
    await d.release("a");
    expect(await d.claim("a")).toBe(true);
  });

  it("expires entries after TTL", async () => {
    let t = 0;
    const d = new InMemoryDedupStore(1000, 100, () => t);
    expect(await d.claim("a")).toBe(true);
    t = 999;
    expect(await d.claim("a")).toBe(false);
    t = 1001;
    expect(await d.claim("a")).toBe(true);
  });

  it("bounds memory by evicting oldest", async () => {
    const d = new InMemoryDedupStore(60_000, 2);
    await d.claim("a");
    await d.claim("b");
    await d.claim("c"); // evicts "a"
    expect(await d.claim("a")).toBe(true);
    expect(await d.claim("c")).toBe(false);
  });
});

describe("RedisDedupStore", () => {
  it("uses SET NX EX semantics", async () => {
    const kv = new Map<string, string>();
    const calls: unknown[][] = [];
    const redis: RedisLike = {
      async set(key, value, ...rest) {
        calls.push([key, value, ...rest]);
        if (kv.has(key)) return null;
        kv.set(key, value);
        return "OK";
      },
      async del(key) {
        return kv.delete(key) ? 1 : 0;
      },
    };
    const d = new RedisDedupStore(redis, 60);
    expect(await d.claim("sig:0")).toBe(true);
    expect(await d.claim("sig:0")).toBe(false);
    expect(calls[0]).toEqual(["swi:dedup:sig:0", "1", "EX", 60, "NX"]);
    await d.release("sig:0");
    expect(await d.claim("sig:0")).toBe(true);
  });
});
