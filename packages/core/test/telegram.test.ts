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
