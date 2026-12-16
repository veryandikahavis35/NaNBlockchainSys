import { buildBuyTx, buildSellTx, buildSolTransferTx, fakeMint, fakeSignature, fakeWallet, type MockSolanaProvider } from "@swi/core";

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

/** Synthetic demo traffic for SOLANA_PROVIDER=mock, including simulated disconnects. */
export function startMockTraffic(p: MockSolanaProvider, wallets: () => string[]): () => void {
  let tick = 0;
  let slot = Math.floor(Date.now() / 400);
  const t = setInterval(() => {
    const ws = wallets();
    if (!ws.length) return;
    tick++;
    slot += 1 + (tick % 3);
    const wallet = ws[tick % ws.length]!;
    const signature = fakeSignature(Date.now() * 10 + tick);
    const mint = fakeMint(tick % 4);
    const kind = tick % 5;
    if (kind === 0) p.addTransaction(buildSolTransferTx({ signature, slot, wallet, to: fakeWallet(99), lamports: 250_000_000 }));
    else if (kind % 2) p.addTransaction(buildBuyTx({ signature, slot, wallet, mint, program: kind === 1 ? PUMP : JUP, lamports: 500_000_000, tokenRaw: 1_234_567_890n }));
    else p.addTransaction(buildSellTx({ signature, slot, wallet, mint, program: JUP, lamports: 610_000_000, tokenRaw: 1_234_567_890n }));
    if (tick % 30 === 10) p.disconnect();
    if (tick % 30 === 15) p.reconnect();
  }, 2000);
  return () => clearInterval(t);
}
