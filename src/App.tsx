import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_LOGO, shownPhoto, type CaptionSettings } from "./captions/style";
import { AppHeader } from "./components/app/AppHeader";
import { TranscriptPane } from "./components/app/TranscriptPane";
import { TransportBar } from "./components/app/TransportBar";
import { ViewerDropzone } from "./components/app/ViewerDropzone";
import { useFind } from "./components/FindBar";
import { Inspector, type InspectorTab } from "./components/Inspector";
import { StatusBar } from "./components/StatusBar";
import { UpdateToast } from "./components/UpdateToast";
import { langProblem } from "./components/VideoLang";
import { Viewer } from "./components/Viewer";
import type { DecodingMethod, LangChoice } from "./engine";
import { DEFAULT_LANG } from "./engine/languages";
import { bleepRanges, censorWords } from "./lib/bleep";
import { framing, type Crop } from "./lib/crop";
import { buildCues, importedCues } from "./lib/cues";
import {
  findCuts,
  hasActiveCuts,
  keptLength,
  keptParts,
  wordsOutside,
  wordsThrough,
  type JumpCut,
} from "./lib/cuts";
import { download } from "./lib/exporters";
import { useGroundPreview } from "./lib/groundPreview";
import { hasTranslation, transcriptLang } from "./lib/lang";
import { useLogo } from "./lib/logo";
import { warmManifests } from "./lib/modelLibrary";
import { usePhoto } from "./lib/photo";
import { PROJECT_EXT, projectTitle } from "./lib/projectStore";
import { snapToShots } from "./lib/shots";
import { labelWords, merge as mergeSpeakers, rename as renameSpeaker } from "./lib/speakers";
import { readStorage, writeStorage } from "./lib/storage";
import { offFrame, snapToFrames } from "./lib/timing";
import { sourceKey, type Translation, type TranslationLang } from "./lib/translation";
import { wordsIn } from "./lib/trim";
import { useAppShortcuts } from "./lib/useAppShortcuts";
import { useAutoPostProcess } from "./lib/useAutoPostProcess";
import { useBurner } from "./lib/useBurner";
import { useDubber } from "./lib/useDubber";
import { useDubPlaybackSync, useDubWorkflow } from "./lib/useDubWorkflow";
import { useFollow } from "./lib/useFollow";
import { usePlayer } from "./lib/usePlayer";
import {
  baseName,
  EMPTY_BANDS,
  forNewProject,
  loadSettings,
  NO_CUTS,
  offJumpCut,
  optionsFor,
  useProjectLifecycle,
} from "./lib/useProjectLifecycle";
import { useProjects } from "./lib/useProjects";
import { useAutoShots, useShots } from "./lib/useShots";
import { useSourceInfo } from "./lib/useSourceInfo";
import { useSpeakers } from "./lib/useSpeakers";
import { useStars } from "./lib/useStars";
import { useTabProgress } from "./lib/useTabProgress";
import { useTextAlign } from "./lib/useTextAlign";
import { cachedSpeechModels, canResume, useTranscriber } from "./lib/useTranscriber";
import { translationLang, useTranslator } from "./lib/useTranslator";
import { useTrimEditor } from "./lib/useTrimEditor";
import { useUndoHistory } from "./lib/useUndoHistory";
import { useWaveform } from "./lib/useWaveform";
import { useWordEdits } from "./lib/useWordEdits";
import {
  effectiveOutput,
  loadOutput,
  outputFps,
  resolutionOf,
  saveOutput,
  undecodable,
  videoBitrate,
  type VideoOutput,
} from "./lib/videoOutput";
import { DEFAULT_MODEL, modelInfo, modelKnows, MODELS, type ModelId } from "./models";
import type { LogoLayer } from "./render/logoLayer";

const NO_SHOTS: number[] = [];

