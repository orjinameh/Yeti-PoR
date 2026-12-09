// Airlock constants shared by the app, the scripts and the tests. MUST match move/sources/proof_of_run.move.
//
// A daily world is not written in advance: airlock 0 (the day's opening entropy) re-keys the public daily seed, and
// airlock k re-keys segment k. An airlock holds entropy from sui::random, so it does not exist until someone cycles
// it, and airlock k cannot cycle before airlock k-1 has been open for GATE_MS.
import { SEGS } from "./engine.ts";

/** An airlock needs this long to cycle: SEG_TICKS at the game's top speed (18 ticks/s) = 100 s. Nothing can be committed faster than it can be played. */
export const GATE_MS = 100_000;
/** Airlock SEGS is the exit seal: never needed to play, it only lets a run that reached the 3-hour cap be tested for liveness. */
export const SEAL = SEGS;
/** Entropy is 31 bits, like the item generator's state. */
export const ENTROPY_MOD = 2_147_483_648;

/** What the chain stores for one airlock (Gate in the Move module). */
export type Gate = { entropy: number; openedMs: number };

/** Minimum wall-clock a run to the 3-hour cap can take, however fast the script that plays it. It plays segments 0..SEGS-1 and
 *  segment k >= 1 cannot be committed before airlock k exists, each GATE_MS after the one before: SEGS-1 intervals. */
export const MIN_FULL_RUN_MS = (SEGS - 1) * GATE_MS;

/** Milliseconds until airlock k can be cycled, given when airlock k-1 opened (0 = it can be cycled now). */
export function msUntilCycle(prevOpenedMs: number, now: number = Date.now()): number {
  return Math.max(0, prevOpenedMs + GATE_MS - now);
}

/** Practice worlds (racing a recorded ghost) have no chain to cycle airlocks. Past the ones the ghost recorded they use
 *  fixed entropy derived from the seed. It only ever applies to runs that cannot be submitted. */
export function practiceGate(seed: bigint, k: number): number {
  let r = (seed + BigInt(k) * 7919n) % BigInt(ENTROPY_MOD);
  for (let i = 0; i < 3; i++) r = (r * 1103515245n + 12345n) % BigInt(ENTROPY_MOD);
  return Number(r);
}

/** A run is LIVE when the airlock after its last segment had not been cycled when it was committed (see submit_inner). */
export const LIVE_TEXT = "LIVE: committed before the next airlock existed";
export const HINDSIGHT_TEXT = "HINDSIGHT: the next airlock was already open";
