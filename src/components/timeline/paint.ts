import type { Cue } from "../../lib/cues";
import { clock } from "../../lib/format";
import type { TimeRange } from "../../lib/useTranscriber";
import type { LiveMeter } from "../../render/aura";
import { PEAK_STEP } from "../../worker/protocol";

/** A caption block's times, file seconds. */
export type CueSpan = { start: number; end: number };
export type DragMode = "start" | "end" | "move";
export type CueDrag = { from: CueSpan; to: CueSpan; mode: DragMode; x0: number; moved?: boolean };

/** Grab zone at a caption block's edges, CSS px; shortest block while dragged, seconds. */
export const EDGE_PX = 6;
export const MIN_CUE = 0.05;
/** Height of the text strip along a caption's top, above the waveform, CSS px. */
export const LABEL_PX = 16;
/** How far a caption's body is dragged before it moves, CSS px. */
export const MOVE_PX = 4;
/** How long the timeline takes to zoom to the trim and back, ms. */
export const ZOOM_MS = 260;

/** Ruler steps, seconds: the first at least 70 px apart is used. */
const RULER_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

/** "1:05,3": a clock time with tenths, for a zoomed-in ruler. */
const clockTenths = (s: number) => `${clock(Math.floor(s))},${Math.floor((s * 10 + 1e-6) % 10)}`;

/** The same caption times, give or take rounding. */
export const sameSpan = (a: CueSpan, b: CueSpan) =>
  Math.abs(a.start - b.start) < 1e-3 && Math.abs(a.end - b.end) < 1e-3;

export interface TimelineColors {
  wave: string;
  played: string;
  pending: string;
  pendingPlayed: string;
  trim: string;
  empty: string;
  cueOn: string;
  text: string;
  textSoft: string;
  rec: string;
  dim: string;
  playhead: string;
}

export function readTimelineColors(el: Element): { colors: TimelineColors; font: string } {
  const css = getComputedStyle(el);
  const color = (n: string) => css.getPropertyValue(n).trim();
  return {
    font: css.fontFamily || "system-ui, sans-serif",
    colors: {
      wave: color("--wave"),
      played: color("--wave-played"),
      pending: color("--wave-pending"),
      pendingPlayed: color("--wave-pending-played"),
      trim: color("--firuze"),
      empty: color("--line"),
      cueOn: color("--cini"),
      text: color("--fg"),
      textSoft: color("--fg-3"),
      rec: color("--mercan"),
      dim: color("--dim"),
      playhead: color("--playhead"),
    },
  };
}

/** Longest cue duration in `cues`, so binary searches can bound backward scans even with overlaps. */
export function maxCueDuration(cues: Cue[]): number {
  let max = 0;
  for (let i = 0; i < cues.length; i++) {
    const d = cues[i].end - cues[i].start;
    if (d > max) max = d;
  }
  return max;
}

