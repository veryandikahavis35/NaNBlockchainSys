import { z } from "zod";

/** Base58 alphabet (no 0, O, I, l). */
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

export const PublicKeySchema = z.string().min(32).max(44).regex(BASE58, "not base58");

/** Ed25519 signatures are 64 bytes -> 86-88 base58 chars. */
export const SignatureSchema = z.string().min(86).max(88).regex(BASE58, "not base58");

export const CommitmentSchema = z.enum(["processed", "confirmed", "finalized"]);
export type Commitment = z.infer<typeof CommitmentSchema>;

/** "unknown" is the default; never guess buy/sell. */
export const EventKindSchema = z.enum(["buy", "sell", "transfer", "failed", "unknown"]);
export type EventKind = z.infer<typeof EventKindSchema>;

export const ConfidenceSchema = z.enum(["high", "medium", "low"]);
export type Confidence = z.infer<typeof ConfidenceSchema>;

/** Signed integer amount in base units, as a decimal string (bigint-safe). */
const RawAmount = z.string().regex(/^-?\d+$/);

export const EventDetailsSchema = z.object({
  /** Non-quote token involved (BUY/SELL target, or transferred token). */
  mint: z.string().optional(),
  tokenDelta: RawAmount.optional(),
  tokenDecimals: z.number().int().min(0).max(255).optional(),
  /** Quote asset: "SOL" (native+wSOL combined) or a stablecoin mint. */
  quote: z.string().optional(),
  quoteDelta: RawAmount.optional(),
  quoteDecimals: z.number().int().optional(),
  /** Native SOL change of the wallet, fee excluded when wallet paid the fee. */
  solDeltaExFee: RawAmount.optional(),
  feeLamports: z.number().int().nonnegative().optional(),
  feePayer: z.boolean().optional(),
  signer: z.boolean().optional(),
  /** Known DEX/aggregator programs seen in outer or inner instructions. */
  venues: z.array(z.string()).default([]),
  counterparty: z.string().optional(),
  direction: z.enum(["in", "out"]).optional(),
  confidence: ConfidenceSchema,
  reasons: z.array(z.string()).default([]),
});
export type EventDetails = z.input<typeof EventDetailsSchema>;

export const RawChainEventSchema = z.object({
  signature: SignatureSchema,
  /** Index of this logical event for this wallet inside the transaction. */
  eventIndex: z.number().int().nonnegative(),
  wallet: PublicKeySchema,
  slot: z.number().int().nonnegative(),
  commitment: CommitmentSchema,
  kind: EventKindSchema.default("unknown"),
  provider: z.string().min(1),
  /** Block time (ms since epoch); second precision on Solana. */
  providerTs: z.number().int().nonnegative().optional(),
  details: EventDetailsSchema.optional(),
  raw: z.unknown().optional(),
});
export type RawChainEvent = z.input<typeof RawChainEventSchema>;
export type ChainEvent = z.output<typeof RawChainEventSchema> & {
  /** Local receive timestamp (ms since epoch). */
  receivedTs: number;
  /** Dedup identity: "<signature>:<wallet>:<eventIndex>". */
  eventKey: string;
};

export function eventKeyOf(e: { signature: string; wallet: string; eventIndex: number }): string {
  return `${e.signature}:${e.wallet}:${e.eventIndex}`;
}

/** Signature cursor. signature "" + slot 0 = "wallet had no history when tracking started". */
export interface Checkpoint {
  slot: number;
  signature: string;
}

/** getSignaturesForAddress item. */
export interface SignatureInfo {
  signature: string;
  slot: number;
  err: unknown | null;
  blockTime?: number | null;
}

/** Live notification: a signature that mentions a tracked wallet. */
export interface SignatureNotification {
  wallet: string;
  signature: string;
  slot: number;
  err: unknown | null;
  receivedTs: number;
  /** Program logs of the tx, when the provider's notification carries them. */
  logs?: string[];
}

// ---- Subset of Solana getTransaction (encoding: jsonParsed) ----
export interface RpcTokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  programId?: string;
  uiTokenAmount: { amount: string; decimals: number; uiAmountString?: string };
}
export interface RpcInstruction {
  programId: string;
  program?: string;
  parsed?: unknown;
  accounts?: string[];
  data?: string;
  stackHeight?: number | null;
}
export interface RpcAccountKey {
  pubkey: string;
  signer: boolean;
  writable: boolean;
  source?: string;
}
export interface RpcTransaction {
  slot: number;
  blockTime?: number | null;
  version?: number | "legacy";
  meta: {
    err: unknown | null;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: RpcTokenBalance[] | null;
    postTokenBalances?: RpcTokenBalance[] | null;
    innerInstructions?: { index: number; instructions: RpcInstruction[] }[] | null;
    logMessages?: string[] | null;
  } | null;
  transaction: {
    signatures: string[];
    message: { accountKeys: (RpcAccountKey | string)[]; instructions: RpcInstruction[] };
  };
}
