import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CaptionSettings } from "../captions/style";
import type { DecodeOptions, DecodingMethod, LangChoice, SpeechLang, Word } from "../engine";
import type { ModelId } from "../models";
import { DEFAULT_KINETIC } from "../render/kinetic";
import { dubMetrics } from "../tts/dub";
import type { JumpCut } from "./cuts";
import { isSpeechLang, transcriptLang } from "./lang";
import { getDub, saveDub } from "./projectStore";
import { readStorage, writeStorage } from "./storage";
import type { Translation } from "./translation";
import {
  DEFAULT_VOICE,
  dubBySentence,
  dubKey,
  fitVoice,
  MAX_ORIGINAL,
  sameVoice,
  storedDub,
  textFromWords,
  useDubber,
  useDubPlayback,
  wordsFromText,
  type DubState,
  type Voice,
} from "./useDubber";
import type { Player } from "./usePlayer";
import type { Job, TimeRange } from "./useTranscriber";
import type { UndoEntry } from "./useUndoHistory";

export type DoneDub = Extract<DubState, { status: "done" }>;

function loadVoice(): Voice {
  try {
    return fitVoice({
      ...DEFAULT_VOICE,
      ...JSON.parse(readStorage("harfiyen.voice") ?? "{}"),
    });
  } catch {
    return DEFAULT_VOICE;
  }
}

function loadDubOriginal(): number {
  const saved = Number(readStorage("harfiyen.dubOriginal"));
  return Number.isFinite(saved) ? Math.max(0, Math.min(MAX_ORIGINAL, saved)) : 0;
}

/**
 * Manages voice settings, standalone TTS text mode, dub generation/playback,
 * IndexedDB dub persistence/restore, and dub-derived timing/overflow state.
 */