/** First index with `cues[i].start > t` (upper bound). */
function upperBoundStart(cues: Cue[], t: number): number {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Comma-separated indices of cues active at time `t` (`start <= t && t < end`),
 * using binary search in O(log N + k).
 */
export function activeCuesKey(cues: Cue[], maxDur: number, t: number): string {
  if (!cues.length) return "";
  const hi = upperBoundStart(cues, t);
  if (hi === 0) return "";
  const minStart = t - maxDur;
  let first = hi;
  for (let i = hi - 1; i >= 0 && cues[i].start >= minStart; i--) {
    if (t < cues[i].end) first = i;
  }
  if (first === hi) return "";
  let out = "";
  for (let i = first; i < hi; i++) {
    if (t >= cues[i].start && t < cues[i].end) out += `${i},`;
  }
  return out;
}

/** Visible index range `[from, to)` of cues overlapping `[v0, v1]`, in O(log N). */
export function visibleCueBounds(cues: Cue[], maxDur: number, v0: number, v1: number): [number, number] {
  if (!cues.length) return [0, 0];
  const to = upperBoundStart(cues, v1);
  const from = Math.max(0, upperBoundStart(cues, v0 - maxDur) - 1);
  return [from, to];
}

export interface StaticPaintInput {
  peaks: Float32Array;
  doneFrom: number;
  cues: Cue[];
  maxCueDur: number;
  range: TimeRange | null;
  editing: boolean;
  cuts: TimeRange[];
  shots: number[];
  selectedCue: Cue | null;
}

/** Everything but the playhead, on `g`. Drawn again only when it changes, not on every frame while playing. */
export function paintStatic(
  g: OffscreenCanvasRenderingContext2D,
  p: StaticPaintInput,
  w: number,
  h: number,
  t: number,
  view: [number, number],
  dg: CueDrag | null,
  C: TimelineColors,
  font: string,
  shown: number,
  playedMode: "byPlayhead" | "all" | "none" = "byPlayhead",
) {
  const roomy = h >= 56;
  const waveTop = roomy ? LABEL_PX : 4;
  const waveH = h - waveTop - (roomy ? 12 : 10);
  const mid = waveTop + waveH / 2;
  const bar = 2;
  const step = 3;
  const amp = (peak: number) => Math.max(1, Math.min(1, Math.sqrt(peak)) * (waveH / 2 - 2));
  const [v0, v1] = view;
  const span = v1 - v0;
  /** x of a file time in the span shown. */
  const X = (s: number) => ((s - v0) / span) * w;
  const playX = X(t);

  // The range being edited is tinted behind the bars.
  const rx0 = p.range ? X(p.range.start) : 0;
  const rx1 = p.range ? X(p.range.end) : w;
  if (p.editing) {
    g.fillStyle = "rgba(54, 194, 180, 0.14)";
    g.fillRect(rx0, 0, rx1 - rx0, h);
  }

  // Captions as regions over the full height (behind the bars).
  const spanOfCue = (cue: Cue): [number, number] =>
    dg && cue.start === dg.from.start && cue.end === dg.from.end ? [dg.to.start, dg.to.end] : [cue.start, cue.end];
  const regions: { cue: Cue; n: number; x0: number; x1: number; on: boolean; sel: boolean }[] = [];
  const [cFrom, cTo] = dg ? [0, p.cues.length] : visibleCueBounds(p.cues, p.maxCueDur, v0, v1);
  for (let n = cFrom; n < cTo; n++) {
    const cue = p.cues[n];
    const [cs, ce] = spanOfCue(cue);
    if (ce < v0 || cs > v1) continue;
    const moving = !!dg && cue.start === dg.from.start && cue.end === dg.from.end;
    const sel = moving || cue === p.selectedCue;
    regions.push({
      cue,
      n,
      x0: X(cs),
      x1: Math.max(X(cs) + 2, X(ce)),
      on: moving || (!dg && t >= cs && t < ce),
      sel,
    });
  }

  const fade = p.editing ? 0.45 : 1;
  for (const r of regions) {
    g.globalAlpha = (r.sel ? 0.28 : r.on ? 0.2 : 0.09) * fade;
    g.fillStyle = C.cueOn;
    g.fillRect(r.x0, 0, r.x1 - r.x0, h);
    g.globalAlpha = (r.on ? 0.9 : 0.45) * fade;
    g.fillRect(r.x0, 0, 1, h);
    g.fillRect(r.x1 - 1, 0, 1, h);
  }

  // The selected caption (or the one dragged): framed, with a grip at each edge.
  const selR = regions.find((r) => r.sel);
  if (selR && !p.editing) {
    g.globalAlpha = 1;
    g.fillStyle = C.text;
    g.fillRect(selR.x0, 0, selR.x1 - selR.x0, 1.5);
    g.fillRect(selR.x0, h - 1.5, selR.x1 - selR.x0, 1.5);
    g.fillRect(selR.x0, 0, 2, h);
    g.fillRect(selR.x1 - 2, 0, 2, h);
    const gh = Math.min(22, h * 0.4);
    g.beginPath();
    g.roundRect(selR.x0 - 1, h / 2 - gh / 2, 5, gh, 2);
    g.roundRect(selR.x1 - 4, h / 2 - gh / 2, 5, gh, 2);
    g.fill();
  }
  g.globalAlpha = 1;
  const onRegion = regions.find((r) => r.on);

  const known = p.peaks.length * PEAK_STEP;
  // One Path2D per colour, filled once.
  const paths = new Map<string, Path2D>();
  const addBar = (style: string, x: number, y: number, bw: number, bh: number, r: number) => {
    let path = paths.get(style);
    if (!path) paths.set(style, (path = new Path2D()));
    if (r) path.roundRect(x, y, bw, bh, r);
    else path.rect(x, y, bw, bh);
  };
  for (let x = 0; x < w; x += step) {
    const t0 = v0 + (x / w) * span;
    const t1 = v0 + ((x + step) / w) * span;
    if (t0 >= known) {
      addBar(C.empty, x, mid - 0.5, bar, 1, 0);
      continue;
    }
    let pk = 0;
    for (let k = Math.floor(t0 / PEAK_STEP); k < Math.ceil(t1 / PEAK_STEP) && k < p.peaks.length; k++) {
      pk = Math.max(pk, p.peaks[k]);
    }
    const done = t1 > p.doneFrom && t0 < shown;
    const played = playedMode === "all" ? true : playedMode === "none" ? false : x < playX;
    const inOn = !!onRegion && x + bar > onRegion.x0 && x < onRegion.x1;
    const a = Math.max(1, amp(pk));
    addBar(
      inOn && done ? C.cueOn : done ? (played ? C.played : C.wave) : played ? C.pendingPlayed : C.pending,
      x,
      mid - a,
      bar,
      a * 2,
      1,
    );
  }
  for (const [style, path] of paths) {
    g.fillStyle = style;
    g.fill(path);
  }

  // Each caption's text along its top and its number and length along its bottom, where there is room.
  g.textBaseline = "top";
  for (const r of regions) {
    const room = r.x1 - r.x0 - 6;
    if (room < 18) continue;
    g.save();
    g.beginPath();
    g.rect(r.x0 + 1, 0, r.x1 - r.x0 - 2, h);
    g.clip();
    g.globalAlpha = fade;
    g.font = `600 10.5px ${font}`;
    g.fillStyle = r.on ? C.text : C.textSoft;
    g.fillText(r.cue.words.map((wd) => wd.text).join(" "), r.x0 + 4, 3);
    if (room >= 46 && h >= 56) {
      const [cs, ce] = spanOfCue(r.cue);
      g.font = `500 9.5px ${font}`;
      g.fillStyle = C.textSoft;
      g.fillText(`#${r.n + 1}  ${(ce - cs).toFixed(2).replace(".", ",")}`, r.x0 + 4, h - 25);
    }
    g.restore();
  }

  // A time ruler along the bottom: a tick every "nice" step at least 70 px apart, labelled.
  const every = RULER_STEPS.find((s) => (s / span) * w >= 70) ?? RULER_STEPS[RULER_STEPS.length - 1];
  g.font = `500 9px ${font}`;
  g.textBaseline = "bottom";
  for (let s = Math.ceil(v0 / every) * every; s <= v1; s += every) {
    const x = Math.round(X(s)) + 0.5;
    g.fillStyle = C.textSoft;
    g.globalAlpha = 0.6;
    g.fillRect(x - 0.5, h - 4, 1, 4);
    g.globalAlpha = 0.75;
    if (x + 3 < w - 30) g.fillText(every < 1 ? clockTenths(s) : clock(s), x + 3, h - 1);
  }
  g.globalAlpha = 1;

  // Shot changes: a short tick at the top.
  g.fillStyle = C.trim;
  for (const s of p.shots) {
    if (s < v0 || s > v1) continue;
    g.fillRect(Math.round(X(s)) - 0.5, 0, 1.5, 5);
  }

  // The jump cuts: dimmed, an edge at each so cuts side by side stay apart (not while the trim is edited).
  if (!p.editing) {
    for (const cut of p.cuts) {
      if (cut.end < v0 || cut.start > v1) continue;
      const x0 = X(cut.start);
      const x1 = Math.max(x0 + 1, X(cut.end));
      g.fillStyle = C.dim;
      g.fillRect(x0, 0, x1 - x0, h);
      g.fillStyle = C.empty;
      g.fillRect(x0, 0, 1, h);
      g.fillRect(x1 - 1, 0, 1, h);
    }
  }

  // Outside the trim: dimmed; while editing, the range framed in its colour.
  if (p.range) {
    g.fillStyle = C.dim;
    g.fillRect(0, 0, rx0, h);
    g.fillRect(rx1, 0, w - rx1, h);
  }
  if (p.editing) {
    g.fillStyle = C.trim;
    g.fillRect(rx0, 0, rx1 - rx0, 2);
    g.fillRect(rx0, h - 2, rx1 - rx0, 2);
  }
}

/** Voice-memo strip while recording: 0.1 s per bar, newest on the right, batched in one Path2D. */
export function paintLiveMeter(
  g: CanvasRenderingContext2D,
  m: LiveMeter,
  w: number,
  h: number,
  dpr: number,
  now: number,
  C: TimelineColors,
) {
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const waveTop = 4;
  const waveH = h - waveTop - 10;
  const mid = waveTop + waveH / 2;
  const bar = 2;
  const step = 3;
  const amp = (peak: number) => Math.max(1, Math.min(1, Math.sqrt(peak)) * (waveH / 2 - 2));

  const elapsed = (now - m.startedAt) / 1000;
  const pps = step / m.chunkSeconds;
  const offset = Math.min(0, w - 8 - elapsed * pps);
  const first = Math.max(0, Math.floor(-offset / step) - 1);
  const path = new Path2D();
  for (let i = first; i < m.peaks.length; i++) {
    const x = offset + i * step;
    if (x > w) break;
    // The newest bar eases in instead of popping.
    const age = elapsed - (i + 1) * m.chunkSeconds;
    const grow = Math.min(1, Math.max(0.2, 1 + age / 0.12));
    const a = amp(m.peaks[i]) * grow;
    path.roundRect(x, mid - a, bar, a * 2, 1);
  }
  g.fillStyle = C.wave;
  g.fill(path);

  const head = Math.min(w - 6, offset + elapsed * pps);
  g.fillStyle = C.rec;
  g.fillRect(head, 2, 2, h - 4);
}
