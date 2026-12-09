// The sniper: what the old rules let a script do to tomorrow's daily challenge, and what airlocks do to the same script.
//   npm run sniper
// Offline and deterministic: it uses the same engine the contract is tested against (lib/engine.ts), and the Move
// tests prove the on-chain half of every claim made here (move/tests/airlock_tests.move).
import { botLog, run, MAX_TICKS, SEG_TICKS, SEGS } from "../lib/engine.ts";
import { dailySeed, utcDay } from "../lib/daily.ts";
import { ENTROPY_MOD, GATE_MS, MIN_FULL_RUN_MS } from "../lib/airlock.ts";

const OLD_GHOST_CAP = 8000; // inputs, before the cap fix
const TRIALS = 12;
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const mins = (ms: number) => `${Math.round(ms / 60000)} min`;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const today = utcDay();
console.log(`Today is UTC day ${today}. The daily seed is a public formula, so every future day is already known:\n`);

for (const day of [today + 1, today + 2, today + 3]) {
  const base = dailySeed(day);
  console.log(`day ${day}  seed ${base}`);

  // BEFORE: pre-solve the whole day days ahead, then submit it at 00:00:01.
  const plan = botLog(base, MAX_TICKS);
  const old = run(base, plan.jumps, plan.shots);
  const inputs = plan.jumps.length + plan.shots.length;
  console.log(`  old rules   pre-solved flawless run: score ${fmt(old.score)}, ${old.escaped ? "escapes at the 3-hour cap" : "recaptured"}, ${fmt(inputs)} inputs${inputs >= OLD_GHOST_CAP ? ` (the old ghost cap of ${fmt(OLD_GHOST_CAP)} would silently drop it)` : ""}`);
  console.log(`              nothing in the old contract can tell it from a human: before_airlocks_a_presolved_log_takes_the_day replays a pre-solved log on-chain and it takes the board and the Trophy`);

  // AFTER: the same script against random airlock entropy, which does not exist until someone cycles the airlock.
  let blindTick = 0, blindKept = 0, seenTick = 0, seenKept = 0;
  for (let t = 0; t < TRIALS; t++) {
    const r = mulberry32(day * 1009 + t);
    const e = () => Math.floor(r() * ENTROPY_MOD);
    const e0 = e();
    const gates = Array.from({ length: SEGS }, e);
    const world = base ^ BigInt(e0);

    // sniper 1 only knows the public formula: its plan is for the wrong world from tick 0
    const blind = run(world, plan.jumps, plan.shots, gates);
    blindTick += blind.tick;
    blindKept += blind.score / old.score;

    // sniper 2 has even cycled airlock 0, so it knows the world seed: it plans against the world it can see
    const seen = botLog(world, MAX_TICKS);
    const planned = run(world, seen.jumps, seen.shots);
    const real = run(world, seen.jumps, seen.shots, gates);
    seenTick += real.tick;
    seenKept += real.score / planned.score;
  }
  const seg = (ticks: number) => (ticks / TRIALS / SEG_TICKS).toFixed(1);
  console.log(`  airlocks    sniper that knows the public seed:  recaptured at segment ${seg(blindTick)} on average, keeps ${Math.round((blindKept / TRIALS) * 100)}% of its planned score`);
  console.log(`              sniper that cycled airlock 0 first:  recaptured at segment ${seg(seenTick)} on average, keeps ${Math.round((seenKept / TRIALS) * 100)}% of its planned score`);
  console.log(`              claiming the planned score aborts E_SCORE_MISMATCH (after_airlocks_a_presolved_log_cannot_claim_its_plan)\n`);
}

console.log("What airlocks do not stop:");
console.log(`  A bot that waits for each airlock, then solves that segment in milliseconds, still plays a flawless run, and its receipt says LIVE.`);
console.log(`  It cannot be faster than the clock, though: a segment cannot be committed before its own airlock exists, and each airlock needs ${GATE_MS / 1000} s`);
console.log(`  after the one before. A run to the cap plays segments 0-${SEGS - 1}, so ${SEGS - 1} airlocks x ${GATE_MS / 1000} s = at least ${mins(MIN_FULL_RUN_MS)}, however fast the script.`);
console.log(`  Airlocks make a pre-solved plan worthless. They do not prove a human was playing.`);
console.log(`  A log copied from the same day's world still replays there: it scores the same and, because ties keep submission order, ranks below the original.`);
