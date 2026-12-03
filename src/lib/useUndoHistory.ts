import { useCallback, useEffect, useRef, useState } from "react";
import type { Word } from "../engine";
import { replaceRange } from "./edit";
import { assign as assignSpeaker, type Speakers } from "./speakers";
import { shiftAll } from "./timing";
import { insertLine, type Translation } from "./translation";
import type { Job } from "./useTranscriber";

/** Cap undo snapshots so drag-editing or long sessions cannot grow RAM unboundedly. */
const MAX_UNDO = 50;

export type UndoEntry =
  | { jobId: number; en: boolean; words: Word[]; translation?: Translation }
  | { jobId: number; speakers: Speakers | undefined }
  | { jobId: number; prevTranslation: Translation | undefined };

/**
 * Bounded transcript/translation/speaker undo stack (⌘Z / Ctrl+Z) and commit helpers.
 * Stores raw `Word[]` arrays (without ephemeral speaker labels) and resets stale video burns on undo.
 */
export function useUndoHistory({
  job,
  words,
  shown,
  translation,
  translated,
  speakers,
  burnDone,
  resetBurn,
  setWords,
  setTranslation,
  setSpeakers,
  setShowEn,
}: {
  job: Job | null;
  words: Word[];
  shown: Word[];
  translation: Translation | undefined;
  translated: boolean;
  speakers: Speakers | undefined;
  burnDone: boolean;
  resetBurn: () => void;
  setWords: (words: Word[]) => void;
  setTranslation: (jobId: number, t: Translation | undefined) => void;
  setSpeakers: (jobId: number, s: Speakers | undefined) => void;
  setShowEn: (en: boolean) => void;
}) {
  const history = useRef<UndoEntry[]>([]);
  const [canUndo, setCanUndo] = useState(false);

  const push = useCallback((entry: UndoEntry) => {
    const h = history.current;
    h.push(entry);
    if (h.length > MAX_UNDO) h.splice(0, h.length - MAX_UNDO);
    setCanUndo(true);
  }, []);

  const clear = useCallback(() => {
    history.current = [];
    setCanUndo(false);
  }, []);

  useEffect(() => {
    clear();
  }, [job?.id, clear]);

  const commitWords = useCallback(
    (next: Word[]) => {
      if (!job || next === shown) return;
      // Store raw words without ephemeral labelWords() speaker tags.
      const raw = translated && translation ? translation.words : words;
      push({ jobId: job.id, en: translated, words: raw });
      if (translated && translation) setTranslation(job.id, { ...translation, words: next });
      else setWords(next);
      if (burnDone) resetBurn();
    },
    [job, shown, translated, translation, words, push, setTranslation, setWords, burnDone, resetBurn],
  );

  const onEditSource = useCallback(
    (first: number, count: number, text: string) => {
      if (!job) return;
      const next = replaceRange(words, first, count, text);
      if (next === words) return;
      push({ jobId: job.id, en: false, words });
      setWords(next);
      if (burnDone) resetBurn();
    },
    [job, words, push, setWords, burnDone, resetBurn],
  );

  const onEditTarget = useCallback(
    (first: number, count: number, text: string, line: { start: number; end: number }) => {
      if (!job || !translation) return;
      const next = count
        ? replaceRange(translation.words, first, count, text)
        : insertLine(translation.words, first, text, line.start, line.end);
      if (next === translation.words) return;
      push({ jobId: job.id, en: true, words: translation.words });
      setTranslation(job.id, { ...translation, words: next });
      if (burnDone) resetBurn();
    },
    [job, translation, push, setTranslation, burnDone, resetBurn],
  );

  /** Every caption moved: the transcript and its translation together, so they stay in step; one undo. */
  const onShiftAll = useCallback(
    (seconds: number) => {
      if (!job) return;
      const first = Math.min(words[0]?.start ?? Infinity, translation?.words[0]?.start ?? Infinity);
      const d = Math.max(seconds, -(Number.isFinite(first) ? first : 0));
      if (!d) return;
      push({ jobId: job.id, en: false, words, translation });
      setWords(shiftAll(words, d));
      if (translation) {
        setTranslation(job.id, { ...translation, words: shiftAll(translation.words, d) });
      }
      if (burnDone) resetBurn();
    },
    [job, words, translation, push, setWords, setTranslation, burnDone, resetBurn],
  );

  /** A change to who speaks, with undo. */
  const commitSpeakers = useCallback(
    (next: Speakers | undefined) => {
      if (!job) return;
      push({ jobId: job.id, speakers: job.speakers });
      setSpeakers(job.id, next);
      if (burnDone) resetBurn();
    },
    [job, push, setSpeakers, burnDone, resetBurn],
  );

  const onSpeaker = useCallback(
    (start: number, end: number, speaker: number) =>
      speakers && commitSpeakers(assignSpeaker(speakers, start, end, speaker)),
    [speakers, commitSpeakers],
  );

  const undo = useCallback(() => {
    const h = history.current;
    while (h.length && h[h.length - 1].jobId !== job?.id) h.pop();
    const prev = h.pop();
    if (!prev || !job) {
      setCanUndo(false);
      return;
    }
    if ("speakers" in prev) {
      setSpeakers(job.id, prev.speakers);
    } else if ("prevTranslation" in prev) {
      setTranslation(job.id, prev.prevTranslation);
      if (!prev.prevTranslation) setShowEn(false);
    } else if (prev.en && (prev.translation ?? job.translation)) {
      // A replaced translation comes back whole, language included; an edit only brings back its words.
      setTranslation(job.id, prev.translation ?? { ...job.translation!, words: prev.words });
      setShowEn(true);
    } else if (!prev.en) {
      setWords(prev.words);
      if (prev.translation) setTranslation(job.id, prev.translation);
      else setShowEn(false);
    }
    resetBurn();
    setCanUndo(h.some((e) => e.jobId === job.id));
  }, [job, setWords, setTranslation, setSpeakers, setShowEn, resetBurn]);

  return {
    canUndo,
    push,
    clear,
    commitWords,
    onEditSource,
    onEditTarget,
    onShiftAll,
    commitSpeakers,
    onSpeaker,
    undo,
  };
}
