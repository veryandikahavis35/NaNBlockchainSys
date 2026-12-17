import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { LogStream, type LogEvent, type LogStreamOptions } from "../src/index.ts";

type Mode = "ok" | "silent" | "mute-wallets" | "refuse" | "no-answer";
const open: { close: () => void }[] = [];
afterEach(() => { for (const x of open.splice(0)) x.close(); });
const until = async (f: () => boolean, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(first: Mode, opt: Partial<LogStreamOptions> = {}) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const st = { mode: first, conns: 0, probes: 0, unsubs: 0, subs: new Map<string, { ws: WebSocket; id: number }>() };
  let sid = 1;
  const note = (ws: WebSocket, id: number, signature: string) => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "logsNotification", params: { subscription: id, result: { context: { slot: 5 }, value: { signature, err: null, logs: ["x"] } } } }));
  wss.on("connection", (ws) => {
    st.conns++;
    ws.on("message", (d) => {
      const j = JSON.parse(String(d));
      if (j.method === "logsUnsubscribe") { st.unsubs++; ws.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: true })); return; }
      if (st.mode === "no-answer") return;
      if (st.mode === "refuse") { ws.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, error: { code: -32005, message: "too many" } })); return; }
      const id = sid++, a = j.params[0].mentions[0] as string;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: id }));
      if (a === "PROBE") { st.probes++; if (st.mode !== "silent") note(ws, id, "p" + id); } else st.subs.set(a, { ws, id });
    });
  });
  const events: LogEvent[] = [], down: string[] = []; let lives = 0;
  const s = new LogStream({
    url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, wallets: ["W1", "W2"], commitment: "processed", probeAddress: "PROBE",
    onLogs: (e) => events.push(e), onLive: () => { lives++; }, onDown: (w) => down.push(w),
    ackMs: 80, probeMs: 80, quietMs: 60_000, pingMs: 60_000, graceMs: 30, minBackoffMs: 5, maxBackoffMs: 20, ...opt,
  });
  open.push({ close: () => { s.stop(); for (const c of wss.clients) c.terminate(); wss.close(); } });
  s.start();
  return { s, st, events, down, lives: () => lives, wss, tx: (w: string, sig: string) => { const x = st.subs.get(w)!; if (st.mode === "ok") note(x.ws, x.id, sig); } };
}

describe("log stream", () => {
  it("is live only after data arrived, and hands out wallet events but not the probe's", async () => {
    const t = await setup("ok");
    expect(t.s.live).toBe(false);
    await until(() => t.s.live);
    t.tx("W2", "a");
    await until(() => t.events.length === 1);
    expect(t.events[0]).toMatchObject({ wallet: "W2", signature: "a", slot: 5, logs: ["x"] });
    await until(() => t.st.unsubs === 1);
    expect(t.down).toEqual([]);
  });

  it.each([["silent", /tidak ada data/], ["refuse", /ditolak server: too many/], ["no-answer", /tidak dijawab/]] as const)("replaces a connection that is open but useless (%s)", async (mode, why) => {
    const t = await setup(mode);
    await until(() => t.down.length >= 2);
    expect(t.down[0]).toMatch(why);
    expect(t.s.live).toBe(false);
    expect(t.s.downMs).toBeGreaterThan(0);
    t.st.mode = "ok";
    await until(() => t.s.live);
    t.tx("W1", "b");
    await until(() => t.events.length === 1);
  });

  it("recovers when the server drops it and comes back silent (the failure of 2026-12-17)", async () => {
    const t = await setup("ok");
    await until(() => t.s.live);
    t.st.mode = "silent";
    for (const c of t.wss.clients) c.terminate();
    await until(() => t.down.some((x) => /tidak ada data/.test(x)));
    expect(t.s.live).toBe(false);
    t.st.mode = "ok";
    await until(() => t.s.live);
    expect(t.lives()).toBe(2);
  });

  it("notices a live connection that goes quiet", async () => {
    const t = await setup("ok", { quietMs: 40 });
    await until(() => t.st.probes >= 3); // quiet but working: probed again and kept
    expect(t.st.conns).toBe(1);
    t.st.mode = "silent";
    await until(() => t.st.conns >= 2);
    expect(t.down[0]).toMatch(/tidak ada data/);
  });

  it("notices wallet transactions that only the poll sees, but not one that came through or is too old", async () => {
    const t = await setup("ok");
    await until(() => t.s.live);
    t.s.expect("old", Date.now());
    for (const sig of ["a", "b", "c"]) { t.tx("W1", sig); t.s.expect(sig, Date.now() + 6000); }
    await wait(120);
    expect(t.st.conns).toBe(1);
    const real = Date.now;
    try {
      const at = real() + 10_000; Date.now = () => at + (real() - at + 10_000);
      t.st.mode = "mute-wallets";
      t.s.expect("x", Date.now()); t.s.expect("y", Date.now());
      await until(() => t.down.length === 1);
    } finally { Date.now = real; }
    expect(t.down[0]).toMatch(/2 transaksi target/);
  });

  it("gives up a socket that stops answering pings, and stays stopped after stop()", async () => {
    const t = await setup("ok", { pingMs: 30 });
    await until(() => t.s.live);
    for (const c of t.wss.clients) (c as unknown as { _receiver: { removeAllListeners: (e: string) => void } })._receiver.removeAllListeners("ping");
    await until(() => t.down.length >= 1);
    expect(t.down[0]).toMatch(/ping/);
    t.s.stop();
    const n = t.st.conns;
    await wait(80);
    expect(t.st.conns).toBe(n);
  });
});
