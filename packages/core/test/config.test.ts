import { describe, expect, it } from "vitest";
import { backoffDelayMs, loadConfig, mask } from "../src/index.ts";

describe("loadConfig safety gates", () => {
  it("defaults to monitor-only with live trading and signing off", () => {
    const c = loadConfig({});
    expect(c.APP_MODE).toBe("monitor_only");
    expect(c.LIVE_TRADING_ENABLED).toBe(false);
    expect(c.SIGNING_ENABLED).toBe(false);
  });
  it("refuses to start with live trading or signing enabled", () => {
    expect(() => loadConfig({ LIVE_TRADING_ENABLED: "true" })).toThrow(/Phase 7/);
    expect(() => loadConfig({ SIGNING_ENABLED: "true" })).toThrow(/Phase 7/);
  });
  it("refuses non-loopback binds", () => {
    expect(() => loadConfig({ API_HOST: "0.0.0.0" })).toThrow(/loopback/);
  });
  it("masks secrets", () => {
    expect(mask("abcdef123456xyz")).toBe("abc***xyz");
    expect(mask(undefined)).toBe("<unset>");
    expect(mask("short")).toBe("***");
  });
});

describe("backoffDelayMs", () => {
  it("grows exponentially, caps, and applies jitter", () => {
    expect(backoffDelayMs(0, 500, 30_000, () => 0.999)).toBe(499);
    expect(backoffDelayMs(3, 500, 30_000, () => 0.999)).toBe(3996);
    expect(backoffDelayMs(20, 500, 30_000, () => 0.999)).toBe(29_970);
    expect(backoffDelayMs(5, 500, 30_000, () => 0)).toBe(0);
  });
});

describe("loadConfig Phase 1", () => {
  it("parses CSV lists and alert kinds default", () => {
    const c = loadConfig({ TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_ALLOWED_CHAT_IDS: "123, -456" });
    expect(c.TELEGRAM_ALLOWED_CHAT_IDS).toEqual([123, -456]);
    expect(c.ALERT_KINDS).toEqual(["buy", "sell"]);
    expect(loadConfig({ ALERT_KINDS: "buy,transfer" }).ALERT_KINDS).toEqual(["buy", "transfer"]);
  });
  it("refuses an open Telegram bot", () => {
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: "1:x" })).toThrow(/ALLOWED_CHAT_IDS/);
  });
  it("treats the placeholder token as unset", () => {
    expect(loadConfig({ TELEGRAM_BOT_TOKEN: "your-telegram-bot-token-here" }).TELEGRAM_BOT_TOKEN).toBeUndefined();
  });
  it("requires real RPC URLs for provider=rpc", () => {
    expect(() => loadConfig({ SOLANA_PROVIDER: "rpc" })).toThrow(/SOLANA_RPC_URL/);
    expect(() => loadConfig({ SOLANA_PROVIDER: "rpc", SOLANA_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=YOUR_KEY", SOLANA_WS_URL: "wss://mainnet.helius-rpc.com/?api-key=YOUR_KEY" })).toThrow(/placeholder/);
  });
  it("validates tracked wallet addresses", () => {
    expect(() => loadConfig({ TRACKED_WALLETS: "not-an-address" })).toThrow();
  });
});
