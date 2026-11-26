import { useEffect, useMemo, useRef, useState } from "react";
import type { TimeRange } from "../lib/useTranscriber";
import type { Cue } from "../lib/cues";
import { clock } from "../lib/format";
import type { LiveMeter } from "../render/aura";
import { PEAK_STEP } from "../worker/protocol";
import { useTheme } from "../lib/theme";

/** The timeline box; on phones it takes its own full-width row in the transport. */
export const TIMELINE =
  "relative my-2 ml-2 flex-1 touch-none self-stretch rounded-md border border-line-soft bg-well max-[860px]:-order-1 max-[860px]:m-0 max-[860px]:h-16 max-[860px]:flex-[1_0_100%]";

/**
 * Editor timeline drawn on one canvas at display refresh rate.
 *
 * - File: the whole recording. The waveform is there from the start (read
 *   when the file opens, see useWaveform), faint where nothing is
 *   transcribed yet; the transcribed part takes its colour behind a softly
 *   animated frontier. Caption blocks sit underneath; the playhead reads the
 *   media clock every frame.
 * - Recording: a voice-memo strip fed straight from the microphone meter.
 *   Bars enter on the right and, once the strip is full, scroll left.
 *
 * With a trim, the timeline spans only the trimmed part (times stay the
 * file's: only the scale changes). While the trim is being edited
 * (`onRange`) it spans the whole file again, so the ends can move anywhere:
 * the range is tinted, what is outside it dimmed, and two handles move its
 * ends; dragging a handle shows that moment in the player.
 *
 * Jump cuts are dimmed like what is outside the trim, a thin line at each.
 *
 * Nothing is drawn while nothing changes.
 */
