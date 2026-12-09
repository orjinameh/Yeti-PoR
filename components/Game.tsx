"use client";
import { MutableRefObject, useEffect, useRef } from "react";
import { Runner, Ghost, Done } from "@/lib/runner.ts";

export type { Ghost, Done };
type Props = {
  seed: bigint;
  ghost?: Ghost | null;
  tutorial?: boolean;
  /** a day world: the run parks at every airlock until onAirlock's caller feeds it the entropy (runnerRef.current.feedGate) */
  gated?: boolean;
  /** entropy this run already knows for airlock k (practice worlds). Undefined means: park and ask onAirlock. */
  autoGate?: (k: number) => number | undefined;
  onAirlock?: (k: number) => void;
  runnerRef: MutableRefObject<Runner | null>;
  onDone: (d: Done) => void;
};

/** Thin React wrapper: the Runner owns the canvas. Remount (change `key`) for a new run. */
export default function Game({ seed, ghost, tutorial, gated, autoGate, onAirlock, runnerRef, onDone }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const airlockRef = useRef(onAirlock);
  airlockRef.current = onAirlock;

  useEffect(() => {
    const r = new Runner(ref.current!, { seed, ghost, tutorial, gated, autoGate, onAirlock: (k) => airlockRef.current?.(k), onDone: (d) => doneRef.current(d) });
    runnerRef.current = r;
    return () => {
      r.destroy();
      if (runnerRef.current === r) runnerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed]);

  return <canvas ref={ref} className="game-canvas" />;
}
