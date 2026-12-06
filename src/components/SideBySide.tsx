import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Word } from "../engine";
import { clock } from "../lib/format";
import { pairLines, type LinePair } from "../lib/translation";
import { IconEdit } from "./icons";
import { T } from "../i18n";

interface Props {
  source: Word[];
  target: Word[];
  /** Language codes shown over the columns. */
  sourceLabel: string;
  targetLabel: string;
  time: number;
  /** Optional external playback time subscription (re-renders only when the active line changes). */
  subscribeTime?: (cb: () => void) => () => void;
  /** Optional live time getter paired with `subscribeTime`. */
  getTime?: () => number;
  playing: boolean;
  onSeek: (t: number) => void;
  /** Words first..first+count-1 replaced by text; with count 0 the text is new (inserted at first). */
  onEditSource?: (first: number, count: number, text: string) => void;
  onEditTarget?: (first: number, count: number, text: string, line: { start: number; end: number }) => void;
}

const NOOP_SUBSCRIBE = () => () => {};

/** Index of the last line starting at or before `t` (binary search), or -1. */
function activePairIndex(pairs: LinePair[], t: number): number {
  let lo = 0;
  let hi = pairs.length - 1;
  let active = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pairs[mid].line.start <= t) {
      active = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (active >= 0 && active === pairs.length - 1 && t > pairs[active].line.end + 0.25) return -1;
  return active;
}

/** Same behaviour as the transcript's line editor: Enter saves, Escape cancels, newlines become spaces. */
function CellEditor({ initial, onDone }: { initial: string; onDone: (text: string | null) => void }) {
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
      className="-my-[3px] block w-full resize-none overflow-hidden rounded-ui-sm border border-cini bg-bg px-1.5 py-0.5 text-[14.5px] leading-[1.6] font-[560] text-fg outline-none [font-family:inherit]"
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

/** One text cell: shows the text, edits on double-click or the pencil. */
function Cell({
  text,
  editable,
  placeholder,
  onSave,
}: {
  text: string;
  editable: boolean;
  placeholder?: string;
  onSave: (text: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  if (editing)
    return (
      <CellEditor
        initial={text}
        onDone={(v) => {
          setEditing(false);
          if (v !== null && v.trim() !== text) onSave(v);
        }}
      />
    );
  return (
    <div className="group/cell relative min-w-0 pr-5" onDoubleClick={() => editable && setEditing(true)}>
      <p
        className={`m-0 font-[family-name:var(--read)] text-[14.5px] leading-[1.65] font-[480] tracking-[-0.008em] ${
          text ? "" : "text-fg-3/60 italic"
        }`}
      >
        {text || placeholder}
      </p>
      {editable && (
        <button
          className="absolute top-0.5 right-0 flex size-5 items-center justify-center rounded-ui-sm border-0 bg-transparent text-fg-3 opacity-0 transition-opacity group-hover/cell:opacity-100 hover:text-fg focus-visible:opacity-100"
          onClick={() => setEditing(true)}
          title={T.transcript.editTip}
          aria-label={T.transcript.editLine}
        >
          <IconEdit size={13} />
        </button>
      )}
    </div>
  );
}

const Row = memo(function Row({
  pair,
  text,
  targetText,
  active,
  onSeek,
  onEditSource,
  onEditTarget,
}: {
  pair: LinePair;
  text: string;
  targetText: string;
  active: boolean;
  onSeek: (t: number) => void;
  onEditSource?: Props["onEditSource"];
  onEditTarget?: Props["onEditTarget"];
}) {
  const { line, first, count } = pair;
  return (
    <li
      className={`grid scroll-m-10 grid-cols-[52px_minmax(0,1fr)_minmax(0,1fr)] items-baseline gap-x-3 border-l-2 py-1.5 pr-3.5 pl-0 transition-[background,border-color] duration-150 ease-[ease] ${
        active ? "border-cini bg-linear-to-r from-cini-wash to-transparent to-75%" : "border-transparent"
      }`}
      data-start={line.start}
    >
      <button
        className={`justify-self-start border-0 bg-transparent py-0 pr-0 pl-3 text-[11px] font-medium tabular-nums transition-colors duration-150 ease-[ease] [font-feature-settings:'tnum'_1] hover:text-wave-played ${
          active ? "text-wave-played" : "text-fg-3"
        }`}
        onClick={() => onSeek(line.start)}
        aria-label={`${clock(line.start)} konumuna git`}
      >
        {clock(line.start)}
      </button>
      <Cell
        text={text}
        editable={!!onEditSource}
        onSave={(v) => onEditSource?.(line.first, line.words.length, v)}
      />
      <Cell
        text={targetText}
        editable={!!onEditTarget}
        placeholder={T.shell.noTranslation}
        onSave={(v) => onEditTarget?.(first, count, v, { start: line.start, end: line.end })}
      />
    </li>
  );
});

/** The transcript and its translation line by line, both editable. */
export function SideBySide({
  source,
  target,
  sourceLabel,
  targetLabel,
  time,
  subscribeTime,
  getTime,
  playing,
  onSeek,
  onEditSource,
  onEditTarget,
}: Props) {
  const pairs = useMemo(() => pairLines(source, target), [source, target]);
  const texts = useMemo(
    () =>
      pairs.map((p) => ({
        src: p.line.words.map((w) => w.text).join(" "),
        dst: target.slice(p.first, p.first + p.count).map((w) => w.text).join(" "),
      })),
    [pairs, target],
  );

  // Subscribe only to active line index changes when external time subscription is provided.
  const subscribe = subscribeTime ?? NOOP_SUBSCRIBE;
  const getActiveSnapshot = useCallback(
    () => activePairIndex(pairs, getTime ? getTime() : time),
    [pairs, getTime, time],
  );
  const active = useSyncExternalStore(subscribe, getActiveSnapshot);

  const list = useRef<HTMLUListElement>(null);
  // Follow playback: keep the active row in view while playing, but not for a few seconds after the reader
  // scrolled by hand (as the transcript does). The list scrolls inside its panel ([data-scroll]).
  const userScrolledAt = useRef(0);
  useEffect(() => {
    const el = list.current?.closest("[data-scroll]");
    if (!el) return;
    const onUser = () => (userScrolledAt.current = Date.now());
    el.addEventListener("wheel", onUser, { passive: true });
    el.addEventListener("touchmove", onUser, { passive: true });
    return () => {
      el.removeEventListener("wheel", onUser);
      el.removeEventListener("touchmove", onUser);
    };
  }, []);
  useEffect(() => {
    if (!playing || active < 0 || Date.now() - userScrolledAt.current < 4000) return;
    list.current?.children[active]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active, playing]);

  return (
    <div>
      <div className="sticky top-0 z-10 grid grid-cols-[52px_minmax(0,1fr)_minmax(0,1fr)] gap-x-3 border-b border-line-soft bg-pane/95 py-1 pr-3.5 text-[10.5px] font-semibold tracking-[0.02em] text-fg-3">
        <span />
        <span>{sourceLabel}</span>
        <span>{targetLabel}</span>
      </div>
      <ul ref={list} className="m-0 list-none p-0 pb-6">
        {pairs.map((p, i) => (
          <Row
            key={p.line.first}
            pair={p}
            text={texts[i].src}
            targetText={texts[i].dst}
            active={i === active}
            onSeek={onSeek}
            onEditSource={onEditSource}
            onEditTarget={onEditTarget}
          />
        ))}
      </ul>
    </div>
  );
}
