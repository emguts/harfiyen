import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactElement } from "react";
import type { Word } from "../engine";
import { buildCues, importedCues, READING_RULES, type Cue } from "../lib/cues";
import { DEFAULT_JUMP_CUT, isFiller, isGapCut, isWordCut, wordGap, type JumpCut } from "../lib/cuts";
import type { Match } from "../lib/find";
import type { LinePos } from "../lib/lineStyle";
import { CueRow, speakerOf } from "./transcript/CueRow";
import { TranscriptToolbar } from "./transcript/TranscriptToolbar";
import { useTranscriptSelection } from "./transcript/useTranscriptSelection";
import { EmptyNote } from "./ui";
import { T } from "../i18n";

interface Props {
  words: Word[];
  tentative: Word[];
  running: boolean;
  /** Running, but the model is still loading. */
  waiting?: boolean;
  time: number;
  /** Optional external playback time subscription (re-renders only when the active word changes). */
  subscribeTime?: (cb: () => void) => () => void;
  /** Optional live time getter paired with `subscribeTime`. */
  getTime?: () => number;
  playing: boolean;
  onSeek: (t: number) => void;
  /** Present when the transcript can be edited (decoding finished). */
  onEdit?: (first: number, count: number, text: string) => void;
  /** Present with onEdit: words first..first+count-1 placed in start..end, or moved by seconds. */
  onRetime?: (first: number, count: number, start: number, end: number) => void;
  onShift?: (first: number, count: number, seconds: number) => void;
  /** Find hits to mark, and which one is current. */
  found?: { matches: Match[]; current: number };
  /** Language of the words, for the spelling check while editing. */
  lang: string;
  /** The speakers' names, when they were told apart (the words then carry `speaker`). */
  speakerNames?: string[];
  /** Present with speakerNames when they can be changed: start..end is said by `speaker` (a new number adds one). */
  onSpeaker?: (start: number, end: number, speaker: number) => void;
  /** Jump-cut rules and callbacks for transcript-based video editing. */
  jumpCut?: JumpCut;
  spanStart?: number;
  onToggleWords?: (indices: number[], force?: boolean) => void;
  /** Optional coalesced commit for a drag-paint stroke (defaults to `onToggleWords`). */
  onBatchCommit?: (indices: number[], force: boolean) => void;
  onToggleGap?: (index: number, force?: boolean) => void;
  onToggleAllFillers?: () => void;
  onToggleAllGaps?: () => void;
  /** Bleeps (censors) the words at `indices`, or takes the bleep off (toggles when `force` is omitted). */
  onToggleBleep?: (indices: number[], force?: boolean) => void;
  /** A new line starts at the word `index`. */
  onSplitLine?: (index: number) => void;
  /** Joins the line ending before words[nextFirst] with the one starting there. */
  onMergeLine?: (nextFirst: number) => void;
  /** Back to automatic lines. */
  onResetLines?: () => void;
  /** Starts the second row of the selected word's subtitle at it, or takes that break off (Shift+Enter). */
  onToggleBreak?: (index: number) => void;
  /** Takes the bleep off every word. */
  onClearBleeps?: () => void;
  /** Puts the subtitles of the words at `indices` at `pos` on screen, or back where the style puts them. */
  onLinePos?: (indices: number[], pos: LinePos | undefined) => void;
  /** Colours the words at `indices`, or gives them the style's colour back. */
  onWordColor?: (indices: number[], color: string | undefined) => void;
  cutSummary?: { count: number; before: number; after: number } | null;
}

const NOOP_SUBSCRIBE = () => () => {};

/**
 * Brings row `el` into view. Rows off screen are laid out at an estimated height (content-visibility, see
 * `.cue-row` in index.css) until they are first shown, so an instant jump far away is checked once more on the
 * next frame, when the rows around the target have their real heights.
 */
function scrollToRow(el: Element | null | undefined, opts: ScrollIntoViewOptions) {
  if (!el) return;
  el.scrollIntoView(opts);
  if (opts.behavior !== "smooth") requestAnimationFrame(() => el.isConnected && el.scrollIntoView(opts));
}

/** Index of the word being spoken at time t, or -1 (binary search). */
function activeIndex(words: Word[], t: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].start <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans >= 0 && t < words[ans].end + 0.25 ? ans : -1;
}