export function useDubWorkflow({
  dubber,
  dub,
  dubbing,
  setDubOn,
  ownFileIsDub,
  job,
  words,
  translation,
  translated,
  currentProjectId,
  fileDuration,
  trim,
  method,
  model,
  optionsFor,
  forNewProject,
  offJumpCut,
  setNotice,
  setPendingHandle,
  setSettings,
  setCrop,
  resetTrim,
  setJumpCut,
  setVideoLang,
  resetViewState,
  setSpoken,
  load,
  markPunctuated,
  pushUndo,
  resetBurn,
}: {
  dubber: ReturnType<typeof useDubber>;
  dub: DoneDub | null;
  dubbing: DoneDub | null;
  setDubOn: (on: boolean) => void;
  ownFileIsDub: boolean;
  job: Job | null;
  words: Word[];
  translation: Translation | undefined;
  translated: boolean;
  currentProjectId: string | null;
  fileDuration: number;
  trim: TimeRange | null;
  method: DecodingMethod;
  model: ModelId;
  optionsFor: (method: DecodingMethod, lang?: LangChoice, music?: boolean, vocals?: boolean) => DecodeOptions;
  forNewProject: (s: CaptionSettings) => CaptionSettings;
  offJumpCut: () => JumpCut;
  setNotice: (n: string | null) => void;
  setPendingHandle: (h: FileSystemFileHandle | null) => void;
  setSettings: React.Dispatch<React.SetStateAction<CaptionSettings>>;
  setCrop: (c: null) => void;
  resetTrim: (r?: TimeRange | null) => void;
  setJumpCut: (j: JumpCut) => void;
  setVideoLang: (l: LangChoice) => void;
  resetViewState: () => void;
  setSpoken: (p: Pick<Job, "file" | "options" | "duration" | "elapsed" | "words" | "peaks" | "bands" | "loudness">) => void;
  load: (p: Parameters<ReturnType<typeof import("./useTranscriber").useTranscriber>["load"]>[0]) => number;
  markPunctuated: (jobId: number) => void;
  pushUndo: (entry: UndoEntry) => void;
  resetBurn: () => void;
}) {
  const [voice, setVoice] = useState<Voice>(loadVoice);
  useEffect(() => {
    writeStorage("harfiyen.voice", JSON.stringify(voice));
  }, [voice]);

  const sourceLang: string = job ? transcriptLang(job.options.lang, job.detectedLang) : voice.lang;
  const lang = translated && translation ? translation.lang : sourceLang;

  const [customText, setCustomText] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const spokenJob = useRef<number | null>(null);
  const autoPlay = useRef(false);

  /** Standalone text-to-speech project: the synthesized WAV is already the job's own file. */
  const isTts = job?.imported === "tts";
  const textMode = !job || isTts;

  /** How loud the file's own sound stays under the dub, 0 to MAX_ORIGINAL. */
  const [dubOriginal, setDubOriginal] = useState(loadDubOriginal);
  useEffect(() => {
    writeStorage("harfiyen.dubOriginal", String(dubOriginal));
  }, [dubOriginal]);

  useEffect(() => {
    if (isTts) setCustomText(textFromWords(words));
  }, [isTts, words]);

  /** What the dub reads: the transcript in its own language, or the translation into the other. */
  const dubWords =
    voice.lang === sourceLang
      ? words
      : translation?.lang === voice.lang
        ? translation.words
        : [];

  /** Where the dub must be over by: the trim's end, or the file's. */
  const dubEnd = trim?.end ?? fileDuration;
  const dubWordsKey = useMemo(() => dubKey(dubWords), [dubWords]);
  const textEdited =
    isTts && voice.lang === sourceLang && customText.trim() !== textFromWords(words).trim();
  const dubStale =
    textEdited ||
    (!!dub &&
      (dub.key !== dubWordsKey ||
        !sameVoice(dub.voice, voice) ||
        (!textMode && dub.end !== dubEnd)));

  const dubTimed =
    dubbing && !dubStale && dubbing.voice.lang === lang ? dubbing.timed : null;

  const dubOverflow = dub?.overflow ?? null;
  /** The trim, lengthened past the end so the last line of the dub fits; null when there is no more video. */
  const longerTrim =
    trim && dubOverflow && trim.end < fileDuration - 0.05
      ? {
          start: trim.start,
          end: Math.min(fileDuration, trim.end + dubOverflow.seconds + 0.3),
        }
      : null;

  // A dub belongs to its job.
  const resetDub = dubber.reset;
  useEffect(() => {
    if (job?.id !== spokenJob.current) resetDub();
  }, [job?.id, resetDub]);

  /** The project a dub was started in, which it is saved with once done. */
  const dubProject = useRef<string | null>(null);
  useEffect(() => {
    const targetId =
      dubProject.current ?? (job?.id === spokenJob.current ? currentProjectId : null);
    if (!dub || dub.restored || !targetId) return;
    dubProject.current = null;
    void saveDub(targetId, storedDub(dub)).catch(() => {}); // Over quota: the dub just is not kept.
  }, [dub, currentProjectId, job?.id]);

  // A reopened project brings its dub back, with the voice it was made with.
  const latestJob = useRef(job);
  latestJob.current = job;
  const restoreDub = dubber.restore;
  useEffect(() => {
    if (!currentProjectId) return;
    let gone = false;
    getDub(currentProjectId)
      .then((d) => {
        const j = latestJob.current;
        if (gone || !d || !j) return;
        setVoice(d.voice);
        setDubOn(true);
        const spoken = transcriptLang(j.options.lang, j.detectedLang);
        const read =
          d.voice.lang === spoken
            ? j.words
            : j.translation?.lang === d.voice.lang
              ? j.translation.words
              : [];
        restoreDub(d, read, dubBySentence(d.voice.lang, spoken));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [currentProjectId, restoreDub]);

  const latestDeps = useRef({
    job,
    words,
    method,
    model,
    optionsFor,
    forNewProject,
    offJumpCut,
    setNotice,
    setPendingHandle,
    setSettings,
    setCrop,
    resetTrim,
    setJumpCut,
    setVideoLang,
    resetViewState,
    setSpoken,
    load,
    markPunctuated,
    pushUndo,
    resetBurn,
  });
  latestDeps.current = {
    job,
    words,
    method,
    model,
    optionsFor,
    forNewProject,
    offJumpCut,
    setNotice,
    setPendingHandle,
    setSettings,
    setCrop,
    resetTrim,
    setJumpCut,
    setVideoLang,
    resetViewState,
    setSpoken,
    load,
    markPunctuated,
    pushUndo,
    resetBurn,
  };

  const startDub = useCallback(
    (read: Word[]) => {
      if (textMode && (!isTts || voice.lang === sourceLang)) {
        const trimmed = customText.trim();
        if (!trimmed) return;
        const source =
          isTts && trimmed === textFromWords(words).trim() ? words : wordsFromText(trimmed);
        const langChoice: SpeechLang =
          isTts && isSpeechLang(sourceLang) ? sourceLang : voice.lang;
        const startedJobId = job?.id ?? null;
        const startedIsTts = isTts;
        dubProject.current = currentProjectId;
        dubber.dub(source, 0, 0, voice, true, (r) => {
          const d = latestDeps.current;
          // If the user switched away from the TTS job before synthesis finished, do not overwrite another job.
          if (startedIsTts && startedJobId !== null && d.job?.id !== startedJobId) return;
          const { peaks, bands, loudness } = dubMetrics(r.clips, r.duration);
          const file = new File([r.wav], "Metin seslendirme.wav", { type: "audio/wav" });
          const opts = d.optionsFor(d.method, langChoice);
          d.resetBurn();
          autoPlay.current = true;
          if (startedIsTts && d.job) {
            if (trimmed !== textFromWords(d.words).trim()) {
              d.pushUndo({ jobId: d.job.id, en: false, words: d.words });
            }
            spokenJob.current = d.job.id;
            d.setSpoken({
              file,
              options: opts,
              duration: r.duration,
              elapsed: r.elapsed,
              words: r.timed,
              peaks,
              bands,
              loudness,
            });
          } else {
            d.setNotice(null);
            d.setPendingHandle(null);
            d.resetViewState();
            d.setSettings((s) => {
              const clean = d.forNewProject(s);
              return {
                ...clean,
                kinetic: { ...(clean.kinetic ?? DEFAULT_KINETIC), on: true },
              };
            });
            d.setCrop(null);
            d.resetTrim(null);
            d.setJumpCut(d.offJumpCut());
            d.setVideoLang(langChoice);
            const id = d.load({
              file,
              model: d.model,
              imported: "tts",
              options: opts,
              duration: r.duration,
              elapsed: r.elapsed,
              words: r.timed,
              peaks,
              bands,
              loudness,
            });
            spokenJob.current = id;
            d.markPunctuated(id);
          }
        });
        return;
      }
      dubProject.current = currentProjectId;
      dubber.dub(read, fileDuration, dubEnd, voice, dubBySentence(voice.lang, sourceLang));
    },
    [textMode, isTts, voice, sourceLang, customText, words, job?.id, currentProjectId, dubber, fileDuration, dubEnd],
  );

  const listenDub = useCallback(() => {
    dubber.listen(
      dubWords,
      voice,
      dubBySentence(voice.lang, sourceLang),
      textMode && (!isTts || voice.lang === sourceLang) ? customText : undefined,
    );
  }, [dubber, dubWords, voice, sourceLang, textMode, isTts, customText]);

  return {
    sourceLang,
    lang,
    voice,
    setVoice,
    customText,
    setCustomText,
    textRef,
    autoPlay,
    isTts,
    textMode,
    dubOriginal,
    setDubOriginal,
    ownFileIsDub,
    dubWords,
    dubStale,
    dubTimed,
    dubOverflow,
    longerTrim,
    startDub,
    listenDub,
  };
}

/** Syncs the dub audio element with the main player and triggers autoplay after TTS synthesis. */
export function useDubPlaybackSync(
  player: Player,
  dubUrl: string | null,
  active: boolean,
  original: number,
  autoPlay: React.RefObject<boolean>,
) {
  useDubPlayback(player.el, dubUrl, active, original, player.volume);
  useEffect(() => {
    if (!autoPlay.current || !player.el || !player.url) return;
    autoPlay.current = false;
    void player.el.play().catch(() => {});
  }, [player.el, player.url, autoPlay]);
}
