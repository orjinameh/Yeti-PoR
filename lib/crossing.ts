// The player's side of an airlock: what has to happen, and in which order, when a run reaches tick k * SEG_TICKS.
//
//   1. COMMIT  the segment just played (submit_run). Its inputs are on-chain before the next stretch of the world exists.
//   2. CYCLE   airlock k (open_gate), unless somebody else already has. It needs GATE_MS since airlock k - 1, and its
//              entropy comes from sui::random inside that transaction, so nobody (this player included) can know it earlier.
//   3. READ    the entropy and play on.
//
// If airlock k can be cycled already, 1 and 2 go into ONE transaction (one signature; the Random call is last, as Sui
// requires). If not, the segment is committed at once and the airlock is cycled when its timer runs out.
//
// The one thing that must never happen is committing the same segment twice: the contract would replay those inputs
// against the NEXT segment and the player's own run would stop matching the chain. So the chain's tick is always read
// strictly (a failed read throws, it never guesses 0), and a commit is never resent once it is known to have landed.
//
// This file has no Sui or React in it: the app implements CrossingIO with wallet calls, scripts/crossing-test.ts with a
// fake chain that enforces the contract's rules and misbehaves on purpose.
import { GATE_MS } from "./airlock.ts";
import { SEG_TICKS, splitSegments, type Segment } from "./engine.ts";

export type Gate = { entropy: number; openedMs: number };
/** One transaction: commit a segment, then (optionally) cycle the airlock after it. */
export type Step = { commit?: Segment; open?: boolean };

export interface CrossingIO {
  /** local wall clock, ms */
  now(): number;
  /** the chain's clock, ms. The time lock is checked against it, so it is what counts. May throw: the local clock is used then. */
  chainNow(): Promise<number>;
  /** airlock k of this run's day, or null when it has not been cycled (or cannot be seen yet) */
  readGate(k: number): Promise<Gate | null>;
  /** the tick the on-chain Run has been verified up to. MUST throw when it cannot be read. */
  readTick(): Promise<number>;
  /** Runs ONE transaction and resolves when it is final. Throws when the chain rejects it or the wallet is refused.
   *  Throws an error with `unsure: true` when it was sent but its result could not be read. */
  send(step: Step): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** progress text for the player */
  status(text: string): void;
  /** the player has left this run: stop sending transactions */
  cancelled(): boolean;
}

/** What this client knows about one boundary. Keep the same object across retries of the same airlock. */
export type Crossing = { k: number; committed: boolean; opened: boolean; unsure: boolean };
export const newCrossing = (k: number): Crossing => ({ k, committed: false, opened: false, unsure: false });

/** Extra wait on top of GATE_MS before trying to cycle (local and chain clocks never agree exactly). Grows after each failed attempt. */
export const MARGIN_MS = 1500;
export const MAX_FAILS = 8;
const SIGHT_TIMEOUT_MS = 90_000;
const READ_TRIES = 5;

const REJECTED = /reject|denied|declin|cancel|closed/i;
/** the player refused the signature (or closed the wallet): nothing was sent */
export const isRejection = (e: unknown): boolean => REJECTED.test(String((e as { message?: unknown } | null)?.message ?? e));
/** the transaction may or may not have landed */
export const isUnsure = (e: unknown): boolean => !!(e as { unsure?: unknown } | null)?.unsure;
/** The Move abort code inside a failed-transaction message, or null when the failure is not a Move abort. */
export function abortCode(e: unknown): number | null {
  const m = /MoveAbort\([\s\S]*?\},\s*(\d+)\)/.exec(String((e as { message?: unknown } | null)?.message ?? e));
  return m ? Number(m[1]) : null;
}
/** E_GATE_EARLY (the timer is not up yet) and E_GATE_OPEN (somebody else cycled it first) are races: looking again fixes them. */
const RACE_ABORTS = new Set([11, 12]);

