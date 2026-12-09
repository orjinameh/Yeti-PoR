import { replay, MAX_TICKS, SEGS } from "./engine.ts";
import { ENTROPY_MOD } from "./airlock.ts";

/** `gates` is the entropy of every airlock the run crossed (airlock 1 first). Only runs from a day world have it. */
export type Ghost = { seed: string; score: number; jumps: number[]; shots: number[]; gates?: number[] };

const key = (seed: bigint | string) => `yeti:best3:${seed.toString()}`;

/** Shareable text code: YG2:<seed>:<jump ticks>:<shot ticks> (comma separated).
 *  A run that crossed airlocks needs their entropy to replay, so it is YG3:<seed>:<jumps>:<shots>:<airlock entropy>. */
export function encodeGhost(seed: bigint, jumps: number[], shots: number[], gates?: number[]): string {
  const g = gates && gates.length > 0 ? `:${gates.join(",")}` : "";
  return `${g ? "YG3" : "YG2"}:${seed.toString()}:${jumps.join(",")}:${shots.join(",")}${g}`;
}

const nums = (s: string): number[] | null => {
  if (s === "") return [];
  const a = s.split(",").map(Number);
  return a.length <= MAX_TICKS && a.every((n) => Number.isInteger(n)) ? a : null;
};

const entropies = (s: string): number[] | null => {
  const a = s.split(",").map(Number);
  return a.length >= 1 && a.length <= SEGS && a.every((n) => Number.isInteger(n) && n >= 0 && n < ENTROPY_MOD) ? a : null;
};

/** Parses and RE-COMPUTES the score by replaying the engine, so a code can't lie about its score. */
export function parseGhost(code: string): Ghost | null {
  const m = /^(YG2|YG3):(\d{1,10}):([\d,]*):([\d,]*)(?::([\d,]*))?$/.exec(code.trim());
  if (!m) return null;
  const seed = BigInt(m[2]);
  const jumps = nums(m[3]);
  const shots = nums(m[4]);
  if (!jumps || !shots) return null;
  let gates: number[] | undefined;
  if (m[1] === "YG3") {
    const g = m[5] === undefined ? null : entropies(m[5]);
    if (!g) return null;
    gates = g;
  } else if (m[5] !== undefined) return null;
  try {
    return { seed: seed.toString(), score: replay(seed, jumps, shots, gates), jumps, shots, ...(gates ? { gates } : {}) };
  } catch {
    return null;
  }
}

export function loadBest(seed: bigint | string): Ghost | null {
  try {
    const raw = localStorage.getItem(key(seed));
    if (!raw) return null;
    const g = JSON.parse(raw) as Ghost;
    return Array.isArray(g.jumps) && Array.isArray(g.shots) && typeof g.score === "number" && (g.gates === undefined || Array.isArray(g.gates)) ? g : null;
  } catch {
    return null;
  }
}

/** Saves only if better than what is stored. Returns true if it became the new best. */
export function saveBest(seed: bigint | string, score: number, jumps: number[], shots: number[], gates?: number[]): boolean {
  try {
    const cur = loadBest(seed);
    if (cur && cur.score >= score) return false;
    localStorage.setItem(key(seed), JSON.stringify({ seed: seed.toString(), score, jumps, shots, ...(gates && gates.length > 0 ? { gates } : {}) }));
    return true;
  } catch {
    return false;
  }
}
