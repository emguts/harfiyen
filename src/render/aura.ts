// "Aura": an audio-reactive background for audio-only projects (files and
// microphone recordings). Three soft colour fields drift slowly and swell
// with the energy of the low, mid and high bands of the voice.
//
// The bands come from the recognizer's own log-mel features, computed once
// in the ASR worker, so the player and the exported video use the same data
// and look identical.

import { AURA_SHADER, HISTORY_ROWS, HISTORY_STEP } from "./auraShader";

export { AURA_SHADER, HISTORY_ROWS, HISTORY_STEP };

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

/**
 * Live meter for the microphone: splits each chunk into low / mid / high with
 * one-pole filters and maps the RMS of each to 0..1. Runs on the main thread
 * on raw chunks, so the aura reacts without waiting for the recognizer.
 */
export class LiveMeter {
  readonly levels: AuraLevels = { low: 0, mid: 0, high: 0 };
  /** Peak amplitude of each chunk (~100 ms), for the live waveform. */
  readonly peaks: number[] = [];
  /** Seconds of audio per peak. */
  chunkSeconds = 0.1;
  readonly startedAt = performance.now();
  private lp1 = 0;
  private lp2 = 0;
  private a1: number;
  private a2: number;

  constructor(sampleRate: number, chunkSamples = sampleRate / 10) {
    this.chunkSeconds = chunkSamples / sampleRate;
    this.a1 = 1 - Math.exp((-2 * Math.PI * 500) / sampleRate);
    this.a2 = 1 - Math.exp((-2 * Math.PI * 2500) / sampleRate);
  }

  push(pcm: Float32Array) {
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    this.peaks.push(peak);
    let e0 = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i < pcm.length; i++) {
      const x = pcm[i];
      this.lp1 += (x - this.lp1) * this.a1;
      this.lp2 += (x - this.lp2) * this.a2;
      const low = this.lp1;
      const mid = this.lp2 - this.lp1;
      const high = x - this.lp2;
      e0 += low * low;
      e1 += mid * mid;
      e2 += high * high;
    }
    const n = Math.max(1, pcm.length);
    const map = (e: number, boost: number) =>
      Math.min(1, Math.max(0, (10 * Math.log10(e / n + 1e-10) + boost + 60) / 45));
    this.levels.low = map(e0, 0);
    this.levels.mid = map(e1, 4);
    this.levels.high = map(e2, 10);
  }
}

export interface AuraLevels {
  low: number;
  mid: number;
  high: number;
  /** 0..1 kick when the voice suddenly gets louder (a stressed syllable, a plosive); decays in ~0.1 s. */
  punch?: number;
}

/** Onset at band frame i: the sharpest recent rise in energy, fading with its age. */
function punchFrame(bands: Float32Array, i: number): number {
  const e = (k: number) => (bands[k * 3] + bands[k * 3 + 1] + bands[k * 3 + 2]) / 3;
  let p = 0;
  for (let d = 0; d < 15 && i - d >= 3; d++) {
    const rise = e(i - d) - e(i - d - 3) - 0.04;
    if (rise > 0) p = Math.max(p, rise * Math.exp(-d / 5));
  }
  return Math.min(1, p * 4);
}

/** Band frames the relative levels measure the voice against (~3 s). */
const REL_WINDOW = 3 * BAND_RATE;
/** A range narrower than this is treated as steady sound, not stretched to 0..1. */
const REL_MIN_SPAN = 0.18;

/**
 * A level against the voice's own recent range (lo..hi): the dips between
 * syllables go to 0 and the loudest recent moment to 1, so a steady talker or
 * a loud, compressed file still moves the visuals. A little of the absolute
 * level stays, so silence is calm and shouting is still bigger.
 */
function relative(x: number, lo: number, hi: number): number {
  return Math.min(1, 0.7 * ((x - lo) / Math.max(REL_MIN_SPAN, hi - lo)) + 0.3 * x);
}

