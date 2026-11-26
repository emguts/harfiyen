import { useCallback } from "react";
import type { Word } from "../engine";
import { clearBleeps, toggleWordsBleep } from "./bleep";
import { CHECK_PROFILES, type CheckProfileId } from "./subtitleCheck";
import { replaceRange } from "./edit";
import { applyFixes, type FixId } from "./fixes";
import { joinAt, resetLines, splitAt, toggleBreak } from "./lines";
import { setLinePos, setWordColor, type LinePos } from "./lineStyle";
import { moveSpan, retime, shiftSpan, spanAt } from "./timing";
import { restoreAllCuts, toggleAllFillers, toggleAllGaps, toggleGapCut, toggleWordsCut, type JumpCut } from "./cuts";

/**
 * The edits made to the words on screen (`shown`: the transcript or its translation): text, lines,
 * cuts, bleeps, times, a line's place and colour, the subtitle fixes. Each goes through `commitWords`,
 * one undo step.
 */
export function useWordEdits(
  shown: Word[],
  commitWords: (next: Word[]) => void,
  {
    jumpCut,
    lang,
    gapStart,
  }: {
    jumpCut: JumpCut;
    lang: string;
    /** Where the kept span starts: the silence before it is not a gap to cut. */
    gapStart: number;
  },
) {
  // A caption block dragged on the timeline: its words follow (matched by time, as the blocks' indices differ from shown).
  // Only that caption changes: a touching neighbour keeps its time (it is not carried along), so either of two
  // captions that meet can be trimmed on its own.
  const onTimelineCueTime = useCallback(
    (from: { start: number; end: number }, to: { start: number; end: number }) => {
      const span = spanAt(shown, from.start, from.end);
      if (!span) return;
      const ds = to.start - from.start;
      const de = to.end - from.end;
      if (Math.abs(ds - de) < 0.001) commitWords(moveSpan(shown, span.first, span.count, ds));
      else commitWords(retime(shown, span.first, span.count, to.start, to.end, false));
    },
    [shown, commitWords],
  );
  const onEdit = useCallback(
    (first: number, count: number, text: string) =>
      commitWords(replaceRange(shown, first, count, text)),
    [shown, commitWords],
  );
  const onToggleWords = useCallback(
    (indices: number[], force?: boolean) =>
      commitWords(toggleWordsCut(shown, indices, jumpCut, force)),
    [shown, jumpCut, commitWords],
  );
  const onToggleBleep = useCallback(
    (indices: number[], force?: boolean) =>
      commitWords(toggleWordsBleep(shown, indices, force)),
    [shown, commitWords],
  );
  // Lines split and merged by hand (words marked `cue`).
  const onSplitLine = useCallback(
    (index: number) => commitWords(splitAt(shown, index)),
    [shown, commitWords],
  );
  const onMergeLine = useCallback(
    (nextFirst: number) => commitWords(joinAt(shown, nextFirst)),
    [shown, commitWords],
  );
  const onToggleBreak = useCallback(
    (index: number) => commitWords(toggleBreak(shown, index)),
    [shown, commitWords],
  );
  const onResetLines = useCallback(
    () => commitWords(resetLines(shown)),
    [shown, commitWords],
  );
  const onClearBleeps = useCallback(
    () => commitWords(clearBleeps(shown)),
    [shown, commitWords],
  );
  // A line's own place on screen and words' own colour.
  const onLinePos = useCallback(
    (indices: number[], pos: LinePos | undefined) => commitWords(setLinePos(shown, indices, pos)),
    [shown, commitWords],
  );
  const onWordColor = useCallback(
    (indices: number[], color: string | undefined) => commitWords(setWordColor(shown, indices, color)),
    [shown, commitWords],
  );
  const onToggleGap = useCallback(
    (index: number, force?: boolean) =>
      commitWords(toggleGapCut(shown, index, jumpCut, force)),
    [shown, jumpCut, commitWords],
  );
  const onFixSubtitles = useCallback(
    (ids: FixId[], profileId: CheckProfileId) => {
      const profile = CHECK_PROFILES.find((p) => p.id === profileId) ?? CHECK_PROFILES[0];
      commitWords(applyFixes(shown, ids, profile, lang).words);
    },
    [shown, lang, commitWords],
  );
  const previewFix = useCallback(
    (ids: FixId[], profileId: CheckProfileId) => {
      const profile = CHECK_PROFILES.find((p) => p.id === profileId) ?? CHECK_PROFILES[0];
      return Object.values(applyFixes(shown, ids, profile, lang).counts).reduce((a, b) => a + b, 0);
    },
    [shown, lang],
  );
  const onToggleAllFillers = useCallback(
    () => commitWords(toggleAllFillers(shown, jumpCut)),
    [shown, jumpCut, commitWords],
  );
  const onToggleAllGaps = useCallback(
    () => commitWords(toggleAllGaps(shown, jumpCut, gapStart)),
    [shown, jumpCut, gapStart, commitWords],
  );
  const onRestoreManualCuts = useCallback(
    () => commitWords(restoreAllCuts(shown)),
    [shown, commitWords],
  );
  // Hand-edited times: a line or a word placed or moved in what is shown.
  const onRetime = useCallback(
    (first: number, count: number, start: number, end: number) =>
      commitWords(retime(shown, first, count, start, end)),
    [shown, commitWords],
  );
  const onShiftSpan = useCallback(
    (first: number, count: number, seconds: number) =>
      commitWords(shiftSpan(shown, first, count, seconds)),
    [shown, commitWords],
  );
  return { onTimelineCueTime, onEdit, onToggleWords, onToggleBleep, onSplitLine, onMergeLine, onToggleBreak, onResetLines, onClearBleeps, onLinePos, onWordColor, onToggleGap, onFixSubtitles, previewFix, onToggleAllFillers, onToggleAllGaps, onRestoreManualCuts, onRetime, onShiftSpan };
}
