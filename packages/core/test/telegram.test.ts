import { describe, expect, it } from "vitest";
import { TelegramBot, formatEventAlert, formatUnits, type ChainEvent } from "../src/index.ts";

function bot(allowed = [111]) {
  const sent: any[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({ method: url.split("/").pop(), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true, result: [] }));
  }) as typeof fetch;
  const b = new TelegramBot({ token: "123:abc", allowedChatIds: allowed, fetchFn, minIntervalMs: 0 });
  return { b, sent };
}
const now = () => Math.floor(Date.now() / 1000);
const msg = (id: number, chat: number, text: string, date = now()) => ({ update_id: id, message: { date, text, chat: { id: chat } } });

describe("TelegramBot", () => {
  it("runs commands only for allowlisted chats", async () => {
    const { b } = bot();
    b.command("status", async () => "ok!");
    expect(await b.handleUpdate(msg(1, 111, "/status"))).toBe("ok!");
    expect(await b.handleUpdate(msg(2, 999, "/status"))).toBeNull();
  });

  it("ignores backlog from before start and non-commands", async () => {
    const { b } = bot();
    b.command("status", async () => "ok!");
    expect(await b.handleUpdate(msg(3, 111, "/status", now() - 3600))).toBeNull();
    expect(await b.handleUpdate(msg(4, 111, "hello"))).toBeNull();
  });

  it("strips @botname, passes args, reports unknown commands and handler errors", async () => {
    const { b } = bot();
    b.command("wallet", async (args) => `arg=${args[0]}`);
    b.command("boom", async () => { throw new Error("<bad>"); });
    expect(await b.handleUpdate(msg(5, 111, "/wallet@MyBot abc"))).toBe("arg=abc");
    expect(await b.handleUpdate(msg(6, 111, "/nope"))).toMatch(/Unknown command/);
    expect(await b.handleUpdate(msg(7, 111, "/boom"))).toBe("Error: &lt;bad&gt;");
  });

  it("broadcasts only to allowlisted chats with HTML parse mode", async () => {
    const { b, sent } = bot([1, 2]);
    b.broadcast("<b>hi</b>");
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.map((s) => [s.method, s.body.chat_id, s.body.parse_mode])).toEqual([["sendMessage", 1, "HTML"], ["sendMessage", 2, "HTML"]]);
  });
});

describe("TelegramBot on a bad connection", () => {
  /** Answers each send with the next step: "down" = connection lost, otherwise the JSON reply. */
  const flaky = (steps: ("down" | object)[], o: { giveUpMs?: number } = {}) => {
    const delivered: string[] = [], warned: string[] = [];
    let calls = 0;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const step = steps[calls++] ?? { ok: true, result: {} };
      if (step === "down") throw new TypeError("fetch failed");
      if ((step as { ok: boolean }).ok) delivered.push(JSON.parse(String(init.body)).text);
      return new Response(JSON.stringify(step));
    }) as typeof fetch;
    const b = new TelegramBot({ token: "1:a", allowedChatIds: [1], fetchFn, minIntervalMs: 0, retryMs: 1, ...o, log: { info: () => {}, warn: (_x, m) => warned.push(m ?? "") } });
    return { b, delivered, warned, calls: () => calls };
  };
  const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

  it("sends a message again until it arrives, once and in order", async () => {
    const { b, delivered, calls } = flaky(["down", "down", "down"]);
    b.broadcast("SELL");
    b.broadcast("BUY");
    await wait();
    expect(delivered).toEqual(["SELL", "BUY"]);
    expect(calls()).toBe(5);
  });

  it("does not repeat a message Telegram refuses, and goes on with the next one", async () => {
    const { b, delivered, calls } = flaky([{ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }]);
    b.broadcast("<broken");
    b.broadcast("next");
    await wait();
    expect(delivered).toEqual(["next"]);
    expect(calls()).toBe(2);
  });

  it("retries a Telegram server error and gives up only after the limit", async () => {
    const bad = { ok: false, error_code: 502, description: "Bad Gateway" };
    const once = flaky([bad]);
    once.b.broadcast("x");
    await wait();
    expect(once.delivered).toEqual(["x"]);
    const never = flaky(Array(1000).fill("down"), { giveUpMs: 20 });
    never.b.broadcast("lost");
    await wait(150);
    expect(never.delivered).toEqual([]);
    expect(never.warned.at(-1)).toContain("dropping");
  });
});

describe("formatting", () => {
  it("formats signed base units", () => {
    expect(formatUnits("-500000000", 9)).toBe("-0.5");
    expect(formatUnits(1234567890123n, 6)).toBe("1,234,567.890123");
    expect(formatUnits("0", 6)).toBe("0");
  });

  it("builds a BUY alert with escaped label and solscan link", () => {
    const e: ChainEvent = {
      signature: "S".repeat(88), eventIndex: 0, wallet: "W".repeat(44), slot: 5, commitment: "confirmed", kind: "buy", provider: "rpc",
      providerTs: 1_000_000, receivedTs: 1_003_000, eventKey: "k",
      details: { mint: "M".repeat(44), tokenDelta: "1000000", tokenDecimals: 6, quote: "SOL", quoteDelta: "-250000000", quoteDecimals: 9, venues: ["Pump.fun"], confidence: "high", reasons: [] },
    };
    const text = formatEventAlert(e, { label: "<whale>" });
    expect(text).toContain("🟢 BUY");
    expect(text).toContain("&lt;whale&gt;");
    expect(text).toContain("SOL: -0.25");
    expect(text).toContain("detected ~3s after block");
    expect(text).toContain(`https://solscan.io/tx/${"S".repeat(88)}`);
  });
});
