import { describe, expect, it } from "vitest";
import { TxFetcher } from "../src/index.ts";

const noSleep = async () => {};

describe("TxFetcher", () => {
  it("retries when the transaction is not available yet, and returns it once", async () => {
    const answers = [null, null, { id: 1 }];
    let calls = 0;
    const rec: number[] = [];
    const f = new TxFetcher(async () => answers[calls++] ?? null, { sleep: noSleep, onRecover: (_s, i) => rec.push(i.tries) });
    expect(await f.fetch("a")).toEqual({ id: 1 });
    expect(await f.fetch("a")).toBeNull(); // already handled
    expect(calls).toBe(3);
    expect(rec).toEqual([3]);
    expect(f.pending()).toEqual([]);
  });

  it("keeps a failed signature pending so a later round can still read it", async () => {
    let up = false;
    const fails: Array<{ reason: string; final: boolean }> = [];
    const f = new TxFetcher(async () => { if (!up) throw new Error("fetch failed"); return { id: 2 }; }, { delaysMs: [0, 1], sleep: noSleep, onFail: (_s, i) => fails.push(i) });
    expect(await f.fetch("b")).toBeNull();
    expect(f.pending()).toEqual(["b"]);
    expect(fails).toMatchObject([{ reason: "fetch failed", final: false }]);
    up = true;
    expect(await f.fetch("b")).toEqual({ id: 2 });
    expect(f.pending()).toEqual([]);
  });

  it("does not fetch the same signature twice at the same time", async () => {
    let calls = 0;
    const f = new TxFetcher(async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return { id: 3 }; });
    const [x, y] = await Promise.all([f.fetch("c"), f.fetch("c")]);
    expect([x, y]).toEqual([{ id: 3 }, null]);
    expect(calls).toBe(1);
  });

  it("gives up after giveUpMs", async () => {
    let t = 0, calls = 0;
    const finals: boolean[] = [];
    const f = new TxFetcher(async () => { calls++; return null; }, { delaysMs: [0], giveUpMs: 1000, now: () => t, sleep: noSleep, onFail: (_s, i) => finals.push(i.final) });
    await f.fetch("d");
    t = 1500;
    await f.fetch("d");
    await f.fetch("d");
    expect(finals).toEqual([false, true]);
    expect(calls).toBe(2);
    expect(f.pending()).toEqual([]);
  });

  it("skips signatures marked as done", async () => {
    let calls = 0;
    const f = new TxFetcher(async () => { calls++; return { id: 5 }; });
    f.markDone("e");
    expect(await f.fetch("e")).toBeNull();
    expect(calls).toBe(0);
  });
});
