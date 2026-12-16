import { WSOL_MINT } from "./dex-programs.ts";
import type { RpcTransaction } from "./types.ts";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Deterministic fake base58 string of length n. Not a real key/signature. */
export function fakeBase58(seed: number, n: number): string {
  let x = (seed * 2654435761) >>> 0 || 1;
  let s = "";
  for (let i = 0; i < n; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    s += B58[x % 58];
  }
  return "M" + s.slice(1);
}
export const fakeWallet = (i: number) => fakeBase58(1000 + i, 44);
export const fakeMint = (i: number) => fakeBase58(9000 + i, 44);
export const fakeSignature = (i: number) => fakeBase58(500_000 + i, 88);

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const POOL = fakeBase58(77, 44);
const OTHER = fakeBase58(78, 44);

interface Base { signature: string; slot: number; wallet: string; blockTime?: number; fee?: number }

function tx(b: Base, p: {
  keys?: string[];
  pre: number[]; post: number[];
  preTok?: RpcTransaction["meta"] extends infer M ? M extends { preTokenBalances?: infer T } ? T : never : never;
  postTok?: RpcTransaction["meta"] extends infer M ? M extends { postTokenBalances?: infer T } ? T : never : never;
  programs?: string[];
  parsedIx?: RpcTransaction["transaction"]["message"]["instructions"];
  err?: unknown;
}): RpcTransaction {
  const keys = p.keys ?? [b.wallet, POOL, OTHER];
  return {
    slot: b.slot,
    blockTime: b.blockTime ?? Math.floor(Date.now() / 1000),
    version: 0,
    meta: {
      err: p.err ?? null,
      fee: b.fee ?? 5000,
      preBalances: p.pre,
      postBalances: p.post,
      preTokenBalances: p.preTok ?? [],
      postTokenBalances: p.postTok ?? [],
      innerInstructions: [],
      logMessages: (p.programs ?? []).map((id) => `Program ${id} invoke [1]`),
    },
    transaction: {
      signatures: [b.signature],
      message: {
        accountKeys: keys.map((k, i) => ({ pubkey: k, signer: i === 0, writable: true, source: "transaction" })),
        instructions: [...(p.programs ?? []).map((programId) => ({ programId, data: "x", accounts: [] })), ...(p.parsedIx ?? [])],
      },
    },
  };
}

const tb = (accountIndex: number, mint: string, owner: string, amount: bigint | number, decimals: number) => ({
  accountIndex, mint, owner, programId: TOKEN_PROGRAM, uiTokenAmount: { amount: String(amount), decimals },
});

/** Wallet pays SOL, receives token via `program`. */
export function buildBuyTx(b: Base & { mint: string; program: string; lamports: number; tokenRaw: bigint; decimals?: number }): RpcTransaction {
  const fee = b.fee ?? 5000;
  return tx(b, {
    pre: [10_000_000_000, 0, 0], post: [10_000_000_000 - b.lamports - fee, 0, 0],
    preTok: [], postTok: [tb(3, b.mint, b.wallet, b.tokenRaw, b.decimals ?? 6)],
    programs: [b.program],
  });
}

/** Wallet sells token for SOL via `program`; optionally via wSOL account. */
export function buildSellTx(b: Base & { mint: string; program: string; lamports: number; tokenRaw: bigint; remaining?: bigint; viaWsol?: boolean; decimals?: number }): RpcTransaction {
  const fee = b.fee ?? 5000;
  const d = b.decimals ?? 6;
  const pre = 1_000_000_000;
  if (b.viaWsol) {
    return tx(b, {
      pre: [pre, 0, 0], post: [pre - fee, 0, 0],
      preTok: [tb(3, b.mint, b.wallet, b.tokenRaw + (b.remaining ?? 0n), d), tb(4, WSOL_MINT, b.wallet, 0, 9)],
      postTok: [tb(3, b.mint, b.wallet, b.remaining ?? 0n, d), tb(4, WSOL_MINT, b.wallet, b.lamports, 9)],
      programs: [b.program],
    });
  }
  return tx(b, {
    pre: [pre, 0, 0], post: [pre + b.lamports - fee, 0, 0],
    preTok: [tb(3, b.mint, b.wallet, b.tokenRaw + (b.remaining ?? 0n), d)],
    postTok: [tb(3, b.mint, b.wallet, b.remaining ?? 0n, d)],
    programs: [b.program],
  });
}

export function buildSolTransferTx(b: Base & { to: string; lamports: number }): RpcTransaction {
  const fee = b.fee ?? 5000;
  return tx(b, {
    keys: [b.wallet, b.to, SYSTEM_PROGRAM],
    pre: [5_000_000_000, 0, 1], post: [5_000_000_000 - b.lamports - fee, b.lamports, 1],
    parsedIx: [{ programId: SYSTEM_PROGRAM, program: "system", parsed: { type: "transfer", info: { source: b.wallet, destination: b.to, lamports: b.lamports } } }],
  });
}

/** Incoming SPL transfer to the tracked wallet (wallet is not the signer). */
export function buildTokenReceiveTx(b: Base & { from: string; mint: string; tokenRaw: bigint }): RpcTransaction {
  const fromAta = fakeBase58(b.slot * 7 + 1, 44);
  const walletAta = fakeBase58(b.slot * 7 + 2, 44);
  return tx(b, {
    keys: [b.from, b.wallet, TOKEN_PROGRAM, fromAta, walletAta],
    pre: [1_000_000_000, 5_000_000, 1, 2_039_280, 2_039_280], post: [1_000_000_000 - 5000, 5_000_000, 1, 2_039_280, 2_039_280],
    preTok: [tb(3, b.mint, b.from, b.tokenRaw, 6), tb(4, b.mint, b.wallet, 0, 6)],
    postTok: [tb(3, b.mint, b.from, 0, 6), tb(4, b.mint, b.wallet, b.tokenRaw, 6)],
    parsedIx: [{ programId: TOKEN_PROGRAM, program: "spl-token", parsed: { type: "transferChecked", info: { authority: b.from, source: fromAta, destination: walletAta, mint: b.mint } } }],
  });
}

export function buildFailedTx(b: Base & { program: string }): RpcTransaction {
  const fee = b.fee ?? 5000;
  return tx(b, { pre: [1_000_000_000, 0, 0], post: [1_000_000_000 - fee, 0, 0], programs: [b.program], err: { InstructionError: [0, { Custom: 6001 }] } });
}
