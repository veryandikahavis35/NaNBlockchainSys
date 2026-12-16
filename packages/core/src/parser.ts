import { DEX_PROGRAMS, NATIVE_SOL, STABLE_QUOTES, WSOL_MINT } from "./dex-programs.ts";
import type { EventDetails, EventKind, RawChainEvent, RpcInstruction, RpcTransaction } from "./types.ts";

export interface ParseOptions {
  provider: string;
  commitment?: "confirmed" | "finalized";
}

interface TokenDelta {
  mint: string;
  delta: bigint;
  decimals: number;
}

const keyOf = (k: { pubkey: string } | string) => (typeof k === "string" ? k : k.pubkey);

function allInstructions(tx: RpcTransaction): RpcInstruction[] {
  const inner = (tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions);
  return [...tx.transaction.message.instructions, ...inner];
}

function venuesOf(tx: RpcTransaction): string[] {
  const seen = new Set<string>();
  for (const ix of allInstructions(tx)) {
    const name = DEX_PROGRAMS[ix.programId];
    if (name) seen.add(name);
  }
  // Fallback: program invocations in logs (covers instructions not returned as parsed).
  for (const line of tx.meta?.logMessages ?? []) {
    const m = /^Program (\w{32,44}) invoke/.exec(line);
    const name = m ? DEX_PROGRAMS[m[1]!] : undefined;
    if (name) seen.add(name);
  }
  return [...seen];
}

/** Token balance change per mint for token accounts owned by `wallet`. */
function tokenDeltas(tx: RpcTransaction, wallet: string): Map<string, TokenDelta> {
  const out = new Map<string, TokenDelta>();
  const add = (mint: string, amount: bigint, decimals: number) => {
    const cur = out.get(mint);
    out.set(mint, { mint, delta: (cur?.delta ?? 0n) + amount, decimals });
  };
  for (const b of tx.meta?.preTokenBalances ?? []) if (b.owner === wallet) add(b.mint, -BigInt(b.uiTokenAmount.amount), b.uiTokenAmount.decimals);
  for (const b of tx.meta?.postTokenBalances ?? []) if (b.owner === wallet) add(b.mint, BigInt(b.uiTokenAmount.amount), b.uiTokenAmount.decimals);
  for (const [k, v] of out) if (v.delta === 0n) out.delete(k);
  return out;
}

/** Finds a parsed transfer counterparty for SOL or SPL tokens involving the wallet. */
function transferCounterparty(tx: RpcTransaction, wallet: string): { counterparty?: string; direction?: "in" | "out" } {
  // Map token accounts to their owners so SPL transfers resolve to wallets.
  const keys = tx.transaction.message.accountKeys.map(keyOf);
  const ownerOf = new Map<string, string>();
  for (const b of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) {
    const acct = keys[b.accountIndex];
    if (acct && b.owner) ownerOf.set(acct, b.owner);
  }
  const owner = (a?: string) => (a ? ownerOf.get(a) ?? a : undefined);
  for (const ix of allInstructions(tx)) {
    const p = ix.parsed as { type?: string; info?: Record<string, unknown> } | undefined;
    if (!p?.info || !p.type || !/^transfer(Checked)?$/.test(p.type)) continue;
    const info = p.info as { source?: string; destination?: string; authority?: string };
    const from = info.authority ?? owner(info.source);
    const to = owner(info.destination);
    if (from === wallet && to) return { counterparty: to, direction: "out" };
    if (to === wallet && from) return { counterparty: from, direction: "in" };
  }
  return {};
}

/**
 * Classifies one transaction from the perspective of a tracked wallet.
 * Rules (conservative; anything else is "unknown"):
 * - meta.err set                                   -> failed
 * - known DEX program + one non-quote token up + quote down  -> buy
 * - known DEX program + one non-quote token down + quote up  -> sell
 * - known DEX program + token A down, token B up, quote ~0   -> sell A (idx 0) + buy B (idx 1), medium
 * - no DEX, exactly one asset moved                         -> transfer (in/out)
 * Balance pattern without a known DEX is never called a swap.
 */
