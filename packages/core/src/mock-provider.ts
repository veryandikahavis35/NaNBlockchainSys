import type { GetSignaturesOptions, ProviderStatus, SolanaProvider } from "./provider.ts";
import type { RpcTransaction, SignatureInfo, SignatureNotification } from "./types.ts";

const keyOf = (k: { pubkey: string } | string) => (typeof k === "string" ? k : k.pubkey);

/**
 * In-memory chain for tests and offline development.
 * - `addTransaction` records a tx for every account it mentions and pushes live notifications
 *   for watched wallets while connected.
 * - `disconnect()` simulates a dropped stream: txs still land on "chain" but are not delivered.
 * - `redeliver()` simulates a provider re-sending a notification.
 * - `failNextGetTransaction(n)` / `hideTransaction(sig)` simulate RPC errors and not-yet-available txs.
 */
export class MockSolanaProvider implements SolanaProvider {
  readonly name = "mock";
  private readonly txs = new Map<string, RpcTransaction>();
  private readonly byWallet = new Map<string, SignatureInfo[]>(); // ascending
  private readonly hidden = new Set<string>();
  private wallets = new Set<string>();
  private onSig: ((n: SignatureNotification) => void) | null = null;
  private onStatus: ((s: ProviderStatus) => void) | undefined;
  private st: ProviderStatus = "disconnected";
  private failures = 0;
  readonly calls = { getSignatures: 0, getTransaction: 0 };

  status(): ProviderStatus {
    return this.st;
  }

  async start(wallets: string[], onSignature: (n: SignatureNotification) => void, onStatus?: (s: ProviderStatus) => void) {
    this.wallets = new Set(wallets);
    this.onSig = onSignature;
    this.onStatus = onStatus;
    this.setStatus("connected");
  }

  async setWallets(wallets: string[]) {
    this.wallets = new Set(wallets);
  }

  async stop() {
    this.onSig = null;
    this.setStatus("disconnected");
  }

  disconnect() {
    this.setStatus("disconnected");
  }

  reconnect() {
    this.setStatus("connected");
  }

  failNextGetTransaction(n = 1) {
    this.failures = n;
  }

  hideTransaction(sig: string, hidden = true) {
    if (hidden) this.hidden.add(sig);
    else this.hidden.delete(sig);
  }

  addTransaction(tx: RpcTransaction): string {
    const sig = tx.transaction.signatures[0]!;
    this.txs.set(sig, tx);
    const info: SignatureInfo = { signature: sig, slot: tx.slot, err: tx.meta?.err ?? null, blockTime: tx.blockTime ?? null };
    const mentioned = new Set(tx.transaction.message.accountKeys.map(keyOf));
    for (const b of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) if (b.owner) mentioned.add(b.owner);
    for (const w of mentioned) {
      const list = this.byWallet.get(w) ?? [];
      list.push(info);
      list.sort((a, b) => a.slot - b.slot);
      this.byWallet.set(w, list);
      this.deliver(w, info);
    }
    return sig;
  }

  redeliver(wallet: string, sig: string) {
    const info = this.byWallet.get(wallet)?.find((s) => s.signature === sig);
    if (info) this.deliver(wallet, info);
  }

  async getSignatures(wallet: string, o: GetSignaturesOptions = {}): Promise<SignatureInfo[]> {
    this.calls.getSignatures++;
    const desc = [...(this.byWallet.get(wallet) ?? [])].reverse();
    let start = 0;
    if (o.before) {
      const i = desc.findIndex((s) => s.signature === o.before);
      start = i >= 0 ? i + 1 : desc.length;
    }
    const out: SignatureInfo[] = [];
    for (let i = start; i < desc.length && out.length < (o.limit ?? 1000); i++) {
      if (o.until && desc[i]!.signature === o.until) break;
      out.push({ ...desc[i]! });
    }
    return out;
  }

  async getTransaction(signature: string): Promise<RpcTransaction | null> {
    this.calls.getTransaction++;
    if (this.failures > 0) {
      this.failures--;
      throw new Error("mock rpc failure");
    }
    if (this.hidden.has(signature)) return null;
    const t = this.txs.get(signature);
    return t ? structuredClone(t) : null;
  }

  private deliver(wallet: string, info: SignatureInfo) {
    if (this.st === "connected" && this.onSig && this.wallets.has(wallet)) {
      this.onSig({ wallet, signature: info.signature, slot: info.slot, err: info.err, receivedTs: Date.now() });
    }
  }

  private setStatus(s: ProviderStatus) {
    this.st = s;
    this.onStatus?.(s);
  }
}
