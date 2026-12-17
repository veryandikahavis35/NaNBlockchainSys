import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PUMP_FUN_PROGRAM, programData, pumpTradeEvents } from "../src/index.ts";

const DISC = createHash("sha256").update("event:TradeEvent").digest().subarray(0, 8);
const LAUNCHLAB = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", ROUTER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/** A real Raydium LaunchLab "TradeEvent" line (mainnet, 18 Dec 2026): same discriminator as Pump.fun's, other layout. */
const LAUNCHLAB_DATA = "Program data: vdt/007mYe7A87Id6ZKT9RS7h6BVi51eAekGYrp24i+EAgUUEQ4SjQB4xftR0QIACnEOPunPAwA6Q7+SeQEAANW0dRBQ5wEAbyBrlHgBAADFb/zr5ecBAOheAHx5AQAAr7CD6gAAAADwuobblQAAANgWlgAAAAAAXltYAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB";
/** A Pump.fun-shaped TradeEvent: discriminator, mint, sol, tokens, isBuy, user (57..89), timestamp, reserves. */
const pumpEvent = (user: Buffer) => { const b = Buffer.alloc(121); DISC.copy(b, 0); b[56] = 1; user.copy(b, 57); return "Program data: " + b.toString("base64"); };

describe("programData", () => {
  it("tags each event with the program on top of the invoke stack", () => {
    const logs = [
      `Program ${ROUTER} invoke [1]`, "Program log: Instruction: Route",
      `Program ${LAUNCHLAB} invoke [2]`, "Program log: Instruction: BuyExactIn",
      `Program ${LAUNCHLAB} invoke [3]`, `Program ${LAUNCHLAB} success`, // its self-call, before the event (as on mainnet)
      LAUNCHLAB_DATA,
      `Program ${TOKEN} invoke [3]`, `Program ${TOKEN} success`,
      `Program ${LAUNCHLAB} success`, `Program ${ROUTER} success`,
    ];
    const d = programData(logs);
    expect(d.map((x) => x.program)).toEqual([LAUNCHLAB]);
    expect(d[0]!.data.subarray(0, 8).equals(DISC)).toBe(true); // the reason for all this: the same discriminator
  });
  it("takes the depth from the invoke line, so a missing success line does not shift it", () => {
    const logs = [`Program ${ROUTER} invoke [1]`, `Program ${TOKEN} invoke [2]`, /* no success line */ `Program ${PUMP_FUN_PROGRAM} invoke [2]`, pumpEvent(Buffer.alloc(32, 7))];
    expect(programData(logs).map((x) => x.program)).toEqual([PUMP_FUN_PROGRAM]);
  });
  it("gives no program to an event outside any invoke", () => {
    expect(programData([pumpEvent(Buffer.alloc(32, 1))])[0]!.program).toBeNull();
  });
});

describe("pumpTradeEvents", () => {
  it("keeps Pump.fun events and leaves out LaunchLab's", () => {
    const user = Buffer.alloc(32, 9);
    const logs = [
      `Program ${ROUTER} invoke [1]`,
      `Program ${LAUNCHLAB} invoke [2]`, LAUNCHLAB_DATA, `Program ${LAUNCHLAB} success`,
      `Program ${PUMP_FUN_PROGRAM} invoke [2]`, "Program log: Instruction: Buy", pumpEvent(user), `Program ${PUMP_FUN_PROGRAM} success`,
      `Program ${ROUTER} success`,
    ];
    const ev = pumpTradeEvents(logs, DISC);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.subarray(57, 89).equals(user)).toBe(true);
  });
  it("finds nothing in a LaunchLab-only trade", () => {
    expect(pumpTradeEvents([`Program ${LAUNCHLAB} invoke [1]`, LAUNCHLAB_DATA, `Program ${LAUNCHLAB} success`], DISC)).toEqual([]);
  });
});