export function parseTransaction(tx: RpcTransaction, wallet: string, opts: ParseOptions): RawChainEvent[] {
  const signature = tx.transaction.signatures[0] ?? "";
  const base = {
    signature,
    wallet,
    slot: tx.slot,
    commitment: opts.commitment ?? ("confirmed" as const),
    provider: opts.provider,
    ...(tx.blockTime != null ? { providerTs: tx.blockTime * 1000 } : {}),
  };
  const mk = (eventIndex: number, kind: EventKind, details: EventDetails): RawChainEvent => ({ ...base, eventIndex, kind, details });

  if (!tx.meta) return [mk(0, "unknown", { confidence: "low", reasons: ["transaction meta missing"] })];

  const keys = tx.transaction.message.accountKeys;
  const idx = keys.findIndex((k) => keyOf(k) === wallet);
  const k0 = idx >= 0 ? keys[idx] : undefined;
  const signer = typeof k0 === "object" ? k0.signer : idx === 0;
  const feePayer = idx === 0;
  const fee = tx.meta.fee;
  const venues = venuesOf(tx);
  const common = { feeLamports: fee, feePayer, signer, venues };

  if (tx.meta.err != null) {
    return [mk(0, "failed", { ...common, confidence: "high", reasons: [`transaction failed: ${JSON.stringify(tx.meta.err)}`] })];
  }

  // Native SOL delta, excluding the network fee when the wallet paid it.
  let solDelta = 0n;
  if (idx >= 0) {
    solDelta = BigInt(tx.meta.postBalances[idx] ?? 0) - BigInt(tx.meta.preBalances[idx] ?? 0);
    if (feePayer) solDelta += BigInt(fee);
  }
  const tokens = tokenDeltas(tx, wallet);
  // wSOL counts as SOL.
  const wsol = tokens.get(WSOL_MINT);
  const quoteSol = solDelta + (wsol?.delta ?? 0n);
  tokens.delete(WSOL_MINT);

  const stable = [...tokens.values()].filter((t) => STABLE_QUOTES[t.mint]);
  const others = [...tokens.values()].filter((t) => !STABLE_QUOTES[t.mint]);
  const reasons: string[] = [];
  if (venues.length) reasons.push(`venue: ${venues.join(", ")}`);

  // Choose quote leg: SOL unless SOL moved ~0 and exactly one stablecoin moved.
  let quote = NATIVE_SOL;
  let quoteDelta = quoteSol;
  let quoteDecimals = 9;
  if (quoteSol === 0n && stable.length === 1) {
    quote = stable[0]!.mint;
    quoteDelta = stable[0]!.delta;
    quoteDecimals = stable[0]!.decimals;
  }

  if (venues.length > 0 && others.length === 1) {
    const t = others[0]!;
    const det = {
      ...common, mint: t.mint, tokenDelta: t.delta.toString(), tokenDecimals: t.decimals,
      quote, quoteDelta: quoteDelta.toString(), quoteDecimals, solDeltaExFee: solDelta.toString(),
    };
    if (t.delta > 0n && quoteDelta < 0n) {
      if (quote === NATIVE_SOL) reasons.push("SOL cost may include token-account rent and tips");
      return [mk(0, "buy", { ...det, confidence: signer ? "high" : "medium", reasons: [...reasons, "token in, quote out"] })];
    }
    if (t.delta < 0n && quoteDelta > 0n) {
      return [mk(0, "sell", { ...det, confidence: signer ? "high" : "medium", reasons: [...reasons, "token out, quote in"] })];
    }
  }

  if (venues.length > 0 && others.length === 2) {
    const out = others.find((t) => t.delta < 0n);
    const inn = others.find((t) => t.delta > 0n);
    if (out && inn) {
      const r = [...reasons, "token-to-token swap; no direct quote leg"];
      return [
        mk(0, "sell", { ...common, mint: out.mint, tokenDelta: out.delta.toString(), tokenDecimals: out.decimals, counterparty: inn.mint, confidence: "medium", reasons: r }),
        mk(1, "buy", { ...common, mint: inn.mint, tokenDelta: inn.delta.toString(), tokenDecimals: inn.decimals, counterparty: out.mint, confidence: "medium", reasons: r }),
      ];
    }
  }

  // Transfers: no DEX evidence and exactly one asset moved for this wallet.
  const moved: { asset: string; delta: bigint; decimals: number }[] = [
    ...(quoteSol !== 0n ? [{ asset: NATIVE_SOL, delta: quoteSol, decimals: 9 }] : []),
    ...[...tokens.values()].map((t) => ({ asset: t.mint, delta: t.delta, decimals: t.decimals })),
  ];
  if (venues.length === 0 && moved.length === 1) {
    const m = moved[0]!;
    const cp = transferCounterparty(tx, wallet);
    return [
      mk(0, "transfer", {
        ...common,
        ...(m.asset === NATIVE_SOL ? { quote: NATIVE_SOL, quoteDelta: m.delta.toString(), quoteDecimals: 9 } : { mint: m.asset, tokenDelta: m.delta.toString(), tokenDecimals: m.decimals }),
        solDeltaExFee: solDelta.toString(),
        direction: m.delta > 0n ? "in" : "out",
        ...(cp.counterparty ? { counterparty: cp.counterparty } : {}),
        confidence: cp.counterparty ? "high" : "medium",
        reasons: ["single asset moved, no swap venue"],
      }),
    ];
  }

  const quoteOnly = venues.length > 0 && others.length === 0 && quoteSol !== 0n && stable.length > 0;
  const why =
    moved.length === 0 ? "no balance change for wallet"
    : quoteOnly ? "quote-to-quote swap (SOL/stablecoin), not a token trade"
    : venues.length === 0 ? `${moved.length} assets moved without a known swap venue`
    : "swap venue present but balance pattern is not a simple buy/sell";
  return [
    mk(0, "unknown", {
      ...common,
      solDeltaExFee: solDelta.toString(),
      confidence: "low",
      reasons: [...reasons, why, ...moved.map((m) => `${m.asset}: ${m.delta}`)],
    }),
  ];
}