export async function crossAirlock(io: CrossingIO, st: Crossing, jumps: number[], shots: number[]): Promise<Gate> {
  const k = st.k;
  if (!Number.isInteger(k) || k < 1) throw new Error("airlock 0 is cycled by the transaction that starts the run");
  const want = k * SEG_TICKS;
  const seg = splitSegments(jumps, shots, want, false)[k - 1];
  if (!seg) throw new Error(`there is no log for segment ${k - 1}`);

  const read = async <T>(f: () => Promise<T>): Promise<T> => {
    for (let i = 1; ; i++) {
      try { return await f(); } catch (e) {
        if (i >= READ_TRIES) throw e;
        await io.sleep(500 * i);
      }
    }
  };

  let margin = MARGIN_MS;
  let fails = 0;
  let skew: number | null = null;
  let waitingForSight = 0;

  if (st.unsure) {
    io.status("CHECKING YOUR LAST TRANSACTION");
    await io.sleep(5000);
  }

  for (;;) {
    if (io.cancelled()) throw new Error("run abandoned");

    // What does the chain say? The Run is at tick (k-1) * SEG_TICKS before our commit and k * SEG_TICKS after it.
    const tick = await read(() => io.readTick());
    if (tick === want) st.committed = true;
    else if (tick !== want - SEG_TICKS) throw new Error(`the chain has this run at tick ${tick}, expected ${want - SEG_TICKS} or ${want}`);
    st.unsure = false;

    const gate = await read(() => io.readGate(k));
    if (gate && st.committed) return gate;
    if (gate) st.opened = true; // cycled by somebody else (or by us a moment ago): nothing to open

    const step: Step = {};
    if (!st.committed) step.commit = seg;
    if (!st.opened) {
      const prev = await read(async () => {
        const g = await io.readGate(k - 1);
        if (!g) throw new Error(`airlock ${k - 1} could not be read`);
        return g;
      });
      if (skew === null) skew = await io.chainNow().then((c) => c - io.now(), () => 0);
      const wait = prev.openedMs + GATE_MS + margin - (io.now() + skew);
      if (wait <= 0) step.open = true;
      else if (st.committed) {
        // nothing left to commit: count down, and look again soon in case somebody else cycles it first
        io.status(`AIRLOCK ${k} CYCLES IN ${Math.ceil(wait / 1000)} S`);
        await io.sleep(Math.min(1000, Math.max(250, wait)));
        continue;
      }
      // else: commit now and cycle later; a segment is never held back waiting for a timer
    }

    if (!step.commit && !step.open) {
      // cycled, but not visible on the node we read from yet
      io.status(`WAITING FOR AIRLOCK ${k}`);
      await io.sleep(700);
      waitingForSight += 700;
      if (waitingForSight > SIGHT_TIMEOUT_MS) throw new Error(`airlock ${k} was cycled but cannot be read yet`);
      continue;
    }

    io.status(step.commit && step.open ? `COMMITTING SEGMENT ${k - 1} AND CYCLING AIRLOCK ${k}` : step.commit ? `COMMITTING SEGMENT ${k - 1}` : `CYCLING AIRLOCK ${k}`);
    try {
      await io.send(step);
      if (step.commit) st.committed = true;
      if (step.open) st.opened = true;
      fails = 0;
    } catch (e) {
      if (isRejection(e)) throw e;
      if (isUnsure(e)) { st.unsure = true; throw e; }
      const code = abortCode(e);
      if (code !== null && !RACE_ABORTS.has(code)) throw e; // a rule of the contract, not bad luck: trying again cannot help
      if (++fails > MAX_FAILS) throw e;
      margin += MARGIN_MS; // a time-lock abort usually means our reading of the clock was optimistic
      io.status(`RETRYING ${fails} OF ${MAX_FAILS}`);
      await io.sleep(Math.min(8000, 1000 * fails));
    }
  }
}
