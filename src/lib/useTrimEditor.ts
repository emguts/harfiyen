import { useCallback, useEffect, useRef, useState } from "react";
import type { Job, TimeRange } from "./useTranscriber";

/**
 * Manages the project's trim range (`trim`) and interactive timeline trim-picking mode (`trimming`, `trimDraft`).
 */
export function useTrimEditor({
  job,
  canResetBurn,
  resetBurn,
}: {
  job: Job | null;
  canResetBurn: boolean;
  resetBurn: () => void;
}) {
  /** The part of the file used: transcribed, played and exported; null for all of it. */
  const [trim, setTrim] = useState<TimeRange | null>(null);
  /** Picking the trim on the timeline ("Kes"): the range as it is being picked, kept on "Tamam". */
  const [trimming, setTrimming] = useState(false);
  const [trimDraft, setTrimDraft] = useState<TimeRange | null>(null);

  const trimLocked = !job?.file || job.live || job.status === "running";

  // Transcription starting or switching to another file ends picking without a change.
  useEffect(() => {
    setTrimming(false);
    setTrimDraft(null);
  }, [trimLocked, job?.id]);

  const changeTrim = useCallback(
    (r: TimeRange | null) => {
      setTrim(r);
      if (canResetBurn) resetBurn();
    },
    [canResetBurn, resetBurn],
  );

  const startTrimming = useCallback(() => {
    setTrimDraft(trim);
    setTrimming(true);
  }, [trim]);

  /** Whether the draft holds the whole file. */
  const isDraftWhole = useCallback(
    (duration: number) =>
      !trimDraft || (trimDraft.start <= 0.01 && trimDraft.end >= duration - 0.01),
    [trimDraft],
  );

  const finishTrimming = useCallback(
    (duration: number) => {
      if (trimming) changeTrim(isDraftWhole(duration) ? null : trimDraft);
      setTrimming(false);
    },
    [trimming, changeTrim, isDraftWhole, trimDraft],
  );

  const resetTrim = useCallback((next: TimeRange | null = null) => {
    setTrim(next);
    setTrimming(false);
    setTrimDraft(null);
  }, []);

  /** One end of the trim (or draft) at `t`; the other end stays unless it would come first. */
  const stateRef = useRef({ trimming, trimDraft, trim, changeTrim });
  stateRef.current = { trimming, trimDraft, trim, changeTrim };

  const trimAt = useCallback((end: "start" | "end", t: number, duration: number) => {
    const s = stateRef.current;
    if (!duration) return;
    const cur = s.trimming ? s.trimDraft : s.trim;
    const set = s.trimming ? setTrimDraft : s.changeTrim;
    const start = end === "start" ? t : (cur?.start ?? 0);
    const stop = end === "end" ? t : (cur?.end ?? duration);
    const whole = start <= 0.01 && stop >= duration - 0.01;
    if (stop - start < 0.5) set(end === "start" ? { start: t, end: duration } : { start: 0, end: t });
    else set(whole ? null : { start, end: stop });
  }, []);

  return {
    trim,
    setTrim,
    trimming,
    setTrimming,
    trimDraft,
    setTrimDraft,
    isDraftWhole,
    trimLocked,
    changeTrim,
    startTrimming,
    finishTrimming,
    resetTrim,
    trimAt,
  };
}
