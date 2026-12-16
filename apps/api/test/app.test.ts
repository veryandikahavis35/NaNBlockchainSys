import { describe, expect, it } from "vitest";
import { InMemoryAuditLog, InMemoryEventStore, InMemoryStateStore, InMemoryWalletStore, fakeSignature, fakeWallet } from "@swi/core";
import { buildApp } from "../src/app.ts";

function setup(maxWallets = 2) {
  const deps = {
    appMode: "monitor_only", maxWallets,
    wallets: new InMemoryWalletStore(), events: new InMemoryEventStore(), state: new InMemoryStateStore(), audit: new InMemoryAuditLog(),
    checks: [{ name: "db", run: async () => "ok" as const }],
  };
  return { app: buildApp(deps), ...deps };
}

describe("API", () => {
  it("health reports mode with live trading off", async () => {
    const { app } = setup();
    const r = await app.inject({ method: "GET", url: "/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json().mode).toEqual({ app: "monitor_only", liveTrading: false, signing: false });
  });

  it("adds, lists, limits and removes wallets with audit entries", async () => {
    const { app, audit } = setup(2);
    expect((await app.inject({ method: "POST", url: "/wallets", payload: { address: fakeWallet(1), label: "whale" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/wallets", payload: { address: fakeWallet(2) } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/wallets", payload: { address: fakeWallet(1) } })).statusCode).toBe(201); // re-add existing is fine
    expect((await app.inject({ method: "POST", url: "/wallets", payload: { address: fakeWallet(3) } })).statusCode).toBe(409);
    expect((await app.inject({ method: "GET", url: "/wallets" })).json().wallets).toHaveLength(2);
    expect((await app.inject({ method: "DELETE", url: `/wallets/${fakeWallet(2)}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/wallets/${fakeWallet(2)}` })).statusCode).toBe(404);
    expect(audit.entries.map((e) => e.action)).toEqual(["wallet.add", "wallet.add", "wallet.add", "wallet.remove"]);
  });

  it("rejects invalid addresses and unknown fields", async () => {
    const { app } = setup();
    const r = await app.inject({ method: "POST", url: "/wallets", payload: { address: "0xdeadbeef" } });
    expect(r.statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/wallets", payload: { address: fakeWallet(1), privateKey: "x" } })).statusCode).toBe(400);
  });

  it("lists events filtered by wallet and kind", async () => {
    const { app, events } = setup();
    const base = { eventIndex: 0, slot: 1, commitment: "confirmed" as const, provider: "t", receivedTs: 1 };
    await events.insert({ ...base, signature: fakeSignature(1), wallet: fakeWallet(1), kind: "buy", eventKey: "a" });
    await events.insert({ ...base, signature: fakeSignature(2), wallet: fakeWallet(1), kind: "transfer", eventKey: "b" });
    await events.insert({ ...base, signature: fakeSignature(3), wallet: fakeWallet(2), kind: "buy", eventKey: "c" });
    const r = await app.inject({ method: "GET", url: `/events?wallet=${fakeWallet(1)}&kind=buy,sell` });
    expect(r.json().events.map((e: { eventKey: string }) => e.eventKey)).toEqual(["a"]);
    expect((await app.inject({ method: "GET", url: "/events?kind=bogus" })).statusCode).toBe(400);
  });

  it("toggles pause and emergency stop", async () => {
    const { app } = setup();
    const r = await app.inject({ method: "PATCH", url: "/state", payload: { paused: true } });
    expect(r.json()).toEqual({ paused: true, emergencyStop: false });
    expect((await app.inject({ method: "PATCH", url: "/state", payload: { trading: true } })).statusCode).toBe(400);
  });
});

describe("API address check", () => {
  it("rejects a token mint with 422 when the on-chain check says so", async () => {
    const app = buildApp({
      appMode: "monitor_only", maxWallets: 5,
      wallets: new InMemoryWalletStore(), events: new InMemoryEventStore(), state: new InMemoryStateStore(), audit: new InMemoryAuditLog(), checks: [],
      checkAddress: async () => ({ ok: false, kind: "token_mint_or_account", message: "This is a token mint" }),
    });
    const r = await app.inject({ method: "POST", url: "/wallets", payload: { address: fakeWallet(1) } });
    expect(r.statusCode).toBe(422);
    expect(r.json().kind).toBe("token_mint_or_account");
  });
});
