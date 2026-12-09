// Tests the player's side of an airlock (lib/crossing.ts) against a fake chain that enforces the contract's rules and
// misbehaves on purpose: rivals, lagging reads, bad clocks, ambiguous results, refused signatures.
//   npm run test:crossing
// What it guards: a segment is committed exactly once, however the network behaves, and the player never has to wait
// for an airlock timer before their segment is on-chain.
import assert from "node:assert/strict";
import { GATE_MS } from "../lib/airlock.ts";
import { SEG_TICKS } from "../lib/engine.ts";
import { crossAirlock, newCrossing, type CrossingIO, type Gate, type Step } from "../lib/crossing.ts";

const E_GATE_EARLY = 11, E_GATE_OPEN = 12, E_GATE_ORDER = 14, E_GATE_CLOSED = 10;
// the shape of a real failed-transaction message
const abort = (code: number) => new Error(`Transaction failed on-chain: MoveAbort(MoveLocation { module: ModuleId { address: 0x1, name: Identifier("proof_of_run") }, function: 9, instruction: 17, function_name: Some("open_gate") }, ${code}) in command 1`);

class FakeChain {
  t = 0; // chain time, ms (virtual: only sleep() and signing move it)
  skew = 0; // local clock = chain clock + skew
  tick = 0; // the Run's verified tick
  gates = new Map<number, Gate>();
  sends: { step: Step; at: number; landed: boolean }[] = [];
  commits: number[] = []; // segment index of every commit that landed
  corrupted = false;
  // faults
  lag = 0; // the next N reads return what the chain looked like before the last transaction
  stale: { tick: number; gates: Map<number, Gate> } | null = null;
  rivalBeforeNextSend = false;
  unsureNext = false;
  rejectNext = false;
  abortNext: number | null = null; // the next transaction aborts with this code (a contract rule, e.g. E_BAD_LOG = 1)
  lagAfterSend = 0; // after the next transaction lands, the next N reads still show the chain as it was before it
  chainClockBroken = false;
  tickUnreadable = false;
  entropy = 0;
  signMs = 3000;

  constructor() { this.gates.set(0, { entropy: 111, openedMs: 0 }); }

  private view() { return this.lag > 0 && this.stale ? this.stale : { tick: this.tick, gates: this.gates }; }

  /** the contract, for one transaction: aborts revert everything */
  private exec(k: number, step: Step) {
    const tick0 = this.tick;
    const gates0 = new Map(this.gates);
    const commits0 = this.commits.slice();
    try {
      if (step.commit) {
        const seg = this.tick / SEG_TICKS;
        if (seg >= 1 && !this.gates.has(seg)) throw abort(E_GATE_CLOSED);
        if (seg !== k - 1) this.corrupted = true; // a commit of anything but the segment just played would wreck the run
        this.tick += SEG_TICKS;
        this.commits.push(seg);
      }
      if (step.open) {
        if (this.gates.has(k)) throw abort(E_GATE_OPEN);
        const prev = this.gates.get(k - 1);
        if (!prev) throw abort(E_GATE_ORDER);
        if (this.t < prev.openedMs + GATE_MS) throw abort(E_GATE_EARLY);
        this.gates.set(k, { entropy: ++this.entropy * 7919 % 2147483648, openedMs: this.t });
      }
    } catch (e) {
      this.tick = tick0;
      this.gates = gates0;
      this.commits = commits0;
      throw e;
    }
  }

