import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { AccountWatch } from "../src/index.ts";

const open: (() => void)[] = [];
afterEach(() => { for (const x of open.splice(0)) x(); });
const until = async (f: () => boolean, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };

async function setup(refuse = 0) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  let conns = 0, ws: WebSocket | null = null;
  wss.on("connection", (c) => c.on("message", (d) => {
    const j = JSON.parse(String(d)); conns++;
    if (conns <= refuse) { c.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, error: { message: "too many" } })); return; }
    ws = c; c.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: 7 }));
  }));
  const slots: number[] = [], downs: string[] = []; let lives = 0;
  const w = new AccountWatch({ url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, address: "A", onChange: (s) => slots.push(s), onLive: () => lives++, onDown: (y) => downs.push(y), minBackoffMs: 10 });
  open.push(() => { w.stop(); for (const c of wss.clients) c.terminate(); wss.close(); });
  w.start();
  await until(() => lives === 1);
  return { w, slots, downs, lives: () => lives, close: () => ws!.terminate(),
    note: (slot: number, lamports: number) => ws!.send(JSON.stringify({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 7, result: { context: { slot }, value: { lamports } } } })) };
}

describe("AccountWatch", () => {
  it("reports his own transactions, not incoming dust", async () => {
    const s = await setup();
    s.w.lamports = 1e9;
    s.note(1, 1e9 + 1000);       // dust
    s.note(2, 1e9 + 1000 - 5000); // a fee: he did something
    s.note(3, 2e9);              // a sell
    await until(() => s.slots.length === 2);
    expect(s.slots).toEqual([2, 3]);
  });
  it("reconnects and shows what changed in between", async () => {
    const s = await setup(1);
    expect(s.downs[0]).toContain("too many");
    s.note(1, 1e9); await until(() => s.w.lamports === 1e9);
    s.close();
    await until(() => s.lives() === 2);
    expect(s.w.check(1e9 + 10)).toBe(false);
    expect(s.w.check(0.5e9)).toBe(true);
    expect(s.w.check(0.5e9)).toBe(false);
  });
});
