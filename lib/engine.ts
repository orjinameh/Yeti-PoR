// Deterministic fixed-point runner engine v2. MUST stay identical to move/sources/proof_of_run.move.
//
// Story: Subject Y-7 (the yeti) escapes Halcyon Station. ENDLESS: the run lasts until you are recaptured, capped at MAX_TICKS (108,000 ticks, 3 hours at base speed). A level is 450 ticks.
// Inputs: a log of jump ticks and a log of shot ticks. Shots are hitscan auto-aim (no projectile sim).
//
// Items (one active at a time, spaced >= 16 ticks apart, each overlapping the player for 3 ticks):
//   0 meat   - raw meat, food for the journey. Harmless. It floats in one of 3 lanes (low, middle, high) and is
//              collected if the yeti is at that height at any tick of the 3-tick window. +25 score each.
//   1 sentry - big ground enemy, 2 hp (3 from level 6). Too big to jump: it hurts you at any height until you shoot it dead.
//   2 drone  - air enemy, 1 hp. Hurts you if you are airborne. Stay low or shoot it.
//
// Airlocks (daily worlds only, see move/sources/proof_of_run.move): the world is not written in advance. Every
// SEG_TICKS the sim parks at an airlock and cannot continue until it is given that airlock's entropy, which on-chain
// is created by sui::random the moment someone cycles it. The entropy keys the item generator: the first item
// generated after the airlock is nextR(rng ^ entropy). Zero entropy is the old behaviour, so free runs are unchanged.
export const MAX_TICKS = 108000; // 3 hours at base speed
export const SEG_TICKS = 1800; // one on-chain transaction verifies at most this many ticks (log ticks are segment-relative)
export const SEGS = MAX_TICKS / SEG_TICKS; // 60 segments in a full run; airlock k keys segment k (k >= 1), airlock SEGS is the exit seal
export const TICKS = SEG_TICKS; // kept for older imports
export const TPS = 10;
export const STAGE_TICKS = 450;
export const PROFILE = [9, 16, 22, 27, 30, 31, 31, 30, 27, 22, 16, 9];
export const HP_MAX = 5;
export const INV_TICKS = 6;
export const SHOT_CD = 3;
export const RANGE = 12;
const M = 2147483648n;

const nextR = (r: bigint): bigint => (r * 1103515245n + 12345n) % M;
const drawR = (r: bigint): number => Number((r >> 16n) % 10n);
const rollR = (r: bigint): number => Number((r >> 8n) % 100n);

const laneR = (r: bigint): number => Number((r >> 20n) % 3n);
/** which lane the active item's meat floats in (0 low, 1 middle, 2 high); derived from the rng that made the item */
export const laneOf = (rng: bigint): number => laneR(rng);
/** is a yeti at height h in the given lane? low = on the ground (or just leaving it), middle = rising or falling, high = near the peak */
export const inLane = (lane: number, h: number): boolean => (lane === 0 ? h < 12 : lane === 1 ? h >= 12 && h < 25 : h >= 25);
/** height (sim units) at the centre of each lane, for drawing */
export const LANE_H = [0, 18, 29];
export const MEAT_SCORE = 25;
/** meat achievements: collect this many in one run (on-chain kinds 4, 5, 6) */
export const MEAT_ACH = [15, 50, 120];

export function kindFor(roll: number, start: number): number {
  const stage = Math.min(3, Math.floor(start / STAGE_TICKS));
  if (stage === 0) return roll < 70 ? 0 : 1;
  if (stage === 1) return roll < 40 ? 0 : roll < 75 ? 1 : 2;
  if (stage === 2) return roll < 35 ? 0 : roll < 65 ? 1 : 2;
  return roll < 30 ? 0 : roll < 60 ? 1 : 2;
}
/** sentries get tougher from level 6 on (start tick 2700+). For meat, ehp 1 means "still there", 0 means collected. */
export const hpFor = (kind: number, start: number): number => (kind === 1 ? (start >= STAGE_TICKS * 6 ? 3 : 2) : 1);
/** unbounded difficulty level, one per 450 ticks */
export const levelOf = (tick: number): number => Math.floor(tick / STAGE_TICKS);
/** which of the 4 environments to draw */
export const stageOf = (tick: number): number => levelOf(tick) % 4;
/** presentation only (not part of verification): the game gets faster each level, so long runs get hard */
export const tpsFor = (tick: number): number => Math.min(18, TPS + 1.25 * levelOf(tick));

export type StepEvents = { fired: boolean; hitEnemy: boolean; killed: boolean; damaged: boolean; collected: boolean };
export type Upcoming = { start: number; kind: number; ehp: number; lane: number };

