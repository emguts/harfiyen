import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CaptionSettings } from "../captions/style";
import type { DecodeOptions, DecodingMethod, LangChoice, SpeechLang, Word } from "../engine";
import type { ModelId } from "../models";
import { DEFAULT_KINETIC } from "../render/kinetic/types";
import { dubMetrics } from "../tts/dub";
import { isSpeechLang, transcriptLang } from "./lang";
import { getDub, saveDub } from "./projectStore";
import { labelWords, type Speakers } from "./speakers";
import type { Frame, Template } from "./templates";
import { voiceReferences } from "./voiceRefs";
import type { Faces } from "../faces";
import { readStorage, writeStorage } from "./storage";
import { T } from "../i18n";
import type { Translation } from "./translation";
import {
  DEFAULT_VOICE,
  dubBySentence,
  dubKey,
  fitVoice,
  isOwnVoice,
  MAX_ORIGINAL,
  sameVoice,
  sameVoices,
  storedDub,
  textFromWords,
  useDubber,
  useDubPlayback,
  voiceFor,
  wordsFromText,
  type DubSource,
  type DubState,
  type Voice,
} from "./useDubber";
import type { Player } from "./usePlayer";
import type { Job, TimeRange } from "./useTranscriber";
import type { UndoEntry } from "./useUndoHistory";

/** A stable empty word list, so memos keyed on `dubWords` hold while there is nothing to read. */
const EMPTY_WORDS: Word[] = [];

export type DoneDub = Extract<DubState, { status: "done" }>;