/** Index of the cue containing word index `wordIdx`, or -1 (binary search). */
function cueIndexForWord(cues: Cue[], wordIdx: number): number {
  if (wordIdx < 0 || !cues.length) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid];
    if (wordIdx < c.first) hi = mid - 1;
    else if (wordIdx >= c.first + c.words.length) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export function Transcript({
  words,
  tentative,
  running,
  waiting,
  time,
  subscribeTime,
  getTime,
  playing,
  onSeek,
  onEdit,
  onRetime,
  onShift,
  found,
  lang,
  speakerNames,
  onSpeaker,
  jumpCut = DEFAULT_JUMP_CUT,
  spanStart = 0,
  onToggleWords,
  onBatchCommit,
  onToggleGap,
  onToggleAllFillers,
  onToggleAllGaps,
  onToggleBleep,
  onSplitLine,
  onMergeLine,
  onResetLines,
  onToggleBreak,
  onClearBleeps,
  onLinePos,
  onWordColor,
  cutSummary,
}: Props) {
  // The playhead for "Şu an" buttons, without re-rendering rows as it moves.
  const timeRef = useRef(time);
  timeRef.current = time;
  const getTimeRef = useRef(getTime);
  getTimeRef.current = getTime;
  const now = useCallback(() => getTimeRef.current?.() ?? timeRef.current, []);

  const all = useMemo(() => (tentative.length ? words.concat(tentative) : words), [words, tentative]);
  const cues = useMemo(() => importedCues(all) ?? buildCues(all, READING_RULES), [all]);

  const list = useRef<HTMLOListElement>(null);
  const wordCount = words.length;
  const hasSelectionActions = !!(
    onToggleWords ||
    onToggleBleep ||
    onSplitLine ||
    onToggleBreak ||
    onLinePos ||
    onWordColor
  );

  const { cutMode, setCutMode, selection, paint, onPaintStart, onPaintMove, onWordClick } = useTranscriptSelection({
    listRef: list,
    wordCount: words.length,
    cues,
    hasSelectionActions,
    onSeek,
    onToggleWords,
    onBatchCommit,
    onToggleBleep,
    onSplitLine,
    onToggleBreak,
  });

  // Subscribe only to active word index changes when external time subscription is provided.
  const subscribe = subscribeTime ?? NOOP_SUBSCRIBE;
  const getActiveSnapshot = useCallback(() => {
    const t = getTime ? getTime() : time;
    return playing || t > 0 ? activeIndex(all, t) : -1;
  }, [all, playing, getTime, time]);
  const active = useSyncExternalStore(subscribe, getActiveSnapshot);

  // Stats for fillers and long silences across the decoded transcript.
  const stats = useMemo(() => {
    let fillersTotal = 0;
    let fillersCut = 0;
    let gapsTotal = 0;
    let gapsCut = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (isFiller(w.text)) {
        fillersTotal++;
        if (isWordCut(w, jumpCut)) fillersCut++;
      }
      if (wordGap(words, i, spanStart) >= jumpCut.gap - 1e-6) {
        gapsTotal++;
        if (isGapCut(w, jumpCut)) gapsCut++;
      }
    }
    return { fillersTotal, fillersCut, gapsTotal, gapsCut };
  }, [words, jumpCut, spanStart]);

  const bleepCount = useMemo(() => words.reduce((n, w) => n + (w.bleep ? 1 : 0), 0), [words]);
  const hasCues = useMemo(() => words.some((w) => w.cue || w.br), [words]);

  // Per cue, a string of find marks (see CueRow); "" where nothing is marked.
  const marks = useMemo(() => {
    if (!found?.matches.length) return null;
    const m = new Uint8Array(all.length);
    found.matches.forEach((h, k) => m.fill(k === found.current ? 2 : 1, h.first, h.last + 1));
    return cues.map((c) => {
      const part = m.subarray(c.first, c.first + c.words.length);
      return part.some(Boolean) ? part.join("") : "";
    });
  }, [all, cues, found]);

  // Per cue that starts a speaker's turn, where the turn ends.
  const turnEnds = useMemo(() => {
    if (!speakerNames) return null;
    const out = new Map<number, number>();
    let start = -1;
    cues.forEach((c, i) => {
      if (i === 0 || speakerOf(c) !== speakerOf(cues[i - 1])) start = i;
      out.set(start, c.end);
    });
    return out;
  }, [cues, speakerNames]);

  /**
   * One row's element. Everything a row shows but the playhead is settled here, so the row list below is built
   * once per edit / selection / find change and not on every active-word change during playback.
   */
  const renderRow = useCallback(
    (i: number, activeAt: number): ReactElement => {
      const c = cues[i];
      const end = c.first + c.words.length;
      const inSel = !!selection && selection[1] >= c.first && selection[0] < end;
      let paintMarks = "";
      if (paint && paint.max >= c.first && paint.min < end) {
        let any = false;
        let bits = "";
        for (let k = 0; k < c.words.length; k++) {
          const hitPaint = paint.indices.has(c.first + k);
          if (hitPaint) any = true;
          bits += hitPaint ? "1" : "0";
        }
        if (any) paintMarks = bits;
      }
      return (
        <CueRow
          key={c.first}
          cue={c}
          active={activeAt}
          tentativeFrom={Math.min(c.words.length, Math.max(0, wordCount - c.first))}
          marks={marks?.[i] ?? ""}
          paintMarks={paintMarks}
          paintCut={paintMarks && paint ? paint.target : null}
          onSeek={onSeek}
          onEdit={onEdit}
          onRetime={onRetime}
          onShift={onShift}
          onMerge={i < cues.length - 1 ? onMergeLine : undefined}
          now={now}
          speakerNames={speakerNames}
          turnEnd={turnEnds?.get(i)}
          onSpeaker={onSpeaker}
          jc={jumpCut}
          firstGap={wordGap(all, c.first, spanStart)}
          cutMode={cutMode}
          selectedFrom={inSel ? selection[0] : -1}
          selectedTo={inSel ? selection[1] : -1}
          onWordClick={onWordClick}
          onToggleWords={onToggleWords}
          onToggleGap={onToggleGap}
          onPaintStart={onPaintStart}
          onPaintMove={onPaintMove}
        />
      );
    },
    [
      cues,
      all,
      wordCount,
      selection,
      paint,
      marks,
      turnEnds,
      onSeek,
      onEdit,
      onRetime,
      onShift,
      onMergeLine,
      now,
      speakerNames,
      onSpeaker,
      jumpCut,
      spanStart,
      cutMode,
      onWordClick,
      onToggleWords,
      onToggleGap,
      onPaintStart,
      onPaintMove,
    ],
  );
  // Every row with no active word. The element objects stay the same while only the playhead moves, so React
  // skips those rows outright (not even CueRow's prop comparison runs).
  const rows = useMemo(() => cues.map((_, i) => renderRow(i, -1)), [cues, renderRow]);

  const userScrolledAt = useRef(0);

  // Follow the playhead, unless the reader scrolled on their own recently.
  const activeCue = cueIndexForWord(cues, active);
  // Swap in the active row; the previous active row gets its idle element back and re-renders once.
  let body = rows;
  if (activeCue >= 0) {
    body = rows.slice();
    body[activeCue] = renderRow(activeCue, active - cues[activeCue].first);
  }
  useEffect(() => {
    if (activeCue < 0 || !playing || Date.now() - userScrolledAt.current < 4000) return;
    scrollToRow(list.current?.children[activeCue], { block: "nearest", behavior: "smooth" });
  }, [activeCue, playing]);

  // Bring the current find hit into view.
  const hit = found?.matches[found.current]?.first ?? -1;
  const hitCue = cueIndexForWord(cues, hit);
  useEffect(() => {
    if (hitCue >= 0) scrollToRow(list.current?.children[hitCue], { block: "nearest" });
  }, [hitCue, hit]);

  // While decoding, keep the newest line in view if the reader is at the end.
  const nearEnd = useRef(true);
  const hasRows = all.length > 0;
  useEffect(() => {
    const el = list.current?.closest("[data-scroll]");
    if (!el) return;
    const onScroll = () => {
      nearEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    };
    const onUser = () => (userScrolledAt.current = Date.now());
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onUser, { passive: true });
    el.addEventListener("touchmove", onUser, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onUser);
      el.removeEventListener("touchmove", onUser);
    };
  }, [hasRows]);
  useEffect(() => {
    if (running && !playing && nearEnd.current) {
      scrollToRow(list.current?.lastElementChild, { block: "end" });
    }
  }, [cues.length, running, playing]);

  if (!all.length) {
    return (
      <EmptyNote aria-live="polite">
        {waiting
          ? T.transcript.waitingModel
          : running
            ? T.transcript.waitingSpeech
            : T.transcript.noSpeech}
      </EmptyNote>
    );
  }

  const showToolbar =
    (hasSelectionActions || !!onResetLines || !!onClearBleeps || !!onToggleAllGaps || !!onToggleAllFillers) &&
    !running &&
    words.length > 0;

  return (
    <div>
      {showToolbar && (
        <TranscriptToolbar
          words={words}
          cues={cues}
          jumpCut={jumpCut}
          cutMode={cutMode}
          onToggleCutMode={() => setCutMode((v) => !v)}
          selection={selection}
          hasCues={hasCues}
          bleepCount={bleepCount}
          stats={stats}
          cutSummary={cutSummary}
          onToggleWords={onToggleWords}
          onToggleBleep={onToggleBleep}
          onSplitLine={onSplitLine}
          onResetLines={onResetLines}
          onToggleBreak={onToggleBreak}
          onClearBleeps={onClearBleeps}
          onLinePos={onLinePos}
          onWordColor={onWordColor}
          onToggleAllGaps={onToggleAllGaps}
          onToggleAllFillers={onToggleAllFillers}
        />
      )}

      <ol className="m-0 list-none p-0 pb-6" ref={list} lang={lang}>
        {body}
      </ol>
    </div>
  );
}
