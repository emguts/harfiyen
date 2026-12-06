import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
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
 * Wheel zoom/pan, mouse drag-pan helpers, and playback paging for the timeline.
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
  const fullSpan = Math.max(0.001, b1 - b0);
  const canZoom = !live && !editing && fullSpan > MIN_VIEW + 0.05;
  const zoomRatio = fullSpan / Math.max(0.001, v1 - v0);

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

  // Ctrl/⌘ or Alt + wheel zooms around the pointer; the wheel alone pans while zoomed.
  const viewRef = useRef({ v0, v1, b0, b1, off: live || editing });
  viewRef.current = { v0, v1, b0, b1, off: live || editing };

  const zoomBy = useCallback((factor: number, anchorTime?: number) => {
    const { v0, v1, b0, b1, off } = viewRef.current;
    if (off || b1 - b0 <= MIN_VIEW + 0.05) return;
    const span = v1 - v0;
    const len = Math.min(b1 - b0, Math.max(MIN_VIEW, span * factor));
    if (len >= b1 - b0 - 1e-6) {
      setZoomed(null);
      return;
    }
    const at = anchorTime !== undefined ? Math.max(v0, Math.min(v1, anchorTime)) : (v0 + v1) / 2;
    const k = span > 0 ? (at - v0) / span : 0.5;
    setZoomed(clampView([at - k * len, at - k * len + len], b0, b1));
  }, []);

  const panBy = useCallback((deltaSec: number) => {
    const { v0, v1, b0, b1, off } = viewRef.current;
    if (off || v1 - v0 >= b1 - b0 - 1e-6) return;
    setZoomed(clampView([v0 + deltaSec, v1 + deltaSec], b0, b1));
  }, []);

  const panTo = useCallback((startSec: number) => {
    const { v0, v1, b0, b1, off } = viewRef.current;
    if (off || v1 - v0 >= b1 - b0 - 1e-6) return;
    const len = v1 - v0;
    setZoomed(clampView([startSec, startSec + len], b0, b1));
  }, []);

  const resetZoom = useCallback(() => setZoomed(null), []);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const { v0, v1, b0, b1, off } = viewRef.current;
      if (off) return;
      const r = el.getBoundingClientRect();
      if (!r.width) return;
      const span = v1 - v0;
      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? r.width : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      if (e.ctrlKey || e.metaKey || e.altKey) {
        e.preventDefault();
        const at = v0 + ((e.clientX - r.left) / r.width) * span;
        const len = Math.min(b1 - b0, Math.max(MIN_VIEW, span * Math.exp(dy * 0.002)));
        if (len >= b1 - b0 - 1e-6) return setZoomed(null);
        const k = (at - v0) / span;
        setZoomed(clampView([at - k * len, at - k * len + len], b0, b1));
      } else if (span < b1 - b0 - 1e-6) {
        e.preventDefault();
        const raw = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        const d = (raw / r.width) * span;
        setZoomed(clampView([v0 + d, v1 + d], b0, b1));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [box]);

  return { b0, b1, v0, v1, zoomed, setZoomed, canZoom, zoomRatio, zoomBy, panBy, panTo, resetZoom };
}