export function Timeline({
  peaks,
  duration,
  decoded,
  doneFrom = 0,
  time,
  media,
  cues,
  live,
  onSeek,
  range = null,
  onRange,
  cuts = NO_CUTS,
  onCueTime,
  shots = NO_SHOTS,
}: {
  peaks: Float32Array;
  duration: number;
  /** Transcribed from `doneFrom` up to here (the frontier); `decoded` ≤ `doneFrom` for nothing yet. */
  decoded: number;
  doneFrom?: number;
  /** Fallback clock when there is no media element. */
  time: number;
  media: HTMLMediaElement | null;
  cues: Cue[];
  /** Microphone meter while recording. */
  live: LiveMeter | null;
  onSeek: (t: number) => void;
  /** The trim; null for the whole file. */
  range?: TimeRange | null;
  /** Editing the trim: shows the handles. null is the whole file again. */
  onRange?: (r: TimeRange | null) => void;
  /** Stretches the jump cut takes out, in file time. */
  cuts?: TimeRange[];
  /** Caption blocks can be dragged (edges or body); called once on release with the old and new times. */
  onCueTime?: (from: CueSpan, to: CueSpan) => void;
  /** Shot changes found in the video, file seconds: a tick at each. */
  shots?: number[];
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // The caption block being dragged: read by the draw loop, so it is drawn at its preview position.
  const drag = useRef<CueDrag | null>(null);
  // Bumped on every preview change so the loop redraws.
  const dragVersion = useRef(0);
  const total = Math.max(duration, decoded, peaks.length * PEAK_STEP, 1);
  // The span the timeline covers: the trim once it is kept, the whole file while it is edited (or with none).
  const [b0, b1] = spanOf(range, !!onRange, total);
  // Zoomed in (Ctrl/⌘ + wheel): the part of that span shown; null shows all of it.
  const [zoomed, setZoomed] = useState<[number, number] | null>(null);
  const [v0, v1] = zoomed && !onRange ? clampView(zoomed, b0, b1) : [b0, b1];
  // A new span (a trim kept or edited, another file) starts unzoomed.
  useEffect(() => setZoomed(null), [b0, b1]);
  // While zoomed and playing, the view pages along with the playhead.
  useEffect(() => {
    if (!zoomed || !media) return;
    let raf = 0;
    const follow = () => {
      raf = requestAnimationFrame(follow);
      if (media.paused || drag.current) return;
      const t = media.currentTime;
      const [a, b] = clampView(zoomed, b0, b1);
      if (t > b || t < a) {
        const len = b - a;
        setZoomed(clampView([t - len * 0.1, t + len * 0.9], b0, b1));
      }
    };
    raf = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(raf);
  }, [zoomed, media, b0, b1]);
  // Ctrl/⌘ + wheel zooms around the pointer; the wheel alone pans while zoomed. Not passive, so the page does not zoom or scroll.
  const box = useRef<HTMLDivElement>(null);
  // The trim handles are placed on the whole file, so there is no zooming while the trim is edited.
  const viewRef = useRef({ v0, v1, b0, b1, off: !!live || !!onRange });
  viewRef.current = { v0, v1, b0, b1, off: !!live || !!onRange };
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const { v0, v1, b0, b1, off } = viewRef.current;
      if (off) return;
      const r = el.getBoundingClientRect();
      const span = v1 - v0;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const at = v0 + ((e.clientX - r.left) / r.width) * span;
        const len = Math.min(b1 - b0, Math.max(MIN_VIEW, span * Math.exp(e.deltaY * 0.002)));
        if (len >= b1 - b0 - 1e-6) return setZoomed(null);
        const k = (at - v0) / span;
        setZoomed(clampView([at - k * len, at - k * len + len], b0, b1));
      } else if (span < b1 - b0 - 1e-6) {
        e.preventDefault();
        const d = ((Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / r.width) * span;
        setZoomed(clampView([v0 + d, v1 + d], b0, b1));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Latest props for the animation loop, which never restarts.
  const editing = !!onRange;
  // Counts the cut lists seen, so a new one redraws without comparing them.
  const cutsSeen = useRef(0);
  const cutsVersion = useMemo(() => ++cutsSeen.current, [cuts]);
  const props = useRef({ peaks, total, decoded, doneFrom, time, media, cues, live, range, editing, cuts, cutsVersion, shots, zoomed: [v0, v1] as [number, number] | null });
  props.current = { peaks, total, decoded, doneFrom, time, media, cues, live, range, editing, cuts, cutsVersion, shots, zoomed: zoomed ? [v0, v1] : null };
  // The colours are read once per theme.
  const theme = useTheme();

  useEffect(() => {
    const c = canvas.current!;
    const g = c.getContext("2d")!;
    const css = getComputedStyle(c);
    const color = (n: string) => css.getPropertyValue(n).trim();
    const C = {
      wave: color("--wave"),
      played: color("--wave-played"),
      pending: color("--wave-pending"),
      pendingPlayed: color("--wave-pending-played"),
      trim: color("--firuze"),
      empty: color("--line"),
      cue: color("--raised"),
      cueOn: color("--cini"),
      rec: color("--mercan"),
      dim: color("--dim"),
      playhead: color("--playhead"),
    };
    let raf = 0;
    let shown = props.current.decoded; // animated frontier
    let lastKey = "";
    // The span shown, eased when the trim is kept or edited again; set at once otherwise
    // (a file opening, its length becoming known).
    let view: [number, number] | null = null;
    let zoom: { from: [number, number]; to: [number, number]; at: number } | null = null;
    let lastMode = "";
    let lastTotal = 0;
    const still = matchMedia("(prefers-reduced-motion: reduce)");

    const draw = () => {
      raf = requestAnimationFrame(draw);
      const p = props.current;
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = c.clientHeight;
      if (!w || !h) return;

      shown += (p.decoded - shown) * 0.12;
      if (Math.abs(p.decoded - shown) < 0.005) shown = p.decoded;
      const t = p.media && !p.live ? p.media.currentTime : p.time;
      const now = performance.now();

      const target = p.zoomed ?? spanOf(p.range, p.editing, p.total);
      const mode = `${p.editing}|${p.range?.start}|${p.range?.end}`;
      if (!view || p.total !== lastTotal || still.matches) zoom = null;
      else if (mode !== lastMode && (view[0] !== target[0] || view[1] !== target[1])) {
        zoom = { from: view, to: target, at: now };
      }
      lastMode = mode;
      lastTotal = p.total;
      if (zoom) {
        const k = Math.min(1, (now - zoom.at) / ZOOM_MS);
        const e = 1 - Math.pow(1 - k, 3);
        view = [zoom.from[0] + (zoom.to[0] - zoom.from[0]) * e, zoom.from[1] + (zoom.to[1] - zoom.from[1]) * e];
        if (k >= 1) zoom = null;
      } else view = target;

      const dg = drag.current;
      const key = p.live
        ? `live${now}`
        : `${dragVersion.current}|${w}x${h}|${dpr}|${shown}|${p.doneFrom}|${t}|${p.peaks.length}|${p.total}|${p.cues.length}|${p.range?.start}|${p.range?.end}|${p.editing}|${view[0]}|${view[1]}|${p.cutsVersion}|${p.shots.length}`;
      if (key === lastKey) return;
      lastKey = key;

      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);

      const waveH = h - 14;
      const mid = 4 + waveH / 2;
      const bar = 2;
      const step = 3;
      const amp = (peak: number) => Math.max(1, Math.min(1, Math.sqrt(peak)) * (waveH / 2 - 2));
      const drawBar = (x: number, a: number) => {
        g.beginPath();
        g.roundRect(x, mid - a, bar, a * 2, 1);
        g.fill();
      };

      if (p.live) {
        // Voice-memo strip: 0.1 s per bar, newest on the right.
        const m = p.live;
        const elapsed = (now - m.startedAt) / 1000;
        const pps = step / m.chunkSeconds;
        const offset = Math.min(0, w - 8 - elapsed * pps);
        g.fillStyle = C.wave;
        const first = Math.max(0, Math.floor(-offset / step) - 1);
        for (let i = first; i < m.peaks.length; i++) {
          const x = offset + i * step;
          if (x > w) break;
          // The newest bar eases in instead of popping.
          const age = elapsed - (i + 1) * m.chunkSeconds;
          const grow = Math.min(1, Math.max(0.2, 1 + age / 0.12));
          drawBar(x, amp(m.peaks[i]) * grow);
        }
        const head = Math.min(w - 6, offset + elapsed * pps);
        g.fillStyle = C.rec;
        g.fillRect(head, 2, 2, h - 4);
        return;
      }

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
      const known = p.peaks.length * PEAK_STEP;
      for (let x = 0; x < w; x += step) {
        const t0 = v0 + (x / w) * span;
        const t1 = v0 + ((x + step) / w) * span;
        // Not read yet (nor transcribed): a flat line.
        if (t0 >= known) {
          g.fillStyle = C.empty;
          g.fillRect(x, mid - 0.5, bar, 1);
          continue;
        }
        let pk = 0;
        for (let k = Math.floor(t0 / PEAK_STEP); k < Math.ceil(t1 / PEAK_STEP) && k < p.peaks.length; k++) {
          pk = Math.max(pk, p.peaks[k]);
        }
        const done = t1 > p.doneFrom && t0 < shown;
        const played = x < playX;
        g.fillStyle = done ? (played ? C.played : C.wave) : played ? C.pendingPlayed : C.pending;
        drawBar(x, Math.max(1, amp(pk)));
      }

      // Caption blocks.
      for (const cue of p.cues) {
        const moving = !!dg && cue.start === dg.from.start && cue.end === dg.from.end;
        const cs = moving ? dg!.to.start : cue.start;
        const ce = moving ? dg!.to.end : cue.end;
        if (ce < v0 || cs > v1) continue;
        const x0 = X(cs);
        const x1 = Math.max(x0 + 2, X(ce));
        g.fillStyle = moving || (t >= cs && t <= ce + 0.3) ? C.cueOn : C.cue;
        g.beginPath();
        g.roundRect(x0, h - 8, x1 - x0, 5, 2);
        g.fill();
      }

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

      if (t > 0 || p.media) {
        // Outside the span shown (a word outside the trim was clicked, say): held at the edge, faint.
        const outside = t < v0 - 0.01 || t > v1 + 0.01;
        g.globalAlpha = outside ? 0.4 : 1;
        g.fillStyle = C.playhead;
        g.fillRect(Math.min(w - 2, Math.max(0, playX - 1)), 0, 2, h);
        g.globalAlpha = 1;
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [theme]);

  const seekAt = (clientX: number) => {
    if (live) return;
    const r = canvas.current!.getBoundingClientRect();
    onSeek(v0 + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (v1 - v0));
  };

  const dragOn = !!onCueTime && !live && !editing;
  /** What lies under the pointer: a caption block's edge or body (the strip at the bottom), else null. */
  const hitCue = (e: React.PointerEvent<HTMLElement>): { cue: Cue; mode: DragMode } | null => {
    if (!dragOn) return null;
    const r = canvas.current!.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (y < r.height - 12 || y > r.height) return null;
    const x = e.clientX - r.left;
    const X = (s: number) => ((s - v0) / (v1 - v0)) * r.width;
    let body: Cue | null = null;
    for (const cue of cues) {
      if (cue.end < v0 || cue.start > v1) continue;
      const x0 = X(cue.start);
      const x1 = Math.max(x0 + 2, X(cue.end));
      const d0 = Math.abs(x - x0);
      const d1 = Math.abs(x - x1);
      if (x1 - x0 >= 14) {
        if (Math.min(d0, d1) <= EDGE_PX) return { cue, mode: d0 <= d1 ? "start" : "end" };
      } else if (x < x0 && x0 - x <= EDGE_PX) return { cue, mode: "start" };
      // A block too narrow for edges inside it is taken by its edges just outside it, and moved from inside.
      else if (x > x1 && x - x1 <= EDGE_PX) return { cue, mode: "end" };
      if (!body && x >= x0 && x <= x1) body = cue;
    }
    return body ? { cue: body, mode: "move" } : null;
  };
  const setCursor = (el: HTMLElement, hit: { mode: DragMode } | null) => {
    el.style.cursor = drag.current
      ? drag.current.mode === "move"
        ? "grabbing"
        : "ew-resize"
      : !hit
        ? ""
        : hit.mode === "move"
          ? "grab"
          : "ew-resize";
  };
  const dragTo = (clientX: number) => {
    const d = drag.current!;
    const r = canvas.current!.getBoundingClientRect();
    const dt = ((clientX - d.x0) / r.width) * (v1 - v0);
    const { start, end } = d.from;
    let s = start;
    let e = end;
    if (d.mode === "start") s = Math.max(0, Math.min(start + dt, end - MIN_CUE));
    else if (d.mode === "end") e = Math.max(end + dt, start + MIN_CUE);
    else {
      const k = Math.max(dt, -start);
      s = start + k;
      e = end + k;
    }
    if (s !== d.to.start || e !== d.to.end) {
      d.to = { start: s, end: e };
      dragVersion.current++;
    }
  };
  const endDrag = () => {
    drag.current = null;
    dragVersion.current++;
  };

  return (
    <div
      ref={box}
      className={`${TIMELINE} ${live ? "cursor-default" : ""}`}
      title={live ? undefined : zoomed ? "Ctrl/⌘ + tekerlek: yakınlaştır · tekerlek: kaydır · 0: hepsini göster" : "Ctrl/⌘ + tekerlek ile yakınlaştır"}
      role="slider"
      tabIndex={live ? -1 : 0}
      aria-label="Zaman çizelgesi"
      aria-valuemin={Math.round(v0)}
      aria-valuemax={Math.round(v1)}
      aria-valuenow={Math.round(time)}
      aria-valuetext={clock(time)}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const hit = hitCue(e);
        if (hit) {
          const from = { start: hit.cue.start, end: hit.cue.end };
          drag.current = { from, to: { ...from }, mode: hit.mode, x0: e.clientX };
          dragVersion.current++;
          setCursor(e.currentTarget, null);
          return;
        }
        seekAt(e.clientX);
      }}
      onPointerMove={(e) => {
        if (drag.current) dragTo(e.clientX);
        else if (e.buttons === 1) seekAt(e.clientX);
        else setCursor(e.currentTarget, hitCue(e));
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d) return;
        dragTo(e.clientX);
        endDrag();
        if (Math.abs(d.to.start - d.from.start) >= 0.01 || Math.abs(d.to.end - d.from.end) >= 0.01) {
          onCueTime?.(d.from, d.to);
        } else seekAt(e.clientX); // a plain click still seeks
        setCursor(e.currentTarget, hitCue(e));
      }}
      onPointerCancel={endDrag}
      onKeyDown={(e) => {
        if (drag.current && e.key === "Escape") {
          endDrag();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (live) return;
        if (e.key === "0" && zoomed) {
          setZoomed(null);
          e.preventDefault();
          return;
        }
        if (e.key === "ArrowRight") onSeek(Math.min(v1, time + 5));
        else if (e.key === "ArrowLeft") onSeek(Math.max(v0, time - 5));
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <canvas ref={canvas} className="block size-full" />
      {onRange && !live && total > 1 && (
        <TrimHandles total={total} range={range} onRange={onRange} onSeek={onSeek} />
      )}
    </div>
  );
}

/**
 * The file times at the timeline's two ends: the kept trim, or the whole file
 * while the trim is edited (the handles need room to move) or when there is none.
 */
function spanOf(range: TimeRange | null, editing: boolean, total: number): [number, number] {
  if (!range || editing) return [0, total];
  const a = Math.max(0, Math.min(range.start, total));
  const b = Math.min(total, range.end);
  // A trim always has length; this only guards against a range past the end of what is known.
  return b - a > 0.05 ? [a, b] : [0, total];
}

const NO_CUTS: TimeRange[] = [];
const NO_SHOTS: number[] = [];

/** Shortest span the timeline zooms in to, seconds. */
const MIN_VIEW = 2;

/** A zoomed view kept inside [b0, b1], its length kept. */
function clampView([a, b]: [number, number], b0: number, b1: number): [number, number] {
  const len = Math.min(b - a, b1 - b0);
  const s = Math.max(b0, Math.min(a, b1 - len));
  return [s, s + len];
}

/** A caption block's times, file seconds. */
type CueSpan = { start: number; end: number };
type DragMode = "start" | "end" | "move";
type CueDrag = { from: CueSpan; to: CueSpan; mode: DragMode; x0: number };

/** Grab zone at a caption block's edges, CSS px; shortest block while dragged, seconds. */
const EDGE_PX = 6;
const MIN_CUE = 0.05;

/** How long the timeline takes to zoom to the trim and back, ms. */
const ZOOM_MS = 260;

/** Shortest trim, in seconds. */
const MIN_TRIM = 0.5;

/** The trim's two ends over the timeline: drag them (or use the arrow keys on them). */
function TrimHandles({
  total,
  range,
  onRange,
  onSeek,
}: {
  total: number;
  range: TimeRange | null;
  onRange: (r: TimeRange | null) => void;
  onSeek: (t: number) => void;
}) {
  const start = range?.start ?? 0;
  const end = range?.end ?? total;
  /**
   * Stays a range while dragged, even across the whole file: turning into "no
   * trim" there changed the controls beside the timeline, which resized it
   * under the pointer and flipped the range back and forth. Whether it is the
   * whole file is settled when the trim is kept.
   */
  const set = (s: number, e: number) => {
    const a = Math.max(0, Math.min(s, total - MIN_TRIM));
    const b = Math.min(total, Math.max(e, a + MIN_TRIM));
    onRange({ start: a, end: b });
  };
  const at = (el: HTMLElement, clientX: number) => {
    const r = el.parentElement!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * total;
  };
  const handle = (which: "start" | "end") => {
    const value = which === "start" ? start : end;
    const move = (t: number) => {
      if (which === "start") set(Math.min(t, end - MIN_TRIM), end);
      else set(start, Math.max(t, start + MIN_TRIM));
      onSeek(Math.max(0, Math.min(total, t)));
    };
    return (
      <span
        key={which}
        role="slider"
        tabIndex={0}
        aria-label={which === "start" ? "Kesme başlangıcı" : "Kesme sonu"}
        aria-valuemin={0}
        aria-valuemax={Math.round(total)}
        aria-valuenow={Math.round(value)}
        aria-valuetext={clock(value)}
        title={`${which === "start" ? "Başlangıç" : "Bitiş"} ${clock(value)} · sürükle ya da oynatırken ${which === "start" ? "I" : "O"}`}
        className="absolute top-0 bottom-0 z-1 grid w-4 -translate-x-1/2 cursor-ew-resize touch-none place-items-center outline-none focus-visible:[&>span]:ring-2 focus-visible:[&>span]:ring-fg-strong [@media(pointer:coarse)]:w-6"
        style={{ left: `${(value / total) * 100}%` }}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => e.buttons === 1 && move(at(e.currentTarget, e.clientX))}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 1 : 0.1;
          if (e.key === "ArrowLeft") move(value - step);
          else if (e.key === "ArrowRight") move(value + step);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {/* A grip with two lines, as in Apple's trim handles. */}
        <span
          className={`flex h-full w-3 items-center justify-center gap-[2px] bg-firuze shadow-[0_0_4px_rgba(0,0,0,0.5)] ${
            which === "start" ? "rounded-l-[4px]" : "rounded-r-[4px]"
          }`}
        >
          <span className="h-[38%] w-px rounded-full bg-black/45" />
          <span className="h-[38%] w-px rounded-full bg-black/45" />
        </span>
      </span>
    );
  };
  return (
    <>
      {handle("start")}
      {handle("end")}
    </>
  );
}