function relativeFrame(bands: Float32Array, i: number, b: number): number {
  const x = bands[i * 3 + b];
  let lo = x;
  let hi = x;
  for (let k = Math.max(0, i - REL_WINDOW); k < i; k++) {
    const v = bands[k * 3 + b];
    if (v < lo) lo = v;
    else if (v > hi) hi = v;
  }
  return relative(x, lo, hi);
}

/** The same for live levels (the microphone): envelopes that forget the range over ~3 s. */
export class RelativeLevels {
  private lo = [0, 0, 0];
  private hi = [0, 0, 0];

  apply(l: AuraLevels, dt: number): AuraLevels {
    const out = [l.low, l.mid, l.high].map((x, b) => {
      this.hi[b] = Math.max(x, this.hi[b] - dt * 0.25);
      this.lo[b] = Math.min(x, this.lo[b] + dt * 0.25);
      return relative(x, this.lo[b], this.hi[b]);
    });
    return { low: out[0], mid: out[1], high: out[2], punch: l.punch };
  }
}

/** Band levels at time t (seconds), relative to the voice's recent range; interpolated. */
export function levelsAt(bands: Float32Array, t: number): AuraLevels {
  const n = bands.length / 3;
  if (!n) return { low: 0, mid: 0, high: 0, punch: 0 };
  const x = Math.max(0, Math.min(n - 1, t * BAND_RATE));
  const i = Math.floor(x);
  const j = Math.min(n - 1, i + 1);
  const f = x - i;
  const at = (b: number) => relativeFrame(bands, i, b) * (1 - f) + relativeFrame(bands, j, b) * f;
  const punch = punchFrame(bands, i) * (1 - f) + punchFrame(bands, j) * f;
  return { low: at(0), mid: at(1), high: at(2), punch };
}

export type AuraPaletteId = "cini" | "gunbatimi" | "orman" | "lavanta" | "gece";
export type AuraStyleId = "aura" | "halo" | "spektrum" | "kure" | "akis";

export const AURA_STYLES: { id: AuraStyleId; label: string; note: string }[] = [
  { id: "aura", label: "Aura", note: "Sesle hareket eden yumuşak gradyan ve dalga çizgileri." },
  { id: "halo", label: "Halo", note: "Merkezde sesin frekanslarıyla bükülen ipeksi sonik enerji halkaları." },
  { id: "spektrum", label: "Ufuk", note: "Sesin son saniyeleri üzerinde uçulan retro bir dalga arazisi olur: her hece önde bir tepe olarak doğar, çizgili güneşe doğru uzaklaşır." },
  { id: "kure", label: "Küre", note: "Sesle şekil değiştiren yanardöner 3 boyutlu bir damla; bas onu şişirir, tiz yüzeyini ürpertir, vurgular onu zıplatır." },
  { id: "akis", label: "Sırtlar", note: "Sesin son saniyeleri üst üste dizilmiş ışık çizgileri olur: öndeki çizgi şimdiki ses, her an bir geriye kayar. Bas ortada büyük tepeler, tizler ince pürüzler çıkarır." },
];

export const AURA_PALETTES: { id: AuraPaletteId; label: string; colors: [string, string, string] }[] = [
  { id: "cini", label: "Çini", colors: ["#2347c5", "#18a99c", "#8fa6f2"] },
  { id: "gunbatimi", label: "Gün batımı", colors: ["#ff5e3a", "#ffb03b", "#c2417a"] },
  { id: "orman", label: "Orman", colors: ["#1f7a52", "#9bd770", "#1f6f78"] },
  { id: "lavanta", label: "Lavanta", colors: ["#6c4dff", "#e86fd1", "#4cc4ff"] },
  { id: "gece", label: "Gece", colors: ["#3653c9", "#1b2a55", "#9fb2ff"] },
];

export const paletteById = (id: AuraPaletteId) => AURA_PALETTES.find((p) => p.id === id) ?? AURA_PALETTES[0];

