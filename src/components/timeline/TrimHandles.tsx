import type { TimeRange } from "../../lib/useTranscriber";
import { clock } from "../../lib/format";
import { T } from "../../i18n";

/** Shortest trim, in seconds. */
export const MIN_TRIM = 0.5;

/** The trim's two ends over the timeline: drag them (or use the arrow keys on them). */
export function TrimHandles({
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
        aria-label={which === "start" ? T.timeline.trimStart : T.timeline.trimEnd}
        aria-valuemin={0}
        aria-valuemax={Math.round(total)}
        aria-valuenow={Math.round(value)}
        aria-valuetext={clock(value)}
        title={T.timeline.handleTip(which === "start" ? T.timeline.start : T.timeline.end, clock(value), which === "start" ? "I" : "O")}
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
