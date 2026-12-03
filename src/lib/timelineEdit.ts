import { PEAK_STEP } from "../worker/protocol";

/** How far a dragged caption edge looks for a quieter point, seconds. */
export const QUIET_REACH = 0.15;

/**
 * The quietest measured point of the waveform within QUIET_REACH of `time`, preferring the nearest
 * on a tie; `time` itself when there are no peaks there.
 */
export function quietNear(time: number, peaks: Float32Array): number {
  let best = time;
  let level = Infinity;
  const lo = Math.max(0, Math.ceil((time - QUIET_REACH) / PEAK_STEP));
  const hi = Math.min(peaks.length - 1, Math.floor((time + QUIET_REACH) / PEAK_STEP));
  for (let i = lo; i <= hi; i++) {
    const at = i * PEAK_STEP;
    if (peaks[i] < level || (peaks[i] === level && Math.abs(at - time) < Math.abs(best - time))) {
      best = at;
      level = peaks[i];
    }
  }
  return best;
}