export function App() {
  const {
    engine,
    job,
    liveWaiting,
    provider,
    setProvider,
    model,
    setModel,
    prepare,
    releaseWorker,
    open,
    transcribe,
    load,
    attach,
    setSpoken,
    clear,
    startLive,
    stopLive,
    cancel,
    resume,
    setWords,
    setTranslation,
    setSpeakers,
    liveLevels,
    liveMeter,
    punctuate,
    alignAudio,
    aligning: alignProgress,
    punct,
    vocals: vocalsState,
  } = useTranscriber();

  const [notice, setNotice] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [offline, setOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );
  const [cachedModels, setCachedModels] = useState<ReadonlySet<ModelId>>(() => new Set());
  useEffect(() => {
    warmManifests();
    const syncOnline = () => setOffline(navigator.onLine === false);
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, []);
  useEffect(() => {
    if (settingsOpen) return;
    void cachedSpeechModels().then(setCachedModels);
  }, [settingsOpen, engine.phase, model]);

  const [method, setMethod] = useState<DecodingMethod>("beam-lm");
  const [videoLang, setVideoLang] = useState<LangChoice>(DEFAULT_LANG);
  const [music, setMusic] = useState(() => readStorage("harfiyen.music") === "1");
  useEffect(() => {
    writeStorage("harfiyen.music", music ? "1" : "0");
  }, [music]);
  const [vocals, setVocals] = useState(() => readStorage("harfiyen.vocals") !== "0");
  useEffect(() => {
    writeStorage("harfiyen.vocals", vocals ? "1" : "0");
  }, [vocals]);

  const [settings, setSettings] = useState<CaptionSettings>(loadSettings);
  useEffect(() => {
    writeStorage("harfiyen.captions", JSON.stringify(settings));
  }, [settings]);

  const [crop, setCrop] = useState<Crop | null>(null);
  const [jumpCut, setJumpCut] = useState<JumpCut>(offJumpCut);
  useEffect(() => {
    const { gap, pad, fillers } = jumpCut;
    writeStorage("harfiyen.jumpCut", JSON.stringify({ gap, pad, fillers }));
  }, [jumpCut]);

  const burner = useBurner();
  const resetBurn = burner.reset;
  const canResetBurn = burner.state.status === "done" || burner.state.status === "error";

  const [videoOutput, setVideoOutput] = useState<VideoOutput>(loadOutput);
  const reels = crop?.aspect === "9:16";
  useEffect(
    () => setVideoOutput((o) => ({ ...o, resolution: reels ? "1080" : loadOutput().resolution })),
    [reels],
  );

  const trimEd = useTrimEditor({ job, canResetBurn, resetBurn });
  const { trim, trimming, trimDraft } = trimEd;

  const wave = useWaveform(job?.live ? null : (job?.file ?? null));
  const { logo: logoImage } = useLogo();
  useEffect(() => resetBurn(), [logoImage, resetBurn]);
  const logoSettings = settings.logo ?? DEFAULT_LOGO;
  const logo = useMemo<LogoLayer | null>(
    () =>
      logoImage && logoSettings.on
        ? {
            image: logoImage.bitmap,
            corner: logoSettings.corner,
            size: logoSettings.size,
            opacity: logoSettings.opacity,
          }
        : null,
    [logoImage, logoSettings],
  );

  const { photo: photoImage } = usePhoto();
  useEffect(() => resetBurn(), [photoImage, resetBurn]);
  const photo = settings.photo ? (photoImage?.bitmap ?? null) : null;
  const photoVideo = settings.photo && photoImage?.kind === "video" ? photoImage.video : null;
  const photoVideoUrl = settings.photo && photoImage?.kind === "video" ? photoImage.url : null;

  const dubber = useDubber();
  const [dubOn, setDubOn] = useState(true);
  const dub = dubber.state.status === "done" ? dubber.state : null;
  const dubbing = dub && dubOn ? dub : null;
  const isTts = job?.imported === "tts";
  const ownFileIsDub =
    isTts && dubbing?.voice.lang === transcriptLang(job?.options.lang, job?.detectedLang);
  const dubSpans = dubbing && !ownFileIsDub ? dubbing.spans : NO_CUTS;

  const translator = useTranslator();
  const speakerTool = useSpeakers();
  const stars = useStars("ozcancelik/harfiyen");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("captions");
  const [showEn, setShowEn] = useState(false);
  const [sideBySide, setSideBySide] = useState(false);
  const [targetPick, setTargetPick] = useState<TranslationLang | null>(null);

  const span = useMemo(
    () => trim ?? { start: 0, end: job?.duration ?? job?.decoded ?? 0 },
    [trim, job?.duration, job?.decoded],
  );
  const jumpCutUnavailable = !job?.file
    ? "Önce bir video ya da ses dosyası aç."
    : job.live
      ? "Canlı kayıtta kullanılmaz."
      : job.status === "running"
        ? "Yazıya döküm bitince kullanılabilir."
        : !job.words.length
          ? "Önce yazıya dök: boşluklar transkriptten bulunur."
          : null;
  const hasManualCuts = useMemo(
    () => !!job?.words.some((w) => w.cut !== undefined || w.cutGap !== undefined),
    [job?.words],
  );
  const cuts = useMemo(
    () =>
      !jumpCutUnavailable && job && hasActiveCuts(job.words, jumpCut)
        ? findCuts(job.words, span, jumpCut, job.loudness, dubSpans)
        : NO_CUTS,
    [jumpCut, jumpCutUnavailable, job, span, dubSpans],
  );
  const bleeps = useMemo(() => bleepRanges(job?.words ?? []), [job?.words]);

  const player = usePlayer(
    job?.file ?? null,
    trimming ? trimDraft : trim,
    trimming ? NO_CUTS : cuts,
    bleeps,
  );
  const following = useFollow(player, job);

  useTabProgress(
    burner.state.status === "running"
      ? burner.state.progress * 100
      : job?.status === "running" && !job.live && job.duration
        ? (job.decoded / job.duration) * 100
        : null,
  );

  const ground = useGroundPreview({
    active: inspectorTab === "captions" || inspectorTab === "scene",
    settings,
    video: player.isVideo && player.el ? (player.el as HTMLVideoElement) : null,
    src: player.url,
    photo,
  });

  const {
    projects: saved,
    saveError,
    current,
    saveable,
    noteHandle,
    open: openSaved,
    fromHandle,
    bind,
    remove,
    rename,
    importFile,
    exportText,
  } = useProjects(job, settings, crop, trim, jumpCut);
  const needsMedia = !!job && !job.file && !job.live && (!!current || !!job.imported);

  const words = job?.words ?? [];
  const translation = job?.translation;
  const speakers = job?.speakers;
  const latestJobRef = useRef(job);
  latestJobRef.current = job;
  const captionSpeakers =
    settings.speakerNames && speakers && speakers.names.length > 1 ? speakers.names : null;

  const fileDuration = player.duration || job?.duration || 0;
  const translated = showEn && !!translation;

  const resetAlignRef = useRef<() => void>(() => {});
  const resetViewState = useCallback(() => {
    setShowEn(false);
    setSideBySide(false);
    setTargetPick(null);
    resetAlignRef.current();
  }, []);

  const shown = useMemo(
    () => labelWords(translated ? translation.words : words, speakers),
    [translated, translation, words, speakers],
  );
  const liveWords = useMemo(
    () =>
      translated
        ? shown
        : job?.tentative.length
          ? (job.words ?? []).concat(job.tentative)
          : shown,
    [translated, shown, job?.words, job?.tentative],
  );

  const undoHistory = useUndoHistory({
    job,
    words,
    shown,
    translation,
    translated,
    speakers,
    burnDone: burner.state.status === "done",
    resetBurn,
    setWords,
    setTranslation,
    setSpeakers,
    setShowEn,
  });

  const postProcess = useAutoPostProcess({
    job,
    punctuate,
    setWords,
    pushUndo: undoHistory.push,
  });

  const setPendingHandleRef = useRef<(h: FileSystemFileHandle | null) => void>(() => {});
  const setPendingHandleBridge = useCallback(
    (h: FileSystemFileHandle | null) => setPendingHandleRef.current(h),
    [],
  );

  const dubWf = useDubWorkflow({
    dubber,
    dub,
    dubbing,
    setDubOn,
    ownFileIsDub,
    job,
    words,
    translation,
    translated,
    currentProjectId: current?.id ?? null,
    fileDuration,
    trim,
    method,
    model,
    optionsFor,
    forNewProject,
    offJumpCut,
    setNotice,
    setPendingHandle: setPendingHandleBridge,
    setSettings,
    setCrop,
    resetTrim: trimEd.resetTrim,
    setJumpCut,
    setVideoLang,
    resetViewState,
    setSpoken,
    load,
    markPunctuated: postProcess.markPunctuated,
    pushUndo: undoHistory.push,
    resetBurn,
  });
  const { sourceLang, lang } = dubWf;

  useDubPlaybackSync(player, dub?.url ?? null, !!dubbing && !ownFileIsDub, dubWf.dubOriginal, dubWf.autoPlay);

  useEffect(
    () => resetBurn(),
    [dubbing, dubWf.dubOriginal, settings.hidden, lang, resetBurn],
  );

  const targetLang: TranslationLang =
    [targetPick, translation?.lang].find((l): l is TranslationLang => !!l && l !== sourceLang) ??
    (translationLang(sourceLang) as TranslationLang);

  const lifecycle = useProjectLifecycle({
    job,
    model,
    method,
    videoLang,
    music,
    vocals,
    saved,
    current,
    needsMedia,
    openSaved,
    fromHandle,
    bind,
    remove,
    importFile,
    noteHandle,
    open,
    load,
    attach,
    clear,
    resetBurn,
    markPunctuated: postProcess.markPunctuated,
    setNotice,
    setSettings,
    setCrop,
    resetTrim: trimEd.resetTrim,
    setJumpCut,
    setMethod,
    setVideoLang,
    setMusic,
    setVocals,
    setCustomText: dubWf.setCustomText,
    resetViewState,
  });
  setPendingHandleRef.current = lifecycle.setPendingHandle;

  const censor = settings.censor ?? "stars";
  const drawnCensor =
    settings.kinetic?.on && (censor === "blur" || censor === "bar") ? "stars" : censor;
  const bleepCount = useMemo(() => words.reduce((n, w) => n + (w.bleep ? 1 : 0), 0), [words]);
  const captionWords = useMemo(
    () => censorWords(wordsOutside(dubWf.dubTimed ?? liveWords, cuts), drawnCensor),
    [dubWf.dubTimed, liveWords, cuts, drawnCensor],
  );
  const subtitleLines = useMemo(() => {
    const w = censorWords(captionWords, censor, false);
    return importedCues(w) ?? buildCues(w);
  }, [captionWords, censor]);
  const checkedCues = useMemo(() => {
    if (!subtitleLines.length) return null;
    return trim ? subtitleLines.filter((c) => c.end > trim.start && c.start < trim.end) : subtitleLines;
  }, [subtitleLines, trim]);
  const translationStale = useMemo(
    () => !!translation && translation.source !== sourceKey(words),
    [translation, words],
  );

  const cancelTranslation = translator.cancel;
  useEffect(() => cancelTranslation(), [job?.id, cancelTranslation]);
  const cancelSpeakers = speakerTool.cancel;
  useEffect(() => cancelSpeakers(), [job?.id, cancelSpeakers]);

  const editable = !!job && job.status !== "running" && shown.length > 0;
  const wordEdits = useWordEdits(shown, undoHistory.commitWords, { jumpCut, lang, gapStart: span.start });
  const sideActive = sideBySide && !!translation;
  const canCutFromText = editable && !translated && !jumpCutUnavailable;
  const canBleep = editable && !translated;

  const find = useFind(shown, lang);
  const { close: closeFind, show: showFind } = find;
  useEffect(() => {
    closeFind();
  }, [job?.id, closeFind]);
  const found = useMemo(
    () => (find.open && editable ? { matches: find.matches, current: find.current } : undefined),
    [find.open, editable, find.matches, find.current],
  );

  const textAlign = useTextAlign({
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
    commitWords: undoHistory.commitWords,
    pushUndo: undoHistory.push,
    setTranslation,
    setShowEn,
    burnDone: burner.state.status === "done",
    resetBurn,
  });
  resetAlignRef.current = textAlign.resetAlign;

  const chosen = modelInfo(model);
  const gpuReason =
    provider === "wasm"
      ? "İşlemci (WASM) seçili; bu model ekran kartı gerektirir."
      : !("gpu" in navigator)
        ? "Bu tarayıcı WebGPU desteklemiyor."
        : engine.phase === "ready" && engine.provider === "wasm" && !chosen.gpuOnly && !chosen.cpuOnly
          ? (engine.fallbackReason ?? "Ekran kartı kullanılamıyor.")
          : null;
  const langIssue = langProblem(videoLang, chosen, gpuReason);
  const chooseVideoLang = (l: LangChoice) => {
    setVideoLang(l);
    if (!modelKnows(modelInfo(model), l) && !gpuReason) setModel("whisper-turbo-q4");
  };

  const micBlocked = chosen.live
    ? null
    : `Canlı kayıt ${chosen.name} ile yapılamaz; mikrofon için üst çubuktan ${modelInfo(DEFAULT_MODEL).name}'yı seç.`;
  const engineBusy =
    job?.status === "running" || punct.phase === "run" || punct.phase === "download";

  useEffect(() => {
    if (!offline || engineBusy || cachedModels.has(model)) return;
    const fallback = MODELS.find(
      (m) => cachedModels.has(m.id) && modelKnows(m, videoLang) && !(m.gpuOnly && gpuReason),
    );
    if (fallback) {
      setModel(fallback.id);
      setNotice(`Çevrimdışısın; bu tarayıcıda hazır olan ${fallback.name} modeline geçildi.`);
    }
  }, [offline, engineBusy, cachedModels, model, videoLang, gpuReason, setModel]);

  const goLive = useCallback(async () => {
    setNotice(null);
    resetBurn();
    if (micBlocked) return;
    resetViewState();
    setSettings(forNewProject);
    setCrop(null);
    trimEd.resetTrim(null);
    setJumpCut(offJumpCut());
    try {
      await startLive(optionsFor(method, "tr"));
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  }, [micBlocked, method, resetBurn, resetViewState, startLive, trimEd.resetTrim]);

  useAppShortcuts({
    job,
    liveWaiting,
    trimming,
    editable,
    player,
    stopLive,
    goLive,
    finishTrimming: () => trimEd.finishTrimming(fileDuration),
    cancelTrimming: () => trimEd.setTrimming(false),
    trimAt: (end, t) => trimEd.trimAt(end, t, fileDuration),
    onShiftAll: undoHistory.onShiftAll,
    showFind,
    undo: undoHistory.undo,
  });

  const sourceInfo = useSourceInfo(job?.file ?? null, crop);
  const badCodec = undecodable(sourceInfo);
  const frameRate = sourceInfo?.video && sourceInfo.fps > 0 ? sourceInfo.fps : null;
  const [autoShots, setAutoShots] = useAutoShots();
  const shotFinder = useShots(job?.live || !sourceInfo?.video ? null : (job?.file ?? null), autoShots);
  const shotCuts =
    shotFinder.state.status === "done" || shotFinder.state.status === "running"
      ? shotFinder.state.cuts
      : NO_SHOTS;
  const shotSnap = useMemo(
    () => (shotFinder.state.status === "done" ? snapToShots(shown, shotFinder.state.cuts) : null),
    [shotFinder.state, shown],
  );
  const onSnapShots = useCallback(() => {
    if (shotSnap?.count) undoHistory.commitWords(shotSnap.words);
  }, [shotSnap, undoHistory.commitWords]);
  const offFrameCount = useMemo(
    () => (frameRate && inspectorTab === "transcribe" ? offFrame(shown, frameRate) : 0),
    [shown, frameRate, inspectorTab],
  );
  const onSnapFrames = useCallback(() => {
    if (frameRate) undoHistory.commitWords(snapToFrames(shown, frameRate));
  }, [frameRate, shown, undoHistory.commitWords]);

  const kept = useMemo(() => (cuts.length ? keptParts(span, cuts) : null), [span, cuts]);
  const exportWords = useMemo(
    () =>
      censorWords(
        cuts.length
          ? wordsThrough(dubWf.dubTimed ?? shown, span, cuts)
          : wordsIn(dubWf.dubTimed ?? shown, trim, true),
        censor,
        false,
      ),
    [dubWf.dubTimed, shown, trim, span, cuts, censor],
  );
  const exportSource = useMemo(
    () =>
      sourceInfo && (trim || kept)
        ? { ...sourceInfo, duration: kept ? keptLength(kept) : trim!.end - trim!.start }
        : sourceInfo,
    [sourceInfo, trim, kept],
  );
  const jumpCutSummary =
    (jumpCut.on || hasManualCuts) && !jumpCutUnavailable
      ? {
          count: cuts.length,
          before: span.end - span.start,
          after: kept ? keptLength(kept) : span.end - span.start,
        }
      : null;
  const outputSize = useMemo(() => {
    if (!sourceInfo?.video) return null;
    const r = resolutionOf(effectiveOutput(videoOutput, sourceInfo), sourceInfo);
    return { w: r.width, h: r.height };
  }, [sourceInfo, videoOutput]);

  const title = current ? projectTitle(current) : (job?.file?.name ?? (job?.live ? "Canlı kayıt" : ""));
  const name = current
    ? projectTitle(current)
    : job?.file
      ? baseName(job.file.name)
      : "canli-kayit";
  const exportName = translated ? `${name}.${lang}` : name;
  const videoSuffix = !settings.hidden ? ".altyazili.mp4" : dubbing ? ".seslendirme.mp4" : ".mp4";

  const burnVideo = () => {
    if (!job?.file) return;
    if (crop && !sourceInfo) return;
    // Free idle ASR worker WASM/WebGPU memory before spawning heavy video burn.
    releaseWorker();
    const out = effectiveOutput(videoOutput, sourceInfo);
    const resolution = sourceInfo && resolutionOf(out, sourceInfo);
    const picture = sourceInfo?.video;
    const frame = crop && picture ? framing(crop, picture.width, picture.height) : null;
    const framed = frame && !frame.none ? frame : null;
    const encode = {
      codec: out.codec,
      bitrate: sourceInfo ? videoBitrate(out, sourceInfo) : null,
      encoder: resolution?.encoders[out.codec] ?? null,
      fps: sourceInfo ? outputFps(out, sourceInfo) : null,
      size: resolution && { width: resolution.width, height: resolution.height },
      crop: framed?.crop ?? null,
      fit: framed && !framed.crop ? framed.placement : null,
      trim,
      cuts: cuts.length ? cuts : null,
      bleeps: bleeps.length ? bleeps : null,
    };
    const loudness =
      translated || (dubWf.dubTimed && !ownFileIsDub) ? EMPTY_BANDS : job.loudness;
    void burner.burn(
      job.file,
      censorWords(wordsOutside(wordsIn(dubWf.dubTimed ?? shown, trim), cuts), drawnCensor),
      settings,
      job.bands,
      loudness,
      lang,
      captionSpeakers,
      encode,
      dubbing && !ownFileIsDub ? { clips: dubbing.clips, original: dubWf.dubOriginal } : null,
      logo,
      photo,
      photoVideo,
      `${exportName}${videoSuffix}`,
    );
  };

  const transcribeJob = () => {
    if (!job?.file || job.live || job.status === "running" || langIssue) return;
    if (job.words.length) undoHistory.push({ jobId: job.id, en: false, words: job.words });
    postProcess.unmarkPunctuated(job.id);
    resetBurn();
    transcribe(optionsFor(method, videoLang, music, vocals), trim ?? undefined);
  };
  const resumeJob = canResume(job)
    ? () => {
        postProcess.unmarkPunctuated(job.id);
        resume(trim ?? undefined);
      }
    : undefined;

  const translate = (then?: (t: Translation) => void, into: TranslationLang = targetLang) => {
    if (!job || !hasTranslation(sourceLang)) return;
    // Free idle ASR worker memory before loading translation sessions.
    releaseWorker();
    const id = job.id;
    translator.translate(words, sourceLang, into, (t) => {
      const cur = latestJobRef.current;
      if (!cur || cur.id !== id) return;
      if (cur.translation) {
        undoHistory.push({
          jobId: id,
          en: true,
          words: cur.translation.words,
          translation: cur.translation,
        });
      }
      setTranslation(id, t);
      setShowEn(true);
      then?.(t);
    });
  };

  const speakersUnavailable = !job?.file
    ? "Önce bir video ya da ses dosyası aç."
    : job.status === "running"
      ? "Yazıya döküm bitince kullanılabilir."
      : !job.words.length
        ? "Önce yazıya dök: konuşmacılar kelimelerin zamanından ayrılır."
        : null;
  const runSpeakers = (count: number | undefined) => {
    if (!job?.file) return;
    const id = job.id;
    const end = job.duration ?? job.decoded;
    const range = {
      start: Math.max(0, (job.words[0]?.start ?? 0) - 1),
      end: Math.min(end, (job.words.at(-1)?.end ?? end) + 1),
    };
    speakerTool.diarize(job.file, range, job.words, count, (sp) => {
      const cur = latestJobRef.current;
      if (!cur || cur.id !== id) return;
      undoHistory.push({ jobId: id, speakers: cur.speakers });
      setSpeakers(id, sp);
    });
  };

  const otherLang =
    !!job &&
    job.status !== "running" &&
    job.status !== "idle" &&
    !!job.file &&
    !job.live &&
    !job.imported &&
    (job.options.lang ?? "tr") !== videoLang;
  const otherModel =
    job &&
    job.status !== "running" &&
    job.status !== "idle" &&
    job.file &&
    !job.imported &&
    job.model !== model
      ? modelInfo(job.model)
      : null;

  const modelProps = {
    value: model,
    onChange: setModel,
    gpuReason,
    locked: engineBusy,
    lang: videoLang,
    cached: cachedModels,
    offline,
  };
  const providerProps = {
    value: provider,
    engine,
    onChange: setProvider,
    cpuUnavailable: chosen.gpuOnly ? `${chosen.name} işlemcide çalışmaz; önce Seda'ya geç.` : null,
    gpuUnavailable: chosen.cpuOnly ? `${chosen.name} yalnızca işlemcide çalışır.` : null,
    locked: engineBusy,
  };

  const openTextDub = () => {
    setInspectorTab("dub");
    requestAnimationFrame(() => {
      dubWf.textRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      dubWf.textRef.current?.focus();
    });
  };

  const changeOutput = (o: VideoOutput) => {
    setVideoOutput(o);
    saveOutput(reels ? { ...o, resolution: loadOutput().resolution } : o);
    if (canResetBurn) resetBurn();
  };
  const changeCrop = (c: Crop | null) => {
    setCrop(c);
    if (canResetBurn) resetBurn();
  };
  const changeJumpCut = (j: JumpCut) => {
    setJumpCut(j);
    if (canResetBurn) resetBurn();
  };
  const changeSettings = (s: CaptionSettings) => {
    setSettings(s);
    if (canResetBurn) resetBurn();
  };
  const exportProject = () => {
    const text = exportText();
    if (text) download(`${name}${PROJECT_EXT}`, text, "application/json");
  };

  return (
    <div
      data-dragging={lifecycle.dragging || undefined}
      className="group/shell grid h-full grid-rows-[46px_minmax(0,1fr)_96px_26px] max-[860px]:flex max-[860px]:h-auto max-[860px]:min-h-full max-[860px]:flex-col max-[860px]:*:flex-none"
    >
      <AppHeader
        picker={lifecycle.picker}
        pickFile={lifecycle.pickFile}
        openFile={lifecycle.openFile}
        saved={saved}
        current={current}
        saveable={saveable}
        title={title}
        onOpenProject={lifecycle.openProject}
        onDeleteProject={lifecycle.deleteProject}
        onNewProject={lifecycle.newProject}
        onExportProject={exportProject}
        onRenameProject={rename}
        job={job}
        exportProps={{
          words: exportWords,
          captionSettings: settings,
          speakers: speakers?.names,
          baseName: exportName,
          videoName: `${exportName}${videoSuffix}`,
          captions: !settings.hidden,
          kinetic: !!settings.kinetic?.on,
          photo: photo && shownPhoto(settings, true) ? (photoImage?.kind ?? "image") : null,
          isVideo: player.isVideo && settings.picture !== "hidden",
          burn: burner.state,
          output: videoOutput,
          onOutput: changeOutput,
          source: exportSource,
          onBurn: burnVideo,
          onCancelBurn: burner.cancel,
          onResetBurn: resetBurn,
        }}
        modelProps={modelProps}
        providerProps={providerProps}
        stars={stars}
        settingsOpen={settingsOpen}
        onSettingsOpen={setSettingsOpen}
      />

      <div className="grid min-h-0 grid-cols-[minmax(260px,340px)_minmax(0,1fr)_312px] max-[1100px]:grid-cols-[minmax(220px,280px)_minmax(0,1fr)_280px] max-[860px]:contents">
        <TranscriptPane
          job={job}
          engine={engine}
          words={words}
          shown={shown}
          liveWords={liveWords}
          translation={translation}
          translated={translated}
          sideActive={sideActive}
          sourceLang={sourceLang}
          lang={lang}
          editable={editable}
          canUndo={undoHistory.canUndo}
          onUndo={undoHistory.undo}
          setShowEn={setShowEn}
          setSideBySide={setSideBySide}
          aligning={textAlign.aligning}
          canAlign={textAlign.canAlign}
          setAligning={textAlign.setAligning}
          alignDraft={textAlign.alignDraft}
          setAlignDraft={textAlign.setAlignDraft}
          alignLineCount={textAlign.alignLineCount}
          refineIssue={textAlign.refineIssue}
          alignProgress={alignProgress}
          tapPlayback={textAlign.tapPlayback}
          onAlign={textAlign.onAlign}
          onPlaceLines={textAlign.onPlaceLines}
          onTaps={textAlign.onTaps}
          find={find}
          found={found}
          commitWords={undoHistory.commitWords}
          otherModel={otherModel}
          otherLang={otherLang}
          chosen={chosen}
          videoLang={videoLang}
          onChooseVideoLang={chooseVideoLang}
          music={music}
          onMusic={setMusic}
          vocals={vocals}
          onVocals={setVocals}
          langIssue={langIssue}
          onTranscribeJob={transcribeJob}
          trim={trim}
          player={player}
          onEditSource={undoHistory.onEditSource}
          onEditTarget={undoHistory.onEditTarget}
          speakerNames={speakers?.names}
          onSpeaker={undoHistory.onSpeaker}
          jumpCut={jumpCut}
          spanStart={span.start}
          canCutFromText={canCutFromText}
          canBleep={canBleep}
          cutSummary={jumpCutSummary}
          edits={wordEdits}
        />

        <main className="flex min-h-0 min-w-0 bg-bg p-3.5 max-[860px]:order-1 max-[860px]:h-[56vw] max-[860px]:min-h-55 max-[860px]:has-data-dropzone:h-auto max-[480px]:p-2.5">
          <Viewer
            player={player}
            subscribeTime={player.subscribeTime}
            getTime={player.getTime}
            words={captionWords}
            settings={settings}
            speakers={captionSpeakers}
            liveTime={job?.live && !job.file ? job.decoded : null}
            following={following}
            crop={crop}
            onCrop={changeCrop}
            cropLocked={burner.state.status === "running"}
            logo={logo}
            photo={photo}
            photoVideo={photoVideoUrl}
            size={outputSize}
            bands={job?.bands ?? EMPTY_BANDS}
            loudness={
              (!translated && (!dubWf.dubTimed || ownFileIsDub) && job?.loudness) || EMPTY_BANDS
            }
            lang={lang}
            liveLevels={liveLevels}
            notice={
              badCodec &&
              `Bu video ${badCodec} ile kodlanmış ve bu tarayıcı onu oynatamıyor. Chrome'da açabilir ya da videoyu H.264 olarak kaydedip yükleyebilirsin. Yazıya döküm ve altyazı dosyaları bundan etkilenmez.`
            }
          >
            <ViewerDropzone
              needsMedia={needsMedia}
              dragging={lifecycle.dragging}
              pendingHandle={lifecycle.pendingHandle}
              current={current}
              job={job}
              saved={saved}
              liveWaiting={liveWaiting}
              micBlocked={micBlocked}
              cachedModels={cachedModels}
              model={model}
              chosen={chosen}
              offline={offline}
              engine={engine}
              onAllowHandle={lifecycle.allowHandle}
              onPickFile={lifecycle.pickFile}
              onStopLive={stopLive}
              onGoLive={goLive}
              onOpenTextDub={openTextDub}
              onPrepare={prepare}
              onOpenProject={lifecycle.openProject}
              onDeleteProject={lifecycle.deleteProject}
            />
          </Viewer>
        </main>

        <Inspector
          settings={settings}
          ground={ground}
          onSettings={changeSettings}
          burning={burner.state.status === "running"}
          model={model}
          method={method}
          onMethod={setMethod}
          job={job}
          engine={engine}
          onRestart={transcribeJob}
          onResume={resumeJob}
          autoPunct={postProcess.autoPunct}
          onAutoPunct={postProcess.setAutoPunct}
          onPunctuate={postProcess.applyPunct}
          numberMode={postProcess.numberMode}
          onNumberMode={postProcess.setNumberMode}
          onNumbers={postProcess.applyNumbers}
          punctBusy={punct.phase === "run" || punct.phase === "download"}
          onCancel={cancel}
          dub={dubber.state}
          dubStale={dubWf.dubStale}
          canDub={editable && !!job?.file && dubWf.dubWords.length > 0}
          onDub={() => {
            releaseWorker();
            dubWf.startDub(dubWf.dubWords);
          }}
          onCancelDub={dubber.cancel}
          dubOn={dubOn}
          onDubOn={setDubOn}
          dubOriginal={dubWf.dubOriginal}
          onDubOriginal={dubWf.setDubOriginal}
          onDubOverflow={() => {
            if (!dubWf.dubOverflow) return;
            setShowEn(dubWf.voice.lang !== sourceLang);
            player.seek(dubWf.dubOverflow.start);
          }}
          onExtendTrim={dubWf.longerTrim && (() => trimEd.changeTrim(dubWf.longerTrim))}
          dubName={`${dubWf.voice.lang === "tr" ? name : `${name}.${dubWf.voice.lang}`}.seslendirme.wav`}
          voice={dubWf.voice}
          onVoice={dubWf.setVoice}
          preview={dubber.preview}
          onListen={dubWf.listenDub}
          translate={translator.state}
          translation={!!translation}
          translationLang={translation?.lang ?? null}
          sourceLang={sourceLang}
          videoLang={videoLang}
          onVideoLang={chooseVideoLang}
          music={music}
          onMusic={setMusic}
          vocals={vocals}
          onVocals={setVocals}
          langIssue={langIssue}
          captionLang={lang}
          onShiftAll={editable ? undoHistory.onShiftAll : null}
          frameRate={frameRate}
          offFrame={offFrameCount}
          onSnapFrames={editable ? onSnapFrames : undefined}
          shots={
            frameRate
              ? {
                  shots: shotFinder.state,
                  onFindShots: shotFinder.find,
                  onCancelShots: shotFinder.cancel,
                  autoShots,
                  onAutoShots: setAutoShots,
                  shotMoves: shotSnap?.count ?? 0,
                  onSnapShots: editable ? onSnapShots : undefined,
                }
              : undefined
          }
          checkCues={editable ? checkedCues : null}
          onFix={editable ? wordEdits.onFixSubtitles : undefined}
          previewFix={editable ? wordEdits.previewFix : undefined}
          onSeek={player.seek}
          jumpCut={jumpCut}
          onJumpCut={changeJumpCut}
          jumpCutUnavailable={jumpCutUnavailable}
          jumpCutSummary={jumpCutSummary}
          hasManualCuts={hasManualCuts}
          bleepCount={bleepCount}
          onRestoreManualCuts={canCutFromText ? wordEdits.onRestoreManualCuts : undefined}
          speakers={{
            speakers,
            state: speakerTool.state,
            unavailable: speakersUnavailable,
            onRun: runSpeakers,
            onCancel: speakerTool.cancel,
            onRename: (i, n) => speakers && undoHistory.commitSpeakers(renameSpeaker(speakers, i, n)),
            onMerge: (from, into) => speakers && undoHistory.commitSpeakers(mergeSpeakers(speakers, from, into)),
            onClear: () => undoHistory.commitSpeakers(undefined),
          }}
          translationStale={translationStale}
          targetLang={targetLang}
          onTargetLang={setTargetPick}
          canTranslate={!!job && job.status !== "running" && words.length > 0 && hasTranslation(sourceLang)}
          onTranslate={() => translate()}
          onCancelTranslate={translator.cancel}
          canTranslateDub={editable && !!job?.file && words.length > 0 && hasTranslation(sourceLang)}
          onTranslateDub={() => translate((t) => dubWf.startDub(t.words), dubWf.voice.lang)}
          tab={inspectorTab}
          onTab={setInspectorTab}
          textMode={dubWf.textMode}
          customText={dubWf.customText}
          onCustomText={dubWf.setCustomText}
          textRef={dubWf.textRef}
          audioOnly={!player.isVideo}
        />
      </div>

      <TransportBar
        job={job}
        player={player}
        liveWaiting={liveWaiting}
        micBlocked={micBlocked}
        onStartLive={goLive}
        onStopLive={stopLive}
        wave={wave}
        subtitleLines={subtitleLines}
        liveMeter={liveMeter.current}
        trim={trim}
        trimming={trimming}
        trimDraft={trimDraft}
        draftWhole={trimEd.isDraftWhole(fileDuration)}
        trimLocked={trimEd.trimLocked}
        fileDuration={fileDuration}
        cuts={cuts}
        shotCuts={shotCuts}
        onCueTime={editable && !dubWf.dubTimed ? wordEdits.onTimelineCueTime : undefined}
        onTrimDraft={trimEd.setTrimDraft}
        onStartTrimming={trimEd.startTrimming}
        onCancelTrimming={() => trimEd.setTrimming(false)}
        onFinishTrimming={() => trimEd.finishTrimming(fileDuration)}
      />

      <StatusBar
        engine={engine}
        modelCached={cachedModels.has(model)}
        job={job}
        burn={burner.state}
        notice={notice ?? saveError}
        punct={punct}
        vocals={vocalsState}
        liveWaiting={liveWaiting}
        onStop={cancel}
        onDiscard={lifecycle.discardJob}
        onResume={resumeJob}
      />
      <UpdateToast busy={engineBusy} />
    </div>
  );
}