  io(k: number, opts: { cancelled?: () => boolean } = {}): CrossingIO {
    return {
      now: () => this.t + this.skew,
      chainNow: async () => { if (this.chainClockBroken) throw new Error("clock unreadable"); return this.t; },
      readGate: async (j) => { const v = this.view(); if (this.lag > 0) this.lag--; return v.gates.get(j) ?? null; },
      readTick: async () => { if (this.tickUnreadable) throw new Error("fullnode unavailable"); const v = this.view(); if (this.lag > 0) this.lag--; return v.tick; },
      sleep: async (ms) => { this.t += ms; },
      status: () => {},
      cancelled: opts.cancelled ?? (() => false),
      send: async (step) => {
        const rec = { step, at: this.t, landed: false };
        this.sends.push(rec);
        if (this.rejectNext) { this.rejectNext = false; throw new Error("User rejected the request"); }
        if (this.abortNext !== null) { const code = this.abortNext; this.abortNext = null; this.t += this.signMs; throw abort(code); }
        this.t += this.signMs; // the wallet takes a few seconds
        if (this.rivalBeforeNextSend) { this.rivalBeforeNextSend = false; this.gates.set(k, { entropy: 999, openedMs: this.t - 500 }); }
        const stale = { tick: this.tick, gates: new Map(this.gates) };
        this.exec(k, step); // throws on abort
        rec.landed = true;
        if (this.lagAfterSend > 0) { this.stale = stale; this.lag = this.lagAfterSend; this.lagAfterSend = 0; }
        if (this.unsureNext) { this.unsureNext = false; throw Object.assign(new Error("could not read the result"), { unsure: true }); }
      },
    };
  }
}

// the segment just played: inputs at fixed ticks, segment-relative on-chain
const log = (k: number) => ({ jumps: [(k - 1) * SEG_TICKS + 5, (k - 1) * SEG_TICKS + 40], shots: [(k - 1) * SEG_TICKS + 12] });
const playedTo = (c: FakeChain, k: number) => { c.tick = (k - 1) * SEG_TICKS; };

let passed = 0;
async function test(name: string, f: () => Promise<void>) {
  try { await f(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.error(`FAIL ${name}\n${(e as Error).stack}`); process.exitCode = 1; }
}

await test("a player who gets there after the timer commits and cycles in ONE transaction", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 154_000;
  const { jumps, shots } = log(1);
  const g = await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.length, 1);
  assert.equal(c.sends[0].step.commit !== undefined && c.sends[0].step.open === true, true);
  assert.equal(g.entropy, c.gates.get(1)!.entropy);
  assert.equal(c.tick, SEG_TICKS);
  assert.deepEqual(c.sends[0].step.commit, { jumps: [5, 40], shots: [12] });
  assert.equal(c.corrupted, false);
});

await test("an airlock somebody else cycled needs only the commit", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 140_000;
  c.gates.set(1, { entropy: 424242, openedMs: 101_000 });
  const { jumps, shots } = log(1);
  const g = await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.length, 1);
  assert.equal(c.sends[0].step.open, undefined);
  assert.equal(g.entropy, 424242);
});

await test("the segment is committed at once even when the timer has not run out; the airlock follows", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 60_000; // faster than any human could be
  const { jumps, shots } = log(1);
  const g = await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.length, 2);
  assert.equal(c.sends[0].step.commit !== undefined, true);
  assert.equal(c.sends[0].step.open, undefined);
  assert.equal(c.sends[0].at, 60_000, "commit must not wait for the timer");
  assert.equal(c.sends[1].step.commit, undefined);
  assert.equal(c.sends[1].step.open, true);
  assert.equal(c.sends[1].at >= GATE_MS + 1500, true, "the airlock must not be tried before its timer");
  assert.deepEqual(c.commits, [0]);
  assert.equal(g.entropy, c.gates.get(1)!.entropy);
});

await test("a rival cycles the airlock between our read and our send: nothing is lost, the commit lands once", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000; c.rivalBeforeNextSend = true;
  const { jumps, shots } = log(1);
  const g = await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.length, 2);
  assert.equal(c.sends[0].landed, false, "the combined transaction aborts as a whole");
  assert.equal(c.sends[1].landed, true);
  assert.equal(c.sends[1].step.open, undefined);
  assert.deepEqual(c.commits, [0]);
  assert.equal(g.entropy, 999);
  assert.equal(c.corrupted, false);
});

await test("a transaction whose result is unknown is never resent", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000; c.unsureNext = true;
  const st = newCrossing(1);
  const { jumps, shots } = log(1);
  await assert.rejects(crossAirlock(c.io(1), st, jumps, shots), /could not read the result/);
  assert.equal(st.unsure, true);
  const g = await crossAirlock(c.io(1), st, jumps, shots); // the player presses RETRY
  assert.equal(c.sends.length, 1, "the retry only reads");
  assert.deepEqual(c.commits, [0]);
  assert.equal(g.entropy, c.gates.get(1)!.entropy);
});