export class Sim {
  rng: bigint;
  start: number; // first tick of the active obstacle (spans start..start+2)
  kind: number;
  ehp: number; // enemy hp left (kinds 1, 2); for meat 1 = uncollected, 0 = collected
  tick = 0;
  air = 0;
  passed = 0;
  kills = 0;
  meat = 0;
  hp = HP_MAX;
  inv = 0;
  cd = 0;
  dead = false;
  /** airlock entropy waiting to key the next generated item (0 = none) */
  salt = 0n;
  /** the last airlock this sim was given (0 = none yet) */
  gate = 0;
  ev: StepEvents = { fired: false, hitEnemy: false, killed: false, damaged: false, collected: false };

  /** `gated` worlds (daily runs) park at every airlock until openGate() is called; free runs never do. */
  readonly gated: boolean;

  constructor(seed: bigint, gated = false) {
    this.gated = gated;
    this.rng = nextR(seed % M);
    this.start = 20 + drawR(this.rng);
    this.kind = kindFor(rollR(this.rng), this.start);
    this.ehp = hpFor(this.kind, this.start);
  }
  height(): number {
    return this.air === 0 ? 0 : PROFILE[this.air - 1];
  }
  get over(): boolean {
    return this.dead || this.tick >= MAX_TICKS;
  }
  get escaped(): boolean {
    return !this.dead && this.tick >= MAX_TICKS;
  }
  get score(): number {
    return this.passed * 100 + this.tick + this.kills * 50 + this.meat * MEAT_SCORE + (this.escaped ? this.hp * 50 : 0);
  }
  /** can a shot taken this tick actually fire? */
  canShoot(): boolean {
    return this.cd <= 1;
  }
  /** is there an enemy the auto-aim would hit right now? */
  hasTarget(): boolean {
    return this.kind > 0 && this.ehp > 0 && this.tick <= this.start + 2 && this.start <= this.tick + RANGE;
  }
  /** is this sim parked at an airlock it has not been given the entropy for yet? (gated worlds only) */
  needsGate(): boolean {
    return this.gated && !this.over && this.tick > 0 && this.tick % SEG_TICKS === 0 && this.gate < this.tick / SEG_TICKS;
  }
  /** feeds airlock k (k = tick / SEG_TICKS). On-chain this value is Gate.entropy. */
  openGate(k: number, entropy: number | bigint | undefined): void {
    if (entropy === undefined) throw new Error(`airlock ${k} is sealed`);
    if (!this.gated || k < 1 || this.tick % SEG_TICKS !== 0 || k !== this.tick / SEG_TICKS) throw new Error(`airlock ${k} is not the next one`);
    this.salt = BigInt(entropy);
    this.gate = k;
  }
  /** upcoming obstacles (does not mutate state). In a gated world the list ends at the next airlock: what lies beyond it is not written yet. */
  upcoming(n: number): Upcoming[] {
    const out: Upcoming[] = [{ start: this.start, kind: this.kind, ehp: this.ehp, lane: laneR(this.rng) }];
    let r = this.rng;
    let s = this.start;
    let salt = this.salt;
    const seg = Math.floor(this.tick / SEG_TICKS);
    while (out.length < n) {
      // the item generated when this one passes is keyed by an airlock this sim has not been given yet
      if (this.gated && (this.needsGate() || Math.floor((s + 2) / SEG_TICKS) > seg)) break;
      r = nextR(r ^ salt);
      salt = 0n;
      s = s + 16 + drawR(r);
      const k = kindFor(rollR(r), s);
      out.push({ start: s, kind: k, ehp: hpFor(k, s), lane: laneR(r) });
    }
    return out;
  }
  step(jump: boolean, shoot: boolean): void {
    if (this.over) return;
    if (this.needsGate()) throw new Error(`airlock ${this.tick / SEG_TICKS} is sealed`);
    this.ev = { fired: false, hitEnemy: false, killed: false, damaged: false, collected: false };
    if (jump && this.air === 0) this.air = 1;
    if (this.cd > 0) this.cd -= 1;
    if (shoot && this.cd === 0) {
      this.cd = SHOT_CD;
      this.ev.fired = true;
      if (this.kind > 0 && this.ehp > 0 && this.tick <= this.start + 2 && this.start <= this.tick + RANGE) {
        this.ehp -= 1;
        this.ev.hitEnemy = true;
        if (this.ehp === 0) {
          this.kills += 1;
          this.ev.killed = true;
        }
      }
    }
    const h = this.height();
    if (this.inv > 0) this.inv -= 1;
    if (this.kind === 0 && this.ehp > 0 && this.tick >= this.start && this.tick <= this.start + 2 && inLane(laneR(this.rng), h)) {
      this.ehp = 0;
      this.meat += 1;
      this.ev.collected = true;
    }
    if (this.tick >= this.start && this.tick <= this.start + 2 && this.inv === 0) {
      const danger =
        this.kind === 0 ? false : this.ehp === 0 ? false : this.kind === 1 ? true : h >= 3;
      if (danger) {
        this.hp -= 1;
        this.inv = INV_TICKS;
        this.ev.damaged = true;
        if (this.hp === 0) {
          this.dead = true;
          return;
        }
      }
    }
    if (this.tick === this.start + 2) {
      this.passed += 1;
      this.rng = nextR(this.rng ^ this.salt);
      this.salt = 0n;
      this.start = this.start + 16 + drawR(this.rng);
      this.kind = kindFor(rollR(this.rng), this.start);
      this.ehp = hpFor(this.kind, this.start);
    }
    if (this.air > 0) {
      this.air += 1;
      if (this.air > 12) this.air = 0;
    }
    this.tick += 1;
  }
}

