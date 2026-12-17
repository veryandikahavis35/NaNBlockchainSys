/**
 * "Program data:" lines (Anchor events) tagged with the program that wrote them. Different programs can use the same event
 * name and so the same 8-byte discriminator: Raydium LaunchLab and Pump.fun both log "event:TradeEvent", with different
 * layouts. The writer is the program on top of the invoke stack built from "Program X invoke [n]" / "Program X success|failed".
 */
export interface ProgramData { program: string | null; data: Buffer }

const INVOKE = /^Program (\w+) invoke \[(\d+)\]$/;
const DONE = /^Program (\w+) (?:success|failed)/;

export function programData(logs: readonly string[]): ProgramData[] {
  const stack: string[] = [], out: ProgramData[] = [];
  for (const line of logs) {
    const inv = INVOKE.exec(line);
    if (inv) { stack.length = Math.max(0, Number(inv[2]) - 1); stack.push(inv[1]!); continue; } // depth from the log, so a missed line cannot shift it
    const done = DONE.exec(line);
    if (done) { if (stack[stack.length - 1] === done[1]) stack.pop(); continue; }
    if (line.startsWith("Program data: ")) out.push({ program: stack[stack.length - 1] ?? null, data: Buffer.from(line.slice(14), "base64") });
  }
  return out;
}

export const PUMP_FUN_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
/** Raw Pump.fun TradeEvent payloads in a tx's logs (8-byte discriminator included); events of other programs are left out. */
export function pumpTradeEvents(logs: readonly string[], disc: Buffer): Buffer[] {
  return programData(logs).filter((d) => d.program === PUMP_FUN_PROGRAM && d.data.length >= 113 && d.data.subarray(0, 8).equals(disc)).map((d) => d.data);
}
