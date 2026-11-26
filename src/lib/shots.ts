// Shot changes (cuts) in a video, and subtitles moved onto them.
//
// The worker (src/worker/shots.worker.ts) decodes every frame small and grey and hands each frame's
// difference from the one before to a CutDetector. A cut is a jump well above the recent level: a
// fixed threshold alone fires on every fast pan, a relative one alone on noise in a still shot.

import type { Word } from "../engine";
import { buildCues, importedCues } from "./cues";

/** Mean absolute difference of two grey frames of the same size, 0–255. */
export function frameDiff(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return a.length ? sum / a.length : 0;
}

/** Grey (luma) values of RGBA pixels. */
export function grey(rgba: Uint8ClampedArray | Uint8Array, out = new Uint8Array(rgba.length / 4)): Uint8Array {
  for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
  return out;
}

/** Smallest frame difference counted as a cut, and how many times the recent level it must be. */
const MIN_JUMP = 22;
const OVER_RECENT = 3;
/** Frames the recent level is taken over; cuts closer together than this (seconds) are one. */
const RECENT = 12;
const MIN_SHOT = 0.4;

/** Feeds frame differences in order; says which frames start a new shot. */
export class CutDetector {
  private recent: number[] = [];
  private last = -Infinity;

  /** `t`: the frame's time; `d`: its difference from the frame before. True when a shot starts at `t`. */
  push(t: number, d: number): boolean {
    const sorted = [...this.recent].sort((x, y) => x - y);
    const level = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    this.recent.push(d);
    if (this.recent.length > RECENT) this.recent.shift();
    if (d < MIN_JUMP || d < OVER_RECENT * Math.max(level, 2) || t - this.last < MIN_SHOT) return false;
    this.last = t;
    // The jump itself is not the new shot's level.
    this.recent.pop();
    return true;
  }
}

/** How far (seconds) a subtitle's start or end looks for a cut to move onto. */
export const SNAP_WINDOW = 0.3;

/** The cut nearest to `t` within the window, or null. `cuts` is sorted. */
function nearest(cuts: number[], t: number, window: number): number | null {
  let lo = 0;
  let hi = cuts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cuts[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best: number | null = null;
  for (const k of [lo - 1, lo]) {
    const c = cuts[k];
    if (c === undefined || Math.abs(c - t) > window) continue;
    if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c;
  }
  return best;
}

/**
 * Subtitles (as exported) whose start or end is within `window` of a cut are moved onto it, so they
 * change with the picture instead of a few frames before or after. A start never moves before the
 * previous word's end, an end never past the next word's start, and a word keeps at least 0.05 s.
 * Returns the same array when nothing moves; `count` is how many starts and ends moved.
 */
export function snapToShots(words: Word[], cuts: number[], window = SNAP_WINDOW): { words: Word[]; count: number } {
  if (!cuts.length || !words.length) return { words, count: 0 };
  const lines = importedCues(words) ?? buildCues(words);
  let out: Word[] | null = null;
  let count = 0;
  const set = (i: number, w: Word) => {
    out ??= words.slice();
    out[i] = w;
  };
  for (const line of lines) {
    const a = line.first;
    const z = line.first + line.words.length - 1;
    const first = (out ?? words)[a];
    const c0 = nearest(cuts, first.start, window);
    if (c0 !== null && Math.abs(c0 - first.start) > 1e-4) {
      const prevEnd = a > 0 ? (out ?? words)[a - 1].end : 0;
      const s = Math.max(c0, prevEnd);
      if (s < first.end - 0.05 && Math.abs(s - first.start) > 1e-4) {
        set(a, { ...first, start: s });
        count++;
      }
    }
    const last = (out ?? words)[z];
    const c1 = nearest(cuts, last.end, window);
    if (c1 !== null && Math.abs(c1 - last.end) > 1e-4) {
      const nextStart = z + 1 < words.length ? (out ?? words)[z + 1].start : Infinity;
      const e = Math.min(c1, nextStart);
      if (e > last.start + 0.05 && Math.abs(e - last.end) > 1e-4) {
        set(z, { ...last, end: e });
        count++;
      }
    }
  }
  return { words: out ?? words, count };
}
