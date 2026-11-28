// Low / mid / high band levels of the voice, from the recognizer's log-mel
// features, for the aura and voice emphasis. Kept apart from aura.ts so the
// workers and lib/ that only need the numbers do not pull in the GLSL shader.

/** Band frames per second. */
export const BAND_RATE = 50;

const RANGES: [number, number][] = [
  [0, 16], // ~20–600 Hz
  [16, 46], // ~600–2500 Hz
  [46, 80], // ~2.5–7.6 kHz
];

/**
 * Turns 10 ms log-mel frames into smoothed 0..1 band levels at BAND_RATE.
 * Fast attack, slow release, so the aura breathes with the voice.
 */
export class BandTracker {
  private acc = [0, 0, 0];
  private count = 0;
  private level = [0, 0, 0];
  private out: number[] = [];
  private loud: number[] = [];

  push(f: Float32Array) {
    for (let b = 0; b < 3; b++) {
      const [lo, hi] = RANGES[b];
      let m = 0;
      for (let i = lo; i < hi; i++) m += f[i];
      this.acc[b] += m / (hi - lo);
    }
    if (++this.count < 100 / BAND_RATE) return;
    // The speech band as it is: the levels below stop at loud speech.
    this.loud.push(this.acc[1] / this.count);
    for (let b = 0; b < 3; b++) {
      // Log-mel means run from ~-16 (digital silence) to ~0 (loud speech).
      const v = Math.min(1, Math.max(0, (this.acc[b] / this.count + 11) / 10));
      const k = v > this.level[b] ? 0.45 : 0.07;
      this.level[b] += (v - this.level[b]) * k;
      this.out.push(this.level[b]);
      this.acc[b] = 0;
    }
    this.count = 0;
  }

  /** Band frames produced since the last call. */
  take(): Float32Array {
    const r = Float32Array.from(this.out);
    this.out = [];
    return r;
  }

  /** Loudness frames (the speech band's log-mel mean, unsmoothed and unclipped) since the last call. */
  takeLoudness(): Float32Array {
    const r = Float32Array.from(this.loud);
    this.loud = [];
    return r;
  }
}
