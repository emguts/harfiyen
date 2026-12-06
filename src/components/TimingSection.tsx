import type { ShotsState } from "../lib/useShots";
import { Button, Hint, Section } from "./ui";
import { formatNumber, T } from "../i18n";

/** Whole-transcript moves, seconds; [ and ] (with Shift: the bigger one) are read in App. */
export const SHIFT = 0.1;
export const SHIFT_BIG = 0.5;
const STEPS = [-SHIFT_BIG, -SHIFT, SHIFT, SHIFT_BIG];

/**
 * Every caption earlier or later at once; null when there is nothing to move.
 * Adapted from emguts/harfiyen.
 */
export function TimingSection({
  onShiftAll,
  fps,
  offFrame = 0,
  onSnapFrames,
  shots,
  onFindShots,
  onCancelShots,
  shotMoves = 0,
  onSnapShots,
  autoShots,
  onAutoShots,
}: {
  onShiftAll: ((seconds: number) => void) | null;
  /** The video's frame rate; unset (no video) hides the snap row. */
  fps?: number | null;
  /** How many times are off the frame grid. */
  offFrame?: number;
  /** Rounds every time to the frame grid. */
  onSnapFrames?: () => void;
  /** Looking for the video's shot changes; unset (no video) hides the row. */
  shots?: ShotsState;
  onFindShots?: () => void;
  onCancelShots?: () => void;
  /** How many subtitle starts and ends onSnapShots would move onto a cut. */
  shotMoves?: number;
  onSnapShots?: () => void;
  /** Shot changes are looked for as soon as a video opens. */
  autoShots?: boolean;
  onAutoShots?: (on: boolean) => void;
}) {
  const note = "text-[11.5px] text-fg-3";
  return (
    <Section title={T.timing.title}>
      <div className="flex flex-wrap gap-1.5">
        {STEPS.map((d) => (
          <Button
            key={d}
            disabled={!onShiftAll}
            onClick={() => onShiftAll?.(d)}
            title={`${Math.abs(d) === SHIFT ? "" : "Shift + "}${d < 0 ? "[" : "]"}`}
          >
            {d > 0 ? "+" : "−"}
            {formatNumber(Math.abs(d))} {T.common.seconds}
          </Button>
        ))}
      </div>
      {fps ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!offFrame || !onSnapFrames} onClick={() => onSnapFrames?.()}>
            {T.timing.snapFrames}
          </Button>
          <span className={note}>
            {formatNumber(Math.round(fps * 1000) / 1000)} fps · {offFrame ? T.timing.offFrame(offFrame) : T.timing.allOnFrame}
          </span>
        </div>
      ) : null}
      {shots && (
        <div className="flex flex-wrap items-center gap-2">
          {shots.status === "running" ? (
            <Button onClick={() => onCancelShots?.()}>{T.timing.stop}</Button>
          ) : shots.status === "done" ? (
            <Button disabled={!shotMoves || !onSnapShots} onClick={() => onSnapShots?.()}>
              {T.timing.snapShots}
            </Button>
          ) : (
            <Button disabled={!onFindShots} onClick={() => onFindShots?.()}>
              {T.timing.findShots}
            </Button>
          )}
          <span className={note}>
            {shots.status === "running"
              ? T.timing.readingFrames(Math.round(shots.progress * 100), shots.cuts.length)
              : shots.status === "done"
                ? `${T.timing.cuts(shots.cuts.length)} · ${shotMoves ? T.timing.nearCut(shotMoves) : T.timing.nothingToSnap}`
                : shots.status === "error"
                  ? T.timing.framesUnreadable
                  : T.timing.shotsWhy}
          </span>
          {onAutoShots && (
            <label className="flex basis-full items-center gap-1.5 text-[12px] text-fg-2">
              <input type="checkbox" checked={!!autoShots} onChange={(e) => onAutoShots(e.target.checked)} />
              {T.timing.autoShots}
            </label>
          )}
        </div>
      )}
      <Hint>
        {T.timing.hintBefore} <b>[</b> {T.timing.hintAnd} <b>]</b>
        {T.timing.hintAfter}
      </Hint>
    </Section>
  );
}
