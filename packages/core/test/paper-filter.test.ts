import { describe, expect, it } from "vitest";
import { judge, parseMinHolders, summarize, type FilterRow } from "../src/paper-filter.ts";

const rule = { minAgeSec: 120, minHolders: { D: 100 } };
const v = (label: string, ageSec: number | null, holders: number | null) => judge(rule, { label, ageSec, holders }).verdict;

describe("judge", () => {
  it("age for every target, holders only where set; limits are inclusive", () => {
    expect(v("x", 119, 500)).toBe("ditolak"); expect(v("x", 120, 1)).toBe("lolos");
    expect(v("D", 9999, 99)).toBe("ditolak"); expect(v("D", 9999, 100)).toBe("lolos"); expect(v("D", 5, 900)).toBe("ditolak");
  });
  it("unknown data never passes, but a known failure still rejects", () => {
    expect(v("x", null, 500)).toBe("tidak teruji"); expect(v("x", 300, null)).toBe("lolos");
    expect(v("D", 300, null)).toBe("tidak teruji"); expect(v("D", null, 5)).toBe("ditolak"); expect(v("D", 5, null)).toBe("ditolak");
  });
  it("reads the holder setting", () => { expect(parseMinHolders("D4CS:100, b:50,bad,:3,c:0")).toEqual({ D4CS: 100, b: 50 }); });
});

describe("summarize", () => {
  const rows: FilterRow[] = [
    ...[5, 1, -1, 2, -0.5].flatMap((p, i) => [{ key: `a${i}`, kind: "cek", value: "lolos" }, { key: `a${i}`, kind: "ideal", value: String(p) }]),
    { key: "b", kind: "real", value: "-2" }, { key: "b", kind: "cek", value: "ditolak" }, // the verdict can arrive after the result
    { key: "c", kind: "ideal", value: "9" }, // died before the check: no verdict
    { key: "a0", kind: "ideal", value: "5" }, // repeated after a restart
  ];
  it("keeps the groups apart, counts each trade once and leaves out untested ones", () => {
    const s = summarize(rows, new Map([["a1", 3], ["c", 7], ["old", 1]]));
    expect(s.counts).toEqual({ lolos: 5, ditolak: 1, "tidak teruji": 1 });
    expect(s.passed.ideal).toEqual({ n: 5, wins: 3, pnl: 6.5, noTop3: -1.5 });
    expect(s.passed.dry).toMatchObject({ n: 1, pnl: 3 });
    expect(s.rejected.real).toMatchObject({ n: 1, pnl: -2 });
    expect(s.rejected.ideal.n).toBe(0);
  });
});
