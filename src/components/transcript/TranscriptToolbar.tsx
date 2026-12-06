import { useEffect, useRef } from "react";
import type { Word } from "../../engine";
import type { Cue } from "../../lib/cues";
import { isWordCut, type JumpCut } from "../../lib/cuts";
import { clock, duration as fmtDuration } from "../../lib/format";
import { LINE_POSITIONS, type LinePos } from "../../lib/lineStyle";
import { IconBleep, IconScissors, IconSplit, IconUndo } from "../icons";
import { fmtGap } from "./CueRow";
import { T } from "../../i18n";

/**
 * A colour swatch that reports a colour once, when the picker is closed (the input's native
 * "change"), not on every move while it is open: each pick is one undo step.
 */
function ColorInput({ value, onPick }: { value: string; onPick: (color: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const pick = useRef(onPick);
  pick.current = onPick;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.value = value;
    const onChange = () => pick.current(el.value);
    el.addEventListener("change", onChange);
    return () => el.removeEventListener("change", onChange);
  }, [value]);
  return (
    <input
      ref={ref}
      type="color"
      defaultValue={value}
      className="h-3.5 w-3.5 cursor-pointer appearance-none rounded-sm border-0 bg-transparent p-0 [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:rounded-sm [&::-webkit-color-swatch]:border-0"
      aria-label="Kelime rengi"
    />
  );
}

const CHIP_BTN =
  "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium tabular-nums select-none transition-colors duration-150 [font-feature-settings:'tnum'_1]";

export interface TranscriptStats {
  fillersTotal: number;
  fillersCut: number;
  gapsTotal: number;
  gapsCut: number;
}

