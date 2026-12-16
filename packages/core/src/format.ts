import { NATIVE_SOL, STABLE_QUOTES } from "./dex-programs.ts";
import type { ChainEvent } from "./types.ts";

/** Formats a signed base-unit amount with decimals, trimming trailing zeros. */
export function formatUnits(raw: string | bigint, decimals: number, maxFrac = 6): string {
  let v = BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

export const short = (s: string, n = 4) => (s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const quoteName = (q?: string) => (!q ? "" : q === NATIVE_SOL ? "SOL" : STABLE_QUOTES[q] ?? short(q));

/** Telegram HTML message for an event. Wording avoids implying advice or certainty. */
export function formatEventAlert(e: ChainEvent, opts: { label?: string | null; source?: string } = {}): string {
  const d = e.details;
  const icon = { buy: "🟢 BUY", sell: "🔴 SELL", transfer: "↔️ TRANSFER", failed: "⚠️ FAILED", unknown: "❔ UNKNOWN" }[e.kind];
  const who = opts.label ? `${escapeHtml(opts.label)} (${short(e.wallet)})` : short(e.wallet);
  const lines = [`<b>${icon}</b> · ${who}`];
  if (d?.mint && d.tokenDelta && d.tokenDecimals !== undefined) lines.push(`Token: <code>${d.mint}</code>\nAmount: ${formatUnits(d.tokenDelta, d.tokenDecimals)}`);
  if (d?.quoteDelta && d.quoteDecimals !== undefined) lines.push(`${quoteName(d.quote)}: ${formatUnits(d.quoteDelta, d.quoteDecimals)}`);
  if (d?.direction) lines.push(`Direction: ${d.direction}${d.counterparty ? ` · counterparty ${short(d.counterparty)}` : ""}`);
  if (d?.venues?.length) lines.push(`Venue: ${escapeHtml(d.venues.join(", "))}`);
  if (d) lines.push(`Confidence: ${d.confidence}`);
  if (opts.source === "backfill") lines.push("<i>Recovered by backfill (not real-time)</i>");
  const lag = e.providerTs ? Math.round((e.receivedTs - e.providerTs) / 1000) : null;
  lines.push(`Slot ${e.slot}${lag !== null ? ` · detected ~${lag}s after block` : ""}`);
  lines.push(`<a href="https://solscan.io/tx/${e.signature}">Solscan</a>`);
  return lines.join("\n");
}
