import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOpen, loadControl, loadPositions, resumeAt, saveControl, savePositions, toSaved, tradeKey, keySignature, MainnetBook, type PositionState } from "../src/index.ts";

const MINT = "6AWUpump11111111111111111111111111111111111";
const state = (o: Partial<PositionState> = {}): PositionState => ({
  buySig: "buy1", firstBuy: 1000, lastBuy: 1000, pos: 100, peak: 100, peakSinceEntry: 100, applied: new Set(["buy1"]),
  ourEntry: 1001, entryMs: 1_001_000, sellAt: 1_240_000, extended: false,
  paper: { tokens: 50, solIn: 0.05, buyPx: 0.001, buySp: 55 },
  realRes: { ok: true, tokens: 49, solIn: 0.05, px: 0.00101, feeSol: 0.0005, latS: 1.5 }, realDone: false,
  cicil: { total: 50, solIn: 0.05, logged: false, snap: { left: 50, out: 0, sells: 0, steps: [], seen: [] }, todo: [] },
  ...o,
});
let dir = "", file = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pos-")); file = join(dir, "p.json"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("open positions on disk", () => {
  it("comes back exactly as it was saved", () => {
    const p = toSaved("W", "D4CS", MINT, "RiskOn", state({ extended: true, extWhy: "rencana +4 mnt (holder ≥ 200)" }), { price: 0.002, at: 5 })!;
    savePositions(file, [p]);
    expect(loadPositions(file)).toEqual({ positions: [p], problem: null });
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });
  it("stays open until ideal, realistic and cicil are all recorded", () => {
    const done = { total: 50, solIn: 0.05, logged: true, snap: { left: 0, out: 0.06, sells: 1, steps: ["100%"], seen: [] }, todo: [] };
    expect(isOpen(state({ idealPnl: 1, realDone: true }))).toBe(true); // cicil still holds
    expect(isOpen(state({ idealPnl: 1, cicil: done }))).toBe(true); // realistic sell still on its way
    expect(isOpen(state({ idealPnl: 1, realDone: true, cicil: done }))).toBe(false);
    expect(isOpen(state({ paper: null }))).toBe(false);
    expect(toSaved("W", "D4CS", MINT, "", state({ idealPnl: 1, realDone: true, cicil: done }), null)).toBeNull();
  });
  it("stores a sell that was still running as unfinished", () => {
    const st = state({ sellWhy: "caller jual", cicil: { total: 50, solIn: 0.05, logged: false, snap: { left: 50, out: 0, sells: 0, steps: [], seen: [] }, todo: [{ fr: 0.25, key: "s1", why: "caller jual" }] } });
    const p = toSaved("W", "D4CS", MINT, "", st, null)!;
    expect(p.idealPnl).toBeNull();
    expect(p.sellWhy).toBe("caller jual");
    expect(p.cicil!.snap.left).toBe(50);
    expect(p.cicil!.todo).toEqual([{ fr: 0.25, key: "s1", why: "caller jual" }]);
  });
  it("reports a damaged file and keeps a copy", () => {
    writeFileSync(file, '{"positions":[{"wal');
    const r = loadPositions(file);
    expect(r.positions).toEqual([]);
    expect(r.problem).toContain("tidak terbaca");
    expect(readFileSync(`${file}.rusak`, "utf8")).toContain('{"wal');
  });
  it("keeps the good positions when one entry is damaged", () => {
    const p = toSaved("W", "D4CS", MINT, "", state(), null)!;
    writeFileSync(file, JSON.stringify({ positions: [p, { ...p, paper: null }] }));
    const r = loadPositions(file);
    expect(r.positions).toHaveLength(1);
    expect(r.problem).toContain("1 posisi rusak");
  });
  it("sells at once when the planned time passed while the trader was down", () => {
    expect(resumeAt({ sellAt: 10_000 }, 70_000)).toEqual({ overdueS: 60 });
    expect(resumeAt({ sellAt: 70_000 }, 10_000)).toEqual({ sellInMs: 60_000 });
  });
});

describe("emergency stop switch", () => {
  it("is off without a file and survives a restart once set", () => {
    expect(loadControl(file).stopped).toBe(false);
    saveControl(file, { stopped: true, since: "2026-12-17T00:00:00.000Z" });
    expect(loadControl(file)).toEqual({ stopped: true, since: "2026-12-17T00:00:00.000Z" });
  });
  it("counts an unreadable file as stopped", () => {
    writeFileSync(file, "{");
    expect(loadControl(file).stopped).toBe(true);
  });
});

describe("trade key", () => {
  it("only changes for a second token bought in the same transaction", () => {
    expect(tradeKey("S1", "A", [])).toBe("S1");
    expect(tradeKey("S1", "A", [{ mint: "A", key: "S1" }, { mint: "B", key: "S2" }, { mint: "C", key: undefined }])).toBe("S1");
    expect(tradeKey("S1", "B", [{ mint: "A", key: "S1" }])).toBe("S1#B");
    expect(keySignature("S1#B")).toBe("S1"); expect(keySignature("S1")).toBe("S1");
  });
  it("closing one of two real positions keeps the other in the book", () => {
    const b = new MainnetBook(file, { usd: 4, dailyLossUsd: 10, maxOpen: 2, reserveSol: 0.02 });
    const k1 = tradeKey("S1", "A", []), k2 = tradeKey("S1", "B", [{ mint: "A", key: k1 }]);
    for (const [key, mint] of [[k1, "A"], [k2, "B"]] as const) b.open({ key, label: "D4CS", mint, name: "", state: "open", at: 0, buySig: null, usd: 4, lamports: 0, sp: 60 });
    b.close(k1, 1);
    expect(b.data.positions.map((p) => p.mint)).toEqual(["B"]);
  });
});
