import { useEffect, useRef, useState, type RefObject } from "react";
import type { TimeRange } from "../../lib/useTranscriber";

/** Shortest span the timeline zooms in to, seconds. */
export const MIN_VIEW = 2;

/**
 * The file times at the timeline's two ends: the kept trim, or the whole file
 * while the trim is edited (the handles need room to move) or when there is none.
 */
export function spanOf(range: TimeRange | null, editing: boolean, total: number): [number, number] {
  if (!range || editing) return [0, total];
  const a = Math.max(0, Math.min(range.start, total));
  const b = Math.min(total, range.end);
  // A trim always has length; this only guards against a range past the end of what is known.
  return b - a > 0.05 ? [a, b] : [0, total];
}

/** A zoomed view kept inside [b0, b1], its length kept. */
export function clampView([a, b]: [number, number], b0: number, b1: number): [number, number] {
  const len = Math.min(b - a, b1 - b0);
  const s = Math.max(b0, Math.min(a, b1 - len));
  return [s, s + len];
}

/**
 * Wheel zoom/pan and playback paging for the timeline.
 * Paging runs its rAF loop only while media is actively playing (zero idle rAF).
 */
export function useTimelineZoom({
  box,
  range,
  editing,
  total,
  live,
  media,
  draggingRef,
}: {
  box: RefObject<HTMLDivElement | null>;
  range: TimeRange | null;
  editing: boolean;
  total: number;
  live: boolean;
  media: HTMLMediaElement | null;
  draggingRef: RefObject<unknown>;
}) {
  const [b0, b1] = spanOf(range, editing, total);
  const [zoomed, setZoomed] = useState<[number, number] | null>(null);
  const [v0, v1] = zoomed && !editing ? clampView(zoomed, b0, b1) : [b0, b1];

  // A new span (a trim kept or edited, another file) starts unzoomed.
  useEffect(() => setZoomed(null), [b0, b1]);

  // While zoomed and playing, page along with the playhead without idling a 60fps loop while paused.
  useEffect(() => {
    if (!zoomed || !media || editing) return;
    let raf = 0;
    const step = () => {
      raf = 0;
      if (media.paused || media.ended) return;
      if (!draggingRef.current) {
        const t = media.currentTime;
        const [a, b] = clampView(zoomed, b0, b1);
        if (t > b || t < a) {
          const len = b - a;
          setZoomed(clampView([t - len * 0.1, t + len * 0.9], b0, b1));
          return;
        }
      }
      raf = requestAnimationFrame(step);
    };
    const start = () => {
      if (!raf && !media.paused && !media.ended) raf = requestAnimationFrame(step);
    };
    const stop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    start();
    media.addEventListener("play", start);
    media.addEventListener("pause", stop);
    media.addEventListener("ended", stop);
    return () => {
      stop();
      media.removeEventListener("play", start);
      media.removeEventListener("pause", stop);
      media.removeEventListener("ended", stop);
    };
  }, [zoomed, media, b0, b1, editing, draggingRef]);

  // Ctrl/⌘ + wheel zooms around the pointer; the wheel alone pans while zoomed.
  const viewRef = useRef({ v0, v1, b0, b1, off: live || editing });
  viewRef.current = { v0, v1, b0, b1, off: live || editing };
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const { v0, v1, b0, b1, off } = viewRef.current;
      if (off) return;
      const r = el.getBoundingClientRect();
      if (!r.width) return;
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
  }, [box]);

  return { b0, b1, v0, v1, zoomed, setZoomed };
}