const NO_VOICES: Voice[] = [];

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
  speakers,
  startProject,
  placeFrame,
  setFaces,
  setNotice,
  setPendingHandle,
  setSettings,
  setCrop,
  resetTrim,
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
  speakers: Speakers | undefined;
  /** A new project from a file or recording; returns the template whose frame it takes. */
  startProject: () => Template | null;
  placeFrame: (frame: Frame | null, file: File) => void;
  setFaces: (f: Faces | null) => void;
  setNotice: (n: string | null) => void;
  setPendingHandle: (h: FileSystemFileHandle | null) => void;
  setSettings: React.Dispatch<React.SetStateAction<CaptionSettings>>;
  setCrop: (c: null) => void;
  resetTrim: (r?: TimeRange | null) => void;
  setVideoLang: (l: LangChoice) => void;
  resetViewState: () => void;
  setSpoken: (p: Pick<Job, "file" | "options" | "duration" | "elapsed" | "words" | "peaks" | "bands" | "loudness">) => void;
  load: (p: Parameters<ReturnType<typeof import("./useTranscriber").useTranscriber>["load"]>[0]) => number;
  markPunctuated: (jobId: number) => void;
  pushUndo: (entry: UndoEntry) => void;
  resetBurn: () => void;
}) {
  const [voice, setVoice] = useState<Voice>(loadVoice);
  /** The voice the user picks is remembered; one brought back with a project's dub is not. */
  const changeVoice = useCallback((v: Voice) => {
    setVoice(v);
    writeStorage("harfiyen.voice", JSON.stringify(v));
  }, []);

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
  const dubWords = useMemo(
    () =>
      voice.lang === sourceLang
        ? words
        : translation?.lang === voice.lang
          ? translation.words
          : EMPTY_WORDS,
    [voice.lang, sourceLang, words, translation],
  );

  /** Where the dub must be over by: the trim's end, or the file's. */
  const dubEnd = trim?.end ?? fileDuration;
  /**
   * Per speaker, the voice they are dubbed in; empty while everyone is read in the one voice (the dub then reads
   * as it always did, a caption line or a sentence at a time, whoever says it).
   */
  const speakerVoices = useMemo(() => {
    if (textMode || !speakers?.voices || speakers.names.length < 2) return NO_VOICES;
    const all = speakers.names.map((_, i) => voiceFor(voice, speakers.voices?.[i]));
    return all.some((v) => !sameVoice(v, voice)) ? all : NO_VOICES;
  }, [textMode, speakers, voice]);
  /**
   * Someone is read in their own voice (OWN_VOICE): only in a dub into another language than the file's, which
   * the voice section offers alone.
   */
  const ownVoice =
    !textMode && voice.lang !== sourceLang && (isOwnVoice(voice) || speakerVoices.some(isOwnVoice));
  /** The dub's words carry who says them: for the speakers' voices of their own, or their own voices. */
  const bySpeaker = speakerVoices.length > 0 || (ownVoice && (speakers?.names.length ?? 0) > 1);
  /** Where the own voices are taken from: each speaker's longest stretch of speech in the file. */
  const dubSource = useMemo<DubSource | undefined>(
    () => (ownVoice && job?.file ? { file: job.file, refs: voiceReferences(words, speakers) } : undefined),
    [ownVoice, job?.file, words, speakers],
  );
  /** The words the dub reads, carrying their speaker when needed. */
  const dubRead = useMemo(
    () => (bySpeaker ? labelWords(dubWords, speakers) : dubWords),
    [bySpeaker, dubWords, speakers],
  );
  const dubWordsKey = useMemo(() => dubKey(dubRead), [dubRead]);
  const textEdited =
    isTts && voice.lang === sourceLang && customText.trim() !== textFromWords(words).trim();
  const dubStale =
    textEdited ||
    (!!dub &&
      (dub.key !== dubWordsKey ||
        !sameVoice(dub.voice, voice) ||
        !sameVoices(dub.voices, speakerVoices) ||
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
        // Read in the speakers' own voices (or per-speaker overrides): its words carried their speaker.
        const bySpk =
          !!d.voices?.length ||
          (d.voice.lang !== spoken && isOwnVoice(d.voice) && (j.speakers?.names.length ?? 0) > 1);
        restoreDub(d, bySpk ? labelWords(read, j.speakers) : read, dubBySentence(d.voice.lang, spoken));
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
    startProject,
    placeFrame,
    setFaces,
    setNotice,
    setPendingHandle,
    setSettings,
    setCrop,
    resetTrim,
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
    startProject,
    placeFrame,
    setFaces,
    setNotice,
    setPendingHandle,
    setSettings,
    setCrop,
    resetTrim,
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
          const file = new File([r.wav], T.player.textDubFile, { type: "audio/wav" });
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
            const template = d.startProject();
            d.setSettings((s) => ({
              ...s,
              kinetic: { ...(s.kinetic ?? DEFAULT_KINETIC), on: true },
            }));
            d.setCrop(null);
            if (template?.frame) d.placeFrame(template.frame, file);
            d.setFaces(null);
            d.resetTrim(null);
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
      dubber.dub(
        bySpeaker ? labelWords(read, speakers) : read,
        fileDuration,
        dubEnd,
        voice,
        dubBySentence(voice.lang, sourceLang),
        undefined,
        speakerVoices,
        dubSource,
      );
    },
    [
      textMode,
      isTts,
      voice,
      sourceLang,
      customText,
      words,
      job?.id,
      currentProjectId,
      dubber,
      fileDuration,
      dubEnd,
      bySpeaker,
      speakers,
      speakerVoices,
      dubSource,
    ],
  );

  /** A sample of the dub; `speaker`: in that speaker's voice. */
  const listenDub = useCallback(
    (speaker?: number) => {
      if (speaker === undefined) {
        dubber.listen(
          bySpeaker ? labelWords(dubWords, speakers) : dubWords,
          voice,
          dubBySentence(voice.lang, sourceLang),
          textMode && (!isTts || voice.lang === sourceLang) ? customText : undefined,
          undefined,
          dubSource,
        );
      } else {
        dubber.listen(
          labelWords(dubWords, speakers),
          voiceFor(voice, speakers?.voices?.[speaker]),
          dubBySentence(voice.lang, sourceLang),
          undefined,
          speaker,
          dubSource,
        );
      }
    },
    [dubber, bySpeaker, dubWords, speakers, voice, sourceLang, textMode, isTts, customText, dubSource],
  );

  return {
    sourceLang,
    lang,
    voice,
    setVoice: changeVoice,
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
