import type { SolanaRpcProvider } from "./rpc-provider.ts";
import { PublicKeySchema } from "./types.ts";

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);

export type AddressKind = "wallet" | "new_wallet" | "program" | "token_mint_or_account" | "other_account" | "invalid";

export interface AddressCheck {
  ok: boolean;
  kind: AddressKind;
  message: string;
  lamports?: number;
}

/**
 * Checks that an address looks like a user wallet (system-owned account) and not a token mint,
 * token account or program — a common copy-paste mistake. Read-only (getAccountInfo).
 */
export async function checkWalletAddress(address: string, provider?: Pick<SolanaRpcProvider, "rpc">): Promise<AddressCheck> {
  if (!PublicKeySchema.safeParse(address).success) return { ok: false, kind: "invalid", message: "Not a valid Solana address (base58, 32–44 chars)." };
  if (!provider) return { ok: true, kind: "wallet", message: "Format OK (on-chain check skipped in mock mode)." };
  const r = await provider.rpc<{ value: { owner: string; executable: boolean; lamports: number } | null }>("getAccountInfo", [
    address,
    { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" },
  ]);
  const v = r.value;
  if (!v) return { ok: true, kind: "new_wallet", message: "Account has no balance yet (new or empty wallet). It will be watched." };
  if (v.executable) return { ok: false, kind: "program", message: "This is a program, not a wallet." };
  if (TOKEN_PROGRAMS.has(v.owner)) return { ok: false, kind: "token_mint_or_account", message: "This is a token mint or token account, not a wallet. Paste the owner's wallet address." };
  if (v.owner !== SYSTEM_PROGRAM_ID) return { ok: false, kind: "other_account", message: `Account is owned by program ${v.owner}, not a normal wallet.`, lamports: v.lamports };
  return { ok: true, kind: "wallet", message: "Wallet OK.", lamports: v.lamports };
}
