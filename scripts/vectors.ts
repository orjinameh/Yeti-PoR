import { botLog, run, splitSegments, Sim } from "../lib/engine.ts";

// Prints JSON test vectors for the Move tests. Re-run and paste into move/tests if you change the physics.
// "segs" are the segment-relative logs exactly as they go on-chain (one submit_run call per segment).
// The airlock (daily world) vectors are generated straight into a Move module instead: npm run vectors:airlock.
function emit(name: string, seed: bigint, jumps: number[], shots: number[]) {
  const s = run(seed, jumps, shots);
  console.log(JSON.stringify({ name, seed: seed.toString(), score: s.score, finalTick: s.tick, segs: splitSegments(jumps, shots, s.tick, s.dead) }));
}
for (const seed of [123456789n, 42n]) {
  const { jumps, shots } = botLog(seed, 3600); // plays well for 2 segments, then goes idle and is recaptured
  emit("bot", seed, jumps, shots);
}
{
  const seed = 42n; // jump-only bot: jumps at every item but gets hit by sentries/drones
  const s = new Sim(seed);
  const jumps: number[] = [];
  while (!s.over) {
    const j = s.tick === s.start - 1;
    if (j) jumps.push(s.tick);
    s.step(j, false);
  }
  emit("jump-only", seed, jumps, []);
}
emit("idle", 42n, [], []);
{
  const seed = BigInt((20000 * 2654435761 + 40503) % 2147483648); // daily challenge, day 20000 (multi-segment Move test)
  const { jumps, shots } = botLog(seed, 3600);
  emit("daily20000", seed, jumps, shots);
}
