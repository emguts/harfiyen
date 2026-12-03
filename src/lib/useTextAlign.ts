import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Word } from "../engine";
import { modelInfo, type ModelId } from "../models";
import { alignText, applySpans, existingCues, placeByLines, planSpans, tapAlign, type TextTiming } from "./align";
import { sourceKey, type Translation, type TranslationLang } from "./translation";
import type { Player } from "./usePlayer";
import type { Job, TimeRange } from "./useTranscriber";
import type { UndoEntry } from "./useUndoHistory";

/**
 * Handles pasted-text alignment (lyrics/script matching, 1-to-1 line placement, tap timing,
 * and optional Whisper audio refinement), guarded against stale job/word changes across async awaits.
 */
export function useTextAlign({
  job,
  words,
  sourceLang,
  model,
  editable,
  translated,
  isTts,
  fileDuration,
  trim,
  player,
  alignAudio,
  commitWords,
  pushUndo,
  setTranslation,
  setShowEn,
  burnDone,
  resetBurn,
}: {
  job: Job | null;
  words: Word[];
  sourceLang: string;
  model: ModelId;
  editable: boolean;
  translated: boolean;
  isTts: boolean;
  fileDuration: number;
  trim: TimeRange | null;
  player: Player;
  alignAudio: (
    file: File,
    lang: string,
    spans: { start: number; end: number; words: string[]; lineStarts?: boolean[] }[],
    vocals?: boolean,
  ) => Promise<({ start: number; end: number }[] | null)[]>;
  commitWords: (next: Word[]) => void;
  pushUndo: (entry: UndoEntry) => void;
  setTranslation: (jobId: number, t: Translation | undefined) => void;
  setShowEn: (en: boolean) => void;
  burnDone: boolean;
  resetBurn: () => void;
}) {
  const [aligning, setAligning] = useState(false);
  const [alignDraft, setAlignDraft] = useState("");
  const canAlign = editable && !translated && !isTts;

  useEffect(() => {
    setAligning(false);
  }, [job?.id]);

  const resetAlign = useCallback(() => {
    setAligning(false);
    setAlignDraft("");
  }, []);

  /** Why Whisper cannot look for the words in the audio ("Sesle ince ayar"), or null. */
  const refineIssue = !job?.file
    ? "Bu projede ses dosyası yok."
    : modelInfo(model).engine !== "whisper"
      ? "Whisper gerekir: model menüsünden Whisper'ı seç (döküm yeniden yapılmaz)."
      : null;

  // Refs prevent stale closures after awaiting Whisper audio refinement.
  const latestRef = useRef({ job, words, commitWords });
  latestRef.current = { job, words, commitWords };

  const placeText = useCallback(
    async (time: (heard: Word[]) => TextTiming, refine: boolean): Promise<string | null> => {
      if (!job) return null;
      const jobId = job.id;
      const snapshotWords = words;
      try {
        const timing = time(snapshotWords);
        let next = timing.words;
        if (refine && job.file && !refineIssue) {
          const spans = planSpans(timing, fileDuration);
          const found = await alignAudio(
            job.file,
            sourceLang,
            spans.map((s) => {
              const slice = timing.words.slice(s.first, s.last + 1);
              return {
                start: s.start,
                end: s.end,
                words: slice.map((w) => w.text),
                lineStarts: slice.map((w) => Boolean(w.cue)),
              };
            }),
            !!job.options.vocals,
          );
          if (latestRef.current.job?.id !== jobId || latestRef.current.words !== snapshotWords) {
            return "Transkript bu sırada değişti; yeniden hizala.";
          }
          next = applySpans(timing, spans, found);
        }
        latestRef.current.commitWords(next);
        setAligning(false);
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },
    [job, words, refineIssue, fileDuration, alignAudio, sourceLang],
  );

  const onAlign = useCallback(
    (text: string, lines: boolean, refine: boolean) =>
      placeText((heard) => alignText(heard, text, { lines }), refine),
    [placeText],
  );

  const alignLineCount = useMemo(() => (aligning ? existingCues(words).length : 0), [aligning, words]);

  const onPlaceLines = useCallback(
    (text: string, lines: boolean, asTranslation?: TranslationLang): string | null => {
      if (!job) return null;
      try {
        const placed = placeByLines(words, text, { lines });
        if (asTranslation) {
          pushUndo({ jobId: job.id, prevTranslation: job.translation });
          setTranslation(job.id, {
            lang: asTranslation,
            source: sourceKey(words),
            words: placed,
          });
          setShowEn(true);
          if (burnDone) resetBurn();
        } else {
          commitWords(placed);
        }
        setAligning(false);
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },
    [job, words, pushUndo, setTranslation, setShowEn, burnDone, resetBurn, commitWords],
  );

  const onTaps = useCallback(
    (text: string, lines: boolean, taps: number[], refine: boolean) =>
      placeText((heard) => tapAlign(heard, text, taps, { lines }), refine),
    [placeText],
  );

  const playerRef = useRef(player);
  playerRef.current = player;
  const trimStart = trim?.start ?? 0;

  /** The player, for timing by hand: from the trim's start, if there is one. */
  const tapPlayback = useMemo(
    () => ({
      start: () => {
        const p = playerRef.current;
        p.seek(trimStart);
        if (!p.playing) p.toggle();
      },
      stop: () => {
        const p = playerRef.current;
        if (p.playing) p.toggle();
      },
      toggle: () => playerRef.current.toggle(),
      playing: player.playing,
      seek: (t: number) => playerRef.current.seek(t),
      time: () => playerRef.current.el?.currentTime ?? playerRef.current.getTime(),
    }),
    [trimStart, player.playing],
  );

  return {
    aligning,
    setAligning,
    alignDraft,
    setAlignDraft,
    canAlign,
    refineIssue,
    alignLineCount,
    onAlign,
    onPlaceLines,
    onTaps,
    tapPlayback,
    resetAlign,
  };
}