/** Logs are ABSOLUTE ticks here; on-chain they are split per segment (see splitSegments). */
function checkLog(log: number[]): void {
  for (let i = 0; i < log.length; i++) {
    if (!Number.isInteger(log[i]) || log[i] < 0 || log[i] >= MAX_TICKS || (i > 0 && log[i] <= log[i - 1])) throw new Error("bad log");
  }
}

/** Entropy of the airlocks a daily run passed: gates[k - 1] is airlock k. Omit it for free runs. */
export type Gates = ReadonlyArray<number | bigint>;

/** Plays the logs to the end (idle once they run out) and returns the finished sim. */
export function run(seed: bigint, jumps: number[], shots: number[], gates?: Gates): Sim {
  checkLog(jumps);
  checkLog(shots);
  const s = new Sim(seed, gates !== undefined);
  let ji = 0;
  let si = 0;
  while (!s.over) {
    if (s.needsGate()) s.openGate(s.tick / SEG_TICKS, gates![s.tick / SEG_TICKS - 1]);
    const j = ji < jumps.length && jumps[ji] === s.tick;
    if (j) ji++;
    const f = si < shots.length && shots[si] === s.tick;
    if (f) si++;
    s.step(j, f);
  }
  return s;
}

export function replay(seed: bigint, jumps: number[], shots: number[], gates?: Gates): number {
  return run(seed, jumps, shots, gates).score;
}

export type Segment = { jumps: number[]; shots: number[] };

/** Splits an absolute-tick run into on-chain segments of SEG_TICKS (log ticks become segment-relative).
 *  A recaptured yeti (dead) dies inside segment floor(finalTick / SEG_TICKS), including the corner case of the very
 *  first tick of a segment; a run that reached the cap ends exactly on a segment boundary. */
export function splitSegments(jumps: number[], shots: number[], finalTick: number, dead = true): Segment[] {
  const n = dead ? Math.floor(finalTick / SEG_TICKS) + 1 : Math.max(1, Math.ceil(finalTick / SEG_TICKS));
  const out: Segment[] = [];
  for (let k = 0; k < n; k++) {
    const lo = k * SEG_TICKS, hi = lo + SEG_TICKS;
    out.push({
      jumps: jumps.filter((t) => t >= lo && t < hi).map((t) => t - lo),
      shots: shots.filter((t) => t >= lo && t < hi).map((t) => t - lo),
    });
  }
  return out;
}

/** jump tick that collects the active meat, or -1 if it needs no jump (low lane) or the item is not meat.
 *  A jump at tick t gives height PROFILE[k] at tick t+k: start-1 puts the yeti in the middle lane, start-5 at the peak. */
export function meatJumpTick(s: Sim): number {
  if (s.kind !== 0 || s.ehp === 0 || s.air !== 0) return -1;
  const lane = laneR(s.rng);
  return lane === 1 ? s.start - 1 : lane === 2 ? s.start - 5 : -1;
}

/** reference bot (used for test vectors): collects meat in every lane, shoots sentries and drones as soon as they are in range */
export function botLog(seed: bigint, maxTick = SEG_TICKS * 2, gates?: Gates): { jumps: number[]; shots: number[] } {
  const s = new Sim(seed, gates !== undefined);
  const jumps: number[] = [];
  const shots: number[] = [];
  while (!s.over && s.tick < maxTick) {
    if (s.needsGate()) s.openGate(s.tick / SEG_TICKS, gates![s.tick / SEG_TICKS - 1]);
    const j = s.tick === meatJumpTick(s);
    const f = s.hasTarget() && s.canShoot();
    if (j) jumps.push(s.tick);
    if (f) shots.push(s.tick);
    s.step(j, f);
  }
  return { jumps, shots };
}
