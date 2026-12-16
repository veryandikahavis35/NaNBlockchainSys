import type { RpcTransaction, SignatureInfo, SignatureNotification } from "./types.ts";

export type ProviderStatus = "disconnected" | "connecting" | "connected";

export interface GetSignaturesOptions {
  /** Return only signatures newer than this one (exclusive). */
  until?: string;
  /** Return only signatures older than this one (exclusive). For paging. */
  before?: string;
  limit?: number;
}

/**
 * Vendor-neutral, read-only provider adapter. There is deliberately no sign/send method.
 */
export interface SolanaProvider {
  readonly name: string;
  status(): ProviderStatus;
  /** Start live notifications for these wallets. Resolves once started (not necessarily connected). */
  start(
    wallets: string[],
    onSignature: (n: SignatureNotification) => void,
    onStatus?: (s: ProviderStatus) => void,
  ): Promise<void>;
  /** Replace the set of watched wallets (subscribes/unsubscribes the diff). */
  setWallets(wallets: string[]): Promise<void>;
  stop(): Promise<void>;
  /** Newest first, like getSignaturesForAddress. */
  getSignatures(wallet: string, opts?: GetSignaturesOptions): Promise<SignatureInfo[]>;
  /** null when not (yet) available at the requested commitment. */
  getTransaction(signature: string): Promise<RpcTransaction | null>;
}
