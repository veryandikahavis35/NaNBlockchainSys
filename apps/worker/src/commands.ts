import {
  PublicKeySchema, SolanaRpcProvider, checkWalletAddress, escapeHtml, formatUnits, short,
  type AuditLog, type EventStore, type GapStore, type Ingestor, type Metrics, type SolanaProvider, type StateStore, type TelegramBot, type WalletStore,
} from "@swi/core";

export interface CommandDeps {
  wallets: WalletStore;
  events: EventStore;
  state: StateStore;
  provider: SolanaProvider;
  metrics: Metrics;
  ingestor: Ingestor;
  gaps: GapStore;
  audit: AuditLog;
  maxWallets: number;
  /** Called after the wallet set changes so the worker re-subscribes immediately. */
  onWalletsChanged: () => Promise<void>;
}

export function registerCommands(bot: TelegramBot, d: CommandDeps) {
  bot.command("help", async () =>
    [
      "<b>Commands</b>",
      "/status – provider, events, latency",
      "/wallets – tracked wallets",
      "/add &lt;address&gt; [label] – track a wallet",
      "/remove &lt;address&gt; – stop tracking",
      "/wallet &lt;address&gt; – last events of a wallet",
      "/gaps – known data gaps",
      "/recent – last 10 BUY/SELL",
      "/pause, /resume – mute / unmute alerts",
      "/emergency_stop CONFIRM – set emergency stop flag",
      "/emergency_clear CONFIRM – clear it",
      "<i>Monitor only. This bot cannot trade.</i>",
    ].join("\n"),
  );

  bot.command("status", async () => {
    const s = await d.state.get();
    const snap = d.metrics.snapshot();
    const lat = snap.latencyMs.receive_to_stored;
    const c = snap.counters;
    return [
      `<b>Status</b> · mode: monitor-only`,
      `Provider: ${d.provider.name} (${d.provider.status()})`,
      `Wallets: ${(await d.wallets.list()).length}`,
      `Events: buy ${c["events.buy"] ?? 0} · sell ${c["events.sell"] ?? 0} · transfer ${c["events.transfer"] ?? 0} · failed ${c["events.failed"] ?? 0} · unknown ${c["events.unknown"] ?? 0}`,
      lat ? `Latency receive→stored: p50 ${lat.p50}ms · p95 ${lat.p95}ms · p99 ${lat.p99}ms (n=${lat.n})` : "Latency: no samples yet",
      `Reconnects: ${c.ws_reconnects ?? 0} · reconcile errors: ${c.reconcile_errors ?? 0} · RPC 429: ${c.rpc_429 ?? 0}`,
      ...(d.provider instanceof SolanaRpcProvider ? [`RPC rate: ${d.provider.currentRps.toFixed(1)} req/s`] : []),
      ...d.ingestor.throttledWallets().map((t) => `⏸ Throttled ${short(t.wallet)} until ${new Date(t.until).toLocaleTimeString()} (dropped ${t.dropped})`),
      `Alerts: ${s.paused ? "PAUSED" : "on"} · Emergency stop: ${s.emergencyStop ? "ON" : "off"}`,
      `Uptime: ${Math.round(snap.uptimeSec / 60)} min`,
    ].join("\n");
  });

  bot.command("wallets", async () => {
    const ws = await d.wallets.list();
    if (!ws.length) return "No wallets tracked. Add via API: POST /wallets";
    return ["<b>Tracked wallets</b>", ...ws.map((w, i) => `${i + 1}. ${w.label ? escapeHtml(w.label) + " – " : ""}<code>${w.address}</code>`)].join("\n");
  });

  bot.command("add", async (args) => {
    const address = args[0];
    if (!address) return "Usage: /add &lt;address&gt; [label]";
    const label = args.slice(1).join(" ").slice(0, 64) || null;
    const check = await checkWalletAddress(address, d.provider instanceof SolanaRpcProvider ? d.provider : undefined);
    if (!check.ok) return `❌ Not added. ${escapeHtml(check.message)}`;
    const active = await d.wallets.list();
    if (!active.some((w) => w.address === address) && active.length >= d.maxWallets) return `❌ Wallet limit reached (${d.maxWallets}).`;
    await d.wallets.add(address, label);
    await d.audit.record("telegram", "wallet.add", { address, label });
    await d.onWalletsChanged();
    const bal = check.lamports !== undefined ? ` · balance ${formatUnits(BigInt(check.lamports), 9)} SOL` : "";
    return `✅ Tracking ${label ? escapeHtml(label) + " " : ""}<code>${address}</code>\n${escapeHtml(check.message)}${bal}\nNew activity from now on will be reported.`;
  });

  bot.command("remove", async (args) => {
    const parsed = PublicKeySchema.safeParse(args[0]);
    if (!parsed.success) return "Usage: /remove &lt;address&gt;";
    if (!(await d.wallets.remove(parsed.data))) return "That wallet is not tracked.";
    await d.audit.record("telegram", "wallet.remove", { address: parsed.data });
    await d.onWalletsChanged();
    return `Stopped tracking <code>${parsed.data}</code>. Stored history is kept.`;
  });

  bot.command("gaps", async () => {
    const gaps = (await d.gaps.list()).slice(0, 10);
    if (!gaps.length) return "No known data gaps. ✅";
    return ["<b>Known data gaps</b>", ...gaps.map((g) => `• ${short(g.wallet)} – ${escapeHtml(g.reason)} · dropped ${g.droppedNotifications} · ${g.endedAt.slice(0, 16).replace("T", " ")} UTC`)].join("\n");
  });

  bot.command("wallet", async (args) => {
    const parsed = PublicKeySchema.safeParse(args[0]);
    if (!parsed.success) return "Usage: /wallet &lt;address&gt;";
    const evs = await d.events.recent({ wallet: parsed.data, limit: 8 });
    if (!evs.length) return "No stored events for this wallet yet.";
    return [
      `<b>Last events</b> ${short(parsed.data)}`,
      ...evs.map((e) => {
        const t = e.details?.mint && e.details.tokenDelta && e.details.tokenDecimals !== undefined ? ` ${formatUnits(e.details.tokenDelta, e.details.tokenDecimals)} ${short(e.details.mint)}` : "";
        return `• ${e.kind.toUpperCase()}${t} · slot ${e.slot} · <a href="https://solscan.io/tx/${e.signature}">tx</a>`;
      }),
    ].join("\n");
  });

  bot.command("recent", async () => {
    const evs = await d.events.recent({ kinds: ["buy", "sell"], limit: 10 });
    if (!evs.length) return "No BUY/SELL events yet.";
    return evs.map((e) => `• ${e.kind.toUpperCase()} ${short(e.wallet)} ${e.details?.mint ? short(e.details.mint) : ""} · <a href="https://solscan.io/tx/${e.signature}">tx</a>`).join("\n");
  });

  bot.command("pause", async () => {
    await d.state.set({ paused: true });
    return "Alerts paused. Monitoring continues. /resume to unmute.";
  });
  bot.command("resume", async () => {
    await d.state.set({ paused: false });
    return "Alerts resumed.";
  });
  bot.command("emergency_stop", async (args) => {
    if (args[0] !== "CONFIRM") return "This sets the emergency stop flag (blocks any future order path). Send: /emergency_stop CONFIRM";
    await d.state.set({ emergencyStop: true });
    return "🛑 Emergency stop ON. (No trading exists in Phase 1; monitoring continues.)";
  });
  bot.command("emergency_clear", async (args) => {
    if (args[0] !== "CONFIRM") return "Send: /emergency_clear CONFIRM";
    await d.state.set({ emergencyStop: false });
    return "Emergency stop cleared.";
  });
  for (const [cmd, phase] of [["token", 3], ["positions", 5], ["pnl", 2]] as const) {
    bot.command(cmd, async () => `/${cmd} arrives in Phase ${phase}.`);
  }
}
