import { useEffect, useMemo, useRef, useState } from "react";
import type { TimeRange } from "../lib/useTranscriber";
import type { Cue } from "../lib/cues";
import { clock } from "../lib/format";
import type { LiveMeter } from "../render/aura";
import { quietNear } from "../lib/timelineEdit";
import { PEAK_STEP } from "../worker/protocol";
import { useTheme } from "../lib/theme";
import {
  activeCuesKey,
  EDGE_PX,
  maxCueDuration,
  MIN_CUE,
  MOVE_PX,
  paintLiveMeter,
  paintStatic,
  readTimelineColors,
  sameSpan,
  visibleCueBounds,
  ZOOM_MS,
  type CueDrag,
  type CueSpan,
  type DragMode,
} from "./timeline/paint";
import { TrimHandles } from "./timeline/TrimHandles";
import { clampView, spanOf, useTimelineZoom } from "./timeline/useTimelineZoom";
import { T } from "../i18n";

/** The timeline box; on phones it takes its own full-width row in the transport. */
export const TIMELINE =
  "group/tl relative my-2 ml-2 flex-1 touch-none self-stretch rounded-md border border-line-soft bg-well max-[860px]:-order-1 max-[860px]:m-0 max-[860px]:h-16 max-[860px]:flex-[1_0_100%]";

const NO_CUTS: TimeRange[] = [];
const NO_SHOTS: number[] = [];

/**
 * Editor timeline drawn on one canvas, painted on demand and animated at
 * display refresh rate only while playing, recording, or easing.
 */