/** Everything needed to draw one aura frame. */
export interface AuraFrame {
  kind: "aura";
  /** Seconds; drives the slow drift. */
  time: number;
  levels: AuraLevels;
  palette: [string, string, string];
  style?: AuraStyleId;
  /** "Ufuk" only: historyAt(time); without it every row shows the current levels. */
  history?: Float32Array;
}

/** Step index and 0..1 phase within HISTORY_STEP for time t. Computed once in
 * JS and passed in the uniform block so CPU (f64) and WGSL (f32) never disagree
 * on a boundary frame (e.g. t = 0.6s where f64 gives 2.9999999999999996 and f32 gives 3.0).
 */
function historyStep(t: number): { n: number; phase: number } {
  const u = Math.round((t / HISTORY_STEP) * 1e6) / 1e6;
  const n = Math.floor(u);
  return { n, phase: u - n };
}

/**
 * The levels of Ufuk's rows at time t, 4 floats a row (low, mid, high,
 * punch). Row 0 is t itself; row k ≥ 1 is the k-th step boundary back. The
 * rows scroll back between boundaries, so each keeps its moment as it moves
 * and the front row is always "now".
 */
export function historyAt(levelsAtTime: (time: number) => AuraLevels, t: number): Float32Array {
  const out = new Float32Array(HISTORY_ROWS * 4);
  const { n } = historyStep(t);
  for (let k = 0; k < HISTORY_ROWS; k++) {
    const l = levelsAtTime(k === 0 ? t : (n - k + 1) * HISTORY_STEP);
    out.set([l.low, l.mid, l.high, l.punch ?? 0], k * 4);
  }
  return out;
}

/** The last few seconds of live levels (the microphone), for historyAt. */
/** Styles drawn from the sound's last seconds (`historyAt`), not only from the sound now. */
export const usesHistory = (style: AuraStyleId | undefined) => style === "spektrum" || style === "akis";

export class LiveHistory {
  private times: number[] = [];
  private levels: AuraLevels[] = [];

  push(time: number, l: AuraLevels) {
    this.times.push(time);
    this.levels.push(l);
    while (this.times.length > 2 && this.times[1] < time - (HISTORY_ROWS + 2) * HISTORY_STEP) {
      this.times.shift();
      this.levels.shift();
    }
  }

  /** The levels last pushed at or before `time` (the oldest kept, before that). */
  at = (time: number): AuraLevels => {
    for (let i = this.times.length - 1; i >= 0; i--) if (this.times[i] <= time) return this.levels[i];
    return this.levels[0] ?? { low: 0, mid: 0, high: 0, punch: 0 };
  };
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const STYLE_INDEX: Record<AuraStyleId, number> = { aura: 0, halo: 1, spektrum: 2, kure: 3, akis: 4 };

/** Size of AURA_SHADER's uniform block: five vec4s and Ufuk's rows. */
export const AURA_UNIFORM_BYTES = (5 + HISTORY_ROWS) * 16;

/** Uniform block for AURA_SHADER. */
export function auraUniforms(a: AuraFrame, width: number, height: number): Float32Array {
  const [c1, c2, c3] = a.palette.map(hexToRgb);
  const styleIdx = STYLE_INDEX[a.style ?? "aura"] ?? 0;
  const levels = [a.levels.low, a.levels.mid, a.levels.high, a.levels.punch ?? 0];
  const { n: stepN, phase: stepPhase } = historyStep(a.time);
  const out = new Float32Array(AURA_UNIFORM_BYTES / 4);
  out.set([
    width, height, a.time, styleIdx,
    ...levels,
    ...c1, stepN,
    ...c2, stepPhase,
    ...c3, 0,
  ]);
  if (a.history) out.set(a.history, 20);
  else for (let k = 0; k < HISTORY_ROWS; k++) out.set(levels, 20 + k * 4);
  return out;
}