await test("lagging reads right after our own transaction do not cause a second commit", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000; c.lagAfterSend = 4;
  const { jumps, shots } = log(1);
  const g = await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.length, 1);
  assert.deepEqual(c.commits, [0]);
  assert.equal(g.entropy, c.gates.get(1)!.entropy);
  assert.equal(c.corrupted, false);
});

await test("a local clock that runs ahead is corrected by the chain's clock: no failed attempts", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 100_500; c.skew = 6_000;
  const { jumps, shots } = log(1);
  await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.every((s) => s.landed), true);
  assert.deepEqual(c.commits, [0]);
});

await test("a clock that cannot be corrected fails at the time lock, backs off, and still commits once", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 92_000; c.skew = 12_000; c.chainClockBroken = true;
  const { jumps, shots } = log(1);
  const g = await crossAirlock(c.io(1), newCrossing(1), jumps, shots);
  assert.equal(c.sends.some((s) => !s.landed), true, "this scenario is supposed to hit the time lock at least once");
  assert.deepEqual(c.commits, [0]);
  assert.equal(c.corrupted, false);
  assert.equal(g.entropy, c.gates.get(1)!.entropy);
});

await test("a refused signature leaves everything as it was; trying again works", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000; c.rejectNext = true;
  const st = newCrossing(1);
  const { jumps, shots } = log(1);
  await assert.rejects(crossAirlock(c.io(1), st, jumps, shots), /rejected/i);
  assert.equal(c.tick, 0);
  assert.equal(st.committed, false);
  await crossAirlock(c.io(1), st, jumps, shots);
  assert.deepEqual(c.commits, [0]);
});

await test("a rule of the contract (bad log) is reported at once, not retried", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000; c.abortNext = 1;
  const { jumps, shots } = log(1);
  await assert.rejects(crossAirlock(c.io(1), newCrossing(1), jumps, shots), /MoveAbort/);
  assert.equal(c.sends.length, 1);
  assert.equal(c.tick, 0);
});

await test("a run the player has left sends nothing", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000;
  const { jumps, shots } = log(1);
  await assert.rejects(crossAirlock(c.io(1, { cancelled: () => true }), newCrossing(1), jumps, shots), /abandoned/);
  assert.equal(c.sends.length, 0);
});

await test("an unreadable chain is never guessed at: nothing is sent", async () => {
  const c = new FakeChain(); playedTo(c, 1); c.t = 150_000; c.tickUnreadable = true;
  const { jumps, shots } = log(1);
  await assert.rejects(crossAirlock(c.io(1), newCrossing(1), jumps, shots), /fullnode unavailable/);
  assert.equal(c.sends.length, 0);
});

await test("a chain that disagrees about where the run is stops the crossing", async () => {
  const c = new FakeChain(); c.tick = 3 * SEG_TICKS; c.t = 150_000; // the app thinks it is at boundary 1
  const { jumps, shots } = log(1);
  await assert.rejects(crossAirlock(c.io(1), newCrossing(1), jumps, shots), /expected 0 or 1800/);
  assert.equal(c.sends.length, 0);
});

await test("five airlocks in a row: one commit each, in order, one transaction each", async () => {
  const c = new FakeChain();
  c.t = 0;
  for (let k = 1; k <= 5; k++) {
    c.t += 120_000; // a segment takes at least GATE_MS to play
    const { jumps, shots } = log(k);
    await crossAirlock(c.io(k), newCrossing(k), jumps, shots);
  }
  assert.deepEqual(c.commits, [0, 1, 2, 3, 4]);
  assert.equal(c.sends.length, 5);
  assert.equal(c.tick, 5 * SEG_TICKS);
  for (let k = 0; k <= 5; k++) assert.equal(c.gates.has(k), true);
  assert.equal(c.corrupted, false);
});

console.log(`\n${passed} crossing tests passed`);