export function Timeline({
  peaks,
  duration,
  decoded,
  doneFrom = 0,
  time,
  subscribeTime,
  getTime,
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
  /** Optional external playback time subscription (avoids re-rendering App on every tick). */
  subscribeTime?: (cb: () => void) => () => void;
  /** Optional live time getter paired with `subscribeTime`. */
  getTime?: () => number;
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
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<CueDrag | null>(null);
  const pan = useRef<{ x0: number; v0: number; v1: number; moved: boolean; button: number } | null>(null);
  const barDrag = useRef<{ x0: number; start: number } | null>(null);
  const suppressContext = useRef(false);
  const interacting = useRef(false);
  const dragVersion = useRef(0);
  const scheduleDrawRef = useRef<() => void>(() => {});
  const total = Math.max(duration, decoded, peaks.length * PEAK_STEP, 1);
  const editing = !!onRange;

  const { b0, b1, v0, v1, zoomed, setZoomed, canZoom, zoomRatio, zoomBy, panBy, panTo, resetZoom } = useTimelineZoom({
    box,
    range,
    editing,
    total,
    live: !!live,
    media,
    draggingRef: interacting,
  });

  const maxCueDur = useMemo(() => maxCueDuration(cues), [cues]);

  // The caption clicked on the timeline, by its times: its edges come first when captions touch, and it is drawn marked.
  const [selected, setSelected] = useState<CueSpan | null>(null);
  const selectedCue = useMemo(
    () =>
      selected
        ? (cues.find((c) => sameSpan(c, selected)) ??
          cues.find((c) => Math.abs(c.start - selected.start) < 0.05 && Math.abs(c.end - selected.end) < 0.05) ??
          null)
        : null,
    [cues, selected],
  );
  const selectedIdx = useMemo(() => (selectedCue ? cues.indexOf(selectedCue) : -1), [cues, selectedCue]);

  const props = useRef({
    peaks,
    total,
    decoded,
    doneFrom,
    time,
    getTime,
    media,
    cues,
    maxCueDur,
    live,
    range,
    editing,
    cuts,
    shots,
    selectedCue,
    selectedIdx,
    zoomed: zoomed ? ([v0, v1] as [number, number]) : null,
  });
  props.current = {
    peaks,
    total,
    decoded,
    doneFrom,
    time,
    getTime,
    media,
    cues,
    maxCueDur,
    live,
    range,
    editing,
    cuts,
    shots,
    selectedCue,
    selectedIdx,
    zoomed: zoomed ? [v0, v1] : null,
  };

  const theme = useTheme();

  useEffect(() => {
    const c = canvas.current!;
    const g = c.getContext("2d")!;
    const { colors: C, font } = readTimelineColors(c);
    let raf = 0;
    let lastAnimDraw = 0;
    let shown = props.current.decoded; // animated frontier
    let lastKey = "";
    let lastLayerKey = "";
    let lastCuesRef: Cue[] | null = null;
    let lastCutsRef: TimeRange[] | null = null;
    let lastPeaksRef: Float32Array | null = null;
    let lastShotsRef: number[] | null = null;
    let cuesGen = 0;
    let cutsGen = 0;
    let peaksGen = 0;
    let shotsGen = 0;
    let view: [number, number] | null = null;
    let zoom: { from: [number, number]; to: [number, number]; at: number } | null = null;
    let lastMode = "";
    let lastTotal = 0;
    const still = matchMedia("(prefers-reduced-motion: reduce)");

    // Two cached timeline layers (unplayed & played waveform colours) so playback only composites + draws the playhead.
    const layer = new OffscreenCanvas(1, 1);
    const lg = layer.getContext("2d")!;
    const playedLayer = new OffscreenCanvas(1, 1);
    const pg = playedLayer.getContext("2d")!;

    const draw = () => {
      raf = 0;
      if (document.hidden) return;
      const p = props.current;
      const playingNow = !!p.media && !p.media.paused && !p.media.ended;
      const nowWall = performance.now();
      // Cap playback-only timeline repaints to ~30 fps; seeks/drags/zooms draw immediately.
      if (playingNow && !p.live && !drag.current && zoom === null && nowWall - lastAnimDraw < 32) {
        raf = requestAnimationFrame(draw);
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = c.clientWidth;
      const h = c.clientHeight;
      if (!w || !h) return;

      shown += (p.decoded - shown) * 0.12;
      if (Math.abs(p.decoded - shown) < 0.005) shown = p.decoded;
      const animatingFrontier = Math.abs(p.decoded - shown) >= 0.005;
      const t = p.media && !p.live ? p.media.currentTime : (p.getTime?.() ?? p.time);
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

      const cw = Math.round(w * dpr);
      const ch = Math.round(h * dpr);
      if (c.width !== cw || c.height !== ch) {
        c.width = cw;
        c.height = ch;
      }

      if (p.live) {
        paintLiveMeter(g, p.live, w, h, dpr, now, C);
        raf = requestAnimationFrame(draw);
        return;
      }

      if (p.cues !== lastCuesRef) {
        lastCuesRef = p.cues;
        cuesGen++;
      }
      if (p.cuts !== lastCutsRef) {
        lastCutsRef = p.cuts;
        cutsGen++;
      }
      if (p.peaks !== lastPeaksRef) {
        lastPeaksRef = p.peaks;
        peaksGen++;
      }
      if (p.shots !== lastShotsRef) {
        lastShotsRef = p.shots;
        shotsGen++;
      }

      const dg = drag.current;
      const [v0, v1] = view;
      const playX = ((t - v0) / (v1 - v0)) * w;
      const on = dg ? "" : activeCuesKey(p.cues, p.maxCueDur, t);
      const layerKey = `${dragVersion.current}|${w}x${h}|${dpr}|${shown}|${p.doneFrom}|${on}|${peaksGen}|${p.peaks.length}|${p.total}|${cuesGen}|${p.range?.start}|${p.range?.end}|${p.editing}|${v0}|${v1}|${cutsGen}|${shotsGen}|${p.selectedIdx}`;
      const key = `${layerKey}|${Math.round(playX * dpr)}|${!!p.media}`;

      if (key !== lastKey) {
        lastKey = key;
        if (playingNow) lastAnimDraw = nowWall;
        if (layerKey !== lastLayerKey) {
          lastLayerKey = layerKey;
          if (layer.width !== cw || layer.height !== ch) {
            layer.width = cw;
            layer.height = ch;
            playedLayer.width = cw;
            playedLayer.height = ch;
          }
          lg.setTransform(dpr, 0, 0, dpr, 0, 0);
          lg.clearRect(0, 0, w, h);
          paintStatic(lg, p, w, h, t, [v0, v1], dg, C, font, shown, "none");
          pg.setTransform(dpr, 0, 0, dpr, 0, 0);
          pg.clearRect(0, 0, w, h);
          paintStatic(pg, p, w, h, t, [v0, v1], dg, C, font, shown, "all");
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, cw, ch);
        const split = Math.min(cw, Math.max(0, Math.round(playX * dpr)));
        if (split > 0) g.drawImage(playedLayer, 0, 0, split, ch, 0, 0, split, ch);
        if (split < cw) g.drawImage(layer, split, 0, cw - split, ch, split, 0, cw - split, ch);
        g.setTransform(dpr, 0, 0, dpr, 0, 0);

        if (t > 0 || p.media) {
          const outside = t < v0 - 0.01 || t > v1 + 0.01;
          g.globalAlpha = outside ? 0.4 : 1;
          g.fillStyle = C.playhead;
          g.fillRect(Math.min(w - 2, Math.max(0, playX - 1)), 0, 2, h);
          g.globalAlpha = 1;
        }
      }

      // Continue rAF only while actively playing or animating (zero idle 60fps loop).
      const playing = !!p.media && !p.media.paused && !p.media.ended;
      if (!document.hidden && (playing || animatingFrontier || zoom !== null)) {
        raf = requestAnimationFrame(draw);
      }
    };

    const schedule = () => {
      if (!raf && !document.hidden) raf = requestAnimationFrame(draw);
    };
    const onVisibility = () => {
      if (!document.hidden) schedule();
    };
    scheduleDrawRef.current = schedule;
    schedule();

    const ro = new ResizeObserver(schedule);
    ro.observe(c);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      scheduleDrawRef.current = () => {};
      // Promptly release OffscreenCanvas GPU/RAM backing stores on unmount or theme switch.
      layer.width = 0;
      layer.height = 0;
      playedLayer.width = 0;
      playedLayer.height = 0;
    };
  }, [theme]);

  // Trigger a redraw when visual props change.
  useEffect(() => {
    scheduleDrawRef.current();
  }, [peaks, total, decoded, doneFrom, time, media, cues, live, range, editing, cuts, shots, selectedIdx, v0, v1]);

  // Wake the demand-driven loop on media playback/seek events.
  useEffect(() => {
    if (!media) return;
    const wake = () => scheduleDrawRef.current();
    media.addEventListener("play", wake);
    media.addEventListener("pause", wake);
    media.addEventListener("ended", wake);
    media.addEventListener("seeked", wake);
    media.addEventListener("timeupdate", wake);
    media.addEventListener("loadedmetadata", wake);
    return () => {
      media.removeEventListener("play", wake);
      media.removeEventListener("pause", wake);
      media.removeEventListener("ended", wake);
      media.removeEventListener("seeked", wake);
      media.removeEventListener("timeupdate", wake);
      media.removeEventListener("loadedmetadata", wake);
    };
  }, [media]);

  // Wake on external time ticks if subscribed (e.g. Wave 2 decoupled clock).
  useEffect(() => {
    if (!subscribeTime) return;
    return subscribeTime(() => scheduleDrawRef.current());
  }, [subscribeTime]);

  const currentTime = () => (media && !live ? media.currentTime : (getTime?.() ?? time));

  const seekAt = (clientX: number) => {
    if (live) return;
    const r = canvas.current!.getBoundingClientRect();
    onSeek(v0 + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (v1 - v0));
    scheduleDrawRef.current();
  };

  const dragOn = !!onCueTime && !live && !editing;
  const cueX = (cue: Cue, width: number): [number, number] => {
    const x0 = ((cue.start - v0) / (v1 - v0)) * width;
    return [x0, Math.max(x0 + 2, ((cue.end - v0) / (v1 - v0)) * width)];
  };

  const cueAt = (clientX: number): Cue | null => {
    const r = canvas.current!.getBoundingClientRect();
    const x = clientX - r.left;
    let found: Cue | null = null;
    const [from, to] = visibleCueBounds(cues, maxCueDur, v0, v1);
    for (let i = from; i < to; i++) {
      const cue = cues[i];
      if (cue.end < v0 || cue.start > v1) continue;
      const [x0, x1] = cueX(cue, r.width);
      if (x >= x0 && x <= x1 && (!found || x > x0)) found = cue;
    }
    return found;
  };

  const hitCue = (e: React.PointerEvent<HTMLElement>): { cue: Cue; mode: DragMode } | null => {
    if (!dragOn) return null;
    const r = canvas.current!.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (y < 0 || y > r.height) return null;
    const x = e.clientX - r.left;
    const edges: { cue: Cue; mode: "start" | "end"; d: number; inside: boolean }[] = [];
    let body: Cue | null = null;
    const [from, to] = visibleCueBounds(cues, maxCueDur, v0, v1);
    for (let i = from; i < to; i++) {
      const cue = cues[i];
      if (cue.end < v0 || cue.start > v1) continue;
      const [x0, x1] = cueX(cue, r.width);
      const narrow = x1 - x0 < 14;
      const d0 = x - x0;
      const d1 = x - x1;
      const inside = x > x0 && x < x1;
      if (narrow ? d0 < 0 && -d0 <= EDGE_PX : Math.abs(d0) <= EDGE_PX)
        edges.push({ cue, mode: "start", d: Math.abs(d0), inside });
      if (narrow ? d1 > 0 && d1 <= EDGE_PX : Math.abs(d1) <= EDGE_PX)
        edges.push({ cue, mode: "end", d: Math.abs(d1), inside });
      if (!body && x >= x0 && x <= x1) body = cue;
    }
    if (edges.length) {
      const pick =
        edges.find((h) => h.cue === selectedCue) ??
        edges.find((h) => h.inside) ??
        edges.reduce((a, b) => (b.d < a.d ? b : a));
      return { cue: pick.cue, mode: pick.mode };
    }
    return body ? { cue: body, mode: "move" } : null;
  };

  const pressX = useRef<number | null>(null);
  const edgePanRaf = useRef(0);
  const edgePointer = useRef<{ clientX: number; altKey: boolean } | null>(null);
  const stopEdgePan = () => {
    if (edgePanRaf.current) {
      cancelAnimationFrame(edgePanRaf.current);
      edgePanRaf.current = 0;
    }
    edgePointer.current = null;
  };
  useEffect(() => stopEdgePan, []);

  const setCursor = (el: HTMLElement, hit: { mode: DragMode } | null) => {
    el.style.cursor = pan.current
      ? "grabbing"
      : drag.current
        ? drag.current.mode === "move"
          ? "grabbing"
          : "ew-resize"
        : !hit
          ? ""
          : hit.mode === "move"
            ? "grab"
            : "ew-resize";
  };

  // A dragged edge settles on the quietest point near it, unless Alt is held.
  const dragTo = (clientX: number, free: boolean) => {
    const d = drag.current!;
    const r = canvas.current!.getBoundingClientRect();
    if (d.mode === "move" && !d.moved && Math.abs(clientX - d.x0) < MOVE_PX) return;
    d.moved = true;
    const dt = ((clientX - d.x0) / r.width) * (v1 - v0);
    const { start, end } = d.from;
    let s = start;
    let e = end;
    // Not before the pointer has really moved: a click on an edge leaves the caption as it is.
    const snap = !free && Math.abs(clientX - d.x0) >= MOVE_PX;
    if (d.mode === "start") {
      const at = snap ? quietNear(start + dt, peaks) : start + dt;
      s = Math.max(0, Math.min(at, end - MIN_CUE));
    } else if (d.mode === "end") {
      const at = snap ? quietNear(end + dt, peaks) : end + dt;
      e = Math.max(at, start + MIN_CUE);
    } else {
      const k = Math.max(dt, -start);
      s = start + k;
      e = end + k;
    }
    if (s !== d.to.start || e !== d.to.end) {
      d.to = { start: s, end: e };
      dragVersion.current++;
      scheduleDrawRef.current();
    }
  };

  const endDrag = (el?: HTMLElement) => {
    drag.current = null;
    pan.current = null;
    pressX.current = null;
    interacting.current = false;
    stopEdgePan();
    dragVersion.current++;
    if (el) el.style.cursor = "";
    scheduleDrawRef.current();
  };

  // Auto-pan smoothly when dragging a cue or scrubbing near the left/right edges while zoomed.
  const updateEdgePan = (clientX: number, altKey: boolean) => {
    if (!zoomed || live || editing) {
      stopEdgePan();
      return;
    }
    const r = canvas.current?.getBoundingClientRect();
    if (!r || !r.width) return;
    const EDGE = 28;
    const x = clientX - r.left;
    const dir = x < EDGE ? -((EDGE - Math.max(0, x)) / EDGE) : x > r.width - EDGE ? (Math.min(r.width, x) - (r.width - EDGE)) / EDGE : 0;
    if (!dir) {
      stopEdgePan();
      return;
    }
    edgePointer.current = { clientX, altKey };
    if (edgePanRaf.current) return;
    let lastTs = performance.now();
    const step = (now: number) => {
      edgePanRaf.current = 0;
      const ptr = edgePointer.current;
      if (!ptr || (!drag.current && pressX.current === null)) return;
      const rect = canvas.current?.getBoundingClientRect();
      if (!rect || !rect.width) return;
      const px = ptr.clientX - rect.left;
      const strength =
        px < EDGE
          ? -((EDGE - Math.max(0, px)) / EDGE)
          : px > rect.width - EDGE
            ? (Math.min(rect.width, px) - (rect.width - EDGE)) / EDGE
            : 0;
      if (!strength) return;
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;
      const cur = props.current.zoomed;
      if (!cur) return;
      const span = cur[1] - cur[0];
      panBy(strength * span * 0.9 * dt);
      if (drag.current) dragTo(ptr.clientX, ptr.altKey);
      else seekAt(ptr.clientX);
      edgePanRaf.current = requestAnimationFrame(step);
    };
    edgePanRaf.current = requestAnimationFrame(step);
  };

  const fullSpan = Math.max(0.001, b1 - b0);
  const thumbLeftPct = ((v0 - b0) / fullSpan) * 100;
  const thumbWidthPct = Math.max(5, ((v1 - v0) / fullSpan) * 100);
  const clampedThumbLeftPct = Math.min(100 - thumbWidthPct, Math.max(0, thumbLeftPct));
  const ariaTime = getTime?.() ?? time;

  return (
    <div
      ref={box}
      className={`${TIMELINE} ${live ? "cursor-default" : ""}`}
      title={
        live
          ? undefined
          : zoomed
            ? T.timeline.zoomedTip
            : T.timeline.zoomTip
      }
      role="slider"
      tabIndex={live ? -1 : 0}
      aria-label={T.timeline.label}
      aria-valuemin={Math.round(v0)}
      aria-valuemax={Math.round(v1)}
      aria-valuenow={Math.round(ariaTime)}
      aria-valuetext={clock(ariaTime)}
      onContextMenu={(e) => {
        if (suppressContext.current) {
          suppressContext.current = false;
          e.preventDefault();
        }
      }}
      onDoubleClick={(e) => {
        if (live || editing || !canZoom) return;
        if (zoomed) {
          resetZoom();
          return;
        }
        const r = canvas.current?.getBoundingClientRect();
        if (!r || !r.width) return;
        const at = v0 + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (v1 - v0);
        zoomBy(1 / 3, at);
      }}
      onPointerDown={(e) => {
        if (live) return;
        const wantPan =
          !!zoomed &&
          !editing &&
          (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey));
        if (wantPan) {
          if (e.button === 1) e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          pan.current = { x0: e.clientX, v0, v1, moved: false, button: e.button };
          interacting.current = true;
          setCursor(e.currentTarget, null);
          return;
        }
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const hit = hitCue(e);
        if (hit) {
          const from = { start: hit.cue.start, end: hit.cue.end };
          drag.current = { from, to: { ...from }, mode: hit.mode, x0: e.clientX };
          interacting.current = true;
          dragVersion.current++;
          setCursor(e.currentTarget, null);
          scheduleDrawRef.current();
          return;
        }
        pressX.current = e.clientX;
        interacting.current = true;
        seekAt(e.clientX);
      }}
      onPointerMove={(e) => {
        if (pan.current) {
          const p = pan.current;
          const r = canvas.current?.getBoundingClientRect();
          if (!r || !r.width) return;
          const dx = e.clientX - p.x0;
          if (!p.moved && Math.abs(dx) >= 3) p.moved = true;
          if (p.moved) {
            const dt = -(dx / r.width) * (p.v1 - p.v0);
            setZoomed(clampView([p.v0 + dt, p.v1 + dt], b0, b1));
          }
          return;
        }
        if (drag.current) {
          dragTo(e.clientX, e.altKey);
          updateEdgePan(e.clientX, e.altKey);
        } else if (e.buttons === 1 && pressX.current !== null) {
          seekAt(e.clientX);
          updateEdgePan(e.clientX, e.altKey);
        } else {
          setCursor(e.currentTarget, hitCue(e));
        }
      }}
      onPointerUp={(e) => {
        if (pan.current) {
          const p = pan.current;
          if (p.button === 2 && p.moved) suppressContext.current = true;
          pan.current = null;
          interacting.current = false;
          setCursor(e.currentTarget, hitCue(e));
          return;
        }
        stopEdgePan();
        const d = drag.current;
        if (!d) {
          const at = pressX.current;
          pressX.current = null;
          interacting.current = false;
          if (at !== null && Math.abs(e.clientX - at) <= 4 && dragOn) {
            const cue = cueAt(e.clientX);
            setSelected(cue ? { start: cue.start, end: cue.end } : null);
          }
          return;
        }
        dragTo(e.clientX, e.altKey);
        endDrag();
        if (Math.abs(d.to.start - d.from.start) >= 0.01 || Math.abs(d.to.end - d.from.end) >= 0.01) {
          onCueTime?.(d.from, d.to);
          setSelected(d.to);
        } else {
          seekAt(e.clientX);
          setSelected(d.from);
        }
        setCursor(e.currentTarget, hitCue(e));
      }}
      onPointerCancel={(e) => endDrag(e.currentTarget)}
      onKeyDown={(e) => {
        if (drag.current && e.key === "Escape") {
          endDrag(e.currentTarget);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (selected && e.key === "Escape") {
          setSelected(null);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (live) return;
        if (e.key === "0" && zoomed) {
          resetZoom();
          e.preventDefault();
          return;
        }
        if ((e.key === "+" || e.key === "=") && canZoom) {
          const t = currentTime();
          zoomBy(1 / 1.6, t >= v0 && t <= v1 ? t : undefined);
          e.preventDefault();
          return;
        }
        if (e.key === "-" && zoomed) {
          const t = currentTime();
          zoomBy(1.6, t >= v0 && t <= v1 ? t : undefined);
          e.preventDefault();
          return;
        }
        const t = currentTime();
        if (e.key === "ArrowRight") onSeek(Math.min(v1, t + 5));
        else if (e.key === "ArrowLeft") onSeek(Math.max(v0, t - 5));
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <canvas ref={canvas} className="block size-full" />
      {canZoom && (
        <div
          className={`absolute top-1 right-1 z-2 flex items-center gap-0.5 rounded-md border border-line/80 bg-pane/90 p-0.5 shadow-sm backdrop-blur-xs transition-opacity duration-150 ${
            zoomed ? "opacity-95" : "opacity-0 group-hover/tl:opacity-95 focus-within:opacity-95"
          }`}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            disabled={!zoomed}
            title={T.timeline.zoomOut}
            aria-label={T.timeline.zoomOut}
            className="grid size-4.5 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent text-[12px] leading-none font-semibold text-fg-2 hover:not-disabled:bg-raised hover:not-disabled:text-fg-strong disabled:cursor-default disabled:opacity-30"
            onClick={() => {
              const t = currentTime();
              zoomBy(1.6, t >= v0 && t <= v1 ? t : undefined);
            }}
          >
            −
          </button>
          {zoomed && (
            <button
              type="button"
              title={T.timeline.zoomReset}
              aria-label={T.timeline.zoomReset}
              className="h-4.5 cursor-pointer rounded-[4px] border-0 bg-transparent px-1 text-[10px] leading-none font-medium text-fg-2 tabular-nums hover:bg-raised hover:text-fg-strong"
              onClick={resetZoom}
            >
              {zoomRatio < 10 ? `${zoomRatio.toFixed(1).replace(/\.0$/, "")}×` : `${Math.round(zoomRatio)}×`}
            </button>
          )}
          <button
            type="button"
            disabled={v1 - v0 <= 2.05}
            title={T.timeline.zoomIn}
            aria-label={T.timeline.zoomIn}
            className="grid size-4.5 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent text-[12px] leading-none font-semibold text-fg-2 hover:not-disabled:bg-raised hover:not-disabled:text-fg-strong disabled:cursor-default disabled:opacity-30"
            onClick={() => {
              const t = currentTime();
              zoomBy(1 / 1.6, t >= v0 && t <= v1 ? t : undefined);
            }}
          >
            +
          </button>
        </div>
      )}
      {zoomed && !editing && !live && (
        <div
          role="scrollbar"
          aria-label={T.timeline.scrollbar}
          aria-orientation="horizontal"
          aria-valuemin={Math.round(b0)}
          aria-valuemax={Math.round(b1)}
          aria-valuenow={Math.round(v0)}
          className="absolute inset-x-1 bottom-0.5 z-2 h-1.5 cursor-pointer rounded-full bg-fg/12 transition-[height] duration-100 hover:h-2"
          onDoubleClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => {
            e.stopPropagation();
            if (e.button !== 0) return;
            const track = e.currentTarget;
            track.setPointerCapture(e.pointerId);
            const r = track.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
            const clickedTime = b0 + frac * fullSpan;
            const span = v1 - v0;
            // Clicking outside the thumb jumps the viewport there; inside starts a smooth 1:1 drag.
            const start = clickedTime >= v0 && clickedTime <= v1 ? v0 : clickedTime - span / 2;
            if (start !== v0) panTo(start);
            barDrag.current = { x0: e.clientX, start: clampView([start, start + span], b0, b1)[0] };
            interacting.current = true;
          }}
          onPointerMove={(e) => {
            const bd = barDrag.current;
            if (!bd) return;
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            const dx = e.clientX - bd.x0;
            panTo(bd.start + (dx / Math.max(1, r.width)) * fullSpan);
          }}
          onPointerUp={(e) => {
            if (!barDrag.current) return;
            e.stopPropagation();
            barDrag.current = null;
            interacting.current = false;
          }}
          onPointerCancel={() => {
            barDrag.current = null;
            interacting.current = false;
          }}
        >
          <span
            className="pointer-events-none absolute top-0 bottom-0 rounded-full bg-fg-3/70 transition-colors group-hover/tl:bg-fg-2/85"
            style={{ left: `${clampedThumbLeftPct}%`, width: `${thumbWidthPct}%` }}
          />
        </div>
      )}
      {onRange && !live && total > 1 && <TrimHandles total={total} range={range} onRange={onRange} onSeek={onSeek} />}
    </div>
  );
}
