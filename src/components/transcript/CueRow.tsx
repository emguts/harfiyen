import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Cue } from "../../lib/cues";
import { isFiller, isGapCut, isWordCut, type JumpCut } from "../../lib/cuts";
import { clock } from "../../lib/format";
import { speakerColor } from "../../lib/speakers";
import { IconCheck, IconClock, IconEdit, IconMerge, IconScissors, IconSpeaker, IconTrash, IconUndo } from "../icons";
import { Menu, MenuGroup, MenuItem, MenuTitle } from "../Menu";
import { TimingEditor } from "../TimingEditor";
import { IconButton } from "../ui";
import { formatNumber, T } from "../../i18n";

export const fmtGap = (s: number) => `${formatNumber(s >= 10 ? Math.round(s) : Number(s.toFixed(1)))} ${T.common.seconds}`;

/** Who says a line: one speaker per line, since lines break where the speaker changes. */
export const speakerOf = (c: Cue) => c.words[0]?.speaker;

/** Pick who says a line or a turn: the speakers, and a new one. */
function SpeakerMenu({
  names,
  current,
  title,
  align,
  onPick,
  trigger,
}: {
  names: string[];
  current: number;
  title: string;
  align: "left" | "right";
  onPick: (speaker: number) => void;
  trigger: (toggle: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen} align={align} width="w-[220px]" trigger={trigger(() => setOpen((o) => !o))}>
      <MenuGroup>
        <MenuTitle>{title}</MenuTitle>
        {names.map((n, i) => (
          <MenuItem
            key={i}
            onClick={() => {
              setOpen(false);
              if (i !== current) onPick(i);
            }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="size-2 shrink-0 rounded-full" style={{ background: speakerColor(i) }} />
              <span className="truncate">{n}</span>
            </span>
            {i === current && <IconCheck size={14} />}
          </MenuItem>
        ))}
      </MenuGroup>
      <MenuGroup>
        <MenuItem
          onClick={() => {
            setOpen(false);
            onPick(names.length);
          }}
        >
          {T.transcript.newSpeaker}
        </MenuItem>
      </MenuGroup>
    </Menu>
  );
}

function CueEditor({ initial, onDone }: { initial: string; onDone: (text: string | null) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(initial);
  useLayoutEffect(() => {
    const t = ref.current!;
    t.style.height = "0";
    t.style.height = `${t.scrollHeight}px`;
  }, [value]);
  useEffect(() => {
    const t = ref.current!;
    t.focus();
    t.setSelectionRange(t.value.length, t.value.length);
  }, []);
  return (
    <textarea
      ref={ref}
      className="-my-[3px] block w-full resize-none overflow-hidden rounded-ui-sm border border-cini bg-bg px-1.5 py-0.5 text-[15px] leading-[1.6] font-[560] text-fg outline-none [font-family:inherit]"
      value={value}
      spellCheck
      aria-label={T.transcript.editLine}
      onChange={(e) => setValue(e.target.value.replace(/\n/g, " "))}
      onBlur={() => onDone(value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          onDone(value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          onDone(null);
        }
      }}
    />
  );
}

export interface CueRowProps {
  cue: Cue;
  /** Index of the active word within this cue, or -1. */
  active: number;
  /** Words from this index on are still being decoded. */
  tentativeFrom: number;
  /** Per word: "1" inside a find hit, "2" inside the current one, else "0". Empty if none. */
  marks: string;
  /** Per word: "1" if currently touched by an in-progress drag-paint stroke, else "0". Empty if none. */
  paintMarks: string;
  /** Target cut state for words marked in `paintMarks`, or null when not painting. */
  paintCut: boolean | null;
  onSeek: (t: number) => void;
  onEdit?: (first: number, count: number, text: string) => void;
  onRetime?: (first: number, count: number, start: number, end: number) => void;
  onShift?: (first: number, count: number, seconds: number) => void;
  /** Present on every line but the last: joins this line with the next. */
  onMerge?: (nextFirst: number) => void;
  now: () => number;
  speakerNames?: string[];
  /** Set on the first line of a speaker's turn: where the turn ends. Its name shows above the line. */
  turnEnd?: number;
  onSpeaker?: (start: number, end: number, speaker: number) => void;
  jc: JumpCut;
  /** Silence duration before the first word of this cue, seconds. */
  firstGap: number;
  cutMode: boolean;
  selectedFrom: number;
  selectedTo: number;
  onWordClick: (idx: number, start: number) => void;
  onToggleWords?: (indices: number[], force?: boolean) => void;
  onToggleGap?: (index: number, force?: boolean) => void;
  onPaintStart?: (idx: number, targetCut: boolean) => void;
  onPaintMove?: (idx: number) => void;
}

export const CueRow = memo(
  function CueRow({
    cue,
    active,
    tentativeFrom,
    marks,
    paintMarks,
    paintCut,
    onSeek,
    onEdit,
    onRetime,
    onShift,
    onMerge,
    now,
    speakerNames,
    turnEnd,
    onSpeaker,
    jc,
    firstGap,
    cutMode,
    selectedFrom,
    selectedTo,
    onWordClick,
    onToggleWords,
    onToggleGap,
    onPaintStart,
    onPaintMove,
  }: CueRowProps) {
    const [editing, setEditing] = useState(false);
    const [timing, setTiming] = useState(false);
    const text = cue.words.map((w) => w.text).join(" ");
    const speaker = speakerNames ? speakerOf(cue) : undefined;
    const isCutAt = (i: number) =>
      paintMarks[i] === "1" && paintCut !== null ? paintCut : isWordCut(cue.words[i], jc);
    const allCueCut = cue.words.length > 0 && cue.words.every((_, i) => isCutAt(i));
    const finish = (value: string | null) => {
      setEditing(false);
      if (value !== null && value.trim() !== text) onEdit?.(cue.first, cue.words.length, value);
    };
    return (
      <li
        className={`cue-row group/cue relative grid scroll-m-10 grid-cols-[52px_minmax(0,1fr)] items-baseline border-l-2 py-1.5 pr-3.5 pl-0 transition-[background,border-color] duration-150 ease-[ease] ${
          active >= 0 ? "border-cini bg-linear-to-r from-cini-wash to-transparent to-75%" : "border-transparent"
        }`}
        data-start={cue.start}
      >
        {speaker !== undefined && turnEnd !== undefined && (
          <div className="col-span-2 pt-1 pb-0.5 pl-3">
            {onSpeaker ? (
              <SpeakerMenu
                names={speakerNames!}
                current={speaker}
                title={T.transcript.turnSpeaker}
                align="left"
                onPick={(s) => onSpeaker(cue.start, turnEnd, s)}
                trigger={(toggle) => (
                  <button
                    className="-mx-1.5 flex items-center gap-1.5 rounded-ui-sm border-0 bg-transparent px-1.5 py-0.5 text-[11.5px] font-semibold hover:bg-raised"
                    style={{ color: speakerColor(speaker) }}
                    onClick={toggle}
                    title={T.transcript.changeSpeaker}
                  >
                    <span className="size-2 rounded-full" style={{ background: speakerColor(speaker) }} />
                    {speakerNames![speaker]}
                  </button>
                )}
              />
            ) : (
              <span className="flex items-center gap-1.5 text-[11.5px] font-semibold" style={{ color: speakerColor(speaker) }}>
                <span className="size-2 rounded-full" style={{ background: speakerColor(speaker) }} />
                {speakerNames![speaker]}
              </span>
            )}
          </div>
        )}
        <button
          className={`justify-self-start border-0 bg-transparent py-0 pr-0 pl-3 text-[11px] font-medium tabular-nums transition-colors duration-150 ease-[ease] [font-feature-settings:'tnum'_1] hover:text-wave-played ${
            active >= 0 ? "text-wave-played" : allCueCut ? "text-fg-3/45 line-through" : "text-fg-3"
          }`}
          onClick={() => onSeek(cue.start)}
          aria-label={T.transcript.goTo(clock(cue.start))}
        >
          {clock(cue.start)}
        </button>
        {editing ? (
          <CueEditor initial={text} onDone={finish} />
        ) : (
          <p
            className={`m-0 font-[family-name:var(--read)] text-[14.5px] leading-[1.65] font-[480] tracking-[-0.008em] ${
              cutMode ? "select-none" : ""
            }`}
            onDoubleClick={() => !cutMode && onEdit && setEditing(true)}
          >
            {cue.words.map((w, i) => {
              const idx = cue.first + i;
              const decoded = i < tentativeFrom;
              const gap = i === 0 ? firstGap : Math.max(0, w.start - cue.words[i - 1].end);
              const showGap = !!onToggleGap && decoded && (gap >= jc.gap - 1e-6 || w.cutGap !== undefined) && gap >= 0.25;
              const gapCut = showGap && isGapCut(w, jc);
              const wordCut = decoded && isCutAt(i);
              const filler = decoded && !wordCut && isFiller(w.text);
              const inSel = !wordCut && selectedFrom >= 0 && idx >= selectedFrom && idx <= selectedTo;

              return (
                <span key={i}>
                  {showGap && (
                    <>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleGap(idx);
                        }}
                        title={
                          gapCut
                            ? T.transcript.gapCutTip(fmtGap(gap))
                            : T.transcript.gapTip(fmtGap(gap))
                        }
                        aria-label={T.transcript.gapLabel(fmtGap(gap), gapCut)}
                        className={`mx-0.5 inline-flex translate-y-[-0.5px] cursor-pointer items-center gap-1 rounded-full border px-1.5 py-0 text-[10.5px] leading-[1.45] font-medium tabular-nums select-none align-baseline transition-all duration-150 [font-feature-settings:'tnum'_1] ${
                          gapCut
                            ? "border-line-soft bg-transparent text-fg-3/45 line-through decoration-fg-3/65 hover:border-line hover:text-fg-2"
                            : "border-line bg-well text-fg-2 hover:border-firuze/60 hover:bg-raised hover:text-fg"
                        }`}
                      >
                        <span className="text-[9px] leading-none not-italic no-underline" aria-hidden>
                          ⏸
                        </span>
                        <span>{fmtGap(gap)}</span>
                      </button>{" "}
                    </>
                  )}
                  {w.br && i > 0 && (
                    <span className="mr-0.5 text-[11px] text-fg-3 select-none" title={T.transcript.lineBreakTip} aria-label={T.transcript.lineBreak}>
                      ↵
                    </span>
                  )}
                  <span
                    data-word-index={idx}
                    onPointerDown={
                      cutMode && onToggleWords && decoded
                        ? (e) => {
                            if (e.button !== 0) return;
                            e.preventDefault();
                            onPaintStart?.(idx, !wordCut);
                          }
                        : undefined
                    }
                    onPointerEnter={
                      cutMode && onToggleWords && decoded
                        ? (e) => {
                            if (e.buttons === 1) onPaintMove?.(idx);
                          }
                        : undefined
                    }
                    onClick={(e) => {
                      if (cutMode && onToggleWords && decoded) {
                        e.preventDefault();
                        return;
                      }
                      if (onToggleWords && decoded && e.altKey) {
                        e.preventDefault();
                        onToggleWords([idx]);
                        return;
                      }
                      if (onToggleWords && decoded && wordCut && !e.shiftKey) {
                        e.preventDefault();
                        onToggleWords([idx], false);
                        return;
                      }
                      onWordClick(idx, w.start);
                    }}
                    title={
                      w.bleep && !wordCut
                        ? T.transcript.bleepedTip
                        : wordCut
                          ? T.transcript.cutTip
                          : cutMode
                            ? T.transcript.cutModeTip
                            : filler
                              ? T.transcript.fillerTip
                              : undefined
                    }
                    style={w.color && !wordCut && !w.bleep ? { textDecoration: `underline 2px ${w.color}`, textUnderlineOffset: 3 } : undefined}
                    className={`-mx-px inline-block cursor-pointer rounded-[4px] px-[3px] py-px transition-[background,color,opacity] duration-150 ease-[ease] hover:bg-raised motion-reduce:transition-none ${
                      i === active && !wordCut
                        ? "bg-cini font-[550] text-white shadow-[0_1px_4px_rgba(71,109,230,0.4)]"
                        : w.bleep && !wordCut
                          ? "bg-orange-500/15 text-orange-300 light:text-orange-700 underline decoration-orange-400/80 decoration-wavy underline-offset-[3.5px]"
                          : wordCut
                            ? "text-fg-3/45 line-through decoration-fg-3/75 hover:text-fg-2"
                            : marks[i] === "2"
                              ? "bg-[#e8b54a] text-[#1a1408]"
                              : marks[i] === "1"
                                ? "bg-[rgba(232,181,74,0.22)]"
                                : !decoded
                                  ? "text-firuze"
                                  : inSel
                                    ? "bg-cini-wash ring-1 ring-cini/50"
                                    : filler
                                      ? "bg-amber-500/10 text-fg-2 underline decoration-amber-400/75 decoration-dotted underline-offset-[3.5px]"
                                      : ""
                    }`}
                  >
                    {w.text}
                  </span>{" "}
                </span>
              );
            })}
          </p>
        )}
        {onEdit && !editing && (
          <span className="absolute top-[3px] right-1.5 hidden gap-0.5 rounded-ui bg-raised p-0.5 group-hover/cue:flex focus-within:flex">
            <IconButton onClick={() => setEditing(true)} title={T.transcript.editTip} aria-label={T.transcript.editLine}>
              <IconEdit />
            </IconButton>
            {speaker !== undefined && onSpeaker && (
              <SpeakerMenu
                names={speakerNames!}
                current={speaker}
                title={T.transcript.lineSpeaker}
                align="right"
                onPick={(s) => onSpeaker(cue.start, cue.end, s)}
                trigger={(toggle) => (
                  <IconButton onClick={toggle} title={T.transcript.lineSpeakerTip} aria-label={T.transcript.lineSpeakerLabel}>
                    <IconSpeaker />
                  </IconButton>
                )}
              />
            )}
            {onRetime && onShift && (
              <IconButton onClick={() => setTiming((t) => !t)} title={T.transcript.timeTip} aria-label={T.transcript.timeLabel}>
                <IconClock />
              </IconButton>
            )}
            {onMerge && (
              <IconButton onClick={() => onMerge(cue.first + cue.words.length)} title={T.transcript.mergeTip} aria-label={T.transcript.mergeLabel}>
                <IconMerge />
              </IconButton>
            )}
            {onToggleWords ? (
              <IconButton
                onClick={() =>
                  onToggleWords(
                    Array.from({ length: cue.words.length }, (_, k) => cue.first + k),
                    !allCueCut,
                  )
                }
                title={allCueCut ? T.transcript.restoreLine : T.transcript.cutLine}
                aria-label={allCueCut ? T.transcript.restoreLine : T.transcript.cutLine}
              >
                {allCueCut ? <IconUndo /> : <IconScissors />}
              </IconButton>
            ) : (
              <IconButton onClick={() => onEdit(cue.first, cue.words.length, "")} title={T.transcript.deleteLine} aria-label={T.transcript.deleteLine}>
                <IconTrash />
              </IconButton>
            )}
          </span>
        )}
        {timing && onRetime && onShift && (
          <TimingEditor cue={cue} now={now} onRetime={onRetime} onShift={onShift} onClose={() => setTiming(false)} />
        )}
      </li>
    );
  },
  // Cues are rebuilt on every progress update; only re-render rows that actually changed.
  (a, b) =>
    a.active === b.active &&
    a.tentativeFrom === b.tentativeFrom &&
    a.marks === b.marks &&
    a.paintMarks === b.paintMarks &&
    a.paintCut === b.paintCut &&
    a.onSeek === b.onSeek &&
    a.onEdit === b.onEdit &&
    a.onRetime === b.onRetime &&
    a.onShift === b.onShift &&
    a.onMerge === b.onMerge &&
    a.now === b.now &&
    a.speakerNames === b.speakerNames &&
    a.turnEnd === b.turnEnd &&
    a.onSpeaker === b.onSpeaker &&
    a.jc.on === b.jc.on &&
    a.jc.gap === b.jc.gap &&
    a.jc.pad === b.jc.pad &&
    a.jc.fillers === b.jc.fillers &&
    a.firstGap === b.firstGap &&
    a.cutMode === b.cutMode &&
    a.selectedFrom === b.selectedFrom &&
    a.selectedTo === b.selectedTo &&
    a.onWordClick === b.onWordClick &&
    a.onToggleWords === b.onToggleWords &&
    a.onToggleGap === b.onToggleGap &&
    a.onPaintStart === b.onPaintStart &&
    a.onPaintMove === b.onPaintMove &&
    // Same cue object (the cues were not rebuilt): skip the per-word walk.
    (a.cue === b.cue ||
      (a.cue.first === b.cue.first &&
        a.cue.start === b.cue.start &&
        a.cue.end === b.cue.end &&
        a.cue.words.length === b.cue.words.length &&
        a.cue.words.every((w, i) => w === b.cue.words[i]))),
);
