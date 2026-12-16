import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { EventKindSchema, PublicKeySchema, type AddressCheck, type AuditLog, type EventStore, type GapStore, type StateStore, type WalletStore } from "@swi/core";
import { runChecks, type HealthCheck } from "./health.ts";

export interface AppDeps {
  appMode: string;
  maxWallets: number;
  wallets: WalletStore;
  events: EventStore;
  state: StateStore;
  audit: AuditLog;
  checks: HealthCheck[];
  /** Optional on-chain check that the address is a wallet (not a mint/program). */
  checkAddress?: (address: string) => Promise<AddressCheck>;
  gaps?: GapStore;
  logger?: boolean | object;
}

const AddWallet = z.object({ address: PublicKeySchema, label: z.string().trim().min(1).max(64).optional() }).strict();
const EventsQuery = z.object({
  wallet: PublicKeySchema.optional(),
  kind: z.string().optional().transform((s) => (s ? s.split(",") : undefined)).pipe(z.array(EventKindSchema).optional()),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
const StatePatch = z.object({ paused: z.boolean().optional(), emergencyStop: z.boolean().optional() }).strict();

/**
 * Local-only HTTP API. Privileged routes rely on the loopback bind (enforced by loadConfig);
 * there is no auth layer yet, so never expose this port.
 */
export function buildApp(d: AppDeps): FastifyInstance {
  const app = Fastify({ logger: d.logger ?? false, bodyLimit: 16 * 1024 });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "validation", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.code(status).send({ error: status >= 500 ? "internal error" : (err as Error).message });
  });

  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health", async (_req, reply) => {
    const report = await runChecks(d.checks, d.appMode);
    return reply.code(report.status === "ok" ? 200 : 503).send(report);
  });

  app.get("/wallets", async () => ({ wallets: await d.wallets.list(true), max: d.maxWallets }));

  app.post("/wallets", async (req, reply) => {
    const body = AddWallet.parse(req.body);
    if (d.checkAddress) {
      const check = await d.checkAddress(body.address);
      if (!check.ok) return reply.code(422).send({ error: check.message, kind: check.kind });
    }
    const active = await d.wallets.list(true);
    if (!active.some((w) => w.address === body.address) && active.length >= d.maxWallets) {
      return reply.code(409).send({ error: `wallet limit reached (${d.maxWallets})` });
    }
    const w = await d.wallets.add(body.address, body.label ?? null);
    await d.audit.record("api", "wallet.add", { address: body.address, label: body.label ?? null });
    return reply.code(201).send(w);
  });

  app.delete("/wallets/:address", async (req, reply) => {
    const address = PublicKeySchema.parse((req.params as { address: string }).address);
    if (!(await d.wallets.remove(address))) return reply.code(404).send({ error: "not tracked" });
    await d.audit.record("api", "wallet.remove", { address });
    return reply.code(204).send();
  });

  app.get("/events", async (req) => {
    const q = EventsQuery.parse(req.query);
    const events = await d.events.recent({ ...(q.wallet ? { wallet: q.wallet } : {}), ...(q.kind ? { kinds: q.kind } : {}), limit: q.limit });
    return { events: events.map(({ raw: _raw, ...e }) => e) };
  });

  app.get("/gaps", async () => ({ gaps: d.gaps ? await d.gaps.list() : [] }));

  app.get("/state", async () => d.state.get());
  app.patch("/state", async (req) => {
    const patch = StatePatch.parse(req.body);
    const s = await d.state.set(patch);
    await d.audit.record("api", "state.set", patch);
    return s;
  });

  return app;
}
