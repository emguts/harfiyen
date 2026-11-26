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
  // Likewise for the captions: an edit changes times or text without changing how many there are.
  const cuesSeen = useRef(0);
  const cuesVersion = useMemo(() => ++cuesSeen.current, [cues]);
  // The caption clicked on the timeline, by its times: its edges come first when captions touch, and it is drawn marked.
  const [selected, setSelected] = useState<CueSpan | null>(null);
  const selectedCue = selected ? (cues.find((c) => sameSpan(c, selected)) ?? null) : null;
  const props = useRef({ peaks, total, decoded, doneFrom, time, media, cues, cuesVersion, live, range, editing, cuts, cutsVersion, shots, selectedCue, zoomed: [v0, v1] as [number, number] | null });
  props.current = { peaks, total, decoded, doneFrom, time, media, cues, cuesVersion, live, range, editing, cuts, cutsVersion, shots, selectedCue, zoomed: zoomed ? [v0, v1] : null };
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
      cueOn: color("--cini"),
      text: color("--fg"),
      textSoft: color("--fg-3"),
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
    const font = css.fontFamily || "system-ui, sans-serif";
    const still =matchMedia("(prefers-reduced-motion: reduce)");

    // The timeline less its playhead, kept between frames.
    const layer = new OffscreenCanvas(1, 1);
    const lg = layer.getContext("2d")!;
    let lastLayerKey = "";

    /** Everything but the playhead, on `g`. Drawn again only when it changes, not on every frame while playing. */
    const paintStatic = (
      g: OffscreenCanvasRenderingContext2D,
      p: typeof props.current,
      w: number,
      h: number,
      t: number,
      view: [number, number],
      dg: CueDrag | null,
    ) => {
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
      // Captions as regions over the full height (behind the bars): where each one is on screen, its
      // edges, and the one being heard (or dragged) stronger, its bars in the caption colour.
      const spanOfCue = (cue: Cue): [number, number] =>
        dg && cue.start === dg.from.start && cue.end === dg.from.end ? [dg.to.start, dg.to.end] : [cue.start, cue.end];
      const regions: { cue: Cue; n: number; x0: number; x1: number; on: boolean; sel: boolean }[] = [];
      p.cues.forEach((cue, n) => {
        const [cs, ce] = spanOfCue(cue);
        if (ce < v0 || cs > v1) return;
        const moving = !!dg && cue.start === dg.from.start && cue.end === dg.from.end;
        const sel = moving || cue === p.selectedCue;
        regions.push({ cue, n, x0: X(cs), x1: Math.max(X(cs) + 2, X(ce)), on: moving || (!dg && t >= cs && t < ce), sel });
      });
      const fade = p.editing ? 0.45 : 1;
      for (const r of regions) {
        g.globalAlpha = (r.sel ? 0.28 : r.on ? 0.2 : 0.09) * fade;
        g.fillStyle = C.cueOn;
        g.fillRect(r.x0, 0, r.x1 - r.x0, h);
        g.globalAlpha = (r.on ? 0.9 : 0.45) * fade;
        g.fillRect(r.x0, 0, 1, h);
        g.fillRect(r.x1 - 1, 0, 1, h);
      }
      // The selected caption (or the one dragged): framed, with a grip at each edge, drawn last so its
      // edges are on top where captions touch.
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
      // One path per colour, filled once: hundreds of separate fills were the costly part of a frame.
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
        // Not read yet (nor transcribed): a flat line.
        if (t0 >= known) {
          addBar(C.empty, x, mid - 0.5, bar, 1, 0);
          continue;
        }
        let pk = 0;
        for (let k = Math.floor(t0 / PEAK_STEP); k < Math.ceil(t1 / PEAK_STEP) && k < p.peaks.length; k++) {
          pk = Math.max(pk, p.peaks[k]);
        }
        const done = t1 > p.doneFrom && t0 < shown;
        const played = x < playX;
        const inOn = !!onRegion && x + bar > onRegion.x0 && x < onRegion.x1;
        const a = Math.max(1, amp(pk));
        addBar(inOn && done ? C.cueOn : done ? (played ? C.played : C.wave) : played ? C.pendingPlayed : C.pending, x, mid - a, bar, a * 2, 1);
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
    };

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
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }

      if (p.live) {
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        const waveTop = 4;
        const waveH = h - waveTop - 10;
        const mid = waveTop + waveH / 2;
        const bar = 2;
        const step = 3;
        const amp = (peak: number) => Math.max(1, Math.min(1, Math.sqrt(peak)) * (waveH / 2 - 2));
        const drawBar = (x: number, a: number) => {
          g.beginPath();
          g.roundRect(x, mid - a, bar, a * 2, 1);
          g.fill();
        };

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
      const playX = ((t - v0) / (v1 - v0)) * w;
      // What the picture under the playhead depends on: the bars it has passed (one every 3 px) and the
      // captions being heard. While playing these change a few times a second, the playhead every frame.
      let on = "";
      if (!dg) p.cues.forEach((cue, n) => void (t >= cue.start && t < cue.end && (on += `${n},`)));
      const layerKey = `${dragVersion.current}|${w}x${h}|${dpr}|${shown}|${p.doneFrom}|${Math.floor(playX / 3)}|${on}|${p.peaks.length}|${p.total}|${p.cuesVersion}|${p.range?.start}|${p.range?.end}|${p.editing}|${v0}|${v1}|${p.cutsVersion}|${p.shots.length}|${p.cues.indexOf(p.selectedCue as Cue)}`;
      const key = `${layerKey}|${t}|${!!p.media}`;
      if (key === lastKey) return;
      lastKey = key;
      if (layerKey !== lastLayerKey) {
        lastLayerKey = layerKey;
        if (layer.width !== c.width || layer.height !== c.height) {
          layer.width = c.width;
          layer.height = c.height;
        }
        lg.setTransform(dpr, 0, 0, dpr, 0, 0);
        lg.clearRect(0, 0, w, h);
        paintStatic(lg, p, w, h, t, [v0, v1], dg);
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(layer, 0, 0);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);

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
  /** A caption's left and right on the canvas, CSS px. */
  const cueX = (cue: Cue, width: number): [number, number] => {
    const x0 = ((cue.start - v0) / (v1 - v0)) * width;
    return [x0, Math.max(x0 + 2, ((cue.end - v0) / (v1 - v0)) * width)];
  };
  /** The caption under a point of the canvas, at any height; null between captions. */
  const cueAt = (clientX: number): Cue | null => {
    const r = canvas.current!.getBoundingClientRect();
    const x = clientX - r.left;
    let found: Cue | null = null;
    for (const cue of cues) {
      if (cue.end < v0 || cue.start > v1) continue;
      const [x0, x1] = cueX(cue, r.width);
      // Where two touch, the one the point is further inside.
      if (x >= x0 && x <= x1 && (!found || x > x0)) found = cue;
    }
    return found;
  };
  /**
   * What lies under the pointer: a caption's edge or its body (anywhere in it: a press there that does
   * not move is still a click that seeks and selects), else null. Where edges of touching captions
   * meet, the selected caption's edge wins, then that of the caption the pointer is inside, so either
   * one can be trimmed.
   */
  const hitCue = (e: React.PointerEvent<HTMLElement>): { cue: Cue; mode: DragMode } | null => {
    if (!dragOn) return null;
    const r = canvas.current!.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (y < 0 || y > r.height) return null;
    const x = e.clientX - r.left;
    const edges: { cue: Cue; mode: "start" | "end"; d: number; inside: boolean }[] = [];
    let body: Cue | null = null;
    for (const cue of cues) {
      if (cue.end < v0 || cue.start > v1) continue;
      const [x0, x1] = cueX(cue, r.width);
      // A block too narrow for edges inside it is taken by its edges just outside it, and moved from inside.
      const narrow = x1 - x0 < 14;
      const d0 = x - x0;
      const d1 = x - x1;
      const inside = x > x0 && x < x1;
      if (narrow ? d0 < 0 && -d0 <= EDGE_PX : Math.abs(d0) <= EDGE_PX) edges.push({ cue, mode: "start", d: Math.abs(d0), inside });
      if (narrow ? d1 > 0 && d1 <= EDGE_PX : Math.abs(d1) <= EDGE_PX) edges.push({ cue, mode: "end", d: Math.abs(d1), inside });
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
  // Where a press that hit no caption edge started: released there, it was a click (selects).
  const pressX = useRef<number | null>(null);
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
    // A caption is only moved once the pointer has gone a few pixels: less is a click (seek, select).
    if (d.mode === "move" && !d.moved && Math.abs(clientX - d.x0) < MOVE_PX) return;
    d.moved = true;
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
        pressX.current = e.clientX;
        seekAt(e.clientX);
      }}
      onPointerMove={(e) => {
        if (drag.current) dragTo(e.clientX);
        else if (e.buttons === 1) seekAt(e.clientX);
        else setCursor(e.currentTarget, hitCue(e));
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d) {
          // A click (not a scrub) selects the caption under it, or clears the selection between captions.
          const at = pressX.current;
          pressX.current = null;
          if (at !== null && Math.abs(e.clientX - at) <= 4 && dragOn) {
            const cue = cueAt(e.clientX);
            setSelected(cue ? { start: cue.start, end: cue.end } : null);
          }
          return;
        }
        dragTo(e.clientX);
        endDrag();
        if (Math.abs(d.to.start - d.from.start) >= 0.01 || Math.abs(d.to.end - d.from.end) >= 0.01) {
          onCueTime?.(d.from, d.to);
          setSelected(d.to); // the caption dragged stays selected
        } else {
          seekAt(e.clientX); // a plain click still seeks, and selects
          setSelected(d.from);
        }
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
        if (selected && e.key === "Escape") {
          setSelected(null);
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
type CueDrag = { from: CueSpan; to: CueSpan; mode: DragMode; x0: number; moved?: boolean };

/** Grab zone at a caption block's edges, CSS px; shortest block while dragged, seconds. */
const EDGE_PX = 6;
const MIN_CUE = 0.05;
/** Height of the text strip along a caption's top, above the waveform, CSS px. */
const LABEL_PX = 16;
/** How far a caption's body is dragged before it moves, CSS px. */
const MOVE_PX = 4;

/** Ruler steps, seconds: the first at least 70 px apart is used. */
const RULER_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

/** "1:05.3": a clock time with tenths, for a zoomed-in ruler. */
const clockTenths = (s: number) => `${clock(Math.floor(s))},${Math.floor((s * 10 + 1e-6) % 10)}`;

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

/** The same caption times, give or take rounding. */
const sameSpan = (a: CueSpan, b: CueSpan) => Math.abs(a.start - b.start) < 1e-3 && Math.abs(a.end - b.end) < 1e-3;