export function TranscriptToolbar({
  words,
  cues,
  jumpCut,
  cutMode,
  onToggleCutMode,
  selection,
  hasCues,
  bleepCount,
  stats,
  cutSummary,
  onToggleWords,
  onToggleBleep,
  onSplitLine,
  onResetLines,
  onToggleBreak,
  onClearBleeps,
  onLinePos,
  onWordColor,
  onToggleAllGaps,
  onToggleAllFillers,
}: {
  words: Word[];
  cues: Cue[];
  jumpCut: JumpCut;
  cutMode: boolean;
  onToggleCutMode: () => void;
  selection: [number, number] | null;
  hasCues: boolean;
  bleepCount: number;
  stats: TranscriptStats;
  cutSummary?: { count: number; before: number; after: number } | null;
  onToggleWords?: (indices: number[], force?: boolean) => void;
  onToggleBleep?: (indices: number[], force?: boolean) => void;
  onSplitLine?: (index: number) => void;
  onResetLines?: () => void;
  onToggleBreak?: (index: number) => void;
  onClearBleeps?: () => void;
  onLinePos?: (indices: number[], pos: LinePos | undefined) => void;
  onWordColor?: (indices: number[], color: string | undefined) => void;
  onToggleAllGaps?: () => void;
  onToggleAllFillers?: () => void;
}) {
  const selCount = selection ? selection[1] - selection[0] + 1 : 0;
  const selIndices = selection
    ? Array.from({ length: selCount }, (_, k) => selection[0] + k).filter((i) => i >= 0 && i < words.length)
    : [];
  const selAllCut =
    selIndices.length > 0 && selIndices.every((idx) => words[idx] && isWordCut(words[idx], jumpCut));
  const selAllBleep = selIndices.length > 0 && selIndices.every((idx) => words[idx]?.bleep);
  const canSplit =
    !!onSplitLine &&
    selection !== null &&
    selection[0] > 0 &&
    selection[0] < words.length &&
    !cues.some((c) => c.first === selection[0]);

  // A place on screen is the whole line's: every word of the lines the selection touches.
  const selLines: number[] = [];
  if (selIndices.length) {
    const lo = selIndices[0];
    const hi = selIndices[selIndices.length - 1];
    for (const c of cues) {
      const last = c.first + c.words.length - 1;
      if (last < lo || c.first > hi) continue;
      for (let i = c.first; i <= last && i < words.length; i++) selLines.push(i);
    }
  }
  const savedSec = cutSummary ? Math.max(0, cutSummary.before - cutSummary.after) : 0;

  return (
    <div
      className="sticky top-0 z-10 flex flex-wrap items-center gap-1.5 border-b border-line-soft bg-pane/95 px-3 py-1.5 backdrop-blur-md"
      role="toolbar"
      aria-label={T.transcript.tools}
    >
      {onToggleWords && (
        <button
          type="button"
          aria-pressed={cutMode}
          onClick={onToggleCutMode}
          title={
            cutMode
              ? T.transcript.cutModeOn
              : T.transcript.cutModeOff
          }
          className={`${CHIP_BTN} ${
            cutMode
              ? "border-cini bg-cini text-white shadow-[0_1px_3px_rgba(71,109,230,0.35)]"
              : "border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg"
          }`}
        >
          <IconScissors size={12} />
          <span>{T.transcript.cutMode}</span>
        </button>
      )}

      {selection && !cutMode && onToggleWords && (
        <button
          type="button"
          onClick={() => {
            onToggleWords(selIndices);
            window.getSelection()?.removeAllRanges();
          }}
          title={T.transcript.cutSelectionTip}
          className={`${CHIP_BTN} border-cini/45 bg-cini-wash text-fg hover:bg-cini hover:text-white`}
        >
          {selAllCut ? <IconUndo size={12} /> : <IconScissors size={12} />}
          <span>
            {selAllCut ? T.transcript.restoreWords(selCount) : T.transcript.cutWords(selCount)}
          </span>
        </button>
      )}

      {selection && !cutMode && onToggleBleep && (
        <button
          type="button"
          onClick={() => {
            onToggleBleep(selIndices);
            window.getSelection()?.removeAllRanges();
          }}
          title={T.transcript.bleepSelectionTip}
          className={`${CHIP_BTN} border-orange-400/45 bg-orange-500/12 text-orange-300 light:text-orange-700 hover:bg-orange-500/20`}
        >
          <IconBleep size={12} />
          <span>
            {selAllBleep ? T.transcript.unbleepWords(selCount) : T.transcript.bleepWords(selCount)}
          </span>
        </button>
      )}

      {selection && !cutMode && onSplitLine && (
        <button
          type="button"
          disabled={!canSplit}
          onClick={() => {
            onSplitLine(selection[0]);
            window.getSelection()?.removeAllRanges();
          }}
          title={T.transcript.splitTip}
          className={`${CHIP_BTN} border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45`}
        >
          <IconSplit size={12} />
          <span>{T.transcript.split}</span>
        </button>
      )}

      {selection && !cutMode && onToggleBreak && (
        <button
          type="button"
          disabled={selection[0] <= 0 || cues.some((c) => c.first === selection[0])}
          onClick={() => {
            onToggleBreak(selection[0]);
            window.getSelection()?.removeAllRanges();
          }}
          title={T.transcript.breakTip}
          className={`${CHIP_BTN} border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45`}
        >
          <span aria-hidden>↵</span>
          <span>{words[selection[0]]?.br ? T.transcript.removeBreak : T.transcript.addBreak}</span>
        </button>
      )}

      {selection && !cutMode && onLinePos && (
        <label
          className={`${CHIP_BTN} border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg`}
          title={T.transcript.posTip}
        >
          <span>{T.transcript.pos}</span>
          <select
            className="cursor-pointer bg-transparent text-fg outline-none"
            value={selLines.length ? (words[selLines[0]]?.pos ?? "") : ""}
            onChange={(e) => onLinePos(selLines, (e.target.value || undefined) as LinePos | undefined)}
            aria-label={T.transcript.posLabel}
          >
            <option value="">{T.transcript.posStyle}</option>
            {LINE_POSITIONS.map((p) => (
              <option key={p.value} value={p.value}>
                {T.transcript.posNames[p.value]}
              </option>
            ))}
          </select>
        </label>
      )}

      {selection && !cutMode && onWordColor && (
        <span className={`${CHIP_BTN} border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg`}>
          <label className="inline-flex cursor-pointer items-center gap-1" title={T.transcript.colorTip}>
            <ColorInput value={words[selection[0]]?.color ?? "#ffd166"} onPick={(c) => onWordColor(selIndices, c)} />
            <span>{T.transcript.color}</span>
          </label>
          {selIndices.some((i) => words[i]?.color) && (
            <button
              type="button"
              className="cursor-pointer text-fg-3 hover:text-fg"
              onClick={() => onWordColor(selIndices, undefined)}
              title={T.transcript.clearColorTip}
              aria-label={T.transcript.clearColor}
            >
              ×
            </button>
          )}
        </span>
      )}

      {hasCues && onResetLines && (
        <button
          type="button"
          onClick={onResetLines}
          title={T.transcript.autoLinesTip}
          className={`${CHIP_BTN} border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg`}
        >
          <span>{T.transcript.autoLines}</span>
        </button>
      )}

      {bleepCount > 0 && onClearBleeps && (
        <button
          type="button"
          onClick={onClearBleeps}
          title={T.transcript.clearBleepsTip}
          className={`${CHIP_BTN} border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg`}
        >
          <IconBleep size={12} />
          <span>{T.transcript.clearBleeps(bleepCount)}</span>
        </button>
      )}

      {stats.gapsTotal > 0 && onToggleAllGaps && (
        <button
          type="button"
          aria-pressed={stats.gapsCut === stats.gapsTotal}
          onClick={onToggleAllGaps}
          title={
            stats.gapsCut === stats.gapsTotal
              ? T.transcript.restoreGapsTip
              : T.transcript.cutGapsTip(stats.gapsTotal, fmtGap(jumpCut.gap))
          }
          className={`${CHIP_BTN} ${
            stats.gapsCut === stats.gapsTotal
              ? "border-firuze/45 bg-firuze/12 text-firuze hover:bg-firuze/18"
              : "border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg"
          }`}
        >
          <span className="text-[10px] leading-none" aria-hidden>
            ⏸
          </span>
          <span>
            {stats.gapsCut === stats.gapsTotal
              ? T.transcript.gapsCut(stats.gapsTotal)
              : T.transcript.cutGaps(stats.gapsTotal - stats.gapsCut)}
          </span>
        </button>
      )}

      {stats.fillersTotal > 0 && onToggleAllFillers && (
        <button
          type="button"
          aria-pressed={stats.fillersCut === stats.fillersTotal}
          onClick={onToggleAllFillers}
          title={
            stats.fillersCut === stats.fillersTotal
              ? T.transcript.restoreFillersTip
              : T.transcript.cutFillersTip(stats.fillersTotal)
          }
          className={`${CHIP_BTN} ${
            stats.fillersCut === stats.fillersTotal
              ? "border-amber-400/45 bg-amber-500/12 text-amber-300 light:text-amber-700 hover:bg-amber-500/18"
              : "border-line bg-well text-fg-2 hover:border-line-strong hover:bg-raised hover:text-fg"
          }`}
        >
          <span className="text-[10.5px] opacity-80" aria-hidden>
            {T.transcript.fillerIcon}
          </span>
          <span>
            {stats.fillersCut === stats.fillersTotal
              ? T.transcript.fillersCut(stats.fillersTotal)
              : T.transcript.cutFillers(stats.fillersTotal - stats.fillersCut)}
          </span>
        </button>
      )}

      {savedSec >= 0.05 && (
        <span
          className="ml-auto text-[11px] font-medium text-firuze tabular-nums [font-feature-settings:'tnum'_1]"
          title={T.transcript.savedTip(cutSummary!.count, fmtDuration(savedSec), clock(cutSummary!.before), clock(cutSummary!.after))}
        >
          −{savedSec < 60 ? fmtGap(savedSec) : fmtDuration(savedSec)}
        </span>
      )}
    </div>
  );
}
